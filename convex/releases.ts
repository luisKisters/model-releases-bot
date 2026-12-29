import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
} from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { isStaleRelease } from "../src/lib/radar/dates";
import { canonicalDeliveryKey } from "../src/lib/radar/deliveryKey";

// ─── Validators ───────────────────────────────────────────────────────────────

const gateResultValidator = v.object({
  shouldSend: v.boolean(),
  reasons: v.array(v.string()),
});

const evidenceDocumentInputValidator = v.object({
  url: v.string(),
  canonicalUrl: v.optional(v.string()),
  kind: v.union(
    v.literal("system_card"),
    v.literal("model_card"),
    v.literal("safety_card"),
    v.literal("technical_report"),
    v.literal("pdf"),
    v.literal("model_repo"),
    v.literal("model_docs"),
  ),
  fetchStatus: v.union(v.literal("ok"), v.literal("failed"), v.literal("skipped")),
  fetchError: v.optional(v.string()),
  pageCount: v.optional(v.number()),
});

const evidenceChunkInputValidator = v.object({
  chunkId: v.string(),
  sourceUrl: v.string(),
  topic: v.union(
    v.literal("overview"),
    v.literal("capabilities"),
    v.literal("benchmarks_evals"),
    v.literal("safety"),
    v.literal("misuse_limitations"),
    v.literal("deployment"),
    v.literal("data_training"),
    v.literal("pricing_api"),
    v.literal("unknown_other"),
  ),
  pageNumber: v.optional(v.number()),
  text: v.string(),
});

const benchmarkRowInputValidator = v.object({
  name: v.string(),
  value: v.optional(v.string()),
  source: v.union(
    v.literal("vendor_article"),
    v.literal("system_card"),
    v.literal("technical_report"),
    v.literal("artificial_analysis"),
    v.literal("official_benchmark"),
    v.literal("other"),
  ),
  status: v.union(
    v.literal("supported"),
    v.literal("contradicted"),
    v.literal("missing"),
    v.literal("not_comparable"),
  ),
  sourceUrl: v.optional(v.string()),
  notes: v.optional(v.string()),
});

const llmUsageInputValidator = v.object({
  stage: v.string(),
  modelId: v.string(),
  promptTokens: v.number(),
  completionTokens: v.number(),
  cacheHitTokens: v.number(),
  providerResponseId: v.optional(v.string()),
  estimatedCostUsd: v.number(),
});

const verifierFindingInputValidator = v.object({
  claim: v.string(),
  issue: v.union(
    v.literal("unsupported_strength"),
    v.literal("unsupported_benchmark"),
    v.literal("missing_weakness"),
    v.literal("wrong_source_url"),
    v.literal("stale_article_url"),
    v.literal("invented_safety_claim"),
    v.literal("other"),
  ),
  detail: v.string(),
  severity: v.union(v.literal("block"), v.literal("warn")),
});

const deliveryStatusValidator = v.union(
  v.literal("pending"),
  v.literal("sending"),
  v.literal("sent"),
  v.literal("duplicate"),
  v.literal("failed"),
);

// ─── Candidate queries ────────────────────────────────────────────────────────

export const getCandidateByCanonicalUrl = internalQuery({
  args: { canonicalArticleUrl: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("releaseCandidates")
      .withIndex("by_canonical_url", (q) =>
        q.eq("canonicalArticleUrl", args.canonicalArticleUrl),
      )
      .unique();
  },
});

export const getPendingCandidates = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("releaseCandidates")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .take(args.limit);
  },
});

/** Approved releases that wait for Telegram and may be tried now, newest first. */
export async function findDueDeliveries(ctx: QueryCtx, now: number) {
  const due = await Promise.all(
    (["pending", "verified"] as const).flatMap((status) =>
      // "sending" is due only after its lease, so only if that run has died.
      (["pending", "failed", "sending"] as const).map((deliveryStatus) =>
        ctx.db
          .query("releaseCandidates")
          .withIndex("by_status_and_delivery_status_and_next_attempt", (q) =>
            q.eq("status", status).eq("deliveryStatus", deliveryStatus).lte("deliveryNextAttemptAt", now),
          )
          .take(10),
      ),
    ),
  );
  return due
    .flat()
    .filter((candidate) => candidate.gateResult.shouldSend && !candidate.baseline)
    .sort((left, right) => right._creationTime - left._creationTime);
}

