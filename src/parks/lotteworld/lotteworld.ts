/**
 * Lotte World Adventure, Seoul, and Lotte World Adventure Busan
 *
 * One API serves both parks. A request names the park by its store code and
 * returns the whole attraction list, each ride carrying a status, a wait and
 * its own hours for one date. The two parks read that feed differently:
 *
 *  - Seoul runs most of its rides on a timed reservation, and the status
 *    says how that stands. It is read by name, in English. Opening hours
 *    come from the park's website.
 *  - Busan's status outlives the day: two hours after the park shut, 15
 *    rides still said "Normal operation". There it is read by code, against
 *    the ride's own hours, and a positive wait is published whatever the
 *    clock says. The website's calendar sits behind a bot check, so no park
 *    hours are published; each ride's hours for one date are.
 */

import {Destination, DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import {destinationController} from '../../destinationRegistry.js';
import {createStatusMap} from '../../statusMap.js';
import type {Entity, LiveData, EntitySchedule, TagData} from '@themeparks/typelib';
import {AttractionTypeEnum, ScheduleTypeEnum} from '@themeparks/typelib';
import {constructDateTime, formatDate, addDays, hostnameFromUrl} from '../../datetime.js';
import {decodeHtmlEntities} from '../../htmlUtils.js';
import {TagBuilder} from '../../tags/index.js';

// ── Constants ──────────────────────────────────────────────────

const TIMEZONE = 'Asia/Seoul';
/** English. Names and statuses are read in English. */
const LANG_CD_EN = 'HC01702';

// Seoul
const DESTINATION_ID = 'lotteworld';
const PARK_ID = 'lotteworldpark';
const STORE_CD = 'HC01801';
const LAT = 37.511360;
const LNG = 127.099768;

// Busan
const BUSAN_STORE_CD = 'HC01806';
const BUSAN_DESTINATION_ID = 'lotteworldadventurebusan';
const BUSAN_PARK_ID = 'lotteworldadventurebusanpark';
const BUSAN_NAME = 'Lotte World Adventure Busan';
const BUSAN_LAT = 35.196388888;
const BUSAN_LNG = 129.215;

// ── Status mapping ─────────────────────────────────────────────
// Lotte World runs a two-part reservation system; "Part 2 reservations
// available" means the ride is operating and accepting timed bookings for
// the afternoon session. "Reservation Complete" means all slots for the
// day are taken — guests without a reservation can no longer ride.
const mapStatus = createStatusMap(
  {
    OPERATING: ['정상운영', 'operating', 'open', 'normal', 'normal operation', 'part 2 reservations available'],
    DOWN: ['일시중단', 'temp closed', 'temporarily closed', 'weather', 'waiting list is closed'],
    REFURBISHMENT: ['정기점검', 'maintenance', 'refurbishment', 'daily check', 'regular inspection'],
    CLOSED: ['운영종료', 'closed', '', 'end of operation', 'regular closing day', 'reservation complete'],
  },
  {parkName: 'LotteWorld', defaultStatus: 'CLOSED'},
);

// ── Interfaces ─────────────────────────────────────────────────

/** One attraction of the list. Only Busan reads the fields after `useYn`. */
export interface AttractionVo {
  shopSysCd: string;
  atrctNm: string;
  atrctSttsCd: string | null;
  atrctSttsNm: string | null;
  waitTm: string | null;
  useYn: string;
  /** The date the row describes, as YYYYMMDD. */
  resvDt?: string | null;
  /** The ride's hours on that date, as "1000  " and "1855  ". */
  atrctBgnTm?: string | null;
  atrctEndTm?: string | null;
  /** Height limits in centimetres. "0" is no limit. */
  bgnTall?: string | null;
  endTall?: string | null;
  acmpyBgnTall?: string | null;
  acmpyYn?: string | null;
  snglYn?: string | null;
  /** The park's tags for the ride, as a comma-separated list of codes. */
  srchTagCdNm?: string | null;
}

interface AllListResponse {
  atrctVoList: AttractionVo[];
}

interface OperTime {
  bgntm: string;
  bgnTmFmt: string;
  endTm: string;
  endTmFmt: string;
  operYn: string;
}

interface ClosedListResponse {
  operTime: OperTime | null;
}

// ── How Busan reads a ride's row ───────────────────────────────

/** "1000  " as "10:00", or null when the field is not a time. */
function hhmm(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{2})(\d{2})$/.exec(value.trim());
  return match ? `${match[1]}:${match[2]}` : null;
}

