/**
 * How long to keep a live feed's answer, judged by a park's published hours.
 *
 * For a park whose rides are all closed outside its hours whatever the feed
 * says, asking the feed at the open rate all night changes nothing.
 */

/** A stretch of published opening hours, as ISO date-times. */
export type FeedHours = {openingTime: string; closingTime: string};

/** How long an answer is kept while a park is shut. */
export const FEED_SHUT_SECONDS = 1800;
/** The open rate starts this long before a published opening. */
export const FEED_LEAD_MS = 30 * 60_000;

/**
 * Seconds to keep an answer read at `now`: `openSeconds` from half an hour
 * before an opening until the close, and half an hour otherwise. The shut rate
 * never runs past the point where the next opening's open rate starts, so an
 * opening is not met with an old answer.
 */
export function feedKeepSeconds(hours: FeedHours[], now: Date, openSeconds: number): number {
  const nowMs = now.getTime();
  let keep = FEED_SHUT_SECONDS;
  for (const {openingTime, closingTime} of hours) {
    const from = Date.parse(openingTime) - FEED_LEAD_MS;
    const to = Date.parse(closingTime);
    if (!Number.isFinite(from) || !Number.isFinite(to) || nowMs > to) continue;
    if (nowMs >= from) return openSeconds;
    keep = Math.min(keep, Math.ceil((from - nowMs) / 1000));
  }
  return keep;
}
