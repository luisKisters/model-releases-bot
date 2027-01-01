import { internalAction } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { stableHash } from "../src/lib/radar/hash";
import { hasOldContentHash, pollSource } from "../src/lib/radar/poller";
import { sourceRegistry } from "../src/lib/radar/sources";
import { fetchArticle } from "../src/lib/radar/articleFetch";
import { evaluateClassifierEligibility } from "../src/lib/radar/articleGate";
import {
  buildReleaseClassifierEvidence,
  runReleaseClassifier,
} from "../src/lib/radar/classifier";
import { isStaleRelease } from "../src/lib/radar/dates";
import { buildReleaseDeliveryKey } from "../src/lib/radar/deliveryKey";
import { CostTracker, createLlmRouter } from "../src/lib/radar/llm";
import { sendSourceFailureAlert } from "../src/lib/radar/telegram";
import type { ParsedSignal, PollSourceInput, PollSuccess, SignalConfidence, SignalType, SourceParser } from "../src/lib/radar/types";

const REGISTRY_VERSION = stableHash(JSON.stringify(sourceRegistry));
const TELEGRAM_SEND_SPACING_MS = 3200;
const POLL_BATCH_LIMIT = 40;
const POLL_CONCURRENCY = 6;
const CLASSIFY_BATCH_LIMIT = 16;
const CLASSIFY_CONCURRENCY = 4;
// After a longer gap, "not seen before" no longer means "new".
const POLL_GAP_MS = 3 * 24 * 60 * 60_000;

export const pollDueSources = internalAction({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();

    // The list of sources is part of the code, so it changes only with a deploy.
    const due = { now, limit: POLL_BATCH_LIMIT };
    let dueSources: Doc<"sources">[] = await ctx.runQuery(internal.registry.getDueSources, due);
    if (dueSources.length === 0 || dueSources.some((source) => source.registryVersion !== REGISTRY_VERSION)) {
      await ctx.runMutation(internal.registry.syncSources, {
        sources: sourceRegistry,
        registryVersion: REGISTRY_VERSION,
        now,
      });
      dueSources = await ctx.runQuery(internal.registry.getDueSources, due);
    }

    const results = await mapWithConcurrency(dueSources, POLL_CONCURRENCY, async (source) => ({
      source,
      result: await pollSource(toPollInput(source)),
    }));

    // Two sources can list the same new article. Only the first entry is stored,
    // so start with the sources that give a date.
    const hasDate = ({ result }: (typeof results)[number]) =>
      result.ok && result.parsedSignals.some((signal) => signal.publishedAt);
    results.sort((left, right) => Number(hasDate(right)) - Number(hasDate(left)));

    const unchanged: Array<Pick<PollSuccess, "contentHash" | "etag" | "lastModified"> & { id: Id<"sources"> }> = [];
    const failures: Array<{ sourceId: string; error: string; statusCode?: number }> = [];

    for (const { source, result } of results) {
      if (!result.ok) {
        failures.push({ sourceId: result.sourceId, error: result.error, statusCode: result.statusCode });
        continue;
      }
      const { contentHash, etag, lastModified, parsedSignals } = result;
      if (!result.changed) {
        unchanged.push({ id: source._id, contentHash, etag, lastModified });
        continue;
      }

      try {
        // Queue articles before the content hash is stored. If this action stops
        // in between, the next poll sees the page as changed and tries again.
        await ctx.runMutation(internal.releases.recordDiscoveredArticles, {
          provider: source.provider,
          sourceId: source.sourceId,
          sourceUrl: source.url,
          now,
          articles: parsedSignals.map((signal) => toDiscoveredArticle(source, signal, now)),
        });
        await ctx.runMutation(internal.registry.recordPollSuccess, {
          sourceId: source.sourceId,
          now,
          statusCode: result.statusCode,
          contentHash,
          etag,
          lastModified,
          parsedSignals: parsedSignals.map(({ publishedAt: _publishedAt, ...signal }) => signal),
        });
      } catch (error) {
        // One source that cannot be stored must not stop the others.
        failures.push({
          sourceId: source.sourceId,
          error: `Could not be stored: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    const { notificationsToSend } = await ctx.runMutation(internal.registry.finishPoll, {
      now,
      unchanged,
      failures,
    });

    if (process.env.RADAR_TELEGRAM_SEND_ENABLED !== "true") return;
    let lastTelegramSendAt = 0;
    for (const notification of notificationsToSend) {
      lastTelegramSendAt = await waitForTelegramPace(lastTelegramSendAt);
      const sent = await sendSourceFailureAlert({
        sourceId: notification.sourceId,
        sourceLabel: notification.sourceLabel,
        error: notification.failureError,
        timestamp: new Date().toISOString(),
      });
      await ctx.runMutation(internal.registry.recordNotification, {
        fingerprint: notification.fingerprint,
        channel: "telegram",
        status: sent.ok ? "sent" : "failed",
        error: sent.error,
        now: Date.now(),
      });
    }
  },
});

export const classifyPendingArticles = internalAction({
  args: {},
  handler: async (ctx): Promise<{ classified: number; approved: number }> => {
    const candidates: Doc<"releaseCandidates">[] = await ctx.runMutation(
      internal.releases.claimPendingClassifications,
      { now: Date.now(), limit: CLASSIFY_BATCH_LIMIT },
    );

    const approvals = await mapWithConcurrency(candidates, CLASSIFY_CONCURRENCY, async (candidate) => {
      try {
        const decision = await classifyArticle(candidate);
        const result: { approved: boolean } = await ctx.runMutation(
          internal.releases.finishClassification,
          { id: candidate._id, ...decision, now: Date.now() },
        );
        return result.approved;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Classification failed for ${candidate.canonicalArticleUrl}, will retry: ${detail}`);
        await ctx.runMutation(internal.releases.failClassification, {
          id: candidate._id,
          error: detail,
          now: Date.now(),
        });
        return false;
      }
    });

    const approved = approvals.filter(Boolean).length;
    if (approved > 0 && process.env.RADAR_TELEGRAM_SEND_ENABLED === "true") {
      await ctx.scheduler.runAfter(0, internal.delivery.processApprovedReleaseDeliveries, {});
    }
    return { classified: candidates.length, approved };
  },
});