/** A date as the feed writes it (YYYYMMDD) as YYYY-MM-DD, or null. */
function feedDate(value: unknown): string | null {
  return typeof value === 'string' && /^\d{8}$/.test(value)
    ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
    : null;
}

/** A ride's hours on one date, as ISO strings in the park's time zone. */
export type RideWindow = {openingTime: string; closingTime: string};

/**
 * A ride's own hours on the date its row describes, or null when the row
 * gives none that can be used: no date, another date, no time, or a span
 * that does not end after it starts ("0000" to "0000" is a day off).
 */
export function lotteRideWindow(row: AttractionVo, date: string, timezone: string): RideWindow | null {
  if (feedDate(row.resvDt) !== date) return null;
  const start = hhmm(row.atrctBgnTm);
  const end = hhmm(row.atrctEndTm);
  if (!start || !end) return null;
  try {
    const openingTime = constructDateTime(date, start, timezone);
    const closingTime = constructDateTime(date, end, timezone);
    return Date.parse(closingTime) > Date.parse(openingTime) ? {openingTime, closingTime} : null;
  } catch {
    return null;
  }
}

/** A ride's wait in minutes. The feed sends "30", or an empty string. */
export function lotteWait(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const wait = Number(value);
  return Number.isFinite(wait) ? wait : null;
}

/**
 * What a Busan status code says about a ride right now.
 *
 *  - RUNNING: the ride is running, or taking bookings to. Whether it is open
 *    is then a question of its hours and its wait.
 *  - HOLD: not running for a reason that passes, such as weather, a
 *    temporary check or a reservation that stopped. DOWN while the park is
 *    open, CLOSED once it has shut.
 *  - CHECK: a scheduled inspection. REFURBISHMENT at any hour.
 *  - SHUT: not running today.
 *
 * The words after each code are the park's own, from its status code table.
 * A code that is not here is CLOSED and reported.
 */
type BusanRideState = 'RUNNING' | 'HOLD' | 'CHECK' | 'SHUT';

const BUSAN_RIDE_STATE: Record<string, BusanRideState> = {
  HC02901: 'RUNNING', // Normal operation
  HC02924: 'RUNNING', // Part 1 Bookable
  HC02926: 'RUNNING', // Part 2 reservations available
  HC02928: 'RUNNING', // Part 3 Bookable
  HC02903: 'HOLD', // Reservation suspended
  HC02904: 'HOLD', // System maintenance in progress
  HC02906: 'HOLD', // Temporary Maintenance
  HC02907: 'HOLD', // Rain Delay
  HC02908: 'HOLD', // Extreme Cold Alert
  HC02909: 'HOLD', // Strong Wind Advisory
  HC02912: 'HOLD', // Heavy Snow Watch
  HC02914: 'HOLD', // Waiting list is closed
  HC02918: 'HOLD', // Heat Wave Watch
  HC02921: 'HOLD', // Track Drying
  HC02905: 'CHECK', // Regular Inspection
  HC02917: 'CHECK', // Midterm check
  HC02919: 'CHECK', // Special Inspection
  HC02920: 'CHECK', // Daily Check
  HC02902: 'SHUT', // Reservation Complete
  HC02910: 'SHUT', // Regular Closure
  HC02911: 'SHUT', // End of operation
  HC02913: 'SHUT', // Regular Closing Day
  HC02915: 'SHUT', // Winter Season Closed
  HC02916: 'SHUT', // Summer Vacation
  HC02922: 'SHUT', // Ready for operation: it opens later today
  HC02925: 'SHUT', // Part 1 is fully booked.
  HC02927: 'SHUT', // 2nd Session Booking Closed
  HC02929: 'SHUT', // Booking Closed
  HC02930: 'SHUT', // Open at 4 PM
};

