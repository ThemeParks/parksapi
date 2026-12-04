import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule, ScheduleTypeEnum} from '@themeparks/typelib';
import {constructDateTime, formatDate} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';
import {createStatusMap} from '../../statusMap.js';

const DESTINATION_ID = 'tokyodomecity';
const PARK_ID = 'tokyodomecity-park';
const PARK_NAME = 'Tokyo Dome City Attractions';
const PARK_NAME_JA = '東京ドームシティ アトラクションズ';
const PARK_LOCATION = {latitude: 35.7052, longitude: 139.7535};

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
 * - `休止中` not running, no reason given
 * - `雨天休止` / `強風休止` stopped for rain / strong wind
 * - `システム調整` system adjustment
 * - `定期点検` scheduled inspection
 */
const mapStatusWord = createStatusMap(
  {
    CLOSED: ['営業時間外', '受付終了', '終日中止', '休止中'],
    DOWN: ['雨天休止', '強風休止', 'システム調整'],
    REFURBISHMENT: ['定期点検'],
  },
  {parkName: 'TokyoDomeCity', defaultStatus: 'CLOSED'},
);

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
 */
export function parseWaitFragment(html: string): TdcWaitStatus | null {
  const text = plainText(html).replace(/\s+/g, '');
  // A lone dash is what the free, unqueued attractions (the fountain show, the
  // mist garden) carry around the clock: no reading, not a closure.
  if (!text || /^[-－ー―]+$/.test(text)) return null;

  const wait = text.match(/(?:(\d+)分?[～〜~\-－])?(\d+)分待ち/);
  if (wait) {
    const minutes = parseInt(wait[2], 10);
    return Number.isFinite(minutes) ? {status: 'OPERATING', waitTime: minutes} : {status: 'OPERATING'};
  }

  return {status: mapStatusWord(text) as LiveData['status']};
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

  @cache({ttlSeconds: 43200})
  async getAttractions(): Promise<TdcAttraction[]> {
    const resp = await this.fetchAttractionIndex('');
    const attractions = parseAttractionIndex(await resp.text());

    // The English index is the same page with the same ids, so names are
    // joined on id. Losing it costs the translation, never the attraction.
    try {
      const translated = parseAttractionIndex(await (await this.fetchAttractionIndex('en')).text());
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
    const resp = await this.fetchCalendar(`${month}-01`);
    // A month the site has not published yet comes back as a grid of bare
    // day numbers, which parse to nothing. The filter is for a site that
    // ignores the month and answers with the current one.
    return parseCalendar(await resp.text()).filter((day) => day.date.startsWith(`${month}-`));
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

    const outsideHours = await this.isOutsidePublishedHours(new Date());

    const out: LiveData[] = [];
    fragments.forEach((fragment, i) => {
      const id = attractions[i].id;
      if (fragment.status === 'rejected') {
        console.warn(`[TokyoDomeCity] No wait fragment for ${id}: ${(fragment.reason as Error)?.message ?? fragment.reason}`);
        return;
      }

      const parsed = parseWaitFragment(fragment.value);
      if (!parsed) return;

      // A weather or system stop is left on the fragment overnight. Outside
      // the published hours that is a closed attraction, not a broken one.
      // Only this one status is touched: a wait time or any other word is
      // published as the site gave it, whatever the calendar says.
      const status = parsed.status === 'DOWN' && outsideHours ? 'CLOSED' : parsed.status;

      const ld: LiveData = {id, status} as LiveData;
      if (parsed.status === 'OPERATING' && parsed.waitTime !== undefined) {
        ld.queue = {STANDBY: {waitTime: parsed.waitTime}};
      }
      out.push(ld);
    });
    return out;
  }

  /**
   * True only when today's hours are published and `now` is outside them.
   * A day with no published hours, or a calendar that cannot be read, is not
   * evidence of anything and answers false.
   */
  private async isOutsidePublishedHours(now: Date): Promise<boolean> {
    try {
      const today = formatDate(now, this.timezone);
      const days = await this.getCalendarMonth(today.slice(0, 7));
      const day = days.find((d) => d.date === today);
      if (!day) return false;
      const open = Date.parse(constructDateTime(day.date, day.open, this.timezone));
      const close = Date.parse(constructDateTime(day.date, day.close, this.timezone));
      if (!Number.isFinite(open) || !Number.isFinite(close)) return false;
      return now.getTime() < open || now.getTime() > close;
    } catch {
      return false;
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
    for (let i = 0; i < months; i++) {
      const key = `${year}-${String(month).padStart(2, '0')}`;
      const days = await this.getCalendarMonth(key).catch((err) => {
        console.warn(`[TokyoDomeCity] No calendar for ${key}: ${(err as Error).message}`);
        return [] as TdcCalendarDay[];
      });
      for (const day of days) {
        if (seen.has(day.date)) continue;
        // One unreadable day costs that day, never the whole calendar.
        try {
          schedule.push({
            date: day.date,
            type: ScheduleTypeEnum.OPERATING,
            openingTime: constructDateTime(day.date, day.open, this.timezone),
            // Hours 24 and over ("25:00") are the next morning.
            closingTime: constructDateTime(day.date, day.close, this.timezone),
          });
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

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}
