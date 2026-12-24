/**
 * Tests for the Quick Passes, read from the park's web shop.
 *
 * The fixtures are parts of the German page, with the dates changed: while all
 * but one pass is on sale, after the last sale of Taron Daylight and Chiapas,
 * and closed.
 * Fetch methods are stubbed, so nothing hits the API.
 */

import {readFileSync} from 'node:fs';
import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {parseQuickPasses, Phantasialand, QUICK_PASS_RIDES} from '../phantasialand.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

const AFTERNOON = fixture('quickpass-open.html');
const AFTER_LAST_SALE = fixture('quickpass-after-last-sale.html');
const CLOSED = fixture('quickpass-closed.html');

const TODAY = '2027-01-15';
const TARON = '16';
const RIDE_IDS = Object.values(QUICK_PASS_RIDES);

/** A pass in the shop's markup. Without a price it is unavailable. */
const item = (code: string, name: string, info: string, price?: string) => `
  <li class="quickpass__item ${price ? '' : 'quickpass__item--unavailable'}"
      id="quickpass-${code}" data-js-quickpass-item>
    <h3 class="article__name" id="quickpass-name-quickpass-${code}">${name}</h3>
    <div class="article__infos"><p>${info}</p></div>
    ${price ? `<input type="hidden" data-js-price="${price} " />` : '<strong>Derzeit ausverkauft</strong>'}
  </li>`;

const page = (...items: string[]) => `<form><ul>${items.join('\n')}</ul></form>`;

const passOf = (html: string, code: string) => parseQuickPasses(html)?.find((p) => p.code === code);

describe('parseQuickPasses', () => {
  test('reads every pass on the page', () => {
    expect(parseQuickPasses(AFTERNOON)!.map((p) => [p.code, p.price, p.available])).toEqual([
      ['ultimate', 8000, true],
      ['taron-daylight', 1200, true],
      ['taron-after-dark', 1200, true],
      ['black-mamba', 1000, true],
      ['winjas-fear', 700, true],
      ['winjas-force', 700, true],
      ['colorado-adventure', 700, true],
      ['maus-au-chocolat', 500, true],
      ['mystery-castle', 500, true],
      ['talocan', 500, true],
      ['chiapas', 500, true],
      ['die-3-mausketiere', 500, false],
    ]);
  });

  test('reads when a pass is valid', () => {
    expect(passOf(AFTERNOON, 'taron-daylight')).toEqual({
      code: 'taron-daylight',
      name: 'Quick Pass Taron Daylight',
      available: true,
      soldOut: false,
      price: 1200,
      validFrom: null,
      validUntil: '16:00',
    });
    expect(passOf(AFTERNOON, 'taron-after-dark')).toMatchObject({validFrom: '17:00', validUntil: null});
  });

  // "Erhältlich bis 18:30 Uhr" is the last sale, not the last ride.
  test('does not read the end of the sale as the end of the validity', () => {
    expect(AFTERNOON).toContain('Erhältlich bis 18:30 Uhr');
    expect(passOf(AFTERNOON, 'maus-au-chocolat')).toMatchObject({validFrom: null, validUntil: null});
  });

  test('keeps the price of a pass after its last sale', () => {
    expect(passOf(AFTER_LAST_SALE, 'taron-daylight')).toMatchObject({available: false, price: 1200});
    expect(passOf(AFTER_LAST_SALE, 'chiapas')).toMatchObject({available: false, price: 500});
    expect(passOf(AFTER_LAST_SALE, 'taron-after-dark')).toMatchObject({available: true, price: 1200});
  });

  test('tells sold out for now from no longer sold today', () => {
    const soldOut = parseQuickPasses(AFTER_LAST_SALE)!.filter((p) => !p.available);
    expect(soldOut.map((p) => [p.code, p.soldOut])).toEqual([
      ['taron-daylight', false],
      ['chiapas', false],
      ['die-3-mausketiere', true],
    ]);
  });

  test('a sold-out pass has no price when the item list is missing', () => {
    const html = AFTERNOON.replace('quickpassViewItemList', 'renamed');
    expect(passOf(html, 'die-3-mausketiere')).toMatchObject({available: false, price: null});
    expect(passOf(html, 'black-mamba')).toMatchObject({available: true, price: 1000});
  });

  test('a pass marked unavailable is not on sale, even with a price', () => {
    const html = page(item('talocan', 'Quick Pass Talocan', '', '5.00')
      .replace('quickpass__item ', 'quickpass__item quickpass__item--unavailable '));
    expect(passOf(html, 'talocan')).toMatchObject({available: false, price: 500});
  });

  test.each([
    ['bis 16:30 Uhr', null, '16:30'],
    ['ab 9 h', '09:00', null],
    ['ab 17:00 Uhr bis 20:00 Uhr', '17:00', '20:00'],
    ['ab 10 Jahren', null, null],
    ['bis 99:00 Uhr', null, null],
  ])('reads "%s"', (info, validFrom, validUntil) => {
    expect(passOf(page(item('taron', 'Quick Pass Taron', info, '12.00')), 'taron'))
      .toMatchObject({validFrom, validUntil});
  });

  test('the closed shop has no passes', () => {
    expect(parseQuickPasses(CLOSED)).toEqual([]);
  });

  test.each([
    ['an empty page', ''],
    ['a page without passes or the closed notice', '<main><h1>Wartungsarbeiten</h1></main>'],
  ])('%s is not read as a closed shop', (_, html) => {
    expect(parseQuickPasses(html)).toBeNull();
  });
});

