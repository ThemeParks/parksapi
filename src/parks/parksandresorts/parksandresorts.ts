/**
 * Parks and Resorts Scandinavia: one web API shared by the group's parks,
 * one path segment (the park code) per park.
 *
 * Three feeds, no credentials:
 *  - queue times: one row per attraction with a `state`, a queue reading and
 *    the time the row last changed
 *  - attraction schedule: every named attraction with its public opening
 *    windows for the days ahead (also the only place a name is published)
 *  - opening hours: the park's own open days
 *
 * What the queue feed does that a straight mapping gets wrong:
 *  - A row keeps its last `state` until something resets it. Out of season a
 *    row can read "open" for months, with no timestamp at all. A state is
 *    only published while the row is current: stamped today, or inside one of
 *    the attraction's own public windows right now.
 *  - Every row carries a wait string and a numeric wait at all times, closed
 *    or not ("0-10" and 0 on a day the park is shut). A wait is only
 *    published for an open row that was stamped today, and it is the top of
 *    the range: the feed's number is the range's bottom.
 *  - Timestamps have no offset and are park-local wall-clock time. They are
 *    compared as strings against the park's wall clock, never parsed as
 *    instants.
 */

import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import type {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {constructDateTime, formatInTimezone} from '../../datetime.js';

// ── Upstream shapes ─────────────────────────────────────────────

export interface PROperatingTime {
  opensOn?: string | null;
  closesOn?: string | null;
  operatingTimeType?: string | null;
  operatingPeriodType?: string | null;
  isOpenToPublic?: boolean | null;
}

export interface PRScheduleDay {
  date?: string | null;
  operatingTimes?: PROperatingTime[] | null;
}

export interface PRAttractionSchedule {
  attractionId?: number | string | null;
  attractionName?: string | null;
  today?: PRScheduleDay | null;
  nextOpeningDay?: PRScheduleDay | null;
  seasonSchedule?: PRScheduleDay[] | null;
}

export interface PRQueueRow {
  attractionId?: number | string | null;
  queueTime?: number | string | null;
  queueTimeText?: string | null;
  info?: string | null;
  lastUpdated?: string | null;
  state?: number | string | null;
  stoppageReason?: string | null;
  stoppage?: string | null;
  schedule?: PRAttractionSchedule | null;
}

export interface PROpeningDay {
  opens?: string | null;
  closing?: string | null;
  publish?: boolean | null;
}

export type PRStatus = 'OPERATING' | 'DOWN' | 'CLOSED';

export interface PRLiveDecision {
  status: PRStatus;
  /** Minutes. Present only for an OPERATING row with a reading from today. */
  waitTime?: number;
  /** Set when `state` is not one the feed is known to use. */
  unknownState?: string;
}

// ── Pure helpers (exported for tests) ───────────────────────────

const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?/;

/**
 * Normalise an offset-less upstream timestamp to `YYYY-MM-DDTHH:mm:ss`, or
 * null when it is not one. The result orders correctly as a plain string.
 */
export function prLocalDateTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = value.match(LOCAL_DATETIME);
  if (!match) return null;
  return match[1] ? match[0] : `${match[0]}:00`;
}

/** The park's wall clock at `now`, in the same shape as the feed's stamps. */
export function prWallClock(now: Date, timezone: string): string {
  return formatInTimezone(now, timezone, 'iso').slice(0, 19);
}

/** The windows of a schedule day in which guests can ride. */
export function prPublicWindows(day: PRScheduleDay | null | undefined): Array<{from: string; to: string}> {
  const windows: Array<{from: string; to: string}> = [];
  for (const time of day?.operatingTimes ?? []) {
    // Staff margins before opening and after close are in the same list,
    // flagged not open to the public.
    if (time?.isOpenToPublic !== true) continue;
    const from = prLocalDateTime(time.opensOn);
    const to = prLocalDateTime(time.closesOn);
    if (!from || !to || to <= from) continue;
    windows.push({from, to});
  }
  return windows;
}

/** True when the row's last change was stamped on the park's current day. */
export function prStampedToday(row: PRQueueRow, wallClock: string): boolean {
  const stamp = prLocalDateTime(row.lastUpdated);
  return stamp !== null && stamp.slice(0, 10) === wallClock.slice(0, 10);
}

/** True when the park's wall clock is inside one of the row's public windows. */
export function prInsidePublicWindow(row: PRQueueRow, wallClock: string): boolean {
  return prPublicWindows(row.schedule?.today).some(
    (window) => window.from <= wallClock && wallClock < window.to,
  );
}

