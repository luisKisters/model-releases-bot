import { describe, expect, it } from "vitest";
import {
  buildVerifiedReleaseNote,
  defaultReplayReleaseIds,
  extractEvidenceLinks,
  formatVerifiedReleaseNote,
  selectReleaseReplayCases,
} from "../src/lib/radar/releaseMessages";
import { extractModelNames, filterModelNamesForLab, withModelAliases } from "../src/lib/radar/text";

describe("release replay messages", () => {
  it("includes the requested Sonnet 5 replay plus two selected-lab releases", () => {
    expect(defaultReplayReleaseIds).toEqual([
      "anthropic-claude-sonnet-5",
      "mistral-small-4",
      "elevenlabs-eleven-v3-ga",
    ]);
  });

  it("builds verified notes for all default replay releases", () => {
    const notes = selectReleaseReplayCases().map((releaseCase) => buildVerifiedReleaseNote(releaseCase));

    expect(notes).toHaveLength(3);
    expect(notes.every((note) => note.gate.shouldSend)).toBe(true);
    expect(notes.map((note) => note.provider)).toEqual(["Anthropic", "Mistral", "ElevenLabs"]);
  });

  it("renders concise Telegram-ready release notes with provenance", () => {
    const [releaseCase] = selectReleaseReplayCases(["anthropic-claude-sonnet-5"]);
    const note = buildVerifiedReleaseNote(releaseCase);
    const message = formatVerifiedReleaseNote(note);

    expect(message).toContain("Verified model release: Introducing Claude Sonnet 5");
    expect(message).toContain("Lab: Anthropic");
    expect(message).toContain("Weaknesses/unknowns:");
    expect(message).toContain("Sources:");
    expect(message.length).toBeLessThanOrEqual(4096);
  });

  it("detects linked system and benchmark evidence from article HTML", () => {
    const links = extractEvidenceLinks(
      `<a href="/system-card.pdf">Claude Sonnet 5 System Card</a>
       <a href="https://example.com/benchmarks">Benchmark details</a>`,
      "https://www.anthropic.com/news/claude-sonnet-5",
    );

    expect(links).toEqual([
      {
        kind: "system_card",
        label: "Claude Sonnet 5 System Card",
        url: "https://www.anthropic.com/system-card.pdf",
      },
      {
        kind: "benchmark",
        label: "Benchmark details",
        url: "https://example.com/benchmarks",
      },
    ]);
  });

  it("extracts current lab model names", () => {
    expect(extractModelNames("Introducing Claude Sonnet 5 as claude-sonnet-5")).toContain("Claude Sonnet 5");
    expect(extractModelNames("Introducing Mistral Small 4 and mistral-small-latest")).toContain("Mistral Small 4");
    expect(extractModelNames("Eleven v3 is generally available")).toContain("Eleven v3");
    expect(extractModelNames("Introducing Command A")).toContain("Command A");
  });

  it("filters extracted names to the release lab and removes URL/artifact names", () => {
    const extracted = extractModelNames(
      [
        "DeepSeek-V4, DeepSeek-V4-Pro and DeepSeek-V4-Flash are released.",
        "The article compares against Gemini-3.1-Pro and Claude.",
        "Links mention deepseek-ai, deepseek.com, DeepSeek_V4.pdf, deepseek-chat, and deepseek-reasoner.",
      ].join(" "),
    );

    expect(filterModelNamesForLab("DeepSeek", extracted)).toEqual([
      "DeepSeek-V4-Pro",
      "DeepSeek-V4-Flash",
    ]);
  });

  it("filters newly selected labs away from benchmark comparator models", () => {
    const extracted = extractModelNames(
      "Kimi K2.7 Code improves over Kimi K2.6 while benchmarks compare GPT-5.5 and Claude Opus 4.8. MiniMax M3 and GLM-5.2 are separate releases.",
    );

    expect(filterModelNamesForLab("Kimi", extracted)).toEqual([
      "Kimi K2.7 Code",
      "Kimi K2.6",
    ]);
    expect(filterModelNamesForLab("MiniMax", extracted)).toEqual(["MiniMax M3"]);
    expect(filterModelNamesForLab("Z.ai", extracted)).toEqual(["GLM-5.2"]);
  });
});

describe("withModelAliases", () => {
  it("adds the API name of an approved model and no comparison model", () => {
    expect(withModelAliases(["Claude Opus 5"], "Use claude-opus-5. It beats Gemini-3 and Claude Opus 4.")).toEqual([
      "Claude Opus 5",
      "claude-opus-5",
    ]);
  });
});
