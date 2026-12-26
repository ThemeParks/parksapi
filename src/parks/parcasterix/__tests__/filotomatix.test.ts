/**
 * Tests for the fast lane prices of Parc Astérix.
 *
 * The fixture is the product list of 2026-12-24, an open day, read after
 * closing and cut down to the fields used. Fetch methods are stubbed, so
 * nothing hits the API.
 */

import {readFileSync} from 'node:fs';
import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {CacheLib} from '../../../cache.js';
import {parseQsmartProducts, type QsmartAddon} from '../../../qsmart.js';
import {PARC_ASTERIX_QSMART_RIDES, ParcAsterix} from '../parcasterix.js';

const ADDONS: QsmartAddon[] = JSON.parse(
  readFileSync(new URL('./fixtures/filotomatix-addons-2026-12-24.json', import.meta.url), 'utf8'),
);

const TODAY = '2026-12-24';
const TOUTATIS = '31377';
/** Ride id in the web shop. */
const TOUTATIS_QSMART = Object.entries(PARC_ASTERIX_QSMART_RIDES).find(([, id]) => id === TOUTATIS)![0];
const GOUDURIX = '31357';
const MENHIR_EXPRESS = '31363';

/** The fixture with some fields of the products with this name changed. */
const change = (name: string, fields: Partial<QsmartAddon>) =>
  ADDONS.map((addon) => (addon.name === name ? {...addon, ...fields} : addon));

const productOf = (addons: unknown, name: string) => parseQsmartProducts(addons).find((p) => p.name === name);

describe('parseQsmartProducts', () => {
  test('reads the passes and single rides that are sold', () => {
    const products = parseQsmartProducts(ADDONS);
    expect(products.filter((p) => !p.rideId).map((p) => [p.name, p.price]).sort()).toEqual([
      ['Argent', 2500],
      ['Bronze', 2000],
      ['Or Première Sensation', 2500],
      ['Or', 3500],
    ]);
    expect(products.filter((p) => p.rideId).map((p) => [PARC_ASTERIX_QSMART_RIDES[p.rideId!], p.price]).sort()).toEqual([
      ['31356', 1200],
      ['31357', 800],
      ['31358', 800],
      ['31360', 1200],
      ['31364', 800],
      ['31367', 1000],
      ['31372', 800],
      ['31377', 1200],
      ['31383', 800],
      ['31387', 1000],
      ['31389', 800],
    ]);
  });

  test('uses the price without an upgrade', () => {
    expect(productOf(change('Or', {price: 10, prices: {default: 35, bronze: 10}} as any), 'Or')?.price).toBe(3500);
  });

  test('only a stock of zero is sold out', () => {
    expect(productOf(change('Or', {stock: 0}), 'Or')?.soldOut).toBe(true);
    expect(productOf(change('Or', {stock: null}), 'Or')?.soldOut).toBe(false);
  });

  test('the sale ends at sellTo if that is before the end of the use', () => {
    expect(productOf(ADDONS, 'Or')?.saleEnd).toBe('2026-12-24T19:00:00.0000000+01:00');
    const early = '2026-12-24T16:00:00.0000000+01:00';
    expect(productOf(change('Or', {sellTo: early}), 'Or')?.saleEnd).toBe(early);
  });

  test('leaves out an ignored ride and an ignored product', () => {
    const toutatis = productOf(ADDONS, 'Toutatis Unité')!;
    const or = productOf(ADDONS, 'Or')!;
    const names = parseQsmartProducts(ADDONS, [toutatis.rideId!, or.id]).map((p) => p.name);
    expect(names).toHaveLength(parseQsmartProducts(ADDONS).length - 2);
    expect(names).not.toContain('Toutatis Unité');
    expect(names).not.toContain('Or');
  });

  test('removes the zero-width spaces from a name', () => {
    expect(productOf(change('Or', {name: '\u200B\u200BOr '}), 'Or')).toBeDefined();
  });

  test.each([[null], [{message: 'error'}]])('%j is not read as an empty list', (body) => {
    expect(() => parseQsmartProducts(body)).toThrow('not a product list');
  });
});