/** The park's tag code for a ride that soaks its riders. */
const WATER_TAG = 'HB00218';

/** A height in centimetres. The feed writes "0" where there is no limit. */
function centimetres(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const height = Number(value);
  return Number.isFinite(height) && height > 0 ? height : null;
}

/**
 * The height limits and facilities a ride's row states, as tags.
 *
 * `bgnTall` is the height to ride alone. A ride that lets shorter guests
 * board with an adult says so (`acmpyYn`) and names the height that starts
 * at. That is the ride's minimum, and `bgnTall` its minimum without an
 * adult. `endTall` caps a ride for children.
 */
export function lotteRideTags(row: AttractionVo): TagData[] | undefined {
  const alone = centimetres(row.bgnTall);
  const withAdult = row.acmpyYn === 'Y' ? centimetres(row.acmpyBgnTall) : null;
  const minimum = withAdult ?? alone;
  const tags: TagData[] = [];
  if (minimum !== null) tags.push(TagBuilder.minimumHeight(minimum, 'cm'));
  if (alone !== null && withAdult !== null) tags.push(TagBuilder.minimumHeightUnaccompanied(alone, 'cm'));
  const maximum = centimetres(row.endTall);
  if (maximum !== null) tags.push(TagBuilder.maximumHeight(maximum, 'cm'));
  if (row.snglYn === 'Y') tags.push(TagBuilder.singleRider());
  if ((row.srchTagCdNm ?? '').split(',').map((tag) => tag.trim()).includes(WATER_TAG)) {
    tags.push(TagBuilder.mayGetWet());
  }
  return tags.length ? tags : undefined;
}

/**
 * Live data for one Busan attraction list.
 *
 * The feed keeps each ride's status after the park shuts, so a status is
 * read against the ride's hours for today (or the park's, widened from every
 * ride's, when a ride gives none):
 *
 *  - a running ride with a positive wait is OPERATING whatever the clock
 *    says: a queue is a reading, and rides open early and run late;
 *  - a running ride with no wait is OPERATING inside its hours and CLOSED
 *    outside them. With no hours to judge by it gets no entry, because the
 *    feed is then describing another date;
 *  - a hold is DOWN inside the hours and CLOSED outside them;
 *  - an inspection is REFURBISHMENT at any hour;
 *  - a status the table does not know is CLOSED, and `onUnknownStatus` is
 *    told once per call;
 *  - a ride with no status at all never reports, and gets no entry.
 */
export function busanLiveData(
  attractions: AttractionVo[],
  now: Date,
  timezone: string,
  onUnknownStatus?: (code: string, name: string | null) => void,
): LiveData[] {
  const today = formatDate(now, timezone);
  const nowMs = now.getTime();
  const reported = new Set<string>();

  const windows = new Map<string, RideWindow>();
  let park: RideWindow | null = null;
  for (const row of attractions) {
    const window = lotteRideWindow(row, today, timezone);
    if (!window) continue;
    windows.set(row.shopSysCd, window);
    park = park === null ? window : {
      openingTime: Date.parse(window.openingTime) < Date.parse(park.openingTime) ? window.openingTime : park.openingTime,
      closingTime: Date.parse(window.closingTime) > Date.parse(park.closingTime) ? window.closingTime : park.closingTime,
    };
  }

  /** true, false, or null when there are no hours to judge by. */
  const inside = (id: string): boolean | null => {
    const window = windows.get(id) ?? park;
    if (!window) return null;
    return nowMs >= Date.parse(window.openingTime) && nowMs <= Date.parse(window.closingTime);
  };

  const out: LiveData[] = [];
  const push = (row: AttractionVo, status: 'OPERATING' | 'DOWN' | 'CLOSED' | 'REFURBISHMENT', waitTime?: number) => {
    const entry: LiveData = {id: String(row.shopSysCd), status} as LiveData;
    if (waitTime !== undefined) entry.queue = {STANDBY: {waitTime}};
    out.push(entry);
  };

  for (const row of attractions) {
    if (!row.shopSysCd || row.atrctSttsCd == null) continue;
    const state = BUSAN_RIDE_STATE[row.atrctSttsCd];
    if (state === undefined) {
      if (onUnknownStatus && !reported.has(row.atrctSttsCd)) {
        reported.add(row.atrctSttsCd);
        onUnknownStatus(row.atrctSttsCd, row.atrctSttsNm ?? null);
      }
      push(row, 'CLOSED');
    } else if (state === 'CHECK') {
      push(row, 'REFURBISHMENT');
    } else if (state === 'SHUT') {
      push(row, 'CLOSED');
    } else if (state === 'HOLD') {
      push(row, inside(row.shopSysCd) === false ? 'CLOSED' : 'DOWN');
    } else {
      const wait = lotteWait(row.waitTm);
      if (wait !== null && wait > 0) {
        push(row, 'OPERATING', wait);
      } else if (inside(row.shopSysCd) === true) {
        push(row, 'OPERATING', wait === 0 ? 0 : undefined);
      } else if (inside(row.shopSysCd) === false) {
        push(row, 'CLOSED');
      }
    }
  }
  return out;
}

