/**
 * Parks and Resorts queue feed: what a row may publish, and when.
 *
 * The fixtures under ./fixtures are trimmed from real responses taken on a
 * day the park was shut (4 December 2026, next open day 5 December). On that
 * day every row reads state 1 and still carries a wait string and a numeric
 * wait, which is the case a naive mapping gets wrong.
 *
 * No response from an open day has been captured yet. The open-day rows in
 * this file are CONSTRUCTED from the closed-day shape and from the states the
 * park's own site handles (0 open, 1 not operating, 2 stoppage). They pin the
 * decision logic; they are not evidence of what the feed sends while open.
 */
import {describe, test, expect, beforeAll, afterAll, afterEach, vi} from 'vitest';
import {createServer, IncomingMessage, ServerResponse} from 'http';
import {AddressInfo} from 'net';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  GronaLund,
  PRQueueRow,
  prAttractionSchedule,
  prDecideLive,
  prInsidePublicWindow,
  prLocalDateTime,
  prParkSchedule,
  prPublicWindows,
  prQueueKeepSeconds,
  prStampedToday,
  prWaitMinutes,
  prWallClock,
} from '../parksandresorts.js';
import {CacheLib} from '../../../cache.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

const closedDayQueue: PRQueueRow[] = fixture('queueTimes.closedDay.json');
const attractionSchedule = fixture('attractionSchedule.json');
const openingHours = fixture('openingHours.json');

const TZ = 'Europe/Stockholm';

/** A ride's day as the feed publishes it: staff margins around one public window. */
const today5Dec = {
  date: '2026-12-05',
  operatingTimes: [
    {opensOn: '2026-12-05T09:45:00', closesOn: '2026-12-05T10:00:00', operatingTimeType: 'RelativeTime', operatingPeriodType: 'Ordinary', isOpenToPublic: false},
    {opensOn: '2026-12-05T10:00:00', closesOn: '2026-12-05T16:00:00', operatingTimeType: 'Ordinary', operatingPeriodType: 'Ordinary', isOpenToPublic: true},
    {opensOn: '2026-12-05T16:00:00', closesOn: '2026-12-05T16:15:00', operatingTimeType: 'RelativeTime', operatingPeriodType: 'Ordinary', isOpenToPublic: false},
  ],
};

/** CONSTRUCTED open-day row (see file header). */
function row(overrides: Partial<PRQueueRow>): PRQueueRow {
  return {
    attractionId: 48,
    queueTime: 15,
    queueTimeText: '10-20',
    info: '',
    lastUpdated: '2026-12-05T12:30:00',
    state: 0,
    stoppageReason: null,
    stoppage: null,
    schedule: {attractionId: 48, attractionName: 'Nyckelpigan', today: today5Dec, nextOpeningDay: null, seasonSchedule: [today5Dec]},
    ...overrides,
  };
}

const NOON = '2026-12-05T12:31:00';

describe('prLocalDateTime / prWallClock', () => {
  test('keeps an offset-less stamp as a sortable string', () => {
    expect(prLocalDateTime('2026-11-29T09:45:04')).toBe('2026-11-29T09:45:04');
    expect(prLocalDateTime('2026-11-29T09:45')).toBe('2026-11-29T09:45:00');
    expect(prLocalDateTime('2026-11-29T09:45:04.123')).toBe('2026-11-29T09:45:04');
  });

  test('rejects anything that is not a timestamp', () => {
    for (const bad of [null, undefined, '', '09:45', 20261129, {}, '2026-11-29']) {
      expect(prLocalDateTime(bad)).toBeNull();
    }
  });

  test('wall clock is the park day, not the UTC day', () => {
    // 23:30 UTC on the 4th is 00:30 on the 5th in Stockholm (winter, +01:00).
    expect(prWallClock(new Date('2026-12-04T23:30:00Z'), TZ)).toBe('2026-12-05T00:30:00');
    // Summer time, +02:00.
    expect(prWallClock(new Date('2026-07-01T22:15:00Z'), TZ)).toBe('2026-07-02T00:15:00');
  });
});

