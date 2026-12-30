/**
 * Mobility Resort Motegi and Suzuka Circuit Park on Honda Mobilityland's
 * attraction guide.
 *
 * Each park publishes one page with a table: a row per attraction, its name in
 * Japanese with a Latin name in brackets, how long the ride takes or how it is
 * booked, and its wait as a band, "N 分以内" (within N minutes). A quiet ride
 * reads 5 or 10; a busy one was read at 135 (at Suzuka Circuit Park on
 * 2026-12-30). Two short lists follow
 * the table: attractions not running today, and attractions no longer
 * admitting. A ride leaves the table for the second list once its last entry
 * has ended: Mobility Resort Motegi's zipline Tsubasa is a row by day and on
 * that list after the close. The page carries a date and no time, and nothing
 * lies behind it: its sort order is a form that loads the page again.
 *
 * The pages say nothing about when they were last changed, and what they hold
 * outlives the day. Mobility Resort Motegi's keeps the day's bands all night:
 * read at 01:50 the next morning, it still showed 30, 45 and 60. Suzuka Circuit
 * Park's turns to tomorrow's date as soon as the park has closed and reads
 * "within 10" on every row. So the size of a band is no sign that a ride is
 * running. A page is believed only inside the park's published hours, and only
 * when today is the day it is dated; outside them every attraction is closed.
 *
 * Inside the hours a row's band is published as it stands, its limit as the
 * wait. Four rows at Mobility Resort Motegi, both karts and both ziplines, can
 * be booked rather than queued and read "within 0" beside the words that say
 * so. They are published as a paid queue with no wait, so that nobody reads
 * that as a queue of no length.
 *
 * Where each park's attractions come from differs; see the two rosters. An
 * attraction the wait page does not name is listed and never has live data.
 */
