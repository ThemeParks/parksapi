import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule, ScheduleTypeEnum} from '@themeparks/typelib';
import {constructDateTime, formatDate, formatInTimezone} from '../../datetime.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';

const DESTINATION_ID = 'puroland';
const PARK_ID = 'puroland-park';
const PARK_NAME = {en: 'Sanrio Puroland', ja: 'サンリオピューロランド'};
const PARK_LOCATION = {latitude: 35.6247, longitude: 139.4290};

/** The content types of the park's site that become entities, and what each becomes. */
export const CONTENT_TYPES = {
  'ride-amusement': 'ATTRACTION',
  'greeting': 'ATTRACTION',
  'parade-show': 'SHOW',
  'restaurant': 'RESTAURANT',
} as const;

export type PuroContentType = keyof typeof CONTENT_TYPES;
export type PuroEntityType = (typeof CONTENT_TYPES)[PuroContentType];

/** One attraction, show, greeting or restaurant from the site's content index. */
export interface PuroItem {
  /** The site's content id, as a string. */
  id: string;
  contentType: PuroContentType;
  entityType: PuroEntityType;
  name: string;
}

/** A clock time range as the site writes it, zero-padded: "09:15" - "09:30". */
export interface PuroWindow {
  start: string;
  /** Empty when the site gives a start only. */
  end: string;
}

/** What the day's programme says about one content id. */
export interface PuroDayEntry {
  /** Name of the hall or floor it runs in ("メルヘンシアター"). */
  venue: string;
  windows: PuroWindow[];
}

export interface PuroDay {
  /** Programme entries by content id. */
  entries: Map<string, PuroDayEntry>;
  /** Content ids the programme lists as suspended for the day. */
  paused: Set<string>;
}

/** One row of the wait feed. */
export interface PuroWaitRow {
  /** Name as written, e.g. "ストロベリーホール [キャラグリレジデンス]". */
  name: string;
  /** "お休み中": not running today. */
  holiday: boolean;
  /** "終了": finished for today. */
  closed: boolean;
  /** True when the row gives a next start time instead of a queue length. */
  timed: boolean;
  /** 2 for a restaurant, whose timed row reads "Open HH:MM"; otherwise sessions. */
  facilityClass: number;
  waitTime: number | null;
  /** Zero-padded "HH:MM", or empty. */
  startAt: string;
}

export interface PuroWaitFeed {
  /** False when the feed says it is outside opening hours or a closed day. */
  open: boolean;
  /** When the feed was written, as epoch milliseconds, or null if it does not say. */
  updatedAt: number | null;
  rows: PuroWaitRow[];
}

export interface PuroRowStatus {
  status: 'OPERATING' | 'CLOSED';
  waitTime?: number;
}

/** One day of the calendar: its hours, or `closed` on a day the park marks as shut. */
export type PuroCalendarDay =
  | {date: string; closed: false; open: string; close: string}
  | {date: string; closed: true};

