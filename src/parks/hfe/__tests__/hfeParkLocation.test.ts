/**
 * Silver Dollar City's point used to be about 8 km from the park. The
 * activity feed places the Hospitality House, the building guests walk through
 * at the entrance, and that is the point used now.
 */
import {test, expect} from 'vitest';
import {SilverDollarCity, Dollywood, Kennywood, KentuckyKingdom} from '../hfe.js';

const locationOf = async (park: {getDestinations(): Promise<any[]>}) => (await park.getDestinations())[0].location;

test('Silver Dollar City sits at its entrance', async () => {
  const park = new SilverDollarCity();
  park.getActivities = async () => [];
  park.getSchedule = async () => [];
  const entrance = {latitude: 36.667675, longitude: -93.339741};
  expect(await locationOf(park)).toEqual(entrance);
  expect((await (park as any).buildEntityList())[0].location).toEqual(entrance);
});

test('the other parks of the class keep their own points', async () => {
  expect(await locationOf(new Dollywood())).toEqual({latitude: 35.794496, longitude: -83.530368});
  const points = await Promise.all([Dollywood, SilverDollarCity, Kennywood, KentuckyKingdom].map(P => locationOf(new P())));
  expect(new Set(points.map(p => `${p.latitude},${p.longitude}`)).size).toBe(4);
});