describe('prPublicWindows', () => {
  test('drops the staff margins and keeps the public window', () => {
    expect(prPublicWindows(today5Dec)).toEqual([{from: '2026-12-05T10:00:00', to: '2026-12-05T16:00:00'}]);
  });

  test('no day, no windows', () => {
    expect(prPublicWindows(null)).toEqual([]);
    expect(prPublicWindows({date: '2026-12-05', operatingTimes: null})).toEqual([]);
  });

  test('a window with a missing or inverted bound is dropped', () => {
    expect(prPublicWindows({operatingTimes: [
      {opensOn: null, closesOn: '2026-12-05T16:00:00', isOpenToPublic: true},
      {opensOn: '2026-12-05T16:00:00', closesOn: '2026-12-05T10:00:00', isOpenToPublic: true},
    ]})).toEqual([]);
  });
});

describe('prWaitMinutes', () => {
  test('publishes the top of the range the park shows its guests', () => {
    // The feed's number is the bottom of that range.
    expect(prWaitMinutes({queueTime: 0, queueTimeText: '0-10'})).toBe(10);
    expect(prWaitMinutes({queueTime: 10, queueTimeText: '10-20'})).toBe(20);
    expect(prWaitMinutes({queueTime: 0, queueTimeText: '0-14'})).toBe(14);
  });

  test('the range is a reading of its own, with or without the number', () => {
    expect(prWaitMinutes({queueTime: null, queueTimeText: '20-30'})).toBe(30);
    expect(prWaitMinutes({queueTimeText: '20-30'})).toBe(30);
  });

  test('without a range, reads the numeric wait', () => {
    expect(prWaitMinutes({queueTime: 0})).toBe(0);
    expect(prWaitMinutes({queueTime: 25})).toBe(25);
    expect(prWaitMinutes({queueTime: '25'})).toBe(25);
    expect(prWaitMinutes({queueTime: 12.6})).toBe(13);
  });

  test('a text that is not a usable range is not used', () => {
    expect(prWaitMinutes({queueTime: 25, queueTimeText: '25 min'})).toBe(25);
    expect(prWaitMinutes({queueTime: 25, queueTimeText: '10-'})).toBe(25);
    expect(prWaitMinutes({queueTime: 25, queueTimeText: '20-10'})).toBe(25);
    expect(prWaitMinutes({queueTime: null, queueTimeText: '10-x'})).toBeUndefined();
  });

  test('an empty, missing, negative or non-numeric wait is no wait, never zero', () => {
    for (const bad of ['', null, undefined, -1, 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(prWaitMinutes({queueTime: bad as any})).toBeUndefined();
    }
  });
});

describe('prDecideLive: closed-day capture', () => {
  // Park wall clock when the capture was taken.
  const captured = '2026-12-04T14:12:00';

  test('the capture is the shape the test is about: all state 1, all with a wait string', () => {
    expect(closedDayQueue.length).toBeGreaterThan(5);
    for (const r of closedDayQueue) {
      expect(r.state).toBe(1);
      expect(r.queueTimeText).toMatch(/^0-1[04]$/);
      expect(r.queueTime).toBe(0);
    }
  });

  test('every row is CLOSED with no wait, at capture time and during the next open day', () => {
    for (const clock of [captured, NOON]) {
      for (const r of closedDayQueue) {
        expect(prDecideLive(r, clock)).toEqual({status: 'CLOSED'});
      }
    }
  });
});

describe('prDecideLive: state 0 (open)', () => {
  test('stamped today, inside its window: OPERATING with the top of the range', () => {
    expect(prDecideLive(row({}), NOON)).toEqual({status: 'OPERATING', waitTime: 20});
  });

  test('stamped today with no range text: OPERATING with the numeric wait', () => {
    expect(prDecideLive(row({queueTime: 15, queueTimeText: null}), NOON)).toEqual({status: 'OPERATING', waitTime: 15});
  });

  test('stamped today at the bottom of its range: the top is published, not zero', () => {
    expect(prDecideLive(row({queueTime: 0, queueTimeText: '0-10'}), NOON)).toEqual({status: 'OPERATING', waitTime: 10});
  });

  test('stamped today but outside any window (early opening, private hire): still OPERATING', () => {
    // The live reading wins over the calendar.
    const r = row({lastUpdated: '2026-12-05T18:05:00'});
    expect(prDecideLive(r, '2026-12-05T18:06:00')).toEqual({status: 'OPERATING', waitTime: 20});
    const noSchedule = row({schedule: null});
    expect(prDecideLive(noSchedule, NOON)).toEqual({status: 'OPERATING', waitTime: 20});
  });

  test('stale stamp, inside its window: OPERATING, but the old wait is not published', () => {
    const r = row({lastUpdated: '2026-11-29T15:58:40'});
    expect(prDecideLive(r, NOON)).toEqual({status: 'OPERATING'});
  });

  test('no stamp, inside its window: OPERATING without a wait', () => {
    expect(prDecideLive(row({lastUpdated: null}), NOON)).toEqual({status: 'OPERATING'});
  });

  test('stale stamp, before the window opens on an open day: CLOSED', () => {
    // A leftover "open" must not publish from midnight just because the
    // attraction has hours later today.
    const r = row({lastUpdated: '2026-11-29T15:58:40'});
    expect(prDecideLive(r, '2026-12-05T00:05:00')).toEqual({status: 'CLOSED'});
    expect(prDecideLive(r, '2026-12-05T09:59:59')).toEqual({status: 'CLOSED'});
    expect(prDecideLive(r, '2026-12-05T10:00:00')).toEqual({status: 'OPERATING'});
  });

  test('stale stamp, after the window closes: CLOSED (window end is exclusive)', () => {
    const r = row({lastUpdated: '2026-12-04T15:58:40'});
    expect(prDecideLive(r, '2026-12-05T15:59:59')).toEqual({status: 'OPERATING'});
    expect(prDecideLive(r, '2026-12-05T16:00:00')).toEqual({status: 'CLOSED'});
  });

  test('the staff margin is not a public window', () => {
    const r = row({lastUpdated: '2026-11-29T15:58:40'});
    expect(prDecideLive(r, '2026-12-05T09:50:00')).toEqual({status: 'CLOSED'});
  });

  test('out-of-season leftover: state 0, no stamp, no hours today: CLOSED', () => {
    // Shape seen on a sister park of the same API, months before its season:
    // {"state":0,"queueTime":0,"queueTimeText":"0-10","lastUpdated":null}
    // with no schedule for today.
    const leftover: PRQueueRow = {
      attractionId: 508, queueTime: 0, queueTimeText: '0-10', info: '', lastUpdated: null, state: 0,
      stoppageReason: null, stoppage: null,
      schedule: {attractionId: 508, attractionName: 'Gokart', today: null, nextOpeningDay: null, seasonSchedule: []},
    };
    expect(prDecideLive(leftover, NOON)).toEqual({status: 'CLOSED'});
    expect(prDecideLive({...leftover, schedule: null}, NOON)).toEqual({status: 'CLOSED'});
  });

  test('freshness band: today, yesterday, months ago, missing, tomorrow', () => {
    const noHours = {attractionId: 48, attractionName: 'Nyckelpigan', today: null, nextOpeningDay: null, seasonSchedule: []};
    const at = (lastUpdated: string | null) => prDecideLive(row({lastUpdated, schedule: noHours}), NOON).status;
    expect(at('2026-12-05T00:00:00')).toBe('OPERATING');
    expect(at('2026-12-05T12:30:59')).toBe('OPERATING');
    // A stamp a few minutes ahead of our clock is still today's.
    expect(at('2026-12-05T12:40:00')).toBe('OPERATING');
    expect(at('2026-12-04T23:59:59')).toBe('CLOSED');
    expect(at('2026-08-16T17:57:22')).toBe('CLOSED');
    expect(at(null)).toBe('CLOSED');
    expect(at('2026-12-06T00:00:01')).toBe('CLOSED');
  });
});

describe('prDecideLive: state 1, 2 and the rest', () => {
  test('state 1 is CLOSED even when stamped a minute ago inside the window', () => {
    expect(prDecideLive(row({state: 1}), NOON)).toEqual({status: 'CLOSED'});
  });

  test('state 2 inside the day is DOWN, with no wait', () => {
    const r = row({state: 2, stoppage: 'TechnicalStoppage', queueTime: 15});
    expect(prDecideLive(r, NOON)).toEqual({status: 'DOWN'});
  });

  test('state 2 left over from a previous day is CLOSED, not DOWN', () => {
    const noHours = {attractionId: 48, attractionName: 'Nyckelpigan', today: null, nextOpeningDay: null, seasonSchedule: []};
    const r = row({state: 2, stoppage: 'TechnicalStoppage', lastUpdated: '2026-12-05T15:00:00', schedule: noHours});
    expect(prDecideLive(r, '2026-12-05T23:00:00')).toEqual({status: 'DOWN'});
    expect(prDecideLive(r, '2026-12-06T03:00:00')).toEqual({status: 'CLOSED'});
  });

  test('an unknown state is CLOSED and reported, never DOWN or OPERATING', () => {
    expect(prDecideLive(row({state: 3}), NOON)).toEqual({status: 'CLOSED', unknownState: '3'});
    expect(prDecideLive(row({state: null}), NOON)).toEqual({status: 'CLOSED', unknownState: 'null'});
    expect(prDecideLive(row({state: undefined}), NOON)).toEqual({status: 'CLOSED', unknownState: 'null'});
    // A state that arrives as a string is not trusted to mean the same thing.
    expect(prDecideLive(row({state: '0'}), NOON)).toEqual({status: 'CLOSED', unknownState: '"0"'});
  });
});

describe('prStampedToday / prInsidePublicWindow', () => {
  test('compare against the park day', () => {
    expect(prStampedToday({lastUpdated: '2026-12-05T00:10:00'}, '2026-12-05T00:30:00')).toBe(true);
    expect(prStampedToday({lastUpdated: '2026-12-04T23:50:00'}, '2026-12-05T00:30:00')).toBe(false);
    expect(prInsidePublicWindow(row({}), '2026-12-05T10:00:00')).toBe(true);
    expect(prInsidePublicWindow(row({}), '2026-12-05T16:00:00')).toBe(false);
  });
});

describe('schedules', () => {
  test('park hours carry the Stockholm offset for the day itself', () => {
    const schedule = prParkSchedule(openingHours, TZ);
    expect(schedule[0]).toEqual({
      date: '2026-12-05',
      type: 'OPERATING',
      openingTime: '2026-12-05T10:00:00+01:00',
      closingTime: '2026-12-05T16:00:00+01:00',
    });
    expect(schedule.map((s) => s.date)).toEqual(['2026-12-05', '2026-12-06', '2026-12-12']);
  });

  test('summer days get +02:00', () => {
    const [day] = prParkSchedule([{opens: '2027-06-05T11:00:00', closing: '2027-06-05T23:00:00', publish: true}], TZ);
    expect(day.openingTime).toBe('2027-06-05T11:00:00+02:00');
    expect(day.closingTime).toBe('2027-06-05T23:00:00+02:00');
  });

  test('a close after midnight keeps its own date and stays on the opening day', () => {
    const [day] = prParkSchedule([{opens: '2027-06-05T11:00:00', closing: '2027-06-06T01:00:00', publish: true}], TZ);
    expect(day.date).toBe('2027-06-05');
    expect(day.closingTime).toBe('2027-06-06T01:00:00+02:00');
  });

  test('unpublished, malformed and inverted days are skipped', () => {
    expect(prParkSchedule([
      {opens: '2026-12-07T10:00:00', closing: '2026-12-07T16:00:00', publish: false},
      {opens: null, closing: '2026-12-08T16:00:00', publish: true},
      {opens: '2026-12-09T16:00:00', closing: '2026-12-09T10:00:00', publish: true},
      {opens: '2026-12-10T10:00:00', closing: '2026-12-10T10:00:00', publish: true},
    ], TZ)).toEqual([]);
  });

  test('a closed day is simply absent from the feed, so absent from the schedule', () => {
    const dates = prParkSchedule(openingHours, TZ).map((s) => s.date);
    expect(dates).not.toContain('2026-12-07');
  });

  test('attraction hours use the public window only', () => {
    const nyckelpigan = attractionSchedule.find((a: any) => a.attractionId === 48);
    const schedule = prAttractionSchedule(nyckelpigan, TZ);
    expect(schedule.length).toBe(3);
    expect(schedule[0]).toEqual({
      date: '2026-12-05',
      type: 'OPERATING',
      openingTime: '2026-12-05T10:00:00+01:00',
      closingTime: '2026-12-05T16:00:00+01:00',
    });
  });

  test('today and the next opening day count even when the season list leaves them out', () => {
    const day = (date: string) => ({
      date,
      operatingTimes: [{opensOn: `${date}T10:00:00`, closesOn: `${date}T16:00:00`, isOpenToPublic: true}],
    });
    const schedule = prAttractionSchedule({
      attractionId: 48,
      attractionName: 'Nyckelpigan',
      today: day('2026-12-05'),
      nextOpeningDay: day('2026-12-06'),
      // The list repeats the next day and adds one more; today is not in it.
      seasonSchedule: [day('2026-12-12'), day('2026-12-06')],
    }, TZ);
    expect(schedule.map((s) => s.date)).toEqual(['2026-12-05', '2026-12-06', '2026-12-12']);
  });

  test('an attraction with no season schedule has no hours', () => {
    const kvasten = attractionSchedule.find((a: any) => a.attractionId === 29);
    expect(prAttractionSchedule(kvasten, TZ)).toEqual([]);
  });
});

describe('prQueueKeepSeconds', () => {
  // The fixture's next public window is 10:00 to 16:00 on 5 December, Stockholm.
  const keep = (utc: string, rows: any[] = closedDayQueue as any[], schedules: any[] = attractionSchedule as any[]) =>
    prQueueKeepSeconds(rows, schedules, new Date(utc), TZ);

  test('a shut park keeps the rows for half an hour', () => {
    expect(keep('2026-12-04T13:12:00Z')).toBe(1800);
  });

  test('the closed rate stops where the next opening’s open rate starts', () => {
    // 09:20 local: ten minutes before the open rate starts at 09:30.
    expect(keep('2026-12-05T08:20:00Z')).toBe(600);
  });

  test('the open rate runs from half an hour before opening to half an hour after closing', () => {
    expect(keep('2026-12-05T08:30:00Z')).toBe(300);
    expect(keep('2026-12-05T12:00:00Z')).toBe(300);
    expect(keep('2026-12-05T15:29:00Z')).toBe(300);
    expect(keep('2026-12-05T15:30:00Z')).toBe(1800);
  });

  test('a row that reads as open or stopped keeps the open rate outside published hours', () => {
    for (const state of [0, 2]) {
      const open = row({attractionId: 48, state, lastUpdated: '2026-12-05T20:00:00', schedule: null});
      expect(keep('2026-12-05T20:00:00Z', [open])).toBe(300);
      // The same row is left over the next morning.
      expect(keep('2026-12-06T02:00:00Z', [open])).toBe(1800);
    }
  });

  test('the rows’ own schedule counts when the roster has none', () => {
    expect(keep('2026-12-05T12:00:00Z', closedDayQueue as any[], [])).toBe(300);
  });

  test('no published hours at all is a shut park', () => {
    expect(keep('2026-12-05T12:00:00Z', [row({state: 1, schedule: null})], [])).toBe(1800);
  });
});

describe('GronaLund against a stub of the three feeds', () => {
  let server: ReturnType<typeof createServer>;
  let baseURL: string;
  const hits: string[] = [];
  let queueBody: unknown = closedDayQueue;
  let scheduleBody: unknown = attractionSchedule;

  class PinnedGronaLund extends GronaLund {
    clock = new Date('2026-12-04T13:12:00Z');
    protected override now(): Date {
      return this.clock;
    }
  }

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      hits.push(req.url || '');
      const send = (body: unknown) => {
        res.writeHead(200, {'content-type': 'application/json; charset=utf-8'});
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/glt/QueueTimes/') return send(queueBody);
      if (req.url === '/api/glt/openinghours/attractions/v1/schedule') return send(scheduleBody);
      if (req.url === '/api/glt/openinghours/') return send(openingHours);
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    CacheLib.clear();
  });

  afterEach(() => {
    CacheLib.clear();
    hits.length = 0;
    queueBody = closedDayQueue;
    scheduleBody = attractionSchedule;
    vi.restoreAllMocks();
  });

  function park(clock?: string): PinnedGronaLund {
    const p = new PinnedGronaLund();
    p.baseURL = baseURL;
    if (clock) p.clock = new Date(clock);
    return p;
  }

  test('entities: destination, park, and only named attractions that are rides', async () => {
    const entities = await park().getEntities();
    const ids = entities.map((e) => e.id).sort();
    expect(ids).toEqual([
      'gronalund', 'gronalund_29', 'gronalund_324', 'gronalund_325', 'gronalund_48', 'gronalund_57', 'gronalundpark',
    ]);
    const kvasten = entities.find((e) => e.id === 'gronalund_29');
    expect(kvasten).toMatchObject({name: 'Kvasten', entityType: 'ATTRACTION', parentId: 'gronalundpark', timezone: TZ});
    // 308 (an entrance) and 323 are in the feed but are not rides.
    expect(ids).not.toContain('gronalund_308');
    expect(ids).not.toContain('gronalund_323');
    expect((await park().getDestinations())[0]).toMatchObject({id: 'gronalund', name: 'Gröna Lund'});
  });

  test('live data on the closed day: every attraction CLOSED, none with a wait', async () => {
    const live = await park().getLiveData();
    expect(live.map((l) => l.id).sort()).toEqual([
      'gronalund_29', 'gronalund_324', 'gronalund_325', 'gronalund_48', 'gronalund_57',
    ]);
    for (const l of live) {
      expect(l.status).toBe('CLOSED');
      expect(l.queue).toBeUndefined();
    }
  });

  describe('how often the queue feed is asked', () => {
    const queueHits = () => hits.filter((url) => url.endsWith('/QueueTimes/')).length;
    // Shifts the cache's clock and keeps it running, which the HTTP queue needs.
    const realNow = Date.now;
    const at = (seconds: number) => vi.spyOn(Date, 'now').mockImplementation(() => realNow() + seconds * 1000);

    test.each([
      ['open', '2026-12-05T11:31:00Z', 300],
      ['shut', '2026-12-04T13:12:00Z', 1800],
    ])('%s: once per lifetime', async (_name, clock, lifetime) => {
      const p = park(clock);
      at(0);
      await p.getLiveData();
      at(lifetime - 5);
      await p.getLiveData();
      expect(queueHits()).toBe(1);
      at(lifetime + 5);
      await p.getLiveData();
      expect(queueHits()).toBe(2);
    });

    test('a schedule that cannot be read does not send every refresh to the queue feed', async () => {
      scheduleBody = [];
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const p = park();
      expect((await p.getQueueFeed()).keepSeconds).toBe(300);
      await p.getQueueFeed();
      expect(queueHits()).toBe(1);
    });
  });

  test('rows the schedule does not name are left out of live data', async () => {
    // 19 and 36 are in the queue fixture with no name anywhere.
    const live = await park().getLiveData();
    expect(live.find((l) => l.id === 'gronalund_19')).toBeUndefined();
    expect(live.find((l) => l.id === 'gronalund_36')).toBeUndefined();
  });

  test('live data on an open day (constructed rows): OPERATING, DOWN, CLOSED side by side', async () => {
    queueBody = [
      row({attractionId: 48, state: 0, queueTime: 20, queueTimeText: '15-25'}),
      row({attractionId: 57, state: 2, stoppage: 'TechnicalStoppage'}),
      row({attractionId: 29, state: 1, lastUpdated: '2026-11-29T09:45:04'}),
      row({attractionId: 324, state: 7}),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // 11:31 UTC is 12:31 in Stockholm on 5 December.
    const live = await park('2026-12-05T11:31:00Z').getLiveData();
    const byId = Object.fromEntries(live.map((l) => [l.id, l]));
    expect(byId['gronalund_48'].status).toBe('OPERATING');
    expect(byId['gronalund_48'].queue?.STANDBY?.waitTime).toBe(25);
    expect(byId['gronalund_57'].status).toBe('DOWN');
    expect(byId['gronalund_57'].queue).toBeUndefined();
    expect(byId['gronalund_29'].status).toBe('CLOSED');
    expect(byId['gronalund_324'].status).toBe('CLOSED');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('unknown queue state 7');
  });

  test('the same open rows read at 23:30 UTC the day before are the next park day', async () => {
    // 23:30 UTC on the 4th is already 00:30 on the 5th in Stockholm: the
    // stamp from "the 5th" counts as today. A UTC day would call it tomorrow.
    queueBody = [row({attractionId: 48, lastUpdated: '2026-12-05T00:10:00', schedule: null})];
    const live = await park('2026-12-04T23:30:00Z').getLiveData();
    expect(live[0].status).toBe('OPERATING');
  });

  test('schedules: park hours plus hours for attractions that publish them', async () => {
    const schedules = await park().getSchedules();
    const byId = Object.fromEntries(schedules.map((s) => [s.id, s.schedule]));
    expect(Object.keys(byId).sort()).toEqual(['gronalund_325', 'gronalund_48', 'gronalund_57', 'gronalundpark']);
    expect(byId['gronalundpark'].map((s: any) => s.date)).toEqual(['2026-12-05', '2026-12-06', '2026-12-12']);
    expect(byId['gronalund_48'][0]).toMatchObject({
      type: 'OPERATING',
      openingTime: '2026-12-05T10:00:00+01:00',
      closingTime: '2026-12-05T16:00:00+01:00',
    });
  });

  test('requests go to the park code under the configured base, with or without a trailing slash', async () => {
    const p = park();
    p.baseURL = baseURL.replace(/\/$/, '');
    await p.getLiveData();
    expect(hits.sort()).toEqual(['/api/glt/QueueTimes/', '/api/glt/openinghours/attractions/v1/schedule']);
  });

  test('an empty or malformed roster throws instead of publishing no attractions', async () => {
    scheduleBody = [];
    await expect(park().getEntities()).rejects.toThrow(/no named attractions/);
    CacheLib.clear();
    scheduleBody = {error: 'nope'};
    await expect(park().getEntities()).rejects.toThrow(/did not return a list/);
  });

  test('a malformed queue feed throws instead of publishing nothing', async () => {
    queueBody = {message: 'error'};
    await expect(park().getLiveData()).rejects.toThrow(/did not return a list/);
  });

  test('no base URL configured is an error, not a request to nowhere', async () => {
    const p = park();
    p.baseURL = '';
    await expect(p.getLiveData()).rejects.toThrow(/baseURL is not configured/);
  });
});
