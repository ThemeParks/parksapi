import {describe, it, expect, vi, beforeEach, afterEach, afterAll} from 'vitest';
import {DisneylandParis} from '../disneylandparis.js';
import {CacheLib} from '../../../cache.js';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {shiftDateString} from '../../../datetime.js';

/**
 * Premier Access Ultimate has one price per date for both parks, published as
 * a `PACKAGE` under `purchases` on the parks' opening hours. Each date takes its
 * own request, so these tests also check which dates are requested, and when.
 */

const TODAY = '2026-10-03';
const day = (offset: number) => shiftDateString(TODAY, offset);
const HOURS = {startTime: '09:30:00', endTime: '22:00:00', status: 'OPERATING'};
const bothParks = () => [{id: 'P1', schedules: [HOURS]}, {id: 'P2', schedules: [HOURS]}];

type Answer = {status?: number; body: unknown};

const onSale = (date: string, grossAmount: unknown = 11000, marketCurrency = 'EUR'): Answer => ({
  body: {
    context: {marketCurrency},
    prices: [],
    inventory: [{code: 'EADACCOFF', startDate: date, prices: [{guestCategory: 'ADULT', grossAmount}]}],
  },
});
const SOLD_OUT: Answer = {
  status: 424,
  body: {error: 'Dependency action failed', statusCode: 424, code: 'NoTicketsAvailable'},
};
const FORBIDDEN: Answer = {status: 403, body: {message: 'Forbidden'}};

const CONFIG = {
  ultimatePriceUrl: 'https://prices.invalid/ultimate',
  ultimatePriceApiKey: 'test-key',
  scheduleDays: '4',
};

let answer: (date: string) => Answer;
let requested: string[];

/** Requests under way, and the size of each group that was under way together. */
let open: number;
let batches: number[];

/** Replaces the request itself: the HTTP queue does not run while the clock is faked. */
async function respond(date: string): Promise<unknown> {
  requested.push(date);
  if (open === 0) batches.push(0);
  open += 1;
  batches[batches.length - 1] += 1;
  await new Promise((resolve) => setTimeout(resolve, 1));
  open -= 1;
  const {status = 200, body} = answer(date);
  if (status !== 200) throw new Error(`HTTP request not OK: ${status}\n  Body: ${JSON.stringify(body)}`);
  return {json: async () => body};
}

function makePark(config: Record<string, string> = CONFIG, rows: (date: string) => unknown[] = bothParks): DisneylandParis {
  const park = new DisneylandParis({config});
  vi.spyOn(park as any, 'getPOIData').mockResolvedValue({
    ThemePark: [{id: 'P1', name: 'Disneyland Park', type: 'ThemePark', location: {id: 'P1'}}],
    Attraction: [{id: 'P1RA00', name: 'A ride', type: 'Attraction', location: {id: 'P1'}}],
  });
  vi.spyOn(park as any, 'getVirtualQueueData').mockResolvedValue([]);
  vi.spyOn(park as any, 'fetchUltimatePrice').mockImplementation(async (date: unknown) => respond(String(date)));
  vi.spyOn(park as any, 'getScheduleForDate').mockImplementation(async (date: unknown) => rows(String(date)));
  return park;
}

/** Per date `[amount, available]`, or undefined for a date without a price. */
async function pricesOf(park: DisneylandParis, parkId = 'P1'): Promise<Record<string, unknown>> {
  const schedule = (await park.getSchedules()).find((s) => s.id === parkId)?.schedule ?? [];
  return Object.fromEntries(schedule.map((entry) => {
    const purchase = entry.purchases?.[0];
    return [entry.date, purchase && [purchase.price.amount, purchase.available]];
  }));
}

const travel = (hours: number) => vi.setSystemTime(Date.now() + hours * 60 * 60 * 1000);

