/**
 * What the Herschend base class publishes when the schedule cannot be read in
 * full, and what it publishes for wait rows left over from a shut day.
 *
 * Wild Adventures and Kentucky Kingdom decide which shows exist from the
 * schedule alone (`showsRequireSchedule`). If that schedule is missing, short,
 * or a window of it failed, the list they would publish lacks shows that are
 * really there, and a shorter list reads downstream as a request to remove what
 * is missing. So an incomplete schedule must fail the entity list (the last
 * good list then stands) instead of publishing the shorter one. A schedule that
 * was read in full and lists nothing is a real answer and still publishes.
 *
 * The outage tests go through the HTTP transport so the real batched
 * `getSchedule()` loop runs and real windows fail. The wait-row tests use the
 * fixtures captured 2026-12-14.
 */
import {afterAll, afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, LiveData} from '@themeparks/typelib';
import {CacheLib} from '../../../cache.js';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';
import {Dollywood, HFEActivity, Kennywood, KentuckyKingdom, SilverDollarCity, WildAdventures} from '../hfe.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

const WA_ACTIVITIES: HFEActivity[] = fixture('wild-adventures-activities-2026-12-14.json');
const WA_DAYS: any[] = fixture('wild-adventures-schedule-2026-12-14.json');
const SDC_ACTIVITIES: HFEActivity[] = fixture('silverdollarcity-shows-2026-09-12.json').activities;

/** The park key in the schedule fixture (the real one is a configured value). */
const PARK_KEY = '00000000-0000-4000-8000-000000000000';
const CRM = 'https://crm.example.invalid';

const showNames = (entities: Entity[]) =>
  entities.filter((e) => e.entityType === 'SHOW').map((e) => String(e.name));

/**
 * Answers every schedule request with `reply(windowIndex)`: a body, or a status
 * code to refuse with. A window is named by its start date, so a window that is
 * asked for again keeps its index (answers the HTTP cache serves never arrive).
 */
function serveSchedule(reply: (windowIndex: number) => unknown | number): {calls: () => number} {
  let calls = 0;
  const windows: string[] = [];
  setHttpTransport(async (request: HttpRequestOptions) => {
    const url = String(request.url);
    if (!url.includes('dailyschedulebytime')) return Response.json([]);
    calls++;
    const start = new URL(url).searchParams.get('date') ?? '';
    if (!windows.includes(start)) windows.push(start);
    const outcome = reply(windows.indexOf(start));
    // A 4xx is a definitive failure, so the queue does not retry it.
    return typeof outcome === 'number' ? new Response('refused', {status: outcome}) : Response.json(outcome);
  });
  return {calls: () => calls};
}

function wildAdventures(): WildAdventures {
  const park: any = new WildAdventures({config: {parkId: PARK_KEY, crmBaseUrl: CRM}});
  park.getActivities = async () => WA_ACTIVITIES;
  return park;
}

beforeEach(() => CacheLib.clearAll({includePersistent: true}));
afterEach(() => {
  setHttpTransport(null);
  vi.useRealTimers();
  CacheLib.clearAll({includePersistent: true});
});
afterAll(() => stopHttpQueue());

