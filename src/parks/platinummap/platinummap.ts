/**
 * Nagashima Spa Land, Tokyo Joypolis and Shima Spain Village on the Platinum
 * Map feed.
 *
 * The parks publish their waits on one digital-map platform. Three requests
 * serve a park:
 *
 * - a wait feed: one row per spot that reports anything, with a wait number,
 *   the time it was stamped, and flags for a ride the park has paused or
 *   closed. The flags are the park's own closure list: on 2026-12-15 the five
 *   rides flagged closed were the five on the long-term closure list of its
 *   site;
 * - a per-spot request: the spot's name, its place, the map's categories for
 *   it, and the label it shows. A spot is a ride when one of those is a
 *   category the park files its rides under;
 * - the park's hours: a monthly calendar, or a page that states today's, or,
 *   for Shima Spain Village, a calendar of one page per month whose strip names
 *   the page of each month it lists.
 *
 * Nagashima Spa Land also publishes, on its status page, the one ride it
 * closes each day for routine maintenance, sometimes only until a stated
 * time. The map shows nothing on that ride, so the page is read too (see
 * nagashimaClosures).
 *
 * What each park's map makes of a row differs, so the feed is read each way:
 *
 * - Nagashima Spa Land (`kind`) draws a wait only on a row of the
 *   waiting-time kind (`statusType` 2) that the park is showing. The map's own
 *   code names the kinds: 1 a crowd label, 2 a waiting time. A row with 0
 *   takes the kind set on the spot. Its other rides show a label instead
 *   ("under inspection", "suspended", "opens at 11:00", a crowd level), read
 *   from the ride's own record in the park's own label sets
 *   (NAGASHIMA_CROWD_TABLE). A ride with neither a flag nor a current label
 *   is running as usual, whatever the age of its row;
 * - Tokyo Joypolis (`stamp`) prints the number of every row the park is still
 *   stamping as the attraction's wait, whatever kind the row says, and prints
 *   a row it has stopped stamping in words instead (a next start time, out of
 *   operation). The feed does not carry the words.
 *
 * Shima Spain Village is read as Nagashima Spa Land is, with two differences.
 * No label is read there: its attractions show a waiting time, but for a few
 * walk-throughs whose status has no kind. And a wait the park has hidden is a
 * ride running with no wait, not a closed one, because the park flags the
 * attractions it closes.
 *
 * The rows outlive the day. Hours after the park shut, rides still show the
 * wait they were last stamped with, and "0 minute" rows linger for weeks.
 * Outside published hours every ride is closed. Under the `kind` reading a
 * wait counts inside the hours only when it was stamped that day. Where no
 * hours are published, and always under the `stamp` reading, a row counts
 * only while its stamp is recent.
 *
 * A spot is known only through the wait feed: a ride the feed never lists has
 * no entity here.
 */
