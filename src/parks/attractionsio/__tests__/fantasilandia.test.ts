/**
 * Fantasilandia, Santiago de Chile, on the Attractions.io feed.
 *
 * The park's app is an Attractions.io build, so it uses the shared class. Two
 * things are its own, and both are pinned here from reads taken on
 * 2026-12-14, a day the park ran for a private event:
 *
 *  - the wait feed carries impossible values. For at least ten minutes three
 *   rides showed waits of 30, 48 and 75 hours; then the park refreshed them
 *   to 105, 150 and 165 minutes. The real waits were all multiples of five
 *   minutes, which is what settles the unit as seconds, as for every other
 *   park on the feed;
 *  - its calendar is an HTML page, one table a month, with a class on each
 *   day cell: open, an evening-only session, closed, or a private event.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {CacheLib} from '../../../cache.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {Fantasilandia, Knoebels, fantasilandiaCalendar, standbyWaitMinutes} from '../attractionsiov1.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

/** The feed at 15:33 in Santiago, with the three impossible waits still on it. */
const IMPOSSIBLE: any = fixture('fantasilandia-live-2026-12-14T1833Z.json');
/** The feed at 15:45 in Santiago, after the park refreshed them. */
const POSTED: any = fixture('fantasilandia-live-2026-12-14T1845Z.json');
const CALENDAR = readFileSync(resolve(here, 'fixtures', 'fantasilandia-calendar-2026-12.html'), 'utf8');

const TZ = 'America/Santiago';
const RAPTOR = '37034';
const SPIDER = '37412';
const RAPID_RIVER = '37417';
const BOOMERANG = '37416';
const TREN_MINERO = '37429';
const PIRATE_REVENGE = '37433';
const TSUNAMI = '37415';
const ATTRACTIONS = [RAPTOR, SPIDER, RAPID_RIVER, BOOMERANG, TREN_MINERO, PIRATE_REVENGE, TSUNAMI];

/** A park whose live feed and attraction list are replaced, so no request is made. */
function fed<T extends new (...args: any[]) => any>(Park: T, feed: unknown): any {
  const park = new Park();
  park.getEntities = async () => ATTRACTIONS.map((id) => ({id, entityType: 'ATTRACTION'}) as Entity);
  park.getWalkThroughItems = async () => [];
  park.fetchLiveData = async () => ({json: async () => feed});
  return park;
}

const byId = (live: LiveData[], id: string) => live.find((l) => l.id === id);

