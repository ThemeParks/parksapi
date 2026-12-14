/**
 * Nagashima Spa Land and Tokyo Joypolis on the Platinum Map feed.
 *
 * Both parks publish their waits on one digital-map platform. Four requests
 * serve a park:
 *
 * - a wait feed: one row per spot that reports anything, with a wait number,
 *   the time it was stamped, and flags for a ride the park has paused or closed;
 * - a per-spot request: the spot's name, its place and the map's categories
 *   for it. A spot is a ride when one of those is a category the park files
 *   its rides under;
 * - the park's monthly calendar, where the park has one on the web;
 * - a crowd-status feed on the platform's file CDN, where the park shows
 *   labels on its rides instead of waits ("under inspection", "suspended",
 *   "opens at 11:00", a crowd level). What each label means for the ride is
 *   the park's own label set, written out per park (NAGASHIMA_CROWD_TABLE).
 *
 * Two things about the feed decide how it is read:
 *
 * - a row's `statusType` is the kind of status the spot shows, not whether
 *   it is running. The map's own code names the kinds: 1 a crowd level,
 *   2 a waiting time. A row with 0 takes the kind set on the spot. The map
 *   draws a wait only for kind 2, so only kind 2 is published as a wait;
 *   whether a ride is running is read from the flags, the wait and the
 *   park's hours;
 * - the rows outlive the day. Hours after the park shut, rides still show the
 *   wait they were last stamped with, and "0 minute" rows linger for weeks.
 *   Outside published hours every ride is closed; inside them a row counts
 *   only when it was stamped that day. Where no hours are published, a row
 *   counts only while its stamp is recent.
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
import {addDays, constructDateTime, formatDate} from '../../datetime.js';

// ── Types ───────────────────────────────────────────────────────

/** One row of a park's wait feed. */
export type PlatinumWaitRow = {
  spotId?: number | null;
  /** The kind of status the spot shows: 1 a crowd level, 2 a waiting time, 0 the spot's own setting. */
  statusType?: number | null;
  /** The wait in minutes. */
  waitingTime?: number | null;
  /** 0 is a number of minutes, 1 "at most" (the map writes 以下), 2 "at least" (以上). */
  waitingTimeType?: number | null;
  /** Whether the park is showing the wait. */
  waitingTimeVisible?: boolean | null;
  isTemporallyClosed?: boolean | null;
  isTemporallyPaused?: boolean | null;
  /** When the park last stamped the row, as an ISO string in UTC. */
  waitingTimeUpdatedAt?: string | null;
};

/** One spot of the map, as the per-spot request states it (the fields read here). */
export type PlatinumSpot = {
  id: number;
  title: string;
  lat?: number | null;
  lng?: number | null;
  categories?: string[] | null;
  /** The kind of status the spot shows when its row does not say: 1 a crowd level, 2 a waiting time, 0 neither. */
  statusKind?: number | null;
};

/** One item of a park's crowd-status feed: the label a crowd-status spot shows. */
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

/** What a label means for the ride, per label value. */
export type PlatinumCrowdSet = {
  /** How long the map shows a label, in hours; 0 is no limit. */
  validHours: number;
  statuses: Record<number, 'OPERATING' | 'DOWN' | 'CLOSED'>;
};

/** A park's label sets by `configId`. Key 0 is the map's default set. */
export type PlatinumCrowdTable = Record<number, PlatinumCrowdSet>;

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
 */
