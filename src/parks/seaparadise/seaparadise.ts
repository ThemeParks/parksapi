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
import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {constructDateTime, formatDate, shiftDateString} from '../../datetime.js';
import {feedKeepSeconds} from '../../feedPace.js';
import {AttractionTypeEnum, type Entity, type EntitySchedule, type LiveData, ScheduleTypeEnum} from '@themeparks/typelib';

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
 * Japanese, does not list it, or could not be read at all.
 */
export function seaParadiseAttractions(pageJa: string, pageEn: string | null): SpAttraction[] {
  const english = new Map((pageEn === null ? [] : parseStatusPage(pageEn)).map((item) => [item.key, item]));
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
 * an empty list, and so is an empty answer. Anything else that is not a list,
 * an error message among them, is an error rather than a day with no hours:
 * a day with no hours closes every ride.
 */
export function parseHours(body: unknown): SpFacility[] {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    if (body.trim() === '') return [];
    parsed = JSON.parse(body);
  }
  if (!Array.isArray(parsed)) throw new Error('Sea Paradise hours are not a list of facilities');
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

/** The status feed as the park serves it: one status per attraction key. */
function isStatusFeed(body: unknown): body is Record<string, SpStatus> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  return Object.values(body).some((value) => typeof value === 'object' && value !== null && typeof (value as SpStatus).statusKey === 'string');
}

// ── The destination ─────────────────────────────────────────────

const DESTINATION_ID = 'seaparadise';
const PARK_ID = 'seaparadise-park';
const PARK_NAME = {en: 'Yokohama Hakkeijima Sea Paradise', ja: '横浜・八景島シーパラダイス'};
const PARK_LOCATION = {latitude: 35.337442, longitude: 139.647333};

/** The area the rides are in. Their statuses are judged against its hours. */
const PLEASURE_LAND = 'プレジャーランド';
/** The island's own opening hours, which are the park's. */
const ISLAND = '開島時間';
/** How long the attractions wait for the English page, which only gives Latin names. */
const ENGLISH_PAGE_WAIT_MS = 10_000;
/** How long the statuses are kept while the rides are open, or about to be. */
const STATUS_OPEN_SECONDS = 60;
/** The same for a day's hours. */
const HOURS_OPEN_SECONDS = 900;
/** How many days of hours are read: today and the days ahead. */
const SCHEDULE_DAYS = 30;

type ScheduleEntry = NonNullable<EntitySchedule['schedule']>[number];

/**
 * Yokohama Hakkeijima Sea Paradise. Its attractions, their names and their
 * statuses come from its own status page and the file that page reads; its
 * hours are one request per day (see the note above the file).
 */
