/**
 * Shima Spain Village on the Platinum Map feed.
 *
 * The park's own app has no wait module: its map is a page on the digital-map
 * platform that also serves Nagashima Spa Land and Tokyo Joypolis, and the
 * waits are on that platform's feed. Every fixture is the park's or the
 * platform's own answer, read on 2026-12-30:
 *
 *  - the wait feed at 06:55 in Tokyo, 25 minutes before the park opened, and
 *    at 10:40 with it open;
 *  - eight spot records: seven attractions and a restaurant;
 *  - the calendar page for December 2026 and for January 2027.
 *
 * The map files its rides under `attractions`. A ride's record says its status
 * is a waiting time and that it shows no label, so the feed is read the way
 * Nagashima Spa Land's is: a wait is a row of the waiting-time kind that the
 * park is showing, stamped today inside the hours.
 *
 * The hours are on the park's own calendar, which is one page per month. A
 * page's strip names every month the calendar lists and the page that holds
 * each.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {EntitySchedule} from '@themeparks/typelib';

type ScheduleEntry = EntitySchedule['schedule'][number];
import {stopHttpQueue, type HTTPObj} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {
  ShimaSpainVillage,
  platinumRides,
  platinumSpot,
  shimaCalendar,
  shimaCalendarMonth,
  shimaCalendarMonths,
  type PlatinumSpot,
  type PlatinumWaitRow,
} from '../platinummap.js';

const here = dirname(fileURLToPath(import.meta.url));
const text = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');
const json = (name: string) => JSON.parse(text(name));

type Records = Record<string, {id: number; title: string; [key: string]: unknown}>;

/** The wait feed at 06:55 in Tokyo on 2026-12-30, before the park opened. */
const EARLY: PlatinumWaitRow[] = json('shima-before-opening-2026-12-30.json').waitingtime;
/** The wait feed at 10:40 in Tokyo that day, with the park open. */
const DAY: PlatinumWaitRow[] = json('shima-inside-hours-2026-12-30.json').waitingtime;
const RECORDS: Records = json('shima-records-2026-12-30.json').records;
const DECEMBER = text('shima-calendar-2026-12.html');
const JANUARY = text('shima-calendar-2027-01.html');

const TZ = 'Asia/Tokyo';
const API = 'https://map.example.invalid';
const CALENDAR = 'https://park.example.invalid/calendar/index.html';
const SPOTS: PlatinumSpot[] = Object.values(RECORDS).map((record) => platinumSpot({spot: record}, record.id)!);
const RIDES = platinumRides(SPOTS, ['attractions']);
const EARLY_AT = new Date('2026-12-30T06:55:00+09:00');
const DAY_AT = new Date('2026-12-30T10:40:00+09:00');

const byId = (rows: Array<{id: string}>) => new Map(rows.map((row) => [row.id, row]));