/** A range as the feed writes it for its guests: "0-10", "10-20". */
const RANGE_TEXT = /^\s*(\d+)\s*-\s*(\d+)\s*$/;

/**
 * The wait of a row in minutes, or undefined when it has none.
 *
 * The feed gives a number and a range it shows its guests, and the number is
 * the bottom of that range: 0 with "0-10", 10 with "10-20". The top of the
 * range is what is published, so that a ride reading "0-10" is not shown as
 * a queue of no length. The range counts as a reading on its own. A text that
 * is not a usable range (missing, malformed or inverted) is ignored, and the
 * number is published as it stands.
 */
export function prWaitMinutes(row: PRQueueRow): number | undefined {
  const range = typeof row.queueTimeText === 'string' ? row.queueTimeText.match(RANGE_TEXT) : null;
  if (range) {
    const bottom = Number(range[1]);
    const top = Number(range[2]);
    if (Number.isFinite(top) && top >= 0 && top >= bottom) return top;
  }
  const raw = row.queueTime;
  if (raw === null || raw === undefined || raw === '') return undefined;
  const minutes = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return undefined;
  return Math.round(minutes);
}

/**
 * Decide what one queue row publishes.
 *
 * `state` 0 is open, 1 is not operating, 2 is a stoppage. 0 and 2 are only
 * believed while the row is current (see the file header); a row that is not
 * current is CLOSED whatever it says. Any other state is CLOSED and reported.
 */
export function prDecideLive(row: PRQueueRow, wallClock: string): PRLiveDecision {
  const state = typeof row.state === 'number' ? row.state : Number.NaN;
  if (state === 1) return {status: 'CLOSED'};
  if (state !== 0 && state !== 2) {
    return {status: 'CLOSED', unknownState: JSON.stringify(row.state ?? null)};
  }

  const stampedToday = prStampedToday(row, wallClock);
  if (!stampedToday && !prInsidePublicWindow(row, wallClock)) return {status: 'CLOSED'};
  if (state === 2) return {status: 'DOWN'};

  const decision: PRLiveDecision = {status: 'OPERATING'};
  if (stampedToday) {
    const waitTime = prWaitMinutes(row);
    if (waitTime !== undefined) decision.waitTime = waitTime;
  }
  return decision;
}

function toIso(local: string, timezone: string): string {
  return constructDateTime(local.slice(0, 10), local.slice(11, 19), timezone);
}

/** Park opening hours. The close keeps its own date, so it may be past midnight. */
export function prParkSchedule(days: PROpeningDay[], timezone: string): EntitySchedule['schedule'] {
  const schedule: EntitySchedule['schedule'] = [];
  for (const day of days) {
    if (day?.publish === false) continue;
    const opens = prLocalDateTime(day?.opens);
    const closing = prLocalDateTime(day?.closing);
    if (!opens || !closing || closing <= opens) continue;
    schedule.push({
      date: opens.slice(0, 10),
      type: 'OPERATING',
      openingTime: toIso(opens, timezone),
      closingTime: toIso(closing, timezone),
    });
  }
  return schedule;
}

/**
 * One attraction's public windows, one OPERATING entry per window.
 * `today` and `nextOpeningDay` are read as well as the season list, so the
 * current day keeps its hours if the list only looks ahead.
 */
export function prAttractionSchedule(
  attraction: PRAttractionSchedule,
  timezone: string,
): EntitySchedule['schedule'] {
  const schedule: EntitySchedule['schedule'] = [];
  const seen: Record<string, true> = {};
  const days = [attraction.today, attraction.nextOpeningDay, ...(attraction.seasonSchedule ?? [])];
  for (const day of days) {
    for (const window of prPublicWindows(day)) {
      const key = `${window.from}/${window.to}`;
      if (seen[key]) continue;
      seen[key] = true;
      schedule.push({
        date: window.from.slice(0, 10),
        type: 'OPERATING',
        openingTime: toIso(window.from, timezone),
        closingTime: toIso(window.to, timezone),
      });
    }
  }
  schedule.sort((x, y) => (x.openingTime < y.openingTime ? -1 : x.openingTime > y.openingTime ? 1 : 0));
  return schedule;
}

/** How long one read of the queue feed is kept while the park is in use. */
export const PR_QUEUE_OPEN_SECONDS = 300;
/** The same while the park is shut. */
export const PR_QUEUE_CLOSED_SECONDS = 1800;
/** The open rate starts this long before a public window and ends this long after it. */
const PR_QUEUE_MARGIN_MS = 30 * 60 * 1000;

