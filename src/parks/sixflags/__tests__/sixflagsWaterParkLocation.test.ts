/**
 * A water park run beside a theme park hangs off that theme park's destination.
 * Some have their rows in the theme park's POI list; the rest have a list of
 * their own. Only the first kind was looked up when the water park itself was
 * placed, so the second kind took the theme park's point: Hurricane Harbor
 * Oklahoma City was published at Frontier City, 19 km from its own slides.
 */
import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {SixFlags} from '../sixflags.js';
import {CacheLib} from '../../../cache.js';

const CAPTURE = JSON.parse(readFileSync(
  new URL('./fixtures/standalone-water-parks-2026-12-25.json', import.meta.url), 'utf8',
));

const poi = (fimsId: string, parkId: number, venueId: number, latitude: string, longitude: string) =>
  ({fimsId, name: fimsId, parkId, venueId, location: {latitude, longitude}});

class Probe extends SixFlags {
  constructor(private parks: any[], private lists: Record<string, any[]>) {
    super();
  }

  override async getParkData(): Promise<any> {
    return this.parks;
  }

  override async fetchPOI(parkId: number): Promise<any> {
    const rows = this.lists[parkId];
    if (!rows) throw new Error(`GET https://example.invalid/poi/park/${parkId}: HTTP request not OK: 404 Not Found\n`);
    return {json: async () => rows};
  }
}

const locate = async (probe: Probe, id: string) => (await probe.getEntities()).find(e => e.id === id)?.location;

beforeEach(() => {
  CacheLib.clearByClassName('Probe');
  CacheLib.clearByClassName('SixFlags');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the captured lists', () => {
  test.each([
    ['sixflags_park_HHOKC', 35.4610, -97.5885],
    ['sixflags_park_HHAR', 32.7612, -97.0833],
    ['sixflags_park_SFFC', 35.5848, -97.4406],
    ['sixflags_park_SFOT', 32.7568, -97.0698],
  ])('%s sits among its own rides', async (id, latitude, longitude) => {
    const at = await locate(new Probe(CAPTURE.parks, CAPTURE.poi), id);
    expect(at?.latitude).toBeCloseTo(latitude, 3);
    expect(at?.longitude).toBeCloseTo(longitude, 3);
  });
});

describe('where a water park is placed', () => {
  const PARKS = [{
    parkId: 943, code: 'SFFC', name: 'Theme',
    waterParks: [{parkId: 944, code: 'HHOKC', name: 'Water', label: 'Water Park'}],
  }];
  const THEME = poi('RIDE-943-1', 943, 1, '35.58', '-97.44');
  const WATER = 'sixflags_park_HHOKC';

  test('from its rows in the theme park\'s list', async () => {
    const probe = new Probe(PARKS, {943: [THEME, poi('RIDE-944-1', 944, 1, '35.46', '-97.58')]});
    expect(await locate(probe, WATER)).toEqual({latitude: 35.46, longitude: -97.58});
  });

  test('from its own list when the theme park\'s has no rows for it', async () => {
    const probe = new Probe(PARKS, {943: [THEME], 944: [poi('RIDE-944-1', 944, 1, '35.46', '-97.58')]});
    expect(await locate(probe, WATER)).toEqual({latitude: 35.46, longitude: -97.58});
  });

  test('its rides decide, not its other points', async () => {
    const probe = new Probe(PARKS, {
      943: [THEME],
      944: [poi('RIDE-944-1', 944, 1, '35.46', '-97.58'), poi('REST-944-1', 944, 4, '35.47', '-97.59')],
    });
    expect(await locate(probe, WATER)).toEqual({latitude: 35.46, longitude: -97.58});
  });

  test('from its other points when no ride has a place', async () => {
    const probe = new Probe(PARKS, {
      943: [THEME],
      944: [poi('RIDE-944-1', 944, 1, '0', '0'), poi('REST-944-1', 944, 4, '35.47', '-97.59')],
    });
    expect(await locate(probe, WATER)).toEqual({latitude: 35.47, longitude: -97.59});
  });

  test('at the theme park when nothing in it has a place', async () => {
    const probe = new Probe(PARKS, {943: [THEME], 944: [poi('RIDE-944-1', 944, 1, '0', '0')]});
    expect(await locate(probe, WATER)).toEqual({latitude: 35.58, longitude: -97.44});
  });
});
