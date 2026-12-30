/**
 * Yokohama Hakkeijima Sea Paradise on its own status page and hours.
 *
 * The park lists its attractions on one page, "アトラクション運行状況", in
 * Japanese and in English. Each has a heading with its name and a table whose
 * cell carries the park's key for it (`data-operation-status="surf_coaster"`).
 * Thirteen of them get a wait (待ち時間) and three get a running state
 * (運航状況 or 運行状況): the cruise, the island tour bus and the sea train.
 *
 * An inline script on that page reads a JSON file every 60 seconds and writes
 * each attraction's status into its cell. The file is an object keyed by those
 * same keys, and each value is a `statusKey` the page styles and the Japanese
 * `statusTitle` it shows:
 *
 * - a band: `time10less` ("10分以下"), `time20`, `time30` ... up to
 *   `time90more`. Its limit is the wait: "10 or less" is published as 10, and
 *   an open-ended band as the number the park states.
 * - a running state: `in_service` ("運行中"), and for the cruise a pier
 *   (`hakkeijima_time60`, "八景島さん橋発着運航"), which is not a wait although
 *   its key carries a number.
 * - `closed` ("営業終了"), `all_day_suspension` ("終日運休"),
 *   `under_inspection` ("点検中").
 *
 * The hours are one request per day. The park answers with its facilities for
 * that day, the island's opening hours among them. The rides are judged
 * against the hours of プレジャーランド, the area they are in, and outside them
 * every attraction is closed, whatever the feed still says: before opening it
 * reads "点検中" for every ride, and after the close "営業終了" all night.
 */
import {constructDateTime} from '../../datetime.js';
import type {LiveData} from '@themeparks/typelib';

// ── The status page ─────────────────────────────────────────────

/** An attraction as the status page lists it. */
export type SpAttraction = {
  /** The park's own key for the attraction, which is also its id. */
  key: string;
  nameJa: string;
  /** The Latin name the park's English page gives it, when it gives one. */
  nameEn: string | null;
  /** `wait` where the page gives it a wait, `running` where it gives a running state. */
  kind: 'wait' | 'running';
};

/** One attraction of one language's page. */
export type SpListed = {
  key: string;
  name: string;
  kind: 'wait' | 'running';
};

const NOTICE = /^【[^】]*】\s*/;
const TIME_OF_DAY = /^\d{2}:\d{2}:\d{2}$/;

const flat = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

/**
 * Every attraction the status page lists, in the order it lists them, with
 * the park's key and name of each. Throws when the page carries no status.
 */
export function parseStatusPage(html: string): SpListed[] {
  const keys = [...html.matchAll(/data-operation-status="([^"]+)"/g)].map((match) => ({at: match.index ?? 0, key: match[1]}));
  if (keys.length === 0) throw new Error('Sea Paradise status page carries no status');
  const listed: SpListed[] = [];
  for (const heading of html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/g)) {
    const end = html.indexOf('<h3', (heading.index ?? 0) + 3);
    const block = html.slice(heading.index, end < 0 ? undefined : end);
    const own = keys.filter((entry) => (heading.index ?? 0) <= entry.at && entry.at < (heading.index ?? 0) + block.length);
    // A wait is a band. Anything else the page asks of a cell is a running state, which is never a wait.
    const kind: 'wait' | 'running' = /<th>\s*待ち時間\s*<\/th>/.test(block) ? 'wait' : 'running';
    const name = flat(heading[1]).replace(NOTICE, '');
    for (const entry of own) listed.push({key: entry.key, name, kind});
  }
  if (listed.length === 0) throw new Error('Sea Paradise status page carries no attraction headings');
  return listed;
}

/**
 * The park's attractions with their names in both languages. A ride takes the
 * Latin name its English page gives it, and none where that page repeats the
 * Japanese or does not list it.
 */
export function seaParadiseAttractions(pageJa: string, pageEn: string): SpAttraction[] {
  const english = new Map(parseStatusPage(pageEn).map((item) => [item.key, item]));
  return parseStatusPage(pageJa).map((item) => {
    const en = english.get(item.key);
    return {key: item.key, nameJa: item.name, nameEn: en && en.name !== item.name ? en.name : null, kind: item.kind};
  });
}

// ── The hours of a day ─────────────────────────────────────────

/** One facility the park gives hours for. */
export type SpFacility = {
  id: string;
  heading: string;
  startAt: string | null;
  endAt: string | null;
  lastAt: string | null;
  temporaryClosure: boolean;
};

/** A day's opening hours, as the API publishes them. */
export type SpHours = {openingTime: string; closingTime: string};

const timeOrNull = (value: unknown): string | null => (typeof value === 'string' && TIME_OF_DAY.test(value) ? value : null);

/**
 * The facilities of one day's hours. A day the park has not published yet is
 * an empty list, and so is an empty answer. Anything that is not JSON is an
 * error rather than a day with no hours.
 */