function toDiscoveredArticle(source: Doc<"sources">, signal: ParsedSignal, now: number) {
  const url = signal.url ?? source.url;
  const eligibility = evaluateClassifierEligibility({
    provider: source.provider,
    title: signal.title,
    url,
    summary: signal.summary,
  });
  const resumedAfterGap = now - (source.lastSuccessAt ?? 0) > POLL_GAP_MS;
  // The same is true for the first poll with new parsers, which can find old
  // articles that the former ones did not see.
  // An empty hash means that the URL or parser of a known source changed.
  const unsure =
    resumedAfterGap || source.lastContentHash === "" || hasOldContentHash(source.lastContentHash);
  const baseline = source.lastContentHash === undefined || (unsure && !signal.publishedAt);

  let skipReason: string | null = null;
  if (!eligibility.eligible) skipReason = eligibility.reason;
  else if (baseline) skipReason = "baseline";
  // Labs also publish with an old date in the feed. On a source that is read all
  // the time, a new URL is news, so let the classification check the page itself.
  else if (unsure && isStaleRelease(signal.publishedAt, now)) skipReason = "stale_article";

  return {
    url,
    lab: eligibility.lab ?? source.provider,
    title: signal.title,
    summary: signal.summary,
    modelNames: signal.modelNames,
    publishedAt: signal.publishedAt,
    skipReason,
    baseline,
  };
}

