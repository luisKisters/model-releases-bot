import { describe, expect, it } from "vitest";
import { findDateInText, isStaleRelease } from "../src/lib/radar/dates";

describe("findDateInText", () => {
  it.each([
    ["2026-09-22 MiMo-V2.6 Series Release", "2026-09-22"],
    ["DeepSeek-V4 Preview Release 2026/04/24", "2026-04-24"],
    ["December 21, 2026 Product", "2026-12-21"],
    ["Product Aug 6, 2026 Grok 4.6", "2026-08-06"],
  ])("reads %s", (text, expected) => {
    expect(findDateInText(text)?.slice(0, 10)).toBe(expected);
  });

  it("does not read a model version as the day", () => {
    expect(findDateInText("Grok 4.6 Aug 2026")).toBeUndefined();
    expect(findDateInText("Grok 4 Jul 2025")).toBeUndefined();
  });
});

describe("isStaleRelease", () => {
  const now = Date.parse("2026-12-27T00:00:00Z");

  it("keeps recent and undated articles", () => {
    expect(isStaleRelease("2026-12-21T00:00:00Z", now)).toBe(false);
    expect(isStaleRelease(undefined, now)).toBe(false);
  });

  it("drops articles that were published while the bot was paused", () => {
    expect(isStaleRelease("2026-11-16T00:00:00Z", now)).toBe(true);
  });
});