/**
 * Each ride's hours for the date the feed describes, from today onwards.
 * The feed carries one date only, so this is never more than today (and
 * tomorrow, in the hours before the park's list rolls over).
 */
export function busanSchedules(attractions: AttractionVo[], today: string, timezone: string): EntitySchedule[] {
  const out: EntitySchedule[] = [];
  for (const row of attractions) {
    if (!row.shopSysCd) continue;
    const date = feedDate(row.resvDt);
    if (!date || date < today) continue;
    const window = lotteRideWindow(row, date, timezone);
    if (!window) continue;
    const schedule: EntitySchedule['schedule'] = [{date, type: ScheduleTypeEnum.OPERATING, ...window}];
    out.push({id: String(row.shopSysCd), schedule} as EntitySchedule);
  }
  return out;
}

// ── Helpers ────────────────────────────────────────────────────

/** How many days ahead the schedule is read, one request per day. */
export const SCHEDULE_DAYS = 40;

/**
 * True when a request was refused outright (HTTP 403).
 *
 * The schedule is read one day per request. A refusal is about the request,
 * not the date, so the next date gets the same answer: the day loop stops on
 * the first one instead of sending the rest.
 */
export function isRefusal(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e instanceof Error; depth++) {
    if (/HTTP request not OK: 403\b/.test(e.message)) return true;
    e = e.cause;
  }
  return false;
}

// ── Shared base class (not registered as a destination) ─────────

/**
 * One park of the Lotte World API: the address and key, the request that
 * names the park by its store code, and the attraction list it returns.
 */
@config
class LotteWorldBase extends Destination {
  @config apiURL: string = '';
  @config apiKey: string = '';
  @config timezone: string = TIMEZONE;

