import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import {
  LiveReleaseRejectedError,
  requireVerifiedV22Pair,
  runLiveReleasePipeline,
  type LiveReleasePipelineResult,
} from "../src/lib/radar/liveReleasePipeline";
import {
  buildReleaseNote,
  renderReleaseNoteAsPlainText,
} from "../src/lib/radar/messages";
import { sendReleasePair } from "../src/lib/radar/telegram";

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
    if (!claim.claimed) {
      return { attempted: 0, reason: claim.reason };
    }

    let releaseNote = await ctx.runQuery(
      internal.releases.getReleaseNoteByCandidate,
      { releaseCandidateId: candidate._id },
    );

    if (!releaseNote) {
      try {
        const prepared = await runLiveReleasePipeline({
          articleUrl: candidate.canonicalArticleUrl,
          provider: candidate.provider,
          fallbackTitle: candidate.title,
          fallbackSummary: candidate.summary,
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
        const detail = error instanceof Error ? error.message : String(error);
        await ctx.runMutation(internal.releases.finishCandidateDelivery, {
          id: candidate._id,
          receiptId: claim.receiptId,
          status: "failed",
          error: detail,
          now: Date.now(),
        });
        if (error instanceof LiveReleaseRejectedError) {
          await ctx.runMutation(internal.releases.markCandidateRejected, {
            id: candidate._id,
            reason: detail,
            now: Date.now(),
          });
        }
        return { attempted: 1, reason: "preparation_failed", error: detail };
      }
    }

    if (
      releaseNote.verifierStatus !== "verified" ||
      !releaseNote.telegramReplyMessage
    ) {
      const detail =
        "Stored release note is not a verified v2.2 two-message result; refusing legacy one-card delivery.";
      await ctx.runMutation(internal.releases.finishCandidateDelivery, {
        id: candidate._id,
        receiptId: claim.receiptId,
        status: "failed",
        error: detail,
        now: Date.now(),
      });
      await ctx.runMutation(internal.releases.markCandidateRejected, {
        id: candidate._id,
        reason: detail,
        now: Date.now(),
      });
      return { attempted: 1, reason: "invalid_stored_note", error: detail };
    }

    const sent = await sendReleasePair(
      releaseNote.telegramMessage,
      releaseNote.telegramReplyMessage,
    );
    await ctx.runMutation(internal.releases.finishCandidateDelivery, {
      id: candidate._id,
      receiptId: claim.receiptId,
      status: sent.ok ? "sent" : "failed",
      error: sent.message1.error ?? sent.message2?.error,
      telegramMessageId: sent.message1.messageId,
      telegramReplyMessageId: sent.message2?.messageId,
      releaseNoteId: releaseNote._id,
      now: Date.now(),
    });

    return {
      attempted: 1,
      reason: sent.ok ? "sent" : "telegram_failed",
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

function buildReleaseDeliveryKey(
  provider: string,
  modelNames: string[],
  title: string,
): string {
  const normalizedProvider = normalizeDeliveryPart(provider);
  const genericNames = new Set([
    normalizedProvider,
    "gemini",
    "qwen",
    "claude",
    "gpt",
  ]);
  const models = uniqueStrings(modelNames)
    .map(normalizeDeliveryPart)
    .filter((name) => name && !genericNames.has(name))
    .sort();
  const identity =
    models.length > 0 ? models.join("|") : normalizeDeliveryPart(title);
  return `${normalizedProvider}:${identity}`;
}

function normalizeDeliveryPart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = value.trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
