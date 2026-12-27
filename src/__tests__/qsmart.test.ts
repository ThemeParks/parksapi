/**
 * Tests for the fast lane prices that several parks share, and for the table of
 * ride ids of each park.
 *
 * The fixture holds, per park, the ride names in the web shop, the names of the
 * entities and the rides sold as a single ride on 2026-12-24. The names do not
 * come from the tables, so a wrong id in a table shows up as two names that
 * differ.
 */

import {readFileSync} from 'node:fs';
import {afterEach, beforeEach, describe, test, expect, vi} from 'vitest';
import {CacheLib} from '../cache.js';
import {stopHttpQueue, waitForHttpQueue} from '../http.js';
import {setHttpTransport, type HttpRequestOptions} from '../httpProxy.js';
import {isQsmartPassAvailable, linkQsmartRides, parseQsmartProducts, qsmartCacheLifetime, qsmartSaleState, type QsmartDestination, type QsmartProduct, type QsmartRideIds} from '../qsmart.js';
import {ParcAsterix} from '../parks/parcasterix/parcasterix.js';
import {
  Bobbejaanland,
  MovieParkGermany,
  ParqueDeAtraccionesMadrid,
  ParqueWarnerMadrid,
} from '../parks/parcsreunidos/parcsreunidos.js';
import {Bellewaerde, WalibiHolland} from '../parks/walibi/walibi.js';

interface ParkNames {
  /** Ride id in the shop to name. */
  rides: Record<string, string>;
  /** Entity id to its names. */
  entities: Record<string, string[]>;
  /** Ride ids in the shop of the rides sold as a single ride. */
  sold: string[];
  /** Product id to name of every pass, also of those that are switched off. */
  passes: Record<string, string>;
}

const FIXTURE: Record<string, ParkNames> = JSON.parse(
  readFileSync(new URL('./fixtures/qsmart-rides-2026-12-24.json', import.meta.url), 'utf8'),
);

interface Park {
  park: string;
  destination: new () => QsmartDestination;
  /** How many of the rides on sale are linked, and how many are ignored. */
  linked: number;
  ignored: number;
  /** Links whose names differ, checked by hand: name in the shop to entity name. */
  differentNames: Record<string, string>;
}

const PARKS: Park[] = [
  {
    park: 'parc-asterix', destination: ParcAsterix, linked: 11, ignored: 0,
    differentNames: {
      'Cinéma 4D: Attention Menhir!': 'Attention Menhir !',
      'Epidemais Croisière': 'Epidemaïs Croisières',
      'La Revanche des Pirates': 'La revanche des pirates - Le Grand Splatch',
      'Trace du Hourra': 'La Trace du Hourra',
    },
  },
  {
    park: 'walibi-holland', destination: WalibiHolland, linked: 13, ignored: 1,
    differentNames: {
      'La Grande Roue': 'La Grande Roue - Walibi Holland',
      'Walibi Express': 'Walibi Express Station 1',
    },
  },
  {
    park: 'bobbejaanland', destination: Bobbejaanland, linked: 11, ignored: 0,
    differentNames: {'The El Paso Special': 'El Paso'},
  },
  {
    park: 'movie-park', destination: MovieParkGermany, linked: 10, ignored: 0,
    differentNames: {
      'Jimmy Neutron Atomic Flyer': 'Jimmy Neutron’s Atomic Flyer',
      'PAW Patrol Adventure Tour': 'Adventure Tour',
    },
  },
  {
    park: 'parque-atracciones-madrid', destination: ParqueDeAtraccionesMadrid, linked: 20, ignored: 0,
    differentNames: {
      'La Lanzadera': 'Lanzadera',
    },
  },
  {
    park: 'parque-warner-madrid', destination: ParqueWarnerMadrid, linked: 24, ignored: 20,
    differentNames: {
      'CARTOON CAROUSEL': 'Cartoon Carrousel',
      'LEX LUTHOR INVERTATRON': 'Lex Luthor Invertraton',
      'SUPERMAN LA ATRACCIÓN DE ACERO': 'Superman™: Atracción de Acero',
    },
  },
];