async function classifyArticle(candidate: Doc<"releaseCandidates">) {
  const { fetched, article, publishedAt: articleDate } = await fetchArticle(candidate.canonicalArticleUrl, {
    timeoutMs: 15_000,
    maxRetries: 1,
  });
  const destination = evaluateClassifierEligibility({
    provider: candidate.provider,
    title: `${candidate.title} ${article.title ?? ""}`,
    url: fetched.finalUrl,
    summary: candidate.summary,
  });
  // A page that is not public yet often redirects to the listing, so retry.
  if (!destination.eligible) {
    throw new Error(`Article redirected to ${fetched.finalUrl} (${destination.reason}).`);
  }
  // Either date can be too early, so the later one counts.
  const publishedAt = [candidate.publishedAt, articleDate].filter((date) => date !== undefined).sort().at(-1);
  // Some labs put the site root as canonical URL on every page. Such a URL
  // would make all their articles look like duplicates of each other.
  const canonicalUrl = article.canonicalUrl ?? undefined;
  const resolvedUrl =
    canonicalUrl &&
    canonicalUrl !== candidate.canonicalArticleUrl &&
    !new URL(candidate.canonicalArticleUrl).hash &&
    evaluateClassifierEligibility({
      provider: candidate.provider,
      title: `${candidate.title} ${article.title ?? ""}`,
      url: canonicalUrl,
      summary: candidate.summary,
    }).eligible
      ? canonicalUrl
      : undefined;

  // Without a date, only the waiting time can show that it is old.
  const foundAt = candidate._creationTime;
  if (isStaleRelease(publishedAt ?? new Date(foundAt).toISOString(), Date.now(), foundAt)) {
    return {
      approved: false,
      reason: `Article is too old (published ${publishedAt ?? "at an unknown date"}, found ${new Date(foundAt).toISOString()}).`,
      modelNames: [],
      deliveryKey: "",
      publishedAt,
      resolvedUrl,
    };
  }

  const output = await runReleaseClassifier(
    {
      lab: candidate.lab,
      title: article.title ?? candidate.title,
      articleText: buildReleaseClassifierEvidence({
        title: candidate.title,
        articleBody: article.body,
        summary: candidate.summary,
      }),
    },
    createLlmRouter({ deepseekApiKey: process.env.DEEPSEEK_API_KEY, timeoutMs: 30_000 }),
    new CostTracker(readClassifierCostCap()),
  );

  return {
    approved: output.is_new_model_release,
    reason: output.reason,
    modelNames: output.model_names,
    deliveryKey: buildReleaseDeliveryKey(candidate.provider, output.model_names, candidate.title),
    publishedAt,
    resolvedUrl,
  };
}

async function mapWithConcurrency<Input, Output>(
  items: Input[],
  concurrency: number,
  run: (item: Input) => Promise<Output>,
): Promise<Output[]> {
  const results = new Array<Output>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

function readClassifierCostCap(): number {
  const configured = Number(process.env.MODEL_RELEASES_MAX_COST_USD ?? "1");
  return Number.isFinite(configured) && configured > 0 ? configured : 1;
}

function toPollInput(source: {
  sourceId: string;
  provider: string;
  label: string;
  url: string;
  parser: string;
  confidence: string;
  signalType: string;
  pollEveryMinutes: number;
  enabled: boolean;
  notify: boolean;
  sourceRole?: string;
  urlIncludes?: string[];
  lastContentHash?: string;
  etag?: string;
  lastModified?: string;
}): PollSourceInput {
  return {
    ...source,
    parser: source.parser as SourceParser,
    confidence: source.confidence as SignalConfidence,
    signalType: source.signalType as SignalType,
    // DB rows pre-dating the sourceRole field default to sendable to preserve
    // existing notify behaviour. New syncs will always store the real role.
    sourceRole: normalizeSourceRole(source.sourceRole, source.notify),
  };
}

async function waitForTelegramPace(lastTelegramSendAt: number) {
  const now = Date.now();
  const waitMs = Math.max(0, TELEGRAM_SEND_SPACING_MS - (now - lastTelegramSendAt));
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return Date.now();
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
