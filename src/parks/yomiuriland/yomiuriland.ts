import {Destination, DestinationConstructor} from '../../destination.js';
import {cache, CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {bypassHttpCache} from '../../httpCacheBypass.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule, ScheduleTypeEnum} from '@themeparks/typelib';
import {constructDateTime, formatDate, formatInTimezone, rollPastMidnightClose, shiftDateString} from '../../datetime.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';

const DESTINATION_ID = 'yomiuriland';
const PARK_ID = 'yomiuriland-park';
const PARK_NAME = {en: 'Yomiuriland', ja: 'よみうりランド'};
const PARK_LOCATION = {latitude: 35.6249, longitude: 139.5172};

/**
 * Items of the attraction index that are not attractions with a queue. Anything
 * else the index lists is published, new items included.
 *
 * - `playpark`: a game corner, open to everybody.
 * - `shateki`: a stall with a shooting gallery, ring toss and darts for prizes.
 */
const NOT_ATTRACTIONS: ReadonlySet<string> = new Set(['playpark', 'shateki']);

/**
 * Attractions the wait page has been seen to list by name, with a queue or a
 * stoppage, so it is known to follow them.
 *
 * The page says of everything it does not list that the wait is under 15
 * minutes, but it says nothing different about an attraction it does not follow
 * at all. For the seven attractions that are not here "not listed" is no
 * evidence of being open, so nothing is published. One that is listed later is
 * remembered from then on (see `trackedSlugs`), but only in the cache of the
 * process that saw it.
 *
 * The small ones are listed only on a busy day. `customgarage`, `nobottower`
 * and `rescure` were missing from the page of 28 December 2026, a peak day with
 * 33 rows. On the evening of 29 December the page listed each with a queue and
 * then with the time its reception ended (`20:15受付終了`), so it does report
 * them when they stop.
 *
 * `gogotorokko`, `sweetscup`, `keshippy` and `spindrive` had a queue listed that
 * evening too, but no ending was seen for them before the page closed for the
 * night, so they stay out. `myracing`, `tamagoro` and `myknit` had neither.
 */
const LISTED_SLUGS: readonly string[] = [
  'bandit', 'bunbun', 'bungee', 'cartfamily', 'carthighway', 'dinorunner', 'fight', 'frog', 'gondola',
  'gurugurudrive', 'hashibiro-go', 'hero', 'houston', 'hyuu', 'kurukurucompass', 'lipovitan', 'merry', 'obake',
  'panorama-driving', 'pteranodon', 'seachicken-go', 'sky-go-land', 'skypat', 'skyriver', 'spinrunway',
  'splashufo', 'starship', 'swinger', 'ufo_sauce_shooting', 'wandit', 'wanroom',
  'customgarage', 'nobottower', 'rescure',
];

/** Slugs seen listed that are not in LISTED_SLUGS. The key is kept through a cache flush (src/cacheKeys.ts). */
const LISTED_KEY = 'yomiuriland:listedSlugs';
const LISTED_SECONDS = 60 * 60 * 24 * 365;

/** How long the live data waits for the calendar, which it can do without. */
const CALENDAR_WAIT_MS = 10_000;

/** One attraction from the attraction index page. */
export interface YlAttraction {
  /** The attraction's path segment on the park's site, e.g. `bandit`. */
  slug: string;
  name: string;
}

/**
 * What the wait page as a whole is saying.
 *
 * - `open`       the park is open and the page lists attractions
 * - `beforeOpen` "please wait until opening"
 * - `ended`      "today's operation has finished"
 * - `closedDay`  "the park is closed today"
 */
export type YlPageState = 'open' | 'beforeOpen' | 'ended' | 'closedDay';

/** One listed attraction on the wait page. */
export interface YlWaitRow {
  /** `wait_time` for a row with a queue (or a running gondola), `suspend` otherwise. */
  kind: 'wait_time' | 'suspend';
  name: string;
  /** Last path segment of the row's link, without `.html`; empty when it has none. */
  slug: string;
  /** The row's status text as written: "45分", "運休", "17:55受付終了". */
  text: string;
}

export interface YlWaitPage {
  state: YlPageState | null;
  rows: YlWaitRow[];
  /**
   * True when the page itself says the attractions it does not list are under
   * 15 minutes ("その他のアトラクションは「15分未満」です" or the all-attractions
   * form of the same sentence).
   */
  othersUnder15: boolean;
}

export interface YlRowStatus {
  status: LiveData['status'];
  waitTime?: number;
}

/** One day of the calendar: its hours, or `closed` when the park says it is shut that day. */
export type YlCalendarDay =
  | {date: string; closed: false; open: string; close: string}
  | {date: string; closed: true};

/** Plain text of an HTML snippet: no tags or comments, entities decoded, whitespace collapsed. */
function plainText(html: string): string {
  return decodeHtmlEntities(stripHtmlTags(html)).replace(/\s+/g, ' ').trim();
}

/** Last path segment of a link, without a trailing slash or `.html`. */
function slugOf(href: string): string {
  const path = href.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const m = path.match(/\/attraction\/([^/]+)$/);
  return m ? m[1].replace(/\.html?$/i, '').toLowerCase() : '';
}

/**
 * A name reduced to what identifies it. The wait page and the attraction index
 * are edited by hand and differ in spacing, brackets and dashes
 * ("お化け屋敷「ひゅ～どろ」" / "お化け屋敷ひゅ～どろ", "シーチキンGO！" /
 * "シーチキン GO！"), so those are dropped before two names are compared.
 */
export function nameKey(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s「」『』【】()[\]"'“”‘’・･☆★!?,.、。:;~〜～ー―‐\-_/]/g, '');
}

/**
 * Read the attraction index page: one list item per attraction, linked by its
 * slug. An item that links off the attraction pages (the sea lion show) has no
 * slug and is left out.
 */
export function parseAttractionIndex(html: string): YlAttraction[] {
  const out: YlAttraction[] = [];
  const seen = new Set<string>();
  const items = html.split(/<li[^>]*class="[^"]*yl-attractions__item[^"]*"[^>]*>/).slice(1);
  for (const item of items) {
    const href = item.match(/<a[^>]*\bhref="([^"]+)"[^>]*class="[^"]*yl-attractionLink__link/)?.[1]
      ?? item.match(/<a[^>]*class="[^"]*yl-attractionLink__link[^"]*"[^>]*\bhref="([^"]+)"/)?.[1]
      ?? '';
    const title = item.match(/yl-attractionLink__title[^>]*>([\s\S]*?)<\/h3>/)?.[1];
    const slug = slugOf(href);
    if (!slug || !title || seen.has(slug)) continue;
    const name = plainText(title);
    if (!name) continue;
    seen.add(slug);
    out.push({slug, name});
  }
  return out;
}

