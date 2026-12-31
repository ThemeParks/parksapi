import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {SixFlags} from '../sixflags.js';
import {CacheLib} from '../../../cache.js';
import type {EntitySchedule, LiveData} from '@themeparks/typelib';

/**
 * A park that shuts at short notice changes today's hours on the day itself.
 * On 2026-12-31 the vendor's single-day answers for that date had been
 * rewritten minutes earlier, and Six Flags Magic Mountain's listed it closed
 * the same morning. The hours were cached for a day, so the old ones stayed
 * published until the copy ran out.
 *
 * Only today's single-day answer is asked for more often. These tests pin
 * both halves: the change shows up soon, and the request count stays small.
 */

const KNOTTS = 4;
const BUENA_PARK = {latitude: '33.84', longitude: '-118.00'};

type ParkFixture = {parkId: number; code: string; location: {latitude: string; longitude: string}};
const KNOTTS_PARK: ParkFixture = {parkId: KNOTTS, code: 'KB', location: BUENA_PARK};

type Day = {date: string; isParkClosed: boolean; venues: unknown[]; operatings: unknown[]; shows?: unknown[]};

function day(
  iso: string,
  opts: {closed?: boolean; open?: string; close?: string; haunt?: [string, string]; shows?: unknown[]} = {},
): Day {
  const {closed = false, open = '10:00', close = '18:00', haunt, shows} = opts;
  return {
    date: `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`,
    isParkClosed: closed,
    venues: [],
    operatings: closed ? [] : [
      {operatingTypeId: 24, operatingTypeName: 'Park', items: [{timeFrom: open, timeTo: close}]},
      ...(haunt ? [{operatingTypeId: 25, operatingTypeName: 'Haunt', items: [{timeFrom: haunt[0], timeTo: haunt[1]}]}] : []),
    ],
    ...(shows ? {shows} : {}),
  };
}

