/**
 * SeaWorld / Busch Gardens Parks TypeScript Implementation
 *
 * Supports 7 destinations covering all 12 parks the operator publishes:
 *  - SeaWorld Orlando (SeaWorld + Aquatica + Discovery Cove)
 *  - SeaWorld San Antonio (SeaWorld + Aquatica)
 *  - SeaWorld San Diego
 *  - Busch Gardens Tampa (Busch Gardens + Adventure Island)
 *  - Busch Gardens Williamsburg (Busch Gardens + Water Country USA)
 *  - Sesame Place Philadelphia
 *  - Sesame Place San Diego
 *
 * The full park list is enumerable at `v1/park/` (no path parameter), which
 * returns every park's UUID, brand and name. That is where the UUIDs below come
 * from, so a park added by the operator is discoverable rather than guessed —
 * check it before assuming a park has no feed.
 *
 * Not every park reports queues. The water parks (Adventure Island, both
 * Aquaticas, Water Country USA) and Discovery Cove return an empty `WaitTimes`
 * array while still publishing a full POI list and operating calendar, so they
 * are entity-and-schedule parks by design, not a broken join. Third-party
 * aggregators list wait times for some of them; the operator's own feed does
 * not carry any.
 *
 * API: base URL is config-only (`SEAWORLD_BASEURL`), no auth required.
 */