export async function hasDueClassification(ctx: QueryCtx, now: number): Promise<boolean> {
  const next = await ctx.db
    .query("releaseCandidates")
    .withIndex("by_classification_status_and_next_attempt", (q) =>
      q.eq("classificationStatus", "pending").lte("classificationNextAttemptAt", now),
    )
    .first();
  return next !== null;
}

export const getPendingApprovedDeliveries = internalQuery({
  args: { now: v.number(), limit: v.number() },
  handler: async (ctx, args) =>
    (await findDueDeliveries(ctx, args.now)).slice(0, Math.max(0, Math.min(args.limit, 25))),
});

export const getCandidateById = internalQuery({
  args: { id: v.id("releaseCandidates") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.id);
  },
});

export const getReleaseNoteByCanonicalUrl = internalQuery({
  args: { canonicalArticleUrl: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("verifiedReleaseNotes")
      .withIndex("by_canonical_url", (q) =>
        q.eq("canonicalArticleUrl", args.canonicalArticleUrl),
      )
      .unique();
  },
});

export const getReleaseNoteByCandidate = internalQuery({
  args: { releaseCandidateId: v.id("releaseCandidates") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("verifiedReleaseNotes")
      .withIndex("by_candidate", (q) =>
        q.eq("releaseCandidateId", args.releaseCandidateId),
      )
      .unique();
  },
});

// ─── Candidate mutations ──────────────────────────────────────────────────────

export const createOrSkipCandidate = internalMutation({
  args: {
    canonicalArticleUrl: v.string(),
    lab: v.string(),
    provider: v.string(),
    sourceId: v.string(),
    sourceUrl: v.string(),
    title: v.string(),
    summary: v.optional(v.string()),
    modelNames: v.array(v.string()),
    releaseDate: v.optional(v.string()),
    gateResult: gateResultValidator,
    baseline: v.boolean(),
    deliveryKey: v.optional(v.string()),
    now: v.number(),
  },
  handler: async (ctx, args): Promise<{ id: Id<"releaseCandidates">; created: boolean }> => {
    const existing = await ctx.db
      .query("releaseCandidates")
      .withIndex("by_canonical_url", (q) =>
        q.eq("canonicalArticleUrl", args.canonicalArticleUrl),
      )
      .unique();

    if (existing) {
      return { id: existing._id, created: false };
    }

    const id = await ctx.db.insert("releaseCandidates", {
      canonicalArticleUrl: args.canonicalArticleUrl,
      lab: args.lab,
      provider: args.provider,
      sourceId: args.sourceId,
      sourceUrl: args.sourceUrl,
      title: args.title,
      summary: args.summary,
      discoveredAt: args.now,
      modelNames: args.modelNames,
      releaseDate: args.releaseDate,
      gateResult: args.gateResult,
      status: "pending",
      baseline: args.baseline,
      deliveryStatus: args.gateResult.shouldSend && !args.baseline ? "pending" : undefined,
      deliveryKey: args.deliveryKey,
      deliveryAttemptCount: 0,
    });

    return { id, created: true };
  },
});

