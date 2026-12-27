const DAY_MS = 24 * 60 * 60_000;

/** An article older than this is not news, for example after the bot was paused. */
export const MAX_RELEASE_AGE_DAYS = 7;

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?";
const DATE_IN_TEXT = new RegExp(
  `\\b(?:(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})|(${MONTH} \\d{1,2},? \\d{4}))\\b`,
  "i",
);

export function toIsoDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/**
 * Returns the first full calendar date in the text. A month with only a year is
 * ignored. So is the day-first form, because "Grok 4.6 Aug 2026" would read as
 * 6 August and could mark a new release as old.
 */
export function findDateInText(value: string): string | undefined {
  const match = value.match(DATE_IN_TEXT);
  if (!match) return undefined;
  if (match[1]) {
    return toIsoDate(`${match[1]}-${match[2]!.padStart(2, "0")}-${match[3]!.padStart(2, "0")}`);
  }
  return toIsoDate(`${match[4]!.replace(".", "")} UTC`);
}

export function isStaleRelease(publishedAt: string | undefined, now: number): boolean {
  return publishedAt !== undefined && now - Date.parse(publishedAt) > MAX_RELEASE_AGE_DAYS * DAY_MS;
}
