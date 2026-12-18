import {describe, test, expect, beforeEach, afterEach, afterAll, vi} from 'vitest';
import {
  Futuroscope,
  findPartialPOIReason,
  liveCoverage,
  POI_LAST_GOOD_KEY,
  POI_MIN_LIVE_COVERAGE,
  type FuturoscopePOIItem,
} from '../futuroscope.js';
import {CacheLib} from '../../../cache.js';
import {PERSISTENT_KEY_FRAGMENTS} from '../../../cacheKeys.js';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport} from '../../../httpProxy.js';

/**
 * The POI endpoint sometimes answers with a partial list: whole spaces
 * missing, or only a few items. These tests pin that such an answer never
 * reaches the entity list while a full one is on record, and that it is not
 * cached for long.
 *
 * Fixtures are synthetic: three made-up spaces, a few attractions each, plus
 * some non-attraction POIs that the checks must ignore.
 */

const poi = (id: number, space: string, type = 'attraction'): FuturoscopePOIItem => ({
  id, title: `Item ${id}`, type, space, latitude: '46.6', longitude: '0.36',
});

const NORTH = [101, 102, 103, 104, 105].map((id) => poi(id, 'north'));
const SOUTH = [201, 202, 203, 204].map((id) => poi(id, 'south'));
const EAST = [poi(301, 'east')];
const OTHER = [poi(901, 'north', 'restaurant'), poi(902, 'south', 'shop'), poi(903, 'east', 'toilets')];
const FULL = [...NORTH, ...SOUTH, ...EAST, ...OTHER];
const FULL_IDS = FULL.filter((p) => p.type === 'attraction').map((p) => String(p.id)).sort();

/**
 * A live feed (the realtime endpoint) for a list of POIs: one active row per
 * POI, plus what the real feed also carries: rows with status 0 that are never
 * in the POI list, and one active id the POI list does not hold. A full list
 * therefore covers 13 of 14 active ids, just over the threshold.
 */
const liveFor = (list: FuturoscopePOIItem[]) => [
  ...list.map((p, i) => ({id: p.id, status: i % 3 === 0 ? 6 : 1})),
  {id: 990, status: 0},
  {id: 991, status: 0},
  {id: 995, status: 1},
];
const LIVE_FULL = liveFor(FULL);
const PARTIAL = [...NORTH, ...OTHER];
const PARTIAL_IDS = NORTH.map((x) => String(x.id)).sort();
const LIVE_DOWN = () => new Error('live feed unavailable');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Fake only `Date`, so cache lifetimes can be stepped through. */
const clockAt = (iso: string) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date(iso));
};
const later = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));

/**
 * A park whose POI request is replaced by `answer`, and its live feed by
 * `live`, both read on every call (an `Error` is thrown). The live feed is
 * unavailable unless a test gives one, which leaves only the comparison with
 * the last good list. Built from instance config so a FUTUROSCOPE_* variable
 * in the shell cannot point it at a real host.
 */
function park(answer: () => any, live: () => any = LIVE_DOWN) {
  const p: any = new Futuroscope({config: {baseURL: 'http://127.0.0.1:9'}});
  const calls = {n: 0};
  p.fetchPOIData = async () => {
    calls.n++;
    const body = answer();
    if (body instanceof Error) throw body;
    return {json: async () => body};
  };
  p.getRawLiveData = async () => {
    const rows = live();
    if (rows instanceof Error) throw rows;
    return rows;
  };
  return {p, calls};
}

const attractionIds = async (p: any) => (await p.getEntities())
  .filter((e: any) => e.entityType === 'ATTRACTION').map((e: any) => e.id).sort();

const lastGoodIds = () => ((CacheLib.get(POI_LAST_GOOD_KEY) as FuturoscopePOIItem[] | null) ?? [])
  .filter((p) => p.type === 'attraction').map((p) => String(p.id)).sort();

