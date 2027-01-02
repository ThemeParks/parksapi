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

  test('at most once an hour from six hours before opening to closing, however often schedules are built', async () => {
    // Starts at 06:00 and closes at 17:00: 11 requests. The next day opens at
    // 09:00, so 03:00, 04:00 and 05:00 add 3.
    expect(await requestsIn(detail(LISTED), 10, (probe) => probe.schedulesForTest())).toBe(14);
  });

  test('live polls alone ask twice a day, as before', async () => {
    expect(await requestsIn(detail(LISTED), 10, (probe) => probe.liveForTest())).toBe(2);
  });

  test('a park out of season asks twice a day, as before', async () => {
    expect(await requestsIn(detail([day('2027-03-06')]), 10, (probe) => probe.schedulesForTest())).toBe(2);
  });
});

describe('when the hours are watched', () => {
  const at = (iso: string) => vi.setSystemTime(new Date(iso));
  /** Builds a schedule at each local time and returns those that asked the operator. */
  const asksAt = async (probe: Probe, times: string[]) => {
    const asked: string[] = [];
    for (const time of times) {
      at(time);
      const before = probe.requests;
      await probe.schedulesForTest();
      if (probe.requests > before) asked.push(time.slice(11, 16));
    }
    return asked;
  };

  test('from six hours before opening until closing, in the park\'s own time', async () => {
    const probe = new Probe(); // listed 10:00 to 17:00
    at('2027-01-01T00:30:00-08:00');
    await probe.schedulesForTest();
    expect(await asksAt(probe, [
      '2027-01-01T03:59:00-08:00', '2027-01-01T04:00:00-08:00', '2027-01-01T10:00:00-08:00',
      '2027-01-01T16:59:00-08:00', '2027-01-01T18:30:00-08:00', '2027-01-01T23:00:00-08:00',
    ])).toEqual(['04:00', '10:00', '16:59']);
  });

  test('a day dropped overnight is out by six hours before opening', async () => {
    const probe = new Probe();
    at('2026-12-31T23:00:00-08:00');
    await probe.schedulesForTest();
    probe.answer = detail(WITHOUT_TODAY);

    at('2027-01-01T03:00:00-08:00');
    expect(datesOf(await probe.schedulesForTest())).toContain(TODAY);
    at('2027-01-01T04:00:00-08:00');
    expect(datesOf(await probe.schedulesForTest())).not.toContain(TODAY);
  });

  test('a dropped day is still watched until it would have closed, and comes back when it is put back', async () => {
    const probe = new Probe();
    await probe.schedulesForTest(); // 06:00
    probe.answer = detail(WITHOUT_TODAY);
    expect(await asksAt(probe, ['2027-01-01T08:00:00-08:00', '2027-01-01T10:00:00-08:00'])).toEqual(['08:00', '10:00']);

    probe.answer = detail(LISTED);
    at('2027-01-01T12:00:00-08:00');
    expect(datesOf(await probe.schedulesForTest())).toContain(TODAY);
  });

  test('a day dropped before its watched time began is watched all the same', async () => {
    const probe = new Probe();
    at('2026-12-31T13:00:00-08:00');
    await probe.schedulesForTest();
    at('2026-12-31T23:30:00-08:00');
    await probe.schedulesForTest();

    // The held copy runs out at 01:00, so the new one never listed the day.
    probe.answer = detail(WITHOUT_TODAY);
    at('2027-01-01T01:30:00-08:00');
    expect(datesOf(await probe.schedulesForTest())).not.toContain(TODAY);

    probe.answer = detail(LISTED);
    at('2027-01-01T06:00:00-08:00');
    expect(datesOf(await probe.schedulesForTest())).toContain(TODAY);
  });

  test('a dropped day is not watched once it would have closed', async () => {
    const probe = new Probe();
    await probe.schedulesForTest();
    probe.answer = detail(WITHOUT_TODAY);
    at('2027-01-01T08:00:00-08:00');
    await probe.schedulesForTest();
    expect(await asksAt(probe, ['2027-01-01T17:00:00-08:00', '2027-01-01T19:30:00-08:00'])).toEqual([]);
  });

  test.each([
    ['dated the next day', '2027-01-02T01:00:00.0000000Z'],
    ['dated the day it opened', '2027-01-01T01:00:00.0000000Z'],
  ])('a close after midnight, %s, is watched until then', async (_name, closes_at) => {
    const probe = new Probe();
    probe.answer = detail([{opens_at: '2027-01-01T18:00:00.0000000Z', closes_at}, day('2027-03-06')]);
    at('2027-01-01T22:00:00-08:00');
    await probe.schedulesForTest();
    expect(await asksAt(probe, ['2027-01-02T00:30:00-08:00', '2027-01-02T01:45:00-08:00'])).toEqual(['00:30']);
  });

  test('a close dated a day late is not watched through the night', async () => {
    const probe = new Probe();
    probe.answer = detail([{...day(TODAY), closes_at: '2027-01-02T17:00:00.0000000Z'}, day('2027-03-06')]);
    at('2027-01-01T16:00:00-08:00');
    await probe.schedulesForTest();
    expect(await asksAt(probe, ['2027-01-01T20:00:00-08:00', '2027-01-02T02:00:00-08:00'])).toEqual([]);
  });

  test('a day with an evening event is watched across both', async () => {
    const probe = new Probe();
    probe.answer = detail([day(TODAY), day(TODAY, '19:00', '23:00'), day('2027-03-06')]);
    at('2027-01-01T03:00:00-08:00');
    await probe.schedulesForTest();
    expect(await asksAt(probe, [
      '2027-01-01T04:30:00-08:00', '2027-01-01T18:00:00-08:00', '2027-01-01T22:30:00-08:00', '2027-01-01T23:45:00-08:00',
    ])).toEqual(['04:30', '18:00', '22:30']);
  });

  test('a day off between open days is not watched', async () => {
    const probe = new Probe();
    probe.answer = detail([day('2026-12-31'), day('2027-01-02')]);
    at('2027-01-01T05:00:00-08:00');
    await probe.schedulesForTest();
    expect(await asksAt(probe, ['2027-01-01T07:00:00-08:00', '2027-01-01T12:00:00-08:00', '2027-01-01T16:00:00-08:00'])).toEqual([]);
  });

  test('each park of a resort keeps its own hours', async () => {
    const asked: string[] = [];
    class Two extends Probe {
      constructor() { super(); this.resortIds = ['early', 'late']; }
      override async fetchParkDetail(parkId?: string): Promise<any> {
        asked.push(parkId!);
        const hours = parkId === 'early' ? day(TODAY, '08:00', '12:00') : day(TODAY, '18:00', '22:00');
        return {json: async () => ({...detail([hours, day('2027-03-06')]), Id: parkId})};
      }
    }
    CacheLib.clearByClassName('Two');
    const probe = new Two();
    at('2027-01-01T01:00:00-08:00');
    await probe.schedulesForTest();
    asked.length = 0;
    at('2027-01-01T09:00:00-08:00');
    await probe.schedulesForTest();
    expect(asked.splice(0)).toEqual(['early']);
    at('2027-01-01T12:30:00-08:00');
    await probe.schedulesForTest();
    expect(asked).toEqual(['late']);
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