  /** The park's store code, as every request names it. */
  protected storeCd: string = '';
  protected destinationId: string = '';
  protected parkId: string = '';
  protected parkName: string = '';
  protected latitude: number = 0;
  protected longitude: number = 0;
  /** Method cache prefix: one per park, so the two never read each other's rows. */
  protected cachePrefix: string = '';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('LOTTEWORLD');
  }

  getCacheKeyPrefix(): string {
    return this.cachePrefix;
  }

  // ── HTTP injection ───────────────────────────────────────────

  @inject({
    eventName: 'httpRequest',
    hostname: function(this: LotteWorldBase) { return hostnameFromUrl(this.apiURL); },
  })
  async injectApiKey(req: HTTPObj): Promise<void> {
    req.headers = {
      ...req.headers,
      'apikey': this.apiKey,
      'Content-Type': 'application/json',
      'User-Agent': 'okhttp/4.12.0',
    };
  }

  // ── HTTP Methods ─────────────────────────────────────────────

  @http({cacheSeconds: 60, healthCheckArgs: [LANG_CD_EN]})
  async fetchAllList(langCd: string): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiURL}/master/allList`,
      body: {
        storeCd: this.storeCd,
        langCd,
        custId: '',
        loginId: '',
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  // ── Cached Data ──────────────────────────────────────────────

  @cache({ttlSeconds: 60})
  async getAllAttractions(): Promise<AttractionVo[]> {
    const resp = await this.fetchAllList(LANG_CD_EN);
    const data: AllListResponse = await resp.json();
    return (data?.atrctVoList || []).filter((a) => a.useYn === 'Y');
  }

  // ── Entity Building ──────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: this.destinationId,
      name: this.parkName,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity];
  }
}

// ── Seoul ──────────────────────────────────────────────────────

@destinationController({category: 'Lotte World'})
export class LotteWorld extends LotteWorldBase {
  /** Base URL of the website's calendar API. */
  @config scheduleURL: string = '';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.storeCd = STORE_CD;
    this.destinationId = DESTINATION_ID;
    this.parkId = PARK_ID;
    this.parkName = 'Lotte World Adventure';
    this.latitude = LAT;
    this.longitude = LNG;
    this.cachePrefix = 'lotteworld';
  }

  // ── HTTP Methods ─────────────────────────────────────────────

  @http({cacheSeconds: 43200}) // 12h — schedule data doesn't change frequently
  async fetchClosedList(storeCd: string, langCd: string, searchDt: string): Promise<HTTPObj> {
    const params = new URLSearchParams({storeCd, langCd, searchDt});
    return {
      method: 'GET',
      url: `${this.scheduleURL}/api/usage-guide/service/closed-list?${params.toString()}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  // ── Entity Building ──────────────────────────────────────────

  protected async buildEntityList(): Promise<Entity[]> {
    const entities: Entity[] = [];

    // Park entity
    entities.push({
      id: PARK_ID,
      name: 'Lotte World Adventure',
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: TIMEZONE,
      location: {latitude: LAT, longitude: LNG},
    } as Entity);

    // Attraction entities
    const attractions = await this.getAllAttractions();
    for (const attr of attractions) {
      if (!attr.shopSysCd || !attr.atrctNm) continue;

      entities.push({
        id: String(attr.shopSysCd),
        // The CMS HTML-encodes some names ("Pharaoh&rsquo;s Fury").
        name: decodeHtmlEntities(attr.atrctNm).trim(),
        entityType: 'ATTRACTION',
        attractionType: AttractionTypeEnum.RIDE,
        parentId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: TIMEZONE,
        location: {latitude: LAT, longitude: LNG},
      } as Entity);
    }

    return entities;
  }

  // ── Live Data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const attractions = await this.getAllAttractions();
    const liveData: LiveData[] = [];

    for (const attr of attractions) {
      if (!attr.shopSysCd) continue;

      // When park is closed, atrctSttsCd is null — treat as CLOSED
      const statusInput = attr.atrctSttsNm ?? attr.atrctSttsCd ?? '';
      const status = mapStatus(statusInput);

      const ld: LiveData = {
        id: String(attr.shopSysCd),
        status,
      } as LiveData;

      // waitTm is a numeric string (minutes) when the park is open
      if (status === 'OPERATING' && attr.waitTm !== null && attr.waitTm !== '') {
        const waitTime = parseInt(attr.waitTm, 10);
        if (!isNaN(waitTime)) {
          ld.queue = {
            STANDBY: {waitTime},
          };
        }
      }

      liveData.push(ld);
    }

    return liveData;
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const schedule: EntitySchedule['schedule'] = [];
    const now = new Date();

    for (let i = 0; i < SCHEDULE_DAYS; i++) {
      const day = addDays(now, i);
      const dateStr = formatDate(day);           // YYYY-MM-DD
      const searchDt = dateStr.replace(/-/g, ''); // YYYYMMDD

      try {
        const resp = await this.fetchClosedList(STORE_CD, LANG_CD_EN, searchDt);
        const data: ClosedListResponse = await resp.json();

        const operTime = data?.operTime;
        if (!operTime || operTime.operYn !== 'Y') continue;

        // bgnTmFmt / endTmFmt are in "HH:mm" format
        const openingTime = constructDateTime(dateStr, operTime.bgnTmFmt, TIMEZONE);
        const closingTime = constructDateTime(dateStr, operTime.endTmFmt, TIMEZONE);

        schedule.push({
          date: dateStr,
          type: 'OPERATING',
          openingTime,
          closingTime,
        });
      } catch (err) {
        if (isRefusal(err)) {
          // Refused: every remaining date would be refused too. Keep the days
          // already read and ask again next cycle.
          console.warn(`LotteWorld: schedule request refused (403) on ${dateStr}, ${SCHEDULE_DAYS - i - 1} later dates not requested`);
          break;
        }
        // Skip days that fail (e.g. beyond available range)
      }
    }

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}