import {Destination, DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {destinationController} from '../../destinationRegistry.js';
import {AttractionTypeEnum, ScheduleTypeEnum, type Entity, type EntitySchedule, type LiveData} from '@themeparks/typelib';
import {addDays, constructDateTime, formatDate, formatInTimezone} from '../../datetime.js';
import {feedKeepSeconds} from '../../feedPace.js';

// ── Types ───────────────────────────────────────────────────────

/** One row of a park's wait feed. */
export type PlatinumWaitRow = {
  spotId?: number | null;
  /** The kind of status the spot shows: 1 a crowd label, 2 a waiting time, 0 the spot's own setting. */
  statusType?: number | null;
  /** The wait in minutes. */
  waitingTime?: number | null;
  /** 0 is a number of minutes, 1 "at most" (the map writes 以下), 2 "at least" (以上). */
  waitingTimeType?: number | null;
  /** Whether the park is showing the wait. */
  waitingTimeVisible?: boolean | null;
  isTemporallyClosed?: boolean | null;
  isTemporallyPaused?: boolean | null;
  /**
   * When the park last stamped the row, as an ISO string in UTC. Null for a
   * row that has shown no wait since the park reset the feed. A row the park
   * has stopped stamping keeps its last one.
   */
  waitingTimeUpdatedAt?: string | null;
};

/** What a park shows on a ride in place of a wait. */
export type PlatinumCrowdItem = {
  id?: number | null;
  /** The label set the value is read in; 0 is the map's default set. */
  configId?: number | null;
  /** The label's value in its set; 0 is no label. */
  crowdStatus?: number | null;
  crowdStatusVisible?: boolean | null;
  /** When the park last set the label, as an ISO string in UTC. */
  crowdStatusUpdatedAt?: string | null;
  isTemporallyClosed?: boolean | null;
  isTemporallyPaused?: boolean | null;
};

/** One spot of the map, as the per-spot request states it (the fields read here). */
export type PlatinumSpot = {
  id: number;
  title: string;
  lat?: number | null;
  lng?: number | null;
  categories?: string[] | null;
  /** The kind of status the spot shows when its row does not say: 1 a crowd label, 2 a waiting time, 0 neither. */
  statusKind?: number | null;
  /** The label the ride can show, where the map lets it show one. */
  label?: PlatinumCrowdItem;
};

/** What a label means for the ride, per label value. */
export type PlatinumCrowdSet = {
  /** How long the map shows a label, in hours; 0 is no limit. */
  validHours: number;
  statuses: Record<number, 'OPERATING' | 'DOWN' | 'CLOSED'>;
};

/** A park's label sets by `configId`. Key 0 is the map's default set. */
export type PlatinumCrowdTable = Record<number, PlatinumCrowdSet>;

/** How a park's map turns a row of the wait feed into a wait. */
export type PlatinumWaitDisplay = 'kind' | 'stamp';

/** Whether the park is inside its published hours right now. `unknown` is no hours for today. */
export type PlatinumWindow = 'open' | 'closed' | 'unknown';

type ScheduleEntry = EntitySchedule['schedule'][number];

// ── Pure helpers (exported for tests) ──────────────────────────

function isObject(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** The rows of a wait feed. Anything that is not a list is no rows. */
export function platinumWaitRows(body: unknown): PlatinumWaitRow[] {
  return Array.isArray(body) ? (body.filter(isObject) as PlatinumWaitRow[]) : [];
}

/** The rows by spot, the first of a spot standing where the feed repeats one. */
function rowsById(rows: PlatinumWaitRow[]): Map<number, PlatinumWaitRow> {
  const byId = new Map<number, PlatinumWaitRow>();
  for (const row of rows) {
    if (typeof row.spotId === 'number' && !byId.has(row.spotId)) byId.set(row.spotId, row);
  }
  return byId;
}

/**
 * A spot as the per-spot request states it, or null when the answer is not
 * that spot.
 *
 * A record holds a label only where the map lets the spot show one
 * (`useCrowdStatus`). The other records carry a `crowdStatus` as well, set
 * with the ride's wait (0 while it runs, 4 when the park closes it), and the
 * map shows nothing of it. A label of 0 is no label.
 */
export function platinumSpot(body: unknown, id: number): PlatinumSpot | null {
  const spot = isObject(body) ? body.spot : undefined;
  if (!isObject(spot) || spot.id !== id || typeof spot.title !== 'string') return null;
  const lat = typeof spot.lat === 'number' && Number.isFinite(spot.lat) ? spot.lat : null;
  const lng = typeof spot.lng === 'number' && Number.isFinite(spot.lng) ? spot.lng : null;
  const number = (value: unknown) => (typeof value === 'number' ? value : null);
  const out: PlatinumSpot = {
    id,
    title: spot.title,
    lat,
    lng,
    categories: Array.isArray(spot.categories) ? spot.categories.filter((c: unknown) => typeof c === 'string') : [],
    statusKind: number(spot.spotOperationalStatusType),
  };
  if (spot.useCrowdStatus) {
    const value = number(spot.crowdStatus);
    out.label = {
      id,
      configId: number(spot.crowdStatusConfigId),
      crowdStatus: value,
      crowdStatusVisible: value !== null && value !== 0,
      crowdStatusUpdatedAt: typeof spot.crowdStatusUpdatedAt === 'string' ? spot.crowdStatusUpdatedAt : null,
    };
  }
  return out;
}

/**
 * The name a ride goes by. Nagashima Spa Land marks the rides that sell
 * priority tickets with a leading star, which is not part of their name.
 */
export function platinumRideTitle(title: unknown): string {
  if (typeof title !== 'string') return '';
  const cleaned = title.replace(/^[★☆\s]+/, '').trim();
  return cleaned || title.trim();
}

/**
 * The spots that are rides: those carrying one of the park's ride categories,
 * matched as the map spells them. In title order, so the list does not move
 * with the feed.
 *
 * With `needStatus`, a spot must also say how its status is shown, as a wait
 * or as a label. That is for a park whose every running ride says one or the
 * other: there, a ride-category spot that says neither is not a ride yet, but
 * the announcement of one, and it becomes a ride when the park gives it a
 * status.
 */
export function platinumRides(
  spots: PlatinumSpot[],
  rideCategories: string[],
  options: {needStatus?: boolean} = {},
): PlatinumSpot[] {
  const seen = new Set<number>();
  return spots
    .filter((spot) => {
      if (!isObject(spot) || typeof spot.id !== 'number' || !Number.isFinite(spot.id)) return false;
      if (typeof spot.title !== 'string' || !spot.title.trim()) return false;
      if (!(spot.categories ?? []).some((category) => rideCategories.includes(category))) return false;
      if (options.needStatus && spot.statusKind !== PLATINUM_KIND_CROWD && spot.statusKind !== PLATINUM_KIND_WAIT) return false;
      if (seen.has(spot.id)) return false;
      seen.add(spot.id);
      return true;
    })
    .sort((a, b) => platinumRideTitle(a.title).localeCompare(platinumRideTitle(b.title), 'en'));
}

/** A wait in whole minutes, or null when the value is not one. */
export function platinumMinutes(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
}

/**
 * The kinds of status a spot shows, as the map's own code names them
 * (`{CrowdStatus: 1, WaitingTime: 2}` in its bundle). Only a waiting-time
 * spot has its number drawn as a wait; a crowd-status spot shows a label from
 * its own record, and its row's number is not shown at all.
 */
export const PLATINUM_KIND_CROWD = 1;
export const PLATINUM_KIND_WAIT = 2;

/** A row's kind: its own `statusType`, or the spot's setting where the row has 0, as the map reads it. */
export function platinumRowKind(row: PlatinumWaitRow, spot: PlatinumSpot): number {
  const own = typeof row.statusType === 'number' ? row.statusType : 0;
  if (own) return own;
  return typeof spot.statusKind === 'number' ? spot.statusKind : 0;
}

/** How far a stamp may run ahead of our clock and still be the park's clock, not a reading from the future. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Whether a row is a reading for now rather than one the feed kept.
 *
 * The feed keeps rows for weeks: after a shut day it still shows paused rides
 * and "0 minute" waits stamped days or weeks ago, and inside the hours those
 * look exactly like live ones. So a row always has to carry a stamp:
 *
 * - outside the park's hours, no row is current;
 * - inside them, a row is current when it was stamped on today's date in the
 *   park. Not within `staleMinutes`: a ride whose status holds all day keeps
 *   its morning stamp (a priority-ticket row stamped 09:29 was still in the
 *   feed, unchanged, at the close);
 * - where the hours are unknown, a row is current only while its stamp is
 *   within `staleMinutes`.
 */
function platinumRowIsCurrent(
  row: PlatinumWaitRow,
  window: PlatinumWindow,
  now: Date,
  staleMs: number,
  timezone: string,
): boolean {
  if (window === 'closed') return false;
  const stamp = Date.parse(String(row.waitingTimeUpdatedAt ?? ''));
  if (!Number.isFinite(stamp)) return false;
  const age = now.getTime() - stamp;
  if (age < -CLOCK_SKEW_MS) return false;
  if (window === 'open') return formatDate(new Date(stamp), timezone) === formatDate(now, timezone);
  return age <= staleMs;
}

/**
 * What a crowd-status label says about a ride right now, or null when it says
 * nothing.
 *
 * The label counts only while the park is not shut, when it was set on
 * today's date in the park, and within its set's `validHours` (the map stops
 * showing it after that). A label outlives its day: "suspended" set on 23
 * November was still on its ride on 14 December. A closed or paused flag wins
 * over the label. A label the table does not know, and value 0 (no label),
 * say nothing.
 */
export function platinumCrowdStatus(
  item: PlatinumCrowdItem,
  table: PlatinumCrowdTable,
  window: PlatinumWindow,
  now: Date,
  timezone: string,
): 'OPERATING' | 'DOWN' | 'CLOSED' | null {
  if (window === 'closed') return null;
  const set = table[typeof item.configId === 'number' ? item.configId : 0] ?? table[0];
  if (!set) return null;
  const stamp = Date.parse(String(item.crowdStatusUpdatedAt ?? ''));
  if (!Number.isFinite(stamp)) return null;
  const age = now.getTime() - stamp;
  if (age < -CLOCK_SKEW_MS) return null;
  if (formatDate(new Date(stamp), timezone) !== formatDate(now, timezone)) return null;
  if (set.validHours > 0 && age > set.validHours * 3_600_000) return null;
  if (item.isTemporallyClosed) return 'CLOSED';
  if (item.isTemporallyPaused) return 'DOWN';
  if (!item.crowdStatusVisible) return null;
  return set.statuses[Number(item.crowdStatus)] ?? null;
}

/**
 * The labels to read for a park's rides.
 *
 * Only a ride whose row is not a waiting time can be showing a label, so only
 * those are read, each from its own record. The flags of the ride's row
 * travel with its label, since the record does not carry them. A record that
 * cannot be read, or that holds no label, gives none.
 */
export async function platinumLabels(
  rides: PlatinumSpot[],
  rows: PlatinumWaitRow[],
  readSpot: (id: number) => Promise<PlatinumSpot | null>,
): Promise<PlatinumCrowdItem[]> {
  const byId = rowsById(rows);
  const ids = rides
    .filter((ride) => {
      const row = byId.get(ride.id);
      return !!row && platinumRowKind(row, ride) !== PLATINUM_KIND_WAIT;
    })
    .map((ride) => ride.id);
  const spots = await Promise.all(ids.map((id) => readSpot(id)));
  const out: PlatinumCrowdItem[] = [];
  spots.forEach((spot, i) => {
    if (!spot?.label) return;
    const row = byId.get(ids[i])!;
    out.push({
      ...spot.label,
      isTemporallyClosed: row.isTemporallyClosed ?? false,
      isTemporallyPaused: row.isTemporallyPaused ?? false,
    });
  });
  return out;
}

/**
 * Live data for a park's rides.
 *
 * Outside the park's hours every listed ride is CLOSED. A ride the feed does
 * not list gets no entry.
 *
 * Under the `kind` reading, inside the hours or with none to judge by:
 *
 * - a ride the park has flagged is read from the flag: closed is CLOSED,
 *   paused is DOWN. Inside the hours the flag stands whatever the age of its
 *   row; with no hours to judge by, only while the row is current;
 * - a crowd-status ride (kind 1) with a current label takes its status from
 *   the label (see platinumCrowdStatus);
 * - a visible wait on a current waiting-time row (kind 2) is OPERATING with
 *   its number, "at most 15" and "15 or more" published as 15. A current
 *   waiting-time row with no number to show is CLOSED, unless
 *   `hiddenWaitRuns` is set: then, inside the hours, one whose wait the park
 *   has hidden is OPERATING with no wait;
 * - a ride the park's own calendar closes right now (`closed`, see
 *   platinumClosedRides) and that shows nothing of the above is CLOSED. On
 *   2026-12-16 the calendar closed Space Shot for the day, and the map showed
 *   neither a flag nor a label on it;
 * - inside the hours, any other ride is OPERATING with no wait. The park's
 *   map shows nothing on it. On 2026-12-15 every ride the park had closed
 *   carried a flag or a label, and the rest were running as usual, among them
 *   20 whose rows it had not stamped for days. It is published rather than
 *   left out: a store only upserts, so a ride left out keeps the status it
 *   last had, which after the nightly close is CLOSED;
 * - with no hours to judge by, such a ride is read from its row: OPERATING
 *   while its stamp is recent, CLOSED once it is not;
 * - a row with no kind at all gets no entry. It is how Nagashima Spa Land
 *   lists a ride it has announced for a later year. With `hiddenWaitRuns` set
 *   it is instead, inside the hours, OPERATING with no wait: Shima Spain
 *   Village lists an exhibition that way all day.
 *
 * Under the `stamp` reading:
 *
 * - a row the park is still stamping is the ride's wait, whatever its kind:
 *   OPERATING with its number, "0" included. The stamp is judged on its own
 *   age, not on the day, because Tokyo Joypolis resets its rows to 0 and
 *   stamps them for more than an hour before it opens;
 * - a row with no stamp, or one the park has stopped stamping, is CLOSED. The
 *   park's map prints it in words (a next start time, reception closed, out
 *   of operation), which the feed does not carry. A row that has stopped
 *   being stamped keeps its last wait, so that reading lasts until the stamp
 *   is `staleMinutes` old;
 * - the flags are read as under the other reading.
 */
export function platinumLiveData(
  rides: PlatinumSpot[],
  rows: PlatinumWaitRow[],
  window: PlatinumWindow,
  now: Date,
  staleMinutes = 60,
  timezone = 'Asia/Tokyo',
  crowd: {items: PlatinumCrowdItem[]; table: PlatinumCrowdTable} = {items: [], table: {}},
  display: PlatinumWaitDisplay = 'kind',
  closed: ReadonlySet<number> = new Set(),
  hiddenWaitRuns = false,
): LiveData[] {
  const byId = rowsById(rows);
  const crowdById = new Map<number, PlatinumCrowdItem>();
  for (const item of crowd.items) {
    if (typeof item.id === 'number' && !crowdById.has(item.id)) crowdById.set(item.id, item);
  }
  const staleMs = Math.max(0, Number(staleMinutes) || 0) * 60_000;

  const out: LiveData[] = [];
  for (const ride of rides) {
    const row = byId.get(ride.id);
    if (!row) continue;
    const id = String(ride.id);

    if (window === 'closed') {
      out.push({id, status: 'CLOSED'} as LiveData);
      continue;
    }

    const kind = platinumRowKind(row, ride);
    const waitTime = platinumMinutes(row.waitingTime);
    const current = platinumRowIsCurrent(row, window, now, staleMs, timezone);
    // Inside the hours a flag stands however old the row is: the park leaves it on a ride until it re-opens that ride.
    const speaks = current || window === 'open';

    if (display === 'stamp') {
      // Judged on the stamp's age alone, not on the day: a row the park stops stamping at 17:20 must not hold its last wait until the close.
      const stamped = platinumRowIsCurrent(row, 'unknown', now, staleMs, timezone);
      if (stamped && row.isTemporallyClosed) {
        out.push({id, status: 'CLOSED'} as LiveData);
      } else if (stamped && row.isTemporallyPaused) {
        out.push({id, status: 'DOWN'} as LiveData);
      } else if (stamped && waitTime !== null) {
        out.push({id, status: 'OPERATING', queue: {STANDBY: {waitTime}}} as LiveData);
      } else {
        out.push({id, status: 'CLOSED'} as LiveData);
      }
      continue;
    }

    if (speaks && row.isTemporallyClosed) {
      out.push({id, status: 'CLOSED'} as LiveData);
      continue;
    }
    if (speaks && row.isTemporallyPaused) {
      out.push({id, status: 'DOWN'} as LiveData);
      continue;
    }
    if (!speaks) {
      out.push({id, status: 'CLOSED'} as LiveData);
      continue;
    }
    if (kind !== PLATINUM_KIND_WAIT) {
      const item = crowdById.get(ride.id);
      const status = item ? platinumCrowdStatus(item, crowd.table, window, now, timezone) : null;
      if (status) {
        out.push({id, status} as LiveData);
      } else if (kind === PLATINUM_KIND_CROWD || (hiddenWaitRuns && window === 'open')) {
        // Left out, a ride with no kind would keep the CLOSED it was given overnight.
        out.push({id, status: closed.has(ride.id) ? 'CLOSED' : 'OPERATING'} as LiveData);
      }
      continue;
    }
    if (current && row.waitingTimeVisible && waitTime !== null) {
      out.push({id, status: 'OPERATING', queue: {STANDBY: {waitTime}}} as LiveData);
    } else if (hiddenWaitRuns && window === 'open' && !row.waitingTimeVisible && !closed.has(ride.id)) {
      out.push({id, status: 'OPERATING'} as LiveData);
    } else {
      out.push({id, status: current || closed.has(ride.id) ? 'CLOSED' : 'OPERATING'} as LiveData);
    }
  }
  return out;
}

/** A ride a park's calendar closes on a day: by the name the calendar uses, and until when, if only until a time. */
export type PlatinumClosure = {
  name: string;
  /** Local time the ride opens, as HH:MM. `null`: closed all day. */
  until: string | null;
};

/**
 * Today's entry in Nagashima Spa Land's calendar of routine closures (定期運休情報).
 *
 * The status page has a table per month, this one and the next, headed
 * "12月 / December", with a row per day: the day ("16日") and the rides the
 * park closes that day, or "-" for none. A ride closed only until a time
 * carries it in brackets: "白鯨(10:30~運行予定）", running from 10:30, or
 * "スチールドラゴン2000(午後から運行予定)", running from the afternoon, read as
 * 12:00. A bracket with no time in it closes the ride all day.
 *
 * Only the table of today's month is read, so the year is never needed: the
 * page lists two months and drops the old one. A page without the section, or
 * without today's month or day, closes nothing.
 */
export function nagashimaClosures(html: string, now: Date, timezone: string): PlatinumClosure[] {
  // The section's heading, not the page's link to it, which comes first.
  const heading = /<h1\b(?:(?!<\/h1>)[\s\S])*定期運休情報(?:(?!<\/h1>)[\s\S])*<\/h1>/.exec(html);
  if (!heading) return [];
  const start = heading.index + heading[0].length;
  // The section runs to the next heading.
  const next = html.indexOf('<h1', start);
  const section = html.slice(start, next < 0 ? undefined : next);
  const [, month, dayOfMonth] = formatDate(now, timezone).split('-').map(Number);
  for (const table of section.split(/<table\b/).slice(1)) {
    const header = /(\d{1,2})月\s*\//.exec(table);
    if (!header || Number(header[1]) !== month) continue;
    for (const match of table.matchAll(/<th[^>]*>\s*(\d{1,2})日\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/g)) {
      if (Number(match[1]) !== dayOfMonth) continue;
      // A line break between two rides parts them, like a comma.
      const cell = cellText(match[2].replace(/<br\s*\/?>/gi, '、'));
      const out: PlatinumClosure[] = [];
      for (const part of cell.split(/[、,，]/)) {
        const bracket = /[（(]/.exec(part);
        const name = (bracket ? part.slice(0, bracket.index) : part).trim();
        if (!name || /^[-－ー―‐]$/.test(name)) continue;
        const note = bracket ? part.slice(bracket.index) : '';
        const time = /(\d{1,2})[:：](\d{2})/.exec(note);
        const until = time ? `${time[1].padStart(2, '0')}:${time[2]}` : /午後/.test(note) ? '12:00' : null;
        out.push({name, until});
      }
      return out;
    }
    return [];
  }
  return [];
}

/** A table cell's text: everything outside its tags. The text is only matched against ride titles, never shown. */
function cellText(html: string): string {
  let out = '';
  let inTag = false;
  for (const char of html) {
    if (char === '<') inTag = true;
    else if (char === '>') inTag = false;
    else if (!inTag) out += char;
  }
  return out;
}

/** A ride's name as both the calendar and the map can be matched on: no "★", no spaces, no reading in brackets. */
function closureKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/[(（][^)）]*[)）]\s*$/, '')
    .replace(/[\s★☆・･]/g, '');
}