import {Destination, DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {destinationController} from '../../destinationRegistry.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';
import {constructDateTime, formatDate, formatInTimezone} from '../../datetime.js';
import {feedKeepSeconds} from '../../feedPace.js';
import {AttractionTypeEnum, type Entity, type EntitySchedule, type LiveData, ScheduleTypeEnum} from '@themeparks/typelib';

// ── The wait pages ──────────────────────────────────────────────

/** One row of a park's wait table. */
export type MobilitylandWaitRow = {
  /** The page's own row number, from the row's class. Not an id: two rows can share a page. */
  row: number;
  /** What tells the attraction's page apart from the others: see linkKey. */
  link: string;
  nameJa: string;
  /** The Latin name the page prints in brackets after the Japanese one, when it prints one. */
  nameEn: string | null;
  /** What follows the name: how long the ride takes, or how it is booked. */
  note: string;
  /** The limit of the band ("N 分以内"), in minutes. */
  band: number | null;
};

/** An attraction as one of the page's two lists names it. */
export type MobilitylandListedName = {
  nameJa: string;
  nameEn: string | null;
};

/** A wait page as the park prints it. */
export type MobilitylandWaitPage = {
  /** The date line, as MM-DD. Null when the page carries none. */
  monthDay: string | null;
  rows: MobilitylandWaitRow[];
  /** Attractions the page lists as not running. */
  suspended: MobilitylandListedName[];
  /** Attractions the page lists as no longer admitting. */
  lastEntryEnded: MobilitylandListedName[];
};

/**
 * The part of an attraction page's address that tells it from every other one:
 * the last leg of the path, then any anchor or query. Two attractions can share
 * a page and differ only by one of those.
 */
export function linkKey(href: string): string {
  const text = href.trim();
  const hashAt = text.indexOf('#');
  const queryAt = text.indexOf('?');
  const pathEnd = [hashAt, queryAt].filter((at) => at >= 0).sort((a, b) => a - b)[0] ?? text.length;
  const path = text.slice(0, pathEnd);
  const hash = hashAt >= 0 ? text.slice(hashAt + 1) : '';
  const query = queryAt >= 0 ? text.slice(queryAt + 1, hashAt >= 0 ? hashAt : undefined) : '';
  const legs = path.split('/').filter((leg) => leg !== '' && leg !== '.' && leg !== '..');
  const last = (legs[legs.length - 1] ?? '').replace(/\.html?$/i, '');
  return [last, hash, query.replace(/=/g, '')].filter(Boolean).join('-');
}

const HAS_JAPANESE = /[\u3040-\u30FF\u4E00-\u9FFF]/;
const CIRCLED = /^[\u2460-\u2473\u3251-\u325F\u32B1-\u32BF]+/;

/** A name as the wait page prints it, split into its parts. */
function splitName(raw: string): {nameJa: string; nameEn: string | null; note: string} {
  const text = raw.replace(CIRCLED, '').trim().replace(/\s+/g, ' ');
  const groups: Array<{start: number; content: string; end: number}> = [];
  // A Latin name sits in narrow brackets or in full-width ones.
  for (const match of text.matchAll(/\((.*?)\)|（(.*?)）/g)) {
    groups.push({start: match.index ?? 0, content: (match[1] ?? match[2] ?? '').trim(), end: (match.index ?? 0) + match[0].length});
  }
  const latin = groups.find((group) => group.content !== '' && !HAS_JAPANESE.test(group.content));
  if (latin) {
    return {nameJa: text.slice(0, latin.start).trim(), nameEn: latin.content, note: text.slice(latin.end).trim()};
  }
  // No Latin name. A bracket written in the full width is part of the name, as
  // in "ene-1（エネワン）"; the first narrow one starts the note.
  const note = groups.find((group) => text[group.start] === '(');
  if (!note) return {nameJa: text, nameEn: null, note: ''};
  return {nameJa: text.slice(0, note.start).trim(), nameEn: null, note: (note.content + ' ' + text.slice(note.end)).trim()};
}

const flat = (html: string): string => decodeHtmlEntities(stripHtmlTags(html)).replace(/\s+/g, ' ').trim();

/** What a list prints after a name: how long the ride takes, or how it is booked. */
const LIST_NOTE = /\s+(?:乗車時間|\S*(?:予約|受付)).*$/;

/** One wait page. Throws when the page has no wait table. */
export function parseWaitPage(html: string): MobilitylandWaitPage {
  const table = html.match(/<table class="waiting">([\s\S]*?)<\/table>/);
  if (!table) throw new Error('Mobilityland wait page has no wait table');

  const monthDay = html.match(/<h1[^>]*>[\s\S]*?<p>\s*(\d{1,2})月\s*(\d{1,2})日/);
  const rows: MobilitylandWaitRow[] = [];
  for (const match of table[1].matchAll(/<tr class="attraction(\d+)">([\s\S]*?)<\/tr>/g)) {
    const head = match[2].match(/<th>([\s\S]*?)<\/th>/)?.[1] ?? '';
    const link = head.match(/<a\b[^>]*href="([^"]*)"/)?.[1] ?? '';
    const name = splitName(flat(head));
    const bandText = match[2].match(/<span class="time[^"]*">\s*(\d+)\s*<\/span>/)?.[1];
    const band = bandText === undefined ? NaN : Number.parseInt(bandText, 10);
    rows.push({
      row: Number.parseInt(match[1], 10),
      link: linkKey(decodeHtmlEntities(link)),
      nameJa: name.nameJa,
      nameEn: name.nameEn,
      note: name.note,
      band: Number.isFinite(band) ? band : null,
    });
  }

  const list = (id: string): MobilitylandListedName[] => {
    const block = html.match(new RegExp(`<div id="${id}">([\\s\\S]*?)</div>`))?.[1] ?? '';
    const names: MobilitylandListedName[] = [];
    // The heading is not an entry. Suzuka's is text, and would run into the first one.
    for (const line of block.replace(/<h2\b[\s\S]*?<\/h2>/g, '').split(/<br\s*\/?>/).map(flat)) {
      // A notice about the day comes first, in lenticular brackets.
      const name = splitName(line.replace(/^・/, '').replace(/^【[^】]*】/, ''));
      // Without a Latin name to end it, a name runs up to how long the ride takes or how it is booked.
      const nameJa = name.nameEn === null ? name.nameJa.replace(LIST_NOTE, '') : name.nameJa;
      // A sentence, such as the one that says everything is running, names nothing.
      if (nameJa !== '' && !nameJa.endsWith('。')) names.push({nameJa, nameEn: name.nameEn});
    }
    return names;
  };

  return {
    monthDay: monthDay ? `${monthDay[1].padStart(2, '0')}-${monthDay[2].padStart(2, '0')}` : null,
    rows,
    suspended: list('suspend'),
    lastEntryEnded: list('closed'),
  };
}

// ── Attractions ─────────────────────────────────────────────────

const MOTEGI_ID = 'mobilityresortmotegi';
const SUZUKA_ID = 'suzukacircuitpark';

/** An attraction as it is published. */
export type MobilitylandAttraction = {
  id: string;
  nameJa: string;
  /** The Latin name the wait page prints in brackets, when it prints one for this attraction. */
  nameEn: string | null;
  link: string;
  /** The wait page's row number when the wait page lists it, else null. */
  row: number | null;
  /** RIDE for anything ridden, OTHER for the rest. Every attraction has one. */
  attractionType: AttractionTypeEnum;
};

