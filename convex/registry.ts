import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { findDueDeliveries, hasDueClassification } from "./releases";
import { normalizeModelName } from "../src/lib/radar/text";
import { findStaleSourcesToDisable } from "../src/lib/radar/staleSourceSync";

const STALE_SOURCE_DISABLE_BATCH_SIZE = 500;
// A source is due a little before its interval ends. Otherwise the cron run that
// starts exactly then comes seconds too early, and every interval is 5 minutes longer.
const POLL_SLACK_MS = 60_000;

function nextPollAt(source: { pollEveryMinutes: number }, now: number): number {
  return now + source.pollEveryMinutes * 60_000 - POLL_SLACK_MS;
}

const sourceConfig = v.object({
  sourceId: v.string(),
  provider: v.string(),
  label: v.string(),
  url: v.string(),
  parser: v.string(),
  confidence: v.string(),
  signalType: v.string(),
  pollEveryMinutes: v.number(),
  enabled: v.boolean(),
  notify: v.boolean(),
  sourceRole: v.optional(v.string()),
  urlIncludes: v.optional(v.array(v.string())),
});

export const syncSources = internalMutation({
  args: { sources: v.array(sourceConfig), now: v.number(), registryVersion: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const configuredSourceIds = new Set(args.sources.map((source) => source.sourceId));

    for (const source of args.sources) {
      const existing = await ctx.db
        .query("sources")
        .withIndex("by_source_id", (q) => q.eq("sourceId", source.sourceId))
        .unique();
      const sourceRole = normalizeSourceRole(source.sourceRole, source.notify);

      if (existing) {
        const sourceChanged =
          existing.url !== source.url ||
          existing.parser !== source.parser ||
          existing.enabled !== source.enabled;
        const patch = {
          provider: source.provider,
          label: source.label,
          url: source.url,
          parser: source.parser,
          confidence: source.confidence,
          signalType: source.signalType,
          pollEveryMinutes: source.pollEveryMinutes,
          enabled: source.enabled,
          notify: source.notify,
          sourceRole,
          urlIncludes: source.urlIncludes,
          registryVersion: args.registryVersion,
          nextPollAt: sourceChanged ? args.now : existing.nextPollAt,
          failureCount: sourceChanged ? 0 : existing.failureCount,
          lastError: sourceChanged ? "" : existing.lastError,
        };
        await ctx.db.patch(existing._id, sourceChanged
          ? {
              ...patch,
              lastContentHash: "",
              etag: "",
              lastModified: "",
            }
          : patch);
      } else {
        await ctx.db.insert("sources", {
          ...source,
          sourceRole,
          registryVersion: args.registryVersion,
          nextPollAt: args.now,
          failureCount: 0,
        });
      }
    }

    await disableStaleSources(ctx, configuredSourceIds);
  },
});

async function disableStaleSources(
  ctx: MutationCtx,
  configuredSourceIds: Set<string>,
) {
  const enabledSources = await ctx.db
    .query("sources")
    .withIndex("by_next_poll", (q) => q.eq("enabled", true))
    .take(STALE_SOURCE_DISABLE_BATCH_SIZE);

  const staleIds = new Set(findStaleSourcesToDisable(configuredSourceIds, enabledSources));

  for (const source of enabledSources) {
    if (!staleIds.has(source.sourceId)) {
      continue;
    }

    await ctx.db.patch(source._id, {
      enabled: false,
      notify: false,
      failureCount: 0,
      lastError: "disabled: source removed from registry",
    });
  }
}

function normalizeSourceRole(
  sourceRole: string | undefined,
  notify: boolean,
): "sendable" | "discovery" {
  if (sourceRole === "sendable" || sourceRole === "discovery") {
    return sourceRole;
  }

  return notify ? "sendable" : "discovery";
}

export const getDueSources = internalQuery({
  args: { now: v.number(), limit: v.number() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("sources")
      .withIndex("by_next_poll", (q) => q.eq("enabled", true).lte("nextPollAt", args.now))
      .take(args.limit);
  },
});

