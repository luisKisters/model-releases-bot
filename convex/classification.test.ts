// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";
import { sourceRegistry } from "../src/lib/radar/sources";

const modules = import.meta.glob("./**/*.ts");
const DAY_MS = 24 * 60 * 60_000;
const NOW = Date.parse("2026-12-27T12:00:00Z");
const FEED_URL = "https://mistral.ai/rss.xml";
const ARTICLE_URL = "https://mistral.ai/news/voxtral-4/";

type Feed = { items: Array<{ title: string; url: string; date: string }> };

function stubNetwork(feed: Feed, classifier: () => Response, articleHtml?: string) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === FEED_URL) {
      const items = feed.items
        .map((item) => `<item><title>${item.title}</title><link>${item.url}</link><pubDate>${item.date}</pubDate></item>`)
        .join("");
      return new Response(`<rss><channel>${items}</channel></rss>`);
    }
    if (url.startsWith("https://api.deepseek.com/")) return classifier();
    if (url.startsWith("https://mistral.ai/news/")) {
      return new Response(articleHtml ?? `<article>${"We are releasing Voxtral 4 today. ".repeat(20)}</article>`, {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("not found", { status: 404 });
  }));
}

function approve() {
  return Response.json({
    choices: [{
      message: {
        content: JSON.stringify({ is_new_model_release: true, model_names: ["Voxtral 4"], reason: "New model." }),
      },
    }],
    usage: {},
  });
}

async function pollMistral(t: ReturnType<typeof convexTest>) {
  await t.action(internal.polling.pollDueSources, {});
  // Polling schedules the classification run. Let it start, then finish.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await t.finishInProgressScheduledFunctions();
  vi.setSystemTime(Date.now() + 10 * 60_000);
}

async function candidates(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => await ctx.db.query("releaseCandidates").take(50));
}

const oldPost = { title: "Voxtral 3", url: "https://mistral.ai/news/voxtral-3/", date: "Tue, 01 Dec 2026 00:00:00 GMT" };
const newPost = { title: "Voxtral 4", url: ARTICLE_URL, date: "Sun, 27 Dec 2026 00:00:00 GMT" };

