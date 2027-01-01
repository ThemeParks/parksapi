import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {SeaworldDestination, SeaworldSanDiego} from '../seaworld.js';
import {CacheLib} from '../../../cache.js';
import type {EntitySchedule, LiveData} from '@themeparks/typelib';

/**
 * SeaWorld San Diego did not open on 2027-01-01. The operator dropped the day
 * from the hours that day, but the park detail was held for 12 hours, twice
 * over, so the old hours stayed published after the gates should have opened.
 *
 * These tests pin both halves of the fix: a dropped day is out of the next
 * schedule, and the request count stays small.
 */

const PARK = '4325312F-FDF1-41FF-ABF4-361A4FF03443';
const HOUR = 3_600_000;
/** 06:00 Pacific on 1 January, four hours before the listed opening. */
const EARLY = new Date('2027-01-01T14:00:00Z').getTime();
const TODAY = '2027-01-01';

type Hours = {opens_at: string; closes_at: string};
const day = (date: string, open = '10:00', close = '17:00'): Hours => ({
  opens_at: `${date}T${open}:00.0000000Z`, closes_at: `${date}T${close}:00.0000000Z`,
});
/** The days the operator listed around the closure. */
const LISTED = [day(TODAY), day('2027-01-02', '09:00', '21:00'), day('2027-01-03', '09:00', '21:00'), day('2027-06-01')];
const WITHOUT_TODAY = LISTED.slice(1);

const detail = (open_hours: unknown): any => ({
  Id: PARK, park_Name: 'SeaWorld San Diego', TimeZone: 'America/Los_Angeles',
  POIs: {Rides: [{Id: 'ride', Name: 'Manta', Type: 'Rides'}]}, open_hours,
});

/** One park whose answers a test can change. Counts what reaches the operator. */
class Probe extends SeaworldDestination {
  public answer: any = detail(LISTED);
  public failing = false;
  public requests = 0;

  constructor() {
    super();
    this.destinationId = 'seaworldprobe';
    this.timezone = 'America/Los_Angeles';
    this.resortIds = [PARK];
  }

  /** Below the held copy, so the tests see requests and not cached answers. */
  override async fetchParkDetail(): Promise<any> {
    this.requests++;
    if (this.failing) throw new Error('fetch failed');
    const body = JSON.stringify(this.answer);
    return {json: async () => JSON.parse(body)};
  }

  /** The ride reports nothing, so the park's hours decide its status. */
  override async getAvailability(): Promise<any> {
    return {WaitTimes: [{Id: 'ride', Minutes: -1, Status: '', LastUpDateTime: '2027-01-01T18:00:00.1Z'}], ShowTimes: []};
  }

  public schedulesForTest(): Promise<EntitySchedule[]> { return this.getSchedules(); }
  public liveForTest(): Promise<LiveData[]> { return this.getLiveData(); }
}

const datesOf = (schedules: EntitySchedule[]) => schedules[0]?.schedule.map(({date}) => date);

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(EARLY);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  CacheLib.clearByClassName('Probe');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a change to the hours on the day itself', () => {
  test('a dropped day is out of the next schedule, and later days stay', async () => {
    const probe = new Probe();
    expect(datesOf(await probe.schedulesForTest())).toContain(TODAY);

    probe.answer = detail(WITHOUT_TODAY);
    vi.setSystemTime(EARLY + 2 * HOUR);

    expect(datesOf(await probe.schedulesForTest())).toEqual(['2027-01-02', '2027-01-03', '2027-06-01']);
  });

  test('changed times are in the next schedule', async () => {
    const probe = new Probe();
    await probe.schedulesForTest();

    probe.answer = detail([day(TODAY, '12:00', '16:00'), ...WITHOUT_TODAY]);
    vi.setSystemTime(EARLY + 2 * HOUR);

    const today = (await probe.schedulesForTest())[0].schedule.find(({date}) => date === TODAY);
    expect(today).toMatchObject({openingTime: '2027-01-01T12:00:00-08:00', closingTime: '2027-01-01T16:00:00-08:00'});
  });

  test('the live poll reads the newer copy without a request of its own', async () => {
    const probe = new Probe();
    await probe.schedulesForTest();
    vi.setSystemTime(EARLY + 5 * HOUR); // 11:00, within the listed hours
    await probe.schedulesForTest();
    expect((await probe.liveForTest()).find(({id}) => id === 'ride')?.status).toBe('OPERATING');

    probe.answer = detail(WITHOUT_TODAY);
    vi.setSystemTime(EARLY + 6.5 * HOUR);
    await probe.schedulesForTest();
    const asked = probe.requests;

    expect((await probe.liveForTest()).find(({id}) => id === 'ride')?.status).toBe('CLOSED');
    expect(probe.requests).toBe(asked);
  });
});