// The feeds are written by PHP: an empty value is `[]` or `{}`, not `""` or
// `null`, and numbers arrive as strings. Everything is read through these.
function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}
function flag(value: unknown): boolean {
  return parseInt(str(value), 10) === 1;
}
function clock(value: unknown): string {
  const m = str(value).match(/^(\d{1,2}):(\d{2})$/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}

/**
 * A name reduced to what identifies it. The wait feed and the content index
 * write the same thing differently ("~キキ&ララ~" / "Kiki＆Lala",
 * "キャラクターボートライド" / "サンリオキャラクターボートライド"), so width,
 * case, spacing and punctuation are dropped before two names are compared.
 */
export function nameKey(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s「」『』【】()[\]"'“”‘’・･☆★♡!?,.、。:;~〜～&＆―‐\-_/]/g, '');
}

/**
 * A content title as the site shows it. The index carries editors' notes in
 * leading brackets ("【11/3更新】レディキティハウス"); the pages drop them.
 */
export function displayName(title: string): string {
  return decodeHtmlEntities(stripHtmlTags(title)).replace(/^(?:\s*【[^】]*】)+\s*/, '').replace(/\s+/g, ' ').trim();
}

/** Read one content collection into items. Entries with no id or no name are dropped. */
export function parseContentIndex(json: unknown, contentType: PuroContentType): PuroItem[] {
  if (!Array.isArray(json)) return [];
  const out: PuroItem[] = [];
  for (const post of json) {
    const id = str(post?.id);
    const name = displayName(str(post?.title?.rendered));
    if (!/^\d+$/.test(id) || !name) continue;
    out.push({id, contentType, entityType: CONTENT_TYPES[contentType], name});
  }
  return out;
}

/**
 * Read a day's programme.
 *
 * The file groups entries by kind and nests them differently in each group
 * (shows by time slot, greetings by name, the rest in lists), but every entry
 * has the same core: `post.post_id`, `floor.title` and `time.start_end`. The
 * whole tree is walked for objects of that shape. A show appears once per
 * performance, each with that performance's own start and end, so the windows
 * of one content id are merged and sorted.
 */
export function parseDay(json: any): PuroDay {
  const entries = new Map<string, PuroDayEntry>();
  const paused = new Set<string>();

  const add = (node: any) => {
    const id = str(node.post.post_id);
    if (!id) return;
    const entry = entries.get(id) ?? {venue: '', windows: []};
    if (!entry.venue) entry.venue = str(node.floor?.title);
    const ranges = node.time?.start_end;
    for (const range of Array.isArray(ranges) ? ranges : [ranges]) {
      const start = clock(range?.start);
      if (!start || entry.windows.some((w) => w.start === start)) continue;
      entry.windows.push({start, end: clock(range?.end)});
    }
    entry.windows.sort((a, b) => a.start.localeCompare(b.start));
    entries.set(id, entry);
  };

  const walk = (node: any, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, depth + 1);
      return;
    }
    if (node.post && typeof node.post === 'object' && node.post.post_id !== undefined) {
      add(node);
      return;
    }
    for (const child of Object.values(node)) walk(child, depth + 1);
  };
  walk(json?.schedule, 0);

  for (const item of Array.isArray(json?.pause) ? json.pause : []) {
    const id = str(item?.post?.post_id);
    if (id) paused.add(id);
  }

  return {entries, paused};
}

/**
 * Read the wait feed.
 *
 * Outside opening hours and on closed days the feed has no rows and sets its
 * own `holiday` flag. Otherwise it has one row per numbered hall, ride or
 * restaurant counter.
 *
 * @param timezoneOffset the park's UTC offset, "+09:00", to read `updated_at`
 */
export function parseWaitFeed(json: any, timezoneOffset: string): PuroWaitFeed {
  const stamp = str(json?.updated_at).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  const written = stamp
    ? Date.parse(`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}${timezoneOffset}`)
    : NaN;

  const rows: PuroWaitRow[] = [];
  for (const item of Array.isArray(json?.item) ? json.item : []) {
    const info = item?.info;
    const name = str(info?.name_ja);
    if (!name) continue;
    const wait = parseInt(str(info.waiting_time), 10);
    rows.push({
      name,
      holiday: flag(info.is_holiday),
      closed: flag(info.is_closed),
      timed: flag(info.is_show),
      facilityClass: parseInt(str(info.facility_class), 10) || 0,
      waitTime: Number.isFinite(wait) && wait >= 0 ? wait : null,
      startAt: clock(info.start_at),
    });
  }

  return {
    open: !flag(json?.holiday) && rows.length > 0,
    updatedAt: Number.isFinite(written) ? written : null,
    rows,
  };
}

/**
 * Turn one row into a status, in the order the park's own page reads it:
 *
 * - not running today ("お休み中")                -> CLOSED
 * - finished for today ("終了")                   -> CLOSED
 * - a queue length ("80分待ち")                    -> OPERATING with that wait
 * - a restaurant's opening time ("Open 11:00")    -> CLOSED until then, OPERATING from it
 * - a next session time ("次回 15:15")             -> OPERATING, no queue length
 *
 * The feed keeps a number in `waiting_time` on every row, including rows that
 * are finished or timed. It is only a queue length on a row that is neither.
 *
 * @param nowHHMM park-local time as "HH:MM"
 */