export const recordDiscoveredArticles = internalMutation({
  args: {
    provider: v.string(),
    sourceId: v.string(),
    sourceUrl: v.string(),
    now: v.number(),
    articles: v.array(
      v.object({
        url: v.string(),
        lab: v.string(),
        title: v.string(),
        summary: v.optional(v.string()),
        modelNames: v.array(v.string()),
        publishedAt: v.optional(v.string()),
        // Null queues the article for classification.
        skipReason: v.union(v.string(), v.null()),
        baseline: v.boolean(),
      }),
    ),
  },
  handler: async (ctx, args) => {
    let queued = 0;
    for (const article of args.articles) {
      if ((await findCandidatesByAnyUrl(ctx, article.url)).length > 0) continue;

      const queue = article.skipReason === null;
      await ctx.db.insert("releaseCandidates", {
        canonicalArticleUrl: article.url,
        lab: article.lab,
        provider: args.provider,
        sourceId: args.sourceId,
        sourceUrl: args.sourceUrl,
        title: article.title,
        summary: article.summary,
        discoveredAt: args.now,
        modelNames: article.modelNames,
        publishedAt: article.publishedAt,
        gateResult: {
          shouldSend: false,
          reasons: [article.skipReason ?? "awaiting_classification"],
        },
        status: queue ? "pending" : "rejected",
        baseline: article.baseline,
        deliveryAttemptCount: 0,
        ...(queue
          ? {
              classificationStatus: "pending" as const,
              classificationAttemptCount: 0,
              classificationNextAttemptAt: args.now,
            }
          : {}),
      });
      if (queue) queued += 1;
    }
    return { queued };
  },
});

// With the growing delays below, this is about 7 days, the same time for which
// isStaleRelease keeps a waiting article current. A shorter limit would lose every release of a longer outage.
const MAX_CLASSIFICATION_ATTEMPTS = 35;
const CLASSIFICATION_LEASE_MS = 10 * 60_000;
// Longer than an action can run. After it, a delivery that still says "sending"
// was cut off, and another run may take it over.
const DELIVERY_LEASE_MS = 15 * 60_000;

export const claimPendingClassifications = internalMutation({
  args: { now: v.number(), limit: v.number() },
  handler: async (ctx, args) => {
    const due = await ctx.db
      .query("releaseCandidates")
      .withIndex("by_classification_status_and_next_attempt", (q) =>
        q.eq("classificationStatus", "pending").lte("classificationNextAttemptAt", args.now),
      )
      .take(Math.max(0, Math.min(args.limit, 25)));

    const claimed = [];
    for (const candidate of due) {
      // A run that dies does not report its failure, so count its attempt here.
      if ((candidate.classificationAttemptCount ?? 0) >= MAX_CLASSIFICATION_ATTEMPTS) {
        await ctx.db.patch(candidate._id, {
          classificationStatus: "failed",
          classificationNextAttemptAt: undefined,
          status: "failed",
          error: "The classification was cut off too often.",
          processedAt: args.now,
        });
        continue;
      }
      claimed.push(candidate);
      // The lease keeps overlapping runs apart. If this run dies, the
      // candidate becomes due again by itself.
      await ctx.db.patch(candidate._id, {
        classificationAttemptCount: (candidate.classificationAttemptCount ?? 0) + 1,
        classificationNextAttemptAt: args.now + CLASSIFICATION_LEASE_MS,
      });
    }
    return claimed;
  },
});

export const finishClassification = internalMutation({
  args: {
    id: v.id("releaseCandidates"),
    approved: v.boolean(),
    reason: v.string(),
    modelNames: v.array(v.string()),
    deliveryKey: v.string(),
    publishedAt: v.optional(v.string()),
    resolvedUrl: v.optional(v.string()),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const candidate = await ctx.db.get("releaseCandidates", args.id);
    if (candidate?.classificationStatus !== "pending") return { approved: false };

    // Another candidate for this page blocks the approval only if it was itself
    // approved, or if it proves that the page is old. One that still waits,
    // failed or was rejected would otherwise lose the release for both.
    const urls = [candidate.canonicalArticleUrl, ...(args.resolvedUrl ? [args.resolvedUrl] : [])];
    const samePage = (
      await Promise.all(urls.map((url) => findCandidatesByAnyUrl(ctx, url)))
    ).flat();
    const original = samePage.find((other) =>
      other._id !== args.id &&
      (other.gateResult.shouldSend ||
        other.baseline ||
        isStaleRelease(other.publishedAt, args.now, other._creationTime)),
    );
    const approved = args.approved && !original;

    await ctx.db.patch("releaseCandidates", args.id, {
      classificationStatus: "done",
      classificationNextAttemptAt: undefined,
      publishedAt: args.publishedAt ?? candidate.publishedAt,
      resolvedUrl: original ? undefined : args.resolvedUrl,
      modelNames: args.modelNames.length > 0 ? args.modelNames : candidate.modelNames,
      gateResult: {
        shouldSend: approved,
        reasons: [
          original ? `duplicate_of: ${original.canonicalArticleUrl}` : `classifier: ${args.reason}`,
        ],
      },
      status: approved ? "pending" : "rejected",
      processedAt: args.now,
      ...(approved
        ? { deliveryStatus: "pending" as const, deliveryKey: args.deliveryKey, approvedAt: args.now }
        : {}),
    });
    return { approved };
  },
});

