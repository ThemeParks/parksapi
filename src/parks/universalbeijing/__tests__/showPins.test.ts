import {describe, it, expect, vi, afterEach, beforeEach} from 'vitest';
import {CacheLib} from '../../../cache.js';
import {PERSISTENT_KEY_FRAGMENTS} from '../../../cacheKeys.js';
import {
  UniversalStudiosBeijing,
  SHOW_PIN_TTL_SECONDS,
  showPinKey,
  stableShowPin,
} from '../universalbeijing.js';

/**
 * The perform list gives a show's position as the venue of the current day's
 * performance during opening hours and a default spot overnight, so the same
 * show's coordinates alternate between two points day to day. Each show (and
 * scare zone) is pinned to the first position seen, for 30 days.
 */

const DAY_VENUE = {latitude: '39.85674', longitude: '116.68088'};
const NIGHT_DEFAULT = {latitude: '39.85512', longitude: '116.67841'};

type Position = {latitude?: unknown; longitude?: unknown} | undefined;

function row(id: string, title: string, position: Position) {
  return {id, title, material_type: 'perform', gems_status: '1', is_closed: 0, position, show_time_arr: null};
}

const ATTRACTION = {id: 'ride1', title: 'A Ride', gems_status: '1', position: {latitude: 39.851, longitude: 116.671}};

function park(shows: unknown[], attractions: unknown[] = [ATTRACTION]): UniversalStudiosBeijing {
  const p = new UniversalStudiosBeijing();
  vi.spyOn(p as any, 'getAttractionData').mockResolvedValue(attractions);
  vi.spyOn(p as any, 'getShowData').mockResolvedValue(shows);
  return p;
}

async function locationOf(p: UniversalStudiosBeijing, id: string) {
  const entities = await p.getEntities();
  const e = entities.find((x) => x.id === id);
  expect(e, id).toBeDefined();
  return e!.location;
}

const START = Date.parse('2026-12-01T04:00:00Z');
let now: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  CacheLib.clearByClassName('UniversalStudiosBeijing', {includePersistent: true});
  now = vi.spyOn(Date, 'now').mockReturnValue(START);
});
afterEach(() => vi.restoreAllMocks());

describe('Universal Beijing stable show pins', () => {
  it('keeps the first position seen when a later feed moves the show', async () => {
    const first = await locationOf(park([row('parade', 'Universal on Parade', DAY_VENUE)]), 'parade');
    expect(first).toEqual({latitude: 39.85674, longitude: 116.68088});

    now.mockReturnValue(START + 14 * 60 * 60 * 1000); // overnight, later the same day
    const later = await locationOf(park([row('parade', 'Universal on Parade', NIGHT_DEFAULT)]), 'parade');
    expect(later).toEqual(first);
  });

  it('gives a new show its own position rather than another show\'s pin', async () => {
    await locationOf(park([row('parade', 'Universal on Parade', DAY_VENUE)]), 'parade');

    const p = park([
      row('parade', 'Universal on Parade', NIGHT_DEFAULT),
      row('halftime', "Universal's Halftime Show", NIGHT_DEFAULT),
    ]);
    const entities = await p.getEntities();
    expect(entities.find((e) => e.id === 'parade')!.location).toEqual({latitude: 39.85674, longitude: 116.68088});
    expect(entities.find((e) => e.id === 'halftime')!.location).toEqual({latitude: 39.85512, longitude: 116.67841});
  });

  it('leaves a show with no position without a location, and remembers nothing for it', async () => {
    const p = park([
      row('nopos', 'Gift of the Season', undefined),
      row('blank', 'Universal Pop: Winter Holiday', {latitude: '', longitude: ''}),
    ]);
    const entities = await p.getEntities();
    expect(entities.find((e) => e.id === 'nopos')!.location).toBeUndefined();
    expect(entities.find((e) => e.id === 'blank')!.location).toBeUndefined();
    expect(CacheLib.get(showPinKey('nopos'))).toBeNull();
    expect(CacheLib.get(showPinKey('blank'))).toBeNull();
  });

  it('keeps the pin through day 29 and takes the new position once 30 days have passed', async () => {
    await locationOf(park([row('parade', 'Universal on Parade', DAY_VENUE)]), 'parade');

    now.mockReturnValue(START + 29 * 24 * 60 * 60 * 1000);
    expect(await locationOf(park([row('parade', 'Universal on Parade', NIGHT_DEFAULT)]), 'parade'))
      .toEqual({latitude: 39.85674, longitude: 116.68088});

    now.mockReturnValue(START + (SHOW_PIN_TTL_SECONDS + 1) * 1000);
    expect(await locationOf(park([row('parade', 'Universal on Parade', NIGHT_DEFAULT)]), 'parade'))
      .toEqual({latitude: 39.85512, longitude: 116.67841});

    // ...and that new position is now the pin.
    now.mockReturnValue(START + (SHOW_PIN_TTL_SECONDS + 3600) * 1000);
    expect(await locationOf(park([row('parade', 'Universal on Parade', DAY_VENUE)]), 'parade'))
      .toEqual({latitude: 39.85512, longitude: 116.67841});
  });

  it('pins scare zones the same way', async () => {
    const id = 'zone1';
    await locationOf(park([row(id, 'Scare Zone: Underworld', DAY_VENUE)]), id);
    const later = await locationOf(park([row(id, 'Scare Zone: Underworld', NIGHT_DEFAULT)]), id);
    expect(later).toEqual({latitude: 39.85674, longitude: 116.68088});
  });

  it('leaves attraction locations following the feed', async () => {
    await locationOf(park([]), 'ride1');
    const moved = {...ATTRACTION, position: {latitude: 39.9, longitude: 116.7}};
    expect(await locationOf(park([], [moved]), 'ride1')).toEqual({latitude: 39.9, longitude: 116.7});
  });

  it('keeps a remembered pin when the feed drops the position', async () => {
    await locationOf(park([row('parade', 'Universal on Parade', DAY_VENUE)]), 'parade');
    expect(await locationOf(park([row('parade', 'Universal on Parade', undefined)]), 'parade'))
      .toEqual({latitude: 39.85674, longitude: 116.68088});
  });

  it('falls back to the feed position when the cache is unavailable', () => {
    vi.spyOn(CacheLib, 'get').mockImplementation(() => { throw new Error('cache down'); });
    vi.spyOn(CacheLib, 'set').mockImplementation(() => { throw new Error('cache down'); });
    expect(stableShowPin(row('parade', 'Universal on Parade', NIGHT_DEFAULT)))
      .toEqual({latitude: 39.85512, longitude: 116.67841});
  });

  it('ignores a stored value that is not a pin', () => {
    CacheLib.set(showPinKey('parade'), {latitude: 'x'}, 60);
    expect(stableShowPin(row('parade', 'Universal on Parade', DAY_VENUE)))
      .toEqual({latitude: 39.85674, longitude: 116.68088});
  });

  it('stores pins under a key that survives a routine cache flush', async () => {
    expect(PERSISTENT_KEY_FRAGMENTS.some((f) => showPinKey('x').includes(f))).toBe(true);

    await locationOf(park([row('parade', 'Universal on Parade', DAY_VENUE)]), 'parade');
    CacheLib.clearByClassName('UniversalStudiosBeijing');
    expect(await locationOf(park([row('parade', 'Universal on Parade', NIGHT_DEFAULT)]), 'parade'))
      .toEqual({latitude: 39.85674, longitude: 116.68088});
  });
});