export const recordPollSuccess = internalMutation({
  args: {
    sourceId: v.string(),
    now: v.number(),
    statusCode: v.number(),
    contentHash: v.optional(v.string()),
    etag: v.optional(v.string()),
    lastModified: v.optional(v.string()),
    parsedSignals: v.array(
      v.object({
        title: v.string(),
        url: v.optional(v.string()),
        summary: v.optional(v.string()),
        modelNames: v.array(v.string()),
        fingerprint: v.string(),
        confidence: v.string(),
        signalType: v.string(),
        shouldNotify: v.boolean(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const source = await ctx.db
      .query("sources")
      .withIndex("by_source_id", (q) => q.eq("sourceId", args.sourceId))
      .unique();

    if (!source) {
      return { createdSignals: 0, notificationsToSend: [] };
    }

    const isBaseline = !source.lastContentHash;
    const notificationsToSend = [];
    let createdSignals = 0;
    const createdSignalFingerprints: string[] = [];

    for (const signal of args.parsedSignals) {
      const existingSignal = await ctx.db
        .query("signals")
        .withIndex("by_fingerprint", (q) => q.eq("fingerprint", signal.fingerprint))
        .unique();

      if (existingSignal) continue;

      await ctx.db.insert("signals", {
        fingerprint: signal.fingerprint,
        provider: source.provider,
        sourceId: source.sourceId,
        sourceLabel: source.label,
        sourceUrl: source.url,
        title: signal.title,
        url: signal.url,
        summary: signal.summary,
        modelNames: signal.modelNames,
        confidence: signal.confidence,
        signalType: signal.signalType,
        firstSeenAt: args.now,
        lastSeenAt: args.now,
        rawHash: args.contentHash ?? "",
        notified: false,
        baseline: isBaseline,
      });
      createdSignals += 1;
      createdSignalFingerprints.push(signal.fingerprint);

      for (const modelName of signal.modelNames) {
        await upsertModel(ctx, source.provider, modelName, args.now);
      }

      if (!isBaseline && signal.shouldNotify) {
        notificationsToSend.push({
          fingerprint: signal.fingerprint,
          provider: source.provider,
          title: signal.title,
          url: signal.url,
          sourceLabel: source.label,
          confidence: signal.confidence,
          modelNames: signal.modelNames,
        });
      }
    }

    await ctx.db.patch(source._id, {
      nextPollAt: nextPollAt(source, args.now),
      lastPolledAt: args.now,
      lastSuccessAt: args.now,
      lastContentHash: args.contentHash ?? source.lastContentHash,
      etag: args.etag ?? source.etag,
      lastModified: args.lastModified ?? source.lastModified,
      failureCount: 0,
      lastError: "",
    });

    return { createdSignals, createdSignalFingerprints, notificationsToSend };
  },
});

/**
 * Ends a poll run in one transaction: notes the sources without news and the
 * failed ones, and starts the next steps only if there is work for them.
 */
export const finishPoll = internalMutation({
  args: {
    now: v.number(),
    unchanged: v.array(
      v.object({
        id: v.id("sources"),
        contentHash: v.optional(v.string()),
        etag: v.optional(v.string()),
        lastModified: v.optional(v.string()),
      }),
    ),
    failures: v.array(
      v.object({ sourceId: v.string(), error: v.string(), statusCode: v.optional(v.number()) }),
    ),
  },
  handler: async (ctx, args) => {
    for (const { id, ...seen } of args.unchanged) {
      const source = await ctx.db.get("sources", id);
      if (!source) continue;
      await ctx.db.patch("sources", id, {
        nextPollAt: nextPollAt(source, args.now),
        lastPolledAt: args.now,
        lastSuccessAt: args.now,
        lastContentHash: seen.contentHash ?? source.lastContentHash,
        etag: seen.etag ?? source.etag,
        lastModified: seen.lastModified ?? source.lastModified,
        failureCount: 0,
        lastError: "",
      });
    }

    const notificationsToSend = [];
    for (const failure of args.failures) {
      const notification = await recordFailure(ctx, failure, args.now);
      if (notification) notificationsToSend.push(notification);
    }

    const now = Date.now();
    if (await hasDueClassification(ctx, now)) {
      await ctx.scheduler.runAfter(0, internal.polling.classifyPendingArticles, {});
    }
    if (
      process.env.RADAR_TELEGRAM_SEND_ENABLED === "true" &&
      (await findDueDeliveries(ctx, now)).length > 0
    ) {
      await ctx.scheduler.runAfter(0, internal.delivery.processApprovedReleaseDeliveries, {});
    }

    return { notificationsToSend };
  },
});

async function recordFailure(
  ctx: MutationCtx,
  failure: { sourceId: string; error: string; statusCode?: number },
  now: number,
) {
  const source = await ctx.db
    .query("sources")
    .withIndex("by_source_id", (q) => q.eq("sourceId", failure.sourceId))
    .unique();
  if (!source) return null;

  const failureCount = source.failureCount + 1;
  await ctx.db.patch(source._id, {
    nextPollAt: nextPollAt(source, now),
    lastPolledAt: now,
    failureCount,
    lastError: failure.statusCode ? `${failure.statusCode}: ${failure.error}` : failure.error,
  });
  if (failureCount !== 10) return null;

  // The time keeps a second outage of the same source apart from the first one.
  const fingerprint = `${source.sourceId}:failure:${now}`;
  await ctx.db.insert("signals", {
    fingerprint,
    provider: source.provider,
    sourceId: source.sourceId,
    sourceLabel: source.label,
    sourceUrl: source.url,
    title: `${source.label} failed 10 times`,
    url: source.url,
    modelNames: [],
    confidence: "weak_page_change",
    signalType: "source_failure",
    firstSeenAt: now,
    lastSeenAt: now,
    rawHash: "",
    notified: false,
    baseline: false,
  });
  return {
    fingerprint,
    sourceId: source.sourceId,
    sourceLabel: source.label,
    failureError: failure.error,
  };
}

export const recordNotification = internalMutation({
  args: {
    fingerprint: v.optional(v.string()),
    channel: v.string(),
    status: v.string(),
    error: v.optional(v.string()),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("notifications", {
      signalFingerprint: args.fingerprint,
      channel: args.channel,
      status: args.status,
      error: args.error,
      createdAt: args.now,
    });

    if (args.fingerprint && args.status === "sent") {
      const signal = await ctx.db
        .query("signals")
        .withIndex("by_fingerprint", (q) => q.eq("fingerprint", args.fingerprint!))
        .unique();

      if (signal) {
        await ctx.db.patch(signal._id, { notified: true });
      }
    }
  },
});

async function upsertModel(
  ctx: MutationCtx,
  provider: string,
  name: string,
  now: number,
) {
  const normalizedName = normalizeModelName(provider, name);
  const existing = await ctx.db
    .query("models")
    .withIndex("by_normalized_name", (q) => q.eq("normalizedName", normalizedName))
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      lastSeenAt: now,
      sourceCount: existing.sourceCount + 1,
      aliases: existing.aliases.includes(name) ? existing.aliases : [...existing.aliases, name],
    });
    return;
  }

  await ctx.db.insert("models", {
    normalizedName,
    provider,
    name,
    aliases: [name],
    firstSeenAt: now,
    lastSeenAt: now,
    sourceCount: 1,
  });
}
