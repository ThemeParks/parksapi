import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {AttractionTypeEnum, ScheduleTypeEnum} from '@themeparks/typelib';
import type {Entity, EntitySchedule, LiveData, MultilangString} from '@themeparks/typelib';
import {constructDateTime, formatDate, formatInTimezone} from '../../datetime.js';

/**
 * Huis Ten Bosch, Nagasaki.
 *
 * The official app is a shell around a web app, and everything it shows comes
 * from two JSON calls that need no login, token or app header:
 *
 * - `init`: every facility with its hours for today, and the park's hours for
 *   today and tomorrow;
 * - `wait_time`: the facilities that have a live status, cached for a minute
 *   by the park's own CDN.
 *
 * The hours further ahead are a calendar file on the park's website. It is
 * optional: without it only the two days of `init` are published.
 *
 * The two calls share the facility id, so a status row joins its attraction
 * with no matching by name.
 */

export const HUISTENBOSCH_PARK_ID = 'huistenbosch-park';

/** The centre of the attractions that report a status. */
export const HUISTENBOSCH_LOCATION = {latitude: 33.0852, longitude: 129.7886};

const DESTINATION_ID = 'huistenbosch';
const PARK_NAME: MultilangString = {en: 'Huis Ten Bosch', ja: 'ハウステンボス'};

/** The park files each facility under a kind. Only this one is an attraction. */
const ATTRACTION_KIND = 1;
/** Boats and other vehicles that carry guests around. */
const TOUR_GENRE = '乗り物／周遊';

/** Not running now: held for a moment, for the day, or for repairs. */
const DOWN_WORDS = new Set(['一時見合わせ', '終日見合わせ', 'メンテナンス中']);
/** Not running because the hours are over. */
const CLOSED_WORDS = new Set(['営業時間外', '受付終了']);
/** A boat that is sailing, used where a ride would show a queue length. */
const RUNNING_WORD = '運営中';
/** A boat that sails on a timetable: "次回出港: 18:10" is the next departure. */
const NEXT_DEPARTURE = /^次回出港/;

