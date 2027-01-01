import type { LlmRouter, CostTracker } from "./llm";
import { completeWithBudget } from "./llm";

// ─── Release classifier ─────────────────────────────────────────────────────
// AI gate that decides whether an article describes a genuinely new model (or
// model version) becoming available, as opposed to a feature launch,
// partnership, pricing change, research post, or availability/region
// announcement. Runs after article fetch, before any evidence-gathering LLM
// calls, so non-releases never reach the summarizers or the writer.

export type ReleaseClassifierInput = {
  /** The lab that owns the page. Needed to reject posts about other labs' models. */
  lab?: string;
  title: string | null;
  articleText: string;
};

export type ReleaseClassifierOutput = {
  is_new_model_release: boolean;
  model_names: string[];
  reason: string;
};

export function buildReleaseClassifierEvidence(input: {
  title: string;
  articleBody?: string | null;
  summary?: string;
}): string {
  const extractedEvidence = [input.articleBody, input.summary]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n\n");

  // Some official announcement pages render their body only in the browser.
  // Their human-visible listing title is still valid evidence and should be
  // classified instead of presenting the model with an empty article.
  return extractedEvidence || input.title;
}

const ARTICLE_TEXT_CHAR_LIMIT = 6000;

const SYSTEM_PROMPT = `You are a conservative AI release classifier. Decide whether an article announces a NEW model or a new model VERSION becoming available.

"New model release" means: a new model or a new version of a model is being made available (e.g. launched, released, opened for API/product access).

This covers every kind of model: language, reasoning, coding, vision, image, video, audio, speech, music, embedding, robotics, world and safety models. Previews, betas and open-weight releases count. The model name can be unfamiliar and does not need a version number; do not reject a model because you do not know its name.

If the publishing lab is given, the model must be that lab's OWN model. A lab that hosts, serves, resells or fine-tunes on behalf of customers a model from another company is not releasing it, and neither is a cloud platform or product that adds an existing model.

NOT a release: feature launches, product integrations, partnerships, pricing changes, research papers/blog posts without a new model, region/availability expansion of an already-released model, deprecations, or minor product updates.

The article must name the specific new model or model version and explicitly say that model is newly launched, released, or becoming available. A generic family name such as "Gemini", "Claude", or "GPT" is not enough. Articles about ways to use an existing model, apps powered by a model, tutorials, product features, monthly roundups, and business/customer stories are NOT model releases. Mentions in a URL, navigation, comparison, or related-article list are not release evidence. If the evidence is missing or ambiguous, classify it as false.

Benchmark/application articles about an existing model are NOT releases. A title saying a model "leads", "achieves", "outperforms", or improves accuracy/efficiency does not announce a release. Phrases such as "can be used today" or "start building" also do not prove the model became newly available in this article. Require an explicit statement that this article launches, releases, introduces, or makes a new model/version available.

Respond with STRICT JSON only, no prose, no markdown fences, matching exactly this shape:
{"is_new_model_release": boolean, "model_names": string[], "reason": string}

"model_names" lists only the newly released model(s), with their full official names such as "Claude Opus 4.5". Do not list older models or models used for comparison. "reason" is a one-sentence explanation of the decision.`;

function buildUserPrompt(input: ReleaseClassifierInput): string {
  const title = input.title ?? "Unknown";
  const text = input.articleText.slice(0, ARTICLE_TEXT_CHAR_LIMIT);
  const lab = input.lab ? `Publishing lab: ${input.lab}\n` : "";
  return `${lab}Title: ${title}\n\nArticle text:\n${text}`;
}

// kimi.com serves some release pages only in Chinese.
export const EXPLICIT_RELEASE_EVIDENCE =
  /\b(announc(?:e|ed|ing|es)|introduc(?:e|ed|ing|es)|launch(?:ed|ing|es)?|releas(?:e|ed|es|ing)|roll(?:ed|ing)? out|debut(?:s|ed|ing)?|unveil(?:ed|s|ing)?|open[-\s]?sourc(?:e|ed|ing)|ship(?:s|ped|ping)?|available (?:now|today|starting)|now available|generally available)\b|发布|推出|上线|开源/i;

function enforceExplicitReleaseEvidence(
  output: ReleaseClassifierOutput,
  input: ReleaseClassifierInput,
): ReleaseClassifierOutput {
  if (!output.is_new_model_release) return output;

  const evidence = `${input.title ?? ""}\n${input.articleText}`;
  if (EXPLICIT_RELEASE_EVIDENCE.test(evidence)) return output;

  return {
    is_new_model_release: false,
    model_names: output.model_names,
    reason:
      "Classifier approval lacked explicit evidence that this article launches, releases, introduces, or makes a new model/version available.",
  };
}

function parseClassifierOutput(text: string): ReleaseClassifierOutput | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;

  if (typeof candidate.is_new_model_release !== "boolean") return null;
  if (!Array.isArray(candidate.model_names)) return null;
  if (typeof candidate.reason !== "string") return null;

  const modelNames = candidate.model_names
    .filter((n): n is string => typeof n === "string")
    .map((name) => name.trim())
    .filter(Boolean);

  if (candidate.is_new_model_release && modelNames.length === 0) {
    return {
      is_new_model_release: false,
      model_names: [],
      reason: "Classifier did not identify a specific newly released model; treated as not a release.",
    };
  }

  return {
    is_new_model_release: candidate.is_new_model_release,
    model_names: modelNames,
    reason: candidate.reason,
  };
}

export async function runReleaseClassifier(
  input: ReleaseClassifierInput,
  router: LlmRouter,
  tracker: CostTracker,
): Promise<ReleaseClassifierOutput> {
  const messages = [
    { role: "system" as const, content: SYSTEM_PROMPT },
    { role: "user" as const, content: buildUserPrompt(input) },
  ];

  const firstAttempt = await completeWithBudget(router, tracker, "release_classifier", messages);
  const parsed = parseClassifierOutput(firstAttempt.text);
  if (parsed) return enforceExplicitReleaseEvidence(parsed, input);

  const retry = await completeWithBudget(router, tracker, "release_classifier", [
    ...messages,
    { role: "assistant" as const, content: firstAttempt.text },
    {
      role: "user" as const,
      content: "Your previous response was not valid JSON matching the required shape. Reply with ONLY the JSON object, no other text.",
    },
  ]);
  const retryParsed = parseClassifierOutput(retry.text);
  if (retryParsed) return enforceExplicitReleaseEvidence(retryParsed, input);

  // This is a provider failure and not a verdict. Throw, so that the queue
  // retries the article instead of storing it as "not a release".
  throw new Error("Classifier output could not be parsed after retry.");
}
