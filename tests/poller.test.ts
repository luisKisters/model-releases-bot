import { describe, expect, it, vi } from "vitest";
import { pollSource } from "../src/lib/radar/poller";
import type { SourceConfig } from "../src/lib/radar/types";

const source: SourceConfig = {
  sourceId: "openai-test",
  provider: "OpenAI",
  label: "OpenAI test",
  url: "https://openai.com/news/rss.xml",
  parser: "rssAtom",
  confidence: "official",
  signalType: "release_note",
  pollEveryMinutes: 5,
  enabled: true,
  notify: true,
  sourceRole: "sendable",
};

describe("pollSource", () => {
  it("creates parsed signals for changed content", async () => {
    const fetchImpl = vi.fn(async () => {
      return new Response(
        `<rss><channel><item><title>Released GPT-5.3</title><link>https://openai.com/index/gpt-5-3/</link></item></channel></rss>`,
        { status: 200, headers: { etag: "abc" } },
      );
    });

    const result = await pollSource(source, fetchImpl as unknown as typeof fetch);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toBe(true);
      expect(result.parsedSignals).toHaveLength(1);
      expect(result.parsedSignals[0].shouldNotify).toBe(true);
      expect(result.etag).toBe("abc");
    }
  });

  it("a page counts as changed only if its articles changed, not its build ID", async () => {
    const page = (build: string, link = "gpt-5-3") =>
      vi.fn(async () => new Response(
        `<rss><!-- ${build} --><channel><item><title>Released a model</title><link>https://openai.com/index/${link}/</link></item></channel></rss>`,
      )) as unknown as typeof fetch;

    const first = await pollSource(source, page("build-1"));
    if (!first.ok) throw new Error(first.error);
    const seen = { ...source, lastContentHash: first.contentHash };

    expect(await pollSource(seen, page("build-2"))).toMatchObject({ ok: true, changed: false, parsedSignals: [] });
    expect(await pollSource(seen, page("build-2", "gpt-5-4"))).toMatchObject({ ok: true, changed: true });
  });

  it.each([
    ["the former parsers", "0a1b2c3d", false],
    ["the present parsers", "list:0a1b2c3d", true],
  ])("asks only for changes if the last hash is from %s", async (_name, lastContentHash, conditional) => {
    const fetchImpl = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response(null, { status: 304 }));
    await pollSource(
      { ...source, lastContentHash, etag: "abc", lastModified: "Tue, 01 Dec 2026 00:00:00 GMT" },
      fetchImpl as unknown as typeof fetch,
    );

    const headers = fetchImpl.mock.calls[0]![1].headers;
    expect("if-none-match" in headers).toBe(conditional);
    expect("if-modified-since" in headers).toBe(conditional);
  });

  it("records fetch failures without throwing", async () => {
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 500, statusText: "Server Error" }));
    const result = await pollSource(source, fetchImpl as unknown as typeof fetch);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.statusCode).toBe(500);
      expect(result.error).toContain("Server Error");
    }
  });

  it("reports a page without articles as a failure instead of a quiet success", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html><body>App shell</body></html>", { status: 200 }));
    const result = await pollSource({ ...source, parser: "html" }, fetchImpl as unknown as typeof fetch);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("No articles found") });
  });
});