/** Every day from `from` to `to` inclusive, open 10:00-18:00. */
function days(from: string, to: string): Day[] {
  const out: Day[] = [];
  for (let d = new Date(`${from}T12:00:00Z`); d <= new Date(`${to}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(day(d.toISOString().slice(0, 10)));
  }
  return out;
}

const toYmd = (mdy: string) => `${mdy.slice(6, 10)}${mdy.slice(0, 2)}${mdy.slice(3, 5)}`;

class Probe extends SixFlags {
  public parks: ParkFixture[] = [KNOTTS_PARK];
  /** The vendor's published calendar, the same for every park unless overridden. */
  public calendar: Day[] = days('2026-08-01', '2026-12-31');
  public calendars: Record<number, Day[]> = {};
  /** The vendor's own "today" (YYYYMMDD); month queries list only later days. */
  public vendorToday = '20260928';
  /** What a month wholly before the vendor's today answers with. */
  public pastMonth: 'lastDay' | 'empty' = 'lastDay';
  /** Query strings that fail, as a network error would. */
  public failing = new Set<string>();
  public requests: string[] = [];

  constructor() {
    // A fallback distinct from the fixture park's real zone, so a silent
    // fallback cannot pass for a correct lookup.
    super({config: {timezone: 'UTC', baseUrl: 'https://vendor.invalid'}});
  }

  override async getParkData(): Promise<any> {
    return this.parks.map(p => ({parkId: p.parkId, code: p.code, name: p.code, waterParks: []}));
  }

  override async getPOI(): Promise<any> {
    // One geolocated ride per park drives each park's timezone lookup.
    return this.parks.map(p => ({
      fimsId: p.parkId === KNOTTS ? 'RIDE-004-00172' : `RIDE-${p.parkId}-00001`,
      name: 'Ride', parkId: p.parkId, venueId: 1, location: p.location,
    }));
  }

  override async getVenueStatus(): Promise<any> {
    return {
      venues: [
        {venueId: 1, details: [{fimsId: 'RIDE-004-00172', status: 'Opened'}]},
        {venueId: 2, details: [
          {fimsId: 'SHOW-004-00010', status: 'Opened'},
          {fimsId: 'SHOW-004-00011', status: 'Opened'},
          {fimsId: 'SHOW-004-00012', status: 'Opened'},
        ]},
      ],
    };
  }

  override async getWaitTimes(): Promise<any> {
    return null;
  }

  /**
   * Stands in for the HTTP layer, below the cached getOperatingHours, so
   * the tests see what reaches the vendor and not what the cache answers.
   */
  override async fetchOperatingHours(parkId: number, date: string): Promise<any> {
    this.requests.push(this.parks.length > 1 ? `${parkId}:${date}` : date);
    if (this.failing.has(date)) throw new Error(`fetch failed for ${date}`);
    const calendar = this.calendars[parkId] ?? this.calendar;
    let dates: Day[];
    if (date.length === 8) {
      dates = calendar.filter(d => toYmd(d.date) === date);
    } else {
      const inMonth = calendar.filter(d => toYmd(d.date).startsWith(date));
      const later = inMonth.filter(d => toYmd(d.date) > this.vendorToday);
      // A month wholly in the past answers with its last day only.
      dates = later.length > 0 ? later : (this.pastMonth === 'lastDay' ? inMonth.slice(-1) : []);
    }
    return {json: async () => ({dates})};
  }

  public schedulesForTest(): Promise<EntitySchedule[]> {
    return this.getSchedules();
  }

  public liveForTest(): Promise<LiveData[]> {
    return this.getLiveData();
  }
}

const HOUR = 3_600_000;
const TODAY = '20260928';
/** 05:00 Pacific on Monday 28 September, before any park opens. */
const EARLY = new Date('2026-09-28T12:00:00Z').getTime();

const todayOf = (schedules: EntitySchedule[]) =>
  schedules[0].schedule.find(e => e.date === '2026-09-28' && e.type === 'OPERATING');
const countOf = (probe: Probe, date: string) => probe.requests.filter(r => r === date).length;
const setToday = (probe: Probe, replacement: Day) => {
  probe.calendar = probe.calendar.map(d => d.date === '09/28/2026' ? replacement : d);
};

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(EARLY);
  CacheLib.clearByClassName('Probe');
  CacheLib.clearByClassName('SixFlags');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a change to today\'s hours on the day itself', () => {
  test('a closure announced in the morning is out of the next schedule', async () => {
    const probe = new Probe();
    expect(todayOf(await probe.schedulesForTest())).toBeDefined();

    setToday(probe, day('2026-09-28', {closed: true}));
    vi.setSystemTime(EARLY + 2 * HOUR);

    expect(todayOf(await probe.schedulesForTest())).toBeUndefined();
  });

  test('changed opening and closing times are in the next schedule', async () => {
    const probe = new Probe();
    await probe.schedulesForTest();

    setToday(probe, day('2026-09-28', {open: '12:00', close: '16:00'}));
    vi.setSystemTime(EARLY + 2 * HOUR);

    const today = todayOf(await probe.schedulesForTest());
    expect(today?.openingTime).toBe('2026-09-28T12:00:00-07:00');
    expect(today?.closingTime).toBe('2026-09-28T16:00:00-07:00');
  });

  test('beats a month answer from yesterday that still lists today open', async () => {
    // 20:00 Pacific on the 27th: the month answer lists the 28th, and is
    // still held the next morning.
    vi.setSystemTime(EARLY - 9 * HOUR);
    const probe = new Probe();
    probe.vendorToday = '20260927';
    expect(todayOf(await probe.schedulesForTest())).toBeDefined();

    probe.vendorToday = TODAY;
    setToday(probe, day('2026-09-28', {closed: true}));
    vi.setSystemTime(EARLY);

    expect(todayOf(await probe.schedulesForTest())).toBeUndefined();
    expect(countOf(probe, '202609')).toBe(1);
  });

  test('the live poll reads the refreshed copy without a request of its own', async () => {
    const probe = new Probe();
    const showsAt = (times: string) => [{extLocationID: 'SHOW-004-00010', items: [{times}]}];
    setToday(probe, day('2026-09-28', {shows: showsAt('02:00 PM')}));
    await probe.schedulesForTest();

    setToday(probe, day('2026-09-28', {shows: showsAt('04:00 PM')}));
    vi.setSystemTime(EARLY + 2 * HOUR);
    await probe.schedulesForTest();
    const asked = countOf(probe, TODAY);
    const live = await probe.liveForTest();

    const show = live.find(l => l.id === 'SHOW-004-00010') as any;
    expect(show.showtimes.map((s: {startTime: string}) => s.startTime)).toEqual(['2026-09-28T16:00:00-07:00']);
    expect(countOf(probe, TODAY)).toBe(asked);
  });
});

describe('a refresh that does not answer is not a closure', () => {
  test('a failed request keeps the hours already held', async () => {
    const probe = new Probe();
    await probe.schedulesForTest();

    probe.failing.add(TODAY);
    for (const hours of [2, 4, 6]) {
      vi.setSystemTime(EARLY + hours * HOUR);
      expect(todayOf(await probe.schedulesForTest())).toBeDefined();
    }
  });

  test('an answer that leaves today out keeps the hours already held', async () => {
    const probe = new Probe();
    await probe.schedulesForTest();

    probe.calendar = probe.calendar.filter(d => d.date !== '09/28/2026');
    vi.setSystemTime(EARLY + 2 * HOUR);

    expect(todayOf(await probe.schedulesForTest())).toBeDefined();
  });

  test('falls back to the month answer when nothing else is held', async () => {
    const probe = new Probe();
    probe.vendorToday = '20260927';
    probe.failing.add(TODAY);

    expect(todayOf(await probe.schedulesForTest())).toBeDefined();
  });

  test('asks again at the next schedule, once per schedule', async () => {
    const probe = new Probe();
    probe.failing.add(TODAY);
    await probe.schedulesForTest();
    expect(countOf(probe, TODAY)).toBe(1);

    probe.failing.clear();
    vi.setSystemTime(EARLY + 2 * HOUR);

    expect(todayOf(await probe.schedulesForTest())).toBeDefined();
    expect(countOf(probe, TODAY)).toBe(2);
  });
});

describe('the request count stays small', () => {
  test('today is asked for at most once an hour, however often schedules are built', async () => {
    const probe = new Probe();
    for (let minutes = 0; minutes < 180; minutes += 10) {
      vi.setSystemTime(EARLY + minutes * 60_000);
      await probe.schedulesForTest();
    }
    expect(countOf(probe, TODAY)).toBe(3);
  });

  test('live polls alone ask for today once, not once an hour', async () => {
    const probe = new Probe();
    for (let hours = 0; hours < 12; hours++) {
      vi.setSystemTime(EARLY + hours * HOUR);
      await probe.liveForTest();
    }
    expect(countOf(probe, TODAY)).toBe(1);
  });

  test('a park-local day of schedules every 2 hours: 12 for today, months and yesterday as before', async () => {
    const midnight = EARLY - 5 * HOUR;
    const probe = new Probe();
    for (let hours = 0; hours < 24; hours += 2) {
      vi.setSystemTime(midnight + hours * HOUR);
      await probe.schedulesForTest();
    }
    const counts = Object.fromEntries([...new Set(probe.requests)].sort().map(r => [r, countOf(probe, r)]));
    expect(counts).toEqual({'202609': 1, '202610': 1, '202611': 1, '20260927': 1, [TODAY]: 12});
  });
});

describe('through the HTTP layer', () => {
  /** Only the park list and coordinates are stubbed; hours go over real HTTP. */
  class HttpProbe extends SixFlags {
    override async getParkData(): Promise<any> {
      return [{parkId: KNOTTS, code: 'KB', name: 'KB', waterParks: []}];
    }

    override async getPOI(): Promise<any> {
      return [{fimsId: 'RIDE-004-00172', name: 'Ride', parkId: KNOTTS, venueId: 1, location: BUENA_PARK}];
    }

    public schedulesForTest(): Promise<EntitySchedule[]> {
      return this.getSchedules();
    }
  }

  test('the response cache does not hand back the morning\'s copy', async () => {
    // The request queue waits on the clock, so it has to move.
    vi.useFakeTimers({toFake: ['Date'], shouldAdvanceTime: true, now: EARLY});
    CacheLib.clearByClassName('HttpProbe');
    let today = day('2026-09-28');
    let asked = 0;
    const server = createServer((req, res) => {
      const isToday = req.url?.endsWith(`date=${TODAY}`);
      if (isToday) asked++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({dates: isToday ? [today] : []}));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const {port} = server.address() as AddressInfo;
      const probe = new HttpProbe({config: {timezone: 'UTC', baseUrl: `http://127.0.0.1:${port}`}});
      expect(todayOf(await probe.schedulesForTest())).toBeDefined();

      today = day('2026-09-28', {closed: true});
      vi.setSystemTime(EARLY + 2 * HOUR);

      expect(todayOf(await probe.schedulesForTest())).toBeUndefined();
      expect(asked).toBe(2);
    } finally {
      server.close();
      CacheLib.clearByClassName('HttpProbe');
    }
  });
});