/**
 * Attractions of the Motegi guide that are not operating, by what tells their
 * pages apart:
 *
 * - `forest-driving-school`: closed for good on 12 October 2026;
 * - `motegi-mirai-uni-one`: ended on 31 July 2026;
 * - `hellodriving`: opens on 6 March 2027, in the first one's place.
 *
 * The last joins the others on the day it opens.
 */
const MOTEGI_NOT_OPERATING: ReadonlySet<string> = new Set(['forest-driving-school', 'motegi-mirai-uni-one', 'hellodriving']);

/**
 * Mobility Resort Motegi's attractions that are not rides, by what tells their
 * pages apart: four play structures in the woods (a climbing course, an
 * obstacle course, a labyrinth and a net), two walks, two small exhibits, an
 * aircraft's boarding experience, the touch-and-try of a personal mobility
 * device, the guided tour and the workshop. Its garden ride on that device is
 * ridden, so it stays a ride.
 */
const MOTEGI_NOT_RIDES: ReadonlySet<string> = new Set([
  'konomi', 'dokidoki', 'itadaki', 'sumika',
  'program-tekuteku', 'program-free-walk',
  'labo-mammal-labo', 'labo-aqua-labo',
  'event-jet', 'event-uni-one_touch', 'event-guide', 'event-pit',
]);

/** Suzuka Circuit Park's attractions that are not rides, by the list's own id: its gallery and its water play area. */
const SUZUKA_NOT_RIDES: ReadonlySet<string> = new Set(['29', '32']);

/**
 * Mobility Resort Motegi's attractions, from the guide that lists every one of
 * them with its fee. Anything the guide lists is published, new items included.
 * A name is taken from the wait page when the attraction is on it, and from the
 * guide's own title otherwise.
 *
 * The id ends in what tells the attraction's page apart, which is all an
 * attraction has: the guide and the wait page both link to these pages.
 */
export function motegiAttractions(guideHtml: string, page: MobilitylandWaitPage): MobilitylandAttraction[] {
  const rowsByLink = new Map(page.rows.map((row) => [row.link, row]));
  const listedByName = listedNames(page);
  const attractions: MobilitylandAttraction[] = [];
  for (const item of guideHtml.matchAll(/<li class="guide-items"[^>]*>([\s\S]*?)<\/li>/g)) {
    const title = item[1].match(/<h3[^>]*>([\s\S]*?)<\/h3>/)?.[1] ?? '';
    const href = title.match(/<a\b[^>]*href="([^"]*)"/)?.[1] ?? '';
    const link = linkKey(decodeHtmlEntities(href));
    if (!link || MOTEGI_NOT_OPERATING.has(link)) continue;
    const row = rowsByLink.get(link) ?? null;
    const nameJa = row?.nameJa ?? flat(title);
    attractions.push({
      id: `${MOTEGI_ID}_${link}`,
      nameJa,
      nameEn: row?.nameEn ?? listedByName.get(nameKey(nameJa)) ?? null,
      link,
      row: row?.row ?? null,
      attractionType: MOTEGI_NOT_RIDES.has(link) ? AttractionTypeEnum.OTHER : AttractionTypeEnum.RIDE,
    });
  }
  if (attractions.length === 0) throw new Error('Motegi attraction guide lists no attractions');
  return attractions;
}

/**
 * Suzuka Circuit Park's attractions: its own list, then every attraction only
 * the wait page knows, which so far is its two licence centres.
 *
 * A listed attraction takes the list's id. The list has none for the others, and
 * the wait page's row number is not the list's id (its row 9 and the list's 9
 * are different attractions), so those end in `w` and the row number.
 */
export function suzukaAttractions(list: unknown, page: MobilitylandWaitPage): MobilitylandAttraction[] {
  const items = Array.isArray(list) ? list : (list as {list?: unknown} | null)?.list;
  if (!Array.isArray(items)) throw new Error('Suzuka attraction list has no attractions');
  const listedByName = listedNames(page);
  const attractions: MobilitylandAttraction[] = [];
  for (const item of items) {
    const {id, name, link} = (item ?? {}) as {id?: unknown; name?: unknown; link?: unknown};
    if (typeof id !== 'string' || id === '' || typeof name !== 'string') continue;
    const key = linkKey(typeof link === 'string' ? link : '');
    const row = page.rows.find((candidate) => candidate.link === key) ?? null;
    attractions.push({
      id: `${SUZUKA_ID}_${id}`,
      nameJa: name,
      nameEn: row?.nameEn ?? listedByName.get(nameKey(name)) ?? null,
      link: key,
      row: row?.row ?? null,
      attractionType: SUZUKA_NOT_RIDES.has(id) ? AttractionTypeEnum.OTHER : AttractionTypeEnum.RIDE,
    });
  }
  // Told apart by row, not by page: the two licence centres share one page. A counter is not a ride.
  const listed = new Set(attractions.map((attraction) => attraction.row));
  for (const row of page.rows) {
    if (listed.has(row.row)) continue;
    listed.add(row.row);
    attractions.push({
      id: `${SUZUKA_ID}_w${row.row}`, nameJa: row.nameJa, nameEn: row.nameEn, link: row.link, row: row.row, attractionType: AttractionTypeEnum.OTHER,
    });
  }
  if (attractions.length === 0) throw new Error('Suzuka attraction list lists no attractions');
  return attractions;
}

