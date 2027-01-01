/**
 * Six Flags Theme Park Framework
 *
 * Single-class implementation serving 25+ Six Flags parks dynamically
 * discovered via Firebase Remote Config. Supports real-time wait times,
 * venue status, POI data, operating hours, and show times.
 *
 * Parks are discovered from Firebase config's parkTypeHourAvailability,
 * with water parks extracted from the otherParks array. Each main park
 * becomes its own destination with park entities underneath.
 *
 * @module sixflags
 */

import {Destination, type DestinationConstructor} from '../../destination.js';
import crypto from 'crypto';
import config from '../../config.js';
import {http, type HTTPObj} from '../../http.js';
import {cache, CacheLib} from '../../cache.js';
import {bypassHttpCache} from '../../httpCacheBypass.js';
import {reusable} from '../../promiseReuse.js';
import {destinationController} from '../../destinationRegistry.js';
import type {Entity, LiveData, EntitySchedule, ScheduleEntry, AttractionType} from '@themeparks/typelib';
import {formatInTimezone, formatDate, addMinutes, constructDateTime, shiftDateString} from '../../datetime.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';
import tzLookup from 'tz-lookup';

// ============================================================================
// API Response Types
// ============================================================================

/** Firebase Remote Config response */
type FirebaseConfigResponse = {
  entries: Record<string, string>;
};

/** Park hour settings from Firebase config */
type ParkHourSetting = {
  parkId: number;
  code: string;
  showThemePark: boolean;
  otherParks?: Array<{
    label: string;
    fimsId: number;
    fimsSiteCode: string;
    subProperty?: string;
  }>;
};

/** Park configuration from oneShot.parks_configuration */
type ParkConfiguration = {
  parkId: number;
  parkName: string;
};

/** Resolved park data used throughout the class */
type SixFlagsParkData = {
  parkId: number;
  code: string;
  name: string;
  waterParks: Array<{
    parkId: number;
    code: string;
    name: string;
    label: string;
  }>;
};

/** POI (Point of Interest) data from the API */
type SixFlagsPOI = {
  fimsId: string;
  name: string;
  parkId: number;
  venueId: number;
  location?: {
    latitude: string;
    longitude: string;
  };
  lat?: string;
  lng?: string;
};

/** Venue status API response */
type SixFlagsVenueStatus = {
  /** Park-local wall clock the snapshot was generated, e.g. "Sep 24, 2026 22:31:00" */
  parkDateTime?: string;
  parkName: string;
  lat: string;
  lng: string;
  venues: Array<{
    venueId: number;
    details: Array<{
      fimsId: string;
      status: string;
    }>;
  }>;
};

/** Wait times API response */
type SixFlagsWaitTimes = {
  parkDateTime?: string;
  venues: Array<{
    venueId: number;
    details: Array<{
      fimsId: string;
      regularWaittime?: {
        waitTime: number;
      };
      isFastLane?: boolean;
      fastlaneWaittime?: {
        waitTime: number;
      };
    }>;
  }>;
};

/** Operating hours API response */
type SixFlagsOperatingHours = {
  dates: Array<{
    date: string; // "MM/DD/YYYY"
    isParkClosed: boolean;
    venues: Array<{
      venueId: number;
      detailHours: Array<{
        operatingTimeFrom: string;
        operatingTimeTo: string;
      }>;
    }>;
    /**
     * Park-level operating windows. The vendor publishes per-park hours
     * (e.g. operatingTypeName="Park", id 24) here independently of the
     * per-ride detailHours array, which is sometimes empty even for days
     * the park is open. La Ronde publishes hours exclusively via this
     * field. Always prefer this over detailHours when populated.
     */
    operatings?: Array<{
      operatingTypeId: number;
      operatingTypeName: string;
      items: Array<{
        assignmentDisplayName?: string;
        timeFrom: string;
        timeTo: string;
        /**
         * True when the window is a private buyout: the park runs, but only
         * for the group that bought it out. Absent on parks that never
         * publish one.
         */
        isBuyout?: boolean;
      }>;
    }>;
    /**
     * Show performances for the day. Each entry is keyed by `extLocationID`,
     * the same string the POI and venue-status rows call `fimsId`
     * ("SHOW-004-00036"). An entry carries no `fimsId` field.
     */
    shows?: Array<{
      showId?: number;
      extLocationID: string;
      showName?: string;
      items: Array<{
        times: string; // "hh:mm AM, ..." or "" when nothing is scheduled
        assignmentLocation?: string;
        assignmentDescription?: string;
      }>;
    }>;
  }>;
};

// ============================================================================
// Constants
// ============================================================================

/** Park IDs where wait-times endpoint is unavailable (water parks, etc.) */
const PARKS_WITHOUT_WAIT_TIMES = new Set([942, 944, 947, 948, 959]);

/**
 * Park IDs to drop entirely — the destination is served by another module
 * or has been divested from Six Flags so its venue-status / wait-times
 * feeds are no longer maintained, leaving the SixFlags class emitting all-
 * CLOSED garbage.
 *
 * Between 2026-04-06 and 2026-05-14, Six Flags divested seven parks to
 * EPR Properties under 40-year operating leases. Six are operated by
 * Enchanted Parks (WF, MA, VF, GV, SFSL, SFGE); La Ronde is operated by
 * La Ronde Operations Inc., a Premier Parks LLC subsidiary that also
 * runs Calypso and Valcartier. Replacement destination classes live
 * under `src/parks/enchantedparks/`.
 *
 * - 6   / WF:   Worlds of Fun         → enchantedparks/worldsoffun
 * - 12  / MA:   Michigan's Adventure  → enchantedparks/michigansadventure
 * - 14  / VF:   Valleyfair            → enchantedparks/valleyfair
 * - 27  / GV:   Schlitterbahn Galv.   → enchantedparks/galvestonislandwaterpark
 * - 903 / SFSL: Six Flags St. Louis   → enchantedparks/midamericaparks
 * - 924 / SFGE: Six Flags Great Esc.  → enchantedparks/greatescapeparks
 * - 969 / SFLR: La Ronde              → no primary source distinct from
 *                                       the Six Flags app; Premier Parks
 *                                       has no shared guest-experience
 *                                       platform with wait times
 */
const EXCLUDED_PARK_IDS = new Set<number>([6, 12, 14, 27, 903, 924, 969]);

/** Default show duration in minutes when not otherwise specified */
const DEFAULT_SHOW_DURATION_MINUTES = 30;

/**
 * How far a live feed's `parkDateTime` may trail the park's wall clock before
 * the snapshot is treated as frozen and withheld.
 *
 * The vendor stamps venue-status and wait-times with the park-local minute it
 * was generated, and refreshes both every minute. An API host that stops
 * refreshing keeps answering 200 with its last snapshot, so nothing else in
 * the response reveals it. Observed 2026-09-24: every Six Flags park served a
 * snapshot stamped the previous Monday lunchtime for three and a half days.
 *
 * Two hours rather than a few minutes because the comparison runs through a
 * timezone derived from GPS, and that can be an hour out: Hurricane Harbor
 * Oaxtepec stamps in UTC-5 while its coordinates resolve to UTC-6, and a
 * stamp inside the repeated hour on a DST fall-back night resolves to the
 * earlier reading. A one-hour error must never withhold a healthy park, and a
 * genuine freeze lasts far longer than two hours.
 */
export const LIVE_FEED_MAX_AGE_MINUTES = 120;

/**
 * How many days past today a park's hours must list it shut before a frozen
 * snapshot of it is withheld without a warning. A park that opens within the
 * window still warns, so a freeze that will matter soon is not kept quiet.
 */
export const FROZEN_QUIET_CLOSED_DAYS = 7;

/**
 * How long before a session opens the park counts as in use. Rides can run
 * for early entry, and the gap between a park closing and its haunt event
 * opening is part of the same evening.
 */
const EARLY_ENTRY_MINUTES = 120;

/** How long an operating-hours answer is held. Hours are published weeks ahead. */
const HOURS_HELD_SECONDS = 86400;

/**
 * How old today's hours may be before a schedule build asks for them again.
 * A park that shuts at short notice changes them on the day itself: on
 * 2026-12-31 the vendor had rewritten the single-day answers for that date
 * minutes before they were read, and one listed its park newly closed.
 */
const TODAY_HOURS_FRESH_SECONDS = 3600;

/**
 * Venue identifiers used throughout the vendor's POI, venue-status,
 * wait-times and operating-hours responses. The same numbering is shared by
 * every park in the estate.
 *
 * Venue 3 ("MAZE") holds the seasonal haunt attractions — Knott's Scary Farm
 * mazes, Fright Fest / HalloWeekends / Halloween Haunt houses. They are
 * walk-through attractions that queue and post a standby wait exactly the
 * way a ride does, and the vendor publishes them in all four feeds, but
 * nothing here consumed venue 3 until now.
 *
 * Venues we deliberately do not publish: 5 (restrooms), 6 (retail),
 * 7 (guest services), 8 (parking), 9 (water-park cabanas), 10 (in-app AR
 * experiences) and the venue-less EVENT rows.
 */
const RIDE_VENUE_ID = 1;
const SHOW_VENUE_ID = 2;
const MAZE_VENUE_ID = 3;
const RESTAURANT_VENUE_ID = 4;

/**
 * Venues whose rows carry a standby queue, so they enumerate from the union
 * of venue-status and wait-times and map their status the same way.
 */
const QUEUEING_VENUE_IDS: readonly number[] = [RIDE_VENUE_ID, MAZE_VENUE_ID];

/**
 * Venue-2 rows that are walk-throughs or play areas, not performances.
 *
 * The vendor files seasonal hay mazes, trick-or-treat trails, pumpkin
 * patches and a foam pit in the show venue, so they would otherwise publish
 * as SHOW entities. They have no performances, so they are published as
 * ATTRACTION instead. The id is unchanged, so the entity keeps its identity
 * downstream and only its type moves.
 *
 * Keyed by fimsId, grouped by park, because the POI feed carries no field
 * that separates these rows from real shows:
 *  - `showType` is "Interactive" on all of them, and equally on character
 *    meet-and-greets, costume contests, dance parties, magic acts and
 *    animal talks.
 *  - `poiSubcategory` is "daytime.activity" on only two of the ten (Hay Bale
 *    Maze, The Spellbound Harvest Trail). Great America's Corn Maize reads
 *    "daytime.show", most of the rest carry no subcategory at all, and one
 *    (Magic Mountain's Trick or Treat Trail) has no showType either.
 * A name pattern would also catch real shows ("Trick or Treat Adventure" is
 * a stage show at Canada's Wonderland), so the list is explicit. Add a row
 * here when a park files another walk-through in its show venue.
 *
 * typelib has no walk-through value. Walk-throughs (mazes, trails) take
 * `RIDE`, the type every other walk-through in parksapi carries, including
 * the venue-3 haunt mazes in this module. Rows that are not walk-throughs
 * (a pumpkin patch, a foam pit) take `OTHER`. The type is always set, since
 * an ATTRACTION without one falls back to `RIDE` in the base class.
 */
const SHOW_VENUE_ATTRACTIONS: ReadonlyMap<string, AttractionType> = new Map<string, AttractionType>([
  // Six Flags Over Texas
  ['SHOW-901-00051', 'RIDE'], // Hay Bale Maze
  ['SHOW-901-00056', 'RIDE'], // Tricks & Treats Trail
  // Six Flags Over Georgia
  ['SHOW-902-00047', 'OTHER'], // Farmer Jordan's Pumpkin Patch
  ['SHOW-902-00048', 'RIDE'], // Inflatable Corn Maze
  ['SHOW-902-00050', 'RIDE'], // Trick-or-Treat Trail
  // Six Flags Magic Mountain
  ['SHOW-906-00030', 'OTHER'], // Phantom Foam Pit
  ['SHOW-906-00033', 'RIDE'], // The Spellbound Harvest Trail
  ['SHOW-906-00034', 'RIDE'], // Trick or Treat Trail
  // Six Flags Great America
  ['SHOW-910-00040', 'RIDE'], // Pumpkin Hollow's Corn Maize
  // Six Flags Discovery Kingdom
  ['SHOW-936-00024', 'RIDE'], // Hay Maze
]);