// ---------------------------------------------------------------------------
describe('a park that needs the schedule to decide its shows (showsRequireSchedule)', {timeout: 30_000}, () => {
  test('a total schedule outage fails the entity list instead of publishing it without shows', async () => {
    serveSchedule(() => 404);
    await expect(wildAdventures().getEntities()).rejects.toThrow(/schedule window .* could not be fetched/);
  });

  test('one failed window fails the entity list, and the list is not published short', async () => {
    // The third window refuses; the rest answer in full.
    serveSchedule((i) => (i === 2 ? 404 : WA_DAYS));
    await expect(wildAdventures().getEntities()).rejects.toThrow(/schedule window .* could not be fetched/);
  });

  test('a partial schedule cached by a lenient caller cannot satisfy the entity list', async () => {
    serveSchedule((i) => (i === 2 ? 404 : WA_DAYS));
    const park = wildAdventures();
    // buildSchedules tolerates a missing window, and the lenient result is cached for 12 hours.
    const schedules = await park.getSchedules();
    expect(schedules.find((s) => s.id === 'wildadventurespark')!.schedule.length).toBeGreaterThan(0);
    await expect(park.getEntities()).rejects.toThrow(/schedule window .* could not be fetched/);
  });

  test('the failure is not cached: the next run publishes once the schedule answers', async () => {
    let healthy = false;
    serveSchedule(() => (healthy ? WA_DAYS : 404));
    const park = wildAdventures();
    await expect(park.getEntities()).rejects.toThrow();
    healthy = true;
    const entities = await park.getEntities();
    expect(showNames(entities)).toContain('Tiger Tales');
  });

  test('a schedule read in full that lists nothing publishes the list with no shows', async () => {
    const transport = serveSchedule(() => []);
    const entities = await wildAdventures().getEntities();
    expect(transport.calls()).toBe(9);
    expect(showNames(entities)).toEqual([]);
    expect(entities.filter((e) => e.entityType === 'ATTRACTION')).toHaveLength(39);
  });

  test('a schedule read in full publishes its shows', async () => {
    serveSchedule(() => WA_DAYS);
    const entities = await wildAdventures().getEntities();
    expect(showNames(entities)).toEqual(expect.arrayContaining(['Tiger Tales', 'Visit with Santa']));
  });

  test('Kentucky Kingdom, which sets the same flag, also fails rather than publishing without shows', async () => {
    serveSchedule(() => 404);
    const park: any = new KentuckyKingdom({config: {parkId: PARK_KEY, crmBaseUrl: CRM}});
    park.getActivities = async () => WA_ACTIVITIES;
    await expect(park.getEntities()).rejects.toThrow(/schedule window .* could not be fetched/);
  });
});

