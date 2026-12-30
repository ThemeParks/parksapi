/**
 * Tests for the early access hours of hotel guests.
 *
 * `extraaccesstime` returns the opening time for hotel guests per day. The time
 * between that and the regular opening is published as EXTRA_HOURS. Fetch
 * methods are stubbed, so nothing hits the API.
 */

import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {Efteling, EXTRA_ACCESS_DAYS} from '../efteling.js';
import {shiftDateString} from '../../../datetime.js';
import {setHttpTransport} from '../../../httpProxy.js';

const TODAY = '2026-12-23';

type Hours = Array<{Open: string; Close: string}>;

/** Park with stubbed data. `asked` lists the dates requested from `extraaccesstime`. */
function stubbedPark(
  days: Record<string, Hours>,
  resortOpening: (date: string) => string | null,
): {park: Efteling; asked: string[]} {
  const park = new Efteling();
  const asked: string[] = [];
  vi.spyOn(park, 'getCalendar').mockImplementation(async (year, month) => {
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    return Object.entries(days)
      .filter(([date]) => date.startsWith(prefix))
      .map(([Date, OpeningHours]) => ({Date, OpeningHours}));
  });
  vi.spyOn(park, 'getResortOpeningTime').mockImplementation(async (date) => {
    asked.push(date);
    return resortOpening(date);
  });
  return {park, asked};
}

async function scheduleOf(park: Efteling): Promise<any[]> {
  return (await (park as any).buildSchedules())[0].schedule;
}

const REGULAR: Hours = [{Open: '10:00', Close: '20:00'}];

describe('Efteling extra access time', () => {
  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(`${TODAY}T11:00:00Z`));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('publishes the gap before the regular opening as EXTRA_HOURS', async () => {
    const {park} = stubbedPark({'2026-12-24': REGULAR}, () => '2026-12-24T09:30:00+01:00');

    expect(await scheduleOf(park)).toEqual([
      {
        date: '2026-12-24',
        type: 'OPERATING',
        description: undefined,
        openingTime: '2026-12-24T10:00:00+01:00',
        closingTime: '2026-12-24T20:00:00+01:00',
      },
      {
        date: '2026-12-24',
        type: 'EXTRA_HOURS',
        description: 'Extra Access Time',
        openingTime: '2026-12-24T09:30:00+01:00',
        closingTime: '2026-12-24T10:00:00+01:00',
      },
    ]);
  });

  test('uses the first opening on a day with evening hours', async () => {
    const {park, asked} = stubbedPark(
      {'2026-12-24': [{Open: '19:00', Close: '23:00'}, {Open: '10:00', Close: '18:00'}]},
      () => '2026-12-24T09:30:00+01:00',
    );

    const schedule = await scheduleOf(park);
    expect(schedule.map((s) => s.type)).toEqual(['OPERATING', 'EXTRA_HOURS', 'INFO']);
    expect(schedule[1].closingTime).toBe('2026-12-24T10:00:00+01:00');
    expect(asked).toEqual(['2026-12-24']);
  });

  test.each([
    ['the same opening time', '2026-12-24T10:00:00+01:00'],
    ['a later opening time', '2026-12-24T10:30:00+01:00'],
    ['a time on another day', '2026-12-23T09:30:00+01:00'],
    ['no opening time', null],
    ['an unparseable time', 'closed'],
  ])('publishes only the regular hours for %s', async (_, resortOpening) => {
    const {park} = stubbedPark({'2026-12-24': REGULAR}, () => resortOpening);

    expect((await scheduleOf(park)).map((s) => s.type)).toEqual(['OPERATING']);
  });

  test.each([
    ['the day before summer time starts', '2027-03-27', '+01:00', '2027-03-27T09:30:00+01:00'],
    ['the day summer time starts', '2027-03-28', '+02:00', '2027-03-28T09:30:00+02:00'],
    ['the day summer time ends', '2027-10-31', '+01:00', '2027-10-31T09:30:00+01:00'],
    ['a time given in UTC', '2027-03-28', '+02:00', '2027-03-28T07:30:00Z'],
  ])('keeps the park-local offset on %s', async (_, date, offset, resortOpening) => {
    vi.setSystemTime(new Date(`${shiftDateString(date, -10)}T11:00:00Z`));
    const {park} = stubbedPark({[date]: REGULAR}, () => resortOpening);

    const schedule = await scheduleOf(park);
    expect(schedule[0].openingTime).toBe(`${date}T10:00:00${offset}`);
    expect(schedule[1]).toMatchObject({
      type: 'EXTRA_HOURS',
      openingTime: `${date}T09:30:00${offset}`,
      closingTime: `${date}T10:00:00${offset}`,
    });
  });

  test('only fetches open days within the next 60 days', async () => {
    const last = shiftDateString(TODAY, EXTRA_ACCESS_DAYS - 1);
    const {park, asked} = stubbedPark(
      {
        [shiftDateString(TODAY, -1)]: REGULAR,
        [TODAY]: REGULAR,
        [shiftDateString(TODAY, 1)]: [],
        [last]: REGULAR,
        [shiftDateString(last, 1)]: REGULAR,
      },
      () => null,
    );

    expect((await scheduleOf(park)).filter((s) => s.type === 'OPERATING')).toHaveLength(4);
    expect(asked).toEqual([TODAY, last]);
  });

  test('publishes a day once when two monthly calendars both list it', async () => {
    const {park, asked} = stubbedPark({}, (date) => `${date}T09:30:00+01:00`);
    // December's calendar also contains the first days of January.
    vi.spyOn(park, 'getCalendar').mockImplementation(async (_, month) =>
      month === 12 || month === 1 ? [{Date: '2027-01-02', OpeningHours: REGULAR}] : [],
    );

    expect((await scheduleOf(park)).map((s) => s.type)).toEqual(['OPERATING', 'EXTRA_HOURS']);
    expect(asked).toEqual(['2027-01-02']);
  });

  test('a failed request only affects that day', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const {park} = stubbedPark({'2026-12-24': REGULAR, '2026-12-25': REGULAR}, (date) => {
      if (date === '2026-12-24') throw new Error('HTTP 500');
      return `${date}T09:30:00+01:00`;
    });

    expect((await scheduleOf(park)).map((s) => `${s.date} ${s.type}`)).toEqual([
      '2026-12-24 OPERATING',
      '2026-12-25 OPERATING',
      '2026-12-25 EXTRA_HOURS',
    ]);
  });

  test('stops fetching after three failures and keeps the regular hours', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const days = Object.fromEntries(
      Array.from({length: 6}, (_, i) => [shiftDateString(TODAY, i), REGULAR]),
    );
    const {park, asked} = stubbedPark(days, () => {
      throw new Error('HTTP 500');
    });

    expect((await scheduleOf(park)).map((s) => s.type)).toEqual(Array(6).fill('OPERATING'));
    expect(asked).toHaveLength(3);
  });

  test('requests the date without dashes', async () => {
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      return new Response('{}', {status: 200, headers: {'content-type': 'application/json'}});
    });
    try {
      await new Efteling().fetchExtraAccessTime('2026-12-24');
    } finally {
      setHttpTransport(null);
    }
    expect(urls).toEqual(['https://api.efteling.com/app/wis/extraaccesstime?date=20261224']);
  });
});