describe('findPartialPOIReason', () => {
  test('a list as full as the last good one passes', () => {
    expect(findPartialPOIReason(FULL, FULL)).toBeNull();
  });

  test('a list missing a whole space is partial, even a one-attraction space', () => {
    const noEast = FULL.filter((p) => p.space !== 'east');
    expect(findPartialPOIReason(noEast, FULL)).toMatch(/east/);
  });

  test('only one space, as the API has been seen to answer, is partial', () => {
    expect(findPartialPOIReason([...NORTH], FULL)).toMatch(/south/);
  });

  test('fewer than 70% of the attractions is partial, exactly 70% passes', () => {
    // 10 attractions on record: 7 pass, 6 do not. Every space kept.
    const keep = (ids: number[]) => FULL.filter((p) => p.type !== 'attraction' || ids.includes(p.id));
    expect(findPartialPOIReason(keep([101, 102, 103, 201, 202, 203, 301]), FULL)).toBeNull();
    expect(findPartialPOIReason(keep([101, 102, 201, 202, 203, 301]), FULL)).toMatch(/6 attractions/);
  });

  test('non-attraction POIs do not count', () => {
    const lost = FULL.filter((p) => p.type === 'attraction');
    expect(findPartialPOIReason(lost, FULL)).toBeNull();
    // A list padded with shops is still short of attractions.
    expect(findPartialPOIReason([...NORTH.slice(0, 2), ...SOUTH.slice(0, 1), ...EAST, ...OTHER], FULL))
      .toMatch(/4 attractions/);
  });

  test('a new space or extra attractions are not partial', () => {
    expect(findPartialPOIReason([...FULL, poi(401, 'west')], FULL)).toBeNull();
  });

  test('if the API stops sending space at all, only the count is checked', () => {
    const noSpace = FULL.map(({space: _space, ...rest}) => rest);
    expect(findPartialPOIReason(noSpace, FULL)).toBeNull();
  });
});

