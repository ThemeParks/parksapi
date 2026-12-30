/**
 * A park's own point is often typed in by hand, and nothing else in the build
 * looks at it: a wrong one publishes a park kilometres from its rides. Where a
 * captured feed (or a coordinate snapshot shipped with the park) places the
 * rides, the park has to be within a few kilometres of the middle of them.
 */
import {describe, test, expect, beforeEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {CacheLib} from '../cache.js';
import {distanceKm, medianPoint, parkOffsets} from './helpers/parkLocation.js';
import {SilverDollarCity} from '../parks/hfe/hfe.js';
import {SixFlags} from '../parks/sixflags/sixflags.js';
import {Cotaland} from '../parks/cotaland/cotaland.js';
import {NagashimaSpaLand} from '../parks/platinummap/platinummap.js';
import {HuisTenBosch, hbFacilities, hbFeedDays} from '../parks/huistenbosch/huistenbosch.js';
import {Valleyfair} from '../parks/enchantedparks/valleyfair.js';
import {WorldsOfFun} from '../parks/enchantedparks/worldsoffun.js';
import {MichigansAdventure} from '../parks/enchantedparks/michigansadventure.js';
import {MidAmericaParks} from '../parks/enchantedparks/midamericaparks.js';
import {GreatEscapeParks} from '../parks/enchantedparks/greatescapeparks.js';
import {GalvestonIslandWaterpark} from '../parks/enchantedparks/galvestonislandwaterpark.js';

const MAX_KM = 3;

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../parks/${path}`, import.meta.url), 'utf8'));

/** Each park with the requests its entity list needs answered from a capture. */
const CAPTURED: Record<string, () => any> = {
  SilverDollarCity: () => {
    const {activities} = fixture('hfe/__tests__/fixtures/silverdollarcity-shows-2026-09-12.json');
    return Object.assign(new SilverDollarCity(), {getActivities: async () => activities, getSchedule: async () => []});
  },
  SixFlags: () => {
    const {parks, poi} = fixture('sixflags/__tests__/fixtures/standalone-water-parks-2026-12-25.json');
    return Object.assign(new SixFlags(), {getParkData: async () => parks, getPOI: async (id: number) => poi[id]});
  },
  Cotaland: () => {
    const {data} = fixture('cotaland/__tests__/fixtures/pointsOfInterest.json');
    return Object.assign(new Cotaland(), {getPointsOfInterest: async () => data});
  },
  NagashimaSpaLand: () => {
    const {spots} = fixture('platinummap/__tests__/fixtures/nagashima-after-close-2026-12-14.json');
    // Only a ride's own record, captured the next day, says what kind of status it has.
    const {records} = fixture('platinummap/__tests__/fixtures/nagashima-inside-hours-2026-12-15.json');
    for (const spot of spots) spot.statusKind = records[spot.id]?.spotOperationalStatusType;
    return Object.assign(new NagashimaSpaLand(), {getSpots: async () => spots});
  },
  HuisTenBosch: () => {
    const {data} = fixture('huistenbosch/__tests__/fixtures/init-park-shut.json');
    return Object.assign(new HuisTenBosch(), {
      getInit: async () => ({facilities: hbFacilities(data), days: hbFeedDays(data)}),
    });
  },
};

describe('a park is where its rides are', () => {
  beforeEach(() => {
    CacheLib.clearAll();
  });

  test.each(Object.entries(CAPTURED))('%s', async (_name, build) => {
    const offsets = parkOffsets(await build().getEntities());
    expect(offsets.length).toBeGreaterThan(0);
    for (const park of offsets) {
      expect(park.children, `${park.id} children with a place`).toBeGreaterThan(2);
      expect(park.km, `${park.id} is ${park.km.toFixed(1)} km from its rides`).toBeLessThan(MAX_KM);
    }
  });

  test.each([
    Valleyfair, WorldsOfFun, MichigansAdventure, MidAmericaParks, GreatEscapeParks, GalvestonIslandWaterpark,
  ])('$name', (ParkClass) => {
    const park = new ParkClass() as any;
    const rides = medianPoint(Object.values(park.attractionLocations));
    for (const at of [park.destinationLocation, park.themePark?.location, park.waterPark?.location]) {
      if (at) expect(distanceKm(at, rides)).toBeLessThan(MAX_KM);
    }
  });
});

describe('the check itself', () => {
  const park = (latitude: number, longitude: number) => ({id: 'p', entityType: 'PARK', location: {latitude, longitude}});
  const ride = (latitude: number, longitude: number) => ({id: 'r', entityType: 'ATTRACTION', parentId: 'p', location: {latitude, longitude}});

  test('reports a park that is a tenth of a degree north of its rides', () => {
    const [offset] = parkOffsets([park(48.1, 4), ride(48, 4), ride(48, 4), ride(48, 4)] as any);
    expect(offset.km).toBeCloseTo(11.1, 1);
  });

  test('one mistyped ride does not move the median', () => {
    const [offset] = parkOffsets([park(48, 4), ride(48.001, 4), ride(48.001, 4), ride(12, 4)] as any);
    expect(offset.km).toBeLessThan(0.2);
  });

  test('a ride left at the park\'s own point is not counted', () => {
    const [offset] = parkOffsets([park(48, 4), ride(48, 4), ride(48.1, 4)] as any);
    expect(offset.children).toBe(1);
    expect(offset.km).toBeGreaterThan(MAX_KM);
  });
});