afterEach(() => {
  vi.useRealTimers();
  setHttpTransport(null);
  // The cache is keyed by address, so one test's answers must not serve the next.
  CacheLib.clear();
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('Shima Spain Village calendar', () => {
  test('the strip names each month the calendar lists and the page that holds it', () => {
    const months = shimaCalendarMonths(DECEMBER);
    expect(months.size).toBe(13);
    expect(months.get('2026-12')).toBe('1');
    expect(months.get('2027-01')).toBe('11');
    expect(months.get('2027-02')).toBe('12');
    expect(months.get('2027-12')).toBe('22');
  });

  test('a page with no strip names no month', () => {
    expect(shimaCalendarMonths('<html><body>メンテナンス中</body></html>').size).toBe(0);
  });

  test('the page says which month it shows', () => {
    expect(shimaCalendarMonth(DECEMBER)).toBe('2026-12');
    expect(shimaCalendarMonth(JANUARY)).toBe('2027-01');
    expect(shimaCalendarMonth('<html><body>メンテナンス中</body></html>')).toBeNull();
  });

  test('each day with a time is an open day with its hours', () => {
    const december = shimaCalendar(DECEMBER, TZ);
    expect(december).toHaveLength(31);
    expect(december[0]).toEqual({
      date: '2026-12-01',
      type: 'OPERATING',
      openingTime: '2026-12-01T10:00:00+09:00',
      closingTime: '2026-12-01T17:30:00+09:00',
    });
    // The calendar writes "9:30": the hour is padded for the time builder.
    expect(december[29]).toEqual({
      date: '2026-12-30',
      type: 'OPERATING',
      openingTime: '2026-12-30T09:30:00+09:00',
      closingTime: '2026-12-30T17:30:00+09:00',
    });
  });

  test('a day the park is shut (休園) is a day with no hours', () => {
    const january = shimaCalendar(JANUARY, TZ);
    expect(january).toHaveLength(11);
    expect(january[0]).toMatchObject({date: '2027-01-01', openingTime: '2027-01-01T09:30:00+09:00', closingTime: '2027-01-01T17:30:00+09:00'});
    expect(january.map((entry) => entry.date)).not.toContain('2027-01-12');
    expect(january.some((entry) => entry.date === '2027-01-31')).toBe(false);
  });

  test('a page that is not a calendar yields nothing', () => {
    expect(shimaCalendar('<html><body>メンテナンス中</body></html>', TZ)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
const at = (date: Date) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(date);
};

type Pages = {waitingtime?: PlatinumWaitRow[] | Error; records?: Records; calendar?: string | Error; month?: string | Error};

/** The park with each of its requests answered by a kept page, or failed. */
function serve(pages: Pages = {}) {
  const park = new ShimaSpainVillage({config: {apiBase: API, scheduleUrl: CALENDAR}}) as any;
  const page = (body: string | Error | undefined, fallback: string) => async () => {
    const answer = body === undefined ? fallback : body;
    if (answer instanceof Error) throw answer;
    return {text: async () => answer} as any as HTTPObj;
  };
  park.fetchWaitingTime = vi.fn(async () => {
    const feed = pages.waitingtime ?? DAY;
    if (feed instanceof Error) throw feed;
    return {json: async () => feed} as any as HTTPObj;
  });
  const records = pages.records ?? RECORDS;
  park.fetchSpot = vi.fn(async (id: number) => ({json: async () => ({spot: records[String(id)] ?? null})}) as any as HTTPObj);
  // The first calendar page is December 2026, the month of the first fixture; the id 11 is January 2027.
  park.fetchHoursPage = vi.fn(page(pages.calendar, DECEMBER));
  park.fetchCalendarPage = vi.fn(page(pages.month, JANUARY));
  return park;
}

describe('Shima Spain Village', () => {
  test('it is its own destination', async () => {
    const entry = await getDestinationById('shimaspainvillage');
    expect(entry?.name).toBe('Shima Spain Village');
  });

  test('published in Tokyo time at its own pin', async () => {
    const [park] = await new ShimaSpainVillage().getDestinations();
    expect(park).toMatchObject({
      id: 'shimaspainvillage',
      name: 'Shima Spain Village',
      entityType: 'DESTINATION',
      timezone: TZ,
      location: {latitude: 34.361806, longitude: 136.844278},
    });
  });

  test('its map, its ride category, and a row read as at Nagashima Spa Land', () => {
    // Every attraction record says its status is a waiting time and that it shows no label.
    const park = new ShimaSpainVillage() as any;
    expect(park.mapId).toBe(584);
    expect(park.rideCategories).toEqual(['attractions']);
    expect(park.waitDisplay).toBe('kind');
    expect(park.crowdTable).toEqual({});
    expect(park.ridesAtParkPin).toBe(false);
    expect(park.ridesNeedStatus).toBe(false);
    expect(park.staleMinutes).toBe(60);
  });

  test('reads its calendar from its own name first, then the shared address', () => {
    process.env.PLATINUMMAP_APIBASE = 'https://shared.example.invalid';
    expect(new ShimaSpainVillage().apiBase).toBe('https://shared.example.invalid');
    expect(new ShimaSpainVillage().scheduleUrl).toBe('');
    process.env.SHIMASPAINVILLAGE_SCHEDULEURL = CALENDAR;
    expect(new ShimaSpainVillage().scheduleUrl).toBe(CALENDAR);
    for (const key of ['PLATINUMMAP_APIBASE', 'SHIMASPAINVILLAGE_SCHEDULEURL']) delete process.env[key];
  });
});

describe('Shima Spain Village hours', () => {
  test('the calendar as it stands, then next month by the id the strip gives it', async () => {
    at(DAY_AT);
    const park = serve();
    const [parkSchedule, ...others] = await park.getSchedules();
    expect(others).toEqual([]);
    expect(parkSchedule.id).toBe('shimaspainvillagepark');
    // 31 open days of December 2026 and the 11 of January 2027, the month it shuts on the 12th.
    expect(parkSchedule.schedule).toHaveLength(42);
    expect(parkSchedule.schedule[0]).toMatchObject({date: '2026-12-01', openingTime: '2026-12-01T10:00:00+09:00'});
    expect(parkSchedule.schedule[30]).toMatchObject({date: '2026-12-31', openingTime: '2026-12-31T09:30:00+09:00'});
    expect(parkSchedule.schedule[41]).toMatchObject({date: '2027-01-11'});
    // December's page is the one asked for as it stands, so it is not asked for again.
    expect(vi.mocked(park.fetchHoursPage)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(park.fetchCalendarPage).mock.calls).toEqual([['11']]);
  });

  test('a month the strip does not list is not asked for, and yields nothing', async () => {
    at(new Date('2027-12-15T12:00:00+09:00'));
    // The page as it stands then is still the strip's own: it lists to December 2027 and not January 2028.
    const december2027 = JANUARY.replace('class="cale-month">2027年1月', 'class="cale-month">2027年12月');
    expect(december2027).not.toBe(JANUARY);
    const park = serve({month: december2027});
    const [parkSchedule] = await park.getSchedules();
    expect(parkSchedule.schedule).toHaveLength(11);
    expect(parkSchedule.schedule[0]).toMatchObject({date: '2027-12-01'});
    expect(vi.mocked(park.fetchCalendarPage).mock.calls).toEqual([['22']]);
  });

  test('none with no calendar set, and nothing asked', async () => {
    at(DAY_AT);
    const park = new ShimaSpainVillage({config: {apiBase: API}}) as any;
    park.fetchHoursPage = vi.fn(async () => ({text: async () => DECEMBER}) as any);
    expect(await park.getSchedules()).toEqual([]);
    expect(vi.mocked(park.fetchHoursPage)).not.toHaveBeenCalled();
  });

  test('a month that cannot be read yields nothing, and the other month still stands', async () => {
    at(DAY_AT);
    const [parkSchedule] = await serve({month: new Error('calendar down')}).getSchedules();
    expect(parkSchedule.schedule).toHaveLength(31);
    expect(parkSchedule.schedule.every((entry: ScheduleEntry) => entry.date.startsWith('2026-12'))).toBe(true);
  });

  test('a first page that cannot be read yields no hours at all', async () => {
    at(DAY_AT);
    expect(await serve({calendar: new Error('calendar down')}).getSchedules()).toEqual([]);
  });

  test('asks for the feed at its own map and for a month with the id in the query', async () => {
    // The clock stays real here: the HTTP queue paces its requests by it.
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      return new Response('[]');
    });
    const park = new ShimaSpainVillage({config: {apiBase: API, scheduleUrl: CALENDAR}});
    await park.getWaitRows();
    await park.fetchCalendarPage('11');
    expect(urls[0]).toBe(`${API}/map/api/maps/584/waitingtime`);
    expect(urls.filter((url) => url.startsWith(CALENDAR))).toEqual([`${CALENDAR}?id=11`]);
  });
});
