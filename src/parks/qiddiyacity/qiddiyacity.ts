import {Destination, DestinationConstructor} from '../../destination.js';
import {cache, CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {constructDateTime, formatDate, hostnameFromUrl, addDays, shiftDateString} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';

// ─── API types ────────────────────────────────────────────────────────────────

type QiddiyaLocation = {latitude: number; longitude: number};
type QiddiyaLand = {code: string; label: string};

type QiddiyaDayHours = {open: string; close: string};
type QiddiyaWeekHours = Partial<Record<
  'Monday' | 'Tuesday' | 'Wednesday' | 'Thursday' | 'Friday' | 'Saturday' | 'Sunday',
  QiddiyaDayHours
>>;

type QiddiyaActivity = {
  id: string;
  name: string;
  title: string;
  category: 'RIDES' | 'DINING' | 'SHOPPING' | 'FACILITIES' | 'ENTERTAINMENT';
  categoryTitle: string;
  description?: string;
  location?: QiddiyaLocation;
  locationId?: string;
  land?: QiddiyaLand;
  hoursOfOperation?: QiddiyaWeekHours[];
  goFastPass?: boolean;
  minHeight?: number;
  maxHeight?: number;
  waitTime?: number | null;
  /** Live state of the ride itself. Absent or null for the carnival games and similar. */
  locationTime?: {currentStatus?: {status?: string | null} | null} | null;
  mobileImageAttribute?: {externalPath?: string};
  rideAttributes?: {
    features?: Array<{code: string; label: string}>;
  };
};

type QiddiyaActivitiesResponse = {data: QiddiyaActivity[]};

type QiddiyaDashboardResponse = {
  data: {
    parkInfo?: {
      isOpen?: boolean;
      openingHours?: string;
    };
  };
};

// ─── Constants ────────────────────────────────────────────────────────────────

const DESTINATION_ID = 'qiddiyacity';
const DESTINATION_NAME = 'Qiddiya City';

// Park identifiers (stable — used as wiki external IDs).
const SIX_FLAGS_PARK_ID = 'sixflagsqiddiyacity';
const AQUA_RABIA_PARK_ID = 'aquarabiaqiddiyacity';

// Approximate centroids derived from the published ride locations in each park.
const SIX_FLAGS_LOCATION = {latitude: 24.5876, longitude: 46.3327};
const AQUA_RABIA_LOCATION = {latitude: 24.5865, longitude: 46.3260};

// The Qiddiya API returns some `title` values in Arabic (roughly 40% of
// entries, despite `accept-language: en`). The `name` field is always a
// consistent English slug, so fall back to it when the title contains any
// Arabic-script characters.
const ARABIC_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

// The activities feed appends "(temporarily closed)" to a ride's title while
// it is shut. That is status, not part of the name. Matches the phrase as a
// trailing suffix, with or without brackets or a dash in front, any casing and
// spacing, and the hyphenated form a slug would take.
const CLOSED_SUFFIX_RE =
  /(?:^|[\s\-\u2013\u2014]+|(?<=\S)(?=[(\[]))[(\[]?\s*(?:temporarily[\s-]+closed|closed[\s-]+temporarily)\s*[)\]]?[\s.]*$/i;

/**
 * Split the "temporarily closed" marker off an upstream name. `closed` is true
 * when the marker was present; `name` is the text without it.
 */
export function stripClosedSuffix(raw: string | null | undefined): {name: string; closed: boolean} {
  let name = (raw || '').trim();
  let closed = false;
  // Loop so a repeated suffix is removed whole.
  while (CLOSED_SUFFIX_RE.test(name)) {
    const next = name.replace(CLOSED_SUFFIX_RE, '').trim();
    if (next === name) break;
    name = next;
    closed = true;
  }
  return {name, closed};
}

/** True when the upstream title or slug marks the activity as temporarily closed. */
function isMarkedClosed(item: QiddiyaActivity): boolean {
  return stripClosedSuffix(item.title).closed || stripClosedSuffix(item.name).closed;
}

function pickEnglishName(item: QiddiyaActivity): string {
  const title = stripClosedSuffix(item.title).name;
  if (title && !ARABIC_SCRIPT_RE.test(title)) return title;
  return slugToTitleCase(stripClosedSuffix(item.name).name);
}

function slugToTitleCase(slug: string): string {
  return slug
    .split(/[-_]/)
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// Lookup for parsing day-name strings from the website CMS.
const DAY_NAME_TO_INDEX: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
};

// Number of days of schedule data to project from the weekly pattern.
const SCHEDULE_DAYS = 30;

type WeeklyHours = Record<number, {open: string; close: string}>;

/**
 * Hours read from the website: the standing weekly pattern, and the weeks that
 * replace it for the whole of a named month, keyed "YYYY-MM".
 */
export type WebsiteSchedule = {weekly: WeeklyHours; months: Record<string, WeeklyHours>};

const NO_WEBSITE_SCHEDULE: WebsiteSchedule = {weekly: {}, months: {}};

const hasHours = (s: WebsiteSchedule | null | undefined): s is WebsiteSchedule =>
  !!s && (Object.keys(s.weekly ?? {}).length > 0 || Object.keys(s.months ?? {}).length > 0);

/** Published hours on a park-local date (YYYY-MM-DD); undefined on a closed day. */
export function websiteHoursOn(schedule: WebsiteSchedule, date: string): {open: string; close: string} | undefined {
  // utc-date-ok: weekday of a calendar date, not of "now".
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return (schedule.months[date.slice(0, 7)] ?? schedule.weekly)[weekday];
}

/** A good website scrape is reused for 12 h; the CMS changes rarely. */
const WEBSITE_SCHEDULE_TTL_SECONDS = 60 * 60 * 12;
/**
 * An EMPTY scrape (a 403, markup change) is retried after 15 min
 * instead of being cached for 12 h: the 403 is intermittent, and caching
 * the `{}` used to drop the multi-day schedule to today-only for half a day.
 */
const EMPTY_WEBSITE_SCHEDULE_TTL_SECONDS = 60 * 15;
/** How long the last good website schedule stands in for a failed scrape. */
const LAST_GOOD_SCHEDULE_TTL_SECONDS = 60 * 60 * 24 * 7;
const LAST_GOOD_SCHEDULE_KEY = 'qiddiyacity:lastGoodWebsiteSchedule';
/**
 * The dashboard describes the current date only and moves on at midnight, so
 * each date's hours are kept long enough to cover a close after midnight.
 */
const DASHBOARD_HOURS_TTL_SECONDS = 60 * 60 * 48;
const dashboardHoursKey = (date: string) => `qiddiyacity:dashboardHours:${date}`;

/** Cache TTL for getWebsiteSchedule: full when it holds hours, short when empty. */
export const websiteScheduleTtl = (schedule: WebsiteSchedule) =>
  (hasHours(schedule) ? WEBSITE_SCHEDULE_TTL_SECONDS : EMPTY_WEBSITE_SCHEDULE_TTL_SECONDS);

/**
 * Pick the website schedule to project: the fresh scrape when it parsed,
 * otherwise the last good one (up to LAST_GOOD_SCHEDULE_TTL_SECONDS old),
 * otherwise an empty one, which buildSchedules reports as an error.
 */
export function chooseWebsiteSchedule(fresh: WebsiteSchedule, lastGood: WebsiteSchedule | null): WebsiteSchedule {
  if (hasHours(fresh)) return fresh;
  return hasHours(lastGood) ? lastGood : NO_WEBSITE_SCHEDULE;
}

/** Convert a 12h hour + AM/PM period to a 24h hour. */
function to24Hour(hour: number, period: string): number {
  if (period === 'AM') return hour === 12 ? 0 : hour;
  return hour === 12 ? 12 : hour + 12;
}

/**
 * True when a close time (24h HH:mm) falls on the calendar day after an
 * open time (24h HH:mm) — i.e. the venue closes past midnight relative to
 * opening. Compares as zero-padded 24h strings, so lexical order matches
 * chronological order within a day; a close time that is not later than
 * open (e.g. open 16:00 / close 01:00) means it rolled into the next day,
 * not just an exact "00:00" close.
 */
export function closesNextDay(open: string, close: string): boolean {
  return close <= open;
}

/**
 * Parse a dashboard `openingHours` string like "4:00 PM - 12:00 AM KSA"
 * into 24h HH:mm open/close times. Returns null for non-matching strings
 * (e.g. "Closed").
 */
export function parseDashboardHours(str: string): {open: string; close: string} | null {
  const match = (str || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)\s*-\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!match) return null;

  const openHour = to24Hour(parseInt(match[1], 10), match[3].toUpperCase());
  const closeHour = to24Hour(parseInt(match[4], 10), match[6].toUpperCase());

  return {
    open: `${String(openHour).padStart(2, '0')}:${match[2]}`,
    close: `${String(closeHour).padStart(2, '0')}:${match[5]}`,
  };
}

/**
 * Today's calendar entry from the dashboard, or none when it says the park
 * does not open or gives no hours. The dashboard only ever reports the hours
 * of today's own date, so this is never a calendar by itself: see
 * buildSchedules.
 */
export function buildTodayScheduleFromDashboard(
  dashboard: QiddiyaDashboardResponse['data'] | undefined,
  today: Date,
  timezone: string,
): EntitySchedule['schedule'] {
  if (dashboard?.parkInfo?.isOpen === false) return [];

  const hours = parseDashboardHours(dashboard?.parkInfo?.openingHours || '');
  if (!hours) return [];

  const dateStr = formatDate(today, timezone);
  const closingDate = closesNextDay(hours.open, hours.close) ? formatDate(addDays(today, 1), timezone) : dateStr;

  return [{
    date: dateStr,
    type: 'OPERATING',
    openingTime: constructDateTime(dateStr, hours.open, timezone),
    closingTime: constructDateTime(closingDate, hours.close, timezone),
  }];
}

type DayHours = {open: string; close: string} | null | undefined;

/**
 * Whether the park is inside its opening hours at a park-local time.
 *
 * Hours that run past midnight belong to the date they opened on, so the
 * previous date's hours are checked as well. Returns undefined when nothing is
 * known about today.
 */
export function isWithinParkHours(time: string, today: DayHours, yesterday: DayHours): boolean | undefined {
  if (yesterday && closesNextDay(yesterday.open, yesterday.close) && time < yesterday.close) return true;
  if (!today) return undefined;
  return time >= today.open && (closesNextDay(today.open, today.close) || time < today.close);
}

/** The feed's own open/closed state for a ride, or undefined when it gives none. */
function rideFeedStatus(ride: QiddiyaActivity): 'open' | 'closed' | undefined {
  const status = ride.locationTime?.currentStatus?.status?.toLowerCase();
  return status === 'open' || status === 'closed' ? status : undefined;
}

/** Shape of the megaMenu locationWeatherSchedule fields the weekly parser reads. */
export interface MegaMenuSchedule {
  weekdaysSchedule?: string;
  weekendsSchedule?: string;
  currentWeatherProTips?: Array<{relatedWeather?: string; proTipText?: string}>;
}

// Saudi Arabia work week: the weekend is Fri/Sat, weekdays run Sun–Thu. The
// site labels its two schedule strings "Weekdays"/"Weekends" against this.
const SAUDI_WEEKDAYS = [0, 1, 2, 3, 4]; // Sun–Thu
const SAUDI_WEEKEND = [5, 6]; // Fri, Sat

/** Map a day token ("saturdays"/"sun"/"wed") to a 0=Sun..6=Sat index, or -1. */
function dayNameToIndex(name: string): number {
  const clean = name.replace(/s$/i, '').trim().toLowerCase(); // "saturdays" → "saturday"
  for (const [key, idx] of Object.entries(DAY_NAME_TO_INDEX)) {
    if (key.startsWith(clean) || clean.startsWith(key.substring(0, 3))) {
      return idx;
    }
  }
  return -1;
}

/**
 * Parse a day spec into 0=Sun..6=Sat indices. Handles the literal words
 * "Weekdays"/"Weekends" plus day ranges ("wed - fri", "wed to fri", with any
 * kind of dash) and single days ("saturdays", "sun"), joined by "&", a comma
 * or "and".
 */
function parseDaySpec(text: string): number[] {
  const days: number[] = [];
  // Split on the joiners to handle "Wed - Fri & Sun"
  const parts = text.split(/[&,]|\band\b/i).map((s) => s.trim().replace(/from\s*$/i, '').trim());

  for (const part of parts) {
    if (/weekend/i.test(part)) { days.push(...SAUDI_WEEKEND); continue; }
    if (/weekday/i.test(part)) { days.push(...SAUDI_WEEKDAYS); continue; }

    // Range: "wed - fri" or "wed to fri"
    const rangeMatch = part.match(/(\w+)(?:\s+to\s+|\s*[-\u2010-\u2015]\s*)(\w+)/i);
    if (rangeMatch) {
      const start = dayNameToIndex(rangeMatch[1]);
      const end = dayNameToIndex(rangeMatch[2]);
      if (start >= 0 && end >= 0) {
        // Walk from start to end (wrapping around the week)
        let d = start;
        while (true) {
          days.push(d);
          if (d === end) break;
          d = (d + 1) % 7;
        }
      }
      continue;
    }

    // Single day: "saturdays" / "sunday" / "sat"
    const idx = dayNameToIndex(part);
    if (idx >= 0) days.push(idx);
  }

  return days;
}

/**
 * Parse one schedule string ("Weekdays: 4 PM - 12 AM", "Wed to Fri & Sun 3 PM
 * - 11 PM", "Saturdays 12 PM - 12 AM") into day-index → {open, close} entries,
 * skipping any day listed in closedDays.
 */
function parseScheduleString(
  str: string,
  out: Record<number, {open: string; close: string}>,
  closedDays: Set<number>,
): void {
  // Extract the time portion: "N PM - N PM" or "N AM - N AM"
  const timeMatch = str.match(/(\d{1,2})\s*(AM|PM)(?:\s+to\s+|\s*[-\u2010-\u2015]\s*)(\d{1,2})\s*(AM|PM)/i);
  if (!timeMatch) return;

  const openHour = to24Hour(parseInt(timeMatch[1], 10), timeMatch[2].toUpperCase());
  const closeHour = to24Hour(parseInt(timeMatch[3], 10), timeMatch[4].toUpperCase());
  const open = `${String(openHour).padStart(2, '0')}:00`;
  const close = `${String(closeHour).padStart(2, '0')}:00`;

  // Day names/ranges live in the text before the time portion.
  const dayPart = str.substring(0, timeMatch.index).toLowerCase();
  for (const dayIdx of parseDaySpec(dayPart)) {
    if (!closedDays.has(dayIdx)) {
      out[dayIdx] = {open, close};
    }
  }
}

/** Extract closed-day indices from proTip text like "Mondays & Tuesdays". */
function parseClosedDays(closedText: string): Set<number> {
  const closed = new Set<number>();
  const lower = (closedText || '').toLowerCase();
  for (const [dayName, dayIdx] of Object.entries(DAY_NAME_TO_INDEX)) {
    if (lower.includes(dayName.toLowerCase())) closed.add(dayIdx);
  }
  return closed;
}

/**
 * Build a weekly hours map (0=Sun..6=Sat → {open, close} in 24h HH:mm) from the
 * website megaMenu's locationWeatherSchedule. Understands both the current
 * "Weekdays/Weekends" wording and legacy day-range strings, and drops days
 * listed as closed in the proTips.
 */
export function buildWeeklyScheduleFromMegaMenu(
  lws: MegaMenuSchedule | null | undefined,
): Record<number, {open: string; close: string}> {
  const schedule: Record<number, {open: string; close: string}> = {};
  if (!lws) return schedule;

  const closedText = lws.currentWeatherProTips
    ?.find((t) => t.relatedWeather === 'all')?.proTipText || '';
  const closedDays = parseClosedDays(closedText);

  if (lws.weekdaysSchedule) parseScheduleString(lws.weekdaysSchedule, schedule, closedDays);
  if (lws.weekendsSchedule) parseScheduleString(lws.weekendsSchedule, schedule, closedDays);

  return schedule;
}

// ─── Month banner ─────────────────────────────────────────────────────────────
//
// The home page announces a month with its own hours in a banner, while the
// weekly lines below it still show the old ones:
//   "New January Opening Hours: 3 PM – 11 PM daily (except Tuesdays).
//    Saturdays from 12 PM – 11 PM."

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december',
];

const DASH = '[-\\u2010-\\u2015]';
const TIME = '(\\d{1,2})(?::(\\d{2}))?\\s*(AM|PM)';
const TIME_RANGE = `${TIME}(?:\\s+to\\s+|\\s*${DASH}\\s*)${TIME}`;
const DAY = '(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:days?)?\\b';
const DAY_LIST = `${DAY}(?:(?:\\s*[&,]\\s*(?:and\\s+)?|\\s+and\\s+|\\s+to\\s+|\\s*${DASH}\\s*)${DAY})*`;

/** "January hours" in any wording: something here is meant to be a month banner. */
const MONTH_HOURS_RE = new RegExp(`\\b(?:${MONTH_NAMES.join('|')})(?:\\s+\\d{4})?\\s+(?:opening\\s+)?hours\\b`, 'i');
const BANNER_START_RE = new RegExp(
  `\\b(${MONTH_NAMES.join('|')})(?:\\s+(\\d{4}))?\\s+(?:opening\\s+)?hours\\s*:`, 'gi');
const BANNER_DAILY_RE = new RegExp(`\\s*${TIME_RANGE}\\s+daily(?:\\s*\\(\\s*except\\s+(${DAY_LIST})\\s*\\))?`, 'iy');
const BANNER_DAYS_RE = new RegExp(`[\\s.;,]*(${DAY_LIST})\\s+from\\s+${TIME_RANGE}`, 'iy');
/** More of the same banner that BANNER_DAYS_RE could not read. */
const BANNER_LEFTOVER_RE = new RegExp(`^(?:[^\\n]*[\\p{L}\\p{N}]|[^\\p{L}\\p{N}]*${DAY}\\s+from\\b)`, 'iu');

const HTML_ENTITIES: Record<string, string> = {
  quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014',
};

/**
 * The page's readable text, one line per text run. Component content sits in
 * JSON inside attributes, so entities and JSON escapes are decoded before tags
 * are removed. Text-style tags and <br> do not break a line; other tags and
 * quotes do, so a banner repeated for scrolling reads as separate lines.
 */
function pageText(html: string): string {
  let text = html;
  // Twice, for markup escaped again inside a JSON attribute.
  for (let i = 0; i < 2; i++) {
    text = text
      .replace(/&#x([0-9a-f]{1,6});/gi, (m, hex) => safeCodePoint(parseInt(hex, 16), m))
      .replace(/&#(\d{1,7});/g, (m, dec) => safeCodePoint(parseInt(dec, 10), m))
      .replace(/&([a-z]+);/gi, (m, name) => HTML_ENTITIES[name.toLowerCase()] ?? m)
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return text
    .replace(/[\r\n\t\u00a0]|\\[nrt]/g, ' ')
    .replace(/<\/?(?:b|strong|i|em|u|br|font|small)\b[^<>]*>/gi, ' ')
    .replace(/<[^<>]*>|"/g, '\n');
}

function safeCodePoint(code: number, original: string): string {
  return code <= 0x10ffff ? String.fromCodePoint(code) : original;
}

/** 24h open/close from the six TIME_RANGE groups starting at `at`, or null. */
function timesFromMatch(m: RegExpExecArray, at: number): {open: string; close: string} | null {
  const time = (i: number) => {
    const hour = parseInt(m[i], 10);
    const minute = m[i + 1] ?? '00';
    if (hour < 1 || hour > 12 || parseInt(minute, 10) > 59) return null;
    return `${String(to24Hour(hour, m[i + 2].toUpperCase())).padStart(2, '0')}:${minute}`;
  };
  const open = time(at);
  const close = time(at + 3);
  return open && close ? {open, close} : null;
}

/**
 * Read month banners from the page. A month without a year is the current one
 * or the next to come, so "January" read on 31 December is next year's.
 *
 * All or nothing: `months` is empty and `incomplete` is true when any banner
 * holds wording this does not understand, or two disagree. Half a banner would
 * publish hours the park never announced.
 */
export function parseMonthBanners(html: string, today: string): {months: Record<string, WeeklyHours>; incomplete: boolean} {
  const text = pageText(html);
  const failed = {months: {}, incomplete: true};
  const months: Record<string, WeeklyHours> = {};
  const [year, month] = today.split('-').map(Number);

  for (const start of text.matchAll(BANNER_START_RE)) {
    let at = start.index + start[0].length;
    BANNER_DAILY_RE.lastIndex = at;
    const daily = BANNER_DAILY_RE.exec(text);
    const everyDay = daily && timesFromMatch(daily, 1);
    if (!daily || !everyDay) return failed;
    at = BANNER_DAILY_RE.lastIndex;

    const week: WeeklyHours = {};
    for (let day = 0; day < 7; day++) week[day] = {...everyDay};
    if (daily[7]) for (const day of parseDaySpec(daily[7])) delete week[day];

    for (;;) {
      BANNER_DAYS_RE.lastIndex = at;
      const some = BANNER_DAYS_RE.exec(text);
      if (!some) break;
      const hours = timesFromMatch(some, 2);
      if (!hours) return failed;
      for (const day of parseDaySpec(some[1])) week[day] = {...hours};
      at = BANNER_DAYS_RE.lastIndex;
    }
    if (BANNER_LEFTOVER_RE.test(text.slice(at, at + 200))) return failed;

    const named = MONTH_NAMES.indexOf(start[1].toLowerCase()) + 1;
    const inYear = start[2] ? Number(start[2]) : named >= month ? year : year + 1;
    const key = `${inYear}-${String(named).padStart(2, '0')}`;
    if (months[key] && JSON.stringify(months[key]) !== JSON.stringify(week)) return failed;
    months[key] = week;
  }

  return {months, incomplete: Object.keys(months).length === 0 && MONTH_HOURS_RE.test(text)};
}

// Classify an activity as belonging to Six Flags or Aqua Rabia based on the
// asset path in its image URL. The shared API endpoint returns activities for
// both parks mixed together.
function activityParkId(a: QiddiyaActivity): string {
  const path = a?.mobileImageAttribute?.externalPath || '';
  return path.includes('/assets/aquarabia/') ? AQUA_RABIA_PARK_ID : SIX_FLAGS_PARK_ID;
}

// ─── Implementation ───────────────────────────────────────────────────────────

@destinationController({category: 'Qiddiya City'})
export class QiddiyaCity extends Destination {
  @config
  apiBase: string = '';

  @config
  webBase: string = '';

  @config
  appVersion: string = '2.6';

  timezone: string = 'Asia/Riyadh';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('QIDDIYACITY');
  }

  // ─── Header injection ────────────────────────────────────────────────────

  /** Inject mobile-app identification headers on API requests (not website). */
  @inject({
    eventName: 'httpRequest',
    hostname: function(this: QiddiyaCity) {
      return hostnameFromUrl(this.apiBase);
    },
    tags: {$nin: ['website']},
  })
  async injectHeaders(req: HTTPObj): Promise<void> {
    req.headers = {
      ...req.headers,
      'user-agent': '(iPhone; iOS 26.3.1)',
      'accept-language': 'en',
      'is_public_request': 'true',
      'x-client-type': 'mobile',
      'x-client-v': this.appVersion,
    };
  }

  // ─── HTTP fetch methods ──────────────────────────────────────────────────

  /** Fetch all activities (rides, dining, entertainment, shopping, facilities). */
  @http({cacheSeconds: 60} as any)
  async fetchActivities(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/sixflags/info-guide/api/v3/activities?page=1&limit=250&sort=name&sortDirection=asc&map=true`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** Fetch park-level dashboard (isOpen, opening hours). Six Flags only. */
  @http({cacheSeconds: 60} as any)
  async fetchDashboard(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/sixflags/info-guide/api/v1/dashboard`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /** Fetch the public website homepage — contains schedule data in a svelte component. */
  @http({cacheSeconds: 43200} as any) // 12h — CMS content changes rarely
  async fetchWebsite(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.webBase}/en`,
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        'accept': 'text/html',
        'accept-language': 'en-US,en;q=0.9',
      },
      options: {json: false},
      tags: ['website'],
    } as any as HTTPObj;
  }

  // ─── Cached data accessors ──────────────────────────────────────────────

  /** All activities for both parks. Use activityParkId() to partition. */
  @cache({ttlSeconds: 60})
  async getActivities(): Promise<QiddiyaActivity[]> {
    const resp = await this.fetchActivities();
    const data: QiddiyaActivitiesResponse = await resp.json();
    return data?.data || [];
  }

  @cache({ttlSeconds: 60})
  async getDashboard(): Promise<QiddiyaDashboardResponse['data']> {
    const resp = await this.fetchDashboard();
    const data: QiddiyaDashboardResponse = await resp.json();
    return data?.data || {};
  }

  /**
   * Read the opening hours from the website's home page: the weekly pattern in
   * the megaMenu svelte component, and any month banner.
   *
   * sixflagsqiddiyacity.com can answer this fetch with a 403 independently
   * of the api.* subdomain used for activities/live data (seen 2026-07-19;
   * the 403 does not depend on the request's headers, so there is nothing
   * to configure). When that happens this returns no hours, cached for 15 min
   * only (websiteScheduleTtl), and getPublishedHours() falls back to the last
   * good schedule. With none saved, buildSchedules() throws.
   */
  // Version 2: day ranges written with a dash, and month banners.
  @cache({callback: websiteScheduleTtl, cacheVersion: 2})
  async getWebsiteSchedule(): Promise<WebsiteSchedule> {
    try {
      const resp = await this.fetchWebsite();
      const html = await resp.text();

      const {months, incomplete} = parseMonthBanners(html, formatDate(new Date(), this.timezone));
      if (incomplete) {
        console.warn('QiddiyaCity: could not read the month banner in full, using the weekly hours instead');
      }

      // Extract the megaMenu component's data-json-content
      const match = html.match(/data-component="megaMenu"[^>]*data-json-content="([^"]+)"/);
      if (!match) return {weekly: {}, months};

      // Decode HTML entities in the attribute value
      const decoded = match[1]
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&#34;/g, '"').replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'");

      const data = JSON.parse(decoded);
      return {weekly: buildWeeklyScheduleFromMegaMenu(data?.locationWeatherSchedule), months};
    } catch (err) {
      console.warn('QiddiyaCity: failed to scrape website schedule:', err);
      return NO_WEBSITE_SCHEDULE;
    }
  }

  /**
   * The website schedule buildSchedules projects. A parsed scrape is stored as
   * the last good one for 7 days, so an intermittent 403 keeps the multi-day
   * schedule instead of losing it.
   */
  async getPublishedHours(): Promise<WebsiteSchedule> {
    const fresh = await this.getWebsiteSchedule();
    if (hasHours(fresh)) CacheLib.set(LAST_GOOD_SCHEDULE_KEY, fresh, LAST_GOOD_SCHEDULE_TTL_SECONDS);
    return chooseWebsiteSchedule(fresh, CacheLib.get(LAST_GOOD_SCHEDULE_KEY));
  }

  // ─── Destination + entities ─────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: DESTINATION_NAME,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: SIX_FLAGS_LOCATION,
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const activities = await this.getActivities();

    const sixFlagsPark: Entity = {
      id: SIX_FLAGS_PARK_ID,
      name: 'Six Flags Qiddiya City',
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: SIX_FLAGS_LOCATION,
    } as Entity;

    const aquaRabiaPark: Entity = {
      id: AQUA_RABIA_PARK_ID,
      name: 'Aqua Rabia Qiddiya City',
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: AQUA_RABIA_LOCATION,
    } as Entity;

    const attractionEntities = this.mapActivities(
      activities.filter((a) => a.category === 'RIDES'),
      'ATTRACTION',
    );
    const restaurantEntities = this.mapActivities(
      activities.filter((a) => a.category === 'DINING'),
      'RESTAURANT',
    );
    const showEntities = this.mapActivities(
      activities.filter((a) => a.category === 'ENTERTAINMENT'),
      'SHOW',
    );

    return [
      sixFlagsPark,
      aquaRabiaPark,
      ...attractionEntities,
      ...restaurantEntities,
      ...showEntities,
    ];
  }

  /** Shared mapEntities config for the three categories we expose. */
  private mapActivities(items: QiddiyaActivity[], entityType: Entity['entityType']): Entity[] {
    return this.mapEntities(items, {
      idField: 'id',
      nameField: (item) => pickEnglishName(item),
      entityType,
      parentIdField: (item) => activityParkId(item),
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      locationFields: {
        // The ENTERTAINMENT row publishes 0,0; treat that as missing.
        lat: (item) => (item.location && item.location.latitude !== 0 ? item.location.latitude : undefined),
        lng: (item) => (item.location && item.location.longitude !== 0 ? item.location.longitude : undefined),
      },
      transform: (entity, item) => {
        const tags: any[] = [];
        if (item.minHeight != null && item.minHeight > 0) {
          tags.push(TagBuilder.minimumHeight(item.minHeight, 'cm'));
        }
        if (item.maxHeight != null && item.maxHeight > 0) {
          tags.push(TagBuilder.maximumHeight(item.maxHeight, 'cm'));
        }
        if (item.goFastPass) {
          tags.push(TagBuilder.paidReturnTime());
        }
        if (tags.length > 0) entity.tags = tags;
        return entity;
      },
    });
  }

  // ─── Live data ───────────────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const [activities, dashboard] = await Promise.all([
      this.getActivities(),
      this.getDashboard(),
    ]);

    const rides = activities.filter((a) => a.category === 'RIDES');
    const sixFlagsRides = rides.filter((r) => activityParkId(r) === SIX_FLAGS_PARK_ID);
    const aquaRabiaRides = rides.filter((r) => activityParkId(r) === AQUA_RABIA_PARK_ID);

    const sixFlagsOpen = this.isSixFlagsOpen(dashboard, sixFlagsRides, new Date());

    // Aqua Rabia: no dedicated dashboard endpoint yet. Use the same wait-time
    // heuristic; defaults to CLOSED until the park opens and starts publishing.
    const aquaRabiaOpen = aquaRabiaRides.some((r) => r.waitTime != null && r.waitTime > 0);

    const toLiveData = (ride: QiddiyaActivity, parkOpen: boolean): LiveData => {
      // A ride the feed labels or reports closed is CLOSED whatever its wait time says.
      const isRideOperating = parkOpen && !isMarkedClosed(ride) && rideFeedStatus(ride) !== 'closed' && ride.waitTime != null && ride.waitTime >= 0;
      const status: LiveData['status'] = isRideOperating ? 'OPERATING' : 'CLOSED';
      const ld: LiveData = {id: ride.id, status} as LiveData;
      if (status === 'OPERATING' && ride.waitTime != null && ride.waitTime > 0) {
        ld.queue = {STANDBY: {waitTime: ride.waitTime}};
      }
      return ld;
    };

    return [
      ...sixFlagsRides.map((r) => toLiveData(r, sixFlagsOpen)),
      ...aquaRabiaRides.map((r) => toLiveData(r, aquaRabiaOpen)),
    ];
  }

  /**
   * Whether Six Flags is open right now.
   *
   * The dashboard's `isOpen` means the park opens today: it turns true just
   * after midnight, hours before the gates, so it cannot say the park is open
   * now. Its `openingHours` can. They are the hours of that very date, so they
   * win over the website's pattern, which misses seasonal and one-off changes and
   * is used only for a date the dashboard gives no hours for.
   * Without usable hours this goes by the rides' own state, and only without
   * that by `isOpen` or a posted wait.
   */
  private isSixFlagsOpen(
    dashboard: QiddiyaDashboardResponse['data'],
    rides: QiddiyaActivity[],
    now: Date,
  ): boolean {
    const date = formatDate(now, this.timezone);
    const yesterday = shiftDateString(date, -1);
    const opensToday = dashboard?.parkInfo?.isOpen;

    const dashboardHours = opensToday === false
      ? null
      : parseDashboardHours(dashboard?.parkInfo?.openingHours || '');
    CacheLib.set(dashboardHoursKey(date), dashboardHours, DASHBOARD_HOURS_TTL_SECONDS);

    // Read only: the schedule build does the website request that fills this.
    const website: WebsiteSchedule = CacheLib.get(LAST_GOOD_SCHEDULE_KEY) ?? NO_WEBSITE_SCHEDULE;

    const withinHours = isWithinParkHours(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: this.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(now),
      opensToday === false ? null : dashboardHours ?? websiteHoursOn(website, date),
      CacheLib.get(dashboardHoursKey(yesterday)) ?? websiteHoursOn(website, yesterday),
    );
    if (withinHours !== undefined) return withinHours;
    if (opensToday === false) return false;

    const states = rides.map(rideFeedStatus).filter((s) => s !== undefined);
    if (states.length) return states.includes('open');
    return opensToday === true || rides.some((r) => r.waitTime != null && r.waitTime > 0);
  }

  // ─── Schedules ───────────────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const website = await this.getPublishedHours();

    // The dashboard still knows today's hours, but a calendar of one day says
    // the park has published nothing after it, and later days that are still
    // right would be dropped. Without the website there is no calendar to give,
    // so this is an error. Ride statuses do not depend on it: they read the
    // dashboard themselves.
    if (!hasHours(website)) {
      throw new Error('QiddiyaCity: the website gave no opening hours and none are saved, so there is no calendar to publish');
    }

    // Six Flags schedule from sixflagsqiddiyacity.com. Aqua Rabia's dedicated
    // schedule isn't available yet; return an empty schedule for it until we
    // can scrape aquarabiaqiddiyacity.com closer to opening.
    const aquaRabia: EntitySchedule = {id: AQUA_RABIA_PARK_ID, schedule: []} as EntitySchedule;

    // Today's hours on the dashboard are for this very date, so they win over
    // the website's pattern. A failure here must not cost the calendar.
    const dashboard = await this.getDashboard().catch(() => undefined);

    // Project the published hours onto the next N days.
    const schedule: EntitySchedule['schedule'] = [];
    const today = new Date();
    for (let i = 0; i < SCHEDULE_DAYS; i++) {
      const date = addDays(today, i);
      const dateStr = formatDate(date, this.timezone);

      const hours = websiteHoursOn(website, dateStr);
      if (!hours) continue; // Closed day

      // Only on a day the website opens: just after midnight the dashboard can
      // still describe the day before, which must not open a closed day.
      if (i === 0) {
        if (dashboard?.parkInfo?.isOpen === false) continue;
        const fromDashboard = buildTodayScheduleFromDashboard(dashboard, today, this.timezone);
        if (fromDashboard.length) {
          schedule.push(...fromDashboard);
          continue;
        }
      }

      // Handle overnight closing (e.g. "12 AM" or "1 AM" = next day)
      const closingDate = closesNextDay(hours.open, hours.close) ? formatDate(addDays(date, 1), this.timezone) : dateStr;

      schedule.push({
        date: dateStr,
        type: 'OPERATING',
        openingTime: constructDateTime(dateStr, hours.open, this.timezone),
        closingTime: constructDateTime(closingDate, hours.close, this.timezone),
      });
    }

    return [{id: SIX_FLAGS_PARK_ID, schedule} as EntitySchedule, aquaRabia];
  }
}
