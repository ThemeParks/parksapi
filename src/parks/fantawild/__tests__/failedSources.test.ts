/**
 * What happens when one of Fantawild's two sources cannot be read.
 *
 * One instance builds every park. A failed item list used to be answered with
 * an empty one, cached for a minute, and every ride the park is known to have
 * was then published CLOSED. A failed opening-hours request did the same by
 * another road: no hours, so the park read as shut.
 *
 * The API reports its own errors with HTTP 200 and a body that has no `data`
 * (`{"error":{...},"result":-4,"code":-4}`), so a readable answer is not
 * necessarily a good one. An empty `data` list with code 0 is a real answer:
 * parks closed for the day return it.
 */
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';
import {CacheLib} from '../../../cache.js';
import {Fantawild, FANTAWILD_PARKS} from '../fantawild.js';

const TZ = 'Asia/Shanghai';
const WUHU = 19;
const QINGDAO = 21;
const API_ERROR = {error: {SortType: ['must be between 1 and 2147483647.']}, result: -4, code: -4, message: 'invalid'};

const item = (id: number, waitTime = 0) =>
  ({id, itemName: `Ride ${id}`, itemOpened: true, statusStr: null, waitTime, showTimeList: []});
const itemList = (...items: unknown[]) => ({data: items, result: 0, code: 0});
const hours = (startTime: string, endTime: string) => ({
  key: 'k',
  version: 'v',
  value: [{
    currentDate: '2026-12-28 00:00:00', startTime, endTime, activated: true,
    isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '',
  }],
});

type Answer = unknown | Error;

/** A park whose two requests are answered from `items` and `times`, by parkId, with a default. */
function chain(answers: {
  items?: Map<number, Answer>; times?: Map<number, Answer>;
  defaultItems?: (parkId: number) => Answer; defaultTimes?: Answer;
} = {}) {
  const dest: any = new Fantawild({config: {baseUrl: 'https://cdn.invalid', apiBaseUrl: 'https://api.invalid'}});
  const respond = (answer: Answer) => {
    if (answer instanceof Error) throw answer;
    return {json: async () => answer};
  };
  const items = answers.items ?? new Map<number, Answer>();
  const times = answers.times ?? new Map<number, Answer>();
  dest.fetchItemBusinessList = vi.fn(async (parkId: number) =>
    respond(items.has(parkId) ? items.get(parkId) : (answers.defaultItems ?? ((id) => itemList(item(id * 10, 20))))(parkId)));
  dest.fetchBusinessTime = vi.fn(async (parkId: number) =>
    respond(times.has(parkId) ? times.get(parkId) : (answers.defaultTimes ?? hours('09:30', '18:00'))));
  return {dest, items, times};
}

const down = () => new Error('HTTP request not OK: 503 Service Unavailable');
const ofPark = (rows: any[], parkId: number) =>
  rows.filter((r) => String(r.id).startsWith(`fantawild_attraction_${parkId}_`));

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  CacheLib.clearAll({includePersistent: true}); // the known rosters survive a plain clear
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-28T04:00:00Z')); // 12:00 in China, open 09:30-18:00
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('getItems', () => {
  test('a failed request rejects and is not kept: the next call asks again', async () => {
    const {dest, items} = chain({items: new Map([[WUHU, down()]])});
    await expect(dest.getItems(WUHU, TZ)).rejects.toThrow(/503/);
    items.set(WUHU, itemList(item(1)));
    await expect(dest.getItems(WUHU, TZ)).resolves.toHaveLength(1);
    expect(dest.fetchItemBusinessList).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['the API\'s own error body, served with HTTP 200', API_ERROR],
    ['an error code beside an empty list', {data: [], result: -4, code: -4}],
    ['no data', {result: 0, code: 0}],
    ['data that is not a list', {data: {}, result: 0, code: 0}],
    ['null', null],
  ])('%s is a failure, not an empty park', async (_label, body) => {
    const {dest} = chain({items: new Map([[WUHU, body]])});
    await expect(dest.getItems(WUHU, TZ)).rejects.toThrow(/item list.*19/i);
  });

  test('an empty list the API served as a good answer is an answer', async () => {
    const {dest} = chain({items: new Map([[WUHU, itemList()]])});
    await expect(dest.getItems(WUHU, TZ)).resolves.toEqual([]);
  });
});