describe('DLP Premier Access Ultimate prices', () => {
  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(`${TODAY}T10:00:00Z`));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    requested = [];
    open = 0;
    batches = [];
    answer = (date) => onSale(date);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    CacheLib.clearAll();
  });

  it('publishes one package per day on both parks, requesting each date once and today never', async () => {
    const schedules = await makePark().getSchedules();

    for (const id of ['P1', 'P2']) {
      const schedule = schedules.find((s) => s.id === id)!.schedule;
      expect(schedule.map((entry) => entry.date)).toEqual([day(0), day(1), day(2), day(3)]);
      expect(schedule[0].purchases).toBeUndefined();
      expect(schedule[1].purchases).toEqual([{
        type: 'PACKAGE',
        id: 'premier-access-ultimate',
        name: 'Disney Premier Access Ultimate',
        price: {amount: 11000, currency: 'EUR'},
        available: true,
      }]);
    }
    expect(requested).toEqual([day(1), day(2), day(3)]);
  });

  it.each(['ultimatePriceUrl', 'ultimatePriceApiKey'])('requests nothing without %s', async (key) => {
    const prices = await pricesOf(makePark({...CONFIG, [key]: ''}));
    expect(Object.keys(prices)).toHaveLength(4);
    expect(Object.values(prices).every((price) => price === undefined)).toBe(true);
    expect(requested).toEqual([]);
  });

  it('publishes prices as soon as the config is set', async () => {
    await makePark({...CONFIG, ultimatePriceApiKey: ''}).getSchedules();
    expect(await pricesOf(makePark())).toMatchObject({[day(1)]: [11000, true]});
  });

  it('requests only days a park is open, and adds the price once on a day with split hours', async () => {
    const park = makePark(CONFIG, (date) => {
      if (date === day(1)) return [];
      if (date === day(2)) {
        return [{id: 'P1', schedules: [
          {...HOURS, startTime: '08:30:00', endTime: '09:30:00', status: 'EXTRA_MAGIC_HOURS'},
          {...HOURS, endTime: '15:00:00'},
          {...HOURS, startTime: '18:00:00'},
        ]}];
      }
      return bothParks();
    });

    const schedule = (await park.getSchedules()).find((s) => s.id === 'P1')!.schedule;

    expect(requested).toEqual([day(2), day(3)]);
    expect(schedule.filter((entry) => entry.date === day(2)).map((entry) => [entry.type, entry.purchases?.length]))
      .toEqual([['EXTRA_HOURS', undefined], ['OPERATING', 1], ['OPERATING', undefined]]);
  });

  it('requests every date in the schedule, 60 days by default', async () => {
    await makePark({...CONFIG, scheduleDays: ''}).getSchedules();
    expect(requested).toEqual(Array.from({length: 59}, (_, i) => day(i + 1)));
  });

  it('requests the dates in a few parallel batches, after a small first one', async () => {
    await makePark({...CONFIG, scheduleDays: ''}).getSchedules();
    expect(batches).toEqual([3, 10, 10, 10, 10, 10, 6]);
  });

  it('saves the prices after each batch, so an interrupted run does not start over', async () => {
    const park = makePark({...CONFIG, scheduleDays: '8'});
    let saved: string[] = [];
    answer = (date) => {
      if (date === day(4)) saved = Object.keys(CacheLib.get(`${park.getCacheKeyPrefix()}:dlp:ultimatePrices`) ?? {});
      return onSale(date);
    };
    await park.getSchedules();
    expect(saved).toEqual([day(1), day(2), day(3)]);
  });

  it('refreshes the coming week every 12 hours and later dates every 48 hours', async () => {
    vi.setSystemTime(new Date(`${TODAY}T06:00:00Z`));
    const park = makePark({...CONFIG, scheduleDays: '12'});
    await park.getSchedules();

    requested = [];
    travel(12);
    await park.getSchedules();
    expect(requested).toEqual([1, 2, 3, 4, 5, 6, 7].map(day));

    // The next morning day 8 has moved into the coming week, and day 12 is new.
    requested = [];
    travel(12);
    await park.getSchedules();
    expect(requested).toEqual([2, 3, 4, 5, 6, 7, 8, 12].map(day));

    // Two days after the first run the later dates are due as well.
    requested = [];
    travel(24);
    await park.getSchedules();
    expect(requested).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 13].map(day));
  });

  it('requests a date again after 12 hours', async () => {
    // Start in the morning, so that 12 hours later it is still the same day in Paris.
    vi.setSystemTime(new Date(`${TODAY}T06:00:00Z`));
    const park = makePark();
    await park.getSchedules();

    requested = [];
    travel(11);
    await park.getSchedules();
    expect(requested).toEqual([]);

    travel(1);
    await park.getSchedules();
    expect(requested).toEqual([day(1), day(2), day(3)]);
  });

  it('keeps the last price of a day that has become today, without availability', async () => {
    const park = makePark();
    await park.getSchedules();

    requested = [];
    travel(24);
    expect(await pricesOf(park)).toEqual({
      [day(1)]: [11000, undefined],
      [day(2)]: [11000, true],
      [day(3)]: [11000, true],
      [day(4)]: [11000, true],
    });
    expect(requested).toEqual([day(2), day(3), day(4)]);
  });

  it('keeps the last price of a sold out day, and leaves out a day that never had one', async () => {
    answer = (date) => (date === day(3) ? SOLD_OUT : onSale(date));
    const park = makePark();
    expect(await pricesOf(park)).toMatchObject({[day(2)]: [11000, true], [day(3)]: undefined});

    answer = (date) => (date === day(2) ? SOLD_OUT : onSale(date, 14500));
    travel(24);
    expect(await pricesOf(park)).toMatchObject({[day(2)]: [11000, false], [day(3)]: [14500, true]});
  });

  it('updates a day that sells out or comes back on sale, and keeps today sold out', async () => {
    const park = makePark();
    await park.getSchedules();

    answer = (date) => (date <= day(3) ? SOLD_OUT : onSale(date));
    travel(24);
    expect(await pricesOf(park)).toMatchObject({[day(2)]: [11000, false], [day(3)]: [11000, false]});

    answer = (date) => onSale(date, 14500);
    travel(24);
    expect(await pricesOf(park)).toMatchObject({[day(2)]: [11000, false], [day(3)]: [14500, true]});
  });

  it('stops when the first three requests fail, keeps known prices and continues an hour later', async () => {
    const park = makePark({...CONFIG, scheduleDays: '8'});
    await park.getSchedules();

    requested = [];
    answer = () => FORBIDDEN;
    travel(24);
    expect(await pricesOf(park)).toMatchObject({[day(2)]: [11000, true], [day(7)]: [11000, true], [day(8)]: undefined});
    expect(requested).toEqual([day(2), day(3), day(4)]);

    await park.getSchedules();
    expect(requested).toHaveLength(3);

    requested = [];
    answer = (date) => onSale(date, 14500);
    travel(1.1);
    expect(await pricesOf(park)).toMatchObject({[day(2)]: [14500, true], [day(8)]: [14500, true]});
    expect(requested).toEqual([2, 3, 4, 5, 6, 7, 8].map(day));
  });

  it('stops after a later batch in which every request fails', async () => {
    answer = (date) => (date > day(3) ? FORBIDDEN : onSale(date));
    const park = makePark({...CONFIG, scheduleDays: ''});
    expect(await pricesOf(park)).toMatchObject({[day(3)]: [11000, true], [day(4)]: undefined});
    expect(requested).toHaveLength(13);
  });

  it('does not let one failing date hold up the dates after it', async () => {
    answer = (date) => (date === day(2) ? FORBIDDEN : onSale(date));
    const park = makePark();
    expect(await pricesOf(park)).toMatchObject({[day(1)]: [11000, true], [day(2)]: undefined, [day(3)]: [11000, true]});

    // Only the failed date is requested again after an hour.
    requested = [];
    travel(1.1);
    await park.getSchedules();
    expect(requested).toEqual([day(2)]);
  });

  it('drops a price after a week of failed requests', async () => {
    const park = makePark({...CONFIG, scheduleDays: '12'});
    await park.getSchedules();
    answer = () => FORBIDDEN;
    travel(6 * 24);
    expect((await pricesOf(park))[day(9)]).toEqual([11000, true]);
    travel(25);
    expect((await pricesOf(park))[day(9)]).toBeUndefined();
  });

  it.each([
    ['another date', () => onSale(day(9))],
    ['another currency', (date: string) => onSale(date, 11000, 'GBP')],
    ['no amount', (date: string) => onSale(date, 0)],
    ['an amount that is not a number', (date: string) => onSale(date, '')],
  ])('publishes the hours without a price when the response has %s', async (_, reply) => {
    answer = reply;
    const prices = await pricesOf(makePark());
    expect(Object.keys(prices)).toHaveLength(4);
    expect(Object.values(prices).every((price) => price === undefined)).toBe(true);
  });
});

