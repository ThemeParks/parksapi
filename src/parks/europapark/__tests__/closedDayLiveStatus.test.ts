/**
 * Live status on days the main park is closed.
 *
 * During the winter closure the waiting-times feed keeps listing the main
 * park's rides but sends `time: 0` instead of the closed code 333, which the
 * status mapping read as OPERATING with a 0-minute wait.
 *
 * Fixtures under ./fixtures are real upstream payloads captured on
 * 2026-09-28 (in season, evening): the waiting-times feed, the live calendar,
 * the seasons feed, the entity list built from the POI feed, and the
 * attraction live data the pre-fix code produced from them. The winter-day
 * inputs are derived from those payloads in `winterWaits()` below, following
 * the shape seen in winter 2026 (every main-park ride at `time: 0`, a few
 * with real waits, Rulantica open as usual).
 */
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {CacheLib} from '../../../cache.js';
import {EuropaPark, RECENT_RIDES_KEY, RECENT_RIDES_TTL_SECONDS} from '../europapark.js';

const fixture = (name: string): any =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8'));

const WAITS = fixture('waiting-times-2026-09-28.json') as any[];
const CALENDAR = fixture('live-calendar-2026-09-28.json');
const SEASONS = fixture('seasons-2026-09-28.json') as any[];
const ENTITY_ROWS = fixture('entities-2026-09-28.json') as any[];
const GASTRONOMY = fixture('gastronomy-2026-09-28.json') as any[];
const LIVE_BEFORE_FIX = fixture('live-before-fix-2026-09-28.json') as any[];

const ENTITIES = ENTITY_ROWS.map((e) => ({
  ...e,
  vQueue: e.vq !== undefined ? {code: e.vq, queueing: true} : undefined,
}));
const POIS = GASTRONOMY.map((g) => ({...g, type: 'gastronomy', name: `gastronomy ${g.id}`}));

const EXPRESS_IDS = new Set(['pois_60', 'pois_61', 'pois_62', 'pois_395']);
const byId = new Map(ENTITIES.map((e) => [e.id, e]));
const isMainParkOnly = (e: any): boolean =>
  e.scopes.includes('europapark') && !e.scopes.includes('rulantica') && !e.scopes.includes('traumatica');
const MAIN_PARK_ATTRACTIONS = ENTITIES.filter(
  (e) => e.entityType === 'ATTRACTION' && isMainParkOnly(e) && !EXPRESS_IDS.has(e.id),
);
const RULANTICA_CODES = new Set(
  ENTITIES.filter((e) => e.scopes.includes('rulantica') && e.code).map((e) => e.code),
);

// In season, captured at 22:10 local on 2026-09-28; the calendar says open 09:00-18:30.
const IN_SEASON_NOW = new Date('2026-09-28T20:10:10Z');
// Winter closure: the captured seasons feed has no main-park season between
// 2027-01-10 and 2027-03-06.
const WINTER_NOW = new Date('2027-02-10T11:00:00Z');

const VOLETARIUM = {id: 'pois_346', code: 9};
const SUPERSPLASH = {id: 'pois_47', code: 800};
const RULANTICA_RIDE = {id: 'pois_14', code: 1001};

/** Winter-day feed: main-park rides at time 0, one with a real wait, Rulantica unchanged except one ride at 0. */
function winterWaits(): any[] {
  return WAITS.map((w) => {
    if (RULANTICA_CODES.has(w.code)) {
      return w.code === RULANTICA_RIDE.code ? {...w, time: 0} : w;
    }
    if (w.code === VOLETARIUM.code) return {...w, time: 70};
    return {...w, time: 0};
  });
}

const closedCalendar = (date: string): any => ({
  scope: 'europapark',
  locale: 'en',
  today: {date: `${date}T00:00:00+01:00`, start: null, end: null},
  tomorrow: null,
  next: null,
});

class LiveProbe extends EuropaPark {
  constructor(
    private readonly waits: any[],
    private readonly calendar: () => Promise<any>,
    private readonly seasons: () => Promise<any> = async () => SEASONS,
  ) {
    super();
    // No EP-Express feed in these tests.
    (this as any).hotelAppBase = '';
  }
  override async getParkEntities(): Promise<any> { return ENTITIES; }
  override async getPOIs(): Promise<any> { return POIS; }
  override async getWaitingTimes(): Promise<any> { return this.waits; }
  override async getShowTimes(): Promise<any> { return []; }
  override async getLiveCalendar(): Promise<any> { return this.calendar(); }
  override async getSeasons(): Promise<any> { return this.seasons(); }
  async live(): Promise<Map<string, any>> {
    const rows = await this.buildLiveData();
    return new Map(rows.map((r: any) => [r.id, r]));
  }
}