afterEach(() => {
  CacheLib.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setHttpTransport(null);
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('standbyWaitMinutes', () => {
  test('the feed counts a wait in seconds', () => {
    expect(standbyWaitMinutes(900)).toBe(15);
    expect(standbyWaitMinutes(9900)).toBe(165);
    expect(standbyWaitMinutes(59)).toBe(0);
    expect(standbyWaitMinutes(0)).toBe(0);
  });

  test('a missing or unusable value is no wait', () => {
    expect(standbyWaitMinutes(null)).toBeNull();
    expect(standbyWaitMinutes(undefined)).toBeNull();
    expect(standbyWaitMinutes('900')).toBeNull();
    expect(standbyWaitMinutes(NaN)).toBeNull();
  });

  test('a value above the ceiling is no wait, and one at it still is', () => {
    expect(standbyWaitMinutes(108000, 12 * 3600)).toBeNull();
    expect(standbyWaitMinutes(12 * 3600, 12 * 3600)).toBe(720);
  });
});

// ---------------------------------------------------------------------------
describe('Fantasilandia live data', () => {
  test('an impossible wait is not published, and the ride is still open', async () => {
    // 30, 48 and 75 hours, on rides the feed says are running.
    expect([SPIDER, RAPTOR, RAPID_RIVER].map((id) => IMPOSSIBLE.entities.Item.records.find((r: any) => r._id === Number(id)).QueueTime))
      .toEqual([108000, 172800, 271200]);
    const live = await fed(Fantasilandia, IMPOSSIBLE).getLiveData();
    for (const id of [SPIDER, RAPTOR, RAPID_RIVER]) {
      expect(byId(live, id)?.status, id).toBe('OPERATING');
      expect(byId(live, id)?.queue, id).toEqual({STANDBY: {waitTime: undefined}});
    }
    // A ride showing no queue is a real zero.
    expect(byId(live, TSUNAMI)).toEqual({id: TSUNAMI, status: 'OPERATING', queue: {STANDBY: {waitTime: 0}}});
  });

  test('the posted waits are published in minutes', async () => {
    const live = await fed(Fantasilandia, POSTED).getLiveData();
    expect(byId(live, BOOMERANG)?.queue).toEqual({STANDBY: {waitTime: 15}});
    expect(byId(live, TREN_MINERO)?.queue).toEqual({STANDBY: {waitTime: 20}});
    expect(byId(live, PIRATE_REVENGE)?.queue).toEqual({STANDBY: {waitTime: 90}});
    expect(byId(live, SPIDER)?.queue).toEqual({STANDBY: {waitTime: 105}});
    expect(byId(live, RAPTOR)?.queue).toEqual({STANDBY: {waitTime: 150}});
    expect(byId(live, RAPID_RIVER)?.queue).toEqual({STANDBY: {waitTime: 165}});
  });

  test('the ceiling is this park\'s: another park on the feed publishes the same value as it always did', async () => {
    const live = await fed(Knoebels, IMPOSSIBLE).getLiveData();
    expect(byId(live, RAPID_RIVER)?.queue).toEqual({STANDBY: {waitTime: 4520}});
  });
});

// ---------------------------------------------------------------------------
describe('fantasilandiaCalendar', () => {
  // The page carries December 2026 and January 2027.
  const december = new Date('2026-12-05T12:00:00-03:00');
  const schedule = fantasilandiaCalendar(CALENDAR, december, TZ);

  test('a public open day is published with its hours', () => {
    expect(schedule.filter((entry) => entry.type === 'OPERATING').map((entry) => entry.date)).toEqual([
      '2026-12-25',
      ...Array.from({length: 30}, (_, i) => `2027-01-${String(i + 2).padStart(2, '0')}`),
    ]);
    expect(schedule.find((entry) => entry.date === '2026-12-25')).toEqual({
      date: '2026-12-25',
      type: 'OPERATING',
      openingTime: '2026-12-25T12:00:00-03:00',
      closingTime: '2026-12-25T19:00:00-03:00',
    });
    // January is the next year.
    expect(schedule.find((entry) => entry.date === '2027-01-02')).toMatchObject({
      openingTime: '2027-01-02T12:00:00-03:00',
      closingTime: '2027-01-02T20:00:00-03:00',
    });
  });

  test('an evening-only session is its own ticketed event, not an opening day', () => {
    const after = schedule.filter((entry) => entry.type === 'TICKETED_EVENT');
    expect(after.map((entry) => entry.date)).toEqual(['2026-12-10', '2026-12-30']);
    expect(after[0]).toMatchObject({openingTime: '2026-12-10T16:00:00-03:00', closingTime: '2026-12-10T23:00:00-03:00'});
  });

  test('a private event and a closed day publish nothing', () => {
    // 14 December is a private corporate event, 24 and 31 December are closed.
    for (const date of ['2026-12-14', '2026-12-24', '2026-12-31', '2027-01-01']) {
      expect(schedule.some((entry) => entry.date === date), date).toBe(false);
    }
    expect(schedule).toHaveLength(33);
  });

  test('a page that is not the calendar yields nothing', () => {
    expect(fantasilandiaCalendar('<html>Pardon our interruption</html>', december, TZ)).toEqual([]);
  });

  test('a window that ends after midnight closes on the next day', () => {
    const page = '<table class="calendario-table"><tr class="calendario-header"><th colspan="7">DICIEMBRE</th></tr></thead><tbody><tr>'
      + '<td class="abierto"><span class="calendario-dia-numero">31</span>Abierto<span class="calendario-horario">20:00 a 01:00</span></td>'
      + '</tr></tbody></table>';
    const [entry] = fantasilandiaCalendar(page, december, TZ);
    expect(entry).toMatchObject({date: '2026-12-31', openingTime: '2026-12-31T20:00:00-03:00', closingTime: '2027-01-01T01:00:00-03:00'});
  });
});

// ---------------------------------------------------------------------------
describe('Fantasilandia destination', () => {
  test('is registered on its own', async () => {
    const entry = await getDestinationById('fantasilandia');
    expect(entry).toBeDefined();
    expect(entry!.name).toBe('Fantasilandia');
    expect(entry!.category).toEqual(['Fantasilandia']);
  });

  // The clock stays real here: the HTTP queue paces its requests by it.
  test('is in Santiago time and asks for the calendar page from its own setting', async () => {
    const asked: Array<{url: string; userAgent: string}> = [];
    setHttpTransport(async (request) => {
      asked.push({url: request.url, userAgent: String((request.headers as Record<string, string>)['user-agent'])});
      return new Response(CALENDAR, {status: 200});
    });
    const park = new Fantasilandia({config: {calendarPageUrl: 'https://park.example.invalid/horario.html'}});
    expect(park.timezone).toBe(TZ);
    expect(park.calendarPageUrl).toBe('https://park.example.invalid/horario.html');
    expect(park.appBuild).toBe(29);
    expect(park.appVersion).toBe('1.0.5');
    expect(await park.getSchedules()).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(asked[0].url).toBe('https://park.example.invalid/horario.html');
    expect(asked[0].userAgent).toContain('Mozilla/5.0');
  }, 30_000);

  test('reads its settings under its own name first, then the shared one', () => {
    process.env.ATTRACTIONSIO_CALENDARPAGEURL = 'https://shared.example.invalid/horario.html';
    expect(new Fantasilandia().calendarPageUrl).toBe('https://shared.example.invalid/horario.html');
    process.env.FANTASILANDIA_CALENDARPAGEURL = 'https://own.example.invalid/horario.html';
    expect(new Fantasilandia().calendarPageUrl).toBe('https://own.example.invalid/horario.html');
    for (const key of ['ATTRACTIONSIO_CALENDARPAGEURL', 'FANTASILANDIA_CALENDARPAGEURL']) delete process.env[key];
  });

  test('publishes the calendar as the park\'s schedule', async () => {
    const park = new Fantasilandia({config: {calendarPageUrl: 'https://park.example.invalid/horario.html'}});
    vi.spyOn(park as any, 'fetchCalendarPage').mockResolvedValue({text: async () => CALENDAR});
    const schedules: EntitySchedule[] = await park.getSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0].id).toBe('fantasilandiapark');
    expect(schedules[0].schedule).toHaveLength(33);
  });

  test('a calendar page that cannot be read publishes no hours and does not fail', async () => {
    const park = new Fantasilandia({config: {calendarPageUrl: 'https://park.example.invalid/horario.html'}});
    vi.spyOn(park as any, 'fetchCalendarPage').mockRejectedValue(new Error('HTTP request not OK: 403 Forbidden'));
    expect(await park.getSchedules()).toEqual([]);
  });
});
