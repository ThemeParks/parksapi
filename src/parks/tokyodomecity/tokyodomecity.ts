import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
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

/** How long the live data waits for the calendar, which it can do without. */
const CALENDAR_WAIT_MS = 10_000;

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
  ['終日中止', 'CLOSED'],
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
  // A lone dash is what the free, unqueued attractions (the fountain show, the
  // mist garden) carry around the clock: no reading, not a closure.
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
 *   attraction;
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

  @http({cacheSeconds: 60, retries: 1})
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
    const attractions = parseAttractionIndex(await resp.text());
    if (attractions.length === 0) throw new Error('Tokyo Dome City attraction index lists no attractions');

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

  @cache({ttlSeconds: 60})
  async getWaitFragment(id: string): Promise<string> {
    const resp = await this.fetchWaitFragment(id);
    return resp.text();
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

    // One request per attraction. A fragment that fails costs that attraction
    // its reading for this round, never the others.
    const fragments = await Promise.allSettled(attractions.map((a) => this.getWaitFragment(a.id)));

    const readings = new Map<string, TdcWaitStatus>();
    let understood = 0;
    fragments.forEach((fragment, i) => {
      const id = attractions[i].id;
      if (fragment.status === 'rejected') {
        console.warn(`[TokyoDomeCity] No wait fragment for ${id}: ${(fragment.reason as Error)?.message ?? fragment.reason}`);
        return;
      }
      const parsed = parseWaitFragment(fragment.value);
      if (parsed === 'unknown') {
        console.warn(`[TokyoDomeCity] Unknown wait wording "${plainText(fragment.value).slice(0, 80)}" for ${id}, publishing nothing for it`);
        return;
      }
      understood += 1;
      if (parsed) readings.set(id, parsed);
    });
    // An empty answer would pass for a good one.
    if (understood === 0) {
      throw new Error(`Tokyo Dome City: none of the ${attractions.length} wait fragments could be read`);
    }

    // A weather or system stop is left on the fragment overnight. Outside the
    // published hours that is a closed attraction, not a broken one. Only this
    // one status is touched: a wait time or any other word is published as the
    // site gave it, whatever the calendar says.
    const anyDown = [...readings.values()].some((reading) => reading.status === 'DOWN');
    const outsideHours = anyDown && await this.isOutsidePublishedHours(new Date());

    return [...readings].map(([id, reading]) => {
      const ld: LiveData = {id, status: reading.status === 'DOWN' && outsideHours ? 'CLOSED' : reading.status} as LiveData;
      if (reading.status === 'OPERATING' && reading.waitTime !== undefined) {
        ld.queue = {STANDBY: {waitTime: reading.waitTime}};
      }
      return ld;
    });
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
   * True only when today's hours are published, `now` is outside them, and
   * yesterday's do not run past midnight into now. A day with no published
   * hours, or a calendar that cannot be read in time, is not evidence of
   * anything and answers false.
   */
  private async isOutsidePublishedHours(now: Date): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const today = formatDate(now, this.timezone);
      const days = await Promise.race([
        Promise.all([this.loadLiveDay(today), this.loadLiveDay(shiftDateString(today, -1))]),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), CALENDAR_WAIT_MS);
        }),
      ]);
      if (!days) return false;

      const [todays, yesterdays] = days.map(({day}) => (day ? this.dayWindow(day) : null));
      if (!todays) return false;
      return [todays, yesterdays].every((window) =>
        !window || now.getTime() < Date.parse(window.openingTime) || now.getTime() > Date.parse(window.closingTime));
    } catch {
      return false;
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