/**
 * How many seconds to keep the rows just read.
 *
 * The open rate applies near any published public window, and also whenever a
 * row reads as open or stopped, which covers an opening nobody published. The
 * closed rate never runs past the point where the next window's open rate
 * starts, so a published opening is not met with old rows.
 */
export function prQueueKeepSeconds(
  rows: PRQueueRow[],
  schedules: PRAttractionSchedule[],
  now: Date,
  timezone: string,
): number {
  const wallClock = prWallClock(now, timezone);
  if (rows.some((row) => row && prDecideLive(row, wallClock).status !== 'CLOSED')) {
    return PR_QUEUE_OPEN_SECONDS;
  }

  let keep = PR_QUEUE_CLOSED_SECONDS;
  // The rows carry a schedule of their own, read more often than the roster's.
  for (const schedule of [...schedules, ...rows.map((row) => row?.schedule)]) {
    if (!schedule) continue;
    for (const window of prAttractionSchedule(schedule, timezone)) {
      const from = Date.parse(window.openingTime as string) - PR_QUEUE_MARGIN_MS;
      const to = Date.parse(window.closingTime as string) + PR_QUEUE_MARGIN_MS;
      if (now.getTime() >= to) continue;
      if (now.getTime() >= from) return PR_QUEUE_OPEN_SECONDS;
      keep = Math.min(keep, Math.ceil((from - now.getTime()) / 1000));
    }
  }
  return keep;
}

// ── Base class ──────────────────────────────────────────────────

@config
export class ParksAndResortsBase extends Destination {
  /** Root of the web API, up to but not including the park code. */
  @config
  baseURL: string = '';

  @config
  timezone: string = 'Europe/Stockholm';

  /** Path segment that selects the park. Set by the subclass. */
  protected parkCode: string = '';
  protected destinationId: string = '';
  protected parkId: string = '';
  protected parkName: string = '';
  protected parkLocation: {latitude: number; longitude: number} = {latitude: 0, longitude: 0};

  /**
   * Rows of the queue feed that are not attractions (a park entrance, for
   * one). The feed has no field that tells them apart, so they are listed.
   */
  protected ignoredAttractionIds: string[] = [];