/**
 * Read the wait page.
 *
 * The page is one of four states, each a block with its own id, and only the
 * open state lists attractions. Even then it lists only the attractions that
 * are stopped or have a queue of 15 minutes or more, and says in a sentence
 * that everything else is under 15 minutes.
 */
export function parseWaitPage(html: string): YlWaitPage {
  const has = (id: string) => new RegExp(`<div[^>]*\\bid="${id}"`).test(html);
  let state: YlPageState | null = null;
  if (has('wait')) state = 'open';
  else if (has('wait_open')) state = 'beforeOpen';
  else if (has('end')) state = 'ended';
  else if (has('closed')) state = 'closedDay';

  const rows: YlWaitRow[] = [];
  if (state === 'open') {
    // Only rows inside the wait block count: the page's navigation is built
    // of list items too.
    const block = html.slice(html.search(/<div[^>]*\bid="wait"/));
    const rowRe = /<li[^>]*class="\s*(wait_time|suspend)\b[^"]*"[^>]*>([\s\S]*?)<\/li>/g;
    let m: RegExpExecArray | null;
    while ((m = rowRe.exec(block)) !== null) {
      const body = m[2];
      const href = body.match(/<a[^>]*\bhref="([^"]*)"/)?.[1] ?? '';
      // The craft workshops in the factory buildings are listed here too, linked
      // to the workshop section of their building's page. They are not in the
      // attraction index.
      if (/#WS$/.test(href)) continue;
      const name = plainText(body.match(/<div[^>]*class="name"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '');
      const text = plainText(body.match(/<div[^>]*class="status"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '');
      if (!name) continue;
      rows.push({
        kind: m[1] as YlWaitRow['kind'],
        name,
        slug: slugOf(href),
        text,
      });
    }
  }

  return {state, rows, othersUnder15: state === 'open' && (has('other') || has('now'))};
}

/**
 * An ending that names the one part it is about: `ペアシートのみ受付終了` is
 * "reception ended for the pair seats only", with or without a time. Only this
 * wording counts. `本日のみ` ("today only") names a day, not a part.
 */
const PARTIAL_ENDING = /(?:\d{1,2}:\d{2})?[^分:、。,・()]+(?<!本日|今日|当日)のみ(?:\d{1,2}:\d{2})?(?:整理券|時間指定券)?(?:受付|発券|配布|販売)終了/;

/**
 * A stop the park calls temporary: `一時受付中止` is "reception suspended for
 * now". The page listed a queue again within 90 minutes each time it was seen.
 */
const TEMPORARY_STOP = /一時的?に?(?:受付|運行|運転|営業|案内)?(?:中止|中断|休止|停止|運休)中?/;

/** What outranks a temporary stop beside it: out for the day, or an ending, with its time if given. */
const STOP_FOR_THE_DAY = /終日|(?:(\d{1,2}):(\d{2}))?(?:整理券|時間指定券)?(?:受付|発券|配布|販売)終了/;

/**
 * `運休` ("not running") with nothing beside it. On 30 December 2026 three rides
 * showed it and all three listed a queue again that day: `bandit` within 10
 * minutes, `seachicken-go` within about an hour, `carthighway` after about 90
 * minutes. The page has its own words for a ride that is out all day,
 * `終日運休`, and has shown both at once. How long a plain `運休` can last is
 * not known: one ride still had it at 18:37 on 11 November 2026.
 */
const PLAIN_STOP = /^運休中?$/;

/** Wording that makes a `運休` one for the day, for a run of dates, or planned. */
const DAY_OR_PERIOD = /終日|本日|今日|当日|\d月|\d日|\d\/\d|定期|計画|期間|[春夏秋冬]季/;

/** A clock time the attraction resumes at: `11:00の回から再開`. */
const RESUMES_AT = /\d{1,2}:\d{2}[^\d:]*再開/;

/**
 * Turn one row's status text into a status.
 *
 * - `45分` is a wait in minutes.
 * - `運行中` (running) and `時間指定券販売中` (timed tickets on sale) are open
 *   with no queue length given.
 * - A stop that names the weather (`強風のため運休`) or a time it resumes
 *   (`11:00の回から再開`) is temporary: DOWN.
 * - So is `一時受付中止`, with or without a reason beside it, unless the same
 *   text also says the attraction is out for the day or has ended. A stop
 *   without `一時` (`受付中止`) is not said to be temporary: CLOSED.
 * - `運休` alone is a stop the park has not said is for the day: DOWN. With a
 *   day, dates or a planned closure (`本日運休`, `12/30～1/5運休`) it is CLOSED,
 *   whatever the reason, unless a clock time it resumes at is given.
 * - `終日運休`, `受付終了`, `整理券発券終了`, `整理券配布終了`,
 *   `時間指定券販売終了` are closed to new guests: CLOSED.
 * - `17:55受付終了` carries the time reception ends. Until that time the
 *   attraction is still taking guests, so the clock decides: before it,
 *   OPERATING with no queue length; from it on, CLOSED.
 * - `ペアシートのみ受付終了` ends one part only. The rest of the text decides,
 *   a wait or a full ending; with nothing else there the attraction is open
 *   with no queue length given.
 *
 * @param nowHHMM park-local time as "HH:MM", for the timed endings
 */
export function parseRowStatus(row: Pick<YlWaitRow, 'kind' | 'text'>, nowHHMM: string): YlRowStatus | null {
  const text = row.text.normalize('NFKC').replace(/\s+/g, '');
  if (!text) return null;

  if (PARTIAL_ENDING.test(text)) {
    const rest = text.replace(PARTIAL_ENDING, '').replace(/^[、。,・()]+|[、。,・()]+$/g, '');
    return rest ? parseRowStatus({kind: row.kind, text: rest}, nowHHMM) : {status: 'OPERATING'};
  }

  const wait = text.match(/^(?:約)?(\d+)分(?:待ち)?$/);
  if (wait) {
    const minutes = parseInt(wait[1], 10);
    return Number.isFinite(minutes) ? {status: 'OPERATING', waitTime: minutes} : {status: 'OPERATING'};
  }

  if (TEMPORARY_STOP.test(text)) {
    const over = text.replace(TEMPORARY_STOP, '').match(STOP_FOR_THE_DAY);
    if (!over) return {status: 'DOWN'};
    const [, hours, minutes] = over;
    return {status: hours && nowHHMM < `${hours.padStart(2, '0')}:${minutes}` ? 'DOWN' : 'CLOSED'};
  }

  if (PLAIN_STOP.test(text)) return {status: 'DOWN'};
  if (/運休/.test(text) && DAY_OR_PERIOD.test(text) && !RESUMES_AT.test(text)) return {status: 'CLOSED'};

  if (/再開/.test(text) || /強風|雨|雷|荒天|悪天候|天候/.test(text) || /調整中|点検中/.test(text)) {
    return {status: 'DOWN'};
  }

  if (/運休|終了|中止|休止/.test(text)) {
    const at = text.match(/^(\d{1,2}):(\d{2})/);
    if (at && /終了/.test(text)) {
      const ends = `${at[1].padStart(2, '0')}:${at[2]}`;
      if (nowHHMM < ends) return {status: 'OPERATING'};
    }
    return {status: 'CLOSED'};
  }

  if (/運行中|営業中|販売中|受付中|発券中|配布中/.test(text)) return {status: 'OPERATING'};

  return null;
}

/** A value in the calendar payload: a literal, or a name bound in its argument list. */
type PayloadValue = string | number | boolean | null | undefined;

const UNREADABLE = Symbol('unreadable');

/**
 * Split the top level of a JavaScript argument list into values. Strings,
 * numbers, booleans, `null` and `void 0` are read; anything else (an object,
 * an array, an expression) is kept as a placeholder so the positions after it
 * stay right. Nothing is evaluated.
 */
function readArgumentList(source: string): (PayloadValue | typeof UNREADABLE)[] | null {
  const out: (PayloadValue | typeof UNREADABLE)[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    while (i < n && /\s/.test(source[i])) i++;
    if (i >= n) break;
    const start = i;
    if (source[i] === '"' || source[i] === "'") {
      const quote = source[i];
      i++;
      while (i < n && source[i] !== quote) i += source[i] === '\\' ? 2 : 1;
      if (i >= n) return null;
      i++;
      const raw = source.slice(start, i);
      try {
        out.push(quote === '"' ? JSON.parse(raw) : UNREADABLE);
      } catch {
        out.push(UNREADABLE);
      }
    } else {
      let depth = 0;
      while (i < n) {
        const ch = source[i];
        if (ch === '"' || ch === "'") {
          i++;
          while (i < n && source[i] !== ch) i += source[i] === '\\' ? 2 : 1;
        } else if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth--;
        else if (ch === ',' && depth === 0) break;
        if (depth < 0) return null;
        i++;
      }
      const raw = source.slice(start, i).trim();
      if (raw === 'true') out.push(true);
      else if (raw === 'false') out.push(false);
      else if (raw === 'null') out.push(null);
      else if (raw === 'void 0' || raw === 'undefined') out.push(undefined);
      else if (/^-?\d+(\.\d+)?$/.test(raw)) out.push(Number(raw));
      else out.push(UNREADABLE);
    }
    while (i < n && /\s/.test(source[i])) i++;
    if (i < n) {
      if (source[i] !== ',') return null;
      i++;
    }
  }
  return out;
}

/** The text of the `{...}` that opens at `open`, braces included, or null if it never closes. */
function matchBraces(source: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"') {
      i++;
      while (i < source.length && source[i] !== '"') i += source[i] === '\\' ? 2 : 1;
    } else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

/** The value token of `key:` at the top level of an object's text, or null. */
function topLevelToken(objectText: string, key: string): string | null {
  let depth = 0;
  for (let i = 0; i < objectText.length; i++) {
    const ch = objectText[i];
    if (ch === '"') {
      const start = i;
      i++;
      while (i < objectText.length && objectText[i] !== '"') i += objectText[i] === '\\' ? 2 : 1;
      // A quoted key at depth 1 is still a key.
      if (depth === 1 && objectText.slice(start + 1, i) === key && objectText[i + 1] === ':') {
        return readToken(objectText, i + 2);
      }
    } else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (depth === 1 && (objectText[i - 1] === '{' || objectText[i - 1] === ',')
      && objectText.startsWith(`${key}:`, i)) {
      return readToken(objectText, i + key.length + 1);
    }
  }
  return null;
}

function readToken(source: string, from: number): string | null {
  if (source[from] === '{') return matchBraces(source, from);
  if (source[from] === '"') {
    let i = from + 1;
    while (i < source.length && source[i] !== '"') i += source[i] === '\\' ? 2 : 1;
    return source.slice(from, i + 1);
  }
  const m = source.slice(from).match(/^[^,}\]]+/);
  return m ? m[0].trim() : null;
}

