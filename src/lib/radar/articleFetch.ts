import { extractArticleFromHtml } from "./browserTools";
import { findDateInText, toIsoDate } from "./dates";
import { fetchUrl, type FetchImpl } from "./fetching";
import { stripTags } from "./text";
import type { ExtractedArticle, FetchedContent, FetchOptions } from "./types";

export type FetchedArticle = {
  fetched: FetchedContent;
  article: ExtractedArticle;
  /** ISO date from page metadata or from the date line at the top of the text. */
  publishedAt: string | undefined;
};

/** Fetches one official article and hides how each lab serves its text. */
export async function fetchArticle(
  url: string,
  options: FetchOptions & { fetchImpl?: FetchImpl } = {},
): Promise<FetchedArticle> {
  const fetched = await fetchArticleHtml(url, options);
  const article = extractArticleFromHtml(fetched.body, fetched.finalUrl);
  article.finalUrl = fetched.finalUrl;

  // The two can differ, because labs reuse old page metadata. Take the later
  // one: a wrong old date would drop a new release as stale.
  const publishedAt = [toIsoDate(article.publishedAt), findDateInText(article.bodyStart ?? "")]
    .filter((date) => date !== undefined)
    .sort()
    .at(-1);
  // The note shows the date of the article, so it must be the same one.
  if (publishedAt) article.publishedAt = publishedAt;
  return { fetched, article, publishedAt };
}

async function fetchArticleHtml(
  url: string,
  options: FetchOptions & { fetchImpl?: FetchImpl },
): Promise<FetchedContent> {
  const parsedUrl = new URL(url);

  // qwen.ai/blog?id=<slug> is an empty shell until its scripts run.
  const qwenArticleId = parsedUrl.hostname === "qwen.ai" ? parsedUrl.searchParams.get("id") : null;
  if (qwenArticleId) {
    const response = await fetchUrl(
      `https://qwen.ai/api/v2/article/?path=${encodeURIComponent(qwenArticleId)}&language=en-US&type=qwen_ai`,
      options,
    );
    const payload = JSON.parse(response.body) as { data?: { content?: unknown } };
    if (typeof payload.data?.content !== "string") {
      throw new Error(`Qwen article "${qwenArticleId}" has no content.`);
    }
    return { ...response, url, finalUrl: url, body: payload.data.content };
  }

  const fetched = await fetchUrl(url, options);
  if (!parsedUrl.hash) return fetched;

  // Discovery keeps a fragment only for release-log entries. Without the entry,
  // the whole log would be read as if it were this one release.
  const entryId = decodeURIComponent(parsedUrl.hash.slice(1));
  const entry = extractLogEntry(fetched.body, entryId);
  if (!entry) throw new Error(`Release log has no entry "${entryId}".`);
  const finalUrl = new URL(fetched.finalUrl);
  finalUrl.hash = parsedUrl.hash;
  return { ...fetched, finalUrl: finalUrl.href, body: entry };
}

/** Cuts one entry out of a release log, from its heading to the next heading of that level. */
function extractLogEntry(html: string, id: string): string | null {
  const heading = [...html.matchAll(/<h([2-4])\b([^>]*)>[\s\S]*?<\/h\1>/gi)]
    .find((match) => match[2]?.match(/\bid=["']([^"']+)["']/i)?.[1] === id);
  if (!heading) return null;

  const rest = html.slice(heading.index + heading[0].length);
  const end = rest.search(new RegExp(`<h[1-${heading[1]}]\\b`, "i"));
  const title = stripTags(heading[0]).replace(/[<>]/g, "");
  return `<title>${title}</title><article>${heading[0]}${end === -1 ? rest : rest.slice(0, end)}</article>`;
}
