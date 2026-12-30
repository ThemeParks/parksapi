import {Destination, DestinationConstructor} from '../../destination.js';
import {cache, CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {bypassHttpCache} from '../../httpCacheBypass.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule, ScheduleTypeEnum} from '@themeparks/typelib';
import {constructDateTime, formatDate, rollPastMidnightClose, shiftDateString} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';

const DESTINATION_ID = 'tokyodomecity';
const PARK_ID = 'tokyodomecity-park';
const PARK_NAME = 'Tokyo Dome City Attractions';
const PARK_NAME_JA = '東京ドームシティ アトラクションズ';
const PARK_LOCATION = {latitude: 35.7052, longitude: 139.7535};

/**
 * Cards of the attraction index that are not attractions with a queue, by the
 * site's id. Both are free, open to everybody, and their wait fragment is only
 * ever a dash, so it is not asked for either. Any other card is published, new
 * ones included.
 *
 * - `681`: Water Symphony, a fountain show set to music.
 * - `593`: Magical Mist, an area of water jets and mist.
 */
const NOT_ATTRACTIONS: ReadonlySet<string> = new Set(['681', '593']);

/** How long the live data waits for the calendar, which it can do without. */
const CALENDAR_WAIT_MS = 10_000;

const MINUTE_MS = 60_000;

/** How often a fragment is read while its attraction may be running. The site lets its own cache keep one this long. */
const READ_MS = 5 * MINUTE_MS;

/** How often a fragment is read when there is little reason to expect a change. */
const SLOW_READ_MS = 30 * MINUTE_MS;

/** How far on each side of the published hours the fragments are still read as by day. */
const BEFORE_OPENING_MS = 30 * MINUTE_MS;
const AFTER_CLOSING_MS = 60 * MINUTE_MS;

/** How long after opening yesterday's "cancelled for the whole day" can still be on the page. */
const LEFTOVER_MS = 60 * MINUTE_MS;

/** An attraction with nothing but dashes for this long is one that never gives a reading. */
const SILENT_AFTER_MS = 24 * 60 * MINUTE_MS;

/** How long a last reading is stored. */
const KEEP_READING_SECONDS = 30 * 86400;

/** One attraction card from the attraction index page. */
export interface TdcAttraction {
  /** The site's own numeric id, the one the wait fragment is addressed by. */
  id: string;
  /** Japanese name, as the park writes it. */
  name: string;
  /** English name from the translated index, when that page had the card. */
  nameEn?: string;
  /** Raw restriction text of the card (age, height, supervision). */
  restrictions: string;
}

/** One day of the opening-hours calendar. */
export interface TdcCalendarDay {
  date: string;
  open: string;
  close: string;
}

export interface TdcWaitStatus {
  status: LiveData['status'];
  waitTime?: number;
}

/** What is known about one attraction's fragment. Times are epoch milliseconds. */
interface TdcReading {
  /** The last fragment that could be read; null is a dash, no reading. */
  last?: TdcWaitStatus | null;
  /** When `last` was read. */
  readAt?: number;
  /** When the fragment last said anything but a dash. */
  spokeAt?: number;
  /** Whether `last` was "cancelled for the whole day". */
  cancelledAllDay?: boolean;
  /** When the fragment failed, if it has not been read since. */
  failedAt?: number;
}

/** Where a moment lies relative to the published hours. */
interface TdcHours {
  /**
   * - `open` inside the published hours
   * - `near` outside them, by no more than the margins
   * - `shut` outside them by more
   * - `unknown` when the calendar does not say
   */
  state: 'open' | 'near' | 'shut' | 'unknown';
  /** When the hours that `open` refers to began. */
  openedAt?: number;
}

/** The status word for "cancelled for the whole day". */
const CANCELLED_ALL_DAY = '終日中止';

/**
 * The words a wait fragment carries when it is not a wait time.
 *
 * - `営業時間外` outside opening hours
 * - `受付終了` no longer admitting guests today
 * - `終日中止` cancelled for the whole day
 * - `休止中` not running
 * - `雨天休止` / `強風休止` stopped for rain / strong wind
 * - `システム調整` system adjustment
 * - `定期点検` scheduled inspection
 *
 * The park publishes its planned stoppages, and `休止中` and `定期点検` match it:
 * both were shown on the night before a morning inspection that ended at 10:30 or
 * 12:00, on rides that had run that day. They are planned closures of a few
 * hours, so CLOSED, neither a breakdown nor a refurbishment.
 */
const STATUS_WORDS: ReadonlyMap<string, TdcWaitStatus['status']> = new Map([
  ['営業時間外', 'CLOSED'],
  ['受付終了', 'CLOSED'],
  [CANCELLED_ALL_DAY, 'CLOSED'],
  ['休止中', 'CLOSED'],
  ['雨天休止', 'DOWN'],
  ['強風休止', 'DOWN'],
  ['システム調整', 'DOWN'],
  ['定期点検', 'CLOSED'],
]);

/** Plain text of an HTML snippet: no tags or comments, entities decoded, whitespace collapsed. */
function plainText(html: string): string {
  return decodeHtmlEntities(stripHtmlTags(html)).replace(/\s+/g, ' ').trim();
}

/**
 * Read the attraction cards out of the attraction index page.
 *
 * Every card carries the address of its own wait fragment, and the id in that
 * address is the only stable key the page has: the title is translated per
 * language and the link path can be renamed.
 */
export function parseAttractionIndex(html: string): TdcAttraction[] {
  const out: TdcAttraction[] = [];
  const seen = new Set<string>();
  const cards = html.split(/<li[^>]*class="[^"]*m-layout-card__item[^"]*"[^>]*>/).slice(1);
  for (const card of cards) {
    const id = card.match(/\/api\/attraction\/(\d+)\/wait-time/)?.[1];
    const title = card.match(/m-card-attractions__titleText[^>]*>([\s\S]*?)<\/em>/)?.[1];
    if (!id || !title || seen.has(id)) continue;
    const name = plainText(title);
    if (!name) continue;
    seen.add(id);
    const box = card.match(/m-card-attractions__boxText[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? '';
    out.push({id, name, restrictions: plainText(box.replace(/<br\s*\/?>/gi, ' / '))});
  }
  return out;
}

/**
 * Height limits from a card's restriction text.
 *
 * `身長：130cm以上` is a minimum, `身長：105cm〜190cm` a minimum and a maximum.
 * The supervision notes after it ("120cm未満要付添") are not ride limits and
 * are left alone, which is why only the part up to the first separator is read.
 */
export function parseHeightLimits(restrictions: string): {min?: number; max?: number} {
  const height = restrictions.match(/身長[：:]\s*([^/]*)/)?.[1] ?? '';
  const range = height.match(/(\d+)\s*cm\s*[〜～~-]\s*(\d+)\s*cm/);
  if (range) return {min: parseInt(range[1], 10), max: parseInt(range[2], 10)};
  const min = height.match(/(\d+)\s*cm\s*以上/);
  if (min) return {min: parseInt(min[1], 10)};
  return {};
}

/**
 * Read one wait fragment.
 *
 * A running attraction says `現在<strong>30分</strong>待ち` ("currently a 30
 * minute wait"). The shortest queue is published as a band,
 * `現在<strong>0分～10分</strong>待ち`, and is reported as its upper end, 10:
 * the page never promises less than that. Anything else is a status word.
 *
 * An empty fragment or a lone dash says nothing about the attraction, so it
 * returns null and the caller publishes no reading rather than a guessed one.
 *
 * Wording that is not in the table is `unknown`. It is not read as closed: it
 * may be a new way to say open, or an error page served in place of the
 * fragment.
 */
export function parseWaitFragment(html: string): TdcWaitStatus | null | 'unknown' {
  const text = plainText(html).replace(/\s+/g, '');
  // A lone dash is what the site shows, around the clock, for something with no
  // queue to report (the fountain show, the mist area): no reading, not a closure.
  if (!text || /^[-－ー―]+$/.test(text)) return null;

  const wait = text.match(/(?:(\d+)分?[～〜~\-－])?(\d+)分待ち/);
  if (wait) {
    const minutes = parseInt(wait[2], 10);
    return Number.isFinite(minutes) ? {status: 'OPERATING', waitTime: minutes} : {status: 'OPERATING'};
  }

  // An ending can carry its time: "17:30受付終了".
  const status = STATUS_WORDS.get(text.replace(/^\d{1,2}:\d{2}(?=受付終了$)/, ''));
  return status ? {status} : 'unknown';
}

/**
 * Read the opening-hours calendar.
 *
 * Each day is a table cell stamped with its own ISO date, so nothing has to be
 * inferred from the month heading. A cell with no time range is a day the park
 * is closed and is left out.
 */
export function parseCalendar(html: string): TdcCalendarDay[] {
  const out: TdcCalendarDay[] = [];
  const cellRe = /<td[^>]*\bdata-date="(\d{4}-\d{2}-\d{2})"[^>]*>([\s\S]*?)<\/td>/g;
  let m: RegExpExecArray | null;
  while ((m = cellRe.exec(html)) !== null) {
    const hours = plainText(m[2]).match(/(\d{1,2}):(\d{2})\s*[～〜~\-－]\s*(\d{1,2}):(\d{2})/);
    if (!hours) continue;
    out.push({
      date: m[1],
      open: `${hours[1].padStart(2, '0')}:${hours[2]}`,
      close: `${hours[3].padStart(2, '0')}:${hours[4]}`,
    });
  }
  return out;
}

/**
 * Tokyo Dome City Attractions, Tokyo.
 *
 * Everything comes from the park's public website:
 *
 * - the attraction index page lists every attraction as a card;
 * - each card loads its own wait time as a small HTML fragment, one request per
 *   attraction. No page of the site carries them all, so a fragment is only read
 *   when it can have changed (see `isDue`);
 * - the hours page carries a month calendar with the opening hours of each day.
 *
 * The park has no gate: attractions are paid for one by one, and the published
 * hours are those of the attraction area as a whole.
 */
@destinationController({category: 'Tokyo Dome City'})
export class TokyoDomeCity extends Destination {
  /** Origin of the park's website, e.g. set by TOKYODOMECITY_BASEURL. */
  @config baseUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';
  @config scheduleMonthsAhead: number = 3;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('TOKYODOMECITY');
  }

  private requireBaseUrl(): string {
    if (!this.baseUrl) {
      throw new Error('Tokyo Dome City requires TOKYODOMECITY_BASEURL to be set');
    }
    return this.baseUrl.replace(/\/+$/, '');
  }

  // ===== HTTP Fetches =====

  @http({cacheSeconds: 43200, retries: 2, healthCheckArgs: ['']})
  async fetchAttractionIndex(language: string): Promise<HTTPObj> {
    const prefix = language ? `/${language}` : '';
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}${prefix}/at-raku/attractions`,
      options: {json: false},
    } as any as HTTPObj;
  }

  // Neither cached nor retried here: `readFragment` decides when to ask again.
  @http({retries: 0})
  async fetchWaitFragment(id: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/api/attraction/${encodeURIComponent(id)}/wait-time`,
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 2, healthCheckArgs: ['{today}']})
  async fetchCalendar(date: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/at-raku/schedule-price`,
      // The calendar's own month selector; the page's other date parameter
      // only moves the single-day panel above it.
      queryParams: {date2: date},
      options: {json: false},
    } as any as HTTPObj;
  }

  // ===== Cached, parsed data =====

  // Each read rejects when its page does not say what it should, and a
  // rejected @cache call is not stored, so the next run asks again. The pages
  // kept for hours skip the HTTP cache, which would hand back the same bad copy.

  /** Kept for twelve hours, or ten minutes while the English names are missing. */
  @cache({callback: (attractions: TdcAttraction[]) => (attractions.some((a) => a.nameEn) ? 43200 : 600)})
  async getAttractions(): Promise<TdcAttraction[]> {
    const resp = await bypassHttpCache(() => this.fetchAttractionIndex(''));
    const cards = parseAttractionIndex(await resp.text());
    if (cards.length === 0) throw new Error('Tokyo Dome City attraction index lists no attractions');
    const attractions = cards.filter(({id}) => !NOT_ATTRACTIONS.has(id));

    // The English index is the same page with the same ids, so names are
    // joined on id. Losing it costs the translation, never the attraction.
    try {
      const page = await bypassHttpCache(() => this.fetchAttractionIndex('en'));
      const translated = parseAttractionIndex(await page.text());
      const names = new Map(translated.map((a) => [a.id, a.name]));
      for (const attraction of attractions) {
        const nameEn = names.get(attraction.id);
        if (nameEn) attraction.nameEn = nameEn;
      }
    } catch (err) {
      console.warn(`[TokyoDomeCity] No English attraction names, keeping Japanese: ${(err as Error).message}`);
    }

    return attractions;
  }

  @cache({ttlSeconds: 43200})
  async getCalendarMonth(month: string): Promise<TdcCalendarDay[]> {
    const html = await (await bypassHttpCache(() => this.fetchCalendar(`${month}-01`))).text();
    if (!/<td[^>]*\bdata-date="/.test(html)) throw new Error(`Tokyo Dome City hours page has no calendar for ${month}`);
    // A month the site has not published yet comes back as a grid of bare
    // day numbers, which parse to nothing. The filter is for a site that
    // ignores the month and answers with the current one.
    return parseCalendar(html).filter((day) => day.date.startsWith(`${month}-`));
  }

  /**
   * The hours of one day for the live data, which can do without them: `known`
   * is false when the calendar could not be read. That is kept for five minutes,
   * so a calendar that does not answer is not waited for on every run.
   */
  @cache({callback: ({known}: {known: boolean}) => (known ? 60 : 300)})
  async loadLiveDay(date: string): Promise<{known: boolean; day?: TdcCalendarDay}> {
    try {
      const days = await this.getCalendarMonth(date.slice(0, 7));
      return {known: true, day: days.find((d) => d.date === date)};
    } catch (err) {
      console.warn(`[TokyoDomeCity] No hours for ${date} for the live data: ${(err as Error).message}`);
      return {known: false};
    }
  }

  // ===== Entities =====

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: {en: PARK_NAME, ja: PARK_NAME_JA},
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: PARK_LOCATION,
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const attractions = await this.getAttractions();

    const park: Entity = {
      id: PARK_ID,
      name: {en: PARK_NAME, ja: PARK_NAME_JA},
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: PARK_LOCATION,
    } as Entity;

    const out: Entity[] = [park];
    for (const attraction of attractions) {
      const entity: Entity = {
        id: attraction.id,
        // No English name is no `en` key: a Japanese name is not passed off as one.
        name: attraction.nameEn ? {ja: attraction.name, en: attraction.nameEn} : {ja: attraction.name},
        entityType: 'ATTRACTION',
        parentId: PARK_ID,
        parkId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity;

      const {min, max} = parseHeightLimits(attraction.restrictions);
      const tags = [];
      if (min !== undefined && min > 0) tags.push(TagBuilder.minimumHeight(min, 'cm'));
      if (max !== undefined && max > 0) tags.push(TagBuilder.maximumHeight(max, 'cm'));
      if (tags.length > 0) entity.tags = tags as any;

      out.push(entity);
    }
    return out;
  }

  // ===== Live Data =====

  protected async buildLiveData(): Promise<LiveData[]> {
    const attractions = await this.getAttractions();

    const now = Date.now();
    const hours = await this.publishedHours(now);

    // A fragment that fails costs that attraction its reading, never the others.
    const readings = await Promise.all(attractions.map(({id}) => this.readFragment(id, hours, now)));

    const out: LiveData[] = [];
    let understood = 0;
    attractions.forEach(({id}, i) => {
      const reading = readings[i];
      const {last} = reading;
      if (last === undefined) return;

      // Well outside the published hours an attraction is closed whatever its
      // last word was, and that stands without a fresh reading. Two things are
      // not closed by the calendar: a reported queue, and an attraction that
      // never gives a reading, which would keep that CLOSED all day.
      if (hours.state === 'shut' && last?.status !== 'OPERATING') {
        understood += 1;
        if (!this.isSilent(reading, now)) out.push({id, status: 'CLOSED'} as LiveData);
        return;
      }

      if (reading.failedAt !== undefined) return;
      understood += 1;
      if (!last) return;

      // A weather or system stop is left on the fragment overnight. Outside the
      // published hours that is a closed attraction, not a broken one. A wait
      // time or any other word is published as the site gave it.
      const stopIsOver = last.status === 'DOWN' && hours.state === 'near';
      const ld: LiveData = {id, status: stopIsOver ? 'CLOSED' : last.status} as LiveData;
      if (last.status === 'OPERATING' && last.waitTime !== undefined) {
        ld.queue = {STANDBY: {waitTime: last.waitTime}};
      }
      out.push(ld);
    });
    // An empty answer would pass for a good one.
    if (understood === 0) {
      throw new Error(`Tokyo Dome City: none of the ${attractions.length} wait fragments could be read`);
    }
    return out;
  }

  /** Whether an attraction only ever shows a dash. */
  private isSilent({last, spokeAt}: TdcReading, now: number): boolean {
    return last === null && (spokeAt === undefined || now - spokeAt >= SILENT_AFTER_MS);
  }

  /**
   * Whether a fragment has to be read again.
   *
   * Judged when the reading is used, not when it is stored, so a reading taken
   * at a slow time of day is renewed as soon as the hours call for it.
   */
  private isDue(reading: TdcReading, hours: TdcHours, now: number): boolean {
    const {last, readAt, failedAt, cancelledAllDay} = reading;
    // A failure waits its turn like an answer, so a site in trouble is not
    // asked more often than one that works.
    if (failedAt !== undefined && now - failedAt < READ_MS) return false;
    if (last === undefined || readAt === undefined) return true;

    const older = (ms: number) => now - readAt >= ms;
    // A queue is followed until the site ends it, whatever the calendar says.
    if (last?.status === 'OPERATING') return older(READ_MS);
    if (hours.state === 'shut') return false;
    if (hours.state === 'unknown' || this.isSilent(reading, now)) return older(SLOW_READ_MS);
    // The word can be yesterday's until the park has been open for a while.
    if (cancelledAllDay && hours.openedAt !== undefined && readAt - hours.openedAt >= LEFTOVER_MS) return older(SLOW_READ_MS);
    return failedAt !== undefined || older(READ_MS);
  }

  /** What is known about one attraction's fragment, read again first when that is due. */
  private async readFragment(id: string, hours: TdcHours, now: number): Promise<TdcReading> {
    const key = `${DESTINATION_ID}:waitReading:${id}`;
    const known: TdcReading = CacheLib.get(key) ?? {};
    if (!this.isDue(known, hours, now)) return known;

    let next: TdcReading;
    try {
      const html = await (await this.fetchWaitFragment(id)).text();
      const parsed = parseWaitFragment(html);
      if (parsed === 'unknown') {
        console.warn(`[TokyoDomeCity] Unknown wait wording "${plainText(html).slice(0, 80)}" for ${id}, publishing nothing for it`);
        next = {...known, failedAt: now};
      } else {
        next = {
          last: parsed,
          readAt: now,
          spokeAt: parsed ? now : known.spokeAt,
          cancelledAllDay: plainText(html) === CANCELLED_ALL_DAY,
        };
      }
    } catch (err) {
      console.warn(`[TokyoDomeCity] No wait fragment for ${id}: ${(err as Error)?.message ?? err}`);
      next = {...known, failedAt: now};
    }
    CacheLib.set(key, next, KEEP_READING_SECONDS);
    return next;
  }

  /**
   * A day's opening and closing times, or null when the close equals the
   * opening. Hours of 24 and over ("25:00") are the next morning, and so is a
   * close written before the opening ("00:00").
   */
  private dayWindow(day: TdcCalendarDay): {openingTime: string; closingTime: string} | null {
    if (day.open === day.close) return null;
    const openingTime = constructDateTime(day.date, day.open, this.timezone);
    const closingTime = constructDateTime(day.date, day.close, this.timezone);
    return {openingTime, closingTime: rollPastMidnightClose(openingTime, closingTime, this.timezone) ?? closingTime};
  }

  /**
   * Where `now` lies relative to the published hours, yesterday's included when
   * they run past midnight. A day with no published hours, or a calendar that
   * cannot be read in time, is not evidence of anything: `unknown`.
   */
  private async publishedHours(now: number): Promise<TdcHours> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const today = formatDate(new Date(now), this.timezone);
      const days = await Promise.race([
        Promise.all([this.loadLiveDay(today), this.loadLiveDay(shiftDateString(today, -1))]),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), CALENDAR_WAIT_MS);
        }),
      ]);
      if (!days) return {state: 'unknown'};

      const [todays, yesterdays] = days.map(({day}) => {
        const window = day ? this.dayWindow(day) : null;
        return window && {opens: Date.parse(window.openingTime), closes: Date.parse(window.closingTime)};
      });
      const windows = [todays, yesterdays].filter((w) => !!w);
      const open = windows.find((w) => now >= w.opens && now <= w.closes);
      if (open) return {state: 'open', openedAt: open.opens};
      if (!todays) return {state: 'unknown'};
      // Before today's opening, yesterday may still be going on.
      if (!days[1].known && now < todays.opens) return {state: 'unknown'};
      const near = windows.some((w) => now >= w.opens - BEFORE_OPENING_MS && now <= w.closes + AFTER_CLOSING_MS);
      return {state: near ? 'near' : 'shut'};
    } catch {
      return {state: 'unknown'};
    } finally {
      clearTimeout(timer);
    }
  }

  // ===== Schedules =====

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const months = this.scheduleMonthsAhead > 0 ? this.scheduleMonthsAhead : 1;

    // The park's own calendar month, not the UTC one: Tokyo is nine hours
    // ahead, so the two disagree for the first nine hours of every month.
    const [yearStr, monthStr] = formatDate(new Date(), this.timezone).split('-');
    let year = parseInt(yearStr, 10);
    let month = parseInt(monthStr, 10);

    const schedule: NonNullable<EntitySchedule['schedule']> = [];
    const seen = new Set<string>();
    let lastError: unknown;
    let failed = 0;
    for (let i = 0; i < months; i++) {
      const key = `${year}-${String(month).padStart(2, '0')}`;
      const days = await this.getCalendarMonth(key).catch((err) => {
        console.warn(`[TokyoDomeCity] No calendar for ${key}: ${(err as Error).message}`);
        lastError = err;
        failed += 1;
        return [] as TdcCalendarDay[];
      });
      for (const day of days) {
        if (seen.has(day.date)) continue;
        // One unreadable day costs that day, never the whole calendar.
        try {
          const window = this.dayWindow(day);
          if (window) schedule.push({date: day.date, type: ScheduleTypeEnum.OPERATING, ...window});
          seen.add(day.date);
        } catch (err) {
          console.warn(`[TokyoDomeCity] Skipping schedule day ${day.date} (${day.open} - ${day.close}): ${(err as Error).message}`);
        }
      }
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }

    // One month missing is a gap. All of them missing is a failure, not a park
    // with no opening days.
    if (failed === months) throw lastError;

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}