import {Destination, type DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {http, type HTTPObj} from '../../http.js';
import {cache, CacheLib} from '../../cache.js';
import {destinationController} from '../../destinationRegistry.js';
import type {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {formatDate, localFromFakeUtc, rollPastMidnightClose, shiftDateString} from '../../datetime.js';

/**
 * `LastUpDateTime` is US Eastern for every park in the family, whatever zone
 * the park itself sits in. See readingAgeMinutes() for the measurements.
 */
const SEAWORLD_STAMP_TIMEZONE = 'America/New_York';

/**
 * How old a reading may be and still count as live evidence that a ride is
 * running.
 *
 * Measured bounds, not guessed. The freshest positive in a park — the value
 * that actually casts the vote — has a median age of about 3 minutes at five
 * parks and 12 at SeaWorld Orlando, whose feed runs slower; the worst observed
 * was 37. Going the other way, the youngest stale positive still being served
 * after every park had shut was 182 minutes. So the usable range is roughly
 * 40 to 180 and every value in it behaves identically on the captured data.
 *
 * 90 rather than 60 because of the DST fall-back. constructDateTime resolves an
 * ambiguous wall clock to the first pass, so during the repeated hour every
 * reading computes exactly 60 minutes too old. At 60 the evidence vote would
 * vanish family-wide for that hour — which in 2026 lands on Halloween night,
 * mid Howl-O-Scream, with isParkOpenNow failing the same way at the same time.
 */
const SEAWORLD_FRESH_READING_MINUTES = 90;

/** How long a park detail is held. Attractions and later months rarely change. */
const PARK_DETAIL_HELD_SECONDS = 12 * 60 * 60;

/**
 * How old a held park detail may be before a schedule build asks again, from
 * HOURS_WATCH_LEAD_MS before a park opens until it closes. A park that shuts at
 * short notice drops the day from its hours on the day itself: SeaWorld San
 * Diego did on 2027-01-01, and the 12 hour copy went on listing the day after
 * the gates should have opened.
 */
const HOURS_FRESH_SECONDS = 60 * 60;

/** How long before opening a park's hours are watched. Outside that, a change waits for the held copy to run out. */
const HOURS_WATCH_LEAD_MS = 6 * 60 * 60 * 1000;

/** How long the watched days are remembered. Longer than any day stays in hoursWatch(). */
const HOURS_WATCH_HELD_SECONDS = 4 * 24 * 60 * 60;

/** Per opening date, when to start and stop watching a park's hours (epoch ms). */
type HoursWatch = Record<string, {from: number; until: number}>;

/**
 * ASL-interpreted performances.
 *
 * The operator publishes an interpreted performance as its own `Shows` POI,
 * with its own id and its own ShowTimes row, next to the regular show:
 * "ASL - Fiends" beside "Fiends" (Busch Gardens Williamsburg; its winter
 * listings drop the dash: "ASL Gloria!" beside "Gloria!"), "Storytime with
 * Friends with ASL Interpretation" beside "Storytime with Friends" (Sesame
 * Place San Diego). Older SeaWorld Orlando listings used a suffix instead:
 * "Orca Encounter - ASL Saturday".
 *
 * Emitted as-is, each becomes a second entity for the same show, with none of
 * the base show's history and no link to it. So an ASL listing is never an
 * entity of its own. When the base show exists in the same park, the
 * interpreted performances are folded into it as showtimes of type
 * ASL_SHOWTIME_TYPE, so one entity carries the whole schedule and a guest can
 * still see which performances are interpreted.
 *
 * When no show of that name is listed in the same park (the base show has left
 * the feed, or is named differently), the ASL listing is dropped with its
 * performances: it is still a variant of a show, not a show, and publishing it
 * would put the duplicate entity back. The name patterns below are the only
 * gate in that case, which is why they match "ASL" solely as a leading word
 * or as a trailing "- ASL ..." / "with ASL Interpretation" marker.
 */
export const ASL_SHOWTIME_TYPE = 'Performance - ASL';

const ASL_NAME_PATTERNS: RegExp[] = [
  /^\s*ASL\s*[-\u2013\u2014:]\s*(.+?)\s*$/i,          // "ASL - Fiends"
  /^\s*ASL\s+(?![-\u2013\u2014:])(.+?)\s*$/i,       // "ASL Gloria!" (winter 2026, no separator)
  /^(.+?)\s+with\s+ASL\s+Interpretation!?\s*$/i,        // "... with ASL Interpretation!"
  /^(.+?)\s*[-\u2013\u2014]\s*ASL\b.*$/i,              // "Orca Encounter - ASL Saturday"
];

/** The base show name an ASL listing refers to, or null if the name is not an ASL listing. */
export function aslBaseName(name: string): string | null {
  // The operator may put its "ALL-NEW!" tag in front of "ASL": match on the clean name.
  const clean = cleanPoiName(name);
  for (const re of ASL_NAME_PATTERNS) {
    const m = re.exec(clean);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

/**
 * A leading "ALL-NEW!" marketing tag. SeaWorld's CMS prefixes a season's new
 * experiences with it ("ALL-NEW! Byte Bar", "ALL NEW! - Expedition Odyssey
 * Fire & Ice", "All-New! Coral Candy Club"). It is not part of the name, and
 * dropping it next season would rename every entity that carried it.
 */
const MARKETING_PREFIX = /^\s*all[\s-]*new\s*!+\s*(?:[-\u2013\u2014:]\s*)?/i;

/** A POI's display name without the marketing prefix. */
export function cleanPoiName(name: string): string {
  const cleaned = String(name ?? '').replace(MARKETING_PREFIX, '').trim();
  return cleaned || String(name ?? '').trim();
}

/** Case- and punctuation-insensitive key, so "Welcome to Our Street!" matches "Welcome to Our Street". */
function showNameKey(name: string): string {
  return cleanPoiName(name).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * For one park's show POIs: ASL listing id -> base show id, for every ASL
 * listing whose base show is in the same list. JSON-safe (plain object).
 * When the base show itself is duplicated, the listing maps to its canonical id.
 */
export function mapAslShowsToBase(shows: Array<{Id: string; Name: string}>): Record<string, string> {
  return mapShowAliases(shows).asl;
}

/**
 * Show POIs that are not entities of their own, for one park:
 *
 * - `asl`: ASL listing id -> base show id (see aslBaseName). Their performances
 *   are folded into the base show as ASL_SHOWTIME_TYPE.
 * - `aslOrphan`: ASL listing ids whose base show is not in the list. Neither an
 *   entity nor a live row; their performances are dropped.
 * - `duplicate`: id -> canonical id, for shows the feed publishes more than once
 *   under the same name. SeaWorld Orlando lists "Sea Lions: Flippers, Facts &
 *   Fun" twice and Sesame Place Philadelphia lists "Meet Dinger" three times,
 *   with nothing to tell the copies apart (same category and subtype, no tag,
 *   no coordinates); one copy carries the day's showtimes, another none. The
 *   canonical copy is the lowest id, which stays the same for as long as the
 *   copies exist, so the entity id does not move between days. The others'
 *   showtimes merge into it as ordinary performances.
 *
 * Name matching uses showNameKey (case, punctuation and "ALL-NEW!" insensitive).
 * JSON-safe (plain objects).
 */
export function mapShowAliases(shows: Array<{Id: string; Name: string}>): {
  asl: Record<string, string>;
  aslOrphan: Record<string, true>;
  duplicate: Record<string, string>;
} {
  const canonical = new Map<string, string>();
  for (const s of shows) {
    if (aslBaseName(s.Name) !== null) continue;
    const key = showNameKey(s.Name);
    const cur = canonical.get(key);
    if (cur === undefined || s.Id < cur) canonical.set(key, s.Id);
  }
  const asl: Record<string, string> = {};
  const aslOrphan: Record<string, true> = {};
  const duplicate: Record<string, string> = {};
  for (const s of shows) {
    const base = aslBaseName(s.Name);
    if (base !== null) {
      const baseId = canonical.get(showNameKey(base));
      if (baseId && baseId !== s.Id) asl[s.Id] = baseId;
      else aslOrphan[s.Id] = true;
      continue;
    }
    const id = canonical.get(showNameKey(s.Name));
    if (id && id !== s.Id) duplicate[s.Id] = id;
  }
  return {asl, aslOrphan, duplicate};
}

// ---------------------------------------------------------------------------
// API response types
// ---------------------------------------------------------------------------

type SeaworldPOIData = {
  Id: string;
  Name: string;
  Type: string;
  Coordinate?: {Latitude: number; Longitude: number};
  MinimumHeight?: string;
  ShowTimes?: unknown[];
};

type SeaworldParkDetail = {
  Id: string;
  park_Name: string;
  TimeZone: string;
  map_center?: {Latitude: number; Longitude: number};
  POIs: Record<string, SeaworldPOIData[]>;
  open_hours: Array<{
    opens_at: string;
    closes_at: string;
    date: string;
  }>;
};

type SeaworldAvailabilityResponse = {
  WaitTimes: Array<{
    Id: string;
    Minutes: number;
    Status: string;
    StatusDisplay: string | null;
    Title: string;
    LastUpDateTime: string;
  }>;
  ShowTimes: Array<{
    Id: string;
    ShowTimes: Array<{
      StartDateTime: string;
      EndDateTime: string;
      // Local time strings (no timezone suffix) — same value as StartDateTime/EndDateTime
      // minus the UTC offset.  The JS used StartTime/EndTime as local times.
      StartTime: string;
      EndTime: string;
    }>;
  }>;
};

/**
 * Decrement the date portion of a local ISO string by one day, preserving the
 * time-of-day and UTC offset (safe within a single DST season). Used to correct
 * a source glitch where closes_at is dated a day late.
 */
function rollDateBackOneDay(localIso: string): string {
  const tIdx = localIso.indexOf('T');
  const d = new Date(`${localIso.slice(0, tIdx)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  // utc-date-ok: the date half of a local ISO string, re-anchored at T00:00:00Z
  // purely to decrement it. The time and offset are carried over untouched.
  return d.toISOString().slice(0, 10) + localIso.slice(tIdx);
}

// ---------------------------------------------------------------------------
// Base class shared by all SeaWorld/Busch Gardens destinations
// ---------------------------------------------------------------------------

/**
 * SeaworldDestination is a shared base class for all SeaWorld and Busch
 * Gardens destinations. Subclasses specify which park UUIDs (resortIds) to
 * include, their timezone, and their destinationId.
 */
@config
export class SeaworldDestination extends Destination {
  // -------------------------------------------------------------------------
  // Config properties (loaded from env vars with SEAWORLD_ prefix)
  // -------------------------------------------------------------------------

  @config
  baseURL: string = '';

  @config
  appVersion: string = 'android-7.1.17.117525';

  // The list of park UUIDs for this destination (set by subclasses)
  resortIds: string[] = [];

  // Human-readable destination name (set by subclasses)
  destinationName: string = '';

  // Canonical ID used for this destination's entity (set by subclasses)
  destinationId: string = '';

  // IANA timezone for this destination (set by subclasses)
  timezone: string = 'America/New_York';

  /**
   * `Shows` POIs, by feed Id, that are walk-through attractions rather than
   * performances. Published as ATTRACTION instead of SHOW; the id is unchanged.
   *
   * This is a per-destination list because the feed carries nothing that sets
   * such an item apart. Every field that could classify one (Type, SubType,
   * Category, Subcategory, ShowType, FilterTags, Tags) is identical to, or
   * absent on, dozens of real performances across the family, and an empty
   * `ShowTimes` array is common to plenty of real shows too. Set by
   * subclasses; empty by default.
   */
  walkThroughShowIds: ReadonlySet<string> = new Set();

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('SEAWORLD');
  }

  // -------------------------------------------------------------------------
  // Cache key prefix — prevents cross-park cache collisions since all parks
  // share this base class and the same cached method names.
  // -------------------------------------------------------------------------
  getCacheKeyPrefix(): string {
    return `seaworld:${this.destinationId}`;
  }

  // -------------------------------------------------------------------------
  // HTTP fetch methods
  // -------------------------------------------------------------------------

  /**
   * Fetch detailed data for a single park UUID.
   *
   * One document holds the POIs and the whole calendar; the API has no request
   * for the hours alone. Cached 1 minute here, only to merge requests made
   * close together: getParkDetail() holds the answer, and a copy held as long
   * down here would be handed to getParkDetailForSchedule() as a new one.
   */
  @http({cacheSeconds: 60, retries: 2})
  async fetchParkDetail(parkId: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseURL}v1/park/${parkId}`,
      headers: {
        'user-agent': 'okhttp/4.12.0',
        'app_version': this.appVersion,
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch live availability data (wait times + show times) for a single park.
   * Cached for 1 minute.
   */
  @http({cacheSeconds: 60, retries: 2})
  async fetchAvailability(parkId: string, searchDate: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseURL}v1/park/${parkId}/availability/`,
      queryParams: {searchDate},
      headers: {
        'user-agent': 'okhttp/4.12.0',
        'app_version': this.appVersion,
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  // -------------------------------------------------------------------------
  // Cached data retrieval methods
  // -------------------------------------------------------------------------

  /** Cache key, without the destination prefix, for one park's detail, its freshness marker or its watched days. */
  private parkDetailKey(kind: 'getParkDetail' | 'parkDetailFresh' | 'hoursWatch', parkId: string): string {
    return `${this.constructor.name}:${kind}:${JSON.stringify([parkId])}`;
  }

  /**
   * Get detailed park data for a single park UUID (held for 12 hours).
   *
   * getParkDetailForSchedule() writes newer answers under the same key, so
   * every reader sees them.
   */
  @cache({
    ttlSeconds: PARK_DETAIL_HELD_SECONDS,
    key: function (this: SeaworldDestination, [parkId]: any[]) {
      return this.parkDetailKey('getParkDetail', parkId);
    },
  })
  async getParkDetail(parkId: string): Promise<SeaworldParkDetail> {
    return this.requestParkDetail(parkId);
  }

  /** One park detail request, past the held copy. Throws on failure. */
  private async requestParkDetail(parkId: string): Promise<SeaworldParkDetail> {
    const resp = await this.fetchParkDetail(parkId);
    const detail: SeaworldParkDetail = await resp.json();
    CacheLib.set(`${this.getCacheKeyPrefix()}:${this.parkDetailKey('parkDetailFresh', parkId)}`, true, HOURS_FRESH_SECONDS);
    return detail;
  }

  /**
   * The park detail for a schedule build. From HOURS_WATCH_LEAD_MS before the
   * park opens until it closes, it is asked for again once the held copy is
   * HOURS_FRESH_SECONDS old.
   *
   * Only a schedule build calls this. Live polls run far more often and read
   * the held copy, so they pick up what the last build found without adding
   * requests.
   *
   * A closed day is simply left out of the hours, so a missing day is news and
   * is believed. A failed request is not, nor is an answer without its POIs or
   * with no hours from today on: the held copy stays.
   */
  private async getParkDetailForSchedule(parkId: string): Promise<SeaworldParkDetail> {
    const prefix = this.getCacheKeyPrefix();
    const heldKey = `${prefix}:${this.parkDetailKey('getParkDetail', parkId)}`;

    const held: SeaworldParkDetail | null = CacheLib.get(heldKey);
    if (!held) return this.getParkDetail(parkId);
    if (CacheLib.has(`${prefix}:${this.parkDetailKey('parkDetailFresh', parkId)}`)) return held;
    if (!this.isWatchingHours(parkId, held)) return held;

    let answer: SeaworldParkDetail;
    try {
      answer = await this.requestParkDetail(parkId);
    } catch (error) {
      console.warn(`[${this.constructor.name}] could not refresh hours for park ${parkId}, keeping the held copy:`, error);
      return held;
    }
    if (!answer?.POIs || !this.listsHours(answer)) {
      console.warn(`[${this.constructor.name}] park ${parkId} answered without hours from today on, keeping the held copy`);
      return held;
    }
    CacheLib.set(heldKey, answer, PARK_DETAIL_HELD_SECONDS);
    return answer;
  }

  /**
   * Whether now is within a day's watched time.
   *
   * The days are remembered apart from the held copy. Once a dropped day is
   * out of the held copy, that copy no longer says when to watch, and the day
   * being put back would be missed. So a day keeps the widest times it has
   * been listed with until they have passed, listed or not.
   */
  private isWatchingHours(parkId: string, held: SeaworldParkDetail): boolean {
    const key = `${this.getCacheKeyPrefix()}:${this.parkDetailKey('hoursWatch', parkId)}`;
    const now = Date.now();
    const watch = this.hoursWatch(held);
    for (const [date, {from, until}] of Object.entries((CacheLib.get(key) ?? {}) as HoursWatch)) {
      if (until <= now) continue;
      const listed = watch[date];
      watch[date] = listed ? {from: Math.min(from, listed.from), until: Math.max(until, listed.until)} : {from, until};
    }
    CacheLib.set(key, watch, HOURS_WATCH_HELD_SECONDS);
    return Object.values(watch).some(({from, until}) => now >= from && now < until);
  }

  /**
   * When to watch each day listed from yesterday (it may close after midnight)
   * to two days ahead (further than the held copy lasts). A day with an event
   * as well as its normal hours is watched across both.
   */
  private hoursWatch(detail: SeaworldParkDetail): HoursWatch {
    const today = formatDate(new Date(), this.timezone);
    const first = shiftDateString(today, -1);
    const last = shiftDateString(today, 2);
    const watch: HoursWatch = {};
    for (const {opens_at, closes_at} of detail.open_hours ?? []) {
      const date = opens_at?.slice(0, 10) ?? '';
      if (date < first || date > last || !closes_at) continue;
      const {openingTime, closingTime} = this.hoursBlock(opens_at, closes_at);
      const from = Date.parse(openingTime) - HOURS_WATCH_LEAD_MS;
      const until = Date.parse(rollPastMidnightClose(openingTime, closingTime, this.timezone) ?? closingTime);
      if (!Number.isFinite(from) || !Number.isFinite(until)) continue;
      const other = watch[date];
      watch[date] = other ? {from: Math.min(from, other.from), until: Math.max(until, other.until)} : {from, until};
    }
    return watch;
  }

  /**
   * One block of hours as local times.
   *
   * Source-glitch guard: on some event days the API dates closes_at a day late,
   * producing impossible 34-35h spans. No real session or event runs >25h, so
   * the close goes back one day. Real past-midnight closes (20:00 to 01:00,
   * about 5h) stay well under that.
   */
  private hoursBlock(opensAt: string, closesAt: string): {openingTime: string; closingTime: string} {
    const openingTime = localFromFakeUtc(opensAt, this.timezone);
    const closingTime = localFromFakeUtc(closesAt, this.timezone);
    const tooLong = new Date(closingTime).getTime() - new Date(openingTime).getTime() > 25 * 60 * 60 * 1000;
    return {openingTime, closingTime: tooLong ? rollDateBackOneDay(closingTime) : closingTime};
  }

  /** Whether any hours are listed from the park's today on. */
  private listsHours(detail: SeaworldParkDetail): boolean {
    const today = formatDate(new Date(), this.timezone);
    return (detail.open_hours ?? []).some(({opens_at}) => (opens_at?.slice(0, 10) ?? '') >= today);
  }

  /**
   * Get live availability for a single park UUID.
   */
  @cache({ttlSeconds: 60})
  async getAvailability(parkId: string, searchDate: string): Promise<SeaworldAvailabilityResponse> {
    const resp = await this.fetchAvailability(parkId, searchDate);
    return await resp.json();
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Collect all POIs from all groups in the park detail, filtered by the
   * supplied Type values.  The JS code iterates all groups because some POIs
   * can appear in the "wrong" group.
   */
  private getAllPoisOfTypes(
    parkDetail: SeaworldParkDetail,
    types: string[],
  ): SeaworldPOIData[] {
    const pois: SeaworldPOIData[] = [];
    for (const group of Object.values(parkDetail.POIs)) {
      for (const poi of group) {
        if (types.includes(poi.Type)) {
          pois.push(poi);
        }
      }
    }
    return pois;
  }

  /**
   * Today's date in the PARK's timezone, YYYY-MM-DD, for use as searchDate.
   *
   * Must not be the UTC date. UTC is 4-7h ahead of the US parks, so from 20:00
   * Eastern (17:00 Pacific) the UTC date has already rolled over and we would
   * ask the API for tomorrow while the park is still open — precisely the
   * window when summer nights, Howl-O-Scream and other ticketed evening events
   * run. searchDate selects which day's ShowTimes come back, so the evening
   * schedule would be replaced by the next day's.
   *
   * The app agrees: DefaultAvailabilityRepository sends
   * `LocalDate.now().toString()`, i.e. the device-local date.
   */
  private getTodayDateString(): string {
    return formatDate(new Date(), this.timezone);
  }

  /**
   * How old is a wait-time reading, in minutes, or null if it cannot be dated.
   *
   * `LastUpDateTime` is US Eastern wall time for EVERY park, not the park's own
   * zone. Measured across 1890 readings: read as Eastern the median age is 3
   * minutes for all six reporting parks and not one reading is dated in the
   * future. Read as park-local instead, San Antonio sits a clean hour ahead and
   * San Diego three — which is what made an earlier review call the field
   * timezone-inconsistent. It is consistent; it is just not local.
   *
   * Real readings and closures carry a bare local stamp ("2026-08-15T14:00:00");
   * the no-reading rows carry a fractional UTC one ("…T18:20:04.776142Z"). That
   * split held for all 5002 rows of the census, so a trailing Z means the row
   * was synthesised and there is nothing to date.
   */
  private readingAgeMinutes(stamp: unknown, nowMs: number): number | null {
    if (typeof stamp !== 'string' || !stamp) return null;
    // Case-insensitively, because the parser strips /Z$/i and a lowercase 'z'
    // would otherwise slip past and be read as a local wall clock.
    if (/z$/i.test(stamp)) return null;
    // Require a time component. A date-only stamp parses to local midnight, so
    // for the first hour or so after midnight it would measure as minutes old
    // and could hold a shut park open all by itself.
    if (!stamp.includes('T')) return null;
    // localFromFakeUtc THROWS on anything it cannot read, and this runs from
    // the wait-time loop, which sits outside the per-park try — an unparseable
    // stamp would otherwise take down every park in the destination. Undatable
    // is not exceptional here, it just means the reading vouches for nothing.
    try {
      const t = new Date(localFromFakeUtc(stamp, SEAWORLD_STAMP_TIMEZONE)).getTime();
      return Number.isFinite(t) ? (nowMs - t) / 60000 : null;
    } catch {
      return null;
    }
  }

  /**
   * Is this park within its published operating hours right now?
   *
   * Needed because the feed's "no reading" state (Minutes < 0 with a blank
   * Status) carries no information about whether a ride is running, and the
   * right reading flips with the clock. Overnight the feed drops EVERY ride to
   * that state with no closure marker at all — a 02:16 local sample had all 17
   * SeaWorld Orlando rides there — so treating it as OPERATING unconditionally
   * would show a shut park's rides as open all night.
   *
   * Every published block counts, including ticketed evening events: the park
   * is operating for whoever holds that ticket, and a ride running during a
   * summer-nights session is not closed.
   *
   * Returns false when nothing covers the current moment. That is deliberately
   * indistinguishable from "shut" at the call site, because the conservative
   * reading is the same either way, but the two cases that are NOT ordinary
   * closures get a warning so they are visible in logs rather than silently
   * flipping a park's unmeasured rides to CLOSED at midday: no hours at all, and
   * hours that all end before today (a stale park detail). A day with no block
   * but blocks after it is an ordinary closure (a closed weekday, a water park
   * out of season) and stays silent: warning there fired every cycle for every
   * seasonal park and read like a fault.
   */
  private isParkOpenNow(parkDetail: SeaworldParkDetail, nowMs: number = Date.now(), parkId: string = '?'): boolean {
    if (!parkDetail?.open_hours || parkDetail.open_hours.length === 0) {
      console.warn(`[${this.constructor.name}] no operating hours published for park ${parkId}; treating unmeasured rides as closed`);
      return false;
    }

    const todayLocal = formatDate(new Date(nowMs), this.timezone);
    let sawTodayOrLater = false;
    let latestDay = '';

    for (const oh of parkDetail.open_hours) {
      // Guards against a closes_at dated a day late, which would otherwise
      // report the park open right through the night.
      const {openingTime, closingTime} = this.hoursBlock(oh.opens_at, oh.closes_at);
      const open = new Date(openingTime).getTime();
      const close = new Date(closingTime).getTime();
      if (!Number.isFinite(open) || !Number.isFinite(close)) continue;
      // No explicit guard for an inverted span (closes_at dated a day early,
      // the mirror of the >25h case): the half-open test below cannot match an
      // empty interval, so such a block is skipped naturally. An extra check
      // would be unreachable by any observable behaviour.
      const day = openingTime.slice(0, 10);
      if (day >= todayLocal) sawTodayOrLater = true;
      if (day > latestDay) latestDay = day;
      if (nowMs >= open && nowMs < close) return true;
    }

    if (!sawTodayOrLater) {
      console.warn(
        `[${this.constructor.name}] operating hours for park ${parkId} end before ${todayLocal}` +
        (latestDay ? ` (latest block ${latestDay})` : '') + `; treating unmeasured rides as closed`
      );
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Destination entity (optional override for custom names)
  // -------------------------------------------------------------------------

  async getDestinations(): Promise<Entity[]> {
    // Build location from the first park's map_center
    let location: {latitude: number; longitude: number} | undefined;
    if (this.resortIds.length > 0) {
      try {
        const firstPark = await this.getParkDetail(this.resortIds[0]);
        if (firstPark.map_center) {
          location = {
            latitude: firstPark.map_center.Latitude,
            longitude: firstPark.map_center.Longitude,
          };
        }
      } catch {
        // ignore — location is optional
      }
    }

    return [
      {
        id: this.destinationId,
        name: this.destinationName,
        entityType: 'DESTINATION',
        timezone: this.timezone,
        ...(location ? {location} : {}),
      } as Entity,
    ];
  }

  // -------------------------------------------------------------------------
  // Template Method: buildEntityList
  // -------------------------------------------------------------------------

  protected async buildEntityList(): Promise<Entity[]> {
    const entities: Entity[] = [];

    // Destination
    entities.push(...await this.getDestinations());

    // Parks, Attractions, Shows, Restaurants
    //
    // Deliberately NOT wrapped in a per-park try/catch (unlike buildLiveData).
    // A consumer diffs this list against the live API and removes anything
    // present remotely but missing here.
    // Swallowing a fetch failure would emit a partial list and delete every
    // entity of the failed park from the wiki — far worse than the outage it
    // would be papering over. Throwing aborts the sync and changes nothing.
    for (const parkId of this.resortIds) {
      const parkDetail = await this.getParkDetail(parkId);

      // --- PARK entity ---
      const parkEntity: Entity = {
        id: parkDetail.Id,
        name: parkDetail.park_Name,
        entityType: 'PARK',
        parentId: this.destinationId,
        destinationId: this.destinationId,
        timezone: this.timezone,
      };
      if (parkDetail.map_center) {
        parkEntity.location = {
          latitude: parkDetail.map_center.Latitude,
          longitude: parkDetail.map_center.Longitude,
        };
      }
      entities.push(parkEntity);

      // --- ATTRACTIONs (Rides + Slides + Pools) ---
      // `Pools` is the water parks' own type for wave pools, lazy rivers and
      // activity lagoons — the headline attractions at a park whose only other
      // rideable type is `Slides`. Leaving it out cost Discovery Cove every
      // attraction it has (it lists no Rides or Slides at all) and stripped the
      // signature item from each water park. Cabanas, Services, Restrooms and
      // Shops stay out: those are amenities, not attractions.
      const rides = this.getAllPoisOfTypes(parkDetail, ['Rides', 'Slides', 'Pools']);
      for (const poi of rides) {
        const entity: Entity = {
          id: poi.Id,
          name: cleanPoiName(poi.Name),
          entityType: 'ATTRACTION',
          attractionType: 'RIDE',
          parentId: parkDetail.Id,
          destinationId: this.destinationId,
          timezone: this.timezone,
        };
        if (poi.Coordinate) {
          entity.location = {
            latitude: poi.Coordinate.Latitude,
            longitude: poi.Coordinate.Longitude,
          };
        }
        entities.push(entity);
      }

      // --- SHOWs ---
      const shows = this.getAllPoisOfTypes(parkDetail, ['Shows']);
      // Interpreted performances are folded into their base show's showtimes in
      // buildLiveData, or dropped when it has none, so they are never entities
      // of their own. See aslBaseName().
      const aliases = mapShowAliases(shows);
      for (const poi of shows) {
        // ASL listings and same-name copies are folded into another show (an
        // ASL listing with no base show is dropped).
        if (aliases.asl[poi.Id] || aliases.aslOrphan[poi.Id] || aliases.duplicate[poi.Id]) continue;
        // A walk-through filed under Shows keeps its id and moves to
        // ATTRACTION. attractionType is set explicitly: RIDE is the type every
        // other walk-through in this library already carries (haunt mazes,
        // event houses), and the base class would otherwise default to it
        // silently.
        const entity: Entity = this.walkThroughShowIds.has(poi.Id)
          ? {
            id: poi.Id,
            name: cleanPoiName(poi.Name),
            entityType: 'ATTRACTION',
            attractionType: 'RIDE',
            parentId: parkDetail.Id,
            destinationId: this.destinationId,
            timezone: this.timezone,
          }
          : {
            id: poi.Id,
            name: cleanPoiName(poi.Name),
            entityType: 'SHOW',
            parentId: parkDetail.Id,
            destinationId: this.destinationId,
            timezone: this.timezone,
          };
        if (poi.Coordinate) {
          entity.location = {
            latitude: poi.Coordinate.Latitude,
            longitude: poi.Coordinate.Longitude,
          };
        }
        entities.push(entity);
      }

      // --- RESTAURANTs (Dining) ---
      const dining = this.getAllPoisOfTypes(parkDetail, ['Dining']);
      for (const poi of dining) {
        const entity: Entity = {
          id: poi.Id,
          name: cleanPoiName(poi.Name),
          entityType: 'RESTAURANT',
          parentId: parkDetail.Id,
          destinationId: this.destinationId,
          timezone: this.timezone,
        };
        if (poi.Coordinate) {
          entity.location = {
            latitude: poi.Coordinate.Latitude,
            longitude: poi.Coordinate.Longitude,
          };
        }
        entities.push(entity);
      }
    }

    return entities;
  }

  // -------------------------------------------------------------------------
  // Template Method: buildLiveData
  // -------------------------------------------------------------------------

  protected async buildLiveData(): Promise<LiveData[]> {
    const liveDataMap = new Map<string, LiveData>();
    const searchDate = this.getTodayDateString();

    // Note the CLOSED default: it is only ever observable for a SHOW that has
    // no showtimes today, which is the correct reading for a show. Every
    // wait-time branch below assigns a status explicitly, so a ride can never
    // fall through to this default — do not rely on `continue` to leave a ride
    // unset, as that silently republishes it as CLOSED.
    // Ids the operator explicitly closed this cycle. The show loop must not
    // overwrite a real closure with a schedule.
    const closedByStatus = new Set<string>();

    // ASL listings the operator closed this cycle. Kept apart from
    // closedByStatus because the closure belongs to the interpreted
    // performances only: the base show itself may still be running, so its
    // status must not follow. The show loop drops these listings' slots instead
    // of folding cancelled performances into the base show.
    const closedAslListings = new Set<string>();

    // Showtimes per target entity, keyed by the ShowTimes row they came from.
    // A base show and its ASL listing are two rows landing on one entity; a row
    // seen again (the same id in two parks' payloads) replaces itself rather
    // than doubling the schedule.
    const showtimesBySource = new Map<string, Map<string, NonNullable<LiveData['showtimes']>>>();

    const getOrCreate = (id: string): LiveData => {
      let entry = liveDataMap.get(id);
      if (!entry) {
        entry = {id, status: 'CLOSED'};
        liveDataMap.set(id, entry);
      }
      return entry;
    };

    for (const parkId of this.resortIds) {
      // Isolate per-park failures. Every park in this destination shares one
      // upstream, so an unguarded throw here loses live data for the whole
      // family: a single 403 on Discovery Cove would take SeaWorld Orlando and
      // Aquatica down with it. src/http.ts treats 4xx as non-retryable
      // (correctly — a rejection is definitive, and retrying a refused
      // request in-cycle just adds load), so the throw arrives immediately.
      // Skipping omits this park's rows for this cycle only; the next cycle
      // retries from scratch. Sibling parks keep reporting.
      //
      // buildEntityList/buildSchedules deliberately do NOT do this — see the
      // comment on their loops.
      let availability: SeaworldAvailabilityResponse;
      let parkIsOpen: boolean | null = null;
      // ASL listing id -> base show id. Empty only if park detail is unavailable
      // (it is cached 12h, so that means no successful fetch at all). ASL rows
      // then come out under their own ids, which are not in the entity list, so
      // a consumer that matches live rows to entities ignores them. The ShowTimes
      // rows carry only an Id, no name, so they cannot be recognised without
      // the park detail.
      let aslToBase: Record<string, string> = {};
      // ASL listings with no base show in the park: dropped (see mapShowAliases).
      let aslOrphans: Record<string, true> = {};
      // Same-name copy id -> canonical show id (see mapShowAliases).
      let duplicateToCanonical: Record<string, string> = {};
      try {
        availability = await this.getAvailability(parkId, searchDate);
        // Operating hours decide how to read the "no reading" state below.
        // Cached 12h, so this is normally free. A failure here must not cost us
        // the live data we already have: fall back to parkIsOpen = null, which
        // takes the conservative branch.
        try {
          const parkDetail = await this.getParkDetail(parkId);
          parkIsOpen = this.isParkOpenNow(parkDetail, Date.now(), parkId);
          const aliases = mapShowAliases(this.getAllPoisOfTypes(parkDetail, ['Shows']));
          aslToBase = aliases.asl;
          aslOrphans = aliases.aslOrphan;
          duplicateToCanonical = aliases.duplicate;
        } catch (err: any) {
          console.warn(
            `[${this.constructor.name}] operating hours unavailable for park ${parkId}, ` +
            `treating unmeasured rides as closed: ${err?.message ?? err}`
          );
        }
      } catch (err: any) {
        console.warn(
          `[${this.constructor.name}] live data unavailable for park ${parkId}, ` +
          `skipping it this cycle: ${err?.message ?? err}`
        );
        continue;
      }

      // --- Is this park actually operating right now? ---
      //
      // The schedule is not the only evidence, and must not be the only vote.
      // Early entry, a private hire, an extra ticketed hour: the park runs, the
      // rides run, and none of it is in the published calendar. Suppressing live
      // readings in that window is worse than anything this method prevents.
      //
      // So a fresh POSITIVE reading anywhere in the park vouches for the whole
      // park. That is safe because of what the overnight data shows: across 648
      // readings taken while every park was shut, the number that were both
      // fresh and positive was zero. Queues do not appear at a closed park.
      //
      // It has to be fresh AND positive. Neither half alone works. The feed
      // keeps publishing after close, so a plain "any reading" test is useless
      // (516 fresh zeros overnight), and it also freezes old values, so a plain
      // "any positive" test is equally useless (84 stale positives overnight,
      // up to 651 minutes old).
      const nowMs = Date.now();
      const waitRows = Array.isArray(availability?.WaitTimes) ? availability.WaitTimes : [];
      const liveEvidence = waitRows.some((wt) => {
        if (!wt) return false;
        const m = typeof wt.Minutes === 'number' ? wt.Minutes : NaN;
        if (!Number.isFinite(m) || m <= 0) return false;
        if (String(wt.Status ?? '').trim() || String(wt.StatusDisplay ?? '').trim()) return false;
        const age = this.readingAgeMinutes(wt.LastUpDateTime, nowMs);
        // A future-dated stamp is not evidence of anything. Not one of the 1890
        // readings measured was dated ahead of its sample, so this only fires on
        // corruption — but a stamp from tomorrow would otherwise look eternally
        // fresh and hold a shut park open. Small negative values are tolerated
        // for clock skew between us and the operator.
        return age !== null && age <= SEAWORLD_FRESH_READING_MINUTES && age >= -5;
      });
      // Either signal is enough. Schedule alone covers a quiet morning where
      // nothing has a queue yet; evidence alone covers the unpublished event.
      //
      // The third state matters as much as the other two. `parkIsOpen` is null
      // when the hours lookup FAILED, which is not the same as knowing the park
      // is shut, and evidence does not reliably cover the gap: San Antonio spent
      // three consecutive rounds at 14:31-14:41 CT on a Saturday afternoon with
      // every ride rolled back to a stale all-zero snapshot and no fresh
      // positive anywhere. With hours unavailable at that moment, treating
      // absence of evidence as closure would black out a demonstrably open park.
      // So when we do not know, publish what the feed says and let the reading
      // stand — the same thing this code did before the frozen-value fix.
      const hoursUnknown = parkIsOpen === null;
      const parkOperating = parkIsOpen === true || liveEvidence;

      // The whole evidence vote rests on being able to date a stamp. If upstream
      // ever changes that format — an offset, a universal Z, anything — every
      // reading becomes undatable, evidence silently goes to zero, and the
      // destination quietly degrades to schedule-only with nothing in the logs.
      // Say so once per park per cycle rather than finding out from a graph.
      if (!liveEvidence) {
        const positives = waitRows.filter((wt) => wt && typeof wt.Minutes === 'number' && wt.Minutes > 0);
        if (positives.length > 0 && !positives.some((wt) => this.readingAgeMinutes(wt.LastUpDateTime, nowMs) !== null)) {
          console.warn(
            `[${this.constructor.name}] park ${parkId}: ${positives.length} positive wait time(s) ` +
            `but none carries a datable timestamp — the freshness check cannot run`
          );
        }
      }

      // --- Wait times ---
      //
      // The feed carries three states, not two. `Minutes: -1` alone does NOT
      // mean closed; it is the sentinel for "no value", and `Status` is what
      // separates a real closure from an absent reading:
      //
      //   Status non-empty          -> genuinely closed, text says why
      //   Minutes >= 0              -> operating, real wait time
      //   Minutes < 0, Status empty -> upstream has no current reading
      //
      // This matches the vendor app's own parser, which discards the entire
      // wait-time object when minutes are negative AND status is blank
      // (PoiAvailabilityEntityMapper.checkWaitTimeNull), then renders the ride
      // normally with no wait badge. It never shows such a ride as closed.
      //
      // Mapping the third case to CLOSED (the previous behaviour) was wrong for
      // 59 of 122 rides family-wide, and it also swallowed real closures: a ride
      // already published as CLOSED shows no change at the moment it actually
      // closes, so the event never reaches consumers.
      //
      // Test `Status` generically rather than matching known strings. A 41-round
      // census saw three ("Closed Temporarily", "Closed For The Day", "Closed Due
      // To Weather"), and the newest was the most frequent — the set is open.
      for (const wt of waitRows) {
        if (!wt?.Id) continue;
        // Either field carries the closure text; StatusDisplay is null when
        // absent. Coerce with String() before trimming: a non-string here would
        // throw, and this loop sits outside the per-park try above, so one
        // malformed row would take down every park in the destination and undo
        // the isolation that block exists to provide.
        //
        // Trim each field separately rather than `a || b`. A whitespace-only
        // Status is truthy, so it would win the || and then trim to empty,
        // discarding a real closure sitting in StatusDisplay.
        const closureText = String(wt.Status ?? '').trim() || String(wt.StatusDisplay ?? '').trim();

        // An ASL listing is not an entity (it is folded into its base show), so
        // a row for it must not create one here. Its closure still matters: it
        // cancels the interpreted performances, which the show loop would
        // otherwise fold into the base show as if they were going ahead.
        if (aslToBase[wt.Id]) {
          if (closureText) closedAslListings.add(wt.Id);
          continue;
        }
        // An orphan ASL listing has no entity and no show to fold into.
        if (aslOrphans[wt.Id]) continue;
        // A same-name copy is not an entity either. Its status row is ignored, not
        // applied to the canonical show: a leftover copy saying "Closed" must not
        // shut a show its twin is listing performances for. Its showtimes still
        // merge in below.
        if (duplicateToCanonical[wt.Id]) continue;
        const entry = getOrCreate(wt.Id);

        // Only trust an actual number. Number() maps null, '', '  ' and [] to 0,
        // which is finite and >= 0, so coercing here would invent a walk-on out
        // of an absent field. The base-class sanitiser cannot catch that either,
        // because 0 is a perfectly valid wait time.
        const minutes = typeof wt.Minutes === 'number' ? wt.Minutes : NaN;

        if (closureText) {
          // A weather hold is DOWN: the ride is meant to be running and is not,
          // which is how the other parks' weather signals are read. Every other
          // closure text stays CLOSED. The feed keeps publishing after close, so
          // DOWN is claimed only while the park is demonstrably operating; the
          // same text overnight, or with unknown hours and nothing vouching for
          // the park, is just a closed ride. Match on the word rather than a list
          // of strings, because the set of closure strings is open.
          entry.status = parkOperating && /weather/i.test(closureText) ? 'DOWN' : 'CLOSED';
          entry.queue = {STANDBY: {waitTime: null}};
          closedByStatus.add(wt.Id);
        } else if (Number.isFinite(minutes) && minutes >= 0) {
          // A reading is not self-evidently current. The feed does not clear
          // wait times at close: it drops the ride to 0 and keeps refreshing
          // that 0 all night (Kraken went 5min at 21:01 ET to 0 at 21:06 and
          // held it with a 3-minute-old stamp until dawn), and separately it
          // freezes older values in place for hours. Publishing either as
          // OPERATING is how two headline coasters came to show a walk-on wait
          // at 3am.
          //
          // Both cases are ambiguous ONLY in isolation: a 0 could be a genuine
          // walk-on and a stale value could be a quiet ride. What resolves them
          // is whether the park is running at all, so defer to that rather than
          // trying to judge the reading alone.
          if (parkOperating || hoursUnknown) {
            entry.status = 'OPERATING';
            entry.queue = {STANDBY: {waitTime: minutes}};
          } else {
            entry.status = 'CLOSED';
            entry.queue = {STANDBY: {waitTime: null}};
          }
        } else {
          // No reading available, so the feed tells us nothing about this ride
          // and whether the park is running decides it. Operating: the ride is
          // presumed running, we simply have no wait time. Not operating:
          // closed, which is also the safe default — overnight every ride lands
          // here with no closure marker, and claiming OPERATING would show a
          // shut park as open.
          //
          // Either way waitTime is null, never undefined: the queue exists and
          // does produce values later (observed: rides sat unmeasured for
          // hours, then reported a real wait), which is exactly the schema's
          // "queue exists but no current value is available". Omitting `queue`
          // would instead claim the entity has no queue at all.
          entry.status = parkOperating ? 'OPERATING' : 'CLOSED';
          entry.queue = {STANDBY: {waitTime: null}};
        }
      }

      // --- Show times ---
      //
      // A non-empty ShowTimes array means "has performances scheduled today",
      // NOT "running now". The feed publishes the whole day's list from
      // midnight: sampled at 03:46 local, SeaWorld Orlando returned 22 slots
      // running 10:45 to 18:30, every one still hours away. Reading that as
      // OPERATING is the same category error the wait-time branch just stopped
      // making, and after that fix these were the only rows left showing a shut
      // park as open.
      //
      // So the status follows the park, exactly as a ride's does. Note this is
      // deliberately not "is a performance on stage right now" — that would
      // flap several times a day as each show starts and ends, and the
      // showtimes array already carries that detail for anyone who wants it.
      // The schedule is published either way, so a closed park still shows
      // today's line-up.
      const showRows = Array.isArray(availability?.ShowTimes) ? availability.ShowTimes : [];
      for (const st of showRows) {
        if (!st?.Id) continue;
        // An orphan ASL listing's performances have no show to land on.
        if (aslOrphans[st.Id]) continue;
        const baseId = aslToBase[st.Id];
        // A closed ASL listing's slots are cancelled. Skip the row before
        // getOrCreate so it neither adds slots to the base show nor creates a
        // base row on a day the base show has no row of its own.
        if (baseId && closedAslListings.has(st.Id)) continue;
        const targetId = baseId ?? duplicateToCanonical[st.Id] ?? st.Id;
        const entry = getOrCreate(targetId);

        if (st.ShowTimes && st.ShowTimes.length > 0) {
          // An explicit closure outranks a schedule. No id currently appears in
          // both arrays (checked across five parks), but if one ever does, the
          // operator saying "Closed For The Day" must not be overwritten by the
          // fact that performances were listed this morning.
          if (!closedByStatus.has(targetId)) {
            entry.status = parkOperating ? 'OPERATING' : 'CLOSED';
          }
          const times = st.ShowTimes.map((time) => {
            // StartTime/EndTime are local datetime strings without a timezone
            // suffix (e.g. "2026-04-01T12:00:00").  Use constructDateTime to
            // attach the correct offset for this destination's timezone.
            const startLocal = localFromFakeUtc(time.StartTime, this.timezone);
            const endLocal = localFromFakeUtc(time.EndTime, this.timezone);
            return {
              startTime: startLocal,
              endTime: endLocal,
              type: baseId ? ASL_SHOWTIME_TYPE : 'Performance',
            };
          });
          let sources = showtimesBySource.get(targetId);
          if (!sources) {
            sources = new Map();
            showtimesBySource.set(targetId, sources);
          }
          sources.set(st.Id, times);
          // Same park, same offset, so the ISO strings sort chronologically.
          // Same-name copies can list the same slot; publish it once. The type is
          // part of the key: an ASL-interpreted performance beside the regular one
          // at the same time is two listings by design.
          const seen = new Set<string>();
          entry.showtimes = [...sources.values()].flat()
            .filter((t) => {
              const key = `${t.startTime}|${t.endTime}|${t.type}`;
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            })
            .sort((a, b) => String(a.startTime).localeCompare(String(b.startTime)));
        }
      }
    }

    // Post-process: mark attractions with "Closed" in their name as
    // refurbishment if they have no live data yet (matches JS behaviour).
    try {
      const entities = await this.buildEntityList();
      const attractions = entities.filter(e => e.entityType === 'ATTRACTION');
      for (const attraction of attractions) {
        if (!liveDataMap.has(attraction.id)) {
          const name = typeof attraction.name === 'string'
            ? attraction.name
            : Object.values(attraction.name as Record<string, string>)[0] || '';
          if (name.includes('Closed')) {
            liveDataMap.set(attraction.id, {
              id: attraction.id,
              status: 'REFURBISHMENT',
            });
          }
        }
      }
    } catch {
      // ignore — entity list failure should not block live data
    }

    return Array.from(liveDataMap.values());
  }

  // -------------------------------------------------------------------------
  // Template Method: buildSchedules
  // -------------------------------------------------------------------------

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const schedules: EntitySchedule[] = [];

    // Also deliberately un-isolated, for the same reason as buildEntityList:
    // a partial schedule set silently drops a park's operating hours rather
    // than reporting them as unknown. Both loops read the same held park
    // detail, so a transient upstream failure is usually absorbed by the
    // cache before it ever reaches here. Only this one asks for a newer copy.
    for (const parkId of this.resortIds) {
      const parkDetail = await this.getParkDetailForSchedule(parkId);
      if (!parkDetail.open_hours || parkDetail.open_hours.length === 0) continue;

      // On event days the API returns a second open_hours block for the SAME
      // date — the park's daytime session (e.g. 9:00–19:30) plus a separate
      // ticketed event (evening "summer nights" 20:00–23:00, a pre-opening
      // early-entry event, or an overnight event). The blocks are type-less, so
      // emitting them all as OPERATING makes the event masquerade as (or
      // overwrite) the normal operating hours. There is no event flag on the
      // hours entries and the /events endpoint is a noisy mixed list (festivals,
      // shows, private events) that doesn't reliably map to a block — so classify
      // by time of day: the block overlapping core midday IS the operating
      // session; every other same-date block is a TICKETED_EVENT. Robust to
      // events that open before OR after normal hours (unlike "earliest block").
      const byDate = new Map<string, Array<{openingTime: string; closingTime: string}>>();
      for (const oh of parkDetail.open_hours) {
        const {openingTime, closingTime} = this.hoursBlock(oh.opens_at, oh.closes_at);
        const date = openingTime.slice(0, 10);
        const entries = byDate.get(date);
        if (entries) entries.push({openingTime, closingTime});
        else byDate.set(date, [{openingTime, closingTime}]);
      }

      // Local minutes-since-midnight from a "…THH:MM…" ISO string.
      const minsOfDay = (iso: string) =>
        parseInt(iso.slice(11, 13), 10) * 60 + parseInt(iso.slice(14, 16), 10);
      const MIDDAY_START = 12 * 60; // 12:00 local
      const MIDDAY_END = 16 * 60; //   16:00 local

      const schedule = [];
      for (const [date, entries] of byDate) {
        const spans = entries.map((e) => {
          const open = minsOfDay(e.openingTime);
          // Next-day close (crosses midnight) rolls the close minutes past 24h.
          const close =
            minsOfDay(e.closingTime) + (e.closingTime.slice(0, 10) > date ? 24 * 60 : 0);
          return {...e, open, close};
        });
        // Operating session = block(s) overlapping the midday window. Events
        // (early-morning, evening, overnight) don't reach it. Fall back to the
        // longest block if none overlaps (e.g. an evening-event-only day) so a
        // day never loses its operating hours entirely.
        let operating = spans.filter((s) => s.open < MIDDAY_END && s.close > MIDDAY_START);
        if (operating.length === 0 && spans.length > 0) {
          operating = [spans.reduce((a, b) => (b.close - b.open > a.close - a.open ? b : a))];
        }
        const operatingSet = new Set(operating);
        for (const s of spans) {
          schedule.push({
            date,
            openingTime: s.openingTime,
            closingTime: s.closingTime,
            type: operatingSet.has(s) ? ('OPERATING' as const) : ('TICKETED_EVENT' as const),
          });
        }
      }

      schedules.push({
        id: parkDetail.Id,
        schedule,
      });
    }

    return schedules;
  }
}

// ---------------------------------------------------------------------------
// Concrete destination classes
// ---------------------------------------------------------------------------

/**
 * SeaWorld Parks and Resorts Orlando
 * Includes: SeaWorld Orlando + Aquatica Orlando + Discovery Cove Orlando
 *
 * Discovery Cove is appended rather than inserted: `getDestinations()` takes the
 * destination's coordinates from `resortIds[0]`, so reordering this array would
 * silently move the destination pin to a different park.
 */
@destinationController({category: 'SeaWorld'})
export class SeaworldOrlando extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      'AC3AF402-3C62-4893-8B05-822F19B9D2BC', // SeaWorld Orlando
      '4B040706-968A-41B4-9967-D93C7814E665', // Aquatica Orlando
      '1FB04DFC-B6C0-4918-BE36-EE6DD14FE741', // Discovery Cove Orlando
    ];
    this.timezone = 'America/New_York';
    this.destinationName = 'SeaWorld Parks and Resorts Orlando';
    this.destinationId = 'seaworldorlandoresort';
  }
}

/**
 * SeaWorld San Antonio
 * Includes: SeaWorld San Antonio + Aquatica San Antonio
 */
@destinationController({category: 'SeaWorld'})
export class SeaworldSanAntonio extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      'F4040D22-8B8D-4394-AEC7-D05FA5DEA945', // SeaWorld San Antonio
      '04668F50-A57E-4DE6-8E70-D4567D9B46B5', // Aquatica San Antonio
    ];
    this.timezone = 'America/Chicago';
    this.destinationName = 'SeaWorld San Antonio';
    this.destinationId = 'seaworldsanantonio';
  }
}

/**
 * SeaWorld San Diego
 */
@destinationController({category: 'SeaWorld'})
export class SeaworldSanDiego extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      '4325312F-FDF1-41FF-ABF4-361A4FF03443',
    ];
    this.timezone = 'America/Los_Angeles';
    this.destinationName = 'SeaWorld San Diego';
    this.destinationId = 'seaworldsandiego';
  }
}

/**
 * Busch Gardens Tampa
 * Includes: Busch Gardens Tampa + Adventure Island Tampa
 */
@destinationController({category: 'Busch Gardens'})
export class BuschGardensTampa extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      'C001866B-555D-4E92-B48E-CC67E195DE96', // Busch Gardens Tampa
      '770E691C-E6DA-4264-AF27-863189380D0B', // Adventure Island Tampa
    ];
    this.timezone = 'America/New_York';
    this.destinationName = 'Busch Gardens Tampa';
    this.destinationId = 'buschgardenstampa';
  }
}

/**
 * Busch Gardens Williamsburg
 * Includes: Busch Gardens Williamsburg + Water Country USA
 *
 * Note: destinationId preserves legacy typo "willamsburg" (one 'l') for
 * backwards compatibility with the JS implementation.
 */
@destinationController({category: 'Busch Gardens'})
export class BuschGardensWilliamsburg extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      '45FE1F31-D4E4-4B1E-90E0-5255111070F2', // Busch Gardens Williamsburg
      '66480532-A73C-4617-9B2D-EDC4430CAB86', // Water Country USA
    ];
    this.timezone = 'America/New_York';
    this.destinationName = 'Busch Gardens Williamsburg';
    this.destinationId = 'buschgardenswillamsburg';
  }
}

/**
 * Sesame Place Philadelphia
 *
 * The API still calls this park "Sesame Place Langhorne" (its town), which is
 * what the PARK entity is named, while the park has traded publicly as Sesame
 * Place Philadelphia since 2021. The destination carries the public brand so it
 * is findable under the name guests use.
 *
 * Reports real queues: 17 ride rows, 9 of them carrying a live reading during a
 * midday sample.
 */
@destinationController({category: 'Sesame Place'})
export class SesamePlacePhiladelphia extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      'F7408854-28CB-4B1E-98E5-4449FE600E85', // Sesame Place Langhorne
    ];
    this.timezone = 'America/New_York';
    this.destinationName = 'Sesame Place Philadelphia';
    this.destinationId = 'sesameplacephiladelphia';
    this.walkThroughShowIds = new Set([
      // Trick-or-Treat Trail: a seasonal trail guests walk through, filed by
      // the operator under Shows with no subcategory and no performances.
      '56e4d407-e5ad-4e7c-8fba-40f5734c4747',
    ]);
  }
}

/**
 * Sesame Place San Diego
 *
 * Publishes a `WaitTimes` array covering all 7 rides. A full operating day of
 * sampling found every entry at the `Minutes: -1` sentinel with an empty
 * `Status`, i.e. "no current reading" rather than closed. That is not peculiar
 * to this park — it is the most common state family-wide (45% of observations)
 * — but this park is the extreme, being the only one where no ride produced a
 * reading all day.
 *
 * The base class maps that state to OPERATING with a null standby wait time, so
 * this park correctly shows its rides as open with no wait data, instead of the
 * seven all-day CLOSED rows it published before.
 */
@destinationController({category: 'Sesame Place'})
export class SesamePlaceSanDiego extends SeaworldDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.resortIds = [
      'A988F4CE-6A81-4527-9535-DDB378689E52', // Sesame Place San Diego
    ];
    this.timezone = 'America/Los_Angeles';
    this.destinationName = 'Sesame Place San Diego';
    this.destinationId = 'sesameplacesandiego';
  }
}