// ---------------------------------------------------------------------------
describe('a park that keeps categorised shows without a schedule', {timeout: 30_000}, () => {
  test('a schedule outage still publishes its categorised shows, as before', async () => {
    serveSchedule(() => 404);
    const park: any = new SilverDollarCity({config: {parkId: PARK_KEY, crmBaseUrl: CRM}});
    park.getActivities = async () => SDC_ACTIVITIES;
    const entities = await park.getEntities();
    expect(showNames(entities).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
describe('wait rows left over from a shut day', () => {
  /** Monday 2026-12-14, 15:00 New York: shut, the schedule has no hours. */
  const CLOSED_DAY = new Date('2026-12-14T15:00:00-05:00');
  /** Saturday 2026-12-19, 18:30 New York: inside the published 12:00 to 21:00. */
  const OPEN_DAY = new Date('2026-12-19T18:30:00-05:00');

  const row = (rideName: string, over: Record<string, unknown> = {}) =>
    ({rideId: null, rideName, operationStatus: 'OPEN', waitTime: 20, waitTimeDisplay: '20 minutes', ...over});

  async function live(
    Park: new (o?: any) => any,
    at: Date,
    rows: any[],
    opts: {days?: any[] | 'down'; activities?: HFEActivity[]} = {},
  ): Promise<LiveData[]> {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(at);
    const park: any = new Park({config: {parkId: PARK_KEY}});
    park.getActivities = async () => opts.activities ?? WA_ACTIVITIES;
    park.getWaitTimes = async () => rows;
    park.getSchedule = async () => {
      if (opts.days === 'down') throw new Error('schedule down');
      return opts.days ?? WA_DAYS;
    };
    return park.getLiveData();
  }

  const boomerang = WA_ACTIVITIES.find((a) => a.title === 'Boomerang')!.id;
  const statusOf = (data: LiveData[]) => data.find((l) => l.id === boomerang);

  test('an OPEN row stamped today is CLOSED when the schedule says the park is shut all day', async () => {
    const stampedToday = new Date('2026-12-14T10:00:00-05:00').getTime();
    const data = await live(WildAdventures, CLOSED_DAY, [row('Boomerang', {waitTimeDate: stampedToday})]);
    expect(statusOf(data)).toEqual({id: boomerang, status: 'CLOSED'});
  });

  test('an OPEN row stamped yesterday is CLOSED even on a day the park is open', async () => {
    const yesterday = new Date('2026-12-18T14:00:00-05:00').getTime();
    const data = await live(WildAdventures, OPEN_DAY, [row('Boomerang', {waitTimeDate: yesterday})]);
    expect(statusOf(data)).toEqual({id: boomerang, status: 'CLOSED'});
  });

  test('an OPEN row stamped yesterday on the closed day is CLOSED, the case the feed produces', async () => {
    const yesterday = new Date('2026-12-13T13:30:00-05:00').getTime();
    const data = await live(WildAdventures, CLOSED_DAY, [row('Boomerang', {waitTimeDate: yesterday})]);
    expect(statusOf(data)).toEqual({id: boomerang, status: 'CLOSED'});
  });

  test('an OPEN row stamped today on an open day is still OPERATING with its wait', async () => {
    const stampedToday = new Date('2026-12-19T13:00:00-05:00').getTime();
    const data = await live(WildAdventures, OPEN_DAY, [row('Boomerang', {waitTimeDate: stampedToday})]);
    expect(statusOf(data)).toEqual({id: boomerang, status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}});
  });

  test('"yesterday" is the park\'s local day, not the UTC day', async () => {
    // 03:00 UTC on the 19th is 22:00 on the 18th in New York.
    const lateEvening = new Date('2026-12-19T03:00:00Z').getTime();
    const data = await live(WildAdventures, OPEN_DAY, [row('Boomerang', {waitTimeDate: lateEvening})]);
    expect(statusOf(data)).toEqual({id: boomerang, status: 'CLOSED'});
  });

  test('a row with no usable stamp is never read as old', async () => {
    for (const waitTimeDate of [undefined, null, 0, 'yesterday', Number.NaN]) {
      const data = await live(WildAdventures, OPEN_DAY, [row('Boomerang', {waitTimeDate})]);
      expect(statusOf(data), String(waitTimeDate)).toEqual({id: boomerang, status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}});
    }
  });

  test('with no schedule to read, the park is not assumed shut, but an old stamp still closes the row', async () => {
    const today = new Date('2026-12-14T10:00:00-05:00').getTime();
    const yesterday = new Date('2026-12-13T13:30:00-05:00').getTime();
    const fresh = await live(WildAdventures, CLOSED_DAY, [row('Boomerang', {waitTimeDate: today})], {days: 'down'});
    expect(statusOf(fresh)).toEqual({id: boomerang, status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}});
    const old = await live(WildAdventures, CLOSED_DAY, [row('Boomerang', {waitTimeDate: yesterday})], {days: 'down'});
    expect(statusOf(old)).toEqual({id: boomerang, status: 'CLOSED'});
  });

  test('a schedule with no record for today is not read as a shut day', async () => {
    const today = new Date('2026-12-14T10:00:00-05:00').getTime();
    const data = await live(WildAdventures, CLOSED_DAY, [row('Boomerang', {waitTimeDate: today})], {days: [WA_DAYS[1]]});
    expect(statusOf(data)).toEqual({id: boomerang, status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}});
  });

  describe('the other Herschend parks publish exactly what they did', () => {
    const rides = [1, 2].map((i) => ({id: `ride-${i}`, title: `Test Ride ${i}`, activityCategories: ['TEST'], rideWaitTimeRideId: 9000 + i}));
    const stale = new Date('2026-12-13T13:30:00-05:00').getTime();
    const rowsFor = () => rides.map((r, i) => row(r.title, {rideId: 9001 + i, waitTimeDate: stale}));

    test.each([
      ['Dollywood', Dollywood, 'Theme Park Rides'],
      ['Silver Dollar City', SilverDollarCity, 'Rides & Attractions'],
      ['Kennywood', Kennywood, 'All Attractions'],
      ['Kentucky Kingdom', KentuckyKingdom, 'All Attractions'],
    ] as const)('%s still reads an old OPEN row as OPERATING, shut day or not', async (_name, Park, category) => {
      const activities = rides.map((r) => ({...r, activityCategories: [category]})) as unknown as HFEActivity[];
      for (const at of [CLOSED_DAY, OPEN_DAY]) {
        const data = await live(Park, at, rowsFor(), {activities});
        expect(data.map((d) => d.status), `${_name} ${at.toISOString()}`).toEqual(['OPERATING', 'OPERATING']);
      }
    });
  });
});