/**
 * Names Nagashima Spa Land's calendar writes differently from its map, by the
 * calendar's name. Both sides as closureKey leaves them.
 */
export const NAGASHIMA_CLOSURE_ALIASES: Record<string, string> = {
  // The calendar shortens Double Wild Mouse.
  ワイルドマウス: 'ダブルワイルドマウス',
};

/**
 * The rides a calendar closes right now, by spot id.
 *
 * `titles` are the rides' titles in the calendar's language, by spot id; only
 * rides are given, so a toilet or ticket booth named after a ride is never
 * matched. A name is matched whole, after closureKey, or through `aliases`; a
 * name that matches no ride, or more than one, closes nothing. A ride closed
 * until a time is closed before that time, park time.
 */
export function platinumClosedRides(
  closures: PlatinumClosure[],
  now: Date,
  timezone: string,
  titles: ReadonlyMap<number, string>,
  aliases: Record<string, string> = NAGASHIMA_CLOSURE_ALIASES,
): Set<number> {
  const out = new Set<number>();
  if (!closures.length) return out;
  // "2026-12-17T11:59:00+09:00": the park's clock as HH:MM.
  const clock = formatInTimezone(now, timezone, 'iso').slice(11, 16);
  const byKey = new Map<string, number[]>();
  for (const [id, title] of titles) {
    const key = closureKey(title);
    byKey.set(key, [...(byKey.get(key) ?? []), id]);
  }
  for (const closure of closures) {
    if (closure.until !== null && clock >= closure.until) continue;
    const key = closureKey(closure.name);
    const ids = byKey.get(aliases[key] ?? key) ?? [];
    if (ids.length === 1) out.add(ids[0]);
  }
  return out;
}

