import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import {
  requireVerifiedV22Pair,
  runLiveReleasePipeline,
  type LiveReleasePipelineResult,
} from "../src/lib/radar/liveReleasePipeline";
import {
  buildReleaseNote,
  renderReleaseNoteAsPlainText,
} from "../src/lib/radar/messages";
import { isStaleRelease } from "../src/lib/radar/dates";
import { buildReleaseDeliveryKey } from "../src/lib/radar/deliveryKey";
import { buildShortReleaseAlert } from "../src/lib/radar/shortAlert";
import { sendReleasePair } from "../src/lib/radar/telegram";

// Each attempt costs model calls. After the last one a short alert is sent
// instead, which needs no model.
const MAX_WRITER_ATTEMPTS = 3;
const LEGACY_GRACE_MS = 7 * 24 * 60 * 60_000;

type DeliveryProcessResult = {
  attempted: number;
  reason: string;
  error?: string;
  messageId?: number;
  replyMessageId?: number;
};

export const processApprovedReleaseDeliveries = internalAction({
  args: {},
  handler: async (ctx): Promise<DeliveryProcessResult> => {
    if (process.env.RADAR_TELEGRAM_SEND_ENABLED !== "true") {
      return { attempted: 0, reason: "telegram_sends_disabled" };
    }

    // Rich preparation performs several bounded evidence/LLM stages. Process
    // one release per action so source polling and other queued releases are
    // never held open by a multi-minute writer/verifier chain.
    const candidates = await ctx.runQuery(
      internal.releases.getPendingApprovedDeliveries,
      { now: Date.now(), limit: 1 },
    );
    const candidate = candidates[0];
    if (!candidate) {
      return { attempted: 0, reason: "no_pending_release" };
    }

    // Each attempt can cost model calls, so an old release is given up. The time
    // starts with the approval, because an outage can delay that by days.
    // Rows from before this field get another 7 days, because the version that
    // wrote them could not send without OpenRouter credit.
    const approvedAt = candidate.approvedAt ?? candidate.discoveredAt + LEGACY_GRACE_MS;
    if (isStaleRelease(new Date(approvedAt).toISOString(), Date.now())) {
      await ctx.runMutation(internal.releases.markCandidateRejected, {
        id: candidate._id,
        reason: `Not delivered in time. Last error: ${candidate.deliveryError || "none"}`,
        now: Date.now(),
      });
      await ctx.scheduler.runAfter(0, internal.delivery.processApprovedReleaseDeliveries, {});
      return { attempted: 0, reason: "too_old" };
    }

    const deliveryKey = candidate.deliveryKey ?? buildReleaseDeliveryKey(
      candidate.provider,
      candidate.modelNames,
      candidate.title,
    );
    const claim = await ctx.runMutation(internal.releases.claimCandidateDelivery, {
      id: candidate._id,
      deliveryKey,
      now: Date.now(),
    });
    // Take the next release at once. The chain ends when none is due.
    if (claim.claimed || claim.reason === "duplicate") {
      await ctx.scheduler.runAfter(0, internal.delivery.processApprovedReleaseDeliveries, {});
    }
    if (!claim.claimed) {
      return { attempted: 0, reason: claim.reason };
    }

    let releaseNote = await ctx.runQuery(
      internal.releases.getReleaseNoteByCandidate,
      { releaseCandidateId: candidate._id },
    );

    // A run that was cut off counts too, so this can be above the limit.
    const attempt = (candidate.deliveryAttemptCount ?? 0) + 1;
    let writerError = candidate.deliveryError;
    // The credit can be back since the last try, so a missing credit does not end
    // the tries. If it is still missing, the short alert follows at once.
    const lackedCredit = /LLM API error 402/.test(candidate.deliveryError ?? "");
    if (!releaseNote && (attempt <= MAX_WRITER_ATTEMPTS || lackedCredit)) {
      try {
        const prepared = await runLiveReleasePipeline({
          articleUrl: candidate.canonicalArticleUrl,
          provider: candidate.provider,
          fallbackTitle: candidate.title,
          fallbackSummary: candidate.summary,
          publishedAt: candidate.publishedAt,
          approvedModelNames: candidate.modelNames,
          deepseekApiKey: process.env.DEEPSEEK_API_KEY,
          openrouterApiKey: process.env.OPENROUTER_API_KEY,
          kimiModel: process.env.OPENROUTER_KIMI_MODEL,
          artificialAnalysisApiKey: process.env.ARTIFICIAL_ANALYSIS_API_KEY,
          maxCostUsd: readCostCap(),
          onStage: (stage) => {
            console.info(
              `Rich release delivery stage=${stage} candidate=${candidate._id}`,
            );
          },
        });
        const pair = requireVerifiedV22Pair(prepared.orchestration);
        const note = buildReleaseNote({
          evidencePacket: prepared.orchestration.evidencePacket,
          finalMessage: pair.message1,
          verifierOutput: prepared.orchestration.verifierOutput,
        });
        const persisted = await ctx.runMutation(
          internal.releases.persistVerifiedReleaseNote,
          {
            releaseCandidateId: candidate._id,
            canonicalArticleUrl: candidate.canonicalArticleUrl,
            lab: note.lab,
            modelNames: note.modelNames,
            title: note.title,
            releaseDate: note.releaseDate ?? undefined,
            plainTextMessage: renderReleaseNoteAsPlainText(note),
            telegramMessage: pair.message1,
            telegramReplyMessage: pair.message2,
            verifierStatus: note.verifierStatus,
            checkedClaims: note.checkedClaims,
            unsupportedCount: note.verifierFindings.filter(
              (finding) => finding.severity === "block",
            ).length,
            totalCostUsd: note.costSummary.totalCostUsd,
            findings: note.verifierFindings,
            now: Date.now(),
          },
        );
        releaseNote = await ctx.runQuery(
          internal.releases.getReleaseNoteByCandidate,
          { releaseCandidateId: candidate._id },
        );
        if (!releaseNote || releaseNote._id !== persisted.noteId) {
          throw new Error(
            "Verified release note was not readable after persistence.",
          );
        }
        await persistLivePipelineEvidence(
          ctx,
          candidate._id,
          prepared,
        ).catch((error) => {
          console.error(
            `Evidence persistence failed after verified note creation for ${candidate.canonicalArticleUrl}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      } catch (error) {
        writerError = error instanceof Error ? error.message : String(error);
        // The writer is an LLM and services recover, so try again first.
        if (attempt < MAX_WRITER_ATTEMPTS) {
          await ctx.runMutation(internal.releases.finishCandidateDelivery, {
            id: candidate._id,
            receiptId: claim.receiptId,
            status: "failed",
            error: writerError,
            now: Date.now(),
          });
          return { attempted: 1, reason: "preparation_failed", error: writerError };
        }
      }
    }

    // Never send an unverified summary, but never drop a confirmed release either.
    const summary =
      releaseNote?.verifierStatus === "verified" && releaseNote.telegramReplyMessage
        ? { alert: releaseNote.telegramMessage, reply: releaseNote.telegramReplyMessage }
        : null;
    const sent = await sendReleasePair(
      summary?.alert ?? buildShortReleaseAlert({ ...candidate, error: writerError }),
      summary?.reply ?? null,
      fetch,
      {
        sentAlert: claim.sentAlert,
        // Saved before the reply, so that a run that dies in between does not
        // send the alert again.
        onAlertSent: ({ messageId }) =>
          ctx.runMutation(internal.releases.saveSentAlert, { receiptId: claim.receiptId, messageId }),
      },
    );
    await ctx.runMutation(internal.releases.finishCandidateDelivery, {
      id: candidate._id,
      receiptId: claim.receiptId,
      status: sent.ok ? "sent" : "failed",
      error:
        sent.message1.error ??
        sent.message2?.error ??
        (summary ? undefined : `Sent without a summary. ${writerError || "No verified summary."}`),
      telegramMessageId: sent.message1.messageId,
      telegramReplyMessageId: sent.message2?.messageId,
      releaseNoteId: summary ? releaseNote?._id : undefined,
      now: Date.now(),
    });

    return {
      attempted: 1,
      reason: !sent.ok ? "telegram_failed" : summary ? "sent" : "sent_short",
      messageId: sent.message1.messageId,
      replyMessageId: sent.message2?.messageId,
    };
  },
});

async function persistLivePipelineEvidence(
  ctx: ActionCtx,
  releaseCandidateId: Id<"releaseCandidates">,
  prepared: LiveReleasePipelineResult,
) {
  const { article, systemCardResult, benchmarkEvidence, tracker } = prepared;
  await ctx.runMutation(internal.releases.upsertArticleSnapshot, {
    releaseCandidateId,
    canonicalUrl: article.canonicalUrl ?? article.finalUrl,
    finalUrl: article.finalUrl,
    title: article.title ?? undefined,
    author: article.author ?? undefined,
    publisher: article.publisher ?? undefined,
    publishedAt: article.publishedAt ?? undefined,
    updatedAt: article.updatedAt ?? undefined,
    bodyPreview: (article.body ?? "").slice(0, 2_000),
    headings: article.headings,
    outboundLinkCount: article.outboundLinks.length,
    imageCount: article.images.length,
    downloadableAssetCount: article.downloadableAssets.length,
    reducedConfidence: article.reducedConfidence,
    now: Date.now(),
  });

  for (const document of systemCardResult.documents) {
    await ctx.runMutation(internal.releases.insertEvidenceDocument, {
      releaseCandidateId,
      document: {
        url: document.url,
        canonicalUrl: document.canonicalUrl ?? undefined,
        kind: document.kind,
        fetchStatus: document.fetchStatus,
        fetchError: document.fetchError,
      },
      chunks: document.chunks.map((chunk) => ({
        chunkId: chunk.chunkId,
        sourceUrl: chunk.sourceUrl,
        topic: chunk.topic,
        pageNumber: chunk.pageNumber ?? undefined,
        text: chunk.text,
      })),
      now: Date.now(),
    });
  }

  await ctx.runMutation(internal.releases.insertBenchmarkRows, {
    releaseCandidateId,
    rows: benchmarkEvidence.claims.map((claim) => ({
      name: claim.name,
      value: claim.value ?? undefined,
      source: claim.source,
      status: claim.status,
      sourceUrl: claim.sourceUrl ?? undefined,
      notes: claim.provenance,
    })),
  });
  await ctx.runMutation(internal.releases.insertLlmUsageRecords, {
    releaseCandidateId,
    records: tracker.stages.map((record) => ({
      stage: record.stage,
      modelId: record.modelId,
      promptTokens: record.promptTokens,
      completionTokens: record.completionTokens,
      cacheHitTokens: record.cacheHitTokens,
      providerResponseId: record.providerResponseId ?? undefined,
      estimatedCostUsd: record.estimatedCostUsd,
    })),
    now: Date.now(),
  });
}

function readCostCap(): number {
  const configured = Number(process.env.MODEL_RELEASES_MAX_COST_USD ?? "1");
  return Number.isFinite(configured) && configured > 0 ? configured : 1;
}
