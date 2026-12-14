/**
 * Nagashima Spa Land and Tokyo Joypolis on the Platinum Map feed.
 *
 * Both parks publish their waits on one digital-map platform. Three requests
 * serve a park:
 *
 * - a wait feed: one row per spot that reports anything, with a wait number,
 *   the time it was stamped, and flags for a ride the park has paused or closed;
 * - a per-spot request: the spot's name, its place and the map's categories
 *   for it. A spot is a ride when one of those is a category the park files
 *   its rides under;
 * - the park's monthly calendar, where the park has one on the web.
 *
 * Two things about the feed decide how it is read:
 *
 * - a row's `statusType` is the kind of status the spot reports (a wait,
 *   ticket distribution, crowd), not whether it is running. Whether it is
 *   running is read from the flags, the wait and the park's hours, and only
 *   a wait row's number is published as a wait;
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
  /** The kind of status the spot reports: 1 a wait, 2 ticket distribution, 0 a crowd level. */
  statusType?: number | null;
  /** The wait in minutes. */
  waitingTime?: number | null;
  /** 0 is a number of minutes, 1 "under", 2 "at least". */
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
};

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

/** `statusType` of a row that reports a standby wait. */
export const PLATINUM_STATUS_WAIT = 1;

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
 * Live data for a park's rides.
 *
 * - a ride the feed does not list gets no entry at all;
 * - a ride the park has closed, and a row that is not current (see
 *   platinumRowIsCurrent), are CLOSED, whatever number or flag the row still
 *   carries;
 * - a ride the park has paused, on a current row, is DOWN;
 * - a visible wait on a current row that reports a wait (`statusType` 1) is
 *   OPERATING with its number, "under 10" and "10 or more" published as 10;
 * - a current row that reports something other than a wait (ticket
 *   distribution, a crowd level) gets no entry. Its number is not known to
 *   be a standby wait, and the row does not say whether the ride is running;
 * - anything else is CLOSED.
 */
export function platinumLiveData(
  rides: PlatinumSpot[],
  rows: PlatinumWaitRow[],
  window: PlatinumWindow,
  now: Date,
  staleMinutes = 60,
  timezone = 'Asia/Tokyo',
): LiveData[] {
  const byId = new Map<number, PlatinumWaitRow>();
  for (const row of rows) {
    if (typeof row.spotId === 'number' && !byId.has(row.spotId)) byId.set(row.spotId, row);
  }
  const staleMs = Math.max(0, Number(staleMinutes) || 0) * 60_000;

  const out: LiveData[] = [];
  for (const ride of rides) {
    const row = byId.get(ride.id);
    if (!row) continue;
    const id = String(ride.id);
    if (!platinumRowIsCurrent(row, window, now, staleMs, timezone) || row.isTemporallyClosed) {
      out.push({id, status: 'CLOSED'} as LiveData);
      continue;
    }
    if (row.isTemporallyPaused) {
      out.push({id, status: 'DOWN'} as LiveData);
      continue;
    }
    if (row.statusType !== PLATINUM_STATUS_WAIT) continue;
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
    const [rides, rows, window] = await Promise.all([this.getRides(), this.getWaitRows(), this.getParkWindow(now)]);
    return platinumLiveData(rides, rows, window, now, Number(this.staleMinutes) || 0, this.timezone);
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
  }
}

/**
 * Tokyo Joypolis, Odaiba. Its map files rides under Attractions. The park
 * publishes no calendar this code can read: its rides are judged by their
 * stamps instead, which after the close all read invisible.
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
  }
}