const failing = (what: string) => async (): Promise<never> => {
  throw new Error(`${what} HTTP 503`);
};

/** Attraction rows (pois_*, EP-Express excluded) in a stable order. */
const attractionRows = (live: Map<string, any>): any[] =>
  [...live.values()]
    .filter((r) => r.id.startsWith('pois_') && !EXPRESS_IDS.has(r.id))
    .sort((a, b) => a.id.localeCompare(b.id));

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  CacheLib.delete(RECENT_RIDES_KEY);
});
afterEach(() => {
  CacheLib.delete(RECENT_RIDES_KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('in season (real 2026-09-28 payloads)', () => {
  test('calendar open: attraction output is identical to the pre-fix mapping', async () => {
    vi.setSystemTime(IN_SEASON_NOW);
    const live = await new LiveProbe(WAITS, async () => CALENDAR).live();
    const expected = [...LIVE_BEFORE_FIX].sort((a, b) => a.id.localeCompare(b.id));
    expect(attractionRows(live)).toEqual(expected);
  });

  test('calendar open: 333 is CLOSED and a real wait stays OPERATING', async () => {
    vi.setSystemTime(IN_SEASON_NOW);
    const live = await new LiveProbe(WAITS, async () => CALENDAR).live();
    const closedCodes = WAITS.filter((w) => w.time === 333).map((w) => w.code);
    for (const e of MAIN_PARK_ATTRACTIONS.filter((x) => closedCodes.includes(x.code))) {
      expect(live.get(e.id)?.status).toBe('CLOSED');
    }
    expect(live.get(RULANTICA_RIDE.id)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 1}}});
  });

  test('calendar open: time 0 on a main-park ride is still a 0-minute walk-on', async () => {
    vi.setSystemTime(IN_SEASON_NOW);
    const waits = WAITS.map((w) => (w.code === SUPERSPLASH.code ? {...w, time: 0} : w));
    const live = await new LiveProbe(waits, async () => CALENDAR).live();
    expect(live.get(SUPERSPLASH.id)).toEqual({
      id: SUPERSPLASH.id,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 0}},
    });
  });

  test('calendar unavailable inside published hours: output unchanged', async () => {
    vi.setSystemTime(new Date('2026-09-28T10:00:00Z'));
    const waits = WAITS.map((w) => (w.code === SUPERSPLASH.code ? {...w, time: 0} : w));
    const withCalendar = await new LiveProbe(waits, async () => ({...CALENDAR})).live();
    const without = await new LiveProbe(waits, failing('calendar')).live();
    expect(attractionRows(without)).toEqual(attractionRows(withCalendar));
    expect(without.get(SUPERSPLASH.id)?.status).toBe('OPERATING');
  });
});

