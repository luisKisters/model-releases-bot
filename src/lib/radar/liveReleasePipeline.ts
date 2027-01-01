import { runAgentOrchestration, type OrchestratorResult } from "./agents";
import {
  aggregateBenchmarkEvidence,
  fetchAALeaderboard,
  type AALeaderboardResult,
  type BenchmarkEvidence,
} from "./benchmarks";
import { fetchArticle } from "./articleFetch";
import { evaluateClassifierEligibility } from "./articleGate";
import { CostTracker, createLlmRouter } from "./llm";
import { extractSystemCards, type SystemCardResult } from "./systemCards";
import { extractModelNames, withModelAliases } from "./text";
import type { ExtractedArticle } from "./types";

export type LiveReleasePipelineInput = {
  articleUrl: string;
  provider: string;
  fallbackTitle: string;
  fallbackSummary?: string;
  /** Date that passed the age check. The page alone can show none or an older one. */
  publishedAt?: string;
  approvedModelNames: string[];
  deepseekApiKey?: string;
  openrouterApiKey?: string;
  kimiModel?: string;
  artificialAnalysisApiKey?: string;
  maxCostUsd: number;
  onStage?: (stage: string) => void;
};

export type LiveReleasePipelineResult = {
  article: ExtractedArticle;
  systemCardResult: SystemCardResult;
  benchmarkEvidence: BenchmarkEvidence;
  leaderboard: AALeaderboardResult;
  orchestration: OrchestratorResult;
  tracker: CostTracker;
};

export type VerifiedV22Pair = {
  message1: string;
  message2: string;
};

export class LiveReleaseRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveReleaseRejectedError";
  }
}

export function requireVerifiedV22Pair(
  orchestration: Pick<
    OrchestratorResult,
    "approved" | "rejected" | "message1" | "message2" | "verifierOutput"
  >,
): VerifiedV22Pair {
  if (
    orchestration.rejected ||
    !orchestration.approved ||
    !orchestration.verifierOutput.approved
  ) {
    throw new LiveReleaseRejectedError(
      `Verified release writer rejected the candidate with ${orchestration.verifierOutput.unsupportedCount} unsupported claim(s).`,
    );
  }

  const message1 = orchestration.message1.trim();
  const message2 = orchestration.message2.trim();
  const message1Sections = [
    "<b>Verdict.</b>",
    "<b>Facts.</b>",
    "📊 <b>Benchmarks</b>",
    "🔗 <i>Sources:",
  ];
  const message2Sections = [
    "📝 <b>In-depth summary</b>",
    "🛡 <b>System card",
    "<blockquote expandable>",
  ];

  if (
    !message1 ||
    !message2 ||
    message1.length > 4096 ||
    message2.length > 4096 ||
    message1Sections.some((section) => !message1.includes(section)) ||
    message2Sections.some((section) => !message2.includes(section))
  ) {
    throw new LiveReleaseRejectedError(
      "Verified writer did not produce the required v2.2 AI-summary/Artificial-Analysis two-message format; refusing the legacy one-card fallback.",
    );
  }

  return { message1, message2 };
}

export async function runLiveReleasePipeline(
  input: LiveReleasePipelineInput,
): Promise<LiveReleasePipelineResult> {
  input.onStage?.("article_fetch_started");
  const { fetched, article } = await fetchArticle(input.articleUrl, {
    timeoutMs: 20_000,
    maxRetries: 1,
  });
  article.title = article.title ?? input.fallbackTitle;
  article.body = article.body ?? input.fallbackSummary ?? input.fallbackTitle;
  article.publishedAt = input.publishedAt ?? article.publishedAt;
  input.onStage?.("article_fetch_complete");

  // The classifier has already approved the text. Check only the address here,
  // and use the final one, because the text comes from there after a redirect.
  // A keyword gate on the full article rejects real releases, because most of
  // them mention words such as "workflow", "integration" or "benchmark".
  const gate = evaluateClassifierEligibility({
    provider: input.provider,
    title: `${input.fallbackTitle} ${article.title}`,
    url: fetched.finalUrl,
    summary: article.body.slice(0, 2_000),
  });
  if (!gate.eligible) {
    throw new LiveReleaseRejectedError(
      `Full-article release gate rejected this candidate: ${gate.reason}.`,
    );
  }

  const systemCardResult = await extractSystemCards(
    fetched.body,
    article.finalUrl,
    {
      timeoutMs: 15_000,
      maxRetries: 1,
      maxDocuments: 3,
    },
  );
  input.onStage?.("evidence_fetch_complete");
  const articleText = `${article.title} ${article.body}`;
  const modelNamesApproved = input.approvedModelNames.length > 0;
  const lookupNames = modelNamesApproved
    ? withModelAliases(input.approvedModelNames, articleText)
    : extractModelNames(articleText);
  const evidenceChunks = systemCardResult.documents.flatMap((document) => document.chunks);
  const [benchmarkEvidence, leaderboard] = await Promise.all([
    aggregateBenchmarkEvidence(
      gate.lab ?? input.provider,
      lookupNames,
      article.body,
      article.finalUrl,
      evidenceChunks,
      {
        apiKey: input.artificialAnalysisApiKey,
        timeoutMs: 15_000,
        modelNamesApproved,
      },
    ),
    fetchAALeaderboard({
      apiKey: input.artificialAnalysisApiKey,
      timeoutMs: 15_000,
    }),
  ]);
  input.onStage?.("artificial_analysis_complete");
  const tracker = new CostTracker(input.maxCostUsd);
  const router = createLlmRouter({
    deepseekApiKey: input.deepseekApiKey,
    openrouterApiKey: input.openrouterApiKey,
    kimiModel: input.kimiModel,
    deepseekTimeoutMs: 30_000,
    kimiTimeoutMs: 60_000,
  });
  const orchestration = await runAgentOrchestration(
    // Not the canonical URL of the page: Qwen names a dead address there, and the
    // Kimi platform names the blog index.
    input.articleUrl,
    article,
    systemCardResult,
    benchmarkEvidence,
    {
      router,
      tracker,
      leaderboard,
      classifierOutput: {
        is_new_model_release: true,
        model_names: input.approvedModelNames,
        reason: "Candidate was already approved by the live release classifier.",
      },
      onStage: input.onStage,
    },
  );

  requireVerifiedV22Pair(orchestration);
  return {
    article,
    systemCardResult,
    benchmarkEvidence,
    leaderboard,
    orchestration,
    tracker,
  };
}
