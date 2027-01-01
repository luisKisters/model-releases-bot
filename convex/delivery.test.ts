// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const NOW = Date.parse("2026-12-27T12:00:00Z");
const ARTICLE_URL = "https://mistral.ai/news/voxtral-4/";
const BAD_DRAFT = () => Response.json({ choices: [{ message: { content: "A draft in the wrong format." } }], usage: {} });
const NO_CREDIT = () => new Response(`{"error":{"message":"Insufficient credits"}}`, { status: 402 });

type Message = { text: string; reply_to_message_id?: number };

function stubNetwork(writer: () => Response, telegram: () => Response = () => Response.json({ ok: true, result: { message_id: 7 } })) {
  const calls = { model: 0, prompts: [] as string[], telegram: [] as Message[] };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.telegram.org/")) {
      calls.telegram.push(JSON.parse(String(init?.body)) as Message);
      return telegram();
    }
    if (url.startsWith("https://openrouter.ai/")) {
      calls.model += 1;
      calls.prompts.push(String(init?.body));
      return writer();
    }
    if (url.startsWith("https://api.deepseek.com/")) {
      calls.model += 1;
      return Response.json({ choices: [{ message: { content: "Summary." } }], usage: {} });
    }
    if (url === ARTICLE_URL) {
      return new Response(`<title>Voxtral 4</title><link rel="canonical" href="https://mistral.ai/news/gone/"><article>${"We are releasing Voxtral 4 today. ".repeat(20)}</article>`, {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("not found", { status: 404 });
  }));
  return calls;
}

async function approvedRelease(t: ReturnType<typeof convexTest>) {
  const { id } = await t.mutation(internal.releases.createOrSkipCandidate, {
    canonicalArticleUrl: ARTICLE_URL, lab: "Mistral", provider: "Mistral", sourceId: "mistral-rss",
    sourceUrl: "https://mistral.ai/rss.xml", title: "Voxtral 4", modelNames: ["Voxtral 4 <R&D>"],
    gateResult: { shouldSend: true, reasons: ["classifier: New model."] }, baseline: false, now: NOW,
  });
  return id;
}

/** Runs the delivery as often as the backoff allows within the given number of tries. */
async function deliver(t: ReturnType<typeof convexTest>, tries: number) {
  const reasons: string[] = [];
  for (let index = 0; index < tries; index += 1) {
    reasons.push((await t.action(internal.delivery.processApprovedReleaseDeliveries, {})).reason);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await t.finishInProgressScheduledFunctions();
    vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
  }
  return reasons;
}

describe("a release whose summary cannot be written", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    for (const name of ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]) {
      vi.stubEnv(name, "test-value-0123456789");
    }
    vi.stubEnv("RADAR_TELEGRAM_SEND_ENABLED", "true");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.each([
    ["the draft has the wrong format", BAD_DRAFT, "did not pass the check"],
    ["OpenRouter has no credit", NO_CREDIT, "the OpenRouter credit is used up"],
  ])("arrives once as a short alert after 3 attempts: %s", async (_name, writer, cause) => {
    const t = convexTest(schema, modules);
    const calls = stubNetwork(writer);
    const id = await approvedRelease(t);

    expect(await deliver(t, 2)).toEqual(["preparation_failed", "preparation_failed"]);
    expect(calls.telegram).toHaveLength(0);
    expect(await deliver(t, 1)).toEqual(["sent_short"]);
    const modelCalls = calls.model;

    expect(await deliver(t, 2)).toEqual(["no_pending_release", "no_pending_release"]);
    expect(calls.model).toBe(modelCalls);
    expect(calls.telegram).toHaveLength(1);
    expect(calls.telegram[0]!.text).toContain("Mistral — Voxtral 4 &lt;R&amp;D&gt;");
    expect(calls.telegram[0]!.text).toContain(`href="${ARTICLE_URL}"`);
    expect(calls.telegram[0]!.text).toContain(cause);
    expect(await t.run((ctx) => ctx.db.get("releaseCandidates", id))).toMatchObject({ deliveryStatus: "sent" });
  });

  test("has the full time for the delivery when the approval came late", async () => {
    const t = convexTest(schema, modules);
    stubNetwork(BAD_DRAFT);
    const id = await approvedRelease(t);
    const approvedAt = NOW + 7 * 24 * 60 * 60_000;
    await t.run((ctx) => ctx.db.patch("releaseCandidates", id, { approvedAt }));

    vi.setSystemTime(approvedAt + 60 * 60_000);
    expect(await deliver(t, 3)).toEqual(["preparation_failed", "preparation_failed", "sent_short"]);
  });

  test("gives the writer the address and the date that were checked", async () => {
    const t = convexTest(schema, modules);
    const calls = stubNetwork(BAD_DRAFT);
    const id = await approvedRelease(t);
    await t.run((ctx) => ctx.db.patch("releaseCandidates", id, { publishedAt: "2026-12-26T00:00:00.000Z" }));

    await deliver(t, 1);
    expect(calls.prompts[0]).toContain(`Official Article: ${ARTICLE_URL}`);
    expect(calls.prompts[0]).not.toContain("https://mistral.ai/news/gone/");
    expect(calls.prompts[0]).toContain("2026-12-26");
  });

  test("gets a summary if the credit is back after many tries of the former version", async () => {
    const t = convexTest(schema, modules);
    const calls = stubNetwork(BAD_DRAFT);
    const id = await approvedRelease(t);
    await t.run((ctx) => ctx.db.patch("releaseCandidates", id, {
      deliveryStatus: "failed", deliveryAttemptCount: 27, deliveryError: 'LLM API error 402 for role "final_writer"',
    }));

    // The former version stored no approval time, so this row has more time.
    vi.setSystemTime(NOW + 8 * 24 * 60 * 60_000);
    expect(await deliver(t, 2)).toEqual(["sent_short", "no_pending_release"]);
    expect(calls.prompts.length).toBeGreaterThan(0);
    expect(calls.telegram[0]!.text).not.toContain("credit");
  });

  test("is given up 7 days after the approval", async () => {
    const t = convexTest(schema, modules);
    const calls = stubNetwork(BAD_DRAFT);
    const id = await approvedRelease(t);
    await t.run((ctx) => ctx.db.patch("releaseCandidates", id, {
      approvedAt: NOW,
      // Saving a summary changes this time. It must not extend the limit.
      processedAt: NOW + 6 * 24 * 60 * 60_000,
    }));

    vi.setSystemTime(NOW + 8 * 24 * 60 * 60_000);
    expect(await deliver(t, 1)).toEqual(["too_old"]);
    expect(calls.telegram).toHaveLength(0);
  });

  test("a Telegram outage repeats only the sending, not the model calls", async () => {
    const t = convexTest(schema, modules);
    let online = false;
    const calls = stubNetwork(BAD_DRAFT, () =>
      online ? Response.json({ ok: true, result: { message_id: 7 } }) : new Response("{}", { status: 500 }));
    await approvedRelease(t);

    expect(await deliver(t, 3)).toEqual(["preparation_failed", "preparation_failed", "telegram_failed"]);
    const modelCalls = calls.model;
    online = true;
    expect(await deliver(t, 1)).toEqual(["sent_short"]);
    expect(calls.model).toBe(modelCalls);
  });
});