describe('DLP Ultimate price request', () => {
  const request = vi.fn();

  const parkWithResponse = ({status = 200, body}: Answer) => {
    request.mockReset();
    setHttpTransport(async (sent) => {
      request(sent);
      return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
    });
    return new DisneylandParis({config: CONFIG}) as any;
  };

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    setHttpTransport(null);
    vi.restoreAllMocks();
    CacheLib.clearAll();
  });

  afterAll(() => stopHttpQueue());

  it('requests one date, with the required headers', async () => {
    expect(await parkWithResponse(onSale(day(1))).readUltimatePrice(day(1))).toBe(11000);

    expect(request).toHaveBeenCalledTimes(1);
    const sent = request.mock.calls[0][0];
    expect(sent.url).toBe(CONFIG.ultimatePriceUrl);
    // Every market has its own product code, so these must match.
    expect(JSON.parse(String(sent.body))).toMatchObject({
      context: {language: 'en', countryCode: 'NO'},
      selection: {packageCode: 'EXAALL8L1', startDate: day(1), duration: 1},
    });
    const headers = new Headers(sent.headers);
    expect(headers.get('x-api-key')).toBe('test-key');
    expect(headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get('x-conversation-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('returns null when Ultimate is not on sale, and throws on any other error', async () => {
    expect(await parkWithResponse(SOLD_OUT).readUltimatePrice(day(1))).toBeNull();
    await expect(parkWithResponse(FORBIDDEN).readUltimatePrice(day(1))).rejects.toThrow('403');
  });
});
