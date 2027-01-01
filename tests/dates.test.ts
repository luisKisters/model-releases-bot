import { describe, expect, it } from "vitest";
import { findDateInText, isStaleRelease, toIsoDate } from "../src/lib/radar/dates";

describe("toIsoDate", () => {
  it.each([
    ["2026-12-29T00:00:00+08:00", "2026-12-29T00:00:00.000Z"],
    ["2026-12-29T09:30:00+08:00", "2026-12-29T01:30:00.000Z"],
  ])("keeps the day of the lab: %s", (value, expected) => {
    expect(toIsoDate(value)).toBe(expected);
  });
});

describe("findDateInText", () => {
  it.each([
    ["2026-09-22 MiMo-V2.6 Series Release", "2026-09-22"],
    ["DeepSeek-V4 Preview Release 2026/04/24", "2026-04-24"],
    ["December 21, 2026 Product", "2026-12-21"],
    ["Product Aug 6, 2026 Grok 4.6", "2026-08-06"],
  ])("reads %s", (text, expected) => {
    expect(findDateInText(text)?.slice(0, 10)).toBe(expected);
  });

  it.each([
    "Building on our December 1, 2026 release, today we introduce Voxtral 4.",
    "On December 1, 2026 we showed a preview.",
  ])("ignores a date inside a sentence: %s", (text) => {
    expect(findDateInText(text)).toBeUndefined();
  });

  it("reads a labelled date and a date line behind a date in a sentence", () => {
    expect(findDateInText("published on December 21, 2026")?.slice(0, 10)).toBe("2026-12-21");
    expect(findDateInText("5 min read December 21, 2026")?.slice(0, 10)).toBe("2026-12-21");
    expect(findDateInText("After our June 1, 2026 preview | Dec 21, 2026")?.slice(0, 10)).toBe("2026-12-21");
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

  it("keeps an article that was found in time and waited for a provider", () => {
    const foundAt = Date.parse("2026-12-21T00:00:00Z");
    expect(isStaleRelease("2026-12-15T00:00:00Z", now, foundAt)).toBe(false);
    expect(isStaleRelease("2026-12-13T00:00:00Z", now, foundAt)).toBe(true);
  });

  it("drops an article that waited for more than 7 days", () => {
    const published = "2026-12-19T00:00:00Z";
    expect(isStaleRelease(published, now, Date.parse(published))).toBe(true);
  });
});
