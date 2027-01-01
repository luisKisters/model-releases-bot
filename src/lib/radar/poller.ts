import { stableHash } from "./hash";
import { parseSourceContent } from "./parsers";
import type { ParsedSignal, PollResult, PollSourceInput } from "./types";

type FetchLike = typeof fetch;

const POLL_TIMEOUT_MS = 25_000;

export async function pollSource(source: PollSourceInput, fetchImpl: FetchLike = fetch): Promise<PollResult> {
  try {
    const headers: Record<string, string> = {
      accept: acceptHeader(source.parser),
      "user-agent": "model-release-radar/0.1 (+https://github.com)",
    };

    // A 304 would keep the old hash, and then the next new article would count
    // as one that the former parsers had missed.
    if (!hasOldContentHash(source.lastContentHash)) {
      if (source.etag) headers["if-none-match"] = source.etag;
      if (source.lastModified) headers["if-modified-since"] = source.lastModified;
    }

    const response = await fetchImpl(source.url, {
      headers,
      signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
    });

    if (response.status === 304) {
      return {
        ok: true,
        sourceId: source.sourceId,
        changed: false,
        statusCode: response.status,
        parsedSignals: [],
        itemCount: 0,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        sourceId: source.sourceId,
        statusCode: response.status,
        error: `${response.status} ${response.statusText}`,
      };
    }

    const raw = await response.text();
    const parsedSignals = parseSourceContent(source, raw);

    // A source that answers 200 but yields nothing is broken, not quiet. Report
    // it, so that it counts toward the source failure alert.
    if (parsedSignals.length === 0) {
      return {
        ok: false,
        sourceId: source.sourceId,
        statusCode: response.status,
        error: "No articles found. The page layout or feed format may have changed.",
      };
    }

    const contentHash = articleListHash(parsedSignals);

    if (source.lastContentHash === contentHash) {
      return {
        ok: true,
        sourceId: source.sourceId,
        changed: false,
        statusCode: response.status,
        contentHash,
        etag: response.headers.get("etag") ?? undefined,
        lastModified: response.headers.get("last-modified") ?? undefined,
        parsedSignals: [],
        itemCount: 0,
      };
    }

    return {
      ok: true,
      sourceId: source.sourceId,
      changed: true,
      statusCode: response.status,
      contentHash,
      etag: response.headers.get("etag") ?? undefined,
      lastModified: response.headers.get("last-modified") ?? undefined,
      parsedSignals,
      itemCount: parsedSignals.length,
    };
  } catch (error) {
    return {
      ok: false,
      sourceId: source.sourceId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const LIST_HASH_PREFIX = "list:";

/**
 * Hash of the articles on a page. Many pages contain a build ID or a token that
 * differs on every request, so a hash of the raw page changes without news.
 */
function articleListHash(signals: ParsedSignal[]): string {
  const articles = signals.map((signal) => `${signal.url} ${signal.title}`).sort();
  return `${LIST_HASH_PREFIX}${stableHash(articles.join("\n"))}`;
}

/** True if this source was read before, but never with the present parsers. */
export function hasOldContentHash(contentHash: string | undefined): boolean {
  return Boolean(contentHash) && !contentHash!.startsWith(LIST_HASH_PREFIX);
}

function acceptHeader(parser: PollSourceInput["parser"]): string {
  if (parser === "huggingfaceOrg" || parser === "jsonCatalog" || parser === "qwenBlogApi") {
    return "application/json,text/plain;q=0.8,*/*;q=0.5";
  }

  if (parser === "rssAtom" || parser === "sitemap") {
    return "application/xml,text/xml,application/rss+xml,application/atom+xml,text/plain;q=0.8,*/*;q=0.5";
  }

  // Do not ask for Markdown. Some labs then return a short page for AI agents
  // that leaves out the article list.
  return "text/html,application/xhtml+xml,*/*;q=0.5";
}
