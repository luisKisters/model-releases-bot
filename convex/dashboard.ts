import { ConvexError, v } from "convex/values";
import { query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";

function secretsStatus() {
  return {
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    deepseek: Boolean(process.env.DEEPSEEK_API_KEY),
    openrouter: Boolean(process.env.OPENROUTER_API_KEY),
    artificialAnalysis: Boolean(process.env.ARTIFICIAL_ANALYSIS_API_KEY),
  };
}

// Anyone can call these queries, not only the page. So each one checks the
// password itself. There is no limit on attempts, so the password must be long.
const MIN_PASSWORD_LENGTH = 16;

function checkPassword(password: string): "granted" | "wrong_password" | "not_set_up" {
  const expected = (process.env.DASHBOARD_PASSWORD ?? "").trim();
  if (expected.length < MIN_PASSWORD_LENGTH) return "not_set_up";
  return isSameText(password.trim(), expected) ? "granted" : "wrong_password";
}

/** Always compares every character, so the time does not show how many were right. */
function isSameText(actual: string, expected: string): boolean {
  let difference = actual.length ^ expected.length;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

function requireAccess(password: string) {
  if (checkPassword(password) !== "granted") throw new ConvexError("Login required");
}

const accessArgs = { password: v.string() };

export const access = query({
  args: accessArgs,
  handler: async (_ctx, args) => checkPassword(args.password),
});

/** Sources change with every poll, so they have a query of their own. */
export const sources = query({
  args: accessArgs,
  handler: async (ctx, args) => {
    requireAccess(args.password);
    // All sources, including disabled ones, so that they appear as greyed rows.
    const all = await ctx.db.query("sources").take(500);
    const active = all.filter((source) => source.enabled);
    return {
      sources: all
        .map(({ _id, provider, label, url, enabled, failureCount, lastError, lastPolledAt }) => ({
          _id, provider, label, url, enabled, failureCount, lastError, lastPolledAt,
        }))
        .sort(
          (a, b) =>
            Number(b.enabled) - Number(a.enabled) ||
            Number(b.failureCount > 0) - Number(a.failureCount > 0) ||
            a.provider.localeCompare(b.provider) ||
            a.label.localeCompare(b.label),
        ),
      activeSourceCount: active.length,
      disabledSourceCount: all.length - active.length,
      failedSourceCount: active.filter((source) => source.failureCount > 0).length,
    };
  },
});

export const overview = query({
  args: accessArgs,
  handler: async (ctx, args) => {
    requireAccess(args.password);
    const [
      signals,
      models,
      notifications,
      releaseCandidates,
      verifiedNotes,
    ] = await Promise.all([
      ctx.db.query("signals").withIndex("by_first_seen").order("desc").take(40),
      ctx.db.query("models").withIndex("by_last_seen").order("desc").take(20),
      ctx.db.query("notifications").withIndex("by_created").order("desc").take(30),
      latestCheckedCandidates(ctx),
      ctx.db.query("verifiedReleaseNotes").withIndex("by_created").order("desc").take(20),
    ]);

    // Cost totals per release candidate
    const candidatesWithCost = await Promise.all(
      releaseCandidates.map(async (candidate) => {
        const usageRows = await ctx.db
          .query("llmUsageRecords")
          .withIndex("by_candidate", (q) => q.eq("releaseCandidateId", candidate._id))
          .collect();
        const totalCostUsd = usageRows.reduce((sum, r) => sum + r.estimatedCostUsd, 0);

        const evidenceDocs = await ctx.db
          .query("evidenceDocuments")
          .withIndex("by_candidate", (q) => q.eq("releaseCandidateId", candidate._id))
          .take(10);

        return {
          ...candidate,
          totalCostUsd,
          evidenceDocUrls: evidenceDocs.map((d) => d.url),
        };
      }),
    );

    // Verifier findings for each verified note
    const verifiedNotesWithFindings = await Promise.all(
      verifiedNotes.map(async (note) => {
        const findings = await ctx.db
          .query("verifierFindings")
          .withIndex("by_release_note", (q) => q.eq("verifiedReleaseNoteId", note._id))
          .take(20);
        return { ...note, findings };
      }),
    );

    // Last successful Telegram send
    const lastSentNotification = notifications.find((n) => n.status === "sent") ?? null;

    // Eval score summary — derive from verifiedReleaseNotes stats
    const verifiedCount = verifiedNotes.filter((n) => n.verifierStatus === "verified").length;
    const rejectedCount = verifiedNotes.filter((n) => n.verifierStatus === "rejected").length;
    const totalUnsupported = verifiedNotes.reduce((s, n) => s + n.unsupportedCount, 0);
    const evalScoreSummary = {
      verifiedNoteCount: verifiedCount,
      rejectedNoteCount: rejectedCount,
      totalUnsupportedClaims: totalUnsupported,
    };

    const secrets = secretsStatus();
    const missingSecrets = (
      Object.entries(secrets) as Array<[keyof typeof secrets, boolean]>
    )
      .filter(([, configured]) => !configured)
      .map(([key]) => key);

    return {
      // Secrets status (no values, only presence)
      telegramConfigured: secrets.telegram,
      telegramSendsEnabled: process.env.RADAR_TELEGRAM_SEND_ENABLED === "true",
      secrets,
      missingSecrets,

      signals,
      models,
      notifications,
      lastSentNotification,

      // Release candidates with evidence and costs
      releaseCandidates: candidatesWithCost,

      // Verified release notes with verifier findings
      verifiedNotes: verifiedNotesWithFindings,

      // Summary counts
      latestSignalCount: signals.length,
      latestModelCount: models.length,
      evalScoreSummary,
    };
  },
});

/**
 * The latest articles that the classifier has read or will read. Everything
 * else in the table is only remembered: posts of the first poll, old posts and
 * pages that cannot announce a release.
 */
async function latestCheckedCandidates(ctx: QueryCtx) {
  const lists = await Promise.all([
    ...(["pending", "done", "failed"] as const).map((status) =>
      ctx.db
        .query("releaseCandidates")
        .withIndex("by_classification_status", (q) => q.eq("classificationStatus", status))
        .order("desc")
        .take(20),
    ),
    // Releases from before the classification queue have no classification status.
    ctx.db
      .query("releaseCandidates")
      .withIndex("by_status", (q) => q.eq("status", "verified"))
      .order("desc")
      .take(20),
    ...(["pending", "failed"] as const).map((deliveryStatus) =>
      ctx.db
        .query("releaseCandidates")
        .withIndex("by_status_and_delivery_status_and_next_attempt", (q) =>
          q.eq("status", "pending").eq("deliveryStatus", deliveryStatus),
        )
        .order("desc")
        .take(20),
    ),
  ]);
  return [...new Map(lists.flat().map((candidate) => [candidate._id, candidate])).values()]
    .sort((a, b) => b._creationTime - a._creationTime)
    .slice(0, 20);
}