describe('Futuroscope POI list — partial answers fall back to the last good list', () => {
  beforeEach(() => CacheLib.clear({includePersistent: true}));
  afterEach(() => {
    CacheLib.clear({includePersistent: true});
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('a full answer is published and stored as the last good list', async () => {
    const {p} = park(() => ({poi: FULL}));
    expect(await attractionIds(p)).toEqual(FULL_IDS);
    expect(lastGoodIds()).toEqual(FULL_IDS);
  });

  test('an answer missing a whole space falls back to the last good list', async () => {
    clockAt('2026-06-01T08:00:00Z');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    await p.getEntities(); // first answer, stored, cached 5 minutes
    later(6 * MIN);
    await p.getEntities(); // second full answer, passes the comparison

    body = {poi: [...NORTH, ...OTHER]};
    later(13 * HOUR);
    expect(await attractionIds(p)).toEqual(FULL_IDS);
    expect(lastGoodIds()).toEqual(FULL_IDS);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/looks partial/));
  });

  test('an answer under 70% of the attractions falls back', async () => {
    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    await p.getEntities();

    // Every space present, but only 5 of 10 attractions.
    body = {poi: [...NORTH.slice(0, 2), ...SOUTH.slice(0, 2), ...EAST, ...OTHER]};
    later(6 * MIN);
    expect(await attractionIds(p)).toEqual(FULL_IDS);
  });

  test('live data keeps the attractions a partial answer dropped', async () => {
    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    p.getRawLiveData = async () => [
      {id: 101, status: 3, infos: {textCard: '10 min'}},
      {id: 201, status: 3, infos: {textCard: '25 min'}},
    ];
    await p.getEntities();

    body = {poi: [...NORTH, ...OTHER]};
    later(6 * MIN);
    const live = await p.getLiveData();
    expect(live.map((l: any) => l.id).sort()).toEqual(['101', '201']);
  });

  test('a partial answer is retried within minutes, and a full one then replaces the last good list', async () => {
    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    let live = LIVE_FULL;
    const {p, calls} = park(() => body, () => live);
    await p.getEntities();
    later(6 * MIN);
    await p.getEntities();

    body = {poi: [...SOUTH, ...OTHER]};
    later(13 * HOUR);
    expect(await attractionIds(p)).toEqual(FULL_IDS);
    const afterPartial = calls.n;

    // Within the short window the fallback is served from cache.
    later(2 * MIN);
    await p.getEntities();
    expect(calls.n).toBe(afterPartial);

    // Minutes later, not 12 hours, the API is asked again. Its full answer
    // carries a new attraction and drops one, and both changes show up.
    const NEW = [...FULL.filter((x) => x.id !== 105), poi(106, 'north')];
    body = {poi: NEW};
    live = liveFor(NEW);
    later(4 * MIN);
    const ids = await attractionIds(p);
    expect(calls.n).toBe(afterPartial + 1);
    expect(ids).toContain('106');
    expect(ids).not.toContain('105');
    expect(lastGoodIds()).toEqual(ids);

    // A trusted answer is cached for hours again.
    later(6 * HOUR);
    await p.getEntities();
    expect(calls.n).toBe(afterPartial + 1);
  });

  test('a partial answer is never stored as the last good list', async () => {
    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    await p.getEntities();
    const stored = CacheLib.expiresAt(POI_LAST_GOOD_KEY);

    body = {poi: [...NORTH, ...OTHER]};
    for (let i = 0; i < 5; i++) {
      later(6 * MIN);
      await p.getEntities();
    }
    expect(lastGoodIds()).toEqual(FULL_IDS);
    // Not rewritten either, so its expiry did not move.
    expect(CacheLib.expiresAt(POI_LAST_GOOD_KEY)).toBe(stored);
  });

  test('with no last good list and no live feed, a partial answer is accepted (fails open) and checked again soon', async () => {
    clockAt('2026-06-01T08:00:00Z');
    let body: any = {poi: [...NORTH, ...OTHER]};
    const {p, calls} = park(() => body);
    expect(await attractionIds(p)).toEqual(NORTH.map((x) => String(x.id)).sort());

    // Cached for minutes only, and the full answer that follows replaces it.
    body = {poi: FULL};
    later(6 * MIN);
    expect(await attractionIds(p)).toEqual(FULL_IDS);
    expect(calls.n).toBe(2);
    expect(lastGoodIds()).toEqual(FULL_IDS);
  });

  test('an empty, unparseable or failed answer falls back to the last good list', async () => {
    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    await p.getEntities();

    for (const bad of [{poi: []}, {error: 'oops'}, null, {poi: OTHER}, new Error('HTTP 502')]) {
      body = bad;
      later(6 * MIN);
      expect(await attractionIds(p)).toEqual(FULL_IDS);
    }
    expect(lastGoodIds()).toEqual(FULL_IDS);
  });

  test('with no last good list, an empty or failed answer throws rather than publish no attractions', async () => {
    clockAt('2026-06-01T08:00:00Z');
    let body: any = {poi: []};
    const {p} = park(() => body);
    await expect(p.getPOIData()).rejects.toThrow(/held no attractions/);
    body = new Error('HTTP 502');
    later(6 * MIN);
    await expect(p.getPOIData()).rejects.toThrow(/HTTP 502/);
    expect(CacheLib.get(POI_LAST_GOOD_KEY)).toBeNull();
  });

  test('a space gone for longer than the last good list lives is accepted as the new list', async () => {
    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    await p.getEntities();

    // The park really closes the east space for good.
    body = {poi: FULL.filter((x) => x.space !== 'east')};
    later(6 * DAY);
    expect(await attractionIds(p)).toContain('301');

    later(1 * DAY + HOUR);
    expect(await attractionIds(p)).not.toContain('301');
    expect(lastGoodIds()).not.toContain('301');
  });

  test('the last good list is persistent state, kept by a routine cache flush', async () => {
    expect(PERSISTENT_KEY_FRAGMENTS.some((f) => POI_LAST_GOOD_KEY.includes(f))).toBe(true);

    clockAt('2026-06-01T08:00:00Z');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    const {p} = park(() => body);
    await p.getEntities();

    // An operator flush drops the cached list but not the record, so a
    // partial answer straight after it still falls back.
    CacheLib.clear();
    expect(CacheLib.get(POI_LAST_GOOD_KEY)).not.toBeNull();
    body = {poi: [...NORTH, ...OTHER]};
    expect(await attractionIds(p)).toEqual(FULL_IDS);
  });
});

describe('liveCoverage', () => {
  test('the share of active live ids found in the POI list, every POI type counted', () => {
    expect(liveCoverage(FULL, LIVE_FULL)).toBeCloseTo(13 / 14);
    expect(liveCoverage(FULL, LIVE_FULL)!).toBeGreaterThanOrEqual(POI_MIN_LIVE_COVERAGE);
    expect(liveCoverage(PARTIAL, LIVE_FULL)).toBeCloseTo(8 / 14);
    // Counting attractions only would reject a full list.
    expect(liveCoverage(FULL.filter((p) => p.type === 'attraction'), LIVE_FULL)!)
      .toBeLessThan(POI_MIN_LIVE_COVERAGE);
  });

  test('rows with status 0 are ignored', () => {
    const live = [{id: 101, status: 1}, {id: 102, status: 0}, {id: 999, status: 0}];
    expect(liveCoverage([poi(101, 'north')], live)).toBe(1);
  });

  test('ids match across number and string', () => {
    expect(liveCoverage([poi(101, 'north')], [{id: '101', status: 1}])).toBe(1);
  });

  test('null when there is nothing to measure against', () => {
    expect(liveCoverage(FULL, [])).toBeNull();
    expect(liveCoverage(FULL, [{id: 101, status: 0}])).toBeNull();
    expect(liveCoverage(FULL, null)).toBeNull();
    expect(liveCoverage(FULL, {poi: FULL} as any)).toBeNull();
  });
});