export const failClassification = internalMutation({
  args: { id: v.id("releaseCandidates"), error: v.string(), now: v.number() },
  handler: async (ctx, args) => {
    const candidate = await ctx.db.get("releaseCandidates", args.id);
    if (candidate?.classificationStatus !== "pending") return;

    const attempts = candidate.classificationAttemptCount ?? 1;
    const exhausted = attempts >= MAX_CLASSIFICATION_ATTEMPTS;
    const retryDelayMs = Math.min(6 * 60 * 60_000, 5 * 60_000 * 2 ** Math.max(0, attempts - 1));
    await ctx.db.patch("releaseCandidates", args.id, {
      classificationStatus: exhausted ? "failed" : "pending",
      classificationNextAttemptAt: exhausted ? undefined : args.now + retryDelayMs,
      gateResult: {
        shouldSend: false,
        reasons: [`classification_error: ${args.error}`],
      },
      ...(exhausted ? { status: "failed" as const, error: args.error, processedAt: args.now } : {}),
    });
  },
});

async function findCandidatesByAnyUrl(ctx: MutationCtx, url: string) {
  const [byListing, byResolved] = await Promise.all([
    ctx.db
      .query("releaseCandidates")
      .withIndex("by_canonical_url", (q) => q.eq("canonicalArticleUrl", url))
      .take(10),
    ctx.db
      .query("releaseCandidates")
      .withIndex("by_resolved_url", (q) => q.eq("resolvedUrl", url))
      .take(10),
  ]);
  return [...byListing, ...byResolved];
}

export const queueCandidateDelivery = internalMutation({
  args: {
    id: v.id("releaseCandidates"),
    deliveryKey: v.string(),
  },
  handler: async (ctx, args) => {
    const candidate = await ctx.db.get(args.id);
    if (!candidate || candidate.baseline || !candidate.gateResult.shouldSend) {
      return false;
    }
    await ctx.db.patch(args.id, {
      deliveryStatus: "pending",
      deliveryKey: args.deliveryKey,
      deliveryNextAttemptAt: 0,
      deliveryError: "",
    });
    return true;
  },
});