// ── Hours ───────────────────────────────────────────────────────

/** A day's published hours. */
export type MobilitylandDay = {
  date: string;
  openingTime: string;
  closingTime: string;
};

const pad = (value: number): string => String(value).padStart(2, '0');

/** A calendar file's lines, with the continuations of a folded line joined back on. */
function icsLines(ics: string): string[] {
  const lines: string[] = [];
  for (const line of ics.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length) lines[lines.length - 1] += line.slice(1);
    else lines.push(line);
  }
  return lines;
}

/**
 * The park-local date and minute of a calendar date-time, or null for a whole
 * day. An instant is converted to the park's time; a local time in the park's
 * own zone, or in none, is read as it is written.
 */
function icsMoment(params: string, value: string, timezone: string): {date: string; minutes: number} | null {
  if (/(?:^|;)VALUE=DATE(?:;|$)/.test(params)) return null;
  const match = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!match) return null;
  if (match[7]) {
    const instant = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? '0')));
    const local = formatInTimezone(instant, timezone, 'iso');
    return {date: local.slice(0, 10), minutes: Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16))};
  }
  const zone = params.match(/(?:^|;)TZID=([^;:]+)/)?.[1];
  if (zone && zone !== timezone && zone !== 'Asia/Tokyo') {
    throw new Error(`Motegi calendar has an event in a time zone it is not read in: ${zone}`);
  }
  return {date: `${match[1]}-${match[2]}-${match[3]}`, minutes: Number(match[4]) * 60 + Number(match[5])};
}

const MOTEGI_OPENS: ReadonlySet<string> = new Set(['OPEN', '各施設OPEN']);
const MOTEGI_CLOSES: ReadonlySet<string> = new Set(['CLOSE']);

/** True for the event that closes the park, named "CLOSE" or "各施設CLOSE", with or without a suffix. */
function isMotegiClose(summary: string): boolean {
  return MOTEGI_CLOSES.has(summary) || summary.startsWith('各施設CLOSE');
}

/**
 * Mobility Resort Motegi's hours from its calendar file, from each day's open
 * event to its close. The calendar also carries gates, races and one-off
 * events, which are not hours. A day with no open event is a day the park is
 * shut.
 *
 * The park lists its open days one by one. Its calendar also keeps rules from
 * years ago, an open at ten every day since 2009 among them, which were partly
 * overridden and then superseded. A rule is not expanded: one that has days
 * listed past where it began is read as history, and one that has none is an
 * error, so that it is noticed rather than taken for days that are shut.
 */
export function motegiHours(ics: string, timezone: string, today = formatDate(new Date(), timezone)): MobilitylandDay[] {
  const events: Array<{opens: boolean; rule: boolean; start: {params: string; value: string}}> = [];
  let properties: Map<string, {params: string; value: string}> | null = null;
  const take = (event: Map<string, {params: string; value: string}>) => {
    const summary = (event.get('SUMMARY')?.value ?? '').trim();
    const opens = MOTEGI_OPENS.has(summary);
    const start = event.get('DTSTART');
    if ((!opens && !isMotegiClose(summary)) || !start) return;
    events.push({opens, rule: event.has('RRULE'), start});
  };
  for (const line of icsLines(ics)) {
    if (line === 'BEGIN:VEVENT') properties = new Map();
    else if (line === 'END:VEVENT') {
      if (properties) take(properties);
      properties = null;
    } else if (properties) {
      const split = line.indexOf(':');
      if (split < 0) continue;
      const [name, ...params] = line.slice(0, split).split(';');
      properties.set(name, {params: params.join(';'), value: line.slice(split + 1)});
    }
  }
  if (!events.some((event) => event.opens)) throw new Error('Motegi calendar has no open days');
  const latestListed = events.filter((event) => event.opens && !event.rule).reduce((latest, event) => (event.start.value.slice(0, 8) > latest ? event.start.value.slice(0, 8) : latest), '');
  for (const event of events) {
    if (event.rule && event.start.value.slice(0, 8) >= latestListed) {
      throw new Error(`Motegi calendar has ${event.opens ? 'an open' : 'a close'} event recurring from ${event.start.value.slice(0, 8)} with no open day listed past it, which is not read`);
    }
  }

  const days = new Map<string, {opens: number[]; closes: number[]}>();
  for (const event of events) {
    if (event.rule) continue;
    const moment = icsMoment(event.start.params, event.start.value, timezone);
    if (!moment) continue;
    const day = days.get(moment.date) ?? {opens: [], closes: []};
    (event.opens ? day.opens : day.closes).push(moment.minutes);
    days.set(moment.date, day);
  }
  const out: MobilitylandDay[] = [];
  for (const [date, day] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    const opening = day.opens.length ? Math.min(...day.opens) : null;
    const closing = day.closes.length ? Math.max(...day.closes) : null;
    if (opening === null || closing === null || closing <= opening) continue;
    out.push({
      date,
      openingTime: constructDateTime(date, `${pad(Math.floor(opening / 60))}:${pad(opening % 60)}`, timezone),
      closingTime: constructDateTime(date, `${pad(Math.floor(closing / 60))}:${pad(closing % 60)}`, timezone),
    });
  }
  return out;
}