describe('Phantasialand Quick Passes', () => {
  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(`${TODAY}T13:30:00Z`));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const OPEN_TODAY = [{title: 'Wintertraum: 11 a.m. – 08 p.m.', days_selected: [TODAY, '2027-01-16']}];
  const CLOSED_TODAY = [
    {title: 'Theme park closed', days_selected: [TODAY]},
    {title: 'Wintertraum: 11 a.m. – 08 p.m.', days_selected: ['2027-01-16']},
  ];

  /** Park with a stubbed shop page, calendar and wait times. F.L.Y. is 203. */
  function stubbedPark(html: string, calendar: any[] = OPEN_TODAY): Phantasialand {
    const park = new Phantasialand();
    const stamp = new Date().toISOString();
    vi.spyOn(park, 'getQuickPasses').mockResolvedValue(parseQuickPasses(html));
    vi.spyOn(park, 'getCalendarJSON').mockResolvedValue(calendar);
    vi.spyOn(park, 'getParkInfos').mockResolvedValue(null);
    vi.spyOn(park, 'getSignage').mockResolvedValue([...RIDE_IDS, '203'].map((poiId) => ({
      poiId,
      updatedAt: stamp,
      waitTime: 25,
      open: poiId !== '8',
      showTimes: null,
    })));
    return park;
  }

  async function paidQueues(park: Phantasialand): Promise<Record<string, any>> {
    const live = await park.getLiveData();
    return Object.fromEntries(live.map((ld) => [ld.id, ld.queue?.PAID_RETURN_TIME]));
  }

  test('publishes a pass next to the wait time', async () => {
    const live = await stubbedPark(AFTERNOON).getLiveData();

    expect(live.find((ld) => ld.id === '52')).toEqual({
      id: '52',
      status: 'OPERATING',
      queue: {
        STANDBY: {waitTime: 25},
        PAID_RETURN_TIME: {
          state: 'AVAILABLE',
          returnStart: null,
          returnEnd: null,
          price: {currency: 'EUR', amount: 1000},
        },
      },
    });
  });

  test('publishes a sold-out pass on a closed ride as finished', async () => {
    const live = await stubbedPark(AFTERNOON).getLiveData();

    expect(live.find((ld) => ld.id === '8')).toEqual({
      id: '8',
      status: 'CLOSED',
      queue: {
        PAID_RETURN_TIME: {
          state: 'FINISHED',
          returnStart: null,
          returnEnd: null,
          price: {currency: 'EUR', amount: 500},
        },
      },
    });
  });

  describe('a pass that cannot be bought on a running ride', () => {
    test('is temporarily full when it is sold out for now', async () => {
      const html = page(item('talocan', 'Quick Pass Talocan', ''));
      expect((await paidQueues(stubbedPark(html)))['26']).toMatchObject({
        state: 'TEMP_FULL', returnStart: null, returnEnd: null,
      });
    });

    test('is finished after its last sale', async () => {
      expect((await paidQueues(stubbedPark(AFTER_LAST_SALE)))['28'].state).toBe('FINISHED');
    });

    test('gives way to another pass for the ride that is on sale', async () => {
      const html = page(
        item('taron-daylight', 'Quick Pass Taron Daylight | bis 16 h', ''),
        item('taron-after-dark', 'Quick Pass Taron After Dark | ab 17 h', '', '12.00'),
      );
      expect((await paidQueues(stubbedPark(html)))[TARON]).toMatchObject({
        state: 'AVAILABLE', returnStart: `${TODAY}T17:00:00+01:00`,
      });
    });
  });

  test('leaves out a ride that is not sold on its own', async () => {
    expect((await paidQueues(stubbedPark(AFTERNOON)))['203']).toBeUndefined();
  });

  describe('Taron', () => {
    test('publishes Daylight while it is on sale', async () => {
      expect((await paidQueues(stubbedPark(AFTERNOON)))[TARON]).toMatchObject({
        state: 'AVAILABLE',
        returnStart: null,
        returnEnd: `${TODAY}T16:00:00+01:00`,
      });
    });

    test('publishes After Dark once Daylight is no longer sold', async () => {
      expect((await paidQueues(stubbedPark(AFTER_LAST_SALE)))[TARON]).toMatchObject({
        state: 'AVAILABLE',
        returnStart: `${TODAY}T17:00:00+01:00`,
        returnEnd: null,
      });
    });

    test('does not depend on the order of the passes on the page', async () => {
      const html = page(
        item('taron-after-dark', 'Quick Pass Taron After Dark | ab 17 h', '', '12.00'),
        item('taron-daylight', 'Quick Pass Taron Daylight | bis 16 h', '', '12.00'),
      );
      expect((await paidQueues(stubbedPark(html)))[TARON].returnEnd).toBe(`${TODAY}T16:00:00+01:00`);
    });

    // Product code without a suffix.
    test('publishes a single pass without times', async () => {
      const html = page(item('taron', 'Quick Pass Taron', 'Einmalig gültig für 1 Person.', '10.00'));
      expect((await paidQueues(stubbedPark(html)))[TARON]).toEqual({
        state: 'AVAILABLE',
        returnStart: null,
        returnEnd: null,
        price: {currency: 'EUR', amount: 1000},
      });
    });

    test('uses the summer time offset', async () => {
      vi.setSystemTime(new Date('2027-07-01T10:00:00Z'));
      const html = page(item('taron', 'Quick Pass Taron', 'bis 16:00 Uhr', '12.00'));
      expect((await paidQueues(stubbedPark(html)))[TARON].returnEnd).toBe('2027-07-01T16:00:00+02:00');
    });
  });

  // Its notice is the same before the sale starts, during a pause and after the
  // sale, so it says nothing about today's passes being finished.
  test.each([
    ['the shop is closed', CLOSED, OPEN_TODAY],
    ['the park is closed but the shop is open', AFTERNOON, CLOSED_TODAY],
    ['the park and the shop are closed', CLOSED, CLOSED_TODAY],
  ])('publishes only the wait times when %s', async (_, html, calendar) => {
    const live = await stubbedPark(html, calendar).getLiveData();
    expect(live.find((ld) => ld.id === TARON)).toEqual({
      id: TARON, status: 'OPERATING', queue: {STANDBY: {waitTime: 25}},
    });
    expect(live.filter((ld) => ld.queue?.PAID_RETURN_TIME)).toEqual([]);
  });

  test('leaves out a ride the open shop does not list', async () => {
    const queues = await paidQueues(stubbedPark(page(item('talocan', 'Quick Pass Talocan', '', '5.00'))));
    expect(queues['26'].state).toBe('AVAILABLE');
    expect(RIDE_IDS.filter((id) => queues[id])).toEqual(['26']);
  });

  test('follows the shop when the calendar cannot be read', async () => {
    expect((await paidQueues(stubbedPark(AFTERNOON, [])))['52'].state).toBe('AVAILABLE');

    const park = stubbedPark(AFTERNOON);
    vi.spyOn(park, 'getCalendarJSON').mockRejectedValue(new Error('HTTP 500'));
    expect((await paidQueues(park))['52'].state).toBe('AVAILABLE');
  });

  describe('Ultimate', () => {
    const scheduleOf = async (park: Phantasialand) => (await park.getSchedules())[0].schedule;

    test('is a package on today only', async () => {
      const schedule = await scheduleOf(stubbedPark(AFTERNOON));
      expect(schedule.map((day) => [day.date, day.purchases])).toEqual([
        [TODAY, [{
          type: 'PACKAGE',
          id: 'quickpass-ultimate',
          name: 'Quick Pass Ultimate',
          price: {amount: 8000, currency: 'EUR'},
          available: true,
        }]],
        ['2027-01-16', undefined],
      ]);
    });

    test('is not available once sold out', async () => {
      const html = page(item('ultimate', 'Quick Pass Ultimate | inkl. F.L.Y.', '')) +
        '<script>window.quickpassViewItemList = {"ecommerce":{"items":[{"item_id":"quickpass-ultimate-20270115","price":80}]}};</script>';
      expect((await scheduleOf(stubbedPark(html)))[0].purchases)
        .toMatchObject([{price: {amount: 8000}, available: false}]);
    });

    test.each([
      ['the shop is closed', CLOSED, OPEN_TODAY],
      ['the park is closed', AFTERNOON, CLOSED_TODAY],
    ])('is left out when %s', async (_, html, calendar) => {
      const schedule = await scheduleOf(stubbedPark(html, calendar));
      expect(schedule.length).toBeGreaterThan(0);
      expect(schedule.every((day) => day.purchases === undefined)).toBe(true);
    });
  });

  describe('reading the shop', () => {
    const urls: string[] = [];
    const cacheKey = () => CacheLib.keys().find((key) => key.includes('loadQuickPasses'));

    function shopAnswers(html: string, status = 200): Phantasialand {
      urls.length = 0;
      CacheLib.clearMatching('Phantasialand', {contains: 'loadQuickPasses'});
      setHttpTransport(async (request) => {
        urls.push(request.url);
        return new Response(html, {status, headers: {'content-type': 'text/html; charset=UTF-8'}});
      });
      return new Phantasialand();
    }

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      setHttpTransport(null);
      CacheLib.clearMatching('Phantasialand', {contains: 'loadQuickPasses'});
    });

    test('requests the German page', async () => {
      expect(await shopAnswers(AFTERNOON).getQuickPasses()).toHaveLength(12);
      expect(urls).toEqual(['https://shop.phantasialand.de/de/quick-pass']);
      expect(console.warn).not.toHaveBeenCalled();
    });

    test.each([
      ['an open shop for 1 minute', AFTERNOON, 60],
      ['a closed shop for 10 minutes', CLOSED, 600],
    ])('caches %s', async (_, html, seconds) => {
      const park = shopAnswers(html);
      await park.getQuickPasses();
      await park.getQuickPasses();
      expect(urls).toHaveLength(1);

      expect(CacheLib.expiresAt(cacheKey()!)).toBe(Date.now() + seconds * 1000);
    });

    // The live data waits for the shop, so a failure must not be repeated on
    // every update.
    test.each([
      ['an unrecognised page', '<h1>Wartungsarbeiten</h1>', 200],
      ['an error', 'Not found', 404],
    ])('tries again 5 minutes after %s', async (_, html, status) => {
      const park = shopAnswers(html, status);
      expect(await park.getQuickPasses()).toBeNull();
      expect(await park.getQuickPasses()).toBeNull();
      expect(urls).toHaveLength(1);
      expect(CacheLib.expiresAt(cacheKey()!)).toBe(Date.now() + 300_000);

      vi.setSystemTime(Date.now() + 301_000);
      await park.getQuickPasses();
      expect(urls).toHaveLength(2);
    });

    test('an unrecognised page only costs the Quick Passes', async () => {
      const park = shopAnswers('<h1>Wartungsarbeiten</h1>');
      vi.spyOn(park, 'getSignage').mockResolvedValue([
        {poiId: '52', updatedAt: new Date().toISOString(), waitTime: 25, open: true, showTimes: null},
      ]);
      expect(await park.getLiveData()).toEqual([
        {id: '52', status: 'OPERATING', queue: {STANDBY: {waitTime: 25}}},
      ]);
    });

    test('warns about a pass for a ride it does not know', async () => {
      const park = shopAnswers(page(item('river-quest', 'Quick Pass River Quest', '', '5.00')));
      await park.getQuickPasses();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('river-quest'));
    });
  });
});
