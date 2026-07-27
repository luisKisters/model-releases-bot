import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LiveReleaseRejectedError,
  requireVerifiedV22Pair,
} from "../src/lib/radar/liveReleasePipeline";

const verified = {
  approved: true,
  rejected: false,
  verifierOutput: {
    approved: true,
    findings: [],
    checkedClaims: 8,
    unsupportedCount: 0,
  },
};

const message1 = `🔵 <b>Google Gemini — Model X</b> <code>model-x</code>
<b>Verdict.</b> Evidence-backed verdict. (full breakdown in reply ⤵️)
<b>Facts.</b> Context [placeholder]
📊 <b>Benchmarks</b> <i>(Artificial Analysis)</i>
Not yet listed on Artificial Analysis.
🔗 <i>Sources: <a href="https://example.com/release">Announcement</a></i>`;

const message2 = `↩️ <b>Model X — full breakdown</b>
📝 <b>In-depth summary</b>
<blockquote expandable>AI-generated evidence summary.</blockquote>
🛡 <b>System card — not published</b>
<blockquote expandable>No system/model card published at launch.</blockquote>`;

describe("verified v2.2 live delivery contract", () => {
  it("accepts a verified AI-summary/Artificial-Analysis message pair", () => {
    expect(
      requireVerifiedV22Pair({ ...verified, message1, message2 }),
    ).toEqual({ message1, message2 });
  });

  it("refuses the legacy one-card model-release format", () => {
    expect(() =>
      requireVerifiedV22Pair({
        ...verified,
        message1: "Model release\nLab: Google\nSummary: Official source announcing Model X.",
        message2: "",
      }),
    ).toThrow(/refusing the legacy one-card fallback/i);
  });

  it("refuses a message pair with no Artificial Analysis section", () => {
    expect(() =>
      requireVerifiedV22Pair({
        ...verified,
        message1: message1.replace("📊 <b>Benchmarks</b>", "Benchmarks"),
        message2,
      }),
    ).toThrow(/required v2.2/i);
  });

  it("refuses verifier-rejected output", () => {
    expect(() =>
      requireVerifiedV22Pair({
        ...verified,
        approved: false,
        verifierOutput: {
          approved: false,
          findings: [],
          checkedClaims: 8,
          unsupportedCount: 1,
        },
        message1,
        message2,
      }),
    ).toThrow(LiveReleaseRejectedError);
  });

  it("keeps Convex delivery disconnected from the legacy formatter", () => {
    const pollingSource = readFileSync(
      new URL("../convex/polling.ts", import.meta.url),
      "utf8",
    );
    const deliverySource = readFileSync(
      new URL("../convex/delivery.ts", import.meta.url),
      "utf8",
    );
    expect(pollingSource).toContain(
      "internal.delivery.processApprovedReleaseDeliveries",
    );
    expect(deliverySource).toContain("runLiveReleasePipeline");
    expect(deliverySource).toContain("sendReleasePair");
    expect(`${pollingSource}\n${deliverySource}`).not.toContain(
      "formatTelegramSignal",
    );
    expect(`${pollingSource}\n${deliverySource}`).not.toContain(
      "sendTelegramMarkdownMessage",
    );
  });
});