export const claimCandidateDelivery = internalMutation({
  args: {
    id: v.id("releaseCandidates"),
    deliveryKey: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const candidate = await ctx.db.get(args.id);
    if (
      !candidate ||
      candidate.baseline ||
      !candidate.gateResult.shouldSend ||
      !candidate.deliveryStatus ||
      !["pending", "failed", "sending"].includes(candidate.deliveryStatus) ||
      (candidate.deliveryNextAttemptAt ?? 0) > args.now
    ) {
      return { claimed: false as const, reason: "not_due" as const };
    }

    const deliveryKey = canonicalDeliveryKey(args.deliveryKey);
    const receipts = await findReceipts(ctx, deliveryKey);
    if (
      receipts.some((receipt) =>
        receipt.status === "sent" ||
        // Another article sent the alert and still owes its reply.
        (receipt.alertSent && receipt.releaseCandidateId !== args.id),
      )
    ) {
      await ctx.db.patch(args.id, {
        deliveryStatus: "duplicate",
        deliveryKey,
        deliveryAttemptedAt: args.now,
        deliveryError: "Already sent from another official source.",
      });
      return { claimed: false as const, reason: "duplicate" as const };
    }

    const active = receipts.find((receipt) =>
      receipt.status === "sending" && args.now - receipt.createdAt < 10 * 60_000,
    );
    if (active) {
      return { claimed: false as const, reason: "busy" as const };
    }

    const own = receipts.filter((receipt) => receipt.releaseCandidateId === args.id);
    for (const receipt of own) {
      if (receipt.status !== "sending") continue;
      await ctx.db.patch(receipt._id, { status: "failed", error: "The run stopped before it finished." });
    }

    const earlier = own.find((receipt) => receipt.alertSent || receipt.telegramMessageId !== undefined);
    const sentAlert = earlier && { messageId: earlier.telegramMessageId };

    const receiptId = await ctx.db.insert("notifications", {
      releaseCandidateId: args.id,
      releaseKey: deliveryKey,
      ...(sentAlert ? { alertSent: true, telegramMessageId: sentAlert.messageId } : {}),
      channel: "telegram",
      status: "sending",
      createdAt: args.now,
    });
    await ctx.db.patch(args.id, {
      deliveryStatus: "sending",
      deliveryKey,
      deliveryAttemptedAt: args.now,
      deliveryNextAttemptAt: args.now + DELIVERY_LEASE_MS,
      deliveryAttemptCount: (candidate.deliveryAttemptCount ?? 0) + 1,
      deliveryError: "",
    });
    return {
      claimed: true as const,
      receiptId,
      // Set if the alert arrived earlier and only the reply is still missing.
      sentAlert,
    };
  },
});

async function findReceipts(ctx: MutationCtx, deliveryKey: string) {
  const firstModel = deliveryKey.split("|")[0];
  const [present, former] = await Promise.all([
    ctx.db
      .query("notifications")
      .withIndex("by_release_key", (q) => q.eq("releaseKey", deliveryKey))
      .order("desc")
      .take(20),
    // Older keys can name a model twice, for example "openai:gpt-5|gpt-5".
    ctx.db
      .query("notifications")
      .withIndex("by_release_key", (q) =>
        q.gte("releaseKey", `${firstModel}|`).lt("releaseKey", `${firstModel}}`),
      )
      .order("desc")
      .take(50),
  ]);
  return [
    ...present,
    ...former.filter(({ releaseKey }) =>
      releaseKey !== deliveryKey && canonicalDeliveryKey(releaseKey ?? "") === deliveryKey,
    ),
  ];
}

export const saveSentAlert = internalMutation({
  args: { receiptId: v.id("notifications"), messageId: v.optional(v.number()) },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.receiptId, { alertSent: true, telegramMessageId: args.messageId });
  },
});

export const finishCandidateDelivery = internalMutation({
  args: {
    id: v.id("releaseCandidates"),
    receiptId: v.id("notifications"),
    status: deliveryStatusValidator,
    error: v.optional(v.string()),
    telegramMessageId: v.optional(v.number()),
    telegramReplyMessageId: v.optional(v.number()),
    releaseNoteId: v.optional(v.id("verifiedReleaseNotes")),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    if (args.status !== "sent" && args.status !== "failed") {
      throw new Error(`Invalid terminal delivery status: ${args.status}`);
    }
    const candidate = await ctx.db.get(args.id);
    const attempts = candidate?.deliveryAttemptCount ?? 1;
    const retryDelayMs = Math.min(6 * 60 * 60_000, 5 * 60_000 * 2 ** Math.max(0, attempts - 1));
    await ctx.db.patch(args.receiptId, {
      status: args.status,
      error: args.error,
      telegramMessageId: args.telegramMessageId,
      telegramReplyMessageId: args.telegramReplyMessageId,
      createdAt: args.now,
    });
    await ctx.db.patch(args.id, {
      deliveryStatus: args.status,
      deliveryAttemptedAt: args.now,
      deliveryNextAttemptAt: args.status === "failed" ? args.now + retryDelayMs : undefined,
      deliveryError: args.error ?? "",
    });
    if (args.releaseNoteId && args.status === "sent") {
      await ctx.db.patch(args.releaseNoteId, {
        notified: true,
        sentAt: args.now,
      });
    }
  },
});