describe('winter closure, calendar says closed', () => {
  const waitCodes = new Set(WAITS.map((w) => w.code));
  const LISTED = MAIN_PARK_ATTRACTIONS.filter((e) => waitCodes.has(e.code));
  const NEVER_LISTED = MAIN_PARK_ATTRACTIONS.filter((e) => !waitCodes.has(e.code));
  const mainParkRows = (live: Map<string, any>): any[] =>
    attractionRows(live).filter((r) => isMainParkOnly(byId.get(r.id)));
  const closedRows = (rides: any[]): any[] =>
    rides.map((e) => ({id: e.id, status: 'CLOSED'})).sort((a, b) => a.id.localeCompare(b.id));
  /** A closed-day feed that lists no main-park ride, as it does overnight. */
  const unlistedWaits = (): any[] => {
    const codes = new Set(LISTED.map((e) => e.code));
    return winterWaits().filter((w) => !codes.has(w.code));
  };
  const closedDay = (waits: any[]): Promise<Map<string, any>> =>
    new LiveProbe(waits, async () => closedCalendar('2027-02-10')).live();

  test('every main-park ride the feed lists is CLOSED with no queue', async () => {
    vi.setSystemTime(WINTER_NOW);
    const live = await closedDay(winterWaits());
    expect(LISTED.length).toBeGreaterThan(25);
    for (const e of LISTED) expect(live.get(e.id), e.id).toEqual({id: e.id, status: 'CLOSED'});
    // Including a ride that reported a real wait.
    expect(LISTED.map((e) => e.id)).toContain(VOLETARIUM.id);
  });

  test('a ride the feed never lists is left out, as it is on an open day', async () => {
    vi.setSystemTime(WINTER_NOW);
    const live = await closedDay(winterWaits());
    expect(NEVER_LISTED.length).toBeGreaterThan(0);
    expect(NEVER_LISTED.filter((e) => live.has(e.id))).toEqual([]);
    expect(mainParkRows(live)).toEqual(closedRows(LISTED));
  });

  test('a closed day publishes the same main-park rides as the open day before it', async () => {
    vi.setSystemTime(IN_SEASON_NOW);
    const open = await new LiveProbe(WAITS, async () => CALENDAR).live();
    vi.setSystemTime(WINTER_NOW);
    const closed = await closedDay(winterWaits());
    expect(mainParkRows(closed).map((r) => r.id)).toEqual(mainParkRows(open).map((r) => r.id));
  });

  test('a ride listed in the last week stays CLOSED when the feed drops it', async () => {
    vi.setSystemTime(WINTER_NOW);
    await closedDay(winterWaits());
    vi.setSystemTime(new Date(WINTER_NOW.getTime() + 60 * 60 * 1000));
    expect(mainParkRows(await closedDay(unlistedWaits()))).toEqual(closedRows(LISTED));
  });

  test('a ride not listed for over a week is left out', async () => {
    vi.setSystemTime(new Date(WINTER_NOW.getTime() - RECENT_RIDES_TTL_SECONDS * 1000 - 60_000));
    await closedDay(winterWaits());
    vi.setSystemTime(WINTER_NOW);
    expect(mainParkRows(await closedDay(unlistedWaits()))).toEqual([]);
  });

  test('with nothing remembered, the rides in this read are still closed and no others', async () => {
    vi.setSystemTime(WINTER_NOW);
    expect(CacheLib.get(RECENT_RIDES_KEY)).toBeNull();
    expect(mainParkRows(await closedDay(unlistedWaits()))).toEqual([]);
    CacheLib.delete(RECENT_RIDES_KEY);
    expect(mainParkRows(await closedDay(winterWaits()))).toEqual(closedRows(LISTED));
  });

  test('no main-park attraction publishes OPERATING', async () => {
    vi.setSystemTime(WINTER_NOW);
    const live = await new LiveProbe(winterWaits(), async () => closedCalendar('2027-02-10')).live();
    const operating = attractionRows(live).filter((r) => r.status === 'OPERATING' && isMainParkOnly(byId.get(r.id)));
    expect(operating).toEqual([]);
  });

  test('Rulantica shares the feed but is untouched, time 0 included', async () => {
    vi.setSystemTime(WINTER_NOW);
    const live = await new LiveProbe(winterWaits(), async () => closedCalendar('2027-02-10')).live();
    expect(live.get(RULANTICA_RIDE.id)).toEqual({
      id: RULANTICA_RIDE.id,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 0}},
    });
    expect(live.get('pois_1')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 1}}});
  });

  test('restaurants are not touched', async () => {
    vi.setSystemTime(WINTER_NOW);
    const live = await new LiveProbe(winterWaits(), async () => closedCalendar('2027-02-10')).live();
    for (const r of live.values()) {
      if (r.id.startsWith('gastronomy_')) expect(r.queue).toBeUndefined();
    }
  });

  test('a closed "today" dated for another day is ignored (stale response)', async () => {
    vi.setSystemTime(WINTER_NOW);
    // Calendar claims closed, but for yesterday; seasons fallback still applies.
    const live = await new LiveProbe(winterWaits(), async () => closedCalendar('2027-02-09')).live();
    // Fallback keeps the real wait, which the calendar path would have closed.
    expect(live.get(VOLETARIUM.id)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 70}}});
    expect(live.get(SUPERSPLASH.id)).toEqual({id: SUPERSPLASH.id, status: 'CLOSED'});
  });
});

describe('winter closure, calendar missing', () => {
  for (const [label, calendar] of [
    ['fetch fails', failing('calendar')],
    ['no today block', async () => ({scope: 'europapark', today: null, next: null})],
    ['empty object', async () => ({})],
  ] as const) {
    test(`${label}: seasons publish no hours, so time 0 becomes CLOSED and real waits stay`, async () => {
      vi.setSystemTime(WINTER_NOW);
      const live = await new LiveProbe(winterWaits(), calendar).live();

      expect(live.get(SUPERSPLASH.id)).toEqual({id: SUPERSPLASH.id, status: 'CLOSED'});
      expect(live.get(VOLETARIUM.id)).toMatchObject({
        status: 'OPERATING',
        queue: {STANDBY: {waitTime: 70}},
      });
      expect(live.get(RULANTICA_RIDE.id)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 0}}});

      const zeroOperating = attractionRows(live).filter(
        (r) => isMainParkOnly(byId.get(r.id)) && r.status === 'OPERATING' && r.queue?.STANDBY?.waitTime === 0,
      );
      expect(zeroOperating).toEqual([]);
    });
  }

  test('seasons also unavailable: feed mapping is left exactly as before', async () => {
    vi.setSystemTime(WINTER_NOW);
    const live = await new LiveProbe(winterWaits(), failing('calendar'), failing('seasons')).live();
    expect(live.get(SUPERSPLASH.id)).toEqual({
      id: SUPERSPLASH.id,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 0}},
    });
  });

  test('a day with published season hours is not treated as closed', async () => {
    // 2026-11-10 sits inside the captured 2026-11-02..11-27 main-park season.
    vi.setSystemTime(new Date('2026-11-10T11:00:00Z'));
    const live = await new LiveProbe(winterWaits(), failing('calendar')).live();
    expect(live.get(SUPERSPLASH.id)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 0}}});
  });
});