describe('an answer that says nothing about the hours is not a closure', () => {
  const unusable: [string, any][] = [
    ['no hours', detail([])],
    ['null hours', detail(null)],
    ['an empty object', {}],
    ['null', null],
    ['only past days', detail([day('2026-12-30'), day('2026-12-31')])],
    ['hours but no attractions', {...detail(WITHOUT_TODAY), POIs: undefined}],
  ];
  test.each(unusable)('%s keeps the hours already held', async (_name, answer) => {
    const probe = new Probe();
    const before = await probe.schedulesForTest();

    probe.answer = answer;
    vi.setSystemTime(EARLY + 2 * HOUR);

    expect(await probe.schedulesForTest()).toEqual(before);
    expect(probe.requests).toBe(2);
  });

  test('a failed request keeps them too, and the next schedule asks again', async () => {
    const probe = new Probe();
    const before = await probe.schedulesForTest();

    probe.failing = true;
    for (const hours of [2, 4, 6]) {
      vi.setSystemTime(EARLY + hours * HOUR);
      expect(await probe.schedulesForTest()).toEqual(before);
    }

    probe.failing = false;
    probe.answer = detail(WITHOUT_TODAY);
    vi.setSystemTime(EARLY + 6 * HOUR + 60_000);
    expect(datesOf(await probe.schedulesForTest())).not.toContain(TODAY);
  });

  test('with nothing held, a failure is an error and not an empty schedule', async () => {
    const probe = new Probe();
    probe.failing = true;
    await expect(probe.schedulesForTest()).rejects.toThrow('fetch failed');
  });
});

describe('the request count stays small', () => {
  const requestsIn = async (answer: any, minutesApart: number, run: (probe: Probe) => Promise<unknown>) => {
    const probe = new Probe();
    probe.answer = answer;
    for (let minutes = 0; minutes < 24 * 60; minutes += minutesApart) {
      vi.setSystemTime(EARLY + minutes * 60_000);
      await run(probe);
    }
    return probe.requests;
  };

  test('at most once an hour, however often schedules are built', async () => {
    expect(await requestsIn(detail(LISTED), 10, (probe) => probe.schedulesForTest())).toBe(24);
  });

  test('live polls alone ask twice a day, as before', async () => {
    expect(await requestsIn(detail(LISTED), 10, (probe) => probe.liveForTest())).toBe(2);
  });

  test('a park out of season asks twice a day, as before', async () => {
    expect(await requestsIn(detail([day('2027-03-06')]), 10, (probe) => probe.schedulesForTest())).toBe(2);
  });
});

test('through the HTTP layer, the response cache does not hand back the morning\'s copy', async () => {
  // The request queue waits on the clock, so it has to move.
  vi.useFakeTimers({toFake: ['Date'], shouldAdvanceTime: true, now: EARLY});
  CacheLib.clearByClassName('SeaworldSanDiego');
  let answer = detail(LISTED);
  let asked = 0;
  const server = createServer((_req, res) => {
    asked++;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const {port} = server.address() as AddressInfo;
    const park = new SeaworldSanDiego();
    park.baseURL = `http://127.0.0.1:${port}/`;
    expect(datesOf(await park.getSchedules())).toContain(TODAY);

    answer = detail(WITHOUT_TODAY);
    vi.setSystemTime(EARLY + 2 * HOUR);

    expect(datesOf(await park.getSchedules())).not.toContain(TODAY);
    expect(asked).toBe(2);
  } finally {
    server.close();
    CacheLib.clearByClassName('SeaworldSanDiego');
  }
});