export const markCandidateProcessing = internalMutation({
  args: { id: v.id("releaseCandidates"), now: v.number() },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { status: "processing", processedAt: args.now });
  },
});

export const markCandidateFailed = internalMutation({
  args: {
    id: v.id("releaseCandidates"),
    error: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      status: "failed",
      error: args.error,
      processedAt: args.now,
    });
  },
});

export const markCandidateRejected = internalMutation({
  args: {
    id: v.id("releaseCandidates"),
    reason: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      status: "rejected",
      error: args.reason,
      deliveryError: args.reason,
      processedAt: args.now,
    });
  },
});

// ─── Article snapshots ────────────────────────────────────────────────────────

export const upsertArticleSnapshot = internalMutation({
  args: {
    releaseCandidateId: v.id("releaseCandidates"),
    canonicalUrl: v.string(),
    finalUrl: v.string(),
    title: v.optional(v.string()),
    author: v.optional(v.string()),
    publisher: v.optional(v.string()),
    publishedAt: v.optional(v.string()),
    updatedAt: v.optional(v.string()),
    bodyPreview: v.string(),
    headings: v.array(v.string()),
    outboundLinkCount: v.number(),
    imageCount: v.number(),
    downloadableAssetCount: v.number(),
    reducedConfidence: v.boolean(),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("articleSnapshots")
      .withIndex("by_candidate", (q) =>
        q.eq("releaseCandidateId", args.releaseCandidateId),
      )
      .unique();

    const data = {
      releaseCandidateId: args.releaseCandidateId,
      canonicalUrl: args.canonicalUrl,
      finalUrl: args.finalUrl,
      title: args.title,
      author: args.author,
      publisher: args.publisher,
      publishedAt: args.publishedAt,
      updatedAt: args.updatedAt,
      bodyPreview: args.bodyPreview,
      headings: args.headings,
      outboundLinkCount: args.outboundLinkCount,
      imageCount: args.imageCount,
      downloadableAssetCount: args.downloadableAssetCount,
      reducedConfidence: args.reducedConfidence,
      fetchedAt: args.now,
    };

    if (existing) {
      await ctx.db.patch(existing._id, data);
      return existing._id;
    }

    return await ctx.db.insert("articleSnapshots", data);
  },
});

// ─── Evidence persistence ─────────────────────────────────────────────────────

export const insertEvidenceDocument = internalMutation({
  args: {
    releaseCandidateId: v.id("releaseCandidates"),
    document: evidenceDocumentInputValidator,
    chunks: v.array(evidenceChunkInputValidator),
    now: v.number(),
  },
  handler: async (ctx, args): Promise<Id<"evidenceDocuments">> => {
    const docId = await ctx.db.insert("evidenceDocuments", {
      releaseCandidateId: args.releaseCandidateId,
      url: args.document.url,
      canonicalUrl: args.document.canonicalUrl,
      kind: args.document.kind,
      fetchStatus: args.document.fetchStatus,
      fetchError: args.document.fetchError,
      pageCount: args.document.pageCount,
      fetchedAt: args.now,
    });

    for (const chunk of args.chunks) {
      await ctx.db.insert("evidenceChunks", {
        evidenceDocumentId: docId,
        releaseCandidateId: args.releaseCandidateId,
        chunkId: chunk.chunkId,
        sourceUrl: chunk.sourceUrl,
        topic: chunk.topic,
        pageNumber: chunk.pageNumber,
        text: chunk.text,
      });
    }

    return docId;
  },
});

// ─── Benchmark evidence ───────────────────────────────────────────────────────

export const insertBenchmarkRows = internalMutation({
  args: {
    releaseCandidateId: v.id("releaseCandidates"),
    rows: v.array(benchmarkRowInputValidator),
  },
  handler: async (ctx, args) => {
    for (const row of args.rows) {
      await ctx.db.insert("benchmarkEvidenceRows", {
        releaseCandidateId: args.releaseCandidateId,
        name: row.name,
        value: row.value,
        source: row.source,
        status: row.status,
        sourceUrl: row.sourceUrl,
        notes: row.notes,
      });
    }
  },
});