// ── Busan ──────────────────────────────────────────────────────

/**
 * Attraction codes the feed types "Attraction" that are not rides. The feed
 * has no finer type of its own.
 */
const BUSAN_RIDE_TYPE: Record<string, AttractionTypeEnum> = {
  // A haunted-house walk-through, sold separately.
  '6212': AttractionTypeEnum.OTHER,
  // A mirror maze, sold separately.
  '126': AttractionTypeEnum.OTHER,
  // An animatronic tree that tells a story.
  '135': AttractionTypeEnum.SHOW,
  // An indoor play area for children under 125 cm.
  '140': AttractionTypeEnum.OTHER,
};

/**
 * Lotte World Adventure Busan reads the shared feed by status code and by
 * each ride's own hours (see `busanLiveData`). The feed carries no
 * coordinates a ride could be pinned to, so attractions have no location.
 */
@destinationController({category: 'Lotte World'})
export class LotteWorldAdventureBusan extends LotteWorldBase {
  private warnedStatuses = new Set<string>();

  constructor(options?: DestinationConstructor) {
    super(options);
    this.storeCd = BUSAN_STORE_CD;
    this.destinationId = BUSAN_DESTINATION_ID;
    this.parkId = BUSAN_PARK_ID;
    this.parkName = BUSAN_NAME;
    this.latitude = BUSAN_LAT;
    this.longitude = BUSAN_LNG;
    this.cachePrefix = BUSAN_DESTINATION_ID;
  }

  // ── Entity Building ──────────────────────────────────────────

  protected async buildEntityList(): Promise<Entity[]> {
    const attractions = await this.getAllAttractions();
    const entities: Entity[] = [{
      id: this.parkId,
      name: this.parkName,
      entityType: 'PARK',
      parentId: this.destinationId,
      destinationId: this.destinationId,
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity];

    for (const attraction of attractions) {
      if (!attraction.shopSysCd || !attraction.atrctNm) continue;

      const entity: Entity = {
        id: String(attraction.shopSysCd),
        // The feed HTML-encodes some names ("Ogre&rsquo;s Flume").
        name: decodeHtmlEntities(attraction.atrctNm).trim(),
        entityType: 'ATTRACTION',
        attractionType: BUSAN_RIDE_TYPE[attraction.shopSysCd] ?? AttractionTypeEnum.RIDE,
        parentId: this.parkId,
        destinationId: this.destinationId,
        timezone: this.timezone,
      } as Entity;
      const tags = lotteRideTags(attraction);
      if (tags) entity.tags = tags;
      entities.push(entity);
    }

    return entities;
  }

  // ── Live Data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const attractions = await this.getAllAttractions();
    return busanLiveData(attractions, new Date(), this.timezone, (code, name) => {
      if (this.warnedStatuses.has(code)) return;
      this.warnedStatuses.add(code);
      console.warn(`[LotteWorldAdventureBusan] unknown attraction status ${code} "${name ?? ''}" published as CLOSED`);
    });
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const attractions = await this.getAllAttractions();
    return busanSchedules(attractions, formatDate(new Date(), this.timezone), this.timezone);
  }
}