describe('Futuroscope POI list — the live feed decides whether a list is complete', () => {
  beforeEach(() => CacheLib.clear({includePersistent: true}));
  afterEach(() => {
    CacheLib.clear({includePersistent: true});
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('a full first answer covering the live feed is trusted for hours and stored', async () => {
    clockAt('2026-06-01T08:00:00Z');
    const {p, calls} = park(() => ({poi: FULL}), () => LIVE_FULL);
    const result = await p.getPOIData();
    expect(result.complete).toBe(true);
    expect(lastGoodIds()).toEqual(FULL_IDS);

    later(6 * HOUR);
    await p.getPOIData();
    expect(calls.n).toBe(1);
  });

  test('a partial first answer with a live feed throws, and nothing is stored', async () => {
    clockAt('2026-06-01T08:00:00Z');
    const {p} = park(() => ({poi: PARTIAL}), () => LIVE_FULL);
    await expect(p.getPOIData()).rejects.toThrow(/live feed/);
    await expect(p.getEntities()).rejects.toThrow(/live feed/);
    expect(CacheLib.get(POI_LAST_GOOD_KEY)).toBeNull();
  });

  test('a partial first answer without a live feed is never trusted for long, even when repeated', async () => {
    // The hole in the first guard: a partial first answer became the baseline,
    // the same partial answer then passed the comparison against itself, and
    // was cached for 12 hours.
    clockAt('2026-06-01T08:00:00Z');
    const {p, calls} = park(() => ({poi: PARTIAL}));
    const first = await p.getPOIData();
    expect(first.complete).toBe(false);
    expect(lastGoodIds()).toEqual(PARTIAL_IDS);

    later(6 * MIN);
    const second = await p.getPOIData();
    expect(calls.n).toBe(2);
    expect(second.complete).toBe(false);

    // Still asked again within minutes.
    later(6 * MIN);
    await p.getPOIData();
    expect(calls.n).toBe(3);
  });

  test('a partial answer is rejected even when the last good list is the same partial list', async () => {
    clockAt('2026-06-01T08:00:00Z');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    CacheLib.set(POI_LAST_GOOD_KEY, PARTIAL, 60 * 60 * 24 * 7);
    const stored = CacheLib.expiresAt(POI_LAST_GOOD_KEY);
    // The comparison alone would accept it.
    expect(findPartialPOIReason(PARTIAL, PARTIAL)).toBeNull();

    let body: any = {poi: PARTIAL};
    const {p, calls} = park(() => body, () => LIVE_FULL);
    later(MIN);
    const result = await p.getPOIData();
    expect(result.complete).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/looks partial/));
    // Not rewritten, so its expiry did not move.
    expect(CacheLib.expiresAt(POI_LAST_GOOD_KEY)).toBe(stored);

    // Retried within minutes, and the full answer replaces it for hours.
    body = {poi: FULL};
    later(6 * MIN);
    expect(await attractionIds(p)).toEqual(FULL_IDS);
    expect(lastGoodIds()).toEqual(FULL_IDS);
    later(6 * HOUR);
    await p.getEntities();
    expect(calls.n).toBe(2);
  });

  test('a list smaller than the last good one is accepted when the live feed agrees', async () => {
    clockAt('2026-06-01T08:00:00Z');
    let body: any = {poi: FULL};
    let live = LIVE_FULL;
    const {p} = park(() => body, () => live);
    await p.getPOIData();

    // The park really closes the east space; the live feed drops it too.
    const noEast = FULL.filter((x) => x.space !== 'east');
    expect(findPartialPOIReason(noEast, FULL)).toMatch(/east/);
    body = {poi: noEast};
    live = liveFor(noEast);
    later(13 * HOUR);
    const result = await p.getPOIData();
    expect(result.complete).toBe(true);
    expect(await attractionIds(p)).not.toContain('301');
    expect(lastGoodIds()).not.toContain('301');
  });

  test('a live feed that throws falls back to the comparison and never throws itself', async () => {
    clockAt('2026-06-01T08:00:00Z');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let body: any = {poi: FULL};
    let live: () => any = () => LIVE_FULL;
    const {p} = park(() => body, () => live());
    await p.getPOIData();

    live = LIVE_DOWN;
    body = {poi: PARTIAL};
    later(13 * HOUR);
    const fallback = await p.getPOIData();
    expect(fallback.complete).toBe(false);
    expect(fallback.poi.filter((x: any) => x.type === 'attraction').map((x: any) => String(x.id)).sort())
      .toEqual(FULL_IDS);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/live feed unavailable/));

    // A full answer passes the comparison and is stored, but only for minutes.
    body = {poi: FULL};
    later(6 * MIN);
    const accepted = await p.getPOIData();
    expect(accepted.complete).toBe(false);
    expect(lastGoodIds()).toEqual(FULL_IDS);
  });
});