describe('getSchedule', () => {
  test('a failed request rejects and is not kept: the next call asks again', async () => {
    const {dest, times} = chain({times: new Map([[WUHU, down()]])});
    await expect(dest.getSchedule(WUHU, TZ)).rejects.toThrow(/503/);
    times.set(WUHU, hours('09:30', '18:00'));
    await expect(dest.getSchedule(WUHU, TZ)).resolves.toHaveLength(1);
  });

  test.each([['no value list', {key: 'k'}], ['null', null]])('%s is a failure, not a closed park', async (_label, body) => {
    const {dest} = chain({times: new Map([[WUHU, body]])});
    await expect(dest.getSchedule(WUHU, TZ)).rejects.toThrow(/opening hours.*19/i);
  });

  test('a calendar the park left empty is an answer', async () => {
    const {dest} = chain({times: new Map([[WUHU, {key: 'k', value: []}]])});
    await expect(dest.getSchedule(WUHU, TZ)).resolves.toEqual([]);
  });
});

describe('live data', () => {
  /** Run once with everything healthy, so every park has a known roster, then let the minute pass. */
  async function warmed(setup: ReturnType<typeof chain>) {
    await setup.dest.getLiveData();
    vi.setSystemTime(new Date('2026-12-28T04:02:00Z'));
    return setup;
  }

  test('a park whose item list fails publishes nothing; the others are unaffected', async () => {
    const {dest, items} = await warmed(chain());
    items.set(WUHU, down());
    const live = await dest.getLiveData();

    expect(ofPark(live, WUHU)).toEqual([]);
    expect(ofPark(live, QINGDAO)).toMatchObject([{status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}}]);
    expect(live).toHaveLength(FANTAWILD_PARKS.length - 1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Fantawild Dreamland Wuhu.*503/));
  });

  test('a park whose opening hours fail publishes nothing: it does not read as shut', async () => {
    const {dest} = chain({times: new Map([[WUHU, down()]])});
    const live = await dest.getLiveData();
    expect(ofPark(live, WUHU)).toEqual([]);
    expect(live).toHaveLength(FANTAWILD_PARKS.length - 1);
    expect(live.every((l: any) => l.status === 'OPERATING')).toBe(true);
  });

  test('a park that answers with an empty list still closes the rides it is known to have', async () => {
    const {dest, items} = await warmed(chain());
    items.set(WUHU, itemList());
    expect(ofPark(await dest.getLiveData(), WUHU)).toMatchObject([{id: 'fantawild_attraction_19_190', status: 'CLOSED'}]);
  });

  test('every park failing rejects', async () => {
    const {dest} = chain({defaultItems: down});
    await expect(dest.getLiveData()).rejects.toThrow(/all 49 parks.*503/i);
  });

  test('every park\'s opening hours failing rejects', async () => {
    const {dest} = chain({defaultTimes: down()});
    await expect(dest.getLiveData()).rejects.toThrow(/all 49 parks.*503/i);
  });
});