/**
 * Read the opening hours out of the calendar page's data file.
 *
 * The page ships its data as a script, not as JSON: an object literal whose
 * repeated values are replaced by short names, with the values themselves
 * passed in at the end:
 *
 *   __NUXT_JSONP__("/page", (function(a,b,c,d,e){return {
 *     calendar: {"2026-12": {"2026-12-04": {open:c, time:{start:d, end:e}, pool:{open:b, ...}}}}
 *   }}(null,false,true,"10:00","20:30")));
 *
 * The file is read as text and never run. Names are resolved against the
 * argument list by position, and each day's own `open` and `time` are read at
 * the top level of that day, so the pool's hours, which sit one level down
 * under the same key names, are never mistaken for the park's.
 */
export function parseCalendarPayload(js: string): YlCalendarDay[] {
  const fn = js.match(/\(function\(([^)]*)\)\{/);
  if (!fn) return [];
  const names = fn[1].split(',').map((s) => s.trim()).filter(Boolean);

  // The argument list is the last "}(" ... ")" of the file whose length
  // matches the parameter list. A string argument may itself contain "}(",
  // so later candidates are tried before earlier ones and checked by count.
  let values: (PayloadValue | typeof UNREADABLE)[] | null = null;
  const end = js.lastIndexOf(')))');
  if (end < 0) return [];
  let from = end;
  for (let attempt = 0; attempt < 20; attempt++) {
    const at = js.lastIndexOf('}(', from - 1);
    if (at < 0) break;
    const candidate = readArgumentList(js.slice(at + 2, end));
    if (candidate && candidate.length === names.length) {
      values = candidate;
      break;
    }
    from = at;
  }
  if (!values) {
    if (names.length > 0) return [];
    values = [];
  }
  const bound = new Map<string, PayloadValue | typeof UNREADABLE>();
  names.forEach((name, i) => bound.set(name, values![i]));

  const resolve = (token: string | null): PayloadValue | typeof UNREADABLE => {
    if (token === null) return UNREADABLE;
    if (token.startsWith('"')) {
      try {
        return JSON.parse(token);
      } catch {
        return UNREADABLE;
      }
    }
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (token === 'null') return null;
    if (token === 'void 0' || token === 'undefined') return undefined;
    return bound.has(token) ? bound.get(token)! : UNREADABLE;
  };

  const out: YlCalendarDay[] = [];
  const seen = new Set<string>();
  const dayRe = /"(\d{4}-\d{2}-\d{2})":\{/g;
  let m: RegExpExecArray | null;
  while ((m = dayRe.exec(js)) !== null) {
    const date = m[1];
    // The same calendar is embedded once per page component that uses it.
    if (seen.has(date)) continue;
    const day = matchBraces(js, m.index + m[0].length - 1);
    if (!day) continue;
    seen.add(date);

    const isOpen = resolve(topLevelToken(day, 'open'));
    if (isOpen === false) {
      out.push({date, closed: true});
      continue;
    }
    // Anything but a plain true or false is a day that cannot be read. It is
    // left out, which is different from saying the park is closed.
    if (isOpen !== true) continue;
    const time = topLevelToken(day, 'time');
    if (!time || !time.startsWith('{')) continue;
    const start = resolve(topLevelToken(time, 'start'));
    const close = resolve(topLevelToken(time, 'end'));
    if (typeof start !== 'string' || typeof close !== 'string') continue;
    const clock = /^(\d{1,2}):(\d{2})$/;
    const s = start.trim().match(clock);
    const e = close.trim().match(clock);
    if (!s || !e) continue;
    out.push({date, closed: false, open: `${s[1].padStart(2, '0')}:${s[2]}`, close: `${e[1].padStart(2, '0')}:${e[2]}`});
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Yomiuriland, Tokyo.
 *
 * Three public pages of the park's website:
 *
 * - the attraction index, for the list of attractions;
 * - the wait page, which is rendered by the park's queue system and lists
 *   only what is stopped or has a queue of 15 minutes or more;
 * - the calendar page, whose data file carries the opening hours of each day.
 *
 * The wait page has no ids, so its rows are joined to attractions by name and
 * then by the slug of the link each row carries.
 */
@destinationController({category: 'Yomiuriland'})
export class Yomiuriland extends Destination {
  /** Origin of the park's website (attraction index and calendar). */
  @config baseUrl: string = '';
  /** Full address of the wait page, which lives on a host of its own. */
  @config waitUrl: string = '';
  @config timezone: string = 'Asia/Tokyo';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('YOMIURILAND');
  }

  private requireBaseUrl(): string {
    if (!this.baseUrl) throw new Error('Yomiuriland requires YOMIURILAND_BASEURL to be set');
    return this.baseUrl.replace(/\/+$/, '');
  }

  // ===== HTTP Fetches =====

  @http({cacheSeconds: 43200, retries: 2})
  async fetchAttractionIndex(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/attraction/`,
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 60, retries: 1})
  async fetchWaitPage(): Promise<HTTPObj> {
    if (!this.waitUrl) throw new Error('Yomiuriland requires YOMIURILAND_WAITURL to be set');
    return {
      method: 'GET',
      url: this.waitUrl,
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 10800, retries: 2})
  async fetchCalendarPage(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}/information/`,
      options: {json: false},
    } as any as HTTPObj;
  }

  /** The calendar page's data file. Its path changes with every build of the site. */
  @http({cacheSeconds: 10800, retries: 2})
  async fetchCalendarPayload(path: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireBaseUrl()}${path}`,
      options: {json: false},
    } as any as HTTPObj;
  }

  // ===== Cached, parsed data =====

  // Each read rejects when its page does not say what it should, and a
  // rejected @cache call is not stored, so the next run asks again. The pages
  // kept for hours skip the HTTP cache, which would hand back the same bad copy.

  @cache({ttlSeconds: 43200})
  async getAttractions(): Promise<YlAttraction[]> {
    const resp = await bypassHttpCache(() => this.fetchAttractionIndex());
    const attractions = parseAttractionIndex(await resp.text());
    if (attractions.length === 0) throw new Error('Yomiuriland attraction index lists no attractions');
    return attractions.filter((a) => !NOT_ATTRACTIONS.has(a.slug));
  }

  @cache({ttlSeconds: 60})
  async getWaitPage(): Promise<YlWaitPage> {
    const resp = await this.fetchWaitPage();
    const page = parseWaitPage(await resp.text());
    if (page.state === null) throw new Error('Yomiuriland wait page is in no known state');
    return page;
  }

  @cache({ttlSeconds: 10800})
  async getCalendar(): Promise<YlCalendarDay[]> {
    const page = await (await bypassHttpCache(() => this.fetchCalendarPage())).text();
    const path = page.match(/["'](\/_nuxt\/static\/\d+\/information\/payload\.js)["']/)?.[1];
    if (!path) throw new Error('Yomiuriland calendar page names no data file');
    const days = parseCalendarPayload(await (await bypassHttpCache(() => this.fetchCalendarPayload(path))).text());
    if (days.length === 0) throw new Error('Yomiuriland calendar data file has no days in it');
    return days;
  }

  /**
   * The calendar for the live data, which can do without it: null when it could
   * not be read. The failure is kept for five minutes, so a calendar that does
   * not answer is not waited for on every run. Wrapped in an object because the
   * cache does not serve a stored null.
   */
  @cache({callback: ({days}: {days: YlCalendarDay[] | null}) => (days === null ? 300 : 60)})
  async loadLiveCalendar(): Promise<{days: YlCalendarDay[] | null}> {
    try {
      return {days: await this.getCalendar()};
    } catch (err) {
      console.warn(`[Yomiuriland] No calendar for the live data: ${(err as Error).message}`);
      return {days: null};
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
    const attractions = await this.getAttractions();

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
      ...attractions.map((attraction) => ({
        id: attraction.slug,
        // The park publishes its attraction names in Japanese only.
        name: {ja: attraction.name},
        entityType: 'ATTRACTION',
        parentId: PARK_ID,
        parkId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity)),
    ];
  }

  // ===== Live Data =====

  /**
   * Match the wait page's rows to attractions.
   *
   * Names are matched first: the page has carried two attractions under one
   * link, and a name never points at the wrong ride. A row whose name matches
   * nothing falls back to its link, unless a name match already took that
   * attraction.
   */
  private joinRows(attractions: YlAttraction[], rows: YlWaitRow[]): Map<string, YlWaitRow> {
    const byName = new Map(attractions.map((a) => [nameKey(a.name), a.slug]));
    const slugs = new Set(attractions.map((a) => a.slug));
    const joined = new Map<string, YlWaitRow>();
    const unmatched: YlWaitRow[] = [];
    for (const row of rows) {
      const slug = byName.get(nameKey(row.name));
      if (slug && !joined.has(slug)) joined.set(slug, row);
      else unmatched.push(row);
    }
    for (const row of unmatched) {
      if (row.slug && slugs.has(row.slug) && !joined.has(row.slug)) joined.set(row.slug, row);
      // A row that joins nothing is lost, and the attraction it meant would
      // then be read as "not listed". Say so every time.
      else if (!NOT_ATTRACTIONS.has(row.slug)) console.warn(`[Yomiuriland] Wait page row "${row.name}" (${row.text}) matches no attraction`);
    }
    return joined;
  }

  /**
   * A day's opening and closing times, or null when it has none: a closed day,
   * or a close equal to the opening. Hours of 24 and over ("25:00") are the next
   * morning, and so is a close written before the opening ("00:00").
   */
  private dayWindow(day: YlCalendarDay): {openingTime: string; closingTime: string} | null {
    if (day.closed || day.open === day.close) return null;
    const openingTime = constructDateTime(day.date, day.open, this.timezone);
    const closingTime = constructDateTime(day.date, day.close, this.timezone);
    return {openingTime, closingTime: rollPastMidnightClose(openingTime, closingTime, this.timezone) ?? closingTime};
  }

  /**
   * True only when the calendar positively says the park is shut at `now`:
   * today is marked closed or has hours that `now` is outside of, and
   * yesterday's hours do not run past midnight into now. A day the calendar does
   * not carry, or a calendar that cannot be read in time, is not evidence of
   * anything and answers false.
   */
  private async calendarSaysClosed(now: Date): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const {days} = await Promise.race([
        this.loadLiveCalendar(),
        new Promise<{days: null}>((resolve) => {
          timer = setTimeout(() => resolve({days: null}), CALENDAR_WAIT_MS);
        }),
      ]);
      if (!days) return false;

      const today = formatDate(now, this.timezone);
      const day = days.find((d) => d.date === today);
      if (!day) return false;
      const yesterday = days.find((d) => d.date === shiftDateString(today, -1));

      const inside = (d: YlCalendarDay | undefined): boolean => {
        const window = d && this.dayWindow(d);
        return !!window && now.getTime() >= Date.parse(window.openingTime) && now.getTime() <= Date.parse(window.closingTime);
      };
      if (inside(day) || inside(yesterday)) return false;
      return day.closed || this.dayWindow(day) !== null;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The attractions the wait page is known to follow: the ones seen when this
   * was written, and any it has listed since. Without the second part an
   * attraction listed for the first time would keep that queue for good once it
   * dropped off the list again.
   */
  private trackedSlugs(listedNow: Iterable<string>): Set<string> {
    const known = new Set(LISTED_SLUGS);
    const stored = CacheLib.get(LISTED_KEY);
    const later = new Set<string>(Array.isArray(stored) ? stored : []);
    const before = later.size;
    for (const slug of listedNow) if (!known.has(slug)) later.add(slug);
    if (later.size > before) CacheLib.set(LISTED_KEY, [...later], LISTED_SECONDS);
    for (const slug of later) known.add(slug);
    return known;
  }

  protected async buildLiveData(): Promise<LiveData[]> {
    const [attractions, page] = await Promise.all([this.getAttractions(), this.getWaitPage()]);
    const now = new Date();

    if (page.state !== 'open') {
      // Not the ones the page does not follow: with nothing to publish for them
      // by day, a CLOSED from the night before would stand all day.
      const tracked = this.trackedSlugs([]);
      return attractions.filter((a) => tracked.has(a.slug)).map((a) => ({id: a.slug, status: 'CLOSED'} as LiveData));
    }

    const nowHHMM = formatInTimezone(now, this.timezone, 'iso').slice(11, 16);
    const rows = this.joinRows(attractions, page.rows);
    const tracked = this.trackedSlugs(rows.keys());
    // The page has been seen still in its open state, with the previous
    // day's rows, in the small hours. A row is still a reading and is
    // published as it stands: a calendar never overrides a reported queue.
    // The calendar is used only where there is no reading at all, and for a
    // temporary stop, which outside the park's hours is a closed attraction.
    const shut = await this.calendarSaysClosed(now);

    const out: LiveData[] = [];
    for (const attraction of attractions) {
      const row = rows.get(attraction.slug);
      if (row) {
        const parsed = parseRowStatus(row, nowHHMM);
        if (!parsed) {
          console.warn(`[Yomiuriland] Unknown wait status "${row.text}" for ${attraction.slug}, publishing nothing for it`);
          continue;
        }
        const status = shut && parsed.status === 'DOWN' ? 'CLOSED' : parsed.status;
        const ld: LiveData = {id: attraction.slug, status} as LiveData;
        if (parsed.status === 'OPERATING' && parsed.waitTime !== undefined) {
          ld.queue = {STANDBY: {waitTime: parsed.waitTime}};
        }
        out.push(ld);
        continue;
      }

      // Not listed. The page says such an attraction is under 15 minutes,
      // which is a sentence about the whole park, not a reading for this ride.
      // It is taken as "open, queue length not given" and never turned into a
      // number. When the calendar says the park is shut the sentence is not
      // believed. Without the sentence, or for an attraction the page has never
      // listed, nothing is published.
      if (page.othersUnder15 && tracked.has(attraction.slug)) out.push({id: attraction.slug, status: shut ? 'CLOSED' : 'OPERATING'} as LiveData);
    }
    return out;
  }

  // ===== Schedules =====

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    // The only source of the hours: when it cannot be read this rejects, rather
    // than publish an empty schedule.
    const days = await this.getCalendar();

    // The data file also carries the months just gone. Only the park's own
    // "today" onwards is published.
    const today = formatDate(new Date(), this.timezone);

    const schedule: NonNullable<EntitySchedule['schedule']> = [];
    for (const day of days) {
      if (day.closed || day.date < today) continue;
      // One unreadable day costs that day, never the whole calendar.
      try {
        const window = this.dayWindow(day);
        if (window) schedule.push({date: day.date, type: ScheduleTypeEnum.OPERATING, ...window});
      } catch (err) {
        console.warn(`[Yomiuriland] Skipping schedule day ${day.date} (${day.open} - ${day.close}): ${(err as Error).message}`);
      }
    }

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}
