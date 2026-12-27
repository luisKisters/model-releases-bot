import type { ParsedSignal, SourceConfig } from "./types";
import { evaluateArticleGate, isOfficialUrlForProvider } from "./articleGate";
import { findDateInText, toIsoDate } from "./dates";
import { stableFingerprint } from "./hash";
import { decodeEntities, extractModelNames, normalizeWhitespace, stripTags } from "./text";

const MAX_ITEMS = 60;
const MAX_SITEMAP_ITEMS = 200;

export function parseSourceContent(source: SourceConfig, raw: string): ParsedSignal[] {
  if (source.parser === "huggingfaceOrg") {
    return parseHuggingFace(source, raw);
  }

  if (source.parser === "jsonCatalog") {
    return parseJsonCatalog(source, raw);
  }

  if (source.parser === "rssAtom") {
    return parseRssAtom(source, raw);
  }

  if (source.parser === "sitemap") {
    return parseSitemap(source, raw);
  }

  if (source.parser === "qwenBlogApi") {
    return parseQwenBlogApi(source, raw);
  }

  return parseMarkdownOrHtml(source, raw);
}

function signalFromParts(
  source: SourceConfig,
  title: string,
  url: string | undefined,
  summary?: string,
  publishedAt?: string,
): ParsedSignal {
  const cleanedTitle = normalizeWhitespace(title).slice(0, 220) || `${source.label} changed`;
  const cleanedSummary = summary ? normalizeWhitespace(summary).slice(0, 500) : undefined;
  const modelNames = extractModelNames(`${cleanedTitle} ${cleanedSummary ?? ""}`);
  const articleGate = evaluateArticleGate({
    provider: source.provider,
    title: cleanedTitle,
    url: url || source.url,
    summary: cleanedSummary,
    source,
  });

  return {
    title: cleanedTitle,
    url: url || source.url,
    summary: cleanedSummary,
    modelNames,
    ...(publishedAt ? { publishedAt } : {}),
    fingerprint: stableFingerprint([source.provider, source.sourceId, cleanedTitle, url || source.url]),
    confidence: source.confidence,
    signalType: source.signalType,
    shouldNotify: source.sourceRole === "sendable" && source.notify && articleGate.shouldSend,
  };
}

