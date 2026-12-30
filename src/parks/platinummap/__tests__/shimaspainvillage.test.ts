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
import {stopHttpQueue} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {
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
