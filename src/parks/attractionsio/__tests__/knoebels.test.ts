/**
 * Knoebels' opening calendar.
 *
 * The park has no Attractions.io calendar. Its website publishes hours for each
 * part of the resort as JSON. The fixture is that feed as read on 2026-12-30,
 * with 20 days picked out of it and the event listings dropped; nothing in a
 * day is altered.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {CacheLib} from '../../../cache.js';
import {Knoebels, knoebelsCalendar} from '../attractionsiov1.js';

const here = dirname(fileURLToPath(import.meta.url));
const FEED: any = JSON.parse(readFileSync(resolve(here, 'fixtures', 'knoebels-events-feed-2026-12-30.json'), 'utf8'));
const TZ = 'America/New_York';
const FEED_URL = 'https://park.example.invalid/feed';

const feedOf = (hours: unknown) => ({operations: FEED.operations, hours});
const park = (opens: string, closes: string, extra: object = {}) =>
  ({operation: 'park', name: 'Park', text: `${opens} - ${closes}`, status: 'open', opens, closes, link: '', ...extra});

afterEach(() => {
  CacheLib.clear();
  vi.restoreAllMocks();
  setHttpTransport(null);
});

afterAll(() => {
  stopHttpQueue();
});

describe('knoebelsCalendar', () => {
  const {schedule, skipped} = knoebelsCalendar(FEED, TZ);
  const on = (date: string) => schedule.filter((entry) => entry.date === date);

  test('the park\'s open days are published with its hours', () => {
    expect(on('2027-04-24')).toEqual([
      {date: '2027-04-24', type: 'OPERATING', openingTime: '2027-04-24T12:00:00-04:00', closingTime: '2027-04-24T19:00:00-04:00'},
    ]);
    // A school day, which opens and closes earlier.
    expect(on('2027-05-20')).toMatchObject([{openingTime: '2027-05-20T10:00:00-04:00', closingTime: '2027-05-20T18:00:00-04:00'}]);
    expect(schedule.filter((entry) => entry.type === 'OPERATING').map((entry) => entry.date)).toEqual([
      '2027-04-24', '2027-04-25', '2027-05-20', '2027-05-28', '2027-06-19', '2027-07-04', '2027-09-06', '2027-09-26',
      '2027-10-08', '2027-10-09', '2027-10-10', '2027-10-31',
    ]);
    expect(skipped).toEqual([]);
  });

  test('a day the park does not list, and a day only the golf course lists, publish nothing', () => {
    // New Year's Day, the days either side of the opening weekend, the day after Labor Day, the day after Halloween.
    for (const date of ['2027-01-01', '2027-04-23', '2027-04-26', '2027-09-07', '2027-11-01']) {
      expect(FEED.hours[date], date).toBeDefined();
      expect(on(date), date).toEqual([]);
    }
  });

  test('a Hallo-Fun evening is the park open late in the day, with the event named beside it', () => {
    const window = {openingTime: '2027-10-08T18:00:00-04:00', closingTime: '2027-10-08T22:00:00-04:00'};
    expect(on('2027-10-08')).toEqual([
      {date: '2027-10-08', type: 'OPERATING', ...window},
      {date: '2027-10-08', type: 'INFO', description: 'Hallo-Fun', ...window},
    ]);
  });

  test('the winter light display is a ticketed event, not the park open', () => {
    expect(on('2026-12-30')).toEqual([{
      date: '2026-12-30', type: 'TICKETED_EVENT', description: 'Joy Through the Grove',
      openingTime: '2026-12-30T17:30:00-05:00', closingTime: '2026-12-30T21:00:00-05:00',
    }]);
  });

  test('the swimming pool keeps its own hours beside the park\'s', () => {
    expect(on('2027-07-04')).toEqual([
      {date: '2027-07-04', type: 'OPERATING', openingTime: '2027-07-04T12:00:00-04:00', closingTime: '2027-07-04T20:00:00-04:00'},
      {date: '2027-07-04', type: 'INFO', description: 'Crystal Pool', openingTime: '2027-07-04T11:00:00-04:00', closingTime: '2027-07-04T18:00:00-04:00'},
    ]);
  });

  test('closing at or after midnight is on the next day, also across a clock change', () => {
    const entries = knoebelsCalendar(feedOf({
      '2027-07-03': [park('12:00', '00:00')],
      // Clocks go back at 02:00 on 7 November 2027.
      '2027-11-06': [park('18:00', '03:00')],
      '2027-11-07': [park('12:00', '18:00')],
    }), TZ).schedule;
    expect(entries.map((entry) => [entry.openingTime, entry.closingTime])).toEqual([
      ['2027-07-03T12:00:00-04:00', '2027-07-04T00:00:00-04:00'],
      ['2027-11-06T18:00:00-04:00', '2027-11-07T03:00:00-05:00'],
      ['2027-11-07T12:00:00-05:00', '2027-11-07T18:00:00-05:00'],
    ]);
  });

  test('a day listed as closed is not skipped, it is closed', () => {
    expect(knoebelsCalendar(feedOf({'2027-07-04': [park('', '', {text: 'Closed', status: 'closed'})]}), TZ))
      .toEqual({schedule: [], skipped: []});
  });

  test('an open day without two clock times is left out and named, never guessed', () => {
    const result = knoebelsCalendar(feedOf({
      '2027-07-03': [park('12:00', '20:00')],
      '2027-07-04': [park('', '', {text: 'All Day'})],
      '2027-07-05': [park('12:00', '', {text: '12:00 PM - Dusk'})],
      '2027-07-06': [park('12:00', '12:00')],
      '2027-07-07': [park('12:00', '20:00', {status: 'tentative'})],
    }), TZ);
    expect(result.schedule.map((entry) => entry.date)).toEqual(['2027-07-03']);
    expect(result.skipped).toHaveLength(4);
    expect(result.skipped[0]).toBe('2027-07-04 park "All Day" (open)');
  });

  test('a part of the resort not met before is named, not taken for the park', () => {
    const result = knoebelsCalendar(feedOf({'2027-07-04': [park('09:00', '10:00', {operation: 'constructor'})]}), TZ);
    expect(result.schedule).toEqual([]);
    expect(result.skipped).toHaveLength(1);
  });

  test('a season with no open day is a valid, empty calendar', () => {
    expect(knoebelsCalendar(feedOf({'2027-01-01': FEED.hours['2027-01-01']}), TZ).schedule).toEqual([]);
    expect(knoebelsCalendar(feedOf([]), TZ).schedule).toEqual([]);
  });

  test('a feed in another shape throws instead of reading as a closed season', () => {
    for (const feed of [null, [], {}, {hours: FEED.hours}, {operations: {}, hours: FEED.hours}]) {
      expect(() => knoebelsCalendar(feed, TZ)).toThrow(/operations/);
    }
    for (const hours of [undefined, null, 'none', [FEED.hours]]) {
      expect(() => knoebelsCalendar(feedOf(hours), TZ)).toThrow(/hours by date/);
    }
    expect(() => knoebelsCalendar(feedOf({'July 4': []}), TZ)).toThrow(/unreadable day/);
    expect(() => knoebelsCalendar(feedOf({'2027-07-04': 'open'}), TZ)).toThrow(/unreadable day/);
    // Every open day's times reworded at once.
    expect(() => knoebelsCalendar(feedOf({'2027-07-04': [park('12 PM', '8 PM')]}), TZ)).toThrow(/none with readable hours/);
  });
});

describe('Knoebels schedules', () => {
  const destination = () => new Knoebels({config: {calendarURL: FEED_URL}});

  // The clock stays real here: the HTTP queue paces its requests by it.
  test('one request asks for the year ahead and serves later refreshes', async () => {
    const asked: string[] = [];
    setHttpTransport(async (request) => {
      asked.push(request.url);
      return new Response(JSON.stringify(FEED), {status: 200});
    });
    const [first] = await destination().getSchedules();
    expect(first.id).toBe('knoebelspark');
    expect(first.schedule).toEqual(knoebelsCalendar(FEED, TZ).schedule);
    expect(await destination().getSchedules()).toEqual([first]);
    expect(asked).toEqual([`${FEED_URL}?days=365`]);
  }, 30_000);

  test('a feed that cannot be read throws, and is not asked again on the next refresh', async () => {
    const knoebels = destination();
    const fetch = vi.spyOn(knoebels, 'fetchEventsFeed').mockRejectedValue(new Error('HTTP request not OK: 503'));
    await expect(knoebels.getSchedules()).rejects.toThrow(/could not be read: HTTP request not OK: 503/);
    await expect(knoebels.getSchedules()).rejects.toThrow(/503/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('a page in place of the feed throws', async () => {
    const knoebels = destination();
    vi.spyOn(knoebels, 'fetchEventsFeed').mockResolvedValue({json: async () => JSON.parse('<html>')} as any);
    await expect(knoebels.getSchedules()).rejects.toThrow(/could not be read/);
  });

  test('a missing address is an error that names the setting', async () => {
    for (const calendarURL of ['', 'null']) {
      CacheLib.clear();
      await expect(new Knoebels({config: {calendarURL}}).getSchedules()).rejects.toThrow(/KNOEBELS_CALENDARURL/);
    }
  }, 30_000);

  test('days left out are reported once, not on every refresh', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const knoebels = destination();
    vi.spyOn(knoebels, 'fetchEventsFeed').mockResolvedValue({
      json: async () => feedOf({'2027-07-03': [park('12:00', '20:00')], '2027-07-04': [park('', '', {text: 'All Day'})]}),
    } as any);
    await knoebels.getSchedules();
    await knoebels.getSchedules();
    expect(warn.mock.calls.filter(([line]) => String(line).includes('2027-07-04 park'))).toHaveLength(1);
  });
});