/**
 * The year the calendar's first month falls in. Its cells carry a month and a
 * day but no year, so the year is the one that puts the day the calendar is
 * read on inside it, or just before it.
 */
function calendarYear(months: number[], today: string): number {
  // Counted in days, so that the turn of the year is one day and not a jump.
  const dayNumber = (year: number, month: number, day: number): number => Date.UTC(year, month - 1, day) / 86_400_000;
  const todayNumber = dayNumber(Number(today.slice(0, 4)), Number(today.slice(5, 7)), Number(today.slice(8, 10)));
  const first = months[0];
  const last = months[months.length - 1];
  const thisYear = Number(today.slice(0, 4));
  let best = thisYear;
  let bestDistance = Infinity;
  for (const year of [thisYear - 1, thisYear, thisYear + 1]) {
    const from = dayNumber(year, first, 1);
    const to = dayNumber(year + (last < first ? 1 : 0), last + 1, 1); // the day after the last month
    const distance = todayNumber < from ? from - todayNumber : todayNumber >= to ? todayNumber - to + 1 : 0;
    if (distance < bestDistance) {
      best = year;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Suzuka Circuit Park's hours from the calendar on its ticket page. The page
 * lists its months in order, each day in a cell with its times or with the
 * words that the park is shut that day. A day with a time has hours; any other
 * day, and a day past the last month, has none.
 */
export function suzukaHours(html: string, timezone: string, today: string): MobilitylandDay[] {
  const cells: Array<{month: number; day: number; text: string}> = [];
  const tags = [...html.matchAll(/<([a-z]+)\b([^>]*\bdata-month="[^"]*"[^>]*)>/g)];
  for (const [index, tag] of tags.entries()) {
    const month = Number(tag[2].match(/\bdata-month="(\d{1,2})"/)?.[1]);
    const day = Number(tag[2].match(/\bdata-day="(\d{1,2})"/)?.[1]);
    if (!Number.isInteger(month) || !Number.isInteger(day)) continue;
    cells.push({month, day, text: html.slice(tag.index ?? 0, tags[index + 1]?.index ?? html.length)});
  }
  if (cells.length === 0) throw new Error('Suzuka calendar page has no days on it');
  const year = calendarYear(cells.map((cell) => cell.month), today);

  const out: MobilitylandDay[] = [];
  for (const cell of cells) {
    const times = [...cell.text.matchAll(/<span class="fcal_time">\s*(\d{1,2}):(\d{2})\s*[〜~]\s*(\d{1,2}):(\d{2})\s*<\/span>/g)];
    if (times.length === 0) continue;
    // The calendar writes "9:30": the hour is padded for the time builder.
    const date = `${year + (cell.month < cells[0].month ? 1 : 0)}-${pad(cell.month)}-${pad(cell.day)}`;
    const first = times[0];
    const last = times[times.length - 1];
    out.push({
      date,
      openingTime: constructDateTime(date, `${pad(Number(first[1]))}:${first[2]}`, timezone),
      closingTime: constructDateTime(date, `${pad(Number(last[3]))}:${last[4]}`, timezone),
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ── Live data ───────────────────────────────────────────────────

/** Whether the park is open, as far as its published hours and the page's own date line can tell. */
export type MobilitylandWindow = 'open' | 'closed';

/**
 * Whether the wait page speaks for now.
 *
 * It does so only inside the park's published hours for today, and only when
 * today is the day the page is dated. Outside the hours the pages say nothing
 * true: Suzuka Circuit Park's page turns to tomorrow the moment the park has
 * closed and reads "within 10" on every row, and Mobility Resort Motegi's keeps
 * the day's bands all night, 30, 45 and 60 among them. The pages carry no time,
 * so a leftover band cannot be told from a live one by what it says, and the
 * size of a band is no sign that a ride is still running.
 *
 * A day the park has not published hours for is closed, and so is a day the
 * calendar does not reach.
 */
export function mobilitylandWindow(dayList: MobilitylandDay[], monthDay: string | null, now: Date, timezone: string): MobilitylandWindow {
  // The park's own day, never the UTC one.
  const today = formatDate(now, timezone);
  if (monthDay !== today.slice(5)) return 'closed';
  const nowMs = now.getTime();
  for (const day of dayList) {
    if (day.date !== today) continue;
    const opening = Date.parse(day.openingTime);
    const closing = Date.parse(day.closingTime);
    if (Number.isFinite(opening) && Number.isFinite(closing) && nowMs >= opening && nowMs <= closing) return 'open';
  }
  return 'closed';
}

/** A name as the park writes it, less its spaces and brackets, so that two of its pages agree. */
function nameKey(name: string): string {
  return name.replace(/[\s\u3000]/g, '').replace(/[（）()]/g, '');
}

/** The Latin name the page's two lists give an attraction, by the Japanese name they give it under. */
function listedNames(page: MobilitylandWaitPage): Map<string, string | null> {
  return new Map([...page.lastEntryEnded, ...page.suspended].map((name) => [nameKey(name.nameJa), name.nameEn]));
}

/** A row that is booked rather than queued: the park says how to book it where another row says how long the ride takes. */
function isBooked(note: string): boolean {
  return /予約/.test(note);
}

/**
 * Live data for one wait page.
 *
 * Inside the hours a row is a ride that is running: its band's limit is the
 * standby wait, and a row that has to be booked instead is a paid queue with no
 * wait, so that nobody reads its "within 0" as a queue of no length. An
 * attraction the page lists as not running is down, and one it lists as no
 * longer admitting is closed. Outside the hours every attraction the page
 * names is closed, whatever it says about it.
 *
 * An attraction the page does not name gets nothing, at any time.
 */
export function mobilitylandLiveData(attractions: MobilitylandAttraction[], page: MobilitylandWaitPage, window: MobilitylandWindow): LiveData[] {
  const out: LiveData[] = [];
  const done = new Set<string>();
  const push = (attraction: MobilitylandAttraction, entry: LiveData) => {
    if (done.has(attraction.id)) return;
    done.add(attraction.id);
    out.push({...entry, id: attraction.id} as LiveData);
  };

  const byRow = new Map(attractions.filter((attraction) => attraction.row !== null).map((attraction) => [attraction.row, attraction]));
  // By the page's link where that tells attractions apart; two of Suzuka's share one page, so those are found by row.
  const links = new Map<string, MobilitylandAttraction[]>();
  for (const attraction of attractions) links.set(attraction.link, [...(links.get(attraction.link) ?? []), attraction]);
  for (const row of page.rows) {
    const byLink = links.get(row.link) ?? [];
    const attraction = byLink.length === 1 ? byLink[0] : byRow.get(row.row);
    if (!attraction) {
      console.warn(`[Mobilityland] Wait page row "${row.nameJa}" (${row.nameEn ?? row.link}) matches no attraction`);
      continue;
    }
    if (window === 'closed') push(attraction, {status: 'CLOSED'} as LiveData);
    else if (isBooked(row.note)) push(attraction, {status: 'OPERATING', queue: {PAID_STANDBY: {waitTime: null}}} as LiveData);
    else if (row.band !== null) push(attraction, {status: 'OPERATING', queue: {STANDBY: {waitTime: row.band}}} as LiveData);
    else push(attraction, {status: 'OPERATING'} as LiveData);
  }

  // The two lists name attractions and do not link them.
  const byName = new Map(attractions.map((attraction) => [nameKey(attraction.nameJa), attraction]));
  for (const name of page.lastEntryEnded) {
    const attraction = byName.get(nameKey(name.nameJa));
    if (attraction) push(attraction, {status: 'CLOSED'} as LiveData);
  }
  for (const name of page.suspended) {
    const attraction = byName.get(nameKey(name.nameJa));
    if (attraction) push(attraction, {status: window === 'closed' ? 'CLOSED' : 'DOWN'} as LiveData);
  }
  return out;
}

/** How long one read of a wait page is kept while its park is open, or about to be. */
const WAIT_PAGE_OPEN_SECONDS = 60;

// ── Shared base class (not registered as a destination) ────────

/** A destination on its own: the base class is not registered. */
abstract class MobilitylandBase extends Destination {
  /** Base address of the site both wait pages are on, no trailing slash. */
  @config apiBase: string = '';
  @config timezone: string = 'Asia/Tokyo';

  /** The park's wait page, under the base address. */
  protected waitPath: string = '';
  protected destinationId: string = '';
  protected parkId: string = '';
  protected parkName: {en: string; ja: string} = {en: '', ja: ''};
  protected latitude: number = 0;
  protected longitude: number = 0;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('MOBILITYLAND');
  }

  getCacheKeyPrefix(): string {
    return `mobilityland:${this.destinationId}`;
  }

  /** A setting a request cannot be made without, or an error that names it. */
  protected requireSetting(value: string, name: string): string {
    if (!value) throw new Error(`${this.parkName.en} requires ${name} to be set`);
    return value;
  }

  // ── HTTP ─────────────────────────────────────────────────────

  @http({cacheSeconds: 60, retries: 1, healthCheckArgs: []})
  async fetchWaitPage(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.requireSetting(this.apiBase, 'MOBILITYLAND_APIBASE').replace(/\/+$/, '')}${this.waitPath}`,
      options: {json: false},
    } as any as HTTPObj;
  }

  /** The park's attractions, as its own pages list them. */
  protected abstract readAttractions(page: MobilitylandWaitPage): Promise<MobilitylandAttraction[]>;

  /** The park's hours for every day it has published them. */
  protected abstract readSchedule(): Promise<MobilitylandDay[]>;

  // ── Cached, parsed data ──────────────────────────────────────

  // Each read rejects when its page does not say what it should, and a
  // rejected @cache call is not stored, so the next run asks again.

  /**
   * The wait page, kept for `keepSeconds`: longer while the park is shut, when
   * every attraction is closed whatever the page says.
   */
  @cache({callback: ({keepSeconds}: {keepSeconds: number}) => keepSeconds})
  async getWaitFeed(): Promise<{page: MobilitylandWaitPage; keepSeconds: number}> {
    const page = parseWaitPage(String(await (await this.fetchWaitPage()).text()));
    // Without the hours the park may be open, so the open rate is used. This
    // must not reject: a rejected read is not stored, and the page would then
    // be asked for again on every run.
    let keepSeconds = WAIT_PAGE_OPEN_SECONDS;
    try {
      keepSeconds = feedKeepSeconds(await this.getSchedule(), new Date(), WAIT_PAGE_OPEN_SECONDS);
    } catch (err) {
      console.warn(`[${this.parkName.en}] No hours to time the wait page by: ${(err as Error).message}`);
    }
    return {page, keepSeconds};
  }

  async getWaitPage(): Promise<MobilitylandWaitPage> {
    return (await this.getWaitFeed()).page;
  }

  @cache({ttlSeconds: 43200})
  async getAttractions(): Promise<MobilitylandAttraction[]> {
    const attractions = await this.readAttractions(await this.getWaitPage());
    const seen = new Set<string>();
    for (const attraction of attractions) {
      if (seen.has(attraction.id)) throw new Error(`${this.parkName.en} lists two attractions with the id ${attraction.id}`);
      seen.add(attraction.id);
    }
    return attractions;
  }

  /**
   * Keyed on the park's own day, because a calendar whose cells carry no year
   * is placed by the day it is read on.
   */
  @cache({ttlSeconds: 43200, key(this: MobilitylandBase) {
    return `getSchedule:${formatDate(new Date(), this.timezone)}`;
  }})
  async getSchedule(): Promise<MobilitylandDay[]> {
    return this.readSchedule();
  }

  // ── Entities ─────────────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: this.destinationId,
      name: this.parkName,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const park: Entity = {
      id: this.parkId,
      name: this.parkName,
      entityType: 'PARK',
      parentId: this.destinationId,
      destinationId: this.destinationId,
      timezone: this.timezone,
      location: {latitude: this.latitude, longitude: this.longitude},
    } as Entity;

    const attractions = (await this.getAttractions()).map((attraction): Entity => ({
      id: attraction.id,
      name: attraction.nameEn === null ? {ja: attraction.nameJa} : {ja: attraction.nameJa, en: attraction.nameEn},
      entityType: 'ATTRACTION',
      attractionType: attraction.attractionType,
      parentId: this.parkId,
      parkId: this.parkId,
      destinationId: this.destinationId,
      timezone: this.timezone,
    } as Entity));

    return [park, ...attractions];
  }

  // ── Live data ────────────────────────────────────────────────

  /**
   * The page speaks for now only inside the published hours (see
   * mobilitylandWindow), so a calendar that cannot be read fails this rather
   * than let the page's bands through unchecked. Nothing is published then,
   * and nothing is kept.
   */
  protected async buildLiveData(): Promise<LiveData[]> {
    const now = new Date();
    const [attractions, page, schedule] = await Promise.all([this.getAttractions(), this.getWaitPage(), this.getSchedule()]);
    return mobilitylandLiveData(attractions, page, mobilitylandWindow(schedule, page.monthDay, now, this.timezone));
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    // The only source of the hours: when it cannot be read this rejects, rather
    // than publish an empty schedule.
    const days = await this.getSchedule();
    // Only the park's own "today" onwards is published.
    const today = formatDate(new Date(), this.timezone);
    const schedule: NonNullable<EntitySchedule['schedule']> = [];
    for (const day of days) {
      if (day.date < today) continue;
      schedule.push({date: day.date, type: ScheduleTypeEnum.OPERATING, openingTime: day.openingTime, closingTime: day.closingTime});
    }
    return [{id: this.parkId, schedule} as EntitySchedule];
  }
}

// ── Parks ──────────────────────────────────────────────────────

/**
 * Mobility Resort Motegi. Its attractions and their fees are on a guide of its
 * own site, and its hours on a calendar published as a file.
 */
@destinationController({category: 'Honda Mobilityland'})
export class MobilityResortMotegi extends MobilitylandBase {
  /** The page of the park's site that lists every attraction with its fee. */
  @config guideUrl: string = '';
  /** The park's hours, as a calendar file. */
  @config calendarUrl: string = '';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('MOBILITYLAND_MOTEGI');
    this.waitPath = '/motegi/attractions/';
    this.destinationId = MOTEGI_ID;
    this.parkId = `${MOTEGI_ID}-park`;
    this.parkName = {en: 'Mobility Resort Motegi', ja: 'モビリティリゾートもてぎ'};
    this.latitude = 36.533611;
    this.longitude = 140.2275;
  }

  @http({cacheSeconds: 43200, retries: 1, healthCheckArgs: []})
  async fetchGuide(): Promise<HTTPObj> {
    return {method: 'GET', url: this.requireSetting(this.guideUrl, 'MOBILITYLAND_MOTEGI_GUIDEURL'), options: {json: false}} as any as HTTPObj;
  }

  @http({cacheSeconds: 86400, retries: 1, healthCheckArgs: []})
  async fetchMotegiCalendar(): Promise<HTTPObj> {
    return {method: 'GET', url: this.requireSetting(this.calendarUrl, 'MOBILITYLAND_MOTEGI_CALENDARURL'), options: {json: false}} as any as HTTPObj;
  }

  protected override async readAttractions(page: MobilitylandWaitPage): Promise<MobilitylandAttraction[]> {
    return motegiAttractions(String(await (await this.fetchGuide()).text()), page);
  }

  protected override async readSchedule(): Promise<MobilitylandDay[]> {
    return motegiHours(String(await (await this.fetchMotegiCalendar()).text()), this.timezone);
  }
}

/**
 * Suzuka Circuit Park, formerly Motopia. Its attractions are a list of its own
 * site, and its hours the calendar on its ticket page.
 */
@destinationController({category: 'Honda Mobilityland'})
export class SuzukaCircuitPark extends MobilitylandBase {
  /** The calendar of the park's ticket page, which carries its hours. The attraction list is read from the same site. */
  @config calendarUrl: string = '';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('MOBILITYLAND_SUZUKA');
    this.waitPath = '/suzuka/norimono/';
    this.destinationId = SUZUKA_ID;
    this.parkId = `${SUZUKA_ID}-park`;
    this.parkName = {en: 'Suzuka Circuit Park', ja: '鈴鹿サーキットパーク'};
    this.latitude = 34.8436092;
    this.longitude = 136.5342313;
  }

  @http({cacheSeconds: 43200, retries: 1, healthCheckArgs: []})
  async fetchSuzukaCalendar(): Promise<HTTPObj> {
    return {method: 'GET', url: this.requireSetting(this.calendarUrl, 'MOBILITYLAND_SUZUKA_CALENDARURL'), options: {json: false}} as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 1, healthCheckArgs: []})
  async fetchAttractionList(): Promise<HTTPObj> {
    const site = this.requireSetting(this.calendarUrl, 'MOBILITYLAND_SUZUKA_CALENDARURL');
    return {method: 'GET', url: new URL('/park/attraction/json/attraction.json', site).toString(), options: {json: true}} as any as HTTPObj;
  }

  protected override async readAttractions(page: MobilitylandWaitPage): Promise<MobilitylandAttraction[]> {
    return suzukaAttractions(await (await this.fetchAttractionList()).json(), page);
  }

  protected override async readSchedule(): Promise<MobilitylandDay[]> {
    return suzukaHours(String(await (await this.fetchSuzukaCalendar()).text()), this.timezone, formatDate(new Date(), this.timezone));
  }
}