export function parseHours(body: unknown): SpFacility[] {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    if (body.trim() === '') return [];
    parsed = JSON.parse(body);
  }
  if (!Array.isArray(parsed)) return [];
  const out: SpFacility[] = [];
  for (const item of parsed) {
    const {id, heading, businessHours} = (item ?? {}) as {id?: unknown; heading?: unknown; businessHours?: Record<string, unknown> | null};
    if (typeof heading !== 'string') continue;
    const hours = businessHours ?? {};
    out.push({
      id: String(id ?? ''),
      heading,
      startAt: timeOrNull(hours.startAt),
      endAt: timeOrNull(hours.endAt),
      lastAt: timeOrNull(hours.lastAt),
      temporaryClosure: hours.temporaryClosure === true,
    });
  }
  return out;
}

/** A facility's hours on one day, in the park's time, or null when it has none that day. */
export function facilityHours(facility: SpFacility, date: string, timezone: string): SpHours | null {
  if (facility.temporaryClosure || facility.startAt === null || facility.endAt === null) return null;
  const openingTime = constructDateTime(date, facility.startAt.slice(0, 5), timezone);
  const closingTime = constructDateTime(date, facility.endAt.slice(0, 5), timezone);
  if (!(Date.parse(closingTime) > Date.parse(openingTime))) return null;
  return {openingTime, closingTime};
}

// ── Live data ───────────────────────────────────────────────────

/** One attraction's status as the feed gives it. */
export type SpStatus = {statusKey: string; statusTitle: string};

/** What one status publishes. */
export type SpDecision = {status: 'OPERATING' | 'DOWN' | 'CLOSED'; waitTime?: number};

/** A band: `time10less`, `time20`, ... `time90more`. */
const WAIT_BAND = /^time(\d{1,3})(?:less|more)?$/;
/** A pier of the island cruise. The key names the pier, and the number in some of them is not a wait. */
const PIER = /^(?:hakkeijima|nishijima)(?:_|$)/;
const OPERATING_STATES: ReadonlySet<string> = new Set(['in_service', 'ticket_being']);
const CLOSED_STATES: ReadonlySet<string> = new Set(['closed', 'all_day_suspension', 'ticket_end']);
const DOWN_STATES: ReadonlySet<string> = new Set(['under_inspection', 'temporary_suspension']);

/**
 * What a `statusKey` publishes, or null when it publishes nothing: no status
 * set, or a key the page does not style.
 *
 * A band publishes its limit as the wait, and an open-ended band the number
 * the park states. The page gives the cruise, the tour bus and the sea train a
 * running state, so nothing of theirs is read as a wait.
 */
export function seaParadiseStatus(statusKey: string, kind: 'wait' | 'running'): SpDecision | null {
  if (PIER.test(statusKey) || OPERATING_STATES.has(statusKey)) return {status: 'OPERATING'};
  const band = WAIT_BAND.exec(statusKey);
  if (band) {
    const waitTime = Number(band[1]);
    return kind === 'wait' && Number.isFinite(waitTime) ? {status: 'OPERATING', waitTime} : {status: 'OPERATING'};
  }
  if (CLOSED_STATES.has(statusKey)) return {status: 'CLOSED'};
  if (DOWN_STATES.has(statusKey)) return {status: 'DOWN'};
  return null;
}

/**
 * Live data for the park. Inside the hours each attraction's status is
 * published as `seaParadiseStatus` reads it. Outside them every attraction is
 * CLOSED, whatever the feed says. A status the page does not style publishes
 * nothing for its attraction, and the rest are still published.
 */
export function seaParadiseLiveData(attractions: SpAttraction[], statuses: unknown, open: boolean): LiveData[] {
  const byKey = new Map(attractions.map((attraction) => [attraction.key, attraction]));
  const out: LiveData[] = [];
  for (const [key, value] of Object.entries((statuses ?? {}) as Record<string, unknown>)) {
    const attraction = byKey.get(key);
    if (!attraction) {
      console.warn(`[Sea Paradise] The status feed names "${key}", which the status page does not list`);
      continue;
    }
    if (!open) {
      out.push({id: key, status: 'CLOSED'} as LiveData);
      continue;
    }
    const statusKey = (value as SpStatus | null | undefined)?.statusKey;
    const decision = typeof statusKey === 'string' ? seaParadiseStatus(statusKey, attraction.kind) : null;
    if (!decision) {
      if (statusKey !== 'no_setting') console.warn(`[Sea Paradise] "${key}" carries a status the page does not style: ${String(statusKey)}`);
      continue;
    }
    out.push(decision.waitTime === undefined
      ? ({id: key, status: decision.status} as LiveData)
      : ({id: key, status: decision.status, queue: {STANDBY: {waitTime: decision.waitTime}}} as LiveData));
  }
  return out;
}