describe('withheld rides: the ones a run could not read', () => {
  const ids = (dest: any) => [...dest.withheldIds()].sort();
  const later = (minutes: number) => vi.setSystemTime(new Date(Date.parse('2026-12-28T04:00:00Z') + minutes * 60_000));
  const twoRides = (id: number) => itemList(item(id * 10, 20), item(id * 10 + 1));

  test('nothing is withheld before the first run, or when every park answers', async () => {
    const {dest} = chain();
    expect(ids(dest)).toEqual([]);
    await dest.getLiveData();
    expect(ids(dest)).toEqual([]);
  });

  test.each([
    ['in opening hours', '2026-12-28T04:02:00Z'],
    ['at night, when every ride was last published CLOSED', '2026-12-28T15:31:00Z'],
  ])('a park whose item list fails %s has all its known rides named, and only its own', async (_label, at) => {
    const {dest, items} = chain({defaultItems: twoRides});
    await dest.getLiveData();
    vi.setSystemTime(new Date(at));
    items.set(WUHU, down());
    const live = await dest.getLiveData();
    expect(ofPark(live, WUHU)).toEqual([]);
    expect(ids(dest)).toEqual(['fantawild_attraction_19_190', 'fantawild_attraction_19_191']);
    expect(ofPark(live, QINGDAO)).toHaveLength(2);
  });

  test('a park whose opening hours fail has its rides named too', async () => {
    const {dest, times} = chain();
    await dest.getLiveData();
    vi.setSystemTime(new Date('2026-12-28T11:00:00Z')); // past the 6h the hours are kept
    times.set(WUHU, down());
    await dest.getLiveData();
    expect(ids(dest)).toEqual(['fantawild_attraction_19_190']);
  });

  test('published and withheld rides together are every ride a healthy run publishes', async () => {
    const {dest, items} = chain({defaultItems: twoRides});
    const healthy = (await dest.getLiveData()).map((l: any) => l.id).sort();
    later(2);
    items.set(WUHU, down());
    items.set(QINGDAO, API_ERROR);
    const published = (await dest.getLiveData()).map((l: any) => l.id);
    expect([...published, ...ids(dest)].sort()).toEqual(healthy);
  });

  test('the list is for the last run only: it empties once the park answers', async () => {
    const {dest, items} = chain();
    await dest.getLiveData();
    later(2);
    items.set(WUHU, down());
    await dest.getLiveData();
    expect(ids(dest)).toHaveLength(1);
    later(4);
    items.delete(WUHU);
    await dest.getLiveData();
    expect(ids(dest)).toEqual([]);
  });

  test('a run still under way does not disturb the last finished run\'s list', async () => {
    const {dest, items} = chain();
    await dest.getLiveData();
    later(2);
    items.set(WUHU, down());
    await dest.getLiveData();
    later(4);
    items.delete(WUHU);
    const next = dest.getLiveData();
    expect(ids(dest)).toHaveLength(1);
    await next;
    expect(ids(dest)).toEqual([]);
  });

  test('a park that answers is never named, even with no rides or with one gone', async () => {
    const {dest, items} = chain({defaultItems: twoRides});
    await dest.getLiveData();
    later(2);
    items.set(WUHU, itemList());
    items.set(QINGDAO, itemList(item(210, 20)));
    await dest.getLiveData();
    expect(ids(dest)).toEqual([]);
  });

  test('a listing that is not a ride is not named: it never had a live row', async () => {
    const {dest, items} = chain({items: new Map([[WUHU, itemList(item(190), {...item(191), itemName: '卡丁车【增值服务】'}, item(0))]])});
    await dest.getLiveData();
    later(2);
    items.set(WUHU, down());
    await dest.getLiveData();
    expect(ids(dest)).toEqual(['fantawild_attraction_19_190']);
  });

  test('a park that has never been read has no rides to name', async () => {
    const {dest} = chain({items: new Map([[WUHU, down()]])});
    await dest.getLiveData();
    expect(ids(dest)).toEqual([]);
  });
});

describe('entity list', () => {
  test('a failed park keeps the rides it is known to have', async () => {
    const {dest, items} = chain();
    const before = await dest.getEntities();
    vi.setSystemTime(new Date('2026-12-28T04:02:00Z'));
    items.set(WUHU, down());
    expect(await dest.getEntities()).toEqual(before);
    expect(ofPark(before, WUHU)).toHaveLength(1);
  });

  test('a failed park with no known rides rejects the list rather than publish the park empty', async () => {
    const {dest} = chain({items: new Map([[WUHU, down()]])});
    await expect(dest.getEntities()).rejects.toThrow(/503/);
  });

  test('a failure does not extend the life of the known roster', async () => {
    const {dest, items} = chain();
    await dest.getStableRoster(WUHU, TZ);
    const expiry = CacheLib.expiresAt('fantawild:roster:v1:19');
    expect(expiry).not.toBeNull();
    vi.setSystemTime(new Date('2026-12-28T04:02:00Z'));
    items.set(WUHU, down());
    await dest.getStableRoster(WUHU, TZ);
    expect(CacheLib.expiresAt('fantawild:roster:v1:19')).toBe(expiry);
  });
});

describe('schedules', () => {
  test('a park whose opening hours fail is left out; the others are published', async () => {
    const {dest} = chain({times: new Map([[WUHU, down()]])});
    const schedules = await dest.getSchedules();
    expect(schedules.map((s: any) => s.id)).not.toContain('fantawild_park_19');
    expect(schedules).toHaveLength(FANTAWILD_PARKS.length - 1);
    expect(schedules.every((s: any) => s.schedule.length === 1)).toBe(true);
  });

  test('a park with an empty calendar is published with no days', async () => {
    const {dest} = chain({times: new Map([[WUHU, {key: 'k', value: []}]])});
    const schedules = await dest.getSchedules();
    expect(schedules.find((s: any) => s.id === 'fantawild_park_19')).toEqual({id: 'fantawild_park_19', schedule: []});
  });

  test('every park failing rejects', async () => {
    const {dest} = chain({defaultTimes: down()});
    await expect(dest.getSchedules()).rejects.toThrow(/all 49 parks.*503/i);
  });
});