@destinationController({category: 'Yokohama Hakkeijima Sea Paradise'})
export class SeaParadise extends Destination {
  /** The park's site, which serves its status page and the hours of a day. No trailing slash: paths are appended. */
  @config baseUrl: string = '';
  /** The file the park's status page reads for each attraction's status. */
  @config statusUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('SEAPARADISE');
  }

  /** A setting a request cannot be made without, or an error that names it. */
  private requireBaseUrl(): string {
    if (!this.baseUrl) throw new Error('Sea Paradise requires SEAPARADISE_BASEURL to be set');
    return this.baseUrl.replace(/\/+$/, '');
  }

  // ── HTTP ─────────────────────────────────────────────────────

  @http({cacheSeconds: 60, retries: 1, healthCheckArgs: []})
  async fetchStatus(): Promise<HTTPObj> {
    if (!this.statusUrl) throw new Error('Sea Paradise requires SEAPARADISE_STATUSURL to be set');
    return {method: 'GET', url: this.statusUrl, options: {json: true}} as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 1, healthCheckArgs: ['ja']})
  async fetchStatusPage(language: 'ja' | 'en'): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}${language === 'en' ? '/en' : ''}/pleasureland/attraction/time.html`,
      options: {json: false},
    } as any as HTTPObj;
  }

  /** The park keeps a day's hours for about nine minutes on its own side. */
  @http({cacheSeconds: 900, retries: 1, healthCheckArgs: ['{today}']})
  async fetchHours(date: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/api/cache/v1/businessHours.jsp`,
      queryParams: {dateAt: date},
      options: {json: true},
    } as any as HTTPObj;
  }

  // ── Cached, parsed data ──────────────────────────────────────

  // Each read rejects when its answer does not say what it should, and a
  // rejected @cache call is not stored, so the next run asks again.

  /**
   * The statuses, kept for `keepSeconds`: longer while the rides are shut, when
   * every one of them is closed whatever the feed says.
   */
  @cache({callback: ({keepSeconds}: {keepSeconds: number}) => keepSeconds})
  async getStatusFeed(): Promise<{statuses: Record<string, SpStatus>; keepSeconds: number}> {
    const body: unknown = await (await this.fetchStatus()).json();
    if (!isStatusFeed(body)) throw new Error('Sea Paradise status feed carries no status');
    // Without the hours the rides may be open, so the open rate is used. This
    // must not reject: a rejected read is not stored, and the feed would then
    // be asked again on every run.
    let keepSeconds = STATUS_OPEN_SECONDS;
    try {
      const now = new Date();
      const today = formatDate(now, this.timezone);
      keepSeconds = feedKeepSeconds(this.rideHours(await this.getFacilities(today), today), now, STATUS_OPEN_SECONDS);
    } catch (err) {
      console.warn(`[Sea Paradise] No hours to time the status feed by: ${(err as Error).message}`);
    }
    return {statuses: body, keepSeconds};
  }

  async getStatuses(): Promise<Record<string, SpStatus>> {
    return (await this.getStatusFeed()).statuses;
  }

  /** The hours of the area the rides are in, on one day: one stretch, or none on a day it is shut. */
  private rideHours(facilities: SpFacility[], date: string): SpHours[] {
    const area = facilities.find((facility) => facility.heading === PLEASURE_LAND);
    const hours = area ? facilityHours(area, date, this.timezone) : null;
    return hours ? [hours] : [];
  }

  /**
   * The English status page, or null when it cannot be read, is not a status
   * page, or does not answer in time. It never rejects.
   */
  private async readEnglishPage(): Promise<string | null> {
    const read = async (): Promise<string | null> => {
      try {
        const html = String(await (await this.fetchStatusPage('en')).text());
        parseStatusPage(html); // throws when the page carries no status
        return html;
      } catch {
        return null;
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ENGLISH_PAGE_WAIT_MS);
    });
    try {
      return await Promise.race([read(), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The park's attractions, and whether their Latin names could be read. The
   * English page gives the Latin names only, so when it cannot be read the
   * attractions are still listed, in Japanese, and the live data still
   * publishes. A roster built that way is kept for a quarter of an hour and a
   * complete one for twelve hours.
   */
  @cache({callback: ({latinNames}: {latinNames: boolean}) => (latinNames ? 43200 : 900)})
  async getRoster(): Promise<{attractions: SpAttraction[]; latinNames: boolean}> {
    // Read together, so that neither page's failure goes unhandled while the other is awaited.
    const [pageJa, pageEn] = await Promise.all([
      this.fetchStatusPage('ja').then(async (response) => String(await response.text())),
      this.readEnglishPage(),
    ]);
    if (pageEn === null) console.warn('[Sea Paradise] The English status page could not be read: attractions are listed without their Latin names');
    return {attractions: seaParadiseAttractions(pageJa, pageEn), latinNames: pageEn !== null};
  }

  async getAttractions(): Promise<SpAttraction[]> {
    return (await this.getRoster()).attractions;
  }

  /**
   * Keyed on the date asked for, since one request is one day. Today's are kept
   * for longer while the rides are shut, never past the point where the next
   * opening's faster rate starts.
   */
  @cache({callback: ({keepSeconds}: {keepSeconds: number}) => keepSeconds})
  async getDayHours(date: string): Promise<{facilities: SpFacility[]; keepSeconds: number}> {
    const facilities = parseHours(await (await this.fetchHours(date)).json());
    const now = new Date();
    const keepSeconds = date === formatDate(now, this.timezone)
      ? feedKeepSeconds(this.rideHours(facilities, date), now, HOURS_OPEN_SECONDS)
      : HOURS_OPEN_SECONDS;
    return {facilities, keepSeconds};
  }

  async getFacilities(date: string): Promise<SpFacility[]> {
    return (await this.getDayHours(date)).facilities;
  }

  /**
   * The facilities of today and the days ahead. Each is read once every
   * twelve hours, whichever way the schedule is asked for. A day that could
   * not be read is null, and a list with one of those is kept for only a
   * quarter of an hour, so that the day is tried again.
   */
  @cache({
    // Keyed on the park's own day, so the list rolls over at midnight.
    key(this: SeaParadise) {
      return `scheduleDays:${formatDate(new Date(), this.timezone)}`;
    },
    callback: (days: Array<{date: string; facilities: SpFacility[] | null}>) => (days.some((day) => day.facilities === null) ? 900 : 43200),
  })
  async getScheduleDays(): Promise<Array<{date: string; facilities: SpFacility[] | null}>> {
    const today = formatDate(new Date(), this.timezone);
    const dates = Array.from({length: SCHEDULE_DAYS}, (_, days) => shiftDateString(today, days));
    return Promise.all(dates.map(async (date) => {
      try {
        return {date, facilities: await this.getFacilities(date)};
      } catch {
        return {date, facilities: null};
      }
    }));
  }

  // ── Entities ─────────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: PARK_NAME,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: PARK_LOCATION,
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const park: Entity = {
      id: PARK_ID,
      name: PARK_NAME,
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: PARK_LOCATION,
    } as Entity;

    const attractions = (await this.getAttractions()).map((attraction): Entity => ({
      id: attraction.key,
      name: attraction.nameEn === null ? {ja: attraction.nameJa} : {ja: attraction.nameJa, en: attraction.nameEn},
      entityType: 'ATTRACTION',
      // The three the page gives a running state are transport: a cruise, a tour bus and a train.
      attractionType: attraction.kind === 'wait' ? AttractionTypeEnum.RIDE : AttractionTypeEnum.TRANSPORT,
      parentId: PARK_ID,
      parkId: PARK_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
    } as Entity));

    return [park, ...attractions];
  }

  // ── Live data ────────────────────────────────────────────────

  /**
   * The rides speak for now only inside the hours of their area for today
   * (see the note above the file). Today's hours are needed to tell, so a
   * day that cannot be read fails this rather than let the statuses through
   * unchecked. Nothing is published then, and nothing is kept.
   */
  protected async buildLiveData(): Promise<LiveData[]> {
    const now = new Date();
    const today = formatDate(now, this.timezone);
    const [attractions, statuses, facilities] = await Promise.all([this.getAttractions(), this.getStatuses(), this.getFacilities(today)]);
    const nowMs = now.getTime();
    const open = this.rideHours(facilities, today).some((hours) => Date.parse(hours.openingTime) <= nowMs && nowMs <= Date.parse(hours.closingTime));
    return seaParadiseLiveData(attractions, statuses, open);
  }

  // ── Schedules ────────────────────────────────────────────────

  /**
   * The park's hours are the island's. Each ride carries the hours of the
   * area it is in, which are the hours its status is judged against. The
   * cruise, the tour bus and the sea train are given no hours of their own.
   * One unreadable day costs that day, never the schedule.
   */
  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const [attractions, days] = await Promise.all([this.getAttractions(), this.getScheduleDays()]);

    const island: ScheduleEntry[] = [];
    const rides: ScheduleEntry[] = [];
    for (const {date, facilities} of days) {
      if (!facilities) continue;
      const hoursOf = (heading: string): SpHours | null => {
        const facility = facilities.find((candidate) => candidate.heading === heading);
        return facility ? facilityHours(facility, date, this.timezone) : null;
      };
      const islandHours = hoursOf(ISLAND);
      if (islandHours) island.push({date, type: ScheduleTypeEnum.OPERATING, ...islandHours});
      const ridesHours = hoursOf(PLEASURE_LAND);
      if (ridesHours) rides.push({date, type: ScheduleTypeEnum.OPERATING, ...ridesHours});
    }

    return [
      {id: PARK_ID, schedule: island} as EntitySchedule,
      ...attractions
        .filter((attraction) => attraction.kind === 'wait')
        .map((attraction) => ({id: attraction.key, schedule: rides.map((entry) => ({...entry}))}) as EntitySchedule),
    ];
  }
}