describe("release discovery", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    vi.stubEnv("DEEPSEEK_API_KEY", "test-key-0123456789");
    vi.stubEnv("RADAR_TELEGRAM_SEND_ENABLED", "false");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(sourceRegistry.find((source) => source.sourceId === "mistral-rss")?.url).toBe(FEED_URL);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("queues a new release for delivery, but not the posts of the first poll", async () => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [oldPost] };
    stubNetwork(feed, approve);
    await pollMistral(t);

    feed.items.unshift(newPost);
    await pollMistral(t);

    const rows = await candidates(t);
    expect(rows.find((row) => row.canonicalArticleUrl === oldPost.url)).toMatchObject({ baseline: true, status: "rejected" });
    expect(rows.find((row) => row.canonicalArticleUrl === ARTICLE_URL)).toMatchObject({
      status: "pending",
      deliveryStatus: "pending",
      modelNames: ["Voxtral 4"],
      gateResult: { shouldSend: true },
    });
  });

  test("a classifier outage delays a release and does not lose it", async () => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [oldPost] };
    let online = false;
    stubNetwork(feed, () => (online ? approve() : new Response("model retired", { status: 400 })));
    await pollMistral(t);

    feed.items.unshift(newPost);
    await pollMistral(t);
    const failed = (await candidates(t)).find((row) => row.canonicalArticleUrl === ARTICLE_URL);
    expect(failed).toMatchObject({ classificationStatus: "pending", classificationAttemptCount: 1 });
    expect(failed?.gateResult.reasons[0]).toContain("classification_error");

    online = true;
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await t.action(internal.polling.classifyPendingArticles, {});
    expect((await candidates(t)).find((row) => row.canonicalArticleUrl === ARTICLE_URL)).toMatchObject({
      classificationStatus: "done",
      deliveryStatus: "pending",
    });
  });

  test.each([
    ["an outage of 6 days", 6, true],
    ["a pause of 6 weeks", 42, false],
  ])("a release that was 6 days old when found, after %s", async (_name, days, kept) => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [oldPost] };
    let online = false;
    stubNetwork(feed, () => (online ? approve() : new Response("no credit", { status: 402 })));
    await pollMistral(t);
    feed.items.unshift({ ...newPost, date: "Mon, 21 Dec 2026 12:00:00 GMT" });
    await pollMistral(t);

    online = true;
    vi.setSystemTime(Date.now() + days * DAY_MS);
    await t.action(internal.polling.classifyPendingArticles, {});
    const row = (await candidates(t)).find((candidate) => candidate.canonicalArticleUrl === ARTICLE_URL);
    expect(row).toMatchObject({ classificationStatus: "done", gateResult: { shouldSend: kept } });
  });

  test("the first poll of a changed source still reports recent posts", async () => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [oldPost] };
    stubNetwork(feed, approve);
    await pollMistral(t);

    // The registry clears the hash when the URL or parser of a source changes.
    await t.run(async (ctx) => {
      const source = await ctx.db
        .query("sources")
        .withIndex("by_source_id", (q) => q.eq("sourceId", "mistral-rss"))
        .unique();
      await ctx.db.patch("sources", source!._id, { lastContentHash: "", nextPollAt: 0 });
    });
    const undated = { title: "Voxtral Old", url: "https://mistral.ai/news/voxtral-old/", date: "" };
    feed.items.unshift(newPost, undated);
    await pollMistral(t);

    const rows = await candidates(t);
    expect(rows.find((row) => row.canonicalArticleUrl === ARTICLE_URL)?.gateResult.shouldSend).toBe(true);
    expect(rows.find((row) => row.canonicalArticleUrl === undated.url)?.baseline).toBe(true);
  });

  test.each([
    ["the page has a recent date", "December 26, 2026", true],
    ["the page has the old date too", "December 8, 2026", false],
    ["the page has no date", "", false],
  ])("a new post with an old feed date, when %s", async (_name, pageDate, sent) => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [oldPost] };
    stubNetwork(feed, approve, `<article>${pageDate} ${"We are releasing Voxtral 4 today. ".repeat(20)}</article>`);
    await pollMistral(t);
    feed.items.unshift({ ...newPost, date: "Tue, 08 Dec 2026 00:00:00 GMT" });
    await pollMistral(t);

    const row = (await candidates(t)).find((candidate) => candidate.canonicalArticleUrl === ARTICLE_URL);
    expect(row).toMatchObject({ classificationStatus: "done", gateResult: { shouldSend: sent } });
  });

  test("an article without a date is not sent after a long pause", async () => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [oldPost] };
    let online = false;
    stubNetwork(feed, () => (online ? approve() : new Response("no credit", { status: 402 })));
    await pollMistral(t);
    feed.items.unshift({ ...newPost, date: "" });
    await pollMistral(t);

    online = true;
    vi.setSystemTime(Date.now() + 42 * DAY_MS);
    await t.action(internal.polling.classifyPendingArticles, {});
    const row = (await candidates(t)).find((candidate) => candidate.canonicalArticleUrl === ARTICLE_URL);
    expect(row).toMatchObject({ classificationStatus: "done", gateResult: { shouldSend: false } });
  });

  test("after a long pause it skips old posts and still reports recent ones", async () => {
    const t = convexTest(schema, modules);
    const feed: Feed = { items: [{ ...oldPost, date: "Sat, 01 Aug 2026 00:00:00 GMT" }] };
    stubNetwork(feed, approve);
    vi.setSystemTime(NOW - 60 * DAY_MS);
    await pollMistral(t);

    vi.setSystemTime(NOW);
    const missed = { title: "Mistral Large 5", url: "https://mistral.ai/news/mistral-large-5/", date: "Sun, 15 Nov 2026 00:00:00 GMT" };
    feed.items.unshift(newPost, missed);
    await pollMistral(t);

    const rows = await candidates(t);
    expect(rows.find((row) => row.canonicalArticleUrl === missed.url)?.gateResult.reasons).toEqual(["stale_article"]);
    expect(rows.find((row) => row.canonicalArticleUrl === ARTICLE_URL)?.gateResult.shouldSend).toBe(true);
  });

  test("the same article behind two official URLs is approved once", async () => {
    const t = convexTest(schema, modules);
    const article = (url: string) => ({
      url, lab: "Google Gemini", title: "Introducing Gemini Helium", modelNames: [], skipReason: null, baseline: false,
    });
    await t.mutation(internal.releases.recordDiscoveredArticles, {
      provider: "Google Gemini", sourceId: "deepmind-rss", sourceUrl: "https://deepmind.google/blog/rss.xml", now: NOW,
      articles: [article("https://deepmind.google/blog/helium/"), article("https://blog.google/helium/")],
    });
    const claimed = await t.mutation(internal.releases.claimPendingClassifications, { now: NOW, limit: 10 });
    expect(claimed).toHaveLength(2);
    expect(await t.mutation(internal.releases.claimPendingClassifications, { now: NOW, limit: 10 })).toHaveLength(0);

    const finish = (id: (typeof claimed)[number]["_id"], resolvedUrl?: string) =>
      t.mutation(internal.releases.finishClassification, {
        id, approved: true, reason: "New model.", modelNames: ["Gemini Helium"], deliveryKey: "k", resolvedUrl, now: NOW,
      });
    expect(await finish(claimed[0]!._id, "https://blog.google/helium/")).toEqual({ approved: true });
    expect(await finish(claimed[1]!._id)).toEqual({ approved: false });
  });

  test.each([
    ["is still waiting", {}, true],
    ["was rejected", { classificationStatus: "done", status: "rejected" }, true],
    ["was on the first poll", { baseline: true }, false],
    ["is known to be old", { publishedAt: "2026-11-01T00:00:00.000Z" }, false],
  ] as const)("another candidate for the same page that %s: approval kept = %s", async (_name, other, kept) => {
    const t = convexTest(schema, modules);
    const article = (url: string) => ({
      url, lab: "Google Gemini", title: "Introducing Gemini Helium", modelNames: [], skipReason: null, baseline: false,
    });
    await t.mutation(internal.releases.recordDiscoveredArticles, {
      provider: "Google Gemini", sourceId: "deepmind-rss", sourceUrl: "https://deepmind.google/blog/rss.xml", now: NOW,
      articles: [article("https://deepmind.google/blog/helium/"), article("https://blog.google/helium/")],
    });
    const [alias, original] = await candidates(t);
    await t.run(async (ctx) => await ctx.db.patch("releaseCandidates", original!._id, other));

    expect(await t.mutation(internal.releases.finishClassification, {
      id: alias!._id, approved: true, reason: "New model.", modelNames: ["Gemini Helium"], deliveryKey: "k",
      resolvedUrl: "https://blog.google/helium/", now: NOW,
    })).toEqual({ approved: kept });
  });
});