describe('_mainParkDayStatus', () => {
  class StatusProbe extends EuropaPark {
    status(cal: any, now: Date): string { return this._mainParkDayStatus(cal, now); }
  }
  const probe = new StatusProbe();
  const now = new Date('2027-02-10T11:00:00Z');
  const today = (start: any, end: any, date = '2027-02-10T00:00:00+01:00'): any => ({today: {date, start, end}});

  test.each([
    ['open', today('2027-02-10T09:00:00+01:00', '2027-02-10T18:00:00+01:00'), 'OPEN'],
    ['start null', today(null, null), 'CLOSED'],
    ['only end null', today('2027-02-10T09:00:00+01:00', null), 'CLOSED'],
    ['other date', today(null, null, '2027-02-09T00:00:00+01:00'), 'UNKNOWN'],
    ['start missing', today(undefined, undefined), 'UNKNOWN'],
    ['today null', {today: null}, 'UNKNOWN'],
    ['no calendar', null, 'UNKNOWN'],
  ])('%s -> %s', (_label, cal, expected) => {
    expect(probe.status(cal, now)).toBe(expected);
  });

  test('uses the park timezone date, not UTC (23:30 UTC is already the next day in Berlin)', () => {
    const lateUtc = new Date('2027-02-09T23:30:00Z');
    expect(probe.status(today(null, null), lateUtc)).toBe('CLOSED');
  });
});

// ── EP-Express through buildLiveData ─────────────────────────────────────────
// The shuttle feed runs through the real getExpressWaitTimes → _parseExpressFeed
// path. A feed in an unrecognised format must leave the four stations without
// live data (the feed-outage path), not report them CLOSED while trains run.

class ExpressProbe extends LiveProbe {
  constructor(private readonly expressBody: unknown) {
    super(WAITS, async () => CALENDAR);
    (this as any).hotelAppBase = 'https://hotelapp.invalid';
  }
  override async fetchExpressWaitTimes(): Promise<any> {
    return {json: async () => this.expressBody};
  }
}

const expressRow = (station: number, minutes: number) =>
  ({station_id: station, vehicle_id: 1, waitingMinutes: minutes, updated_at: '2026-12-18 14:46:00', vehicle: 1});

describe('EP-Express through buildLiveData', () => {
  test('the station_id feed format puts all four stations OPERATING', async () => {
    vi.setSystemTime(IN_SEASON_NOW);
    const body = {'0': expressRow(1, 2), '1': expressRow(2, 5), '2': expressRow(3, 0), '3': expressRow(4, 9), success: true};
    const live = await new ExpressProbe(body).live();
    expect(live.get('pois_60')).toEqual({id: 'pois_60', status: 'OPERATING', queue: {STANDBY: {waitTime: 2}}});
    expect(live.get('pois_62')).toEqual({id: 'pois_62', status: 'OPERATING', queue: {STANDBY: {waitTime: 5}}});
    expect(live.get('pois_61')).toEqual({id: 'pois_61', status: 'OPERATING', queue: {STANDBY: {waitTime: 0}}});
    expect(live.get('pois_395')).toEqual({id: 'pois_395', status: 'OPERATING', queue: {STANDBY: {waitTime: 9}}});
  });

  test('an unrecognised feed format emits no station data and warns, rather than CLOSED', async () => {
    vi.setSystemTime(IN_SEASON_NOW);
    const body = {'0': {stop: 1, train: 1, waitingMinutes: 2}, success: true};
    const live = await new ExpressProbe(body).live();
    for (const id of EXPRESS_IDS) expect(live.has(id)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringMatching(/EP-Express feed unavailable \(.*feed format may have changed\)/),
    );
    // The rest of the park is identical to a run with a healthy shuttle feed.
    const healthy = await new ExpressProbe({'0': expressRow(1, 2), success: true}).live();
    expect(attractionRows(live)).toEqual(attractionRows(healthy));
  });
});