  private warnedStates: Record<string, true> = {};

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PARKSANDRESORTS');
  }

  getCacheKeyPrefix(): string {
    return `parksandresorts:${this.parkCode}`;
  }

  /** Overridable clock, so tests can pin the park's day and time. */
  protected now(): Date {
    return new Date();
  }

  protected entityId(attractionId: number | string): string {
    return `${this.destinationId}_${attractionId}`;
  }

  private parkUrl(path: string): string {
    if (!this.baseURL) {
      throw new Error(`${this.constructor.name}: baseURL is not configured`);
    }
    return `${this.baseURL.replace(/\/+$/, '')}/${this.parkCode}/${path}`;
  }

  // ── HTTP ──────────────────────────────────────────────────────

  // Not cached here: `getQueueFeed` decides how long an answer is kept.
  @http()
  async fetchQueueTimes(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.parkUrl('QueueTimes/'),
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200})
  async fetchAttractionSchedule(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.parkUrl('openinghours/attractions/v1/schedule'),
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200})
  async fetchOpeningHours(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.parkUrl('openinghours/'),
      options: {json: true},
    } as any as HTTPObj;
  }

  /** The queue rows, kept for `keepSeconds`: longer while the park is shut. */
  @cache({callback: ({keepSeconds}: {keepSeconds: number}) => keepSeconds})
  async getQueueFeed(): Promise<{rows: PRQueueRow[]; keepSeconds: number}> {
    const resp = await this.fetchQueueTimes();
    const data = await resp.json();
    if (!Array.isArray(data)) {
      throw new Error(`${this.constructor.name}: queue feed did not return a list`);
    }
    // Without the schedule the park may be open, so the open rate is used. A
    // failure here must not reject: rejected reads are not stored, and the
    // queue feed would then be asked again on every refresh.
    let keepSeconds = PR_QUEUE_OPEN_SECONDS;
    try {
      keepSeconds = prQueueKeepSeconds(data, await this.getAttractionSchedule(), this.now(), this.timezone);
    } catch (err) {
      console.warn(`[${this.constructor.name}] no schedule to time the queue feed by: ${(err as Error).message}`);
    }
    return {rows: data, keepSeconds};
  }

  /**
   * The named attractions, with their schedules. This is the roster: an
   * empty or malformed answer throws, so a bad fetch can never be read as
   * "the park has no attractions".
   */
  @cache({ttlSeconds: 43200})
  async getAttractionSchedule(): Promise<PRAttractionSchedule[]> {
    const resp = await this.fetchAttractionSchedule();
    const data = await resp.json();
    if (!Array.isArray(data)) {
      throw new Error(`${this.constructor.name}: attraction schedule did not return a list`);
    }
    const named = data.filter(
      (item: PRAttractionSchedule) =>
        item?.attractionId !== null && item?.attractionId !== undefined &&
        typeof item.attractionName === 'string' && item.attractionName.trim() !== '',
    );
    if (named.length === 0) {
      throw new Error(`${this.constructor.name}: attraction schedule has no named attractions`);
    }
    return named;
  }

  @cache({ttlSeconds: 43200})
  async getOpeningHours(): Promise<PROpeningDay[]> {
    const resp = await this.fetchOpeningHours();
    const data = await resp.json();
    if (!Array.isArray(data)) {
      throw new Error(`${this.constructor.name}: opening hours did not return a list`);
    }
    return data;
  }

  /** The roster, without the rows that are not attractions. */
  protected async getRoster(): Promise<PRAttractionSchedule[]> {
    const ignored = new Set(this.ignoredAttractionIds);
    return (await this.getAttractionSchedule()).filter(
      (item) => !ignored.has(String(item.attractionId)),
    );
  }

  // ── Builders ──────────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: this.destinationId,
      name: this.parkName,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: this.parkLocation,
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const roster = await this.getRoster();

    const parkEntity: Entity = {
      id: this.parkId,
      name: this.parkName,
      entityType: 'PARK',
      parentId: this.destinationId,
      destinationId: this.destinationId,
      timezone: this.timezone,
      location: this.parkLocation,
    } as Entity;

    const attractions = this.mapEntities(roster, {
      idField: (item: PRAttractionSchedule) => this.entityId(item.attractionId as number | string),
      nameField: (item: PRAttractionSchedule) => String(item.attractionName).trim(),
      entityType: 'ATTRACTION',
      parentIdField: () => this.parkId,
      destinationId: this.destinationId,
      timezone: this.timezone,
    });

    return [parkEntity, ...attractions];
  }

  protected async buildLiveData(): Promise<LiveData[]> {
    const [{rows}, roster] = await Promise.all([this.getQueueFeed(), this.getRoster()]);
    const known = new Set(roster.map((item) => String(item.attractionId)));
    const wallClock = prWallClock(this.now(), this.timezone);

    const liveData: LiveData[] = [];
    for (const row of rows) {
      if (row?.attractionId === null || row?.attractionId === undefined) continue;
      // Rows the schedule does not name have no entity to attach to.
      if (!known.has(String(row.attractionId))) continue;

      const decision = prDecideLive(row, wallClock);
      if (decision.unknownState !== undefined && !this.warnedStates[decision.unknownState]) {
        this.warnedStates[decision.unknownState] = true;
        console.warn(
          `[${this.constructor.name}] unknown queue state ${decision.unknownState}, publishing CLOSED`,
        );
      }

      const ld: LiveData = {id: this.entityId(row.attractionId), status: decision.status} as LiveData;
      if (decision.waitTime !== undefined) {
        ld.queue = {STANDBY: {waitTime: decision.waitTime}};
      }
      liveData.push(ld);
    }
    return liveData;
  }

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const [days, roster] = await Promise.all([this.getOpeningHours(), this.getRoster()]);

    const schedules: EntitySchedule[] = [
      {id: this.parkId, schedule: prParkSchedule(days, this.timezone)} as EntitySchedule,
    ];
    for (const attraction of roster) {
      const schedule = prAttractionSchedule(attraction, this.timezone);
      if (schedule.length === 0) continue;
      schedules.push({
        id: this.entityId(attraction.attractionId as number | string),
        schedule,
      } as EntitySchedule);
    }
    return schedules;
  }
}

// ── Gröna Lund, Stockholm ───────────────────────────────────────

@destinationController({category: ['Parks and Resorts', 'Gröna Lund']})
export class GronaLund extends ParksAndResortsBase {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('GRONALUND');

    this.parkCode = 'glt';
    this.destinationId = 'gronalund';
    this.parkId = 'gronalundpark';
    this.parkName = 'Gröna Lund';
    this.parkLocation = {latitude: 59.3233, longitude: 18.0964};
    // 308 is a park entrance and 323 is not a ride.
    this.ignoredAttractionIds = ['308', '323'];
  }
}