/**
 * `operatings[].operatingTypeId` for the seasonal haunt event. The vendor
 * publishes it alongside the regular `Park` window (id 24) on event nights
 * and it is the only place Knott's exposes Scary Farm hours — its maze
 * detailHours are empty all season.
 */
const HAUNT_OPERATING_TYPE_ID = 25;

// ============================================================================
// Helpers
// ============================================================================

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/**
 * Parse a live feed's `parkDateTime` ("Sep 24, 2026 22:31:00", park-local
 * wall clock with no offset) into epoch milliseconds. Returns null for
 * anything that does not match that shape, so an unfamiliar value never
 * reads as a timestamp.
 */
export function parseParkDateTime(value: unknown, tz: string): number | null {
  if (typeof value !== 'string') return null;
  const m = /^([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!m) return null;
  const month = MONTHS[m[1].toLowerCase()];
  if (!month) return null;
  const date = `${m[3]}-${month}-${m[2].padStart(2, '0')}`;
  const time = `${m[4].padStart(2, '0')}:${m[5]}:${m[6] ?? '00'}`;
  try {
    const ms = new Date(constructDateTime(date, time, tz)).getTime();
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * True when a feed's `parkDateTime` shows the snapshot is older than
 * LIVE_FEED_MAX_AGE_MINUTES. A missing or unparseable stamp is not evidence
 * of staleness and returns false.
 */
export function isFrozenSnapshot(parkDateTime: unknown, tz: string, now: Date = new Date()): boolean {
  const stamped = parseParkDateTime(parkDateTime, tz);
  if (stamped === null) return false;
  return now.getTime() - stamped > LIVE_FEED_MAX_AGE_MINUTES * 60 * 1000;
}

/**
 * True when every queueing row in a venue-status snapshot reads "Not
 * Scheduled". A stale snapshot of that shape only asserts the park is shut,
 * which is what a seasonal park's feed looks like once it stops refreshing
 * for the off-season (Knott's Soak City, observed 2026-09-25, stamped that
 * morning with all seven rides "Not Scheduled").
 */
export function isAllNotScheduled(venues: Array<{venueId: number; details?: Array<{status?: string}>}>): boolean {
  const rows = venues
    .filter(v => QUEUEING_VENUE_IDS.includes(v.venueId))
    .flatMap(v => v.details ?? []);
  return rows.length > 0 && rows.every(r => (r.status ?? '').toLowerCase() === 'not scheduled');
}

/**
 * Strip HTML tags and decode common HTML entities from POI names.
 */
function cleanHtmlName(name: string): string {
  return decodeHtmlEntities(stripHtmlTags(name));
}

/**
 * Seasonal badges the vendor staples onto maze names for the current year
 * ("NEW! Inked", "NEW: Metal Massacre", "RETURNING! Necropolis"). They are
 * marketing chrome, not part of the attraction's identity: the same maze
 * loses the badge next season and the rename churns the entity on the wiki
 * for no reason. Strip it once, here.
 *
 * Also normalises the ragged whitespace venue 3 ships — Kings Dominion pads
 * every maze name with runs of tabs, and a stripped badge can leave a double
 * space behind ("NEW!  Finklestein's House of Fun") — and drops the literal
 * "N/A" Frontier City appends to one name.
 */
function cleanMazeName(name: string): string {
  return cleanHtmlName(name)
    .replace(/^(?:new|returning|back)\s*[!:]\s*/i, '')
    .replace(/\s+N\/A$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Venue 3 is not purely mazes. The vendor also files the haunt event's
 * *entrance pin* there — a zero-coordinate row named for the gate it sits on
 * (Canada's Wonderland publishes "Front Gate"). It is wayfinding furniture,
 * never an attraction, and it would otherwise surface on the wiki as a
 * permanently-closed ride.
 *
 * Matched on the whole name so a real maze that merely mentions a gate
 * ("Gates of Terror" at Canada's Wonderland) is untouched.
 */
function isEventEntrancePin(name: string): boolean {
  return /^(?:front|main|park)?\s*(?:gate|entrance|entry)$/i.test(name.trim());
}

/**
 * The other venue-3 stowaway: character meet-and-greets run as part of the
 * haunt event (Six Flags Over Georgia files "Looney Tunes Meet and Greet"
 * and "Monster Mansion Meet and Greet" under venue 3). These are real guest
 * offerings, so they are published — but as MEET_AND_GREET, not as a maze.
 */
function isMeetAndGreet(name: string): boolean {
  return /\bmeet\s*(?:and|&|'n'?|n)\s*greet\b/i.test(name);
}

/**
 * True for a vendor wall-clock string this module can safely turn into a
 * timestamp. The operating-hours feed uses "" for "no window today", but a
 * malformed value would otherwise reach constructDateTime() and produce a
 * nonsense schedule entry rather than no entry at all.
 */
function isWallClockTime(value: string | undefined): value is string {
  return typeof value === 'string' && /^\d{1,2}:\d{2}$/.test(value);
}

/**
 * True when a closing time lands on the calendar day after its opening time.
 *
 * Both values are vendor "HH:mm" wall-clock strings with no date attached, so
 * the only signal that a window crossed midnight is the close not being after
 * the open. Equality counts as a rollover too: a 19:00-19:00 window is a full
 * day, never a zero-length one.
 */
function closeTimeCrossesMidnight(openTime: string, closeTime: string): boolean {
  return closeTime <= openTime;
}

/**
 * Extract the seasonal haunt window for one calendar date, or null if the
 * vendor published none.
 *
 * Two upstream shapes, both observed on 2026-09-16:
 *
 *   (a) PARK-LEVEL — an `operatings` block of type 25 ("Haunt") alongside the
 *       regular "Park" block. Knott's Berry Farm publishes Scary Farm this
 *       way (19:00-01:00 weeknights, 19:00-02:00 weekends) and leaves every
 *       maze's detailHours empty, so this is the only Scary Farm window that
 *       exists anywhere in the feed.
 *
 *   (b) PER-MAZE — no Haunt operatings block, but venue 3's detailHours carry
 *       real per-maze hours. Magic Mountain (19:00-23:00 Fright Fest nights),
 *       Cedar Point, Kings Island and Canada's Wonderland all do this. The
 *       envelope of those hours is the event window.
 *
 * Prefer (a): it is the vendor's own statement of the event window, whereas
 * the envelope in (b) is inferred from whatever mazes happen to be scheduled.
 *
 * In (b), a maze filed as opening before the park itself opens is not
 * evidence of an earlier event: guests cannot reach a maze before the gates
 * do. Fiesta Texas files six of its fourteen mazes as 06:00-23:00 on every
 * Friday of the 2026 season, against a 17:00 park open and a 19:15 start for
 * the other eight, and taking the earliest start published the event from
 * 06:00. So the inferred open is the earliest maze start at or after
 * `parkOpen`, or `parkOpen` itself when every maze is filed before it. The
 * close still spans every maze: only the start is implausible.
 */
function hauntWindowForDate(
  dateObj: SixFlagsOperatingHours['dates'][0],
  parkOpen: string,
): {open: string; close: string; description: string} | null {
  const hauntOperatings = (dateObj.operatings || []).filter(op =>
    op.operatingTypeId === HAUNT_OPERATING_TYPE_ID || /haunt/i.test(op.operatingTypeName || ''),
  );

  for (const op of hauntOperatings) {
    const items = (op.items || []).filter(i => isWallClockTime(i.timeFrom) && isWallClockTime(i.timeTo));
    if (items.length === 0) continue;
    return {
      open: items.map(i => i.timeFrom).sort()[0],
      close: latestClosingTime(items.map(i => ({from: i.timeFrom, to: i.timeTo}))),
      description: op.operatingTypeName || 'Haunt',
    };
  }

  const mazeVenue = dateObj.venues?.find(v => v.venueId === MAZE_VENUE_ID);
  const mazeHours = (mazeVenue?.detailHours || [])
    .filter(h => isWallClockTime(h.operatingTimeFrom) && isWallClockTime(h.operatingTimeTo));
  if (mazeHours.length === 0) return null;

  const plausibleStarts = mazeHours.map(h => h.operatingTimeFrom).filter(from => from >= parkOpen).sort();
  return {
    open: plausibleStarts[0] ?? parkOpen,
    close: latestClosingTime(mazeHours.map(h => ({from: h.operatingTimeFrom, to: h.operatingTimeTo}))),
    description: 'Haunt',
  };
}

/**
 * The park's own opening window for one operating-hours date, or null when
 * the vendor lists the date without one (closed, or no hours published).
 *
 * Prefers the canonical `operatings` array: the vendor increasingly publishes
 * per-park hours there while leaving per-ride detailHours empty (La Ronde
 * does this for its entire operating season). Falls back to the envelope of
 * the ride venue's detailHours.
 */
function parkWindowForDate(dateObj: SixFlagsOperatingHours['dates'][0]): {open: string; close: string} | null {
  const {open, buyout} = parkWindowsForDate(dateObj);
  return envelopeOf([...open, ...buyout]);
}

type TimeWindow = {from: string; to: string};

/** The earliest open and latest close across windows, or null for none. */
function envelopeOf(windows: TimeWindow[]): {open: string; close: string} | null {
  if (windows.length === 0) return null;
  return {open: windows.map(w => w.from).sort()[0], close: latestClosingTime(windows)};
}

/**
 * The park's windows for one date, split by who they are for.
 *
 * `open` is for the public. `buyout` holds the windows the feed flags
 * `isBuyout: true`: private events, where the park runs for the group that
 * bought it out and nobody else. Publishing those as ordinary opening hours
 * showed Six Flags Over Texas open on five November days the park's own
 * calendar leaves out.
 *
 * The ride venue's detailHours carry no such flag, so the fallback to them
 * is always public.
 */
function parkWindowsForDate(
  dateObj: SixFlagsOperatingHours['dates'][0],
): {open: TimeWindow[]; buyout: TimeWindow[]} {
  if (dateObj.isParkClosed) return {open: [], buyout: []};

  const parkOperatings = (dateObj.operatings || []).flatMap(op =>
    (op.operatingTypeName === 'Park' || op.operatingTypeId === 24)
      ? (op.items || []).filter(i => i.timeFrom && i.timeTo)
      : [],
  );

  if (parkOperatings.length === 0) {
    const detail = (dateObj.venues?.find(v => v.venueId === RIDE_VENUE_ID)?.detailHours || [])
      .filter(h => isWallClockTime(h.operatingTimeFrom) && isWallClockTime(h.operatingTimeTo))
      .map(h => ({from: h.operatingTimeFrom, to: h.operatingTimeTo}));
    return {open: detail, buyout: []};
  }

  const wellFormed = parkOperatings.filter(i => isWallClockTime(i.timeFrom) && isWallClockTime(i.timeTo));
  const asWindow = (i: {timeFrom: string; timeTo: string}) => ({from: i.timeFrom, to: i.timeTo});
  return {
    open: wellFormed.filter(i => i.isBuyout !== true).map(asWindow),
    buyout: wellFormed.filter(i => i.isBuyout === true).map(asWindow),
  };
}

/**
 * Latest closing time across a set of windows, treating any close that does
 * not follow its own open as belonging to the next day.
 *
 * A plain string sort gets this backwards on haunt nights: Cedar Point
 * schedules mazes 20:00-23:00 and 20:00-00:00 on the same night, and "23:00"
 * sorts after "00:00", so the naive maximum would close the event an hour
 * before its real end.
 */
function latestClosingTime(windows: Array<{from: string; to: string}>): string {
  let best = '';
  let bestRank = -1;
  for (const w of windows) {
    // Same-day closes rank by their own clock time; next-day closes all rank
    // above every same-day close, and among themselves by clock time.
    const rank = closeTimeCrossesMidnight(w.from, w.to)
      ? 24 * 60 + timeToMinutes(w.to)
      : timeToMinutes(w.to);
    if (rank > bestRank) {
      bestRank = rank;
      best = w.to;
    }
  }
  return best;
}

/** Minutes since midnight for an "HH:mm" wall-clock string. */
function timeToMinutes(time: string): number {
  const [hours, minutes] = time.split(':');
  return Number(hours) * 60 + Number(minutes);
}

/** One day of the operating-hours answer. */
type OperatingDay = SixFlagsOperatingHours['dates'][0];

/**
 * Minutes since midnight for a vendor showtime ("12:30 AM", "08:15 PM"), or
 * null for anything that is not a 12-hour clock time. An out-of-range value
 * must not reach constructDateTime(), which reads hours past 23 as the next
 * day.
 */
function showClockMinutes(timeStr: string): number | null {
  const match = timeStr.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return null;

  const hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  if (hour < 1 || hour > 12 || minute > 59) return null;

  const isPm = match[3].toUpperCase() === 'PM';
  return ((hour % 12) + (isPm ? 12 : 0)) * 60 + minute;
}

/**
 * How late into the next calendar day a day's operation runs, as minutes
 * after midnight, or null when none of its windows runs past midnight.
 *
 * Only the day's own hours can say a showtime is a next-day showtime, so this
 * reads the park window and the haunt window the same way the schedule does
 * and takes the later close.
 */
function pastMidnightCloseMinutes(entry: OperatingDay): number | null {
  const park = parkWindowForDate(entry);
  if (!park) return null;

  const closes = [park, hauntWindowForDate(entry, park.open)]
    .filter((w): w is {open: string; close: string} => w !== null && closeTimeCrossesMidnight(w.open, w.close))
    .map(w => timeToMinutes(w.close));
  return closes.length > 0 ? Math.max(...closes) : null;
}

/**
 * Every show start time one operating-hours day lists, as ISO timestamps in
 * the park's zone, with the show they belong to.
 *
 * A listing is the day's session, and a session can run past midnight:
 * Knott's lists "12:00 AM" and "12:30 AM" performances beside "08:15 PM" on
 * Scary Farm nights, under a haunt window that closes at 01:00 or 02:00.
 * Read as clock times on the listed date they would sit at the very start of
 * that day, a day before they happen. A time at or before the close of a
 * window that runs past midnight is dated the next calendar day and flagged
 * `carried`.
 *
 * Evidence for the carry is the day's own hours, so a midnight time on a day
 * whose windows end before midnight (or that has none) stays where the
 * vendor listed it. The next day is found by calendar date, not by adding 24
 * hours, so the offset follows the park through a DST change.
 */
function showStartTimes(
  entry: OperatingDay,
  tz: string,
): Array<{id: string; startTime: string; carried: boolean}> {
  const dateParts = entry.date.split('/');
  if (dateParts.length !== 3) return [];
  const listedDate = `${dateParts[2]}-${dateParts[0]}-${dateParts[1]}`;
  const carryUntil = pastMidnightCloseMinutes(entry);

  const starts: Array<{id: string; startTime: string; carried: boolean}> = [];
  for (const show of entry.shows ?? []) {
    if (typeof show.extLocationID !== 'string' || show.extLocationID === '') continue;

    for (const item of show.items ?? []) {
      if (typeof item.times !== 'string') continue;

      // Comma-separated times, e.g. "02:00 PM, 05:15 PM"
      for (const timeStr of item.times.split(',').map(t => t.trim()).filter(t => t)) {
        const minutes = showClockMinutes(timeStr);
        if (minutes === null) continue;

        const carried = carryUntil !== null && minutes <= carryUntil;
        const date = carried ? shiftDateString(listedDate, 1) : listedDate;
        const clock = `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
        starts.push({id: show.extLocationID, startTime: constructDateTime(date, clock, tz), carried});
      }
    }
  }
  return starts;
}

/**
 * Parse latitude/longitude from a POI, handling both location object
 * and top-level lat/lng fields. Applies Western Hemisphere longitude fix.
 *
 * Returns null if coordinates are invalid or (0, 0).
 */
function parseCoordinates(poi: SixFlagsPOI): {latitude: number; longitude: number} | null {
  let lat: number | undefined;
  let lng: number | undefined;

  if (poi.location?.latitude && poi.location?.longitude) {
    lat = parseFloat(poi.location.latitude);
    lng = parseFloat(poi.location.longitude);
  } else if (poi.lat && poi.lng) {
    lat = parseFloat(poi.lat);
    lng = parseFloat(poi.lng);
  }

  if (lat === undefined || lng === undefined || isNaN(lat) || isNaN(lng)) {
    return null;
  }

  // Reject (0, 0) placeholder
  if (lat === 0 && lng === 0) {
    return null;
  }

  // Validate range
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }

  // Fix: API sometimes returns positive longitudes for Western Hemisphere parks
  if (lng > 0) {
    lng = -lng;
  }

  return {latitude: lat, longitude: lng};
}

/**
 * Compute a park centroid from its POI data — averages the valid
 * coordinates of all rides (venueId=1) whose `parkId` matches. Applies
 * the Western-Hemisphere longitude fix to each row before averaging.
 *
 * The `/venue-status/park/{id}` response doesn't expose a park location,
 * so this POI-derived centroid is the only server-provided coordinate.
 *
 * `ridesOnly = false` averages every kind of row instead of just rides.
 */
function parkCentroidFromPOI(
  poi: SixFlagsPOI[],
  parkId: number,
  ridesOnly = true,
): {latitude: number; longitude: number} | null {
  let latSum = 0, lngSum = 0, count = 0;
  for (const p of poi) {
    if (p.parkId !== parkId) continue;
    if (ridesOnly && p.venueId !== 1) continue; // rides only — most consistently geolocated
    const coords = parseCoordinates(p);
    if (!coords) continue;
    latSum += coords.latitude;
    lngSum += coords.longitude;
    count++;
  }
  if (count === 0) return null;
  return {latitude: latSum / count, longitude: lngSum / count};
}

/**
 * Where a water park sits, from its own POI rows: the centre of its rides,
 * else of whatever else in it has coordinates. Null when nothing has.
 */
function waterParkLocationFromPOI(
  poi: SixFlagsPOI[],
  parkId: number,
): {latitude: number; longitude: number} | null {
  return parkCentroidFromPOI(poi, parkId) ?? parkCentroidFromPOI(poi, parkId, false);
}

/**
 * Resolve IANA timezone from coordinates. tz-lookup uses tzdb polygon data so
 * it correctly handles state-level exceptions the old longitude-band heuristic
 * got wrong (Michigan, Indiana's Eastern counties, Arizona's no-DST rule, the
 * Ohio/Kentucky Eastern salient, Mexico, Quebec, etc.).
 */
function timezoneFromCoords(latitude: number, longitude: number): string {
  try {
    return tzLookup(latitude, longitude);
  } catch {
    return 'America/New_York';
  }
}

// ============================================================================
// Manual water-park grouping overrides
// ============================================================================
//
// Firebase's parkHourSettings lists each water park with showThemePark=true
// whenever the vendor runs it as its own gated operation, even when the site
// is physically adjacent to a Six Flags theme park and has always been
// surfaced on the wiki as a child of that park. Only a handful of water
// parks are nested under a theme park in Firebase's own otherParks array
// (currently HHNJ/HHLA/HHCH) — the rest we fold in manually here.
//
// Keys are fimsId (= Firebase parkId). Values are the fimsId of the theme
// park that should become their parent destination.
/** How long the live-path timezone lookup remembers a failed POI request. */
const POI_FAILURE_MEMORY_MS = 5 * 60 * 1000;

const WATERPARK_PARENT_OVERRIDES: Record<number, number> = {
  913: 901, // Hurricane Harbor Arlington  → Six Flags Over Texas
  944: 943, // Hurricane Harbor Oklahoma City → Six Flags Frontier City
};

/**
 * The park-local calendar day `offsetDays` after the one `now` falls on, as
 * the vendor's single-day query key (`YYYYMMDD`) and the `MM/DD/YYYY` label
 * its operating-hours answers carry.
 */
function parkLocalDay(now: Date, tz: string, offsetDays = 0): {key: string; label: string} {
  const iso = shiftDateString(formatDate(now, tz), offsetDays);
  return {
    key: iso.replace(/-/g, ''),
    label: `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`,
  };
}

/**
 * The park-local month `now` falls in and the `count - 1` months after it,
 * as month query keys (`YYYYMM`). Read from the machine clock, the last
 * evening of a month in a Pacific park is already the next month in UTC.
 */
function parkLocalMonths(now: Date, tz: string, count: number): string[] {
  const [year, month] = formatDate(now, tz).split('-').map(Number);
  return Array.from({length: count}, (_, i) => {
    const index = month - 1 + i;
    return `${year + Math.floor(index / 12)}${String((index % 12) + 1).padStart(2, '0')}`;
  });
}

/**
 * The month query keys a park's schedule covers: the park-local current
 * month and the two after it, plus the previous month on the 1st, so the
 * night before (which can still be running past midnight) stays covered.
 */
function scheduleMonths(now: Date, tz: string): string[] {
  const yesterday = parkLocalDay(now, tz, -1).key.slice(0, 6);
  const months = parkLocalMonths(now, tz, 3);
  return months.includes(yesterday) ? months : [yesterday, ...months];
}

/** Sort key for an `MM/DD/YYYY` operating-hours date. */
function hoursDateSortKey(label: string): string {
  return `${label.slice(6, 10)}${label.slice(0, 2)}${label.slice(3, 5)}`;
}

// ============================================================================
// Main Class
// ============================================================================

/**
 * Six Flags theme park destination.
 *
 * One registered class that dynamically discovers all Six Flags parks from
 * Firebase Remote Config and serves them as separate destination/park groups.
 */
@destinationController({category: 'Six Flags'})
export class SixFlags extends Destination {
  /** Base URL for the Six Flags CDN API (no auth needed) */
  @config
  baseUrl: string = '';

  /** Firebase API key for remote config */
  @config
  firebaseApiKey: string = '';

  /** Firebase project ID */
  @config
  firebaseProjectId: string = '';

  /** Firebase app ID */
  @config
  firebaseAppId: string = '';

  /** Android package name for Firebase requests */
  @config
  androidPackage: string = '';

  /** Fallback timezone (per-park timezone is derived from GPS) */
  @config
  timezone: string = 'America/New_York';

  /**
   * One instance builds every park from a separate POI request per park, so
   * a park left empty is a failed or truncated fetch, not a real state.
   */
  protected requireChildrenPerPark = true;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('SIXFLAGS');
  }

  /**
   * Cache key prefix. Single instance, but all cached methods that
   * take parkID as an argument are naturally unique.
   */
  getCacheKeyPrefix(): string {
    return 'sixflags';
  }

  /** Parks whose POI request failed on the live path, and until when to skip asking again. */
  private readonly poiUnavailableUntil = new Map<number, number>();

  /** Parks already warned about an unparseable stamp, so it logs once, not every poll. */
  private unparseableStampParks = new Set<number>();

  /** The frozen stamp last reported quietly per park, so each is said once. */
  private quietFrozenStamps = new Map<number, string>();

  /**
   * An unparseable stamp is treated as fresh, which switches the frozen-feed
   * guard off for that park. Say so once, so a vendor format change is
   * visible instead of silent.
   */
  private warnIfUnparseableStamp(parkId: number, stamp: unknown): void {
    if (stamp === undefined || stamp === null) return;
    if (parseParkDateTime(stamp, 'UTC') !== null) return;
    if (this.unparseableStampParks.has(parkId)) return;
    this.unparseableStampParks.add(parkId);
    console.warn(`[SixFlags] park ${parkId} parkDateTime "${String(stamp)}" is not in the expected format; frozen-feed check is off for this park`);
  }

  /**
   * Record a venue-status snapshot's `parkDateTime` as this park's source
   * observation. Skipped when the zone came from the fallback rather than
   * the park's coordinates, since the stamp would then be read hours off.
   */
  private async recordParkDateTime(parkId: number, parkCode: string, stamp: unknown): Promise<void> {
    const {tz, fromCoords} = await this.resolveTimezoneForPark(parkId);
    if (!fromCoords) return;
    const observedAt = parseParkDateTime(stamp, tz);
    if (observedAt !== null) this.recordSourceObservedAt(`sixflags_park_${parkCode}`, observedAt);
  }

  // ============================================================================
  // Firebase Authentication
  // ============================================================================

  /**
   * Generate a fake Firebase Installation ID (FID).
   * Cached for 8 days to reuse across requests.
   */
  @cache({ttlSeconds: 60 * 60 * 24 * 8})
  async getFirebaseInstallationId(): Promise<string> {
    const bytes = crypto.randomBytes(17);
    bytes[0] = 0x70 | (bytes[0] % 0x10);
    const fid = Buffer.from(bytes).toString('base64url').slice(0, 22);
    return fid;
  }

  // ============================================================================
  // HTTP Fetch Methods
  // ============================================================================

  /**
   * Fetch Firebase Remote Config (park discovery data).
   * Cached 24h at HTTP level.
   */
  @http({cacheSeconds: 86400})
  async fetchFirebaseConfig(): Promise<HTTPObj> {
    const fid = await this.getFirebaseInstallationId();

    return {
      method: 'POST',
      url: `https://firebaseremoteconfig.googleapis.com/v1/projects/${this.firebaseProjectId}/namespaces/firebase:fetch`,
      headers: {
        'X-Goog-Api-Key': this.firebaseApiKey,
      },
      body: {
        appInstanceId: fid,
        appId: this.firebaseAppId,
        packageName: this.androidPackage,
        languageCode: 'en_GB',
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch POI data for a specific park.
   *
   * Not cached at the HTTP level: that cache stores any 2xx body, an empty
   * list included, and would serve it for its whole lifetime. getPOI owns the
   * caching and decides what is worth keeping.
   */
  @http()
  async fetchPOI(parkId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/poi/park/${parkId}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch venue status for a specific park.
   * Cached 1min at HTTP level.
   */
  @http({cacheSeconds: 60})
  async fetchVenueStatus(parkId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/venue-status/park/${parkId}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch wait times for a specific park.
   * Cached 1min at HTTP level, no retries (some parks don't have this endpoint).
   */
  @http({cacheSeconds: 60, retries: 0})
  async fetchWaitTimes(parkId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/wait-times/park/${parkId}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch operating hours for a specific park and month (`YYYYMM`) or day
   * (`YYYYMMDD`).
   *
   * Cached 1min at HTTP level, only to merge requests made close together.
   * getOperatingHours() holds the answer for a day. A copy held as long down
   * here would be handed to getTodaysHours() in place of a new answer.
   */
  @http({cacheSeconds: 60})
  async fetchOperatingHours(parkId: number, date: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/operating-hours/park/${parkId}?date=${date}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  // ============================================================================
  // Cached Getter Methods
  // ============================================================================

  /**
   * Get Firebase Remote Config entries (cached 24h).
   */
  @cache({ttlSeconds: 86400})
  async getFirebaseConfig(): Promise<Record<string, string>> {
    const resp = await this.fetchFirebaseConfig();
    const data: FirebaseConfigResponse = await resp.json();
    return data?.entries || {};
  }

  /**
   * Get the fully resolved list of parks with names and water park info (cached 24h).
   *
   * Bump `cacheVersion` whenever the shape of this method's result changes
   * (new fields, new grouping rules like WATERPARK_PARENT_OVERRIDES, …).
   * Old entries become unreachable and expire on their TTL — no manual flush.
   */
  @cache({ttlSeconds: 86400, cacheVersion: 5})
  async getParkData(): Promise<SixFlagsParkData[]> {
    const entries = await this.getFirebaseConfig();

    // Parse parkTypeHourAvailability
    const parkTypeHourAvailability = entries['parkTypeHourAvailability'];
    if (!parkTypeHourAvailability) {
      throw new Error('No parkTypeHourAvailability found in Firebase config');
    }

    const parkHourSettings: {parkHourSettings: Record<string, ParkHourSetting>} =
      JSON.parse(parkTypeHourAvailability);
    const settings = parkHourSettings?.parkHourSettings || {};

    // Build park names lookup from oneShot config
    const parkNamesMap = new Map<number, string>();
    if (entries['oneShot']) {
      try {
        const oneShot = JSON.parse(entries['oneShot']);
        const parksConfig: ParkConfiguration[] = oneShot?.parks_configuration || [];
        for (const park of parksConfig) {
          parkNamesMap.set(park.parkId, park.parkName);
        }
      } catch {
        // Ignore parse errors in oneShot
      }
    }

    // Filter to theme parks (showThemePark === true)
    // The parkId is the key of the settings object, not a field on the value
    const allMainCandidates = Object.entries(settings)
      .filter(([, s]) => s.showThemePark === true)
      .map(([id, s]) => ({ ...s, parkId: parseInt(id, 10) }))
      .filter(p => !EXCLUDED_PARK_IDS.has(p.parkId));

    // Resolve the overridden children once, so we can both skip them in the
    // main-park list and attach them as waterParks on their declared parents.
    // Names go through the same oneShot → venue-status fallback main parks use.
    const overriddenChildIds = new Set(Object.keys(WATERPARK_PARENT_OVERRIDES).map(Number));
    const overrideChildren = new Map<number, {parkId: number; code: string; name: string}>();
    await Promise.all(
      allMainCandidates
        .filter(c => overriddenChildIds.has(c.parkId))
        .map(async c => {
          let name = parkNamesMap.get(c.parkId);
          if (!name) {
            try {
              const resp = await this.fetchVenueStatus(c.parkId);
              const vs: SixFlagsVenueStatus = await resp.json();
              name = vs?.parkName || undefined;
            } catch {
              // fall through to code
            }
          }
          overrideChildren.set(c.parkId, {
            parkId: c.parkId,
            code: c.code,
            name: name || c.code,
          });
        }),
    );

    const mainParks = allMainCandidates.filter(p => !overriddenChildIds.has(p.parkId));

    // Resolve names in parallel (fallback to venue-status API)
    const parks = await Promise.all(mainParks.map(async (park) => {
      let name = parkNamesMap.get(park.parkId);

      // Fallback: fetch park name from venue status endpoint
      if (!name) {
        try {
          const resp = await this.fetchVenueStatus(park.parkId);
          const vs: SixFlagsVenueStatus = await resp.json();
          name = vs?.parkName || undefined;
        } catch {
          // Ignore - name will fall back to code
        }
      }

      // Extract water parks from otherParks array. `fimsId` is typed as
      // number but Firebase actually serves it as a numeric-looking string
      // for some parks — coerce it, or the strict `poi.parkId === wp.parkId`
      // comparison in buildEntityList() never matches (poi.parkId is always
      // a real number), the bundled lookup silently returns zero POIs, and
      // the /poi/park/{id} standalone fallback 404s for BUNDLED-pattern
      // waterparks. Net effect: the waterpark's entities vanish from every
      // sync and a consumer proposes deleting them. Confirmed live for
      // Cedar Point Shores, Knott's Soak City, and 3 Hurricane Harbors
      // (NJ/LA/Chicago) — all had string fimsId and an empty entity list.
      const waterParks = (park.otherParks || [])
        .filter(op => op.label === 'Water Park' && op.fimsId && op.fimsSiteCode)
        .map(op => ({
          parkId: Number(op.fimsId),
          code: op.fimsSiteCode,
          name: op.subProperty || `Water Park ${op.fimsSiteCode}`,
          label: op.label,
        }));

      // Fold in any water parks we've manually re-parented to this theme park.
      for (const [childId, parentId] of Object.entries(WATERPARK_PARENT_OVERRIDES)) {
        if (parentId !== park.parkId) continue;
        const child = overrideChildren.get(Number(childId));
        if (!child) continue;
        if (waterParks.some(wp => wp.parkId === child.parkId)) continue;
        waterParks.push({
          parkId: child.parkId,
          code: child.code,
          name: child.name,
          label: 'Water Park',
        });
      }

      return {
        parkId: park.parkId,
        code: park.code,
        name: name || park.code,
        waterParks,
      } as SixFlagsParkData;
    }));

    return parks;
  }

  /**
   * Get POI data for a specific park (cached 24h).
   *
   * Rejects when the request fails or the answer is not a list. One instance
   * builds every park, so an empty list standing in for a failure would
   * publish that one park with no rides while the rest look healthy. A
   * rejected @cache call is not stored, so the next build asks again.
   *
   * A list is kept for 24h. An empty list is returned but never kept: with
   * requireChildrenPerPark one empty answer fails every entity build, so it
   * must not outlive the request that produced it.
   *
   * cacheVersion 2: entries written before this rejected anything could be a
   * swallowed failure cached as []. The request bypasses the HTTP cache read
   * for the same reason, since fetchPOI used to keep its bodies for 24h.
   */
  @cache({callback: (pois: SixFlagsPOI[]) => (pois.length > 0 ? 86400 : 0), cacheVersion: 2})
  async getPOI(parkId: number): Promise<SixFlagsPOI[]> {
    const resp = await bypassHttpCache(() => this.fetchPOI(parkId));
    const data = await resp.json();
    if (!Array.isArray(data)) {
      throw new Error(`SixFlags: POI answer for park ${parkId} is not a list`);
    }
    return data;
  }

  /**
   * A water park's own POI list. Water parks whose rows ride along in their
   * theme park's list answer 404 here, which means "no separate list", not
   * a failure, so a 404 is an empty list. Any other failure rejects, as in
   * getPOI. A water park left with nothing then fails the per-park check
   * (requireChildrenPerPark), so the last good list stands.
   *
   * Cached for an hour so the timezone lookup, which runs on every live-data
   * poll, does not re-ask an endpoint that always answers 404. A rejection
   * is not stored.
   */
  @cache({ttlSeconds: 3600})
  async getWaterParkPOI(parkId: number): Promise<SixFlagsPOI[]> {
    try {
      return await this.getPOI(parkId);
    } catch (err) {
      if (/HTTP request not OK: 404\b/.test(String((err as Error)?.message ?? err))) return [];
      throw err;
    }
  }

  /**
   * Get venue status for a specific park (cached 1min).
   * Returns null on failure (graceful degradation).
   */
  @cache({ttlSeconds: 60})
  async getVenueStatus(parkId: number): Promise<SixFlagsVenueStatus | null> {
    try {
      const resp = await this.fetchVenueStatus(parkId);
      return await resp.json();
    } catch {
      return null;
    }
  }

  /**
   * Water park IDs derived from getParkData — these don't expose the
   * /wait-times endpoint so we skip the fetch to avoid noisy 404s.
   */
  private async getWaterParkIdSet(): Promise<Set<number>> {
    const parks = await this.getParkData();
    const set = new Set<number>();
    for (const p of parks) {
      for (const wp of p.waterParks) set.add(wp.parkId);
    }
    return set;
  }

  /**
   * Get wait times for a specific park (cached 1min).
   * Returns null for water parks (which don't expose this endpoint) and on
   * any fetch failure.
   */
  @cache({ttlSeconds: 60})
  async getWaitTimes(parkId: number): Promise<SixFlagsWaitTimes | null> {
    const waterParkIds = await this.getWaterParkIdSet();
    if (waterParkIds.has(parkId) || PARKS_WITHOUT_WAIT_TIMES.has(parkId)) {
      return null;
    }
    try {
      const resp = await this.fetchWaitTimes(parkId);
      return await resp.json();
    } catch {
      return null;
    }
  }

  /** Cache key, without the class prefix, for one park's month or day of hours. */
  private operatingHoursKey(kind: 'getOperatingHours' | 'operatingHoursFresh', parkId: number, date: string): string {
    return `${this.constructor.name}:${kind}:${JSON.stringify([parkId, date])}`;
  }

  /**
   * Get operating hours for a specific park and month or day (cached 24h).
   * Returns null on failure, which is not cached.
   *
   * For today, getTodaysHours() writes newer answers under the same key, so
   * every reader sees them.
   */
  @cache({
    ttlSeconds: HOURS_HELD_SECONDS,
    key: function (this: SixFlags, [parkId, date]: any[]) {
      return this.operatingHoursKey('getOperatingHours', parkId, date);
    },
  })
  async getOperatingHours(parkId: number, date: string): Promise<SixFlagsOperatingHours | null> {
    return this.requestOperatingHours(parkId, date);
  }

  /** One operating-hours request, past the 24h copy. Null on failure. */
  private async requestOperatingHours(parkId: number, date: string): Promise<SixFlagsOperatingHours | null> {
    try {
      const resp = await this.fetchOperatingHours(parkId, date);
      const hours: SixFlagsOperatingHours = await resp.json();
      if (hours?.dates?.length) {
        const freshKey = this.operatingHoursKey('operatingHoursFresh', parkId, date);
        CacheLib.set(`${this.getCacheKeyPrefix()}:${freshKey}`, true, TODAY_HOURS_FRESH_SECONDS);
      }
      return hours;
    } catch {
      return null;
    }
  }

  /**
   * The single-day answer for the park's today, asked for again once the
   * held copy is TODAY_HOURS_FRESH_SECONDS old.
   *
   * Only a schedule build calls this. Live polls run far more often and read
   * the held copy through getOperatingHours(), so they pick up what the last
   * build found without adding requests.
   *
   * A failed request, or an answer that does not list the day, leaves the
   * held copy in place: neither says the park is closed. A closed day is
   * listed, with `isParkClosed`.
   */
  private async getTodaysHours(parkId: number, day: {key: string; label: string}): Promise<SixFlagsOperatingHours | null> {
    const prefix = this.getCacheKeyPrefix();
    const heldKey = `${prefix}:${this.operatingHoursKey('getOperatingHours', parkId, day.key)}`;

    const held: SixFlagsOperatingHours | null = CacheLib.get(heldKey);
    if (held && CacheLib.has(`${prefix}:${this.operatingHoursKey('operatingHoursFresh', parkId, day.key)}`)) return held;

    const answer = await this.requestOperatingHours(parkId, day.key);
    if (!answer?.dates?.some(d => d.date === day.label)) return held;
    CacheLib.set(heldKey, answer, HOURS_HELD_SECONDS);
    return answer;
  }

  /**
   * Operating hours for one month (`YYYYMM`), with the park's yesterday,
   * today and tomorrow filled in from the single-day query when the month
   * answer leaves them out.
   *
   * The month query lists only the days after the vendor's own "today": on
   * 2026-09-28 `date=202609` returned the 29th and 30th for every park, and
   * a month wholly in the past returns only its last day. The single-day
   * query (`date=YYYYMMDD`) answers for any day, today included.
   *  - Yesterday: a night that runs past midnight (park hours to 01:00, a
   *    haunt event to 02:00) is still open after the park's date has moved
   *    on, and by then the month answer no longer lists it.
   *  - Tomorrow: in case the vendor's day rolls over before the park's does.
   *  - Today: always asked for, and used in place of the month's entry. The
   *    month answer can be a day old and still list today as it stood
   *    yesterday, while a park can shut on the day itself.
   * Yesterday and tomorrow are asked for only when the month answer leaves
   * them out. A single-day answer is cached per park and day, shared with
   * the live showtimes lookup.
   */
  async getOperatingHoursForMonth(
    parkId: number,
    month: string,
    tz: string,
    now: Date = new Date(),
  ): Promise<SixFlagsOperatingHours | null> {
    const monthHours = await this.getOperatingHours(parkId, month);
    const dates = [...(monthHours?.dates ?? [])];

    let filled = false;
    for (const offset of [-1, 0, 1]) {
      const day = parkLocalDay(now, tz, offset);
      if (!day.key.startsWith(month)) continue;
      const listed = dates.findIndex(d => d.date === day.label);
      if (listed !== -1 && offset !== 0) continue;
      const answer = offset === 0
        ? await this.getTodaysHours(parkId, day)
        : await this.getOperatingHours(parkId, day.key);
      const entry = answer?.dates?.find(d => d.date === day.label);
      if (!entry) continue;
      if (listed === -1) dates.push(entry);
      else dates[listed] = entry;
      filled = true;
    }

    if (!filled) return monthHours;
    dates.sort((a, b) => hoursDateSortKey(a.date).localeCompare(hoursDateSortKey(b.date)));
    return {...monthHours, dates};
  }

  // ============================================================================
  // Timezone Helpers
  // ============================================================================

  /**
   * Get the timezone for a park, derived from its GPS coordinates.
   * Falls back to instance timezone if no location available.
   */
  /**
   * Timezone lookup. Uses the main-park's POI (same response includes sister
   * water park POIs, keyed by `parkId`) rather than fetching /poi/park/{id}
   * per park — water parks return 404 on their own POI endpoint.
   */
  private async getTimezoneForPark(parkId: number, strict = false): Promise<string> {
    return (await this.resolveTimezoneForPark(parkId, strict)).tz;
  }

  /**
   * As getTimezoneForPark, but also says whether the zone came from the
   * park's coordinates or from the instance fallback. Live data and
   * schedules only need the POI list for the zone, so a failed POI request
   * falls back to the instance zone for this call rather than taking every
   * park's live data down. The failure is not cached, so the next call can
   * still find the park's real zone.
   *
   * `strict` is for the entity build: there the failure rejects instead, since
   * a fallback zone would be published on every entity in the park.
   */
  private async resolveTimezoneForPark(parkId: number, strict = false): Promise<{tz: string; fromCoords: boolean}> {
    // During an outage the live path would otherwise re-ask every park on
    // every poll and log each time. Remembered here only, in memory, and
    // never read by the strict (entity) path.
    if (!strict && (this.poiUnavailableUntil.get(parkId) ?? 0) > Date.now()) {
      return {tz: this.timezone, fromCoords: false};
    }

    // Find which main-park this parkId belongs to (itself, or a sister water park).
    const parks = await this.getParkData();
    const owner = parks.find((p) =>
      p.parkId === parkId || p.waterParks.some((wp) => wp.parkId === parkId),
    );
    const sourceParkId = owner?.parkId ?? parkId;

    // Try the owner's POI first — bundled-pattern waterparks (HHLA/HHNJ)
    // expose their coordinates here.
    let coords: {latitude: number; longitude: number} | null;
    try {
      const ownerPoi = await this.getPOI(sourceParkId);
      coords = parkCentroidFromPOI(ownerPoi, parkId);

      // Standalone-pattern waterparks (HHA/HHOKC) aren't included in their
      // parent's POI response — fall back to their own /poi/park/{wpId}
      // endpoint, which returns POIs keyed by their own parkId.
      if (!coords && sourceParkId !== parkId) {
        const standalonePoi = await this.getWaterParkPOI(parkId);
        coords = parkCentroidFromPOI(standalonePoi, parkId);
      }
    } catch (err) {
      if (strict) throw err;
      this.poiUnavailableUntil.set(parkId, Date.now() + POI_FAILURE_MEMORY_MS);
      console.warn(`[SixFlags] POI for park ${parkId} unavailable (${(err as Error)?.message?.split('\n')[0] ?? err}); using fallback timezone for ${POI_FAILURE_MEMORY_MS / 60000} min`);
      coords = null;
    }

    if (coords) return {tz: timezoneFromCoords(coords.latitude, coords.longitude), fromCoords: true};
    return {tz: this.timezone, fromCoords: false};
  }

  /**
   * True when the park's own operating hours say it is open today, or that
   * last night's window (park hours or the haunt event) is still running
   * past midnight.
   *
   * A private buyout day counts as open. The rides run for the group that
   * bought the park out, so an all-"Not Scheduled" snapshot on that day is
   * as stale as on any other. Whether the public may come in is the
   * schedule's question (PRIVATE_EVENT), not this one.
   *
   * Only positive evidence counts. A day the vendor lists as closed, a day
   * listed with no hours (how a water park reads off-season), a day missing
   * from the response and a failed fetch all return false, so the caller
   * falls back to publishing. That keeps an off-season park publishing
   * closed when its schedule cannot be read, at the cost of trusting a
   * frozen all-"Not Scheduled" snapshot on the rare poll where both the
   * live feed is frozen and the schedule is unavailable.
   *
   * The hours come from the same API host as the live feeds, so they can be
   * frozen too. That still works: hours are published weeks ahead, so a
   * copy frozen days earlier lists today correctly unless the park changed
   * its hours after the freeze. The host serving the 2026-09-21 snapshot
   * still answered 26 and 27 September with Cedar Point open 11:00-00:00
   * and 11:00-20:00.
   *
   * Asks for single days (`date=YYYYMMDD`). A month query for the current
   * month omits today: on 2026-09-28 `date=202609` returned only the 29th
   * and 30th.
   */
  async scheduleSaysOpen(parkId: number, tz: string, now: Date = new Date()): Promise<boolean> {
    const toIsoDate = (mdy: string) => `${mdy.slice(6, 10)}-${mdy.slice(0, 2)}-${mdy.slice(3, 5)}`;
    const today = toIsoDate(formatInTimezone(now, tz, 'date'));
    const dayWindow = async (isoDate: string) => {
      const hours = await this.getOperatingHours(parkId, isoDate.replace(/-/g, ''));
      const wanted = `${isoDate.slice(5, 7)}/${isoDate.slice(8, 10)}/${isoDate.slice(0, 4)}`;
      const entry = hours?.dates?.find(d => d.date === wanted);
      return entry ? {entry, park: parkWindowForDate(entry)} : null;
    };

    if ((await dayWindow(today))?.park) return true;

    const yesterday = shiftDateString(today, -1);
    const last = await dayWindow(yesterday);
    if (!last?.park) return false;
    const windows = [last.park, hauntWindowForDate(last.entry, last.park.open)]
      .filter((w): w is {open: string; close: string} => w !== null);
    return windows.some(w => closeTimeCrossesMidnight(w.open, w.close)
      && now.getTime() < new Date(constructDateTime(today, w.close, tz)).getTime());
  }

  /**
   * True only when the park's hours show its latest session is over: a park
   * or haunt window from yesterday or today has closed, none is running, and
   * none opens within EARLY_ENTRY_MINUTES.
   *
   * Only positive evidence counts, in the opposite direction to
   * scheduleSaysOpen(). A failed fetch, or an answer that leaves out a day
   * this needs, returns false, because that day could hold the session that
   * is running now.
   *
   * Single-day queries, as scheduleSaysOpen() uses, each held for a day.
   */
  private async scheduleSaysSessionEnded(parkId: number, tz: string, now: Date = new Date()): Promise<boolean> {
    const time = now.getTime();
    // Today first: once a session of today's has closed, last night's has too.
    for (const offset of [0, -1]) {
      let ended = false;
      const day = parkLocalDay(now, tz, offset);
      const entry = (await this.getOperatingHours(parkId, day.key))?.dates?.find(d => d.date === day.label);
      if (!entry) return false;

      const park = parkWindowForDate(entry);
      const windows = [park, hauntWindowForDate(entry, park?.open ?? '00:00')]
        .filter((w): w is {open: string; close: string} => w !== null);
      const date = `${day.key.slice(0, 4)}-${day.key.slice(4, 6)}-${day.key.slice(6, 8)}`;
      for (const {open, close} of windows) {
        const closeDate = closeTimeCrossesMidnight(open, close) ? shiftDateString(date, 1) : date;
        const inUseFrom = Date.parse(constructDateTime(date, open, tz)) - EARLY_ENTRY_MINUTES * 60 * 1000;
        const closesAt = Date.parse(constructDateTime(closeDate, close, tz));
        if (time >= closesAt) ended = true;
        else if (time >= inUseFrom) return false;
      }
      if (ended) return true;
    }
    return false;
  }

  /**
   * True only when the park's hours list today with `isParkClosed` and no
   * haunt event, and no session of yesterday's is still running.
   *
   * A day listed with blank hours is not enough. Six Flags Great America ran
   * on 11 days in October 2026 that the feed had blanked at short notice. A
   * failed fetch or a missing day, yesterday's included, returns false too.
   */
  private async scheduleListsClosedToday(parkId: number, tz: string, now: Date = new Date()): Promise<boolean> {
    const dayEntry = async (offset: number) => {
      const day = parkLocalDay(now, tz, offset);
      return (await this.getOperatingHours(parkId, day.key))?.dates?.find(d => d.date === day.label);
    };
    const today = await dayEntry(0);
    if (today?.isParkClosed !== true || hauntWindowForDate(today, '00:00')) return false;
    if (!await dayEntry(-1)) return false;
    return !await this.scheduleSaysOpen(parkId, tz, now);
  }

  /**
   * True only when the park's operating hours positively list it shut from
   * now through FROZEN_QUIET_CLOSED_DAYS days ahead: no window running from
   * last night, and every day from today on present in the vendor's answer
   * with no park, private-event or haunt hours.
   *
   * Used to decide whether a withheld frozen snapshot is worth a warning,
   * never whether to withhold it. So it fails loud, the opposite way to
   * scheduleSaysOpen(): a failed fetch or a missing day returns false and the
   * warning stands. The hours come from the same API host as the frozen
   * feed, so they can be unavailable exactly when it matters.
   *
   * Observed 2026-11-29: Hurricane Harbor New Jersey (park 925), shut for
   * the season, still served a venue-status snapshot stamped "Sep 28, 2026
   * 11:03:01" holding one restaurant row and no rides, while its hours
   * listed every day `isParkClosed`.
   *
   * Single-day queries, as scheduleSaysOpen() uses, each held for a day.
   */
  async scheduleShowsClosedAhead(parkId: number, tz: string, now: Date = new Date()): Promise<boolean> {
    if (await this.scheduleSaysOpen(parkId, tz, now)) return false;
    for (let offset = 0; offset <= FROZEN_QUIET_CLOSED_DAYS; offset++) {
      const day = parkLocalDay(now, tz, offset);
      const entry = (await this.getOperatingHours(parkId, day.key))?.dates?.find(d => d.date === day.label);
      if (!entry) return false;
      const park = parkWindowForDate(entry);
      if (park || hauntWindowForDate(entry, '00:00')) return false;
    }
    return true;
  }

  // ============================================================================
  // Status Mapping
  // ============================================================================

  /**
   * Map venue status string to framework status.
   */
  private mapStatus(status: string, waitTime: number | null): string {
    const s = status.toLowerCase();
    if (s === 'open' || s === 'opened') return 'OPERATING';
    if (s === 'temp closed' || s === 'temp closed due weather') return 'DOWN';
    if (s === 'not scheduled') return 'CLOSED';
    if (s === '') {
      // No status from venue — the only evidence left is the posted wait,
      // and it has to be a *positive* one.
      //
      // The wait-times feed is not gated on park hours: it serves a roster
      // of zeros around the clock. Sampled 2026-09-16 at 03:20 Pacific /
      // 06:20 Eastern, with every park in the estate shut, all 1,000-plus
      // wait-times rows across 26 parks read exactly 0 — so treating 0 as
      // evidence of operation reported 21 rides open in the middle of the
      // night. In this feed 0 is the absence of a reading, not a walk-on.
      //
      // Rides the union exists to recover carry a real number: Canada's
      // Wonderland's "The Daredeviler" was serving 60 minutes when it was
      // missing from venue-status. Those are unaffected.
      return (waitTime !== null && waitTime > 0) ? 'OPERATING' : 'CLOSED';
    }
    // Unknown status - default to operating
    return 'OPERATING';
  }

  /**
   * Map a show's venue-status row to a framework status.
   *
   * "Not Scheduled" is CLOSED. "Temp Closed" and "Temp Closed Due Weather"
   * are DOWN, as they are for rides. Anything else is OPERATING, including a
   * blank or unseen status and "On Time".
   *
   * Sampled 2026-10-14 with every park shut: 325 show rows read "Not
   * Scheduled" and none of them had a time in its park-local day's listing;
   * 10 read "On Time", nine of them with times listed that day and one (a
   * park closed that day) with none. The status is the vendor's reading for
   * the day, not a statement that a show is on stage. "Temp Closed" on a show
   * has not been observed.
   *
   * The match mirrors the vendor's own mobile app, which reads this feed
   * lower-cased and not trimmed: the whole string must be one of those
   * values, so "Notice" or a padded " Not Scheduled" is not "not scheduled".
   *
   * Not routed through mapStatus(): a blank show status must stay OPERATING,
   * where a blank ride status falls back to a posted wait, and a show posts
   * none.
   */
  private mapShowStatus(status: string | undefined): string {
    const s = (status ?? '').toLowerCase();
    if (s === 'not scheduled') return 'CLOSED';
    if (s === 'temp closed' || s === 'temp closed due weather') return 'DOWN';
    return 'OPERATING';
  }

  // ============================================================================
  // Entity Building
  // ============================================================================

  async getDestinations(): Promise<Entity[]> {
    const parks = await this.getParkData();
    const destinations: Entity[] = [];

    for (const park of parks) {
      const tz = await this.getTimezoneForPark(park.parkId, true);
      const poi = await this.getPOI(park.parkId);
      const location = parkCentroidFromPOI(poi, park.parkId);

      destinations.push({
        id: `sixflags_destination_${park.code}`,
        name: park.name,
        entityType: 'DESTINATION',
        timezone: tz,
        ...(location ? {location} : {}),
      } as Entity);
    }

    return destinations;
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const parks = await this.getParkData();
    const entities: Entity[] = [];

    for (const park of parks) {
      const tz = await this.getTimezoneForPark(park.parkId, true);
      const destinationId = `sixflags_destination_${park.code}`;
      const mainParkId = `sixflags_park_${park.code}`;

      // Get park-level location — centroid of the main park's rides.
      const poiData = await this.getPOI(park.parkId);
      const parkLocation = parkCentroidFromPOI(poiData, park.parkId);

      // Destination entity
      entities.push({
        id: destinationId,
        name: park.name,
        entityType: 'DESTINATION',
        timezone: tz,
        ...(parkLocation ? {location: parkLocation} : {}),
      } as Entity);

      // Main park entity
      entities.push({
        id: mainParkId,
        name: park.name,
        entityType: 'PARK',
        parentId: destinationId,
        destinationId,
        timezone: tz,
        ...(parkLocation ? {location: parkLocation} : {}),
      } as Entity);

      // Water park entities (share parent's destination). Two upstream
      // patterns exist for their POI rows:
      //   (a) BUNDLED — POIs appear in the parent's /poi/park/{parentId}
      //       response keyed by the waterpark's parkId. Standalone
      //       /poi/park/{wpId} 404s. Examples: HHLA (911) under SFMM (906),
      //       HHNJ (925) under GADV (905).
      //   (b) STANDALONE — /poi/park/{wpId} returns the waterpark's POIs
      //       directly with HTTP 200, and the parent's response does NOT
      //       include them. Examples: HHAR (913) under SFOT (901), HHOKC
      //       (944) under SFFC (943).
      // Check the parent's response first (already in memory) and only
      // call the standalone endpoint when the parent has no entries —
      // avoids a guaranteed-404 HTTP request per bundled waterpark per
      // cache cycle. The park itself and its children are both placed from
      // these rows: a standalone water park can be a long way from the
      // theme park, so the parent's location is only the last resort.
      const waterParkPoi = new Map<number, SixFlagsPOI[]>();
      for (const wp of park.waterParks) {
        const wpTz = await this.getTimezoneForPark(wp.parkId, true);
        const bundledWpPoi = poiData.filter(poi => poi.parkId === wp.parkId);
        const wpPoi = bundledWpPoi.length > 0
          ? bundledWpPoi
          : await this.getWaterParkPOI(wp.parkId);
        waterParkPoi.set(wp.parkId, wpPoi);
        const wpLocation = waterParkLocationFromPOI(wpPoi, wp.parkId) ?? parkLocation;

        entities.push({
          id: `sixflags_park_${wp.code}`,
          name: wp.name,
          entityType: 'PARK',
          parentId: destinationId,
          destinationId,
          timezone: wpTz,
          ...(wpLocation ? {location: wpLocation} : {}),
        } as Entity);
      }

      // Emit main-park attractions/shows/restaurants from the POI data we
      // already fetched above for location calculation.
      if (Array.isArray(poiData)) {
        // Rides (venueId: 1)
        const rides = poiData.filter(poi => poi.venueId === RIDE_VENUE_ID && poi.parkId === park.parkId);
        entities.push(...this.mapPOIEntities(rides, mainParkId, destinationId, tz, 'ATTRACTION', parkLocation));

        // Shows (venueId: 2)
        const shows = poiData.filter(poi => poi.venueId === SHOW_VENUE_ID && poi.parkId === park.parkId);
        entities.push(...this.mapPOIEntities(shows, mainParkId, destinationId, tz, 'SHOW', parkLocation));

        // Haunt mazes (venueId: 3)
        const mazes = poiData.filter(poi => poi.venueId === MAZE_VENUE_ID && poi.parkId === park.parkId);
        entities.push(...this.mapMazeEntities(mazes, mainParkId, destinationId, tz, parkLocation));

        // Restaurants (venueId: 4)
        const restaurants = poiData.filter(poi => poi.venueId === RESTAURANT_VENUE_ID && poi.parkId === park.parkId);
        entities.push(...this.mapPOIEntities(restaurants, mainParkId, destinationId, tz, 'RESTAURANT', parkLocation));

        // Water-park children, from the rows collected above.
        for (const wp of park.waterParks) {
          const wpParkEntityId = `sixflags_park_${wp.code}`;
          const wpTz = await this.getTimezoneForPark(wp.parkId, true);

          const wpPoi = waterParkPoi.get(wp.parkId) ?? [];

          // Neither the theme park's list nor the water park's own endpoint
          // had rows for it, so the build is about to fail the per-park check.
          // The theme park's list is otherwise healthy and kept for a day; if
          // it was the one that dropped the water park's rows, keeping it
          // would fail every build until it expired. Drop it so the next
          // build asks again.
          if (wpPoi.length === 0) {
            CacheLib.clearMatching(this.constructor.name, {contains: `:getPOI:[${park.parkId}]`});
          }

          const wpLocation = waterParkLocationFromPOI(wpPoi, wp.parkId) ?? parkLocation;

          const wpRides = wpPoi.filter(poi => poi.venueId === RIDE_VENUE_ID);
          entities.push(...this.mapPOIEntities(wpRides, wpParkEntityId, destinationId, wpTz, 'ATTRACTION', wpLocation));

          const wpShows = wpPoi.filter(poi => poi.venueId === SHOW_VENUE_ID);
          entities.push(...this.mapPOIEntities(wpShows, wpParkEntityId, destinationId, wpTz, 'SHOW', wpLocation));

          const wpMazes = wpPoi.filter(poi => poi.venueId === MAZE_VENUE_ID);
          entities.push(...this.mapMazeEntities(wpMazes, wpParkEntityId, destinationId, wpTz, wpLocation));

          const wpRestaurants = wpPoi.filter(poi => poi.venueId === RESTAURANT_VENUE_ID);
          entities.push(...this.mapPOIEntities(wpRestaurants, wpParkEntityId, destinationId, wpTz, 'RESTAURANT', wpLocation));
        }
      }
    }

    return entities;
  }

  /**
   * Map POI data to Entity objects with location and name cleanup.
   */
  private mapPOIEntities(
    pois: SixFlagsPOI[],
    parkEntityId: string,
    destinationId: string,
    tz: string,
    entityType: Entity['entityType'],
    fallbackLocation: {latitude: number; longitude: number} | null,
  ): Entity[] {
    return this.mapEntities(pois, {
      idField: 'fimsId',
      nameField: (poi) => cleanHtmlName(poi.name),
      entityType,
      parentIdField: () => parkEntityId,
      destinationId,
      timezone: tz,
      locationFields: {
        lat: (poi: SixFlagsPOI) => {
          const coords = parseCoordinates(poi);
          return coords?.latitude;
        },
        lng: (poi: SixFlagsPOI) => {
          const coords = parseCoordinates(poi);
          return coords?.longitude;
        },
      },
      transform: (entity, poi) => {
        if (entityType === 'ATTRACTION') {
          (entity as any).attractionType = 'RIDE';
        }
        // A walk-through filed in the show venue is an attraction, not a show.
        const showVenueAttraction = entityType === 'SHOW'
          ? SHOW_VENUE_ATTRACTIONS.get(String(poi.fimsId))
          : undefined;
        if (showVenueAttraction) {
          entity.entityType = 'ATTRACTION';
          (entity as any).attractionType = showVenueAttraction;
        }
        // Fall back to the park's centroid when the POI didn't carry
        // coordinates. Shows and outdoor restaurants are the main offenders;
        // without this they'd have no location at all.
        if (!(entity as any).location && fallbackLocation) {
          (entity as any).location = fallbackLocation;
        }
        return entity;
      },
    });
  }

  /**
   * Map venue-3 POI rows to ATTRACTION entities.
   *
   * Separate from {@link mapPOIEntities} because venue 3 needs its own name
   * cleanup (season badges, padded whitespace) and because two kinds of
   * non-maze row live in the venue: the event entrance pin, which is dropped,
   * and character meet-and-greets, which are published as MEET_AND_GREET
   * rather than as a walk-through attraction.
   */
  private mapMazeEntities(
    pois: SixFlagsPOI[],
    parkEntityId: string,
    destinationId: string,
    tz: string,
    fallbackLocation: {latitude: number; longitude: number} | null,
  ): Entity[] {
    return this.mapEntities(pois, {
      idField: 'fimsId',
      nameField: (poi) => cleanMazeName(poi.name),
      entityType: 'ATTRACTION',
      parentIdField: () => parkEntityId,
      destinationId,
      timezone: tz,
      filter: (poi: SixFlagsPOI) => !isEventEntrancePin(cleanMazeName(poi.name)),
      locationFields: {
        lat: (poi: SixFlagsPOI) => parseCoordinates(poi)?.latitude,
        lng: (poi: SixFlagsPOI) => parseCoordinates(poi)?.longitude,
      },
      transform: (entity, poi) => {
        // A maze is a walk-through attraction with a standby queue, so it
        // rides under the same attractionType as everything else that posts
        // a wait time. This matches how Halloween Horror Nights houses are
        // already published from the Universal module.
        (entity as any).attractionType = isMeetAndGreet(cleanMazeName(poi.name))
          ? 'MEET_AND_GREET'
          : 'RIDE';

        // Roughly a third of maze rows ship (0, 0) — parseCoordinates
        // rejects the placeholder, so fall back to the park centroid the
        // same way shows and outdoor restaurants do.
        if (!(entity as any).location && fallbackLocation) {
          (entity as any).location = fallbackLocation;
        }
        return entity;
      },
    });
  }

  // ============================================================================
  // Live Data
  // ============================================================================

  /**
   * Every destination entity is polled separately, but they all share a single
   * SixFlags instance. Without dedup, each poll fires one concurrent
   * buildLiveData() call per destination, each assembling the same 1446-item
   * array. @reusable() coalesces the in-flight calls so only one runs per
   * burst; the next poll starts fresh.
   */
  @reusable()
  protected async buildLiveData(): Promise<LiveData[]> {
    const parks = await this.getParkData();
    const liveData: LiveData[] = [];
    const addedIds = new Set<string>(); // Track processed fimsId to prevent duplicates

    for (const park of parks) {
      // Process main park
      await this.buildParkLiveData(park.parkId, park.code, liveData, addedIds);

      // Process water parks
      for (const wp of park.waterParks) {
        await this.buildParkLiveData(wp.parkId, wp.code, liveData, addedIds);
      }
    }

    return liveData;
  }

  /**
   * Build live data for a single park (rides + shows).
   */
  private async buildParkLiveData(
    parkId: number,
    parkCode: string,
    liveData: LiveData[],
    addedIds: Set<string>,
  ): Promise<void> {
    const venueStatus = await this.getVenueStatus(parkId);
    if (venueStatus) await this.recordParkDateTime(parkId, parkCode, venueStatus.parkDateTime);
    if (!venueStatus?.venues) return;

    // A frozen snapshot is not a current observation: emitting it would
    // present an old reading as if it were taken just now, so the park is
    // withheld. Two exceptions, both so the guard can never blank a healthy
    // park:
    //  - The zone came from the fallback, not the park's coordinates. The
    //    stamp would be read in the wrong zone, and a Pacific park's fresh
    //    stamp would look three hours old.
    //  - Every ride reads "Not Scheduled" and the park's schedule does not
    //    say it is open now. A stale snapshot that only says the park is shut
    //    is how a seasonal park looks off-season. On a day the schedule says
    //    the park is open, the same shape is a snapshot frozen on a closed
    //    day, and publishing it would show an open park as closed all day.
    const {tz, fromCoords} = await this.resolveTimezoneForPark(parkId);
    if (fromCoords) {
      this.warnIfUnparseableStamp(parkId, venueStatus.parkDateTime);
      if (isFrozenSnapshot(venueStatus.parkDateTime, tz)
        && (!isAllNotScheduled(venueStatus.venues) || await this.scheduleSaysOpen(parkId, tz))) {
        // Withheld either way. The warning is for a frozen park that is open
        // or about to be. A park whose hours list it shut for the coming
        // week gets one info line per stamp instead: an off-season feed that
        // stopped refreshing is expected, and withholding it hides nothing.
        const stamp = String(venueStatus.parkDateTime);
        if (await this.scheduleShowsClosedAhead(parkId, tz)) {
          if (this.quietFrozenStamps.get(parkId) !== stamp) {
            this.quietFrozenStamps.set(parkId, stamp);
            console.info(`[SixFlags] park ${parkId} venue-status has not refreshed since "${stamp}" and its hours list it closed for the next ${FROZEN_QUIET_CLOSED_DAYS} days, withholding live data`);
          }
        } else {
          this.quietFrozenStamps.delete(parkId);
          console.warn(`[SixFlags] park ${parkId} venue-status is frozen at "${stamp}", withholding live data`);
        }
        return;
      }
    }

    // Build venue status lookup
    const statusMap = new Map<string, string>();
    for (const venue of venueStatus.venues) {
      if (venue.details) {
        for (const detail of venue.details) {
          statusMap.set(detail.fimsId, detail.status || '');
        }
      }
    }

    // Fetch wait times (may be null for some parks)
    const fetchedWaitTimes = await this.getWaitTimes(parkId);
    // Venue-status is the authority for status; a frozen wait-times feed
    // alone only loses the waits, so drop it rather than the whole park.
    const waitTimesData = fetchedWaitTimes && fromCoords && isFrozenSnapshot(fetchedWaitTimes.parkDateTime, tz)
      ? null
      : fetchedWaitTimes;
    const waitTimesMap = new Map<string, {regularWaittime?: {waitTime: number}; isFastLane?: boolean; fastlaneWaittime?: {waitTime: number}}>();
    if (waitTimesData?.venues) {
      for (const venue of waitTimesData.venues) {
        if (venue.details) {
          for (const detail of venue.details) {
            waitTimesMap.set(detail.fimsId, detail);
          }
        }
      }
    }

    // Process rides (venueId: 1) and haunt mazes (venueId: 3) from the union
    // of venue-status and wait-times.
    //
    // Mazes queue and post a standby wait exactly the way a ride does, and
    // the union matters more for them than it does for rides: on a day
    // before the haunt season opens several parks publish maze waits with no
    // maze roster in venue-status at all (Kings Island 0/7, Discovery
    // Kingdom 0/5, observed 2026-09-16), so enumerating venue-status alone
    // would drop every maze at those parks.
    //
    // Venue-status is the ride roster, but the vendor sometimes publishes a
    // live wait for a ride it has dropped from that roster. Enumerating
    // venue-status alone silently discards the wait even though we already
    // fetched it, so the ride goes missing from live output entirely and the
    // downstream store, which only stamps a record when we emit one, keeps
    // serving whatever it last stored.
    //
    // Confirmed at Canada's Wonderland (park 40) on 2026-07-23: "The
    // Daredeviler" (RIDE-040-00072) was serving a 60 minute standby wait in
    // /wait-times, was absent from /venue-status (79 rides) and absent from
    // /poi, and themeparks.wiki had been serving a CLOSED record frozen since
    // 2026-04-20 while the ride was physically operating.
    //
    // Rides genuinely removed from a park (Time Warp, Speed City Raceway) are
    // absent from wait-times too, so the union only recovers rides the vendor
    // is still publishing live data for. Wait-times-only rides carry no status
    // string; mapStatus('') falls back to the wait time, which is exactly the
    // signal we have for them.
    const venueStatusRides = venueStatus.venues
      .filter(v => QUEUEING_VENUE_IDS.includes(v.venueId))
      .flatMap(v => v.details ?? []);
    const rosteredIds = new Set(venueStatusRides.map(r => r.fimsId));
    const waitTimesOnlyRides = (waitTimesData?.venues ?? [])
      .filter(v => QUEUEING_VENUE_IDS.includes(v.venueId))
      .flatMap(v => v.details ?? [])
      .filter(d => d.fimsId && !rosteredIds.has(d.fimsId))
      .map(d => ({fimsId: d.fimsId, status: ''}));
    const rideEntries = [...venueStatusRides, ...waitTimesOnlyRides];

    // The vendor leaves the last posted wait in place when the park shuts and
    // clears it at about 06:00 the next morning. A ride with a status closes
    // on that status; one without has only the wait, so it would read as open
    // all night. Observed at Kings Island on 2026-12-30 and 2026-12-31.
    // Asked at most once per park, and only when such a ride posts a wait.
    let sessionEnded: Promise<boolean> | undefined;
    const isLeftoverWait = async (): Promise<boolean> => {
      if (!fromCoords) return false;
      sessionEnded ??= this.scheduleSaysSessionEnded(parkId, tz);
      return sessionEnded;
    };

    // Venue-status can read "Opened" on a day the park never opens: rides turn
    // on at the usual opening time and stay on. Observed at Knott's Berry Farm
    // on 2027-01-01, shut for weather, with 36 rides "Opened" and every wait
    // 0. The hours feed listed the day `isParkClosed`.
    //
    // The hours can be wrong or late, so one posted wait anywhere in the park
    // outranks them. Most open parks post one within the first hour; a quiet
    // winter day at Canada's Wonderland can go without any. On the closed days
    // checked where rides read "Opened", none was ever posted.
    let closedToday: Promise<boolean> | undefined;
    const isClosedToday = async (): Promise<boolean> => {
      if (!fromCoords) return false;
      closedToday ??= this.scheduleListsClosedToday(parkId, tz);
      return closedToday;
    };

    const rideRows: LiveData[] = [];
    if (rideEntries.length > 0) {
      for (const ride of rideEntries) {
        if (addedIds.has(ride.fimsId)) continue;
        addedIds.add(ride.fimsId);

        const waitInfo = waitTimesMap.get(ride.fimsId);
        let waitTime: number | null = null;

        if (waitInfo?.regularWaittime?.waitTime != null) {
          const wt = Number(waitInfo.regularWaittime.waitTime);
          if (Number.isFinite(wt)) waitTime = wt;
        }

        const venueStatusStr = ride.status || '';
        if (venueStatusStr === '' && waitTime !== null && waitTime > 0 && await isLeftoverWait()) {
          waitTime = null;
        }
        const status = this.mapStatus(venueStatusStr, waitTime);

        // Null out wait time if not operating
        if (status !== 'OPERATING') {
          waitTime = null;
        }

        const ld: LiveData = {
          id: ride.fimsId,
          status,
        } as LiveData;

        ld.queue = {
          STANDBY: {waitTime: waitTime ?? undefined},
        };

        // Add Fast Lane (paid standby) if available
        if (status === 'OPERATING' && waitInfo?.isFastLane && waitInfo.fastlaneWaittime?.waitTime != null) {
          const flWait = Number(waitInfo.fastlaneWaittime.waitTime);
          if (Number.isFinite(flWait) && flWait > 0) {
            ld.queue!.PAID_STANDBY = {waitTime: flWait};
          }
        }

        rideRows.push(ld);
      }
    }

    const postsWait = rideRows.some(r =>
      (r.queue?.STANDBY?.waitTime ?? 0) > 0 || (r.queue?.PAID_STANDBY?.waitTime ?? 0) > 0);
    if (!postsWait && rideRows.some(r => r.status !== 'CLOSED') && await isClosedToday()) {
      for (const row of rideRows) {
        row.status = 'CLOSED';
        row.queue = {STANDBY: {waitTime: undefined}};
      }
    }
    liveData.push(...rideRows);

    // Process shows (venueId: 2) from venue status
    const showsVenue = venueStatus.venues.find(v => v.venueId === SHOW_VENUE_ID);
    if (showsVenue?.details) {
      const showtimes = await this.getShowStartTimes(parkId, tz);

      for (const show of showsVenue.details) {
        if (addedIds.has(show.fimsId)) continue;
        addedIds.add(show.fimsId);

        let status = this.mapShowStatus(show.status);
        if (status !== 'CLOSED' && !postsWait && await isClosedToday()) status = 'CLOSED';
        let starts = status === 'CLOSED' ? undefined : showtimes.all.get(show.fimsId);

        // The row reads the new day. A performance carried from last night's
        // listing is on stage or still ahead, and "Not Scheduled" for the new
        // day does not take it off. It publishes only those performances: the
        // row is still the word on what today's own listing holds.
        if (status === 'CLOSED' && showtimes.carriedRunning.has(show.fimsId)) {
          status = 'OPERATING';
          starts = showtimes.carried.get(show.fimsId);
        }

        const ld: LiveData = {
          id: show.fimsId,
          status,
        } as LiveData;

        // A show the feed reads "Not Scheduled" publishes no performances,
        // whatever the operating-hours feed still lists for it. A temp-closed
        // one keeps its listing: the schedule stands and DOWN is the signal.
        if (starts?.length) {
          (ld as any).showtimes = starts.map(startTime => ({
            startTime,
            endTime: formatInTimezone(addMinutes(new Date(startTime), DEFAULT_SHOW_DURATION_MINUTES), tz, 'iso'),
            type: 'Performance Time',
          }));
        }

        liveData.push(ld);
      }
    }
  }

  /**
   * Show start times for the park-local day, by show id, in chronological
   * order.
   *
   * The id is the operating-hours `extLocationID`, which is the `fimsId` of
   * the POI and venue-status rows. Reads today's listing, plus the tail of
   * yesterday's: a show listed after midnight on a night that began
   * yesterday is today's performance, and without it a 12:30 AM show would
   * vanish from the list at midnight, half an hour before it starts.
   * Today's own listing is asked for as a single day because the month query
   * leaves today out.
   *
   * `carried` holds only the performances that came from yesterday's
   * listing, and `carriedRunning` the shows among them with one that has not
   * ended. A performance ends when its published end time passes: its start
   * plus DEFAULT_SHOW_DURATION_MINUTES, the same length every showtime is
   * published with, so a show leaves the set at the moment its own end time
   * says it is over.
   */
  private async getShowStartTimes(parkId: number, tz: string, now: Date = new Date()): Promise<{
    all: Map<string, string[]>;
    carried: Map<string, string[]>;
    carriedRunning: Set<string>;
  }> {
    const dayEntry = async (day: {key: string; label: string}) =>
      (await this.getOperatingHours(parkId, day.key))?.dates?.find(d => d.date === day.label);

    const today: Array<{id: string; startTime: string}> = [];
    const todayEntry = await dayEntry(parkLocalDay(now, tz));
    if (todayEntry) today.push(...showStartTimes(todayEntry, tz));
    const carried: Array<{id: string; startTime: string}> = [];
    const yesterdayEntry = await dayEntry(parkLocalDay(now, tz, -1));
    if (yesterdayEntry) carried.push(...showStartTimes(yesterdayEntry, tz).filter(s => s.carried));

    // Two listings can place the same performance at the same instant.
    const byShow = (starts: Array<{id: string; startTime: string}>) => {
      const grouped = new Map<string, string[]>();
      for (const {id, startTime} of [...starts].sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime))) {
        const times = grouped.get(id) ?? [];
        if (!times.includes(startTime)) times.push(startTime);
        grouped.set(id, times);
      }
      return grouped;
    };

    const duration = DEFAULT_SHOW_DURATION_MINUTES * 60 * 1000;
    return {
      all: byShow([...today, ...carried]),
      carried: byShow(carried),
      carriedRunning: new Set(
        carried.filter(s => now.getTime() < Date.parse(s.startTime) + duration).map(s => s.id),
      ),
    };
  }

  // ============================================================================
  // Schedules
  // ============================================================================

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const parks = await this.getParkData();
    const schedules: EntitySchedule[] = [];

    const now = new Date();

    for (const park of parks) {
      const tz = await this.getTimezoneForPark(park.parkId);
      const parkEntityId = `sixflags_park_${park.code}`;
      const parkSchedule = await this.buildParkSchedule(park.parkId, tz, scheduleMonths(now, tz));

      schedules.push({
        id: parkEntityId,
        schedule: parkSchedule,
      } as EntitySchedule);

      // Water park schedules
      for (const wp of park.waterParks) {
        const wpTz = await this.getTimezoneForPark(wp.parkId);
        const wpEntityId = `sixflags_park_${wp.code}`;
        const wpSchedule = await this.buildParkSchedule(wp.parkId, wpTz, scheduleMonths(now, wpTz));

        schedules.push({
          id: wpEntityId,
          schedule: wpSchedule,
        } as EntitySchedule);
      }
    }

    return schedules;
  }

  /**
   * Build schedule entries for a single park across multiple months.
   */
  private async buildParkSchedule(
    parkId: number,
    tz: string,
    months: string[],
  ): Promise<ScheduleEntry[]> {
    const scheduleEntries: ScheduleEntry[] = [];

    for (const month of months) {
      const hoursData = await this.getOperatingHoursForMonth(parkId, month, tz);
      if (!hoursData?.dates) continue;

      for (const dateObj of hoursData.dates) {
        const windows = parkWindowsForDate(dateObj);
        const publicWindow = envelopeOf(windows.open);
        const buyoutWindow = envelopeOf(windows.buyout);
        // The park's open for the haunt's maze filter is the earliest gate
        // time on the day, buyout or not, as it was before the two were split.
        const parkWindow = envelopeOf([...windows.open, ...windows.buyout]);
        if (!parkWindow) continue;
        const earliestOpen = parkWindow.open;

        // Parse date from MM/DD/YYYY format
        const dateParts = dateObj.date.split('/');
        if (dateParts.length !== 3) continue;
        const dateStr = `${dateParts[2]}-${dateParts[0]}-${dateParts[1]}`;

        // Park hours cross midnight too, not just the haunt window. Cedar
        // Point runs 11:00-00:00 on HalloWeekends dates and Six Flags Mexico
        // does it year-round. Anchoring the close on the same calendar date
        // emitted a window that ended before it began — 151 of 866 rows
        // across 11 parks on 2026-09-17.
        const entryFor = (type: 'OPERATING' | 'PRIVATE_EVENT', w: {open: string; close: string}): ScheduleEntry => ({
          date: dateStr,
          type,
          openingTime: constructDateTime(dateStr, w.open, tz),
          closingTime: closeTimeCrossesMidnight(w.open, w.close)
            ? constructDateTime(shiftDateString(dateStr, 1), w.close, tz)
            : constructDateTime(dateStr, w.close, tz),
        } as ScheduleEntry);

        if (publicWindow) scheduleEntries.push(entryFor('OPERATING', publicWindow));
        // A buyout window is the park running for one group. Published as
        // OPERATING it read as open to everyone.
        if (buyoutWindow) scheduleEntries.push(entryFor('PRIVATE_EVENT', buyoutWindow));

        const hauntWindow = hauntWindowForDate(dateObj, earliestOpen);
        if (hauntWindow) {
          scheduleEntries.push({
            date: dateStr,
            type: 'TICKETED_EVENT',
            description: hauntWindow.description,
            openingTime: constructDateTime(dateStr, hauntWindow.open, tz),
            // Haunt nights routinely run past midnight — Knott's Scary Farm
            // closes at 02:00 and Cedar Point's mazes at 00:00. Anchoring the
            // close on the same calendar date would emit a window that ends
            // seven hours before it starts.
            closingTime: closeTimeCrossesMidnight(hauntWindow.open, hauntWindow.close)
              ? constructDateTime(shiftDateString(dateStr, 1), hauntWindow.close, tz)
              : constructDateTime(dateStr, hauntWindow.close, tz),
          });
        }
      }
    }

    return scheduleEntries;
  }
}