describe('Parc Asterix fast lane prices', () => {
  let fetches: number;
  let rideFetches: number;

  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(`${TODAY}T13:00:00Z`));
    CacheLib.clearByClassName('ParcAsterix', {includePersistent: true});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetches = 0;
    rideFetches = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function makePark(addons: unknown = ADDONS, qsmartBase = 'https://filotomatix.invalid/', rides: unknown = []): ParcAsterix {
    const park = new ParcAsterix();
    park.qsmartBase = qsmartBase;
    const latency = (drupalId: string, isOpen = true) => ({
      drupalId, isOpen, latency: isOpen ? 20 : null, message: null, openingTime: null, closingTime: null,
    });
    const day = (date: string, type = 'OPERATING') => ({
      date, type, openingTime: `${date}T10:00:00+01:00`, closingTime: `${date}T20:00:00+01:00`,
    });
    vi.spyOn(park as any, 'getPolling').mockResolvedValue({
      latencies: [latency(TOUTATIS), latency(GOUDURIX, false), latency(MENHIR_EXPRESS)],
      schedules: [],
    });
    vi.spyOn(park as any, 'getPOIData').mockResolvedValue({
      poi: [], calendar: [day(TODAY, 'TICKETED_EVENT'), day(TODAY), day('2026-12-25')], closedDates: [],
    });
    vi.spyOn(park as any, 'fetchQsmartProducts').mockImplementation(async () => {
      fetches += 1;
      if (addons instanceof Error) throw addons;
      return {json: async () => addons};
    });
    vi.spyOn(park as any, 'fetchQsmartRides').mockImplementation(async () => {
      rideFetches += 1;
      if (rides instanceof Error) throw rides;
      return {json: async () => rides};
    });
    return park;
  }

  const queueOf = async (park: ParcAsterix, id: string) =>
    (await park.getLiveData()).find((entry) => entry.id === id)?.queue;
  const purchasesOf = async (park: ParcAsterix) =>
    ((await park.getSchedules())[0].schedule as any[]).map((entry) => entry.purchases);

  test('adds the price of a single ride next to the wait time', async () => {
    expect(await queueOf(makePark(), TOUTATIS)).toEqual({
      STANDBY: {waitTime: 20},
      PAID_RETURN_TIME: {
        state: 'AVAILABLE', returnStart: null, returnEnd: null, price: {amount: 1200, currency: 'EUR'},
      },
    });
  });

  test('a closed ride and a ride that is not sold get no price', async () => {
    const park = makePark();
    expect((await queueOf(park, GOUDURIX))?.PAID_RETURN_TIME).toBeUndefined();
    expect((await queueOf(park, MENHIR_EXPRESS))?.PAID_RETURN_TIME).toBeUndefined();
  });

  // The stock is often refilled later that day.
  test('a sold-out single ride is full for now and keeps its price', async () => {
    const soldOut = change('Toutatis Unité', {stock: 0});
    expect((await queueOf(makePark(soldOut), TOUTATIS))?.PAID_RETURN_TIME)
      .toMatchObject({state: 'TEMP_FULL', price: {amount: 1200}});

    vi.setSystemTime(new Date(`${TODAY}T18:30:00Z`));
    expect((await queueOf(makePark(soldOut), TOUTATIS))?.PAID_RETURN_TIME?.state).toBe('FINISHED');
  });

  test('a ride that is open but full in the shop is full for now', async () => {
    const park = makePark(ADDONS, undefined, [{id: TOUTATIS_QSMART, state: 'full_and_closed'}]);
    expect(await queueOf(park, TOUTATIS)).toMatchObject({
      STANDBY: {waitTime: 20}, PAID_RETURN_TIME: {state: 'TEMP_FULL', price: {amount: 1200}},
    });
  });

  test('a closed ride gets no price, whatever its state in the shop', async () => {
    const goudurix = Object.entries(PARC_ASTERIX_QSMART_RIDES).find(([, id]) => id === GOUDURIX)![0];
    for (const state of ['open', 'full_and_closed']) {
      CacheLib.clearByClassName('ParcAsterix', {includePersistent: true});
      const park = makePark(ADDONS, undefined, [{id: goudurix, state}]);
      expect((await queueOf(park, GOUDURIX))?.PAID_RETURN_TIME).toBeUndefined();
    }
  });

  test.each([[new Error('timeout')], [{message: 'error'}]])('without the ride states (%j) the prices stay', async (rides) => {
    const park = makePark(ADDONS, undefined, rides);
    expect((await queueOf(park, TOUTATIS))?.PAID_RETURN_TIME?.state).toBe('AVAILABLE');
    expect(await purchasesOf(park)).toContainEqual(expect.arrayContaining([expect.objectContaining({name: 'Filotomatix Or'})]));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ride states unavailable'));
  });

  test.each([
    ['before the sale', `${TODAY}T08:30:00Z`, undefined],
    ['after the sale', `${TODAY}T18:30:00Z`, 'FINISHED'],
    ['on the next day, with the list of the day before', '2026-12-25T13:00:00Z', undefined],
  ])('%s', async (_, now, state) => {
    vi.setSystemTime(new Date(now));
    expect((await queueOf(makePark(), TOUTATIS))?.PAID_RETURN_TIME?.state).toBe(state);
  });

  test('a day that runs past midnight keeps its prices until it ends', async () => {
    const late = change('Toutatis Unité', {reserveTo: '2026-12-25T02:45:00.0000000+01:00'});
    vi.setSystemTime(new Date('2026-12-25T01:30:00Z'));
    expect((await queueOf(makePark(late), TOUTATIS))?.PAID_RETURN_TIME?.state).toBe('AVAILABLE');
    vi.setSystemTime(new Date('2026-12-25T01:46:00Z'));
    expect((await queueOf(makePark(late), TOUTATIS))?.PAID_RETURN_TIME).toBeUndefined();
  });

  test('adds the passes to the opening hours of the day they are for', async () => {
    const [event, today, tomorrow] = await purchasesOf(makePark(change('Bronze', {stock: 0})));
    expect(event).toBeUndefined();
    expect(tomorrow).toBeUndefined();
    expect(today).toHaveLength(4);
    expect(today).toContainEqual({
      type: 'PACKAGE',
      id: 'qsmart-c9e8a18f-2b58-414a-812c-0a9ad8919eca',
      name: 'Filotomatix Or',
      price: {amount: 3500, currency: 'EUR'},
      available: true,
    });
    expect(today).toContainEqual(expect.objectContaining({name: 'Filotomatix Bronze', available: false}));
  });

  test('warns once about a single ride that is not in the table', async () => {
    const park = makePark(change('Toutatis Unité', {reservations: [{attractionId: 'new-ride'}]}));
    await park.getLiveData();
    await park.getLiveData();
    const warnings = vi.mocked(console.warn).mock.calls.filter(([message]) => message.includes('unknown ride'));
    expect(warnings).toEqual([[expect.stringContaining('Toutatis Unité (new-ride)')]]);
  });

  test('a failed request leaves the rest alone and is not repeated for 5 minutes', async () => {
    const park = makePark(new Error('timeout'));
    expect(await queueOf(park, TOUTATIS)).toEqual({STANDBY: {waitTime: 20}});
    expect(await purchasesOf(park)).toEqual([undefined, undefined, undefined]);
    expect(fetches).toBe(1);

    vi.setSystemTime(new Date(`${TODAY}T13:04:00Z`));
    await park.getLiveData();
    expect(fetches).toBe(1);

    vi.setSystemTime(new Date(`${TODAY}T13:06:00Z`));
    await park.getLiveData();
    expect(fetches).toBe(2);
  });

  test('one request for each list serves the live data and the schedules for 5 minutes', async () => {
    const park = makePark();
    await park.getLiveData();
    vi.setSystemTime(new Date(`${TODAY}T13:04:00Z`));
    await park.getSchedules();
    expect([fetches, rideFetches]).toEqual([1, 1]);

    vi.setSystemTime(new Date(`${TODAY}T13:06:00Z`));
    await park.getLiveData();
    expect([fetches, rideFetches]).toEqual([2, 2]);
  });

  test('the time between requests can be configured', async () => {
    vi.stubEnv('PARCASTERIX_QSMARTCACHESECONDS', '60');
    const park = makePark();
    await park.getLiveData();
    vi.setSystemTime(new Date(`${TODAY}T13:02:00Z`));
    await park.getLiveData();
    expect(fetches).toBe(2);
  });

  test('requests nothing without the shop configured', async () => {
    const park = makePark(ADDONS, '');
    expect(await queueOf(park, TOUTATIS)).toEqual({STANDBY: {waitTime: 20}});
    expect([fetches, rideFetches]).toEqual([0, 0]);
  });
});
