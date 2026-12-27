import { describe, expect, it, vi } from "vitest";
import { fetchArticle } from "../src/lib/radar/articleFetch";

const longText = "This model is available today. ".repeat(30);

function respondWith(body: string, contentType = "text/html") {
  return vi.fn(async (_url: string) => new Response(body, { status: 200, headers: { "content-type": contentType } }));
}

describe("fetchArticle", () => {
  it("skips a small teaser card and reads the real article text", async () => {
    const { article } = await fetchArticle("https://x.ai/news/grok-4-7", {
      fetchImpl: respondWith(`<body><nav>Menu</nav><article>Try Grok</article><div><p>${longText}</p></div></body>`),
    });

    expect(article.body).toContain("available today");
    expect(article.body).not.toContain("Menu");
  });

  it("reads a Qwen article from the blog endpoint and keeps the public URL", async () => {
    const fetchImpl = respondWith(
      JSON.stringify({ data: { content: `<title>Qwen4-Max | Qwen</title><article>${longText}</article>` } }),
      "application/json",
    );
    const { article, fetched } = await fetchArticle("https://qwen.ai/blog?id=qwen4-max", { fetchImpl });

    expect(fetchImpl.mock.calls[0]?.[0]).toContain("/api/v2/article/?path=qwen4-max");
    expect(article.title).toBe("Qwen4-Max");
    expect(fetched.finalUrl).toBe("https://qwen.ai/blog?id=qwen4-max");
    expect(article.body).toContain("available today");
  });

  it("reads only the linked entry of a release log", async () => {
    const { article, publishedAt } = await fetchArticle("https://mimo.mi.com/docs/en-US/updates/model#new", {
      fetchImpl: respondWith(
        `<main><h2 id="new">2026-09-22 MiMo-V2.6 Release</h2><p>New entry.</p><h2 id="old">2026-06-02 Old</h2><p>Old entry.</p></main>`,
      ),
    });

    expect(article.title).toBe("2026-09-22 MiMo-V2.6 Release");
    expect(article.body).toContain("New entry.");
    expect(article.body).not.toContain("Old entry.");
    expect(publishedAt).toBe("2026-09-22T00:00:00.000Z");
  });

  it("finds a publication date nested in JSON-LD", async () => {
    const { publishedAt } = await fetchArticle("https://www.kimi.com/blog/kimi-k3", {
      fetchImpl: respondWith(
        `<script type="application/ld+json">{"@graph":[{"@type":"Article","datePublished":"2026-12-22"}]}</script><article>${longText}</article>`,
      ),
    });

    expect(publishedAt).toBe("2026-12-22T00:00:00.000Z");
  });

  it("prefers the visible date when the page metadata is older", async () => {
    const { publishedAt } = await fetchArticle("https://mistral.ai/news/timestral/", {
      fetchImpl: respondWith(
        `<meta property="article:published_time" content="2026-07-15"><article>October 15, 2026 ${longText}</article>`,
      ),
    });

    expect(publishedAt).toBe("2026-10-15T00:00:00.000Z");
  });
});