export function platinumRides(spots: PlatinumSpot[], rideCategories: string[]): PlatinumSpot[] {
  const seen = new Set<number>();
  return spots
    .filter((spot) => {
      if (!isObject(spot) || typeof spot.id !== 'number' || !Number.isFinite(spot.id)) return false;
      if (typeof spot.title !== 'string' || !spot.title.trim()) return false;
      if (!(spot.categories ?? []).some((category) => rideCategories.includes(category))) return false;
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
 * spot has its number drawn as a wait; a crowd-level spot shows a level from
 * another feed, and its row's number is not shown at all.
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

/** The items of a crowd-status feed. Anything without an `items` list is no items. */
export function platinumCrowdItems(body: unknown): PlatinumCrowdItem[] {
  const items = isObject(body) ? body.items : undefined;
  return Array.isArray(items) ? (items.filter(isObject) as PlatinumCrowdItem[]) : [];
}

/**
 * What a crowd-status label says about a ride right now, or null when it says
 * nothing.
 *
 * The label counts only while the park is not shut, when it was set on
 * today's date in the park, and within its set's `validHours` (the map stops
 * showing it after that). The feed keeps labels for months: "suspended" set
 * on 23 November was still there on 14 December. A closed or paused flag
 * wins over the label. A label the table does not know, and value 0 (no
 * label), say nothing.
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
 * Live data for a park's rides.
 *
 * - outside the park's hours every listed ride is CLOSED;
 * - a crowd-status ride (any kind but 2) whose label is current takes its
 *   status from the label (see platinumCrowdStatus);
 * - a ride the feed does not list gets no entry at all;
 * - a ride the park has closed, and a row that is not current (see
 *   platinumRowIsCurrent), are CLOSED, whatever number or flag the row still
 *   carries;
 * - a ride the park has paused, on a current row, is DOWN;
 * - a visible wait on a current waiting-time row (kind 2) is OPERATING with
 *   its number, "at most 15" and "15 or more" published as 15;
 * - any other current row (a crowd level, or no kind) gets no entry. The map
 *   shows no wait for it, and the row does not say whether the ride is running;
 * - anything else is CLOSED.
 */
export function platinumLiveData(
  rides: PlatinumSpot[],
  rows: PlatinumWaitRow[],
  window: PlatinumWindow,
  now: Date,
  staleMinutes = 60,
  timezone = 'Asia/Tokyo',
  crowd: {items: PlatinumCrowdItem[]; table: PlatinumCrowdTable} = {items: [], table: {}},
): LiveData[] {
  const byId = new Map<number, PlatinumWaitRow>();
  for (const row of rows) {
    if (typeof row.spotId === 'number' && !byId.has(row.spotId)) byId.set(row.spotId, row);
  }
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
    if (window !== 'closed' && platinumRowKind(row, ride) !== PLATINUM_KIND_WAIT) {
      const item = crowdById.get(ride.id);
      const status = item ? platinumCrowdStatus(item, crowd.table, window, now, timezone) : null;
      if (status) {
        out.push({id, status} as LiveData);
        continue;
      }
    }
    if (!platinumRowIsCurrent(row, window, now, staleMs, timezone) || row.isTemporallyClosed) {
      out.push({id, status: 'CLOSED'} as LiveData);
      continue;
    }
    if (row.isTemporallyPaused) {
      out.push({id, status: 'DOWN'} as LiveData);
      continue;
    }
    if (platinumRowKind(row, ride) !== PLATINUM_KIND_WAIT) continue;
    const waitTime = platinumMinutes(row.waitingTime);
    if (row.waitingTimeVisible && waitTime !== null) {
      out.push({id, status: 'OPERATING', queue: {STANDBY: {waitTime}}} as LiveData);
    } else {
      out.push({id, status: 'CLOSED'} as LiveData);
    }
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

// ── Shared base class (not registered as a destination) ────────

@config
class PlatinumMapBase extends Destination {
  /** Base URL of the digital-map platform, no trailing slash. */
  @config apiBase: string = '';
  /** Base URL of the platform's file CDN, which serves the crowd-status feed, no trailing slash. Unset: no crowd status. */
  @config cdnBase: string = '';
  /** Address of the park's monthly calendar page, which takes `ym=YYYYMM`. Unset: no hours. */
  @config scheduleUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';
  /** How long a stamped wait row still counts where there are no hours to judge by. */
  @config staleMinutes: number = 60;

  /** The park's map on the platform. */
  protected mapId: number = 0;
  protected destinationId: string = '';
  protected parkId: string = '';
  protected parkName: string = '';
  protected latitude: number = 0;
  protected longitude: number = 0;
  /** The map categories that mark a spot as a ride, as the map spells them. */
  protected rideCategories: string[] = [];
  /** The map's public page name, sent as the referring page for the crowd-status feed. */
  protected mapSlug: string = '';
  /** What the park's crowd-status labels mean. Empty: the park shows none, and the feed is not asked for. */
  protected crowdTable: PlatinumCrowdTable = {};

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PLATINUMMAP');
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

  /** The labels the map shows on crowd-status spots, asked for as the map's page asks for them. */
  @http({cacheSeconds: 60, healthCheckArgs: []})
  async fetchCrowdStatus(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.cdnBase}/maps/${this.mapId}/crowdstatus.json.gz`,
      headers: {
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        referer: `${this.apiBase}/d/${this.mapSlug}`,
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 1})
  async fetchSpot(spotId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/map/api/maps/${this.mapId}/spot/${spotId}`,
      options: {json: true},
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

  // ── Cached Data ──────────────────────────────────────────────

  @cache({ttlSeconds: 60})
  async getWaitRows(): Promise<PlatinumWaitRow[]> {
    const data = await (await this.fetchWaitingTime()).json();
    return platinumWaitRows(data);
  }

  /** The crowd-status labels, where the park shows any and the CDN is set. */
  @cache({ttlSeconds: 60})
  async getCrowdItems(): Promise<PlatinumCrowdItem[]> {
    if (!this.cdnBase || !Object.keys(this.crowdTable).length) return [];
    return platinumCrowdItems(await (await this.fetchCrowdStatus()).json());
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
      try {
        const data = await (await this.fetchSpot(id)).json();
        const spot = isObject(data) ? data.spot : undefined;
        if (!isObject(spot) || spot.id !== id || typeof spot.title !== 'string') continue;
        const lat = typeof spot.lat === 'number' && Number.isFinite(spot.lat) ? spot.lat : null;
        const lng = typeof spot.lng === 'number' && Number.isFinite(spot.lng) ? spot.lng : null;
        spots.push({
          id,
          title: spot.title,
          lat,
          lng,
          categories: Array.isArray(spot.categories) ? spot.categories.filter((c: unknown) => typeof c === 'string') : [],
          statusKind: typeof spot.spotOperationalStatusType === 'number' ? spot.spotOperationalStatusType : null,
        });
      } catch {
        // a spot the map no longer has
      }
    }
    return spots;
  }

  /** This park's rides, from the map's categories. */
  @cache({ttlSeconds: 43200})
  async getRides(): Promise<PlatinumSpot[]> {
    return platinumRides(await this.getSpots(), this.rideCategories);
  }

  /** Opening hours for this month and the next, where the park publishes a calendar. */
  @cache({ttlSeconds: 43200})
  async getSchedule(): Promise<ScheduleEntry[]> {
    if (!this.scheduleUrl) return [];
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
      name: this.parkName,
      entityType: 'PARK',
      parentId: this.destinationId,
      destinationId: this.destinationId,
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity;

    const attractions = (await this.getRides()).map((ride): Entity => {
      const entity: Entity = {
        id: String(ride.id),
        name: platinumRideTitle(ride.title),
        entityType: 'ATTRACTION',
        attractionType: AttractionTypeEnum.RIDE,
        parentId: this.parkId,
        destinationId: this.destinationId,
        timezone: this.timezone,
      } as Entity;
      if (ride.lat !== null && ride.lng !== null) entity.location = {latitude: ride.lat, longitude: ride.lng};
      return entity;
    });

    return [park, ...attractions];
  }

  // ── Live Data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const now = new Date();
    const [rides, rows, window, items] = await Promise.all([
      this.getRides(),
      this.getWaitRows(),
      this.getParkWindow(now),
      this.getCrowdItemsOrNone(),
    ]);
    return platinumLiveData(rides, rows, window, now, Number(this.staleMinutes) || 0, this.timezone, {items, table: this.crowdTable});
  }

  /** A failed crowd-status feed is no labels: the waits and flags still stand. */
  private async getCrowdItemsOrNone(): Promise<PlatinumCrowdItem[]> {
    try {
      return await this.getCrowdItems();
    } catch {
      return [];
    }
  }

  /** A failed calendar is "unknown", so it cannot close a park. */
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
 *
 * Statuses marked "assumed" were not confirmed by the park's meaning.
 */
export const NAGASHIMA_CROWD_TABLE: PlatinumCrowdTable = {
  // The default set (configId 0, the map's set 159).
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
 * restaurants, gates and the rest carry other categories.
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
    this.mapSlug = 'nagashima-resort';
    this.crowdTable = NAGASHIMA_CROWD_TABLE;
  }
}

/**
 * Tokyo Joypolis, Odaiba. Its map files rides under Attractions. The park
 * publishes no calendar this code can read: its rides are judged by their
 * stamps instead, which after the close all read invisible. Read after the
 * close, its rows and spots carried no kind (0), and for those the map draws
 * no wait; this publishes a wait only once a row says it is a waiting time.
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
    this.mapSlug = 'joypolis';
  }
}
