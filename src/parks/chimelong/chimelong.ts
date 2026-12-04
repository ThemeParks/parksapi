/**
 * Chimelong Tourist Resorts, China
 *
 * Three destinations:
 *   chimelongguangzhou — Guangzhou Chimelong Tourist Resort (4 parks: GZ51-GZ54)
 *   chimelongzhuhai   — Chimelong International Ocean Tourist Resort / Zhuhai (2 parks: ZH56, ZH60)
 *   chimelongqingyuan — Qingyuan Chimelong Resort (1 park: QY62)
 *
 * Live data (also entity source): POST to ${baseURL}/v2/miniProgram/scenicFacilities/findWaitTimeList
 * with a pre-stringified text/plain body.
 *
 * Schedule data: scraped from the Chinese-language park pages under
 * ${calendarBaseURL}. With no calendarBaseURL configured, no schedules are
 * published and no page is fetched.
 */

import {Destination, DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import {destinationController} from '../../destinationRegistry.js';
import type {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {AttractionTypeEnum} from '@themeparks/typelib';
import {constructDateTime, formatDate, hostnameFromUrl} from '../../datetime.js';

// ── Constants ──────────────────────────────────────────────────

const TIMEZONE = 'Asia/Shanghai';

interface ParkConfig {
  parkId: string;
  name: string;
  /** Path of the park's page on the resort website, under calendarBaseURL. */
  calendarPath: string;
  destinationId: string;
  lat: number;
  lng: number;
}

interface DestinationConfig {
  id: string;
  name: string;
  lat: number;
  lng: number;
  parks: ParkConfig[];
}

const DESTINATIONS: DestinationConfig[] = [
  {
    id: 'chimelongguangzhou',
    name: 'Guangzhou Chimelong Tourist Resort',
    lat: 23.005,
    lng: 113.327,
    parks: [
      {
        parkId: 'GZ51',
        name: 'Chimelong Paradise',
        calendarPath: '/gz/chimelongparadise/',
        destinationId: 'chimelongguangzhou',
        lat: 23.005,
        lng: 113.327,
      },
      {
        parkId: 'GZ52',
        name: 'Chimelong Safari Park',
        calendarPath: '/gz/safaripark/',
        destinationId: 'chimelongguangzhou',
        lat: 23.009,
        lng: 113.309,
      },
      {
        parkId: 'GZ53',
        name: 'Chimelong Water Park',
        calendarPath: '/gz/waterpark/',
        destinationId: 'chimelongguangzhou',
        lat: 23.004,
        lng: 113.318,
      },
      {
        parkId: 'GZ54',
        name: 'Chimelong Birds Park',
        calendarPath: '/gz/birdspark/',
        destinationId: 'chimelongguangzhou',
        lat: 23.025,
        lng: 113.277,
      },
    ],
  },
  {
    id: 'chimelongzhuhai',
    name: 'Chimelong International Ocean Tourist Resort',
    lat: 22.101,
    lng: 113.533,
    parks: [
      {
        parkId: 'ZH56',
        name: 'Chimelong Ocean Kingdom',
        calendarPath: '/zh/oceankingdom/',
        destinationId: 'chimelongzhuhai',
        lat: 22.101,
        lng: 113.534,
      },
      {
        parkId: 'ZH60',
        name: 'Chimelong Spaceship',
        calendarPath: '/zh/zh-park-science/',
        destinationId: 'chimelongzhuhai',
        lat: 22.097,
        lng: 113.535,
      },
    ],
  },
  {
    // A separate resort in Qingyuan, about 67 km north of the Guangzhou parks.
    // The feed carries no coordinates. This is the WGS-84 position of the
    // transit station named for the park, beside its entrance, to three decimals.
    id: 'chimelongqingyuan',
    name: 'Qingyuan Chimelong Resort',
    lat: 23.592,
    lng: 113.159,
    parks: [
      {
        parkId: 'QY62',
        name: 'Chimelong Forest Kingdom',
        calendarPath: '/qy/forestkingdom/',
        destinationId: 'chimelongqingyuan',
        lat: 23.592,
        lng: 113.159,
      },
    ],
  },
];

// Flatten parks for easy iteration
const ALL_PARKS: ParkConfig[] = DESTINATIONS.flatMap(d => d.parks);

// Map parkId -> destinationId
const PARK_TO_DESTINATION: Record<string, string> = {};
for (const park of ALL_PARKS) {
  PARK_TO_DESTINATION[park.parkId] = park.destinationId;
}

// ── Interfaces ─────────────────────────────────────────────────

export interface WaitTimeEntry {
  code: string;
  name: string;
  /**
   * Minutes as a string while the ride takes guests, otherwise a status
   * phrase (暂停接待, "not receiving guests") or null.
   */
  waitingTime?: string | null;
  [key: string]: unknown;
}

interface WaitTimeResponse {
  data: WaitTimeEntry[];
}

// ── Pure mapping (exported for tests) ──────────────────────────

/** Entities for every configured park, plus one attraction per feed row. */
export function chimelongEntities(waitTimes: Array<WaitTimeEntry & {parkId: string}>): Entity[] {
  const entities: Entity[] = [];

  for (const dest of DESTINATIONS) {
    for (const park of dest.parks) {
      entities.push({
        id: `park_${park.parkId}`,
        name: park.name,
        entityType: 'PARK',
        parentId: dest.id,
        destinationId: dest.id,
        timezone: TIMEZONE,
        location: {latitude: park.lat, longitude: park.lng},
      } as Entity);
    }
  }

  for (const entry of waitTimes) {
    if (!entry.code || !entry.name) continue;
    const destinationId = PARK_TO_DESTINATION[entry.parkId];
    if (!destinationId) continue;
    entities.push({
      id: `attraction_${entry.code}`,
      name: entry.name,
      entityType: 'ATTRACTION',
      attractionType: AttractionTypeEnum.RIDE,
      parentId: `park_${entry.parkId}`,
      destinationId,
      timezone: TIMEZONE,
    } as Entity);
  }

  return entities;
}

/**
 * A row is OPERATING only when `waitingTime` leads with a number. The feed has
 * no separate status field, so every other value (a status phrase, null, the
 * field missing) is CLOSED with no queue: there is no way to tell a breakdown
 * from a ride that is shut for the day.
 */
export function chimelongLiveData(waitTimes: WaitTimeEntry[]): LiveData[] {
  const liveData: LiveData[] = [];

  for (const entry of waitTimes) {
    if (!entry.code) continue;

    const raw = parseInt(String(entry.waitingTime ?? ''), 10);
    const waitTime = isNaN(raw) || raw < 0 ? null : raw;

    const ld: LiveData = {
      id: `attraction_${entry.code}`,
      status: waitTime !== null ? 'OPERATING' : 'CLOSED',
    } as LiveData;

    if (waitTime !== null) {
      ld.queue = {
        STANDBY: {waitTime},
      };
    }

    liveData.push(ld);
  }

  return liveData;
}

const DAY_MS = 86400000;
const pad2 = (n: number): string => String(n).padStart(2, '0');
/** A calendar day as a UTC-midnight timestamp, so day arithmetic never meets a DST shift or the host timezone. */
const dayStamp = (year: number, month: number, day: number): number => Date.UTC(year, month - 1, day);
const stampToDate = (stamp: number): string => {
  const d = new Date(stamp);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
};

/**
 * Parse a Chinese-language park page for operating hours.
 *
 * Supported patterns:
 *   1. Date range + single slot:     10月1日-10月3日：10:00-19:00
 *   2. Date range + day-of-week:     10月8日-10月31日：周一至周五：10:00-18:00
 *   3. Fallback (today only):        园区营业时间 ... HH:mm-HH:mm
 *
 * The page never prints a year. Each range is placed in the year that puts it
 * nearest to today in the park's timezone, so a January block published in
 * December lands in next year and a December block still shown in early
 * January lands in last year.
 */
export function parseChimelongSchedule(html: string, now: Date = new Date()): EntitySchedule['schedule'] {
  const today = formatDate(now, TIMEZONE);
  const [year, todayMonth, todayDay] = today.split('-').map(n => parseInt(n, 10));
  const todayStamp = dayStamp(year, todayMonth, todayDay);

  const results: EntitySchedule['schedule'] = [];
  const seen = new Set<string>();

  const normalizeTime = (t: string): string => {
    let s = t;
    if (!s.includes(':')) s += ':00';
    if (s.length === 4) s = '0' + s;
    return s;
  };

  const parseDateRange = (s: string): {startMonth: number; startDay: number; endMonth: number; endDay: number} | null => {
    // Matches e.g. "10月1日-10月3日"
    const m = s.match(/^(\d{1,2})月(\d{1,2})日-(\d{1,2})月(\d{1,2})日$/);
    if (!m) return null;
    return {
      startMonth: parseInt(m[1], 10),
      startDay: parseInt(m[2], 10),
      endMonth: parseInt(m[3], 10),
      endDay: parseInt(m[4], 10),
    };
  };

  const addDatesInRange = (
    startMonth: number, startDay: number,
    endMonth: number, endDay: number,
    open: string, close: string,
    allowedDays?: number[],
  ) => {
    // A range whose end is before its start (12月20日-1月5日) runs over New Year.
    const wraps = endMonth < startMonth || (endMonth === startMonth && endDay < startDay);

    // Pick the start year that puts the range nearest to today.
    let best: {start: number; end: number; distance: number} | null = null;
    for (const startYear of [year - 1, year, year + 1]) {
      const start = dayStamp(startYear, startMonth, startDay);
      const end = dayStamp(wraps ? startYear + 1 : startYear, endMonth, endDay);
      const distance = todayStamp < start ? start - todayStamp : todayStamp > end ? todayStamp - end : 0;
      if (!best || distance < best.distance) best = {start, end, distance};
    }
    if (!best) return;

    for (let cur = best.start; cur <= best.end; cur += DAY_MS) {
      const dateStr = stampToDate(cur);
      const dow = new Date(cur).getUTCDay(); // 0=Sun, 1=Mon, ...6=Sat
      if (allowedDays && !allowedDays.includes(dow)) continue;
      if (seen.has(dateStr)) continue;
      seen.add(dateStr);
      results.push({
        date: dateStr,
        type: 'OPERATING',
        openingTime: constructDateTime(dateStr, open, TIMEZONE),
        closingTime: constructDateTime(dateStr, close, TIMEZONE),
      });
    }
  };

  // Pattern 1: date range + single time slot
  // e.g. 10月1日-10月3日：10:00-19:00
  const regex1 = /(\d{1,2}月\d{1,2}日-\d{1,2}月\d{1,2}日)\s*(?:：|:)\s*(\d{1,2}:\d{1,2})-(\d{1,2}:\d{1,2})/g;
  let foundMatches = false;
  for (const m of html.matchAll(regex1)) {
    foundMatches = true;
    const parsed = parseDateRange(m[1]);
    if (!parsed) continue;
    addDatesInRange(
      parsed.startMonth, parsed.startDay,
      parsed.endMonth, parsed.endDay,
      normalizeTime(m[2]),
      normalizeTime(m[3]),
    );
  }

  // Pattern 2: date range + day-of-week filter + time slot
  // e.g. 10月8日-10月31日：周一至周五：10:00-18:00
  const dayOfWeekMap: Record<string, number[]> = {
    '周一至周日': [1, 2, 3, 4, 5, 6, 0],
    '周一至周五': [1, 2, 3, 4, 5],
    '周六-周日':  [6, 0],
    '周六至周日': [6, 0],
  };
  const regex2 = /(\d{1,2}月\d{1,2}日-\d{1,2}月\d{1,2}日)(?:：|:)(周一至周日|周一至周五|周六-周日|周六至周日)(?:：|:)(\d{1,2}:\d{1,2})-(\d{1,2}:\d{1,2})/g;
  for (const m of html.matchAll(regex2)) {
    foundMatches = true;
    const parsed = parseDateRange(m[1]);
    if (!parsed) continue;
    addDatesInRange(
      parsed.startMonth, parsed.startDay,
      parsed.endMonth, parsed.endDay,
      normalizeTime(m[3]),
      normalizeTime(m[4]),
      dayOfWeekMap[m[2]],
    );
  }

  // Pattern 3 (fallback): look for 园区营业时间 then find first HH:mm-HH:mm
  if (!foundMatches) {
    const markerIdx = html.indexOf('园区营业时间');
    if (markerIdx !== -1) {
      const after = html.substring(markerIdx + '园区营业时间'.length);
      const m = after.match(/(\d{1,2}:\d{1,2})-(\d{1,2}:\d{1,2})/);
      if (m) {
        const dateStr = today;
        results.push({
          date: dateStr,
          type: 'OPERATING',
          openingTime: constructDateTime(dateStr, normalizeTime(m[1]), TIMEZONE),
          closingTime: constructDateTime(dateStr, normalizeTime(m[2]), TIMEZONE),
        });
      }
    }
  }

  return results;
}

// ── Implementation ─────────────────────────────────────────────

@destinationController({category: 'Chimelong'})
export class Chimelong extends Destination {
  @config baseURL: string = '';
  /** Origin of the resort website the park pages are read from. */
  @config calendarBaseURL: string = '';
  @config timezone: string = TIMEZONE;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('CHIMELONG');
  }

  getCacheKeyPrefix(): string {
    return 'chimelong';
  }

  // ── HTTP injection ───────────────────────────────────────────

  /**
   * Inject required headers for API requests.
   * Note: text/plain body must be pre-stringified before being passed to @http;
   * options.json must be false to avoid double-serialisation.
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function(this: Chimelong) { return hostnameFromUrl(this.baseURL); },
  })
  async injectApiHeaders(req: HTTPObj): Promise<void> {
    req.headers = {
      ...req.headers,
      'channelcode': 'ONLINE',
      'devicetype': 'APP_ANDROID',
      'content-type': 'text/plain; charset=ISO-8859-1',
    };
  }

  // ── HTTP Methods ─────────────────────────────────────────────

  // The Chimelong upstream returns 504 GATEWAY_TIMEOUT intermittently;
  // the framework retries 5xx with exponential backoff when retries > 0.
  @http({cacheSeconds: 60, retries: 3})
  async fetchWaitTimes(parkId: string): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.baseURL}/v2/miniProgram/scenicFacilities/findWaitTimeList`,
      // Body must be pre-stringified; options.json: false prevents double-serialisation
      body: JSON.stringify({code: parkId}),
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 3600, retries: 3})
  async fetchCalendarPage(calendarPath: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.calendarBaseURL.replace(/\/+$/, '')}${calendarPath}`,
      options: {json: false},
    } as any as HTTPObj;
  }

  // ── Cached Data ──────────────────────────────────────────────

  @cache({ttlSeconds: 60})
  async getWaitTimesForPark(parkId: string): Promise<Array<WaitTimeEntry & {parkId: string}>> {
    const resp = await this.fetchWaitTimes(parkId);
    const body: WaitTimeResponse = await resp.json();
    if (!body?.data) return [];
    return body.data.map(entry => ({...entry, parkId}));
  }

  @cache({ttlSeconds: 60})
  async getAllWaitTimes(): Promise<Array<WaitTimeEntry & {parkId: string}>> {
    const results = await Promise.all(
      ALL_PARKS.map(park => this.getWaitTimesForPark(park.parkId)),
    );
    return results.flat();
  }

  // ── Entity Building ──────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return DESTINATIONS.map(d => ({
      id: d.id,
      name: d.name,
      entityType: 'DESTINATION',
      timezone: TIMEZONE,
      location: {latitude: d.lat, longitude: d.lng},
    } as Entity));
  }

  protected async buildEntityList(): Promise<Entity[]> {
    // Attraction entities are sourced from the live data API
    return chimelongEntities(await this.getAllWaitTimes());
  }

  // ── Live Data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    return chimelongLiveData(await this.getAllWaitTimes());
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const schedules: EntitySchedule[] = [];
    // No website configured: publish no hours rather than request a relative URL.
    if (!this.calendarBaseURL) return schedules;

    for (const park of ALL_PARKS) {
      const schedule = await this.getScheduleForPark(park);
      if (schedule.length > 0) {
        schedules.push({
          id: `park_${park.parkId}`,
          schedule,
        } as EntitySchedule);
      }
    }

    return schedules;
  }

  @cache({ttlSeconds: 3600})
  async getScheduleForPark(park: ParkConfig): Promise<EntitySchedule['schedule']> {
    const resp = await this.fetchCalendarPage(park.calendarPath);
    const html: string = await resp.text();
    if (!html) return [];

    return parseChimelongSchedule(html);
  }
}