/**
 * Opening hours from a month of the calendar page. Each day the calendar
 * links is an open day with its hours; a shut day has no link.
 * `yearMonth` is the month the page was asked for, as YYYYMM: a day from
 * another month is not believed.
 */
export function platinumCalendar(html: string, yearMonth: string, timezone: string): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  const day = /<a href="\.\/(\d{8})\.html">((?:(?!<\/a>)[\s\S])*)<\/a>/g;
  for (const match of html.matchAll(day)) {
    const date = match[1];
    if (!date.startsWith(yearMonth)) continue;
    const times = /<p>\s*(\d{1,2}):(\d{2})\s*[～~]\s*(\d{1,2}):(\d{2})/.exec(match[2]);
    if (!times) continue;
    // The calendar writes "9:30": the hour is padded for the time builder.
    const dateStamp = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
    const openingTime = constructDateTime(dateStamp, `${times[1].padStart(2, '0')}:${times[2]}`, timezone);
    const closingTime = constructDateTime(dateStamp, `${times[3].padStart(2, '0')}:${times[4]}`, timezone);
    if (!(Date.parse(closingTime) > Date.parse(openingTime))) continue;
    out.push({date: dateStamp, type: ScheduleTypeEnum.OPERATING, openingTime, closingTime});
  }
  return out;
}

/**
 * Tokyo Joypolis's hours for one day, from the page its site states them on.
 *
 * The page is a short script. It names the days that keep hours of their own
 * (`8月11日`, with no year, so the day holds in any year) and gives every
 * other day the usual hours. An entry is written only for hours that start
 * and end on the same day.
 */
