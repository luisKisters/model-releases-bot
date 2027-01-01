const DAY_MS = 24 * 60 * 60_000;

/** An article older than this is not news, for example after the bot was paused. */
export const MAX_RELEASE_AGE_DAYS = 7;

const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?";
const DATE_IN_TEXT = new RegExp(
  `\\b(?:(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})|(${MONTH} \\d{1,2},? \\d{4}))\\b`,
  "gi",
);
// Words that put a date inside a sentence, as in "building on our December 1,
// 2026 release". Such a date is not the date of the article.
// A line break ends the sentence, so a date line below a heading is one.
const PROSE_BEFORE_DATE = /(?:^|\s)(?:[a-z][a-z'’]*|On|In|Since|From|After|Before|Until|Our|The|This)[^\S\n]+$/;
const DATE_LABEL = /\b(?:published|posted|updated|read)(?:\s+on)?:?\s+$/i;

export function toIsoDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  // Midnight in the time zone of the lab stands for a day. In UTC it would be
  // the day before for a lab in China.
  const day = value.trim().match(/^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?[+-]\d{2}:?\d{2}$/)?.[1];
  const time = Date.parse(day ?? value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

/**
 * Returns the first full calendar date that stands alone, such as a date line.
 * A date inside a sentence is ignored. A month with only a year is
 * ignored. So is the day-first form, because "Grok 4.6 Aug 2026" would read as
 * 6 August and could mark a new release as old.
 */
export function findDateInText(value: string): string | undefined {
  const match = [...value.matchAll(DATE_IN_TEXT)].find((candidate) => {
    const before = value.slice(0, candidate.index);
    return DATE_LABEL.test(before) || !PROSE_BEFORE_DATE.test(before);
  });
  if (!match) return undefined;
  if (match[1]) {
    return toIsoDate(`${match[1]}-${match[2]!.padStart(2, "0")}-${match[3]!.padStart(2, "0")}`);
  }
  return toIsoDate(`${match[4]!.replace(".", "")} UTC`);
}

/**
 * An article that was found in time stays current while it waits, for example
 * during a provider outage. It may wait for 7 days, so a longer pause of the
 * bot does not send old news.
 */
export function isStaleRelease(publishedAt: string | undefined, now: number, foundAt = now): boolean {
  if (publishedAt === undefined) return false;
  const maxAgeMs = MAX_RELEASE_AGE_DAYS * DAY_MS;
  return now - foundAt > maxAgeMs || foundAt - Date.parse(publishedAt) > maxAgeMs;
}