function parseRssAtom(source: SourceConfig, raw: string): ParsedSignal[] {
  const blocks = [
    ...raw.matchAll(/<item\b[\s\S]*?<\/item>/gi),
    ...raw.matchAll(/<entry\b[\s\S]*?<\/entry>/gi),
  ].map((match) => match[0]);

  const signals = blocks.map((block) => {
    const title = tagText(block, "title") || tagText(block, "id") || source.label;
    // Only release-log entries keep a fragment, see extractReleaseLogEntries.
    const link = (tagText(block, "link") || attrText(block, "link", "href"))?.replace(/#.*$/, "");
    const summary = tagText(block, "description") || tagText(block, "summary") || tagText(block, "content");
    // <updated> is an edit date. It would make an old article look new.
    const publishedAt = toIsoDate(
      tagText(block, "pubDate") ?? tagText(block, "published") ?? tagText(block, "dc:date"),
    );

    return signalFromParts(source, title, link, summary ? stripTags(summary) : undefined, publishedAt);
  });

  return newestItems(signals);
}

// The qwen.ai blog is rendered in the browser, so its HTML holds no articles.
// This is the JSON endpoint that the blog itself reads.
function parseQwenBlogApi(source: SourceConfig, raw: string): ParsedSignal[] {
  const payload = JSON.parse(raw) as { data?: { articles?: Array<Record<string, unknown>> } };

  const signals = (payload.data?.articles ?? []).flatMap((article) => {
    if (typeof article.title !== "string" || typeof article.path !== "string") return [];
    const extra = (article.extra ?? {}) as Record<string, unknown>;
    return signalFromParts(
      source,
      article.title,
      `https://qwen.ai/blog?id=${encodeURIComponent(article.path)}`,
      typeof extra.introduction === "string" ? extra.introduction : undefined,
      typeof extra.date === "string" ? toIsoDate(extra.date) : undefined,
    );
  });

  return newestItems(signals);
}

/** The newest dated items and the first undated ones. Neither kind can push out the other. */
function newestItems(signals: ParsedSignal[]): ParsedSignal[] {
  const undated = signals.filter((signal) => !signal.publishedAt);
  const dated = signals
    .filter((signal) => signal.publishedAt)
    .sort((left, right) => right.publishedAt!.localeCompare(left.publishedAt!));
  const undatedLimit = Math.max(MAX_ITEMS / 2, MAX_ITEMS - dated.length);
  const kept = undated.slice(0, undatedLimit);
  return [...dated.slice(0, MAX_ITEMS - kept.length), ...kept];
}

function parseHuggingFace(source: SourceConfig, raw: string): ParsedSignal[] {
  const payload = JSON.parse(raw) as Array<Record<string, unknown>>;

  return payload.slice(0, MAX_ITEMS).map((model) => {
    const id = String(model.id ?? model.modelId ?? "unknown-model");
    const updated = String(model.lastModified ?? model.createdAt ?? "");
    const title = updated ? `${id} updated ${updated}` : id;

    return signalFromParts(source, title, `https://huggingface.co/${id}`, model.pipeline_tag as string | undefined);
  });
}

function parseJsonCatalog(source: SourceConfig, raw: string): ParsedSignal[] {
  const payload = JSON.parse(raw) as unknown;
  const items = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : [];

  return items.slice(0, MAX_ITEMS).map((item) => {
    const row = item as Record<string, unknown>;
    const id = String(row.id ?? row.slug ?? row.name ?? "unknown-catalog-item");
    const name = String(row.name ?? row.title ?? id);
    const title = id === name ? name : `${name} (${id})`;

    return signalFromParts(source, title, source.url, String(row.description ?? ""));
  });
}

function parseSitemap(source: SourceConfig, raw: string): ParsedSignal[] {
  const blocks = [...raw.matchAll(/<url\b[\s\S]*?<\/url>/gi)].map((match) => match[0]);
  const includes = source.urlIncludes ?? [];

  return blocks
    .map((block) => {
      const loc = tagText(block, "loc");
      const lastmod = tagText(block, "lastmod");
      return { loc, lastmod };
    })
    .filter((entry): entry is { loc: string; lastmod: string | undefined } => {
      const loc = entry.loc;
      return typeof loc === "string" &&
        (includes.length === 0 || includes.some((part) => loc.includes(part)));
    })
    // Sitemaps are often sorted by path, so a small cap would drop new pages.
    .sort((left, right) => (right.lastmod ?? "").localeCompare(left.lastmod ?? ""))
    .slice(0, MAX_SITEMAP_ITEMS)
    // lastmod is an edit date, not a release date. It is not used as publishedAt.
    .map(({ loc }) => signalFromParts(source, sitemapTitle(source.provider, loc), loc));
}

function parseMarkdownOrHtml(source: SourceConfig, rawText: string): ParsedSignal[] {
  // Inline scripts can be megabytes long and never hold a listing link.
  const raw = rawText.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ");
  const logEntries = extractReleaseLogEntries(source, raw);
  if (logEntries.length > 0) {
    return logEntries;
  }

  // An empty result is reported as a source failure by the poller. A made-up
  // "page changed" item here would hide a broken source.
  return extractArticleLinks(source, raw);
}

// Release logs keep every release on one page under dated headings, for example
// "2026-09-22 MiMo-V2.6 Series Release". Each entry needs its own URL, because
// candidates are deduplicated by URL.
function extractReleaseLogEntries(source: SourceConfig, raw: string): ParsedSignal[] {
  const entries: ParsedSignal[] = [];

  for (const match of raw.matchAll(/<h([2-4])\b([^>]*)>([\s\S]*?)<\/h\1>/gi)) {
    const id = match[2]?.match(/\bid=["']([^"']+)["']/i)?.[1];
    const title = stripTags(match[3] ?? "");
    if (!id || !/^\d{4}-\d{2}-\d{2}\s+\S/.test(title)) continue;

    const url = new URL(source.url);
    url.hash = id;
    entries.push(signalFromParts(source, title, url.href, undefined, findDateInText(title)));
  }

  return entries.slice(0, MAX_ITEMS);
}

function extractArticleLinks(source: SourceConfig, raw: string): ParsedSignal[] {
  const listingPath = new URL(source.url).pathname.replace(/\/$/, "");
  const htmlLinks = [...raw.matchAll(/<a\b[^>]*?\shref=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map((match) => ({ rawHref: match[1], rawText: match[2] }));
  // The length limits keep this pattern linear on long lines.
  const links = htmlLinks.length > 0
    ? htmlLinks
    : [...raw.matchAll(/\[([^\]\n]{1,300})\]\((https?:\/\/[^)\s]{1,500})\)/g)]
        .map((match) => ({ rawHref: match[2], rawText: match[1] }));
  const titlesByUrl = new Map<string, string>();

  for (const { rawHref, rawText } of links) {
    const href = decodeEntities(rawHref ?? "").trim();
    const linkText = stripTags(rawText ?? "");
    if (!href || !linkText) continue;

    let url: URL;
    try {
      url = new URL(href, source.url);
    } catch {
      continue;
    }

    url.hash = "";

    // A lab can link from one official domain to another, for example x.ai to
    // spacexsi.com, so compare against the lab's domains and not the listing's.
    if (!isOfficialUrlForProvider(source.provider, url.href)) continue;
    if (url.pathname.replace(/\/$/, "") === listingPath) continue;
    if (/^\/?$|^\/news\/?$|^\/blog\/?$|\/feed|\/rss/.test(url.pathname)) continue;
    if (TAXONOMY_PATH.test(url.pathname) || isUtilityPath(url.pathname)) continue;
    // New model families have names that no keyword list knows. Trust the
    // article path first, and use keywords only for links outside of it.
    if (!ARTICLE_PATH.test(url.pathname) && !looksReleaseRelevant(linkText)) continue;

    // Cards often link the same article several times, for example as
    // "FEATURED", as its headline and as "Learn more". Keep the longest text.
    if (linkText.length > (titlesByUrl.get(url.href)?.length ?? 0)) {
      titlesByUrl.set(url.href, linkText);
    }
  }

  return [...titlesByUrl]
    .slice(0, MAX_ITEMS)
    .map(([url, title]) => signalFromParts(source, title, url, undefined, findDateInText(title)));
}

const ARTICLE_PATH = /\/(?:news|blog|research|index|learn|posts?|resources|engineering)\/[^/]+/i;
const TAXONOMY_PATH = /\/(?:category|categories|tags?|authors?|topics?|page)(?:\/|$)/i;

function isUtilityPath(pathname: string): boolean {
  return /^\/(?:products?|features?|membership|pricing|help|showcases?|capabilities|user|agent(?:s)?|websites?|docs|slides|sheets|models|audio|academy|code|business|use-cases)(?:\/|$)/i.test(
    pathname,
  );
}

function sitemapTitle(provider: string, loc: string): string {
  let slug = "page";
  try {
    const pathname = new URL(loc).pathname;
    const parts = pathname.split("/").filter(Boolean);
    slug = parts[parts.length - 1] ?? "page";
  } catch {
    // Keep fallback slug.
  }
  const readableSlug = decodeURIComponent(slug).replace(/_+/g, "-");
  return `${provider} ${readableSlug}`;
}

function looksReleaseRelevant(value: string): boolean {
  return /model|release|launch|announc|introduc|open[-\s]?source|open[-\s]?weight|post[-\s]?mortem|incident|outage|degradation|quality report|gpt|claude|gemini|grok|llama|mistral|deepseek|qwen|kimi|moonshot|glm|minimax|mimo|nemotron/i.test(
    value,
  );
}

function tagText(block: string, tag: string): string | undefined {
  const match = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match?.[1] ? stripTags(match[1]) : undefined;
}

function attrText(block: string, tag: string, attr: string): string | undefined {
  const match = block.match(new RegExp(`<${tag}\\b[^>]*\\s${attr}=["']([^"']+)["'][^>]*>`, "i"));
  return match?.[1] ? decodeEntities(match[1]) : undefined;
}