const CLOCK = /^(\d{1,2}):(\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

type ScheduleEntry = EntitySchedule['schedule'][number];

/** A facility, from either call. Only the fields read here are listed. */
export type HbFacility = {
  id?: number | string | null;
  kind?: number | null;
  name?: string | null;
  name_en?: string | null;
  name_ko?: string | null;
  name_zh_chs?: string | null;
  genre?: string | null;
  lat?: string | number | null;
  lng?: string | number | null;
  /** The facility's hours on the day the call describes. */
  hour_open?: string | null;
  hour_close?: string | null;
  /** Reception has ended: suspended, or closed for the day. */
  is_close?: boolean | null;
  /** The facility has a live status at all. */
  is_wait?: boolean | null;
  type?: string | null;
  /** Minutes as text while running, a status word otherwise. */
  wait_time?: string | number | null;
  /** What the app prints: "30分", or a status word. */
  wait_name?: string | null;
};

/** One day of opening hours, as the calendar file and `init` both describe it. */
export type HbDay = {
  date: string;
  open: string | null;
  close: string | null;
  last: string | null;
};

/** A day's opening hours. */
export type HbParkHours = {open: string; close: string};

/** What one call of `init` holds. */
export type HbInit = {
  facilities: HbFacility[];
  days: HbDay[];
};

// ── Reading the payloads ───────────────────────────────────────

function isObject(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function text(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** A clock time as `HH:mm`, or null when it is not one. */
function clock(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(CLOCK);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : null;
}

/** A facility's id as a string. Ids are numbers upstream. */
function facilityId(raw: unknown): string | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return raw.trim();
  return null;
}

function toNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function byDate(a: {date: string}, b: {date: string}): number {
  return a.date.localeCompare(b.date);
}

/**
 * The `data` object of a call.
 *
 * Anything else is an error. A failure can arrive as an object with another
 * `status_code`, and reading that as "no facilities" would publish an empty
 * park as fact.
 */
export function hbData(body: unknown): Record<string, any> {
  if (isObject(body) && Number(body.status_code) === 1 && isObject(body.data)) return body.data;
  const code = isObject(body) ? JSON.stringify(body.status_code) : 'none';
  throw new Error(`HuisTenBosch: unexpected response, status_code ${code}`);
}

/** The facility rows of a call. */
export function hbFacilities(data: unknown): HbFacility[] {
  const rows = isObject(data) ? data.facilities : null;
  return Array.isArray(rows) ? rows.filter(isObject) : [];
}

/** The days `init` carries: today first, then tomorrow. */
export function hbFeedDays(data: unknown): HbDay[] {
  const rows = isObject(data) ? data.calendars : null;
  if (!Array.isArray(rows)) return [];
  return rows.filter(isObject)
    .map((row): HbDay => ({
      date: typeof row.date === 'string' ? row.date : '',
      open: clock(row.open),
      close: clock(row.close),
      last: clock(row.last),
    }))
    .filter((day) => DATE.test(day.date))
    .sort(byDate);
}

/**
 * The park's hours for `date`, but only from a feed that describes that day.
 *
 * `init` lists two days. Just after midnight a feed cached before then still
 * lists yesterday first and today second, and its facility hours belong to
 * yesterday. So the day asked for has to be the feed's first day.
 */
export function hbFeedDay(days: HbDay[], date: string): HbParkHours | null {
  if (!Array.isArray(days) || !days.length) return null;
  const first = days.map((day) => day.date).sort()[0];
  if (first !== date) return null;
  const day = days.find((d) => d.date === date);
  const open = clock(day?.open);
  const close = clock(day?.close);
  return open && close ? {open, close} : null;
}

/**
 * Every day of the calendar file, closed days included (they carry no hours).
 *
 * The file is one object per month, keyed `YYYYMM`, each holding its days keyed
 * by the day of the month without a leading zero.
 */
export function hbCalendarDays(body: unknown): HbDay[] {
  const out: HbDay[] = [];
  if (!isObject(body)) return out;
  for (const [month, value] of Object.entries(body)) {
    if (!/^\d{6}$/.test(month) || !isObject(value) || !isObject(value.dates)) continue;
    for (const [dayOfMonth, hours] of Object.entries(value.dates)) {
      const n = Number(dayOfMonth);
      if (!Number.isInteger(n) || n < 1 || n > 31 || !isObject(hours)) continue;
      out.push({
        date: `${month.slice(0, 4)}-${month.slice(4)}-${String(n).padStart(2, '0')}`,
        open: clock(hours.open_hour),
        close: clock(hours.close_hour),
        last: clock(hours.limit_hour),
      });
    }
  }
  return out.sort(byDate);
}

// ── Entities ───────────────────────────────────────────────────

/**
 * The attraction rows.
 *
 * The park files its buses, rental-cycle desks and cruise ship under its
 * attractions too. The boats that report a status are rides, so they stay; a
 * vehicle that reports nothing is transport, and is left out.
 */
export function hbAttractions(facilities: HbFacility[]): HbFacility[] {
  const seen = new Set<string>();
  const out: HbFacility[] = [];
  for (const row of Array.isArray(facilities) ? facilities : []) {
    if (!isObject(row) || Number(row.kind) !== ATTRACTION_KIND) continue;
    const id = facilityId(row.id);
    if (id === null || seen.has(id) || !text(row.name)) continue;
    if (row.is_wait !== true && text(row.genre) === TOUR_GENRE) continue;
    seen.add(id);
    out.push(row);
  }
  return out.sort((a, b) => Number(a.id) - Number(b.id));
}

/** The names the park publishes, in the languages it publishes them. */
export function hbNames(row: HbFacility): MultilangString {
  const out: MultilangString = {};
  const add = (lang: keyof MultilangString, raw: unknown) => {
    const value = text(raw);
    if (value) out[lang] = value;
  };
  add('ja', row.name);
  add('en', row.name_en);
  add('ko', row.name_ko);
  add('zh', row.name_zh_chs);
  return out;
}

/** A coordinate pair when both values are numbers inside the park. */
export function hbLocation(row: HbFacility): {latitude: number; longitude: number} | undefined {
  const lat = toNumber(row.lat);
  const lng = toNumber(row.lng);
  if (lat === null || lng === null) return undefined;
  if (lat < 33.07 || lat > 33.1 || lng < 129.77 || lng > 129.81) return undefined;
  return {latitude: lat, longitude: lng};
}

/** The attraction type the park's own genre adds up to. */
export function hbAttractionType(genre: unknown): AttractionTypeEnum {
  const value = text(genre);
  if (value === 'ライド') return AttractionTypeEnum.RIDE;
  if (value === TOUR_GENRE) return AttractionTypeEnum.TRANSPORT;
  return AttractionTypeEnum.OTHER;
}

// ── Live data ──────────────────────────────────────────────────

/** A queue length in whole minutes, or null when the value is not one. */
export function hbMinutes(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  if (typeof raw !== 'string' || !/^\s*\d+(\.\d+)?\s*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** The minutes in a label such as "30分". */
function labelMinutes(label: string): number | null {
  const m = label.match(/^(\d+)\s*分$/);
  return m ? Number(m[1]) : null;
}

/**
 * Whether `now` is inside the facility's hours, falling back to the park's.
 *
 * Only a zero queue is held back by this, because zero is also the value that
 * sits beside every status word. No hours from anywhere is not evidence that
 * anything is shut.
 */
function isOpenNow(row: HbFacility, now: Date, tz: string, parkToday: HbParkHours | null): boolean {
  const time = formatInTimezone(now, tz, 'iso').slice(11, 16);
  const own = clock(row.hour_open);
  const ownClose = clock(row.hour_close);
  const open = own ?? parkToday?.open ?? null;
  const close = ownClose ?? parkToday?.close ?? null;
  if (open === null || close === null) return true;
  return open <= time && time <= close;
}

/**
 * Live data for one status row.
 *
 * - A status word decides first, whatever number sits beside it.
 * - A queue length is a reading and is published as it stands, outside any
 *   published hours too. A park runs private hires and unlisted evenings.
 * - Zero only counts inside the hours: the app prints it as "no queue", and
 *   never for a ride that is shut.
 * - A row with no status gives no reading. Missing is never CLOSED.
 * - A status word that is not known is CLOSED, and reported: an unknown word
 *   must not publish a ride as open.
 */
export function hbFacilityLiveData(
  row: HbFacility,
  now: Date,
  tz: string,
  parkToday: HbParkHours | null,
  onUnknown?: (label: string) => void,
): LiveData | null {
  if (row.is_wait === false) return null;
  const id = facilityId(row.id);
  if (id === null) return null;
  const label = text(row.wait_name);

  if (DOWN_WORDS.has(label)) return {id, status: 'DOWN'} as LiveData;

  const minutes = hbMinutes(row.wait_time) ?? labelMinutes(label);
  if (minutes !== null) {
    if (row.is_close === true || CLOSED_WORDS.has(label)) return {id, status: 'CLOSED'} as LiveData;
    if (minutes === 0 && !isOpenNow(row, now, tz, parkToday)) return {id, status: 'CLOSED'} as LiveData;
    return {id, status: 'OPERATING', queue: {STANDBY: {waitTime: minutes}}} as LiveData;
  }

  if (CLOSED_WORDS.has(label)) return {id, status: 'CLOSED'} as LiveData;
  if (label === RUNNING_WORD) return {id, status: 'OPERATING'} as LiveData;
  if (NEXT_DEPARTURE.test(label)) {
    return {id, status: isOpenNow(row, now, tz, parkToday) ? 'OPERATING' : 'CLOSED'} as LiveData;
  }
  if (label === '') return null;

  onUnknown?.(label);
  return {id, status: 'CLOSED'} as LiveData;
}

/**
 * Live data for the attractions, each joined to its status row by facility id.
 *
 * Only the attractions are published: the status call also carries restaurants
 * and the onsen, and a repeated row is read once.
 */
export function hbLiveData(
  attractions: HbFacility[],
  waitRows: HbFacility[],
  now: Date,
  tz: string,
  parkToday: HbParkHours | null,
  onUnknown?: (label: string) => void,
): LiveData[] {
  const byId = new Map<string, HbFacility>();
  for (const row of Array.isArray(waitRows) ? waitRows : []) {
    if (!isObject(row)) continue;
    const id = facilityId(row.id);
    if (id !== null && !byId.has(id)) byId.set(id, row);
  }

  const out: LiveData[] = [];
  for (const attraction of attractions) {
    const row = byId.get(facilityId(attraction.id) ?? '');
    if (!row) continue;
    const live = hbFacilityLiveData(row, now, tz, parkToday, onUnknown);
    if (live) out.push(live);
  }
  return out;
}

// ── Schedules ──────────────────────────────────────────────────

/**
 * The park's opening hours from `today` on.
 *
 * The calendar file is read first and the two days of `init` fill in any day
 * it does not carry. A closed day has no entry. A day whose hours cannot be
 * read is skipped on its own, and `onSkip` is told.
 */
export function hbParkSchedule(
  calendarDays: HbDay[],
  feedDays: HbDay[],
  today: string,
  tz: string,
  onSkip?: (date: string, reason: string) => void,
): ScheduleEntry[] {
  const wanted = new Map<string, HbDay>();
  for (const day of [...(calendarDays ?? []), ...(feedDays ?? [])]) {
    if (!isObject(day) || typeof day.date !== 'string' || day.date < today) continue;
    // The first source to name a day is the one believed for it.
    if (!wanted.has(day.date)) wanted.set(day.date, day);
  }

  const out: ScheduleEntry[] = [];
  for (const date of [...wanted.keys()].sort()) {
    const day = wanted.get(date)!;
    if (!day.open || !day.close) continue;
    try {
      out.push(dayEntry(date, day.open, day.close, tz));
    } catch (err) {
      onSkip?.(date, (err as Error).message);
    }
  }
  return out;
}

/**
 * Each attraction's hours for today, as `init` lists them.
 *
 * Nothing at all when `init` does not describe today: a feed that is a day
 * behind carries the hours of the day behind. Rides differ from the park, and
 * from each other: several close at 18:00 while the park runs to 21:00.
 */
export function hbFacilitySchedules(
  facilities: HbFacility[],
  feedDays: HbDay[],
  today: string,
  tz: string,
  onSkip?: (id: string, reason: string) => void,
): EntitySchedule[] {
  if (!hbFeedDay(feedDays, today)) return [];

  const out: EntitySchedule[] = [];
  for (const row of facilities) {
    const id = facilityId(row.id);
    const open = clock(row.hour_open);
    const close = clock(row.hour_close);
    if (id === null || !open || !close) continue;
    try {
      out.push({id, schedule: [dayEntry(today, open, close, tz)]});
    } catch (err) {
      onSkip?.(id, (err as Error).message);
    }
  }
  return out;
}

/**
 * One day's operating hours. The park writes a close after midnight as an
 * hour past 24, which rolls onto the next morning.
 */
function dayEntry(date: string, open: string, close: string, tz: string): ScheduleEntry {
  const openingTime = constructDateTime(date, open, tz);
  const closingTime = constructDateTime(date, close, tz);
  if (!(Date.parse(closingTime) > Date.parse(openingTime))) {
    throw new RangeError(`closes at ${close}, before it opens at ${open}`);
  }
  return {date, type: ScheduleTypeEnum.OPERATING, openingTime, closingTime};
}

// ── Destination ────────────────────────────────────────────────

@destinationController({category: 'Huis Ten Bosch'})
export class HuisTenBosch extends Destination {
  /** Base URL of the app's web API. */
  @config apiBase: string = '';
  /** Address of the opening-hours calendar file on the park's website. */
  @config calendarUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';

  private warnedStatuses = new Set<string>();

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('HUISTENBOSCH');
  }

  private requireApiBase(): string {
    if (!this.apiBase) throw new Error('HuisTenBosch requires HUISTENBOSCH_APIBASE to be set');
    return this.apiBase.replace(/\/+$/, '');
  }

  // ── HTTP ─────────────────────────────────────────────────────

  /** An hour: the hours inside roll over at midnight in the park. */
  @http({cacheSeconds: 3600, retries: 2})
  async fetchInit(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireApiBase()}/init`,
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 60, retries: 1})
  async fetchWaitTime(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireApiBase()}/wait_time`,
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 2})
  async fetchCalendar(): Promise<HTTPObj> {
    if (!this.calendarUrl) throw new Error('HuisTenBosch requires HUISTENBOSCH_CALENDARURL to be set');
    return {
      method: 'GET',
      url: this.calendarUrl,
      options: {json: true},
    } as any as HTTPObj;
  }

  // ── Cached, parsed data ──────────────────────────────────────

  @cache({ttlSeconds: 3600})
  async getInit(): Promise<HbInit> {
    const resp = await this.fetchInit();
    const data = hbData(await resp.json());
    return {facilities: hbFacilities(data), days: hbFeedDays(data)};
  }

  @cache({ttlSeconds: 60})
  async getWaitFacilities(): Promise<HbFacility[]> {
    const resp = await this.fetchWaitTime();
    return hbFacilities(hbData(await resp.json()));
  }

  /**
   * The days on the website calendar. Nothing when no calendar is configured.
   *
   * That answer is not cached: the setting can be added later, and a stored
   * "nothing" would then outlive the change for half a day.
   */
  async getCalendarDays(): Promise<HbDay[]> {
    if (!this.calendarUrl) return [];
    return this.loadCalendarDays();
  }

  @cache({ttlSeconds: 43200})
  async loadCalendarDays(): Promise<HbDay[]> {
    const resp = await this.fetchCalendar();
    return hbCalendarDays(await resp.json());
  }

  // ── Entities ─────────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: PARK_NAME,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: HUISTENBOSCH_LOCATION,
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const {facilities} = await this.getInit();

    const park: Entity = {
      id: HUISTENBOSCH_PARK_ID,
      name: PARK_NAME,
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: HUISTENBOSCH_LOCATION,
    } as Entity;

    const attractions = hbAttractions(facilities).map((row): Entity => {
      const entity: Entity = {
        id: String(row.id),
        name: hbNames(row),
        entityType: 'ATTRACTION',
        attractionType: hbAttractionType(row.genre),
        parentId: HUISTENBOSCH_PARK_ID,
        parkId: HUISTENBOSCH_PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity;
      const location = hbLocation(row);
      if (location) entity.location = location;
      return entity;
    });

    return [park, ...attractions];
  }

  // ── Live data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const [init, waitRows] = await Promise.all([
      this.getInit(),
      this.getWaitFacilities(),
    ]);
    const now = new Date();
    const today = formatDate(now, this.timezone);

    return hbLiveData(
      hbAttractions(init.facilities),
      waitRows,
      now,
      this.timezone,
      hbFeedDay(init.days, today),
      (label) => {
        if (this.warnedStatuses.has(label)) return;
        this.warnedStatuses.add(label);
        console.warn(`[HuisTenBosch] Unknown status "${label}" published as CLOSED`);
      },
    );
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const [init, calendarDays] = await Promise.all([
      this.getInit(),
      // Without the calendar the park still has its next two days.
      this.getCalendarDays().catch((err: unknown) => {
        console.warn(`[HuisTenBosch] No calendar file, publishing the app feed's days only: ${(err as Error).message}`);
        return [] as HbDay[];
      }),
    ]);
    const today = formatDate(new Date(), this.timezone);
    const onSkip = (which: string, reason: string) => {
      console.warn(`[HuisTenBosch] Skipping the hours of ${which}: ${reason}`);
    };

    const park: EntitySchedule['schedule'] = hbParkSchedule(calendarDays, init.days, today, this.timezone, onSkip);
    return [
      {id: HUISTENBOSCH_PARK_ID, schedule: park},
      ...hbFacilitySchedules(hbAttractions(init.facilities), init.days, today, this.timezone, onSkip),
    ];
  }
}