export function joypolisHours(html: string, date: string, timezone: string): ScheduleEntry[] {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!parts) return [];
  const today = `${Number(parts[2])}月${Number(parts[3])}日`;
  const timesOf = (block: string) => /\.time'\)\.html\('(\d{1,2}):(\d{2})\s*[～~]\s*(\d{1,2}):(\d{2})'\)/.exec(block);
  const dayRule = /if \(\(month \+ '月' \+ day \+ '日'\) == '(\d{1,2})月(\d{1,2})日'\)\s*\{([^{}]*)\}/g;
  let fallback: RegExpExecArray | null = null;
  let times: RegExpExecArray | null = null;
  for (const rule of html.matchAll(dayRule)) {
    if (`${Number(rule[1])}月${Number(rule[2])}日` === today) {
      times = timesOf(rule[3]);
      break;
    }
  }
  if (!times) {
    // The last `else` of the chain: `else if` does not match, since no brace follows it.
    fallback = /else\s*\{([^{}]*)\}/.exec(html);
    times = fallback ? timesOf(fallback[1]) : null;
  }
  if (!times) return [];
  // The page writes "9:00": the hour is padded for the time builder.
  const openingTime = constructDateTime(date, `${times[1].padStart(2, '0')}:${times[2]}`, timezone);
  const closingTime = constructDateTime(date, `${times[3].padStart(2, '0')}:${times[4]}`, timezone);
  if (!(Date.parse(closingTime) > Date.parse(openingTime))) return [];
  return [{date, type: ScheduleTypeEnum.OPERATING, openingTime, closingTime}];
}

/**
 * The months a calendar page's strip names, as YYYY-MM → the id of the page
 * that holds that month.
 *
 * Shima Spain Village's calendar is one page per month. A strip on every page
 * links each month the calendar lists (`index.html?id=11`, "2027年1月"), and
 * an id is nothing but a counter: December 2026 is 1 and January 2027 is 11.
 * A page without the strip names no month.
 */
export function shimaCalendarMonths(html: string): Map<string, string> {
  const out = new Map<string, string>();
  const link = /<a\b[^>]*href="[^"#[\]]*[?&]id=(\d+)[^"#[\]]*"[^>]*>\s*(\d{4})年(\d{1,2})月\s*<\/a>/g;
  for (const match of html.matchAll(link)) {
    out.set(`${match[2]}-${match[3].padStart(2, '0')}`, match[1]);
  }
  return out;
}

/** The month a calendar page shows, as YYYY-MM, or null when the page does not say. */
export function shimaCalendarMonth(html: string): string | null {
  const head = /class="cale-month">\s*(\d{4})年(\d{1,2})月\s*</.exec(html);
  return head ? `${head[1]}-${head[2].padStart(2, '0')}` : null;
}

/**
 * Opening hours from one month of Shima Spain Village's calendar.
 *
 * Each day is a cell with its number and its times. A day the park is shut
 * (休園) has the word where the times would be, and yields nothing. A day is
 * dated by the month the page says it shows.
 */
export function shimaCalendar(html: string, timezone: string): ScheduleEntry[] {
  const month = shimaCalendarMonth(html);
  if (!month) return [];
  const out: ScheduleEntry[] = [];
  const cell = /<td\b[^>]*>\s*<span class="calendar-day-number">\s*(\d{1,2})\s*<\/span>([\s\S]*?)<\/td>/g;
  for (const match of html.matchAll(cell)) {
    const times = /<div class="time">\s*(\d{1,2}):(\d{2})\s*[〜~]\s*(\d{1,2}):(\d{2})\s*<\/div>/.exec(match[2]);
    if (!times) continue;
    const date = `${month}-${match[1].padStart(2, '0')}`;
    // The calendar writes "9:30": the hour is padded for the time builder.
    const openingTime = constructDateTime(date, `${times[1].padStart(2, '0')}:${times[2]}`, timezone);
    const closingTime = constructDateTime(date, `${times[3].padStart(2, '0')}:${times[4]}`, timezone);
    if (!(Date.parse(closingTime) > Date.parse(openingTime))) continue;
    out.push({date, type: ScheduleTypeEnum.OPERATING, openingTime, closingTime});
  }
  return out;
}

/**
 * Whether `now` falls inside the park's hours. A day with hours but not
 * around now is `closed`; a day with none is `unknown`, which closes nothing.
 */
export function platinumTodayWindow(schedule: ScheduleEntry[], now: Date, timezone: string): PlatinumWindow {
  const today = formatDate(now, timezone);
  const nowMs = now.getTime();
  let sawToday = false;
  for (const entry of schedule) {
    if (entry.date !== today) continue;
    sawToday = true;
    const open = Date.parse(entry.openingTime);
    const close = Date.parse(entry.closingTime);
    if (Number.isFinite(open) && Number.isFinite(close) && nowMs >= open && nowMs <= close) return 'open';
  }
  return sawToday ? 'closed' : 'unknown';
}

/** How long one read of the wait feed is kept while the park is open, or may be. */
const WAIT_FEED_OPEN_SECONDS = 60;

/**
 * Seconds to keep the wait rows just read, for a park whose calendar lists the
 * days it is open.
 *
 * Outside today's hours every ride is closed whatever the feed says, so the
 * rows are kept for longer. A day the calendar does not list is a shut day when
 * the calendar was read for its month. The feed still speaks on such a day (see
 * platinumTodayWindow), so a row stamped within `staleMinutes` keeps the open
 * rate, and an opening nobody published is noticed at the next read. With no
 * calendar for the month the open rate is used.
 */
export function platinumKeepSeconds(rows: PlatinumWaitRow[], schedule: ScheduleEntry[], now: Date, staleMinutes: number, timezone: string): number {
  const today = formatDate(now, timezone);
  if (!schedule.some((entry) => entry.date.startsWith(today.slice(0, 7)))) return WAIT_FEED_OPEN_SECONDS;
  if (platinumTodayWindow(schedule, now, timezone) === 'unknown'
    && rows.some((row) => platinumRowIsCurrent(row, 'unknown', now, staleMinutes * 60_000, timezone))) return WAIT_FEED_OPEN_SECONDS;
  return feedKeepSeconds(schedule, now, WAIT_FEED_OPEN_SECONDS);
}

// ── Shared base class (not registered as a destination) ────────

@config
class PlatinumMapBase extends Destination {
  /** Base URL of the digital-map platform, no trailing slash. */
  @config apiBase: string = '';
  /** Address of the page the park's hours are published on: a monthly calendar, which takes `ym=YYYYMM`, or one that states today's. Unset: no hours. */
  @config scheduleUrl: string = '';
  /** A page that states the rides the park closes each day. Empty: the park has none, and none is read. */
  @config closureUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';
  /** How long a stamped wait row still counts where there are no hours to judge by. */
  @config staleMinutes: number = 60;

