/**
 * Paultons' CMS keeps places it has retired in the feed with status "archived".
 * In May 2026 an editor created a second "Raven", archived it five minutes
 * later, and it became a second ride entity that never had a wait time.
 */
import {describe, expect, test} from 'vitest';
import {PaultonsPark} from '../paultonspark.js';

type POI = Awaited<ReturnType<PaultonsPark['getPOIData']>>[number];
type QueueTime = Awaited<ReturnType<PaultonsPark['getQueueTimes']>>[number];

const poi = (id: number, title: string, status: string, extra: Record<string, unknown> = {}) =>
  ({id, title, status, type: 'ride', ...extra}) as unknown as POI;

function parkWith(pois: POI[], queue: QueueTime[] = []): PaultonsPark {
  const park = new PaultonsPark();
  park.getPOIData = async () => pois;
  park.getQueueTimes = async () => queue;
  return park;
}

async function placeIds(pois: POI[]): Promise<string[]> {
  const entities = await parkWith(pois).getEntities();
  return entities.filter(e => e.entityType !== 'DESTINATION' && e.entityType !== 'PARK').map(e => e.id);
}

const RAVEN = poi(37, 'Raven', 'published', {orms_id: 2});
const ARCHIVED_RAVEN = poi(169, 'Raven', 'archived', {orms_id: null});

describe('archived copies of a listed place', () => {
  test('the archived Raven is left out, whichever comes first in the feed', async () => {
    expect(await placeIds([RAVEN, ARCHIVED_RAVEN])).toEqual(['37']);
    expect(await placeIds([ARCHIVED_RAVEN, RAVEN])).toEqual(['37']);
  });

  test('case and spacing in the title do not hide the copy', async () => {
    expect(await placeIds([RAVEN, poi(169, ' raven ', 'archived')])).toEqual(['37']);
  });

  test('a hidden original still counts: the CMS hides rides out of season', async () => {
    expect(await placeIds([poi(39, 'EDGE', 'hidden'), poi(170, 'EDGE', 'archived')])).toEqual(['39']);
  });

  test('an archived place with no other copy stays', async () => {
    const show = poi(137, "Santa's Storytime", 'archived', {type: 'show'});
    expect(await placeIds([RAVEN, show])).toEqual(['37', '137']);
  });

  test('hidden places stay', async () => {
    expect(await placeIds([RAVEN, poi(39, 'EDGE', 'hidden')])).toEqual(['37', '39']);
  });

  test('two copies that are both archived both stay: nothing says which is the real one', async () => {
    expect(await placeIds([RAVEN, poi(1, 'Old Ride', 'archived'), poi(2, 'Old Ride', 'archived')]))
      .toEqual(['37', '1', '2']);
  });

  test('two copies that are both listed both stay', async () => {
    expect(await placeIds([RAVEN, poi(200, 'Raven', 'published')])).toEqual(['37', '200']);
  });

  test('the same title on another kind of place is not a copy', async () => {
    expect(await placeIds([RAVEN, poi(171, 'Raven', 'archived', {type: 'restaurant'})])).toEqual(['37', '171']);
  });

  test('a place with no status is kept, and one with no title does not throw', async () => {
    const noStatus = {id: 5, title: 'Raven', type: 'ride'} as unknown as POI;
    const noTitle = {id: 6, title: null, type: 'ride', status: 'archived'} as unknown as POI;
    expect(await placeIds([RAVEN, noStatus, noTitle])).toEqual(['37', '5', '6']);
  });
});

describe('live data', () => {
  const OPEN = {rideId: 2, statusOpen: true, queueTime: 5} as QueueTime;

  test('Raven keeps its wait time', async () => {
    const live = await parkWith([RAVEN, ARCHIVED_RAVEN], [OPEN]).getLiveData();
    expect(live).toEqual([{id: '37', status: 'OPERATING', queue: {STANDBY: {waitTime: 5}}}]);
  });

  test('an archived copy carrying the same queue number does not take the wait time', async () => {
    const live = await parkWith([RAVEN, poi(169, 'Raven', 'archived', {orms_id: 2})], [OPEN]).getLiveData();
    expect(live.map(l => l.id)).toEqual(['37']);
  });
});
