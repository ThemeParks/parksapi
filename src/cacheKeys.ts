/**
 * Catalogue of cache keys that hold persistent operational state rather than
 * cached upstream data.
 *
 * The cache stores two different kinds of thing under one namespace. Most of
 * it is a copy of an upstream response: disposable, and re-fetchable at the
 * cost of one request. A little of it is a record of what we have OBSERVED
 * over time, which no request can rebuild. Flushing the first is routine.
 * Flushing the second changes what we publish.
 *
 * A flush means "re-fetch from upstream". It must never also mean "forget what
 * we have observed", so the clear paths in cache.ts step over any key carrying
 * a fragment listed here. Callers that genuinely want a destination reset
 * rather than a re-fetch pass `includePersistent`.
 *
 * Fragments are matched anywhere in the key, so a per-park or per-id segment
 * in the middle is fine. Kept in their own module, rather than in cache.ts, so
 * a generic cache does not have to name domain concepts, and out of the
 * package entry point so they stay internal.
 */

/**
 * Whether an entity id has ever been seen live, plus the degraded-feed guard
 * beside it. Only ever gains entries for ids PRESENT in the current feed, so
 * losing it leaves an already-absent id unretireable for good and freezes its
 * stale published row. See Destination.applyLiveEntityRetirement.
 */
export const LIVE_ENTITY_RETIREMENT_FRAGMENT = ':liveEntityRetirement';

/**
 * Every fragment marking persistent state.
 *
 * Frozen because `as const` is compile-time only: without it a JavaScript
 * consumer of the built package could push onto the live array and change
 * what every future flush protects.
 *
 * Add to this list when adding state whose loss changes what we publish, or
 * costs someone other than us, rather than merely costing a fetch.
 */
export const PERSISTENT_KEY_FRAGMENTS = Object.freeze([
  LIVE_ENTITY_RETIREMENT_FRAGMENT,

  // Which DLP attractions bear a queue. The wait feed falls silent after park
  // close, so rebuilding from it then classifies roughly a hundred rides as
  // walkthroughs and publishes them with no `queue` object at all: STANDBY and
  // SINGLE_RIDER vanish until the feed wakes the next morning.
  ':dlp:queueBearingHistory',

  // Which DLP attractions have recently advertised a single-rider line. Milder
  // sibling of the above: SINGLE_RIDER drops off rides not currently
  // advertising it, until re-observed.
  ':dlp:singleRiderRecent',

  // Fantawild's never-shrink roster baseline. Lose it inside the upstream
  // overnight prune window and the shrunken roster becomes the new baseline,
  // which truncates buildEntityList — entity deletion downstream, not a frozen
  // row.
  ':roster:v1:',

  // Whether a Fantawild park has ever reported a real wait. Write-once by
  // design; losing it re-suppresses live waits until one is next seen.
  ':liveWaitsObserved:v1:',

  // Whether a Fantawild item has ever been seen as a SHOW. A 30-day record,
  // refreshed on every sighting and only ever written true, so a day with no
  // performance windows cannot lock a show into ATTRACTION. Losing it flips the
  // item's published type back to what the feed says until the next sighting.
  // Not consulted for an item with a height limit unless it is tagged as a live
  // performance: a ride's dispatch times must not lock it into SHOW.
  ':seenAsShow:v1:',

  // A Fantawild item's remembered type (SHOW or ATTRACTION), kept a year and
  // refreshed whenever the item carries stable evidence. Losing it sends the
  // item back to guessing from one day's showtimes, which is what flipped
  // types back and forth before the memory existed.
  ':type:v2:',

  // Universal Beijing's first-seen map pin per show, kept 30 days. Upstream
  // reports a show's position as the day's venue during opening hours and a
  // default spot overnight; losing the pin lets the published location jump
  // between the two again until a new one is remembered.
  ':showPin:v1:',

  // Long-lived upstream refresh tokens. Losing one is self-healing, but it
  // ends a session that could have been renewed and starts a new sign-in, so
  // a cache flush keeps them.
  ':refreshToken',

  // Energylandia's last known Christmas-market stall ids. Losing it during a
  // map-service outage republishes every stall as an attraction and deletes
  // it again on recovery.
  'energylandia:marketStalls:lastGood',

  // Futuroscope's last full POI list. The API sometimes answers with whole
  // spaces missing; without this record a flush during such a spell publishes
  // the short list, deleting those attractions until a full answer returns.
  'futuroscope:poi:lastGood',
] as const);

/**
 * SQL `AND` clauses and bound parameters that exclude persistent keys from a
 * DELETE or eviction SELECT.
 *
 * Returns clauses only, so the caller composes them into its own statement.
 * The patterns are built with an explicit ESCAPE: `_` is a single-character
 * wildcard in SQL LIKE, so an unescaped fragment would protect more than it
 * names. An empty fragment is skipped rather than expanded to `%%`, which
 * matches every key and would silently turn the whole DELETE into a no-op.
 */
export function persistentKeyExclusion(): {clauses: string[], params: string[]} {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const fragment of PERSISTENT_KEY_FRAGMENTS) {
    if (!fragment) continue;
    clauses.push("key NOT LIKE ? ESCAPE '\\'");
    params.push(`%${fragment.replace(/[\\%_]/g, '\\$&')}%`);
  }
  return {clauses, params};
}