  /** The park's map on the platform. */
  protected mapId: number = 0;
  protected destinationId: string = '';
  protected parkId: string = '';
  protected parkName: string = '';
  /** The park's own name, where it differs from the destination's. */
  protected themeParkName: string = '';
  protected latitude: number = 0;
  protected longitude: number = 0;
  /** The map categories that mark a spot as a ride, as the map spells them. */
  protected rideCategories: string[] = [];
  /** Spots filed under a ride category that are not published, by spot id. */
  protected leftOutSpots: ReadonlySet<number> = new Set();
  /** Attractions that are not ridden, by spot id. */
  protected notRides: ReadonlySet<number> = new Set();
  /** How the park's map turns a row into a wait. */
  protected waitDisplay: PlatinumWaitDisplay = 'kind';
  /** What the park's crowd-status labels mean. Empty: the park shows none, and none are read. */
  protected crowdTable: PlatinumCrowdTable = {};
  /**
   * Whether every ride takes the park's pin. For a park whose map is a drawing,
   * not a map: its spots' coordinates are points on the drawing, not places.
   */
  protected ridesAtParkPin: boolean = false;
  /** Whether a ride must say how its status is shown: see platinumRides. */
  protected ridesNeedStatus: boolean = false;
  /** Whether, inside the hours, a ride whose wait is hidden or that has no kind of status is running: see platinumLiveData. */
  protected hiddenWaitRuns: boolean = false;
  /** Whether the wait feed is asked less often while the park is shut. For a park whose calendar lists its open days: see platinumKeepSeconds. */
  protected slowWhileShut: boolean = false;
  /** Whether each ride's title starts with its number on the park's map, which is not part of its name. */
  protected titlesCarryMapNumber: boolean = false;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PLATINUMMAP');
  }

  /** The name a ride goes by: its title without what is not a name. */
  protected rideTitle(title: string): string {
    const name = platinumRideTitle(title);
    if (!this.titlesCarryMapNumber) return name;
    // The map writes its number as a circled digit (① to ㊿) or in brackets, and in English a space follows it.
    return name.replace(/^(?:[\u2460-\u2473\u3251-\u325F\u32B1-\u32BF]|[(（]\d{1,3}[)）]\s*)/, '').trim() || name;
  }

  getCacheKeyPrefix(): string {
    return `platinummap:${this.mapId}`;
  }

  // ── HTTP Methods ─────────────────────────────────────────────

  @http({cacheSeconds: 60, healthCheckArgs: []})
  async fetchWaitingTime(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/map/api/maps/${this.mapId}/waitingtime`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** Kept shorter than the labels are cached for, so a label is always read from a fresh record. */
  @http({cacheSeconds: 240, retries: 1})
  async fetchSpot(spotId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/map/api/maps/${this.mapId}/spot/${spotId}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** A ride's record in Japanese, the language of the park's closure calendar. Titles change rarely. */
  @http({cacheSeconds: 43200, retries: 1})
  async fetchSpotJa(spotId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/map/api/maps/${this.mapId}/spot/${spotId}`,
      headers: {'accept-language': 'ja'},
      options: {json: true},
    } as any as HTTPObj;
  }

  /** The page that states the rides closed each day. It changes a few times a month. */
  @http({cacheSeconds: 3600, retries: 1})
  async fetchClosurePage(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.closureUrl,
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 1, healthCheckArgs: ['{yyyymm}']})
  async fetchCalendar(yearMonth: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.scheduleUrl,
      queryParams: {ym: yearMonth},
      options: {json: false},
    } as any as HTTPObj;
  }

  /** A page that states today's hours, asked for as it stands. */
  @http({cacheSeconds: 3600, retries: 1, healthCheckArgs: []})
  async fetchHoursPage(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.scheduleUrl,
      options: {json: false},
    } as any as HTTPObj;
  }

  // ── Cached Data ──────────────────────────────────────────────

  /** The wait rows, kept for `keepSeconds`: longer while the park is shut, where `slowWhileShut` is set. */
  @cache({callback: ({keepSeconds}: {keepSeconds: number}) => keepSeconds})
  async getWaitFeed(): Promise<{rows: PlatinumWaitRow[]; keepSeconds: number}> {
    const rows = platinumWaitRows(await (await this.fetchWaitingTime()).json());
    // getSchedule gives no hours when they cannot be read, which keeps the open rate.
    const keepSeconds = this.slowWhileShut
      ? platinumKeepSeconds(rows, await this.getSchedule(), new Date(), Number(this.staleMinutes) || 0, this.timezone)
      : WAIT_FEED_OPEN_SECONDS;
    return {rows, keepSeconds};
  }

  async getWaitRows(): Promise<PlatinumWaitRow[]> {
    return (await this.getWaitFeed()).rows;
  }

  /** A spot's record, or null for a spot the map cannot give: one it no longer has, or answers oddly for. */
  protected async readSpot(spotId: number): Promise<PlatinumSpot | null> {
    try {
      return platinumSpot(await (await this.fetchSpot(spotId)).json(), spotId);
    } catch {
      return null;
    }
  }

  /**
   * Every spot the wait feed lists, as the map states it. A spot the map no
   * longer has is left out: the feed keeps rows for rides that are gone.
   */
  @cache({ttlSeconds: 43200})
  async getSpots(): Promise<PlatinumSpot[]> {
    const ids = [...new Set((await this.getWaitRows()).map((row) => row.spotId).filter((id): id is number => typeof id === 'number'))];
    const spots: PlatinumSpot[] = [];
    for (const id of ids) {
      const spot = await this.readSpot(id);
      if (spot) spots.push(spot);
    }
    return spots;
  }

  /**
   * The labels the park's rides are showing, where the park's rides show
   * labels at all. Read every five minutes: a label is set a few times a day
   * at most, and each read costs a request per ride.
   */
  @cache({ttlSeconds: 300})
  async getLabels(): Promise<PlatinumCrowdItem[]> {
    if (!Object.keys(this.crowdTable).length) return [];
    const [rides, rows] = await Promise.all([this.getRides(), this.getWaitRows()]);
    return platinumLabels(rides, rows, (id) => this.readSpot(id));
  }

  /**
   * The rides' titles in Japanese, by spot id. A title that cannot be read is
   * left out; when none can be, it throws rather than keep an empty list for
   * the day, so the next read tries again.
   */
  @cache({ttlSeconds: 43200})
  async getRideTitlesJa(): Promise<Array<[number, string]>> {
    const out: Array<[number, string]> = [];
    const rides = await this.getRides();
    for (const ride of rides) {
      try {
        const body = await (await this.fetchSpotJa(ride.id)).json();
        const title = isObject(body) && isObject(body.spot) && body.spot.id === ride.id ? body.spot.title : undefined;
        if (typeof title === 'string') out.push([ride.id, title]);
      } catch {
        // a title that cannot be read matches no closure
      }
    }
    if (rides.length && !out.length) throw new Error('no ride title could be read in Japanese');
    return out;
  }

  /**
   * The rides the park's own calendar closes right now. A page that cannot be
   * read closes nothing. The titles are asked for only on a day the calendar
   * names a ride.
   */
  protected async getClosedRides(now: Date): Promise<Set<number>> {
    if (!this.closureUrl) return new Set();
    try {
      const closures = nagashimaClosures(String(await (await this.fetchClosurePage()).text()), now, this.timezone);
      if (!closures.length) return new Set();
      return platinumClosedRides(closures, now, this.timezone, new Map(await this.getRideTitlesJa()));
    } catch {
      return new Set();
    }
  }

  /** This park's rides, from the map's categories. */
  @cache({ttlSeconds: 43200})
  async getRides(): Promise<PlatinumSpot[]> {
    const rides = platinumRides(await this.getSpots(), this.rideCategories, {needStatus: this.ridesNeedStatus});
    return rides.filter((ride) => !this.leftOutSpots.has(ride.id));
  }

  /**
   * Opening hours, where the park publishes them. Cached for the park's day:
   * a park that states one day's hours at a time must not keep yesterday's.
   */
  @cache({ttlSeconds: 43200, key(this: PlatinumMapBase) {
    return `getSchedule:${formatDate(new Date(), this.timezone)}`;
  }})
  async getSchedule(): Promise<ScheduleEntry[]> {
    if (!this.scheduleUrl) return [];
    try {
      return await this.readSchedule();
    } catch {
      // hours that could not be read yield none, which closes nothing
      return [];
    }
  }

  /** This month's and the next's calendar. A park that states its hours another way reads them its own way. */
  protected async readSchedule(): Promise<ScheduleEntry[]> {
    const now = new Date();
    const out: ScheduleEntry[] = [];
    const seen = new Set<string>();
    for (const start of [now, addDays(now, 31)]) {
      const yearMonth = formatDate(start, this.timezone).slice(0, 7).replace('-', '');
      try {
        const html = await (await this.fetchCalendar(yearMonth)).text();
        for (const entry of platinumCalendar(String(html), yearMonth, this.timezone)) {
          if (seen.has(entry.date)) continue;
          seen.add(entry.date);
          out.push(entry);
        }
      } catch {
        // a month that could not be read yields nothing; the other month still stands
      }
    }
    return out;
  }

  // ── Entities ─────────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: this.destinationId,
      name: this.parkName,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const park: Entity = {
      id: this.parkId,
      name: this.themeParkName || this.parkName,
      entityType: 'PARK',
      parentId: this.destinationId,
      destinationId: this.destinationId,
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity;

    const attractions = (await this.getRides()).map((ride): Entity => {
      const entity: Entity = {
        id: String(ride.id),
        name: this.rideTitle(ride.title),
        entityType: 'ATTRACTION',
        attractionType: this.notRides.has(ride.id) ? AttractionTypeEnum.OTHER : AttractionTypeEnum.RIDE,
        parentId: this.parkId,
        destinationId: this.destinationId,
        timezone: this.timezone,
      } as Entity;
      if (this.ridesAtParkPin) entity.location = {latitude: this.latitude, longitude: this.longitude};
      else if (ride.lat !== null && ride.lng !== null) entity.location = {latitude: ride.lat, longitude: ride.lng};
      return entity;
    });

    return [park, ...attractions];
  }

  // ── Live Data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const now = new Date();
    const window = await this.getParkWindow(now);
    // After the close every ride is CLOSED whatever its label says, and each
    // label costs a request.
    const [rides, rows, labels, closed] = await Promise.all([
      this.getRides(),
      this.getWaitRows(),
      window === 'closed' ? Promise.resolve([]) : this.getLabels(),
      window === 'closed' ? Promise.resolve(new Set<number>()) : this.getClosedRides(now),
    ]);
    return platinumLiveData(
      rides,
      rows,
      window,
      now,
      Number(this.staleMinutes) || 0,
      this.timezone,
      {items: labels, table: this.crowdTable},
      this.waitDisplay,
      closed,
      this.hiddenWaitRuns,
    );
  }

  /** Hours that could not be read are "unknown", so they cannot close a park. */
  private async getParkWindow(now: Date): Promise<PlatinumWindow> {
    try {
      return platinumTodayWindow(await this.getSchedule(), now, this.timezone);
    } catch {
      return 'unknown';
    }
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const schedule = await this.getSchedule();
    return schedule.length ? [{id: this.parkId, schedule} as EntitySchedule] : [];
  }
}