export function rowStatus(row: PuroWaitRow, nowHHMM: string): PuroRowStatus {
  if (row.holiday || row.closed) return {status: 'CLOSED'};
  if (!row.timed) return row.waitTime === null ? {status: 'OPERATING'} : {status: 'OPERATING', waitTime: row.waitTime};
  if (row.facilityClass === 2 && row.startAt && nowHHMM < row.startAt) return {status: 'CLOSED'};
  return {status: 'OPERATING'};
}

/** Several rows for one place (a restaurant's two counters): open if any is, with the longest wait. */
export function mergeStatuses(statuses: PuroRowStatus[]): PuroRowStatus | null {
  if (statuses.length === 0) return null;
  const open = statuses.filter((s) => s.status === 'OPERATING');
  if (open.length === 0) return {status: 'CLOSED'};
  const waits = open.map((s) => s.waitTime).filter((w): w is number => w !== undefined);
  return waits.length > 0 ? {status: 'OPERATING', waitTime: Math.max(...waits)} : {status: 'OPERATING'};
}

/**
 * Find the item a wait row is about.
 *
 * Rows carry no usable id, only a name, and for a hall the name is the hall's
 * with the current programme sometimes added in brackets:
 * "ディスカバリーシアター[シナモロールの小さな大冒険]". Tried in order:
 *
 * 1. the text in brackets, as an item's name;
 * 2. the text before the brackets, as an item's name;
 * 3. the text before the brackets, as a hall, when exactly one item is on
 *    today's programme there.
 *
 * A name matches when it equals an item's name or is a part of exactly one.
 * Anything ambiguous matches nothing.
 */
export function matchRow(row: Pick<PuroWaitRow, 'name'>, items: PuroItem[], day: PuroDay | null): PuroItem | null {
  const bracket = row.name.match(/[[［【]([^\]］】]*)[\]］】]/);
  const base = nameKey(row.name.replace(/[[［【].*$/, ''));
  const inner = bracket ? nameKey(bracket[1]) : '';

  const byName = (key: string): PuroItem | null => {
    if (key.length < 4) return null;
    const exact = items.filter((i) => nameKey(i.name) === key);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
    const partial = items.filter((i) => nameKey(i.name).includes(key));
    return partial.length === 1 ? partial[0] : null;
  };

  const named = byName(inner) ?? byName(base);
  if (named) return named;

  if (day && base) {
    const there = items.filter((i) => {
      const entry = day.entries.get(i.id);
      return entry !== undefined && nameKey(entry.venue) === base;
    });
    if (there.length === 1) return there[0];
  }
  return null;
}

/**
 * Read a month's calendar. A day marked shut is `closed`; a day that cannot be
 * read is left out, which is not the same thing.
 */
