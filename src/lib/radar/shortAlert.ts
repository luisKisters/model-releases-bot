import { getLabEmoji } from "./agents";
import { escapeHtml } from "./telegram";

type ShortAlertInput = {
  lab: string;
  title: string;
  modelNames: string[];
  canonicalArticleUrl: string;
  error?: string;
};

/**
 * The alert for a confirmed release whose summary could not be written. It holds
 * only facts from the release check, so it needs no model and no verifier.
 */
export function buildShortReleaseAlert(input: ShortAlertInput): string {
  const models = input.modelNames.slice(0, 5).join(", ").slice(0, 300) || input.title.slice(0, 300);
  const url = escapeHtml(input.canonicalArticleUrl).replace(/"/g, "&quot;");
  return [
    `${getLabEmoji(input.lab)} <b>${escapeHtml(`${input.lab} — ${models}`)}</b>`,
    `New model release. <a href="${url}">Official announcement</a>`,
    "",
    `<i>No summary this time: ${describeCause(input.error)}</i>`,
  ].join("\n");
}

function describeCause(error = ""): string {
  if (/LLM API error 402/.test(error)) {
    const provider = error.includes('"final_writer"') ? "OpenRouter" : "DeepSeek";
    return `the ${provider} credit is used up. Please top it up.`;
  }
  if (/LLM API error/.test(error)) return "the AI service returned an error.";
  return "it could not be written or did not pass the check.";
}