// ── Parks ──────────────────────────────────────────────────────

/**
 * Nagashima Spa Land's crowd-status label sets, as its map defined them on
 * 2026-12-14. 49 of its 57 rides show one of these instead of a wait. The
 * sets are the park's own and may change; a value missing here says nothing.
 * Each set's validity is the one the park's map configuration states for it.
 *
 * Statuses marked "assumed" were not confirmed by the park's meaning.
 */
export const NAGASHIMA_CROWD_TABLE: PlatinumCrowdTable = {
  // The default set (configId 0, the map's set 159)
  0: {
    validHours: 12,
    statuses: {
      1: 'DOWN', // 点検中, under inspection
      2: 'DOWN', // 中間点検中, the daily mid-day inspection of about 30 minutes
      3: 'CLOSED', // 受付休止中, queue closed to new riders
      4: 'CLOSED', // 休止中, suspended
      5: 'CLOSED', // 10時～, opens at 10:00
      6: 'CLOSED', // 10時30分～, opens at 10:30
      7: 'CLOSED', // 11時～, opens at 11:00
      8: 'CLOSED', // 16時～, opens at 16:00
    },
  },
  137: {
    validHours: 0,
    statuses: {
      // 1 to 5 are crowd levels, from 混雑なし (not busy) to 混雑 (busy): the
      // ride is running. Assumed: the park shows a level only on an open ride.
      1: 'OPERATING',
      2: 'OPERATING',
      3: 'OPERATING',
      4: 'OPERATING',
      5: 'OPERATING',
      6: 'CLOSED', // 10時～, opens at 10:00
      7: 'CLOSED', // 11時～, opens at 11:00
      8: 'CLOSED', // CLOSED
    },
  },
  152: {
    validHours: 0,
    statuses: {
      1: 'DOWN', // 点検中, under inspection
      2: 'CLOSED', // 10時～
      3: 'CLOSED', // 11時～
      4: 'CLOSED', // 12時～
      5: 'CLOSED', // 13時～
      6: 'CLOSED', // 14時～
      7: 'CLOSED', // 15時～
      8: 'CLOSED', // 16時～
    },
  },
  160: {
    validHours: 12,
    statuses: {
      1: 'DOWN', // 点検中, under inspection
      2: 'CLOSED', // 10時～
      3: 'CLOSED', // 10時30分～
      4: 'CLOSED', // 11時～
      5: 'CLOSED', // 15時～
      6: 'CLOSED', // 16時～
      7: 'DOWN', // 調整中, being adjusted. Assumed: a short stop, like an inspection.
      8: 'CLOSED', // 休止中, suspended
    },
  },
};

/**
 * Nagashima Spa Land, Mie. Its map files rides under thrill, enjoy and kids;
 * restaurants, gates and the rest carry other categories. Seven of its rides
 * show a waiting time, which the park sets by hand as a number of minutes or
 * "at most" one: read on 2026-12-15, Steel Dragon 2000 showed "at most 20"
 * from 10:10 to 13:21 and Arashi "at most 10" from then to the close.
 */