const normalise = (name: string) =>
  name.normalize('NFD').replace(/\p{M}/gu, '').replace(/^\[HSN\]/, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const product = (rideId: string | null, fields: Partial<QsmartProduct> = {}): QsmartProduct => ({
  id: `product-${rideId}`,
  name: 'Ride',
  price: 600,
  rideId,
  soldOut: false,
  paused: false,
  date: '2026-12-24',
  sellFrom: null,
  saleStart: '2026-12-24T10:00:00+01:00',
  saleEnd: '2026-12-24T19:00:00+01:00',
  ...fields,
});

describe('linkQsmartRides', () => {
  const RIDES: QsmartRideIds = {known: '1'};

  test('links a ride in the table and reports one that is not', () => {
    const {byEntityId, unknown} = linkQsmartRides([product('known'), product('new')], RIDES);
    expect([...byEntityId.keys()]).toEqual(['1']);
    expect(unknown.map((p) => p.rideId)).toEqual(['new']);
  });

  test('skips passes', () => {
    const {byEntityId, unknown} = linkQsmartRides([product(null)], RIDES);
    expect(byEntityId.size).toBe(0);
    expect(unknown).toEqual([]);
  });

  test('without a table every ride is linked under its own id', () => {
    const {byEntityId, unknown} = linkQsmartRides([product('one'), product('two')]);
    expect([...byEntityId.keys()]).toEqual(['one', 'two']);
    expect(unknown).toEqual([]);
  });

  // Bobbejaanland has a second product for Fury, for season pass holders.
  test.each([[[600, 300]], [[300, 600]]])('keeps the full price of a ride sold at %j', (prices) => {
    const {byEntityId} = linkQsmartRides(prices.map((price) => product('known', {price})), RIDES);
    expect(byEntityId.get('1')?.price).toBe(600);
  });

  test('a ride id that is also a property of every object is unknown', () => {
    expect(linkQsmartRides([product('constructor')], RIDES).unknown).toHaveLength(1);
  });
});

describe('qsmartSaleState', () => {
  const DURING = Date.parse('2026-12-24T13:00:00+01:00');
  const AFTER = Date.parse('2026-12-24T19:01:00+01:00');

  test.each([
    ['open', 'AVAILABLE'],
    [undefined, 'AVAILABLE'],
    ['a new state', 'AVAILABLE'],
    ['full', 'TEMP_FULL'],
    ['full_and_closed', 'TEMP_FULL'],
    ['closed', null],
    ['closed_indefinitely', null],
    ['not_operational', null],
    // The states could not be read.
    [null, null],
  ])('ride state %s gives %s, and FINISHED after the sale', (rideState, state) => {
    expect(qsmartSaleState(product('ride', {rideState}), DURING)).toBe(state);
    expect(qsmartSaleState(product('ride', {rideState}), AFTER)).toBe('FINISHED');
  });

  test('a stock of zero is full for now, until the end of the sale', () => {
    expect(qsmartSaleState(product('ride', {soldOut: true, rideState: 'open'}), DURING)).toBe('TEMP_FULL');
    expect(qsmartSaleState(product('ride', {soldOut: true, rideState: 'open'}), AFTER)).toBe('FINISHED');
  });
});

describe('a single ride that is switched off for a while', () => {
  // Toutatis on 2026-12-27, read at 18:28, 18:34 and 18:46. The ride was open all the time.
  const toutatis = (fields: object) => ({
    id: 'b5901945-348b-4a1f-a8b8-529e574f96c2', name: 'Toutatis Unité', core: false, prices: {default: 12},
    sockets: [], reservations: [{attractionId: '619ce78a-ca1e-41c3-a7d2-510b7f08e15d'}], sellFrom: null, sellTo: null,
    reserveFrom: '2026-12-27T10:00:00.0000000+01:00', reserveTo: '2026-12-27T20:00:00.0000000+01:00',
    ...fields,
  });
  const stateOf = (addon: object, time: string, rideState?: string | null) =>
    parseQsmartProducts([addon]).map((p) =>
      qsmartSaleState({...p, rideState}, Date.parse(`2026-12-27T${time}:00+01:00`)));

  test('is full for now and keeps its price', () => {
    expect(stateOf(toutatis({disabled: false, stock: 21}), '18:28', 'open')).toEqual(['AVAILABLE']);
    expect(stateOf(toutatis({disabled: true, stock: 16}), '18:34', 'open')).toEqual(['TEMP_FULL']);
    expect(stateOf(toutatis({disabled: false, stock: 7}), '18:46', 'open')).toEqual(['AVAILABLE']);
    expect(parseQsmartProducts([toutatis({disabled: true, stock: 16})])[0].price).toBe(1200);
  });

  test.each([
    ['18:34', 'full', 'TEMP_FULL'],
    ['18:34', 'full_and_closed', 'TEMP_FULL'],
    ['18:34', null, 'TEMP_FULL'],
    ['18:34', undefined, 'TEMP_FULL'],
    ['18:34', 'closed', null],
    ['18:34', 'not_operational', null],
    ['20:01', 'open', 'FINISHED'],
  ])('at %s with ride state %s it is %s', (time, rideState, state) => {
    expect(stateOf(toutatis({disabled: true, stock: 16}), time, rideState)).toEqual([state]);
  });

  test('without any stock left it is still not published while the shop has the ride closed', () => {
    expect(stateOf(toutatis({disabled: true, stock: 0}), '18:34', 'closed')).toEqual([null]);
    expect(stateOf(toutatis({disabled: true, stock: 0}), '18:34', 'open')).toEqual(['TEMP_FULL']);
  });

  // Menhir Express, closed for the winter, is listed like this.
  test('without a stock the ride is not sold that day', () => {
    expect(parseQsmartProducts([toutatis({disabled: true, stock: null})])).toEqual([]);
  });

  test('a pass that is switched off is not sold', () => {
    expect(parseQsmartProducts([toutatis({disabled: true, stock: 16, sockets: [{}], reservations: []})])).toEqual([]);
  });
});

describe('isQsmartPassAvailable', () => {
  const at = (time: string) => Date.parse(`2026-12-24T${time}:00+01:00`);

  test('a pass without a start of the sale can be bought before the park opens', () => {
    expect(isQsmartPassAvailable(product(null), at('08:00'))).toBe(true);
    expect(isQsmartPassAvailable(product(null), at('19:01'))).toBe(false);
    expect(isQsmartPassAvailable(product(null, {soldOut: true}), at('13:00'))).toBe(false);
  });

  test('a pass cannot be bought before the start that the shop sets', () => {
    const pass = product(null, {sellFrom: '2026-12-24T12:00:00+01:00'});
    expect(isQsmartPassAvailable(pass, at('11:59'))).toBe(false);
    expect(isQsmartPassAvailable(pass, at('12:00'))).toBe(true);
  });
});

describe('qsmartCacheLifetime', () => {
  const lifetime = (time: string, products = [product('ride')]) =>
    qsmartCacheLifetime(products, 300, Date.parse(`2026-12-24T${time}:00+01:00`));

  test.each([
    ['01:00', 1800, 'at night'],
    ['09:50', 600, 'until the sale starts'],
    ['10:00', 300, 'during the sale'],
    ['19:00', 300, 'at the end of the sale'],
    ['19:01', 1800, 'after the sale'],
  ])('at %s it is %i seconds, %s', (time, seconds) => {
    expect(lifetime(time)).toBe(seconds);
  });

  test('a failed request is tried again soon', () => {
    expect(lifetime('01:00', [])).toBe(300);
  });

  test('one product on sale is enough', () => {
    const late = product('late', {saleEnd: '2026-12-24T23:00:00+01:00'});
    expect(lifetime('20:00', [product('ride'), late])).toBe(300);
  });
});

describe.each(PARKS)('fast lane rides of $park', ({park, destination, linked, ignored, differentNames}) => {
  const {rides, entities, sold, passes} = FIXTURE[park];
  const {qsmartRides: rideIds, qsmartIgnore: ignore} = new destination() as unknown as {
    qsmartRides?: QsmartRideIds; qsmartIgnore: string[];
  };
  /** Every link that can be made: [ride id in the shop, entity id]. */
  const links = rideIds
    ? Object.entries(rideIds)
    : Object.keys(rides).filter((id) => !ignore.includes(id)).map((id) => [id, id]);

  test('every ride on sale is linked or ignored', () => {
    const wanted = sold.filter((id) => !ignore.includes(id));
    const {byEntityId, unknown} = linkQsmartRides(wanted.map((id) => product(id)), rideIds);
    expect(unknown.map((p) => rides[p.rideId!])).toEqual([]);
    expect(byEntityId.size).toBe(linked);
    expect(sold.length - wanted.length).toBe(ignored);
  });

  test('every id exists, and no ride is both linked and ignored', () => {
    expect(links.filter(([id, entityId]) => !(id in rides) || !(entityId in entities))).toEqual([]);
    expect(ignore.filter((id) => !(id in rides) && !(id in passes))).toEqual([]);
    expect(links.filter(([id]) => ignore.includes(id))).toEqual([]);
  });

  test('no two rides are linked to the same entity', () => {
    const entityIds = links.map(([, entityId]) => entityId);
    expect(entityIds.filter((id, i) => entityIds.indexOf(id) !== i)).toEqual([]);
  });

  test('the names of a linked ride and entity are the same, or known to differ', () => {
    const different = links.filter(([rideId, entityId]) =>
      !entities[entityId]?.some((name) => normalise(name) === normalise(rides[rideId])));
    expect(Object.fromEntries(different.map(([rideId, entityId]) => [rides[rideId], entities[entityId]?.at(-1)])))
      .toEqual(differentNames);
  });

  // Two rides with one name have different prices, and the name does not tell which is which.
  test.skipIf(!rideIds)('a name that is used twice is not linked', () => {
    const isTwice = (names: string[]) => (name: string) =>
      names.filter((other) => normalise(other) === normalise(name)).length > 1;
    const rideTwice = isTwice(Object.values(rides).filter(Boolean));
    const entityTwice = isTwice(Object.values(entities).map((names) => names.at(-1)!));
    expect(links
      .filter(([rideId, entityId]) => rideTwice(rides[rideId]) || entityTwice(entities[entityId]?.at(-1) ?? ''))
      .map(([rideId]) => rides[rideId])).toEqual([]);
  });
});

/** The parks whose live data and schedules are not covered by the tests of Parc Astérix. */
describe('prices in the live data and schedules', () => {
  const TODAY = '2026-12-24';
  const addon = (fields: object) => ({
    core: false, disabled: false, stock: null, prices: {default: 6}, sockets: [], reservations: [],
    sellFrom: null, sellTo: null, reserveFrom: `${TODAY}T10:00:00+01:00`, reserveTo: `${TODAY}T19:00:00+01:00`,
    ...fields,
  });
  const day = {
    date: TODAY, type: 'OPERATING', openingTime: `${TODAY}T10:00:00+01:00`, closingTime: `${TODAY}T19:00:00+01:00`,
  };

  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(`${TODAY}T13:00:00Z`));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function sell(park: QsmartDestination, addons: object[], site = 'https://qsmart.invalid/', rides: object[] = []) {
    CacheLib.clearByClassName(park.constructor.name, {includePersistent: true});
    park.qsmartBase = site;
    vi.spyOn(park, 'fetchQsmartRides').mockResolvedValue({json: async () => rides} as any);
    return vi.spyOn(park, 'fetchQsmartProducts').mockResolvedValue({json: async () => addons} as any);
  }

  test.each([
    [Bobbejaanland, 'ff4573c0-2e8f-40e7-a4d8-8fa6d63b153c', '177855', 'Speedy Pass Gold'],
    [MovieParkGermany, '907dc410-e875-4e91-9109-b67c684bc2a3', '360931', 'Speedy Pass Gold'],
    [ParqueDeAtraccionesMadrid, '68afc3d2-97c9-468a-abfb-6d04bddbb284', '117478', 'Speedy Pass Gold'],
    [ParqueWarnerMadrid, 'ecd647af-8d6d-4d48-9e66-9ed7dd16c0a0', '423415', 'Pase Correcaminos Gold'],
  ])('%o', async (Park, rideId, entityId, passName) => {
    const park = new Park();
    park.calendarUrl = 'https://calendar.invalid/';
    vi.spyOn(park, 'getAttractions').mockResolvedValue([{id: Number(entityId), waitingTime: '10', temporaryClosed: false}] as any);
    vi.spyOn(park, 'parseCalendar').mockResolvedValue([day] as any);
    sell(park, [
      addon({id: 'ride', name: 'Ride', reservations: [{attractionId: rideId}]}),
      addon({id: 'pass', name: 'Gold', prices: {default: 40}, sockets: [{}]}),
    ]);

    expect((await park.getLiveData())[0]).toMatchObject({
      id: entityId, queue: {STANDBY: {waitTime: 10}, PAID_RETURN_TIME: {state: 'AVAILABLE', price: {amount: 600}}},
    });
    expect((await park.getSchedules())[0].schedule).toEqual([{
      ...day,
      purchases: [{type: 'PACKAGE', id: 'qsmart-pass', name: passName, price: {amount: 4000, currency: 'EUR'}, available: true}],
    }]);

    // The same ride, full and then closed in the shop, while the park still has it open.
    for (const [state, expected] of [['full', 'TEMP_FULL'], ['closed_indefinitely', undefined]]) {
      sell(park, [addon({id: 'ride', name: 'Ride', reservations: [{attractionId: rideId}]})], undefined, [{id: rideId, state}]);
      expect((await park.getLiveData())[0].queue?.PAID_RETURN_TIME?.state).toBe(expected);
    }
  });

  function walibi(park: WalibiHolland | Bellewaerde, rideId: string) {
    vi.spyOn(park, 'getAttractions').mockResolvedValue([{waitingTimeName: rideId}] as any);
    vi.spyOn(park, 'getWaitTimes').mockResolvedValue([{id: rideId, status: 'open', time: '600'}] as any);
    vi.spyOn(park, 'fetchCalendar').mockResolvedValue({json: async () => ({
      calendar: {2026: {months: {12: {monthNumber: 12, days: {24: {openingHour: '10:00', closingHour: '19:00'}}}}}},
    })} as any);
    return park;
  }
  const GOLIATH = Object.entries(FIXTURE['walibi-holland'].rides).find(([, name]) => name === 'Goliath')![0];

  test('Walibi Holland, without its paid ride and with a pass that already has the name', async () => {
    const park = walibi(new WalibiHolland(), GOLIATH);
    const skydiver = 'e483191a-0da5-490b-a8aa-fc9ec2e46637';
    sell(park, [
      addon({id: 'ride', name: 'Goliath', reservations: [{attractionId: GOLIATH}]}),
      addon({id: 'paid', name: 'Skydiver', reservations: [{attractionId: skydiver}]}),
      addon({id: '125b6a96-bc17-4cb7-9bde-bdf659309e4f', name: 'For 1 Person', sockets: [{}]}),
      addon({id: 'pass', name: 'Fast Lane Gold', sockets: [{}]}),
    ]);

    expect((await park.getLiveData())[0].queue).toMatchObject({PAID_RETURN_TIME: {state: 'AVAILABLE', price: {amount: 600}}});
    expect(((await park.getSchedules())[0].schedule as any)[0].purchases.map((p: any) => p.name)).toEqual(['Fast Lane Gold']);
    expect(console.warn).not.toHaveBeenCalled();

    sell(park, [addon({id: 'ride', name: 'Goliath', reservations: [{attractionId: GOLIATH}]})], undefined, [{id: GOLIATH, state: 'full'}]);
    expect((await park.getLiveData())[0].queue).toMatchObject({PAID_RETURN_TIME: {state: 'TEMP_FULL'}});
  });

  test('the shop is not asked for live data while no ride is operating', async () => {
    const park = walibi(new WalibiHolland(), GOLIATH);
    vi.spyOn(park, 'getWaitTimes').mockResolvedValue([{id: GOLIATH, status: 'closed'}] as any);
    const fetch = sell(park, []);
    expect((await park.getLiveData())[0].status).not.toBe('OPERATING');
    expect(fetch).not.toHaveBeenCalled();
    expect(park.fetchQsmartRides).not.toHaveBeenCalled();
  });

  test('a ride that the shop does not sell is no reason to ask it', async () => {
    const park = new ParcAsterix();
    const fetch = sell(park, []);
    vi.spyOn(park as any, 'getPolling').mockResolvedValue({
      latencies: [{drupalId: 'always-open', isOpen: true, latency: null}], schedules: [],
    });
    vi.spyOn(park as any, 'getPOIData').mockResolvedValue({poi: [], calendar: [], closedDates: []});
    expect((await park.getLiveData())[0].status).toBe('OPERATING');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('schedules alone ask the shop once every 30 minutes', async () => {
    const park = walibi(new WalibiHolland(), GOLIATH);
    const fetch = sell(park, [addon({id: 'pass', name: 'Gold', sockets: [{}]})]);
    for (const [time, requests] of [['12:00', 1], ['12:06', 1], ['12:29', 1], ['12:31', 2]] as const) {
      vi.setSystemTime(new Date(`${TODAY}T${time}:00Z`));
      expect(((await park.getSchedules())[0].schedule as any)[0].purchases).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(requests);
    }
  });

  test('a park of the same group without a shop requests nothing', async () => {
    const park = walibi(new Bellewaerde(), GOLIATH);
    const fetch = sell(park, [], '');
    expect((await park.getLiveData())[0].queue).toEqual({STANDBY: {waitTime: 10}});
    expect(((await park.getSchedules())[0].schedule as any)[0].purchases).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('a shop that does not answer', () => {
  afterEach(() => {
    setHttpTransport(null);
    stopHttpQueue();
    vi.restoreAllMocks();
  });

  test('is asked once for each list, with a short timeout', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const requests: HttpRequestOptions[] = [];
    setHttpTransport(async (request) => {
      requests.push(request);
      return new Response('', {status: 503});
    });

    expect(await new WalibiHolland().loadQsmartProducts('https://qsmart.invalid/')).toEqual([]);
    await waitForHttpQueue();
    expect(requests.map(({url}) => new URL(url).pathname).sort()).toEqual(['/api/api/guest/addons', '/api/api/guest/rides']);
    expect(requests.map(({timeoutMs}) => timeoutMs)).toEqual([10_000, 10_000]);
  });
});
