/**
 * The app feed carries no coordinates for the park or anything in it, so the
 * park's point is typed in. It comes from the schema.org block of the park's
 * home page, which gives the address as D619, 10200 Dolancourt.
 */
import {test, expect} from 'vitest';
import {Nigloland} from '../nigloland.js';

const HOME_PAGE_GEO = {latitude: 48.2633, longitude: 4.607};

test('destination and park sit at the point the park publishes', async () => {
  const park = new Nigloland();
  park.getPointsOfInterest = async () => ({
    rides: [{idNiglo: 1, title: 'Alpina Blitz'}], foodServices: [], shows: [], shops: [],
  });
  const [destination] = await park.getDestinations();
  const entity = (await park.getEntities()).find(e => e.entityType === 'PARK');
  expect(destination.location).toEqual(HOME_PAGE_GEO);
  expect(entity?.location).toEqual(HOME_PAGE_GEO);
});