@destinationController({category: 'Nagashima Resort'})
export class NagashimaSpaLand extends PlatinumMapBase {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.mapId = 827;
    this.destinationId = 'nagashimaspaland';
    this.parkId = 'nagashimaspalandpark';
    this.parkName = 'Nagashima Spa Land';
    this.latitude = 35.029698;
    this.longitude = 136.730014;
    this.rideCategories = ['thrill', 'enjoy', 'kids'];
    this.crowdTable = NAGASHIMA_CROWD_TABLE;
    // Every running ride shows a wait or a label. Read on 2026-12-15, the one
    // ride-category spot that showed neither announced Star Shape, a ride due in
    // summer 2027.
    this.ridesNeedStatus = true;
  }
}

/**
 * Tokyo Joypolis, Odaiba. Its map files rides under Attractions.
 *
 * Its map prints the number of every row the park is still stamping as the
 * attraction's wait ("N分待ち"), whatever kind the row says. Read on
 * 2026-12-15, every row said statusType 0 and was not marked visible, while
 * 18 of the 21 attractions carried a changing wait from 5 to 45 minutes. A
 * row the park has stopped stamping is printed in words instead.
 *
 * The park states today's hours on one page of its site. Its rows are reset
 * to 0 and stamped from about 08:20, an hour and a half before it opens, so
 * the hours are what keeps them from reading as running before then.
 *
 * A row is stamped every five minutes while the attraction shows a wait. When
 * its reception closes the row keeps its last wait and its last stamp, and so
 * does the whole feed at the close: the stamp going stale is the only sign.
 * A quarter of an hour allows two stamps to be missed.
 */
@destinationController({category: 'SEGA'})
export class TokyoJoypolis extends PlatinumMapBase {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.mapId = 767;
    this.destinationId = 'tokyojoypolis';
    this.parkId = 'tokyojoypolispark';
    this.parkName = 'Tokyo Joypolis';
    this.latitude = 35.628508;
    this.longitude = 139.775161;
    this.rideCategories = ['Attractions'];
    this.waitDisplay = 'stamp';
    this.staleMinutes = 15;
    // Its map is an isometric drawing of three indoor floors. The platform plots
    // each ride's place on that drawing as coordinates, which spill outside the
    // building (13 of 21, read on 2026-12-15; Halfpipe Tokyo 130 m east of it).
    this.ridesAtParkPin = true;
  }

  /** Today's hours, as the park's page states them. */
  protected override async readSchedule(): Promise<ScheduleEntry[]> {
    const html = String(await (await this.fetchHoursPage()).text());
    return joypolisHours(html, formatDate(new Date(), this.timezone), this.timezone);
  }
}

/**
 * Spots Shima Spain Village's map files under attractions that are left out:
 * its prize games, and the five photo spots of its 3D Trick Tour.
 */
const SHIMA_LEFT_OUT: ReadonlySet<number> = new Set([
  220292, // Carnival House
  220323, 220325, 220321, 231242, 432724, // 3D Trick Tour, a to e
]);

/** Shima Spain Village's attractions that are not ridden. */
const SHIMA_NOT_RIDES: ReadonlySet<number> = new Set([
  426929, // Alice in Darkland, a walk-through
  218219, // Ice Castle, a walk-through
  218221, // Treasure hunting in the Dragon Castle, a walk-through
  218229, // Chockey's Mysterious House, a walk-through
  218220, // European Travelogue of Wine and Beer, an exhibition
  218222, // Character Hall, an exhibition
  432742, // 30th Anniversary Hall, an exhibition
  218232, // Javier Castle Museum
  493438, // Casa Dulcinea, a character's house
  218234, // Cambron Theater
  432797, // Circus House, a play area
  218223, // Chap Chap Lagoon, a water play area
]);

/**
 * Shima Spain Village, Mie. The village is the whole resort. Its theme park is
 * Parque España, and the park asks not to be called by the village's name. Its map files rides under attractions, and their
 * titles start with the ride's number on the park's map ("⑬オバケハンター３Ｄ",
 * "(13) Ghost Hunter 3D"), which is not part of the name.
 *
 * Its attractions show a waiting time (2), so its feed is read as Nagashima
 * Spa Land's is: a wait is a waiting-time row the park is showing, stamped
 * today inside the hours. An attraction with no kind of status (0), such as
 * the 30th Anniversary Hall, is open with no wait while the park is open. Read
 * on 2026-12-30 with the park open, 13 rows showed a wait of 5 to 60 minutes
 * stamped that morning. The feed also keeps what the park has stopped
 * stamping: rows of the day before on rides showing no wait, stamps back to
 * 2023, and rows for spots the map no longer has (the map answers 404 for
 * those, so they are left out).
 *
 * Its hours are on its own calendar, one page per month (see shimaCalendar).
 */
@destinationController({category: 'Shima Spain Village'})
export class ShimaSpainVillage extends PlatinumMapBase {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.mapId = 584;
    this.destinationId = 'shimaspainvillage';
    this.parkId = 'shimaspainvillagepark';
    this.parkName = 'Shima Spain Village';
    this.themeParkName = 'Parque España';
    this.leftOutSpots = SHIMA_LEFT_OUT;
    this.notRides = SHIMA_NOT_RIDES;
    this.latitude = 34.361806;
    this.longitude = 136.844278;
    this.rideCategories = ['attractions'];
    this.titlesCarryMapNumber = true;
    // Read every ten minutes on 2026-12-30, five rides had their wait hidden for
    // a while during the day and shown again later. The closed flag was on the two
    // attractions the park listed as suspended, and on no other.
    this.hiddenWaitRuns = true;
    this.slowWhileShut = true;
  }

  /** Some titles end in where the ride is, "((2) Inside the Clown the Circus)", which is not part of the name. */
  protected override rideTitle(title: string): string {
    const name = super.rideTitle(title);
    return name.replace(/\s*\(\(\d+\)\s*inside\b.*\)$/i, '').trim() || name;
  }

  /** One month of the calendar, by the id the strip on every page gives it. */
  @http({cacheSeconds: 43200, retries: 1, healthCheckArgs: ['1']})
  async fetchCalendarPage(id: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.scheduleUrl,
      queryParams: {id},
      options: {json: false},
    } as any as HTTPObj;
  }

  /** This month's hours and the next's, each from the page the calendar's strip names for it. */
  protected override async readSchedule(): Promise<ScheduleEntry[]> {
    const now = new Date();
    const months = [now, addDays(now, 31)].map((day) => formatDate(day, this.timezone).slice(0, 7));
    const first = String(await (await this.fetchHoursPage()).text());
    const pages = shimaCalendarMonths(first);
    const shown = shimaCalendarMonth(first);
    const out: ScheduleEntry[] = [];
    const seen = new Set<string>();
    for (const month of months) {
      const id = pages.get(month);
      if (id === undefined) continue;
      try {
        // The page asked for as it stands is kept for its own month and not asked for again.
        const html = shown === month ? first : String(await (await this.fetchCalendarPage(id)).text());
        for (const entry of shimaCalendar(html, this.timezone)) {
          if (seen.has(entry.date)) continue;
          seen.add(entry.date);
          out.push(entry);
        }
      } catch {
        // a month that could not be read yields nothing; the other month still stands
      }
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }
}