// ─── LLM usage ───────────────────────────────────────────────────────────────

export const insertLlmUsageRecords = internalMutation({
  args: {
    releaseCandidateId: v.id("releaseCandidates"),
    records: v.array(llmUsageInputValidator),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    for (const rec of args.records) {
      await ctx.db.insert("llmUsageRecords", {
        releaseCandidateId: args.releaseCandidateId,
        stage: rec.stage,
        modelId: rec.modelId,
        promptTokens: rec.promptTokens,
        completionTokens: rec.completionTokens,
        cacheHitTokens: rec.cacheHitTokens,
        providerResponseId: rec.providerResponseId,
        estimatedCostUsd: rec.estimatedCostUsd,
        recordedAt: args.now,
      });
    }
  },
});

// ─── Verified release note persistence ───────────────────────────────────────

export const persistVerifiedReleaseNote = internalMutation({
  args: {
    releaseCandidateId: v.id("releaseCandidates"),
    canonicalArticleUrl: v.string(),
    lab: v.string(),
    modelNames: v.array(v.string()),
    title: v.string(),
    releaseDate: v.optional(v.string()),
    plainTextMessage: v.string(),
    telegramMessage: v.string(),
    telegramReplyMessage: v.optional(v.string()),
    verifierStatus: v.union(
      v.literal("verified"),
      v.literal("rejected"),
      v.literal("unverified"),
    ),
    checkedClaims: v.number(),
    unsupportedCount: v.number(),
    totalCostUsd: v.number(),
    findings: v.array(verifierFindingInputValidator),
    now: v.number(),
  },
  handler: async (ctx, args): Promise<{
    noteId: Id<"verifiedReleaseNotes">;
    candidateStatus: "verified" | "rejected";
  }> => {
    const candidateStatus = args.verifierStatus === "verified" ? "verified" : "rejected";

    const noteId = await ctx.db.insert("verifiedReleaseNotes", {
      releaseCandidateId: args.releaseCandidateId,
      canonicalArticleUrl: args.canonicalArticleUrl,
      lab: args.lab,
      modelNames: args.modelNames,
      title: args.title,
      releaseDate: args.releaseDate,
      plainTextMessage: args.plainTextMessage,
      telegramMessage: args.telegramMessage,
      telegramReplyMessage: args.telegramReplyMessage,
      verifierStatus: args.verifierStatus,
      checkedClaims: args.checkedClaims,
      unsupportedCount: args.unsupportedCount,
      totalCostUsd: args.totalCostUsd,
      createdAt: args.now,
      notified: false,
    });

    for (const finding of args.findings) {
      await ctx.db.insert("verifierFindings", {
        verifiedReleaseNoteId: noteId,
        releaseCandidateId: args.releaseCandidateId,
        claim: finding.claim,
        issue: finding.issue,
        detail: finding.detail,
        severity: finding.severity,
      });
    }

    await ctx.db.patch(args.releaseCandidateId, {
      status: candidateStatus,
      processedAt: args.now,
    });

    return { noteId, candidateStatus };
  },
});

export const markReleaseNoteNotified = internalMutation({
  args: {
    noteId: v.id("verifiedReleaseNotes"),
    releaseCandidateId: v.id("releaseCandidates"),
    channel: v.string(),
    status: v.string(),
    error: v.optional(v.string()),
    now: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("notifications", {
      releaseCandidateId: args.releaseCandidateId,
      channel: args.channel,
      status: args.status,
      error: args.error,
      createdAt: args.now,
    });

    if (args.status === "sent") {
      await ctx.db.patch(args.noteId, { notified: true, sentAt: args.now });
    }
  },
});

// ─── Dashboard helpers ────────────────────────────────────────────────────────

export const getRecentReleaseCandidates = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("releaseCandidates")
      .withIndex("by_status", (q) => q.eq("status", "verified"))
      .order("desc")
      .take(args.limit);
  },
});

export const getRecentVerifiedNotes = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("verifiedReleaseNotes")
      .withIndex("by_created")
      .order("desc")
      .take(args.limit);
  },
});