/**
 * Through the real `@http` layer, with only the network replaced. The POI
 * request must not be HTTP-cached, or a retry after a partial answer would
 * be served the same partial body again. The clock is left real: a frozen one
 * also freezes the HTTP queue. Kept last because it stops the shared queue.
 */
describe('Futuroscope POI list — the HTTP layer does not keep a partial answer', () => {
  afterEach(() => {
    setHttpTransport(null);
    CacheLib.clear({includePersistent: true});
    vi.restoreAllMocks();
  });
  afterAll(() => stopHttpQueue());

  test('the retry after a partial answer reaches the network and gets the full list', async () => {
    CacheLib.clear({includePersistent: true});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p: any = new Futuroscope({config: {baseURL: 'http://127.0.0.1:9'}});
    p.getAPIToken = async () => 'test-token';

    let body: any = {poi: FULL};
    let poiCalls = 0;
    setHttpTransport(async (request) => {
      const url = String(request.url);
      if (url.endsWith('/api/poi')) poiCalls++;
      const answer = url.includes('get-realtime-datas') ? [] : body;
      return new Response(JSON.stringify(answer), {status: 200, headers: {'content-type': 'application/json'}});
    });

    expect(await attractionIds(p)).toEqual(FULL_IDS);

    // The method cache lapses (as it would after a few minutes) and the API
    // now answers short.
    body = {poi: [...NORTH, ...OTHER]};
    CacheLib.clearMatching('Futuroscope', {contains: 'getPOIData'});
    expect(await attractionIds(p)).toEqual(FULL_IDS);

    // Lapses again; the API is back to a full list with a new attraction. The
    // request must reach the network, not an HTTP-cached partial body.
    body = {poi: [...FULL, poi(107, 'north')]};
    CacheLib.clearMatching('Futuroscope', {contains: 'getPOIData'});
    const before = poiCalls;
    expect(await attractionIds(p)).toEqual([...FULL_IDS, '107'].sort());
    expect(poiCalls).toBe(before + 1);
    expect(poiCalls).toBe(3);
  }, 20000);

  test('a response row an earlier build cached for the POI request is not read', async () => {
    // An earlier build HTTP-cached this request. The current one never writes
    // that cache, but a row left behind would still be read without the bypass.
    CacheLib.clear({includePersistent: true});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p: any = new Futuroscope({config: {baseURL: 'http://127.0.0.1:9'}});
    p.getAPIToken = async () => 'test-token';

    let body: any = {poi: PARTIAL};
    let poiCalls = 0;
    setHttpTransport(async (request) => {
      const url = String(request.url);
      if (url.endsWith('/api/poi')) poiCalls++;
      const answer = url.includes('get-realtime-datas') ? LIVE_FULL : body;
      return new Response(JSON.stringify(answer), {status: 200, headers: {'content-type': 'application/json'}});
    });

    // Let the HTTP layer write the row itself, as the earlier build did.
    const envKey = 'FUTUROSCOPE_FETCHPOIDATA_CACHESECONDS';
    process.env[envKey] = String(60 * 60 * 12);
    try {
      await (await p.fetchPOIData()).json();
    } finally {
      delete process.env[envKey];
    }
    expect(poiCalls).toBe(1);

    // Control: an ordinary call is served the cached partial body.
    body = {poi: FULL};
    const cached = await (await p.fetchPOIData()).json();
    expect(cached.poi).toHaveLength(PARTIAL.length);
    expect(poiCalls).toBe(1);

    // getPOIData goes to the network and gets the full list.
    const result = await p.getPOIData();
    expect(poiCalls).toBe(2);
    expect(result.complete).toBe(true);
    expect(await attractionIds(p)).toEqual(FULL_IDS);
  }, 20000);
});
