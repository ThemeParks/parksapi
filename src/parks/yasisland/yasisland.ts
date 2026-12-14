import {Destination, DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {destinationController} from '../../destinationRegistry.js';
import {AttractionTypeEnum, ScheduleTypeEnum} from '@themeparks/typelib';
import type {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {addDays, formatDate, localFromFakeUtc, rollPastMidnightClose} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';

/**
 * Yas Island, Abu Dhabi.
 *
 * Upstream feeds, all keyed by a per-park "tenant" code:
 *
 * - a content feed: every ride on the island, one row each, with the park's
 *   tenant code and (for rides that report a queue) a `rideWaitTimeId`
 * - two more content feeds, for shows: one lists the shows, the other the
 *   park's characters, among them its animal presentations
 * - a wait feed per park: a status string and two queue lengths per ride
 * - a timings feed per park: one row per calendar day
 *
 * The content feeds are the entity list. The wait feed only decorates it,
 * joined on `rideWaitTimeId` within one park.
 */

/** A park served by this destination. */
export type YasPark = {
  /** Upstream tenant code, as the feeds spell it. Case-sensitive upstream. */
  tenant: string;
  /** Entity id of the park. */
  id: string;
  name: string;
  latitude: number;
  longitude: number;
};

/**
 * The parks this destination publishes. A park whose wait feed carries no
 * readings of its own is here for its entities and hours alone (SeaWorld Abu
 * Dhabi today), and picks up live data if its rides ever carry a wait id.
 */
export const YAS_PARKS: readonly YasPark[] = [
  {
    tenant: 'FWB2C',
    id: 'ferrariworldabudhabi',
    name: 'Ferrari World Abu Dhabi',
    latitude: 24.4837,
    longitude: 54.6070,
  },
  {
    tenant: 'WBWB2C',
    id: 'warnerbrosworldabudhabi',
    name: 'Warner Bros. World Abu Dhabi',
    latitude: 24.4911,
    longitude: 54.5993,
  },
  {
    tenant: 'SWADB2C',
    id: 'seaworldabudhabi',
    name: 'SeaWorld Abu Dhabi',
    latitude: 24.485668,
    longitude: 54.618535,
  },
];

const DESTINATION_ID = 'yasisland';

/** One row of the content feed (only the fields read here). */
export type YasContentRide = {
  id?: string | null;
  appTitle?: string | null;
  tenantInfo?: string | null;
  active?: string | null;
  templateName?: string | null;
  rideWaitTimeId?: string | number | null;
  /** How the park types the row. SeaWorld types its rides apart from its play structures. */
  subTypeKey?: string | null;
  /** A show's window, as "09:00". The same on every show: not a performance time. */
  startTime?: string | null;
  endTime?: string | null;
  latitude?: string | number | null;
  longitude?: string | number | null;
  minHeight?: string | number | null;
  maxHeight?: string | number | null;
};

/** One row of a park's wait feed. Every value is a string upstream. */
export type YasWaitRow = {
  RideID?: string | number | null;
  RideName?: string | null;
  RideStatus?: string | null;
  /** Queue length in minutes for the standard ticket. */
  BronzeStatus?: string | number | null;
  /** Queue length in minutes for the tickets that include the faster line. */
  SilverGoldStatus?: string | number | null;
  /** "1" when the whole park is shut. Only some parks send it. */
  ParkClosed?: string | number | null;
};

/** One row of a park's timings feed. */
export type YasTiming = {
  start?: string | null;
  end?: string | null;
  extendedProps?: {
    isOpeningHours?: boolean | null;
    isClosed?: boolean | null;
  } | null;
};

/**
 * Whether the park is inside its published hours right now.
 * `unknown` means the timings feed gave nothing for today, which is not the
 * same as closed and must not be treated as closed.
 */
export type YasParkWindow = 'open' | 'closed' | 'unknown';

type ScheduleEntry = EntitySchedule['schedule'][number];

// ── Pure helpers (exported for tests) ──────────────────────────

/**
 * Rows of the wait feed, whichever envelope they arrive in.
 *
 * The feed has been seen as a bare array and as `{responseHeader, $rootArray}`.
 * A failure arrives as an object with no rows (`{status: 400, error: ...}`, or
 * a `responseHeader` whose code is not 200), sometimes with HTTP 200. All of
 * those mean "no reading", so they give no rows rather than an error.
 */
export function yasWaitRows(body: unknown): YasWaitRow[] {
  if (Array.isArray(body)) return body.filter(isObject) as YasWaitRow[];
  if (!isObject(body)) return [];
  const header = (body as any).responseHeader;
  if (isObject(header) && header.code != null && String(header.code) !== '200') return [];
  const rows = (body as any).$rootArray;
  return Array.isArray(rows) ? (rows.filter(isObject) as YasWaitRow[]) : [];
}

function isObject(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * The English half of a status string, upper-cased.
 * Statuses are sometimes bilingual, written `ENGLISH / عربي`.
 */
export function yasStatusText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.split(' / ')[0].trim().replace(/\s+/g, ' ').toUpperCase();
}

type RideState = 'OPERATING' | 'OPERATING_NO_QUEUE' | 'DOWN' | 'CLOSED';

/**
 * Map a status string to a state. Anything not recognised is CLOSED: an
 * unknown string must never publish a ride as open.
 */
export function yasRideState(raw: unknown): {state: RideState; known: boolean} {
  const text = yasStatusText(raw);
  if (text === 'ACTIVE') return {state: 'OPERATING', known: true};
  // A ride sold by timed ticket: open, but its queue numbers are placeholders.
  if (text === 'TICKETS AVAILABLE') return {state: 'OPERATING_NO_QUEUE', known: true};
  if (text === 'UNAVAILABLE') return {state: 'DOWN', known: true};
  // "RIDE OPENS AT 11:00 AM": scheduled to open later today.
  if (text.startsWith('RIDE OPENS AT')) return {state: 'CLOSED', known: true};
  if (text === 'CLOSED' || text === '') return {state: 'CLOSED', known: true};
  return {state: 'CLOSED', known: false};
}

/**
 * A queue length in whole minutes, or null when the value is not one.
 * Upstream sends strings; an empty string is not zero.
 */
export function yasMinutes(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  if (typeof raw !== 'string' || !/^\s*\d+(\.\d+)?\s*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** The content feed's rides for one park: titled, active, with an id. */
export function yasParkRides(content: YasContentRide[], tenant: string): YasContentRide[] {
  const seen = new Set<string>();
  return content.filter((row) => {
    if (!isObject(row) || row.tenantInfo !== tenant) return false;
    if (row.templateName != null && row.templateName !== 'Ride') return false;
    if (typeof row.id !== 'string' || !row.id) return false;
    if (typeof row.appTitle !== 'string' || !row.appTitle.trim()) return false;
    if (row.active != null && String(row.active) !== '1') return false;
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

/** A coordinate pair when both values are numbers inside the island's region. */
export function yasLocation(row: YasContentRide): {latitude: number; longitude: number} | undefined {
  const lat = toNumber(row.latitude);
  const lng = toNumber(row.longitude);
  if (lat === null || lng === null) return undefined;
  // The feed carries test values (text in a coordinate, swapped pairs). Only a
  // point near the island is believed.
  if (lat < 24 || lat > 25 || lng < 54 || lng > 55) return undefined;
  return {latitude: lat, longitude: lng};
}

function toNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * What a content row is published as. The island's parks type nothing but
 * their rides; SeaWorld also lists play structures and a midway, and types
 * them apart from its rides.
 */
export function yasAttractionType(row: YasContentRide): AttractionTypeEnum {
  const type = row.subTypeKey;
  const ride = type == null || !type.startsWith('Swad-') || type === 'Swad-Ride';
  return ride ? AttractionTypeEnum.RIDE : AttractionTypeEnum.OTHER;
}

/**
 * A park's shows: the titled, active rows of the shows feed, and the
 * presentations among its characters. A habitat or a feeding there is not a
 * show.
 */
export function yasParkShows(shows: YasContentRide[], characters: YasContentRide[], tenant: string): YasContentRide[] {
  const out: YasContentRide[] = [];
  const seen = new Set<string>();
  for (const row of [...shows, ...characters.filter((c) => c.subTypeKey === 'Swad-Presentation')]) {
    if (!isObject(row) || row.tenantInfo !== tenant || !isShowId(row.id)) continue;
    if (typeof row.appTitle !== 'string' || !row.appTitle.trim()) continue;
    if (row.active != null && String(row.active) !== '1') continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

function isShowId(id: unknown): id is string {
  return typeof id === 'string' && !!id;
}

/** The comparison key of a ride's name: case, spacing and punctuation aside. */
function nameKey(value: unknown): string {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') : '';
}

/**
 * Whether a wait feed is the park's own: true when it is empty, or when one
 * of its rows names a ride of that park.
 *
 * It has to be asked. Asked for one tenant, the gateway has answered with
 * another park's ride list, and wait ids are only unique within a park: a
 * feed like that must never be joined by id, or one park's queues are
 * published on another's rides.
 */
export function yasFeedIsParkOwn(rides: YasContentRide[], rows: YasWaitRow[]): boolean {
  const titles = new Set(rides.map((ride) => nameKey(ride.appTitle)));
  return rows.length === 0 || rows.some((row) => titles.has(nameKey(row.RideName)));
}

function hasWaitId(ride: YasContentRide): boolean {
  return ride.rideWaitTimeId != null && String(ride.rideWaitTimeId).trim() !== '';
}

/**
 * Live data for one park.
 *
 * - A ride with no `rideWaitTimeId`, or whose id is missing from the wait feed,
 *   gets no entry at all. Missing is "no reading", never CLOSED.
 * - A row's queue numbers are published only when its status is ACTIVE. Rows in
 *   other states still carry numbers, left over or placeholder.
 * - The wait feed has no timestamp and keeps its last daytime values after the
 *   park shuts, so outside the published hours every ride is CLOSED. When the
 *   hours for today are unknown the feed is published as it stands.
 */
export function yasParkLiveData(
  rides: YasContentRide[],
  rows: YasWaitRow[],
  window: YasParkWindow,
  onUnknownStatus?: (status: string) => void,
): LiveData[] {
  const byWaitId = new Map<string, YasWaitRow>();
  for (const row of rows) {
    if (row.RideID == null || String(row.RideID).trim() === '') continue;
    const key = String(row.RideID).trim();
    if (!byWaitId.has(key)) byWaitId.set(key, row);
  }

  const out: LiveData[] = [];
  for (const ride of rides) {
    if (ride.rideWaitTimeId == null || String(ride.rideWaitTimeId).trim() === '') continue;
    const row = byWaitId.get(String(ride.rideWaitTimeId).trim());
    if (!row) continue;

    const parkShut = window === 'closed' || String(row.ParkClosed ?? '').trim() === '1';
    if (parkShut) {
      out.push({id: String(ride.id), status: 'CLOSED'} as LiveData);
      continue;
    }

    const {state, known} = yasRideState(row.RideStatus);
    if (!known && onUnknownStatus) onUnknownStatus(String(row.RideStatus));

    if (state !== 'OPERATING') {
      const status = state === 'OPERATING_NO_QUEUE' ? 'OPERATING' : state;
      out.push({id: String(ride.id), status} as LiveData);
      continue;
    }

    const ld: LiveData = {id: String(ride.id), status: 'OPERATING'} as LiveData;
    const standby = yasMinutes(row.BronzeStatus);
    const fast = yasMinutes(row.SilverGoldStatus);
    if (standby !== null || fast !== null) {
      ld.queue = {};
      if (standby !== null) ld.queue.STANDBY = {waitTime: standby};
      if (fast !== null) ld.queue.PAID_STANDBY = {waitTime: fast};
    }
    out.push(ld);
  }
  return out;
}

/**
 * Operating hours from a park's timings rows.
 *
 * Times are the park's wall-clock time with a `Z` on the end. They are not UTC:
 * `10:00:00Z` is ten in the morning in Abu Dhabi. The day an entry belongs to
 * is therefore the date written in `start`, read as it stands.
 */
export function yasSchedule(timings: YasTiming[], tz: string): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  const seen = new Set<string>();
  for (const row of timings) {
    if (!isObject(row)) continue;
    const props = row.extendedProps;
    if (!props || props.isOpeningHours !== true || props.isClosed === true) continue;
    if (!isFakeUtc(row.start) || !isFakeUtc(row.end)) continue;

    const date = row.start.slice(0, 10);
    const openingTime = localFromFakeUtc(row.start, tz);
    let closingTime = localFromFakeUtc(row.end, tz);
    // A close after midnight stamped with the opening date.
    closingTime = rollPastMidnightClose(openingTime, closingTime, tz) ?? closingTime;
    if (!(Date.parse(closingTime) > Date.parse(openingTime))) continue;

    const key = `${date}|${openingTime}|${closingTime}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({date, type: ScheduleTypeEnum.OPERATING, openingTime, closingTime});
  }
  return out;
}

function isFakeUtc(x: unknown): x is string {
  return typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?$/i.test(x);
}

/**
 * Whether `now` falls inside the park's hours.
 *
 * Looks at the entries dated today and yesterday (a close after midnight
 * belongs to the day before). The window opens `leadMinutes` early, because
 * rides load before the published opening time.
 */
export function yasParkWindow(
  schedule: ScheduleEntry[],
  now: Date,
  tz: string,
  leadMinutes: number,
): YasParkWindow {
  const today = formatDate(now, tz);
  const yesterday = formatDate(addDays(now, -1), tz);
  const nowMs = now.getTime();

  let sawToday = false;
  for (const entry of schedule) {
    if (entry.type !== 'OPERATING') continue;
    if (entry.date !== today && entry.date !== yesterday) continue;
    if (entry.date === today) sawToday = true;
    const open = Date.parse(entry.openingTime) - leadMinutes * 60_000;
    const close = Date.parse(entry.closingTime);
    if (Number.isFinite(open) && Number.isFinite(close) && nowMs >= open && nowMs <= close) {
      return 'open';
    }
  }
  return sawToday ? 'closed' : 'unknown';
}

// ── Destination ────────────────────────────────────────────────

@destinationController({category: 'Yas Island'})
export class YasIsland extends Destination {
  /** Base URL of the API gateway, no trailing slash. */
  @config apiBase: string = '';
  /** Subscription key for the content feed. */
  @config contentKey: string = '';
  /** Subscription key for the wait feed. */
  @config waitKey: string = '';
  @config contentLanguage: string = 'en';
  @config timezone: string = 'Asia/Dubai';
  /** Days of opening hours to request, from today. */
  @config scheduleDays: number = 90;
  /** Minutes before the published opening that rides count as open. */
  @config openLeadMinutes: number = 30;

  private warnedStatuses = new Set<string>();
  private warnedFeeds = new Set<string>();

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('YASISLAND');
  }

  // ── HTTP ─────────────────────────────────────────────────────

  @http({cacheSeconds: 43200})
  async fetchRides(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/bff/search/${this.contentLanguage}/rides`,
      headers: {'ocp-apim-subscription-key': this.contentKey},
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 60, healthCheckArgs: ['FWB2C']})
  async fetchWaitTimes(tenant: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/v1/guests/rides`,
      queryParams: {tenantid: tenant},
      headers: {'ocp-apim-subscription-key': this.waitKey},
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200})
  async fetchShows(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/bff/search/${this.contentLanguage}/shows`,
      headers: {'ocp-apim-subscription-key': this.contentKey},
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200})
  async fetchCharacters(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/bff/search/${this.contentLanguage}/characters`,
      headers: {'ocp-apim-subscription-key': this.contentKey},
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, healthCheckArgs: ['FWB2C', '{today}', '{date+7}']})
  async fetchTimings(tenant: string, fromDate: string, toDate: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/v1/sharePoint/gettimings`,
      queryParams: {tenantid: tenant, fromDate, toDate},
      options: {json: true},
    } as any as HTTPObj;
  }

  // ── Cached data ──────────────────────────────────────────────

  @cache({ttlSeconds: 43200})
  async getRides(): Promise<YasContentRide[]> {
    const resp = await this.fetchRides();
    const data = await resp.json();
    if (!Array.isArray(data)) throw new Error('YasIsland: content feed did not return a list');
    return data;
  }

  @cache({ttlSeconds: 43200})
  async getShows(): Promise<YasContentRide[]> {
    const resp = await this.fetchShows();
    const data = await resp.json();
    // An error body served with HTTP 200 must not be stored as an empty list.
    if (!Array.isArray(data)) throw new Error('YasIsland: shows feed did not return a list');
    return data;
  }

  @cache({ttlSeconds: 43200})
  async getCharacters(): Promise<YasContentRide[]> {
    const resp = await this.fetchCharacters();
    const data = await resp.json();
    // An error body served with HTTP 200 must not be stored as an empty list.
    if (!Array.isArray(data)) throw new Error('YasIsland: characters feed did not return a list');
    return data;
  }

  @cache({ttlSeconds: 60})
  async getWaitRows(tenant: string): Promise<YasWaitRow[]> {
    const resp = await this.fetchWaitTimes(tenant);
    return yasWaitRows(await resp.json());
  }

  /**
   * A park's opening hours from today (the park's own day) onwards.
   * Cached per start date, so the request window moves with the calendar.
   */
  @cache({ttlSeconds: 43200})
  async getSchedule(tenant: string, fromDate: string, toDate: string): Promise<ScheduleEntry[]> {
    const resp = await this.fetchTimings(tenant, fromDate, toDate);
    const data = await resp.json();
    const rows = data?.parkTimingslist?.parkTimings;
    return yasSchedule(Array.isArray(rows) ? rows : [], this.timezone);
  }

  private async getParkSchedule(park: YasPark): Promise<ScheduleEntry[]> {
    const now = new Date();
    // Start a day back so a close after midnight is still in the window.
    const fromDate = formatDate(addDays(now, -1), this.timezone);
    const toDate = formatDate(addDays(now, Number(this.scheduleDays) || 90), this.timezone);
    return this.getSchedule(park.tenant, fromDate, toDate);
  }

  // ── Entities ─────────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: 'Yas Island',
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: 24.4888, longitude: 54.6035},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const [content, shows, characters] = await Promise.all([this.getRides(), this.getShows(), this.getCharacters()]);
    const entities: Entity[] = [];

    for (const park of YAS_PARKS) {
      entities.push({
        id: park.id,
        name: park.name,
        entityType: 'PARK',
        parentId: DESTINATION_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
        location: {latitude: park.latitude, longitude: park.longitude},
      } as Entity);

      entities.push(...this.mapEntities(yasParkRides(content, park.tenant), {
        idField: (row) => String(row.id),
        nameField: (row) => String(row.appTitle).trim(),
        entityType: 'ATTRACTION',
        parentIdField: () => park.id,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
        transform: (entity, row) => {
          (entity as any).attractionType = yasAttractionType(row);
          const location = yasLocation(row);
          if (location) entity.location = location;
          const tags = [];
          const min = toNumber(row.minHeight);
          if (min !== null && min > 0) tags.push(TagBuilder.minimumHeight(min, 'cm'));
          const max = toNumber(row.maxHeight);
          if (max !== null && max > 0) tags.push(TagBuilder.maximumHeight(max, 'cm'));
          if (tags.length) entity.tags = tags;
          return entity;
        },
      }));

      for (const show of yasParkShows(shows, characters, park.tenant)) {
        entities.push({
          id: String(show.id),
          name: String(show.appTitle).trim(),
          entityType: 'SHOW',
          parentId: park.id,
          destinationId: DESTINATION_ID,
          timezone: this.timezone,
        } as Entity);
      }
    }

    return entities;
  }

  // ── Live data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const content = await this.getRides();
    const now = new Date();

    // A park whose rides carry no wait id has nothing to join a wait row to,
    // so its feed is not asked for at all: one park's feed answers with
    // another park's rides, and there is no sense in polling it.
    const asked = YAS_PARKS
      .map((park) => ({park, rides: yasParkRides(content, park.tenant)}))
      .filter(({rides}) => rides.some(hasWaitId));

    // Each park is read on its own, so one park's feed failing does not take
    // the other park's readings down with it. All of them failing is an error.
    const perPark = await Promise.allSettled(asked.map(async ({park, rides}) => {
      const [rows, window] = await Promise.all([
        this.getWaitRows(park.tenant),
        this.getParkWindow(park, now),
      ]);
      if (!yasFeedIsParkOwn(rides, rows)) {
        if (!this.warnedFeeds.has(park.tenant)) {
          this.warnedFeeds.add(park.tenant);
          console.warn(`[YasIsland] ${park.name}: its wait feed names none of its rides, so it is not the park's own. No live data published for it`);
        }
        return [];
      }
      return yasParkLiveData(rides, rows, window, (status) => {
        if (this.warnedStatuses.has(status)) return;
        this.warnedStatuses.add(status);
        console.warn(`[YasIsland] unknown ride status "${status}" published as CLOSED`);
      });
    }));

    const failed = perPark.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length === perPark.length && failed.length > 0) throw failed[0].reason;
    return perPark.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  }

  /** A failed or empty timings fetch is "unknown", so it cannot close a park. */
  private async getParkWindow(park: YasPark, now: Date): Promise<YasParkWindow> {
    try {
      const schedule = await this.getParkSchedule(park);
      return yasParkWindow(schedule, now, this.timezone, Number(this.openLeadMinutes) || 0);
    } catch {
      return 'unknown';
    }
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const out: EntitySchedule[] = [];
    let firstFailure: unknown;
    let failed = 0;
    // Each park is read on its own, so one park's timings failing does not
    // take the other parks' hours down with it. All of them failing is an error.
    for (const park of YAS_PARKS) {
      try {
        const schedule = await this.getParkSchedule(park);
        out.push({id: park.id, schedule} as EntitySchedule);
      } catch (err) {
        if (failed === 0) firstFailure = err;
        failed++;
        console.warn(`[YasIsland] ${park.name}: timings fetch failed, no schedule published for it this run: ${(err as Error).message}`);
      }
    }
    if (failed === YAS_PARKS.length) throw firstFailure;
    return out;
  }
}
