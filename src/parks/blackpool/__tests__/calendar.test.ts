import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';
import {BlackpoolPleasureBeach, parseBpbCalendar, parseBpbTime} from '../blackpoolpleasurebeach.js';

/**
 * The park's opening times page used to carry its calendar inline, as a
 * `wn_dates` script. In 2026 the page changed to load a JSON feed instead, and
 * the old reader answered "script not found" with an empty calendar.
 *
 * Rows are trimmed from the feed. Those marked "made up" are shapes the park
 * has not published so far.
 */
const row = (date: string, opens: unknown, closes: unknown) => ({
  date, opens, closes, prices: {individual_price: 3500}, tickets: [], events: [],
});

const FEED = {
  updatedAt: '2026-12-30T17:57:15+00:00',
  stale: false,
  today: '2026-12-30',
  days: [
    row('2026-12-31', '6:00 pm', '12:30 am'), // made up: New Year's Eve, past midnight and into 2027
    row('2027-02-21', '11:00 am', '4:00 pm'), // the 22nd is closed, so not listed
    row('2027-03-27', '10:00 am', '9:00 pm'), // Twilight Thrills, the day before the clocks go forward
    row('2027-03-28', '10:00 am', '6:00 pm'),
    row('2027-07-03', '10:00 am', '10:00 pm'), // Late Night Riding & Fireworks
    row('2027-10-31', '10:00 am', '9:00 pm'), // the day the clocks go back
  ],
};

const withFeed = (body: unknown) => {
  const park = new BlackpoolPleasureBeach();
  const fetch = vi.spyOn(park, 'fetchCalendar').mockImplementation(async () => ({json: async () => body}) as unknown as HTTPObj);
  return {park, fetch};
};

beforeEach(() => CacheLib.clear());
afterEach(() => vi.restoreAllMocks());

describe('parseBpbTime', () => {
  test.each([
    ['11:00 am', '11:00:00'],
    ['6:30 pm', '18:30:00'],
    ['5:00pm', '17:00:00'],
    ['12:00 am', '00:00:00'],
    ['12:15 pm', '12:15:00'],
    ['17:30', '17:30:00'],
    ['9:05:30', '09:05:30'],
  ])('reads %s', (value, expected) => expect(parseBpbTime(value)).toBe(expected));

  test.each(['', 'Closed', 'TBC', '10:00 am - 5:00 pm', '13:00 pm', '0:30 am', '24:00', '10:75 am', null, undefined, 1000])(
    'refuses %s',
    (value) => expect(parseBpbTime(value)).toBeNull(),
  );
});

describe('parseBpbCalendar', () => {
  test('keeps the date and hours, and drops the ticket text', () => {
    expect(parseBpbCalendar(FEED)[1]).toEqual({date: '2027-02-21', opens: '11:00:00', closes: '16:00:00'});
  });

  test('a day listed with no hours is a closed day', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const days = parseBpbCalendar({days: [row('2027-07-03', '10:00 am', '10:00 pm'), row('2027-07-04', '', '')]});
    expect(days.map((d) => d.date)).toEqual(['2027-07-03']);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a day it cannot read is left out with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const days = parseBpbCalendar({
      days: [
        row('2027-07-03', '10:00 am', '10:00 pm'),
        row('2027-07-04', 'TBC', 'TBC'),
        row('2027-07-05', '12:00 am', '12:00 am'),
        row('2027-13-01', '10:00 am', '5:00 pm'),
        null,
      ],
    });
    expect(days.map((d) => d.date)).toEqual(['2027-07-03']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('left out 4 of 5 calendar days, first: {"date":"2027-07-04","opens":"TBC"');
  });

  test.each([
    ['nothing', null],
    ['a web page', '<html></html>'],
    ['an error message', {code: 'rest_no_route', message: 'No route was found'}],
    ['a list under another name', {dates: FEED.days}],
  ])('%s is an error', (_name, body) => expect(() => parseBpbCalendar(body)).toThrow('no list of days'));

  test.each([
    ['an empty list', []],
    ['rows with other field names', [{open_date: '2027-07-03', time_from: '10:00am', time_to: '5:00pm'}]],
    ['only days without hours', [row('2027-07-03', '', '')]],
  ])('%s is an error, not an empty calendar', (_name, days) => {
    expect(() => parseBpbCalendar({days})).toThrow('no opening hours');
  });
});

describe('getSchedules', () => {
  test('publishes the open days in park time', async () => {
    const [park, ...others] = await withFeed(FEED).park.getSchedules();
    expect(others).toEqual([]);
    expect(park.id).toBe('blackpoolpleasurebeach-park');
    expect(park.schedule).toEqual([
      ['2026-12-31', '2026-12-31T18:00:00+00:00', '2027-01-01T00:30:00+00:00'],
      ['2027-02-21', '2027-02-21T11:00:00+00:00', '2027-02-21T16:00:00+00:00'],
      ['2027-03-27', '2027-03-27T10:00:00+00:00', '2027-03-27T21:00:00+00:00'],
      ['2027-03-28', '2027-03-28T10:00:00+01:00', '2027-03-28T18:00:00+01:00'],
      ['2027-07-03', '2027-07-03T10:00:00+01:00', '2027-07-03T22:00:00+01:00'],
      ['2027-10-31', '2027-10-31T10:00:00+00:00', '2027-10-31T21:00:00+00:00'],
    ].map(([date, openingTime, closingTime]) => ({date, type: 'OPERATING', openingTime, closingTime})));
  });

  test('a feed it cannot read fails, and is asked again next time', async () => {
    const {park, fetch} = withFeed({days: []});
    await expect(park.getSchedules()).rejects.toThrow('no opening hours');
    fetch.mockImplementation(async () => ({json: async () => FEED}) as unknown as HTTPObj);
    expect((await park.getSchedules())[0].schedule).toHaveLength(6);
  });

  test('reads the feed once while the hours are kept', async () => {
    const {park, fetch} = withFeed(FEED);
    await park.getSchedules();
    await park.getSchedules();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
