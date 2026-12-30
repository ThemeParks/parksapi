/**
 * Tests which calendar months are fetched to build the schedule.
 *
 * `getpoiinfo` returns one month at a time, plus the first days of the next
 * month. Adding 30 days at a time skipped a month on some dates, such as
 * 1 January. Fetch methods are stubbed, so nothing hits the API.
 */

import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {Efteling} from '../efteling.js';
import {shiftDateString} from '../../../datetime.js';

const HOURS = [{Open: '10:00', Close: '18:00'}];

/** One month as `getpoiinfo` returns it: all its days, plus six of the next month. */
function monthWithOverrun(year: number, month: number) {
  const first = `${year}-${String(month).padStart(2, '0')}-01`;
  const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({length: length + 6}, (_, i) => ({
    Date: shiftDateString(first, i),
    OpeningHours: HOURS,
  }));
}

async function build(now: string): Promise<{months: string[]; dates: string[]}> {
  vi.setSystemTime(new Date(now));
  const park = new Efteling();
  const months: string[] = [];
  vi.spyOn(park, 'getCalendar').mockImplementation(async (year, month) => {
    months.push(`${year}-${month}`);
    return monthWithOverrun(year, month);
  });
  vi.spyOn(park, 'getResortOpeningTime').mockResolvedValue(null);
  const [{schedule}] = await (park as any).buildSchedules();
  return {months, dates: schedule.map((s: any) => s.date)};
}

describe('Efteling calendar months', () => {
  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test.each([
    ['2026-12-01T11:00:00Z', ['2026-12', '2027-1', '2027-2', '2027-3']],
    ['2026-12-02T11:00:00Z', ['2026-12', '2027-1', '2027-2', '2027-3']],
    ['2026-12-23T11:00:00Z', ['2026-12', '2027-1', '2027-2', '2027-3']],
    ['2026-12-31T11:00:00Z', ['2026-12', '2027-1', '2027-2', '2027-3']],
    ['2027-01-01T11:00:00Z', ['2027-1', '2027-2', '2027-3', '2027-4']],
    ['2027-10-31T11:00:00Z', ['2027-10', '2027-11', '2027-12', '2028-1']],
  ])('on %s fetches %j', async (now, expected) => {
    expect((await build(now)).months).toEqual(expected);
  });

  test('uses the current month in the park timezone, not in UTC', async () => {
    // 00:30 on 1 January in the Netherlands.
    const {months} = await build('2026-12-31T23:30:00Z');
    expect(months[0]).toBe('2027-1');
  });

  test('lists every date once, without a gap', async () => {
    const {dates} = await build('2027-01-01T11:00:00Z');
    const days = 31 + 28 + 31 + 30 + 6;
    expect(dates).toEqual(Array.from({length: days}, (_, i) => shiftDateString('2027-01-01', i)));
  });
});