export function parseMonth(json: any): PuroCalendarDay[] {
  const month = str(json?.month_year).match(/^(\d{4})\/(\d{1,2})$/);
  if (!month || !json?.schedule || typeof json.schedule !== 'object') return [];
  const out: PuroCalendarDay[] = [];
  for (const [dayKey, day] of Object.entries<any>(json.schedule)) {
    if (!/^\d{1,2}$/.test(dayKey)) continue;
    const date = `${month[1]}-${month[2].padStart(2, '0')}-${dayKey.padStart(2, '0')}`;
    const status = parseInt(str(day?.status), 10);
    if (status === 0) {
      out.push({date, closed: true});
      continue;
    }
    if (status !== 1) continue;
    const open = clock(day.start);
    const close = clock(day.end);
    if (!open || !close) continue;
    out.push({date, closed: false, open, close});
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Sanrio Puroland, Tokyo: an indoor park of theatres, two rides, character
 * greetings and restaurants.
 *
 * Four public sources on the park's website:
 *
 * - the content index, for the list of rides, shows, greetings and restaurants;
 * - the day's programme, for show times and each place's hours;
 * - the wait feed, for queue lengths and what has finished;
 * - the month calendars, for opening hours.
 */
@destinationController({category: 'Sanrio'})
export class Puroland extends Destination {
  /** Origin of the park's website. */
  @config baseUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';
  /** Calendar months to fetch, counting the current one. */
  @config scheduleMonths: number = 4;
  /** A wait feed written longer ago than this is not used. */
  @config staleMinutes: number = 60;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PUROLAND');
  }

  private requireBaseUrl(): string {
    if (!this.baseUrl) throw new Error('Puroland requires PUROLAND_BASEURL to be set');
    return this.baseUrl.replace(/\/+$/, '');
  }

  // ===== HTTP Fetches =====

  @http({cacheSeconds: 43200, retries: 2})
  async fetchContentIndex(contentType: PuroContentType): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/wp-json/wp/v2/${contentType}?per_page=100&_fields=id,title`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** The wait feed. `minute` only makes each minute's address distinct, as the park's page does. */
  @http({cacheSeconds: 60, retries: 1})
  async fetchWaitFeed(minute: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/system/json/waiting/waiting.json?${minute}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** @param day park-local date as "YYYYMMDD" */
  @http({cacheSeconds: 300, retries: 1})
  async fetchDay(day: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/system/json/schedule/day/${day}.json`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** @param month "YYYYMM" */
  @http({cacheSeconds: 10800, retries: 1})
  async fetchMonth(month: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/common_v2/json/${month}.json`,
      options: {json: true},
    } as any as HTTPObj;
  }

  // ===== Cached, parsed data =====

  @cache({ttlSeconds: 43200})
  async getItems(): Promise<PuroItem[]> {
    const lists = await Promise.all(
      (Object.keys(CONTENT_TYPES) as PuroContentType[]).map(async (contentType) => {
        const resp = await this.fetchContentIndex(contentType);
        return parseContentIndex(await resp.json(), contentType);
      }),
    );
    return lists.flat();
  }

  /** @param month "YYYYMM" */
  @cache({ttlSeconds: 10800})
  async getMonth(month: string): Promise<PuroCalendarDay[]> {
    const resp = await this.fetchMonth(month);
    return parseMonth(await resp.json());
  }

  /**
   * What the calendar says about `now`: `shut` on a day marked closed or
   * outside the day's hours, `open` inside them, `unknown` when the day is not
   * in the calendar or the calendar cannot be read.
   */
  private async calendarAt(now: Date): Promise<'shut' | 'open' | 'unknown'> {
    try {
      const today = formatDate(now, this.timezone);
      const day = (await this.getMonth(today.slice(0, 7).replace('-', ''))).find((d) => d.date === today);
      if (!day) return 'unknown';
      if (day.closed) return 'shut';
      const open = Date.parse(constructDateTime(day.date, day.open, this.timezone));
      const close = Date.parse(constructDateTime(day.date, day.close, this.timezone));
      if (!Number.isFinite(open) || !Number.isFinite(close)) return 'unknown';
      return now.getTime() < open || now.getTime() > close ? 'shut' : 'open';
    } catch {
      return 'unknown';
    }
  }

  // ===== Entities =====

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
    const items = await this.getItems();

    const park: Entity = {
      id: PARK_ID,
      name: PARK_NAME,
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: PARK_LOCATION,
    } as Entity;

    return [
      park,
      ...items.map((item) => ({
        id: item.id,
        // The content index is Japanese only.
        name: {ja: item.name},
        entityType: item.entityType,
        parentId: PARK_ID,
        parkId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity)),
    ];
  }

  // ===== Live Data =====

  protected async buildLiveData(): Promise<LiveData[]> {
    const items = await this.getItems();
    const now = new Date();
    const iso = formatInTimezone(now, this.timezone, 'iso');
    const today = formatDate(now, this.timezone);
    const nowHHMM = iso.slice(11, 16);
    const offset = iso.slice(19);

    const [feed, day] = await Promise.all([
      this.fetchWaitFeed(Math.floor(now.getTime() / 60000))
        .then(async (resp) => parseWaitFeed(await resp.json(), offset))
        .catch((err) => {
          console.warn(`[Puroland] No wait feed: ${(err as Error).message}`);
          return null;
        }),
      this.fetchDay(today.replace(/-/g, ''))
        .then(async (resp) => parseDay(await resp.json()))
        .catch((err) => {
          console.warn(`[Puroland] No programme for ${today}: ${(err as Error).message}`);
          return null;
        }),
    ]);

    // The feed is the live reading and is believed while it is fresh. It
    // says when it was written; one written long ago has stopped updating
    // (it is left untouched overnight), and then neither its rows nor its
    // "closed" are used. With no fresh feed the calendar says whether the
    // park is shut, and the day's programme does the rest.
    const stale = feed !== null && feed.updatedAt !== null
      && now.getTime() - feed.updatedAt > this.staleMinutes * 60000;
    const usable = stale ? null : feed;
    let parkShut = usable !== null && !usable.open;
    if (usable === null) {
      parkShut = (await this.calendarAt(now)) === 'shut';
      if (stale && !parkShut) {
        const minutes = Math.round((now.getTime() - feed!.updatedAt!) / 60000);
        console.warn(`[Puroland] Wait feed is ${minutes} minutes old, not using it`);
      }
    }
    const rows = usable?.open ? usable.rows : null;

    // Wait rows, grouped by the item each one is about.
    const byItem = new Map<string, PuroRowStatus[]>();
    for (const row of rows ?? []) {
      const item = matchRow(row, items, day);
      if (!item) continue;
      const list = byItem.get(item.id) ?? [];
      list.push(rowStatus(row, nowHHMM));
      byItem.set(item.id, list);
    }

    const slot = (type: string, w: PuroWindow) => ({
      type,
      startTime: constructDateTime(today, w.start, this.timezone),
      endTime: w.end ? constructDateTime(today, w.end, this.timezone) : null,
    });
    const within = (w: PuroWindow) => nowHHMM >= w.start && (!w.end || nowHHMM <= w.end);

    const out: LiveData[] = [];
    for (const item of items) {
      const fromRows = mergeStatuses(byItem.get(item.id) ?? []);
      const entry = day?.entries.get(item.id);
      const windows = entry?.windows ?? [];
      const ld: LiveData = {id: item.id} as LiveData;

      if (item.entityType === 'SHOW') {
        // A show is its performances. A hall's row can close it for the day
        // or add the queue at the door, nothing more.
        if (windows.length > 0) ld.showtimes = windows.map((w) => slot('Performance Time', w));
        if (parkShut || fromRows?.status === 'CLOSED') ld.status = 'CLOSED';
        else if (day || fromRows) ld.status = windows.length > 0 || fromRows ? 'OPERATING' : 'CLOSED';
        else continue;
      } else {
        if (windows.length > 0) ld.operatingHours = windows.map((w) => slot('OPERATING', w));
        if (parkShut) ld.status = 'CLOSED';
        else if (fromRows) ld.status = fromRows.status;
        // No row: the day's programme decides. Suspended, absent from the
        // programme, or outside its hours is CLOSED.
        else if (day) ld.status = !day.paused.has(item.id) && windows.some(within) ? 'OPERATING' : 'CLOSED';
        else continue;
      }

      if (ld.status === 'OPERATING' && fromRows?.waitTime !== undefined) {
        if (item.entityType === 'RESTAURANT') ld.diningAvailability = [{waitTime: fromRows.waitTime}];
        else ld.queue = {STANDBY: {waitTime: fromRows.waitTime}};
      }
      out.push(ld);
    }
    return out;
  }

  // ===== Schedules =====

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const today = formatDate(new Date(), this.timezone);
    const [year, month] = today.split('-').map((s) => parseInt(s, 10));

    const schedule: NonNullable<EntitySchedule['schedule']> = [];
    for (let i = 0; i < this.scheduleMonths; i++) {
      const y = year + Math.floor((month - 1 + i) / 12);
      const m = ((month - 1 + i) % 12) + 1;
      const key = `${y}${String(m).padStart(2, '0')}`;
      // A month the park has not published yet is a missing file, not an error.
      const days = await this.getMonth(key)
        .catch((err) => {
          console.warn(`[Puroland] No calendar for ${key}: ${(err as Error).message}`);
          return [] as PuroCalendarDay[];
        });
      for (const day of days) {
        if (day.closed || day.date < today) continue;
        // One unreadable day costs that day, never the whole calendar.
        try {
          schedule.push({
            date: day.date,
            type: ScheduleTypeEnum.OPERATING,
            openingTime: constructDateTime(day.date, day.open, this.timezone),
            closingTime: constructDateTime(day.date, day.close, this.timezone),
          });
        } catch (err) {
          console.warn(`[Puroland] Skipping schedule day ${day.date}: ${(err as Error).message}`);
        }
      }
    }

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}
