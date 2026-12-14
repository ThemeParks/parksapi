/**
 * Plopsaland Ardennes (Plopsa Coo), a park the Plopsa middleware API does not
 * serve. Its entities are read from the park's own website: the park plan page
 * embeds a list of every point of interest, and the shows page lists the
 * shows. Opening hours come from the website's calendar, the same feed the
 * other two Plopsa parks read.
 *
 * There is no live wait feed for this park, so none is published.
 *
 * Fixtures, all trimmed real pages read on 2026-12-14 while the park is shut
 * for the winter:
 *  - `parkplan-2026-12-14.html`: the settings block of the park plan page,
 *    kept to the park plan
 *  - `shows-events-2026-12-14.html`: the show cards of the shows page
 *  - `calendar-2026-12-14.json`: three shut days, and the first three open
 *    days of February and of March
 */
import {afterAll, afterEach, describe, expect, test} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {Plopsaland, PlopsalandDeutschland} from '../plopsa.js';
import {plopsaCalendarSchedule, type CalendarDay, type CalendarDaySlot} from '../calendar.js';
import {PlopsalandArdennes, ardennesParkPlan, ardennesShows} from '../plopsalandardennes.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

const PLAN = fixture('parkplan-2026-12-14.html');
const SHOWS = fixture('shows-events-2026-12-14.html');
const CALENDAR = JSON.parse(fixture('calendar-2026-12-14.json'));

const TZ = 'Europe/Brussels';
const SITE = 'https://park.example.invalid';

type Pages = {plan?: string | Error; shows?: string | Error; calendar?: object | Error};

const answer = (page: string | object | Error): Promise<any> =>
  page instanceof Error ? Promise.reject(page) : Promise.resolve({
    text: async () => page,
    json: async () => page,
  });

/**
 * A probe with its own site address and its own method cache. The method
 * cache is keyed by class and prefix, not by instance, so probes that hand
 * the park different pages must not share one.
 */
let probes = 0;
const nextSite = () => `https://park${++probes}.example.invalid`;

class Probe extends PlopsalandArdennes {
  constructor(private pages: Pages = {}, site = nextSite()) {
    super({config: {siteUrl: site}});
    this.site = site;
  }

  private site: string;

  override getCacheKeyPrefix(): string {
    return `plopsa:test:${this.site}`;
  }

  override async fetchParkMap(): Promise<any> {
    return answer(this.pages.plan ?? PLAN);
  }

  override async fetchShows(): Promise<any> {
    return answer(this.pages.shows ?? SHOWS);
  }

  override async fetchCalendar(): Promise<any> {
    return answer(this.pages.calendar ?? CALENDAR);
  }

  entities(): Promise<Entity[]> {
    return this.getEntities();
  }

  live(): Promise<LiveData[]> {
    return this.getLiveData();
  }

  schedules(): Promise<EntitySchedule[]> {
    return this.getSchedules();
  }
}

const byName = (entities: Entity[], name: string) => entities.find((e) => e.name === name);
const ofTypes = (entities: Entity[], entityType: string, attractionType?: string) =>
  entities.filter((e) => e.entityType === entityType && (attractionType === undefined || (e as any).attractionType === attractionType));

afterEach(() => {
  setHttpTransport(null);
  for (const key of ['PLOPSALANDARDENNES_SITEURL', 'PLOPSA_SITEURL']) delete process.env[key];
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('registration', () => {
  test('is registered under Plopsa beside the other two parks', async () => {
    const entry = await getDestinationById('plopsalandardennes');
    expect(entry).toBeDefined();
    expect(entry!.category).toBe('Plopsa');
    expect(entry!.name).toBe('Plopsaland Ardennes');
    expect((await getDestinationById('plopsaland'))!.DestinationClass).toBe(Plopsaland);
    expect((await getDestinationById('plopsalanddeutschland'))!.DestinationClass).toBe(PlopsalandDeutschland);
  });

  test('reads its site address from its own setting, then from the Plopsa one', () => {
    expect(new PlopsalandArdennes().siteUrl).toBe('');
    process.env.PLOPSA_SITEURL = 'https://shared.example.invalid';
    expect(new PlopsalandArdennes().siteUrl).toBe('https://shared.example.invalid');
    process.env.PLOPSALANDARDENNES_SITEURL = 'https://own.example.invalid';
    expect(new PlopsalandArdennes().siteUrl).toBe('https://own.example.invalid');
  });

  test('publishes the destination in Brussels time at the park’s own pin', async () => {
    const [destination] = await new Probe().getDestinations();
    expect(destination).toMatchObject({
      id: 'plopsalandardennes',
      name: 'Plopsaland Ardennes',
      entityType: 'DESTINATION',
      timezone: TZ,
      location: {latitude: 50.393889, longitude: 5.874444},
    });
  });

  test('keeps its method cache apart from the other Plopsa parks', () => {
    const prefixes = [PlopsalandArdennes, Plopsaland, PlopsalandDeutschland].map((park) => new park().getCacheKeyPrefix());
    expect(new Set(prefixes).size).toBe(3);
    expect(new PlopsalandArdennes().getCacheKeyPrefix()).toBe('plopsa:plopsaland-ardennes');
  });
});

// ---------------------------------------------------------------------------
describe('the pages it reads', () => {
  test('asks the park’s own site for the plan, the shows and the calendar', async () => {
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      const page = request.url.endsWith('/park-map') ? PLAN : request.url.endsWith('/shows-events') ? SHOWS : JSON.stringify(CALENDAR);
      return new Response(page, {status: 200});
    });
    class Fresh extends PlopsalandArdennes {
      override getCacheKeyPrefix(): string {
        return `plopsa:test:${SITE}`;
      }
    }
    const park = new Fresh({config: {siteUrl: SITE}});
    await park.getEntities();
    await park.getSchedules();
    expect(urls.map((url) => url.split('?')[0])).toEqual([
      `${SITE}/park-map`,
      `${SITE}/shows-events`,
      `${SITE}/api/opening-hours-calendar`,
    ]);
    expect(urls[2]).toMatch(/start=\d{4}-\d{2}-\d{2}&end=\d{4}-\d{2}-\d{2}$/);
  });
});

// ---------------------------------------------------------------------------
describe('buildEntityList', () => {
  test('publishes the park, every attraction, game, restaurant and show', async () => {
    const entities = await new Probe().entities();
    expect(entities).toHaveLength(45);
    expect(entities.find((e) => e.entityType === 'PARK')).toMatchObject({
      id: 'plopsalandardennespark',
      name: 'Plopsaland Ardennes',
      parentId: 'plopsalandardennes',
      destinationId: 'plopsalandardennes',
      timezone: TZ,
    });
    expect(ofTypes(entities, 'ATTRACTION')).toHaveLength(26);
    expect(ofTypes(entities, 'RESTAURANT')).toHaveLength(9);
    expect(ofTypes(entities, 'SHOW')).toHaveLength(8);
  });

  test('a point of interest takes the id of the park plan and sits under the park', async () => {
    const entities = await new Probe().entities();
    const bobsleigh = byName(entities, 'Bobsleigh')!;
    expect(bobsleigh).toMatchObject({id: '1152', parentId: 'plopsalandardennespark', destinationId: 'plopsalandardennes'});
    expect(byName(entities, 'La Cascade')).toMatchObject({id: '1227', entityType: 'RESTAURANT'});
  });

  test('a show takes the slug of its page', async () => {
    const entities = await new Probe().entities();
    expect(byName(entities, 'Meet The Smurfs')).toMatchObject({id: 'meet-the-smurfs', entityType: 'SHOW'});
    expect(byName(entities, 'Gargamel and the Smurf-Eating Plant')).toMatchObject({id: 'gargamel-and-smurf-eating-plant'});
  });

  test('names are decoded', async () => {
    const entities = await new Probe().entities();
    expect(byName(entities, "Heidi's Meadow")).toBeDefined();
    expect(byName(entities, 'Meet Bumba & Plop')).toBeDefined();
  });

  test('a ride is a ride', async () => {
    const entities = await new Probe().entities();
    const rides = ofTypes(entities, 'ATTRACTION', 'RIDE').map((e) => String(e.name)).sort();
    expect(rides).toHaveLength(18);
    for (const name of ['The Smurfer', 'Vicky The Ride', 'DinoSplash', 'Bobsleigh', 'Karting', 'Scooters', 'Mini Pedal Boats', 'The Traffic Park']) {
      expect(rides, name).toContain(name);
    }
  });

  test('what is not a ride is not typed as one', async () => {
    const entities = await new Probe().entities();
    const others = ofTypes(entities, 'ATTRACTION', 'OTHER').map((e) => String(e.name)).sort();
    expect(others).toEqual(['Duck Fishing', 'Heidi\'s Meadow', 'Minigolf', 'Playground', 'The Dancing Fountains', 'The Watchtower', 'Tin Throwing']);
    expect(byName(entities, 'The Bel RTL Chair Lift')).toMatchObject({attractionType: 'TRANSPORT'});
  });

  test('shops, services, stages and picnic spots are left out', async () => {
    const entities = await new Probe().entities();
    for (const name of ['Plopsa Shop', 'EHBO', 'Toiletten La Cascade', 'Picknickplaats Vieux Coo', 'Podium La Cascade', 'Stage Mayaland', 'Parking', 'Photo Shop Ingang']) {
      expect(byName(entities, name), name).toBeUndefined();
    }
  });

  test('a park plan page without the plan is an error, not an empty park', async () => {
    await expect(new Probe({plan: '<!DOCTYPE html><html><body>Pardon our interruption</body></html>'}).entities()).rejects.toThrow(/park plan/);
  });

  test('a plan that has been emptied is an error too, not a park with nothing in it', async () => {
    const emptied = PLAN.replace(/"poiData":"[^"]*"/, '"poiData":"{}"');
    expect(emptied).not.toBe(PLAN);
    await expect(new Probe({plan: emptied}).entities()).rejects.toThrow(/park plan/);
  });

  test('a shows page without a card is an error, not a park without shows', async () => {
    await expect(new Probe({shows: '<!DOCTYPE html><html><body>Pardon our interruption</body></html>'}).entities()).rejects.toThrow(/shows/);
  });
});

// ---------------------------------------------------------------------------
describe('reading the pages', () => {
  const page = (poiData: unknown) =>
    `<script type="application/json" data-drupal-selector="drupal-settings-json">${JSON.stringify({parkplan: {poiData: JSON.stringify(poiData)}})}</script>`;

  test('the plan is read out of the settings the page embeds for its scripts', () => {
    expect(ardennesParkPlan(PLAN)).toHaveLength(61);
    expect(ardennesParkPlan(PLAN)![0]).toEqual({id: '1146', name: 'The Bel RTL Chair Lift', type: 'Attraction'});
  });

  test('another JSON script on the page does not hide the settings', () => {
    const others = '<script type="application/ld+json">{"@type": "TouristAttraction"}</script>'
      + '<script type="application/json">{"something": "else"}</script>';
    expect(ardennesParkPlan(others + page({1: {label: 'A Ride', type: 'Attraction'}}))).toEqual([
      {id: '1', name: 'A Ride', type: 'Attraction'},
    ]);
  });

  test('the tag is found whatever its case, and however its end tag is written', () => {
    // HTML tag names are case-insensitive, and whitespace may precede ">".
    const ride = {1: {label: 'A Ride', type: 'Attraction'}};
    const upper = page(ride).replaceAll('<script', '<SCRIPT').replaceAll('</script>', '</SCRIPT>');
    expect(ardennesParkPlan(upper)).toEqual([{id: '1', name: 'A Ride', type: 'Attraction'}]);
    // A browser ends the tag at the first ">", whatever sits before it.
    for (const end of ['</script >', '</script\t\n bar>', '</SCRIPT foo>']) {
      const closed = page(ride).replace('</script>', `${end}\n<p>after</p>`);
      expect(ardennesParkPlan(closed), end).toEqual([{id: '1', name: 'A Ride', type: 'Attraction'}]);
    }
  });

  test('a name the plan stores encoded is decoded', () => {
    const plan = page({1: {label: 'Snack &amp; Drink', type: 'Food and drinks'}});
    expect(ardennesParkPlan(plan)).toEqual([{id: '1', name: 'Snack & Drink', type: 'Food and drinks'}]);
  });

  test('a plan that is not JSON, or has no point of interest with a name, is no plan', () => {
    expect(ardennesParkPlan('not html')).toBeNull();
    expect(ardennesParkPlan('<script type="application/json" data-drupal-selector="drupal-settings-json">{</script>')).toBeNull();
    expect(ardennesParkPlan(page({}))).toBeNull();
    expect(ardennesParkPlan(page({1: {label: ' ', type: 'Shop'}}))).toBeNull();
    expect(ardennesParkPlan(page({1: {label: 'No type'}}))).toBeNull();
  });

  test('a show card counts when it names the show and links to its page', () => {
    expect(ardennesShows(SHOWS)).toHaveLength(8);
    expect(ardennesShows(SHOWS)![0]).toEqual({id: 'gargamel-and-smurf-eating-plant', name: 'Gargamel and the Smurf-Eating Plant'});
    expect(ardennesShows('<main>nothing here</main>')).toBeNull();
    const cards = [
      '<div data-component-id="plopsa_theme:card"><h3 class="app-card__title"><span>No link</span></h3></div>',
      '<div data-component-id="plopsa_theme:card"><a href="/en/plopsaland-ardennes/attractions/bobsleigh"></a><h3 class="app-card__title"><span>Wrong section</span></h3></div>',
    ].join('');
    expect(ardennesShows(cards)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('buildLiveData', () => {
  test('publishes nothing: the park has no live wait feed', async () => {
    expect(await new Probe().live()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('buildSchedules', () => {
  test('publishes each open day with the hours the calendar states', async () => {
    const [park, ...others] = await new Probe().schedules();
    expect(park.id).toBe('plopsalandardennespark');
    expect(others).toEqual([]);
    expect(park.schedule).toEqual([
      {date: '2027-02-06', type: 'OPERATING', openingTime: '2027-02-06T10:30:00+01:00', closingTime: '2027-02-06T17:00:00+01:00'},
      {date: '2027-02-07', type: 'OPERATING', openingTime: '2027-02-07T10:30:00+01:00', closingTime: '2027-02-07T17:00:00+01:00'},
      {date: '2027-02-08', type: 'OPERATING', openingTime: '2027-02-08T10:30:00+01:00', closingTime: '2027-02-08T17:00:00+01:00'},
      {date: '2027-03-01', type: 'OPERATING', openingTime: '2027-03-01T10:30:00+01:00', closingTime: '2027-03-01T17:00:00+01:00'},
      {date: '2027-03-02', type: 'OPERATING', openingTime: '2027-03-02T10:30:00+01:00', closingTime: '2027-03-02T17:00:00+01:00'},
      {date: '2027-03-03', type: 'OPERATING', openingTime: '2027-03-03T10:30:00+01:00', closingTime: '2027-03-03T17:00:00+01:00'},
    ]);
  });

  test('a calendar that cannot be read publishes no hours and does not fail', async () => {
    expect(await new Probe({calendar: new Error('HTTP request not OK: 403 Forbidden')}).schedules()).toEqual([]);
    const entities = await new Probe({calendar: new Error('HTTP request not OK: 403 Forbidden')}).entities();
    expect(entities).toHaveLength(45);
  });
});

// ---------------------------------------------------------------------------
describe('how long the calendar is held', () => {
  /** Seconds left on every live cache row whose key mentions `needle`, by key. */
  const secondsLeft = (needle: string): Array<{key: string; seconds: number}> =>
    CacheLib.keys()
      .filter((key) => key.includes(needle))
      .map((key) => ({key, seconds: (CacheLib.expiresAt(key)! - Date.now()) / 1000}));

  const park = () => {
    const site = nextSite();
    class Fresh extends PlopsalandArdennes {
      override getCacheKeyPrefix(): string {
        return `plopsa:test:${site}`;
      }
    }
    return {site, park: new Fresh({config: {siteUrl: site}})};
  };

  test('a body that is not JSON, sent with HTTP 200, is held for minutes and never as the parsed calendar', async () => {
    const {site, park: ardennes} = park();
    setHttpTransport(async () => new Response('<html>Access denied</html>', {status: 200}));
    expect(await ardennes.getSchedules()).toEqual([]);

    const rows = secondsLeft(site);
    // The block page sits at the HTTP layer for the short window only.
    expect(rows.length).toBeGreaterThan(0);
    for (const {key, seconds} of rows) expect(seconds, key).toBeLessThanOrEqual(300);
    // Nothing is held as a parsed calendar, so the next read asks again.
    expect(rows.filter(({key}) => key.includes('getCalendar'))).toEqual([]);
  });

  test('a calendar that is read is held for the long period as the parsed result, the request only briefly', async () => {
    const {site, park: ardennes} = park();
    setHttpTransport(async () => new Response(JSON.stringify(CALENDAR), {status: 200}));
    expect((await ardennes.getSchedules())[0].schedule).toHaveLength(6);

    const rows = secondsLeft(site);
    const parsed = rows.filter(({key}) => key.includes('getCalendar'));
    const requests = rows.filter(({key}) => key.includes('/api/opening-hours-calendar') && !key.includes('getCalendar'));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].seconds).toBeGreaterThan(43000);
    expect(requests).toHaveLength(1);
    expect(requests[0].seconds).toBeLessThanOrEqual(300);
  });

  test('JSON that is not a calendar is not held as one', async () => {
    const {site, park: ardennes} = park();
    setHttpTransport(async () => new Response('{"error": "blocked"}', {status: 200}));
    expect(await ardennes.getSchedules()).toEqual([]);
    expect(secondsLeft(site).filter(({key}) => key.includes('getCalendar'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('plopsaCalendarSchedule, shared with the other Plopsa parks', () => {
  const day = (slots: CalendarDaySlot[], extra: Partial<CalendarDay> = {}): CalendarDay => ({slots, ...extra});

  test('takes each open slot of each day, across months', () => {
    const schedule = plopsaCalendarSchedule({schedule: {
      '2027-02': {'2027-02-06': day([{type: 'open', start_time: '2027-02-06T10:30:00+01:00', end_time: '2027-02-06T17:00:00+01:00'}])},
      '2027-03': {'2027-03-01': day([{type: 'open', start_time: '2027-03-01T10:30:00+01:00', end_time: '2027-03-01T17:00:00+01:00'}])},
    }});
    expect(schedule.map((entry) => entry.date)).toEqual(['2027-02-06', '2027-03-01']);
  });

  test('leaves out a sold-out day, a slot that is not open, and a slot without an end', () => {
    const open = {type: 'open', start_time: '2027-02-06T10:30:00+01:00', end_time: '2027-02-06T17:00:00+01:00'};
    const schedule = plopsaCalendarSchedule({schedule: {'2027-02': {
      '2027-02-06': day([open], {sold_out: true}),
      '2027-02-07': day([{...open, type: 'closed'}]),
      '2027-02-08': day([{...open, end_time: null}]),
      '2027-02-09': day([]),
      '2027-02-10': day([{...open, type: 'other'}, open]),
    }}});
    expect(schedule.map((entry) => entry.date)).toEqual(['2027-02-10']);
  });

  test('a calendar with no schedule is no entries', () => {
    expect(plopsaCalendarSchedule({} as any)).toEqual([]);
    expect(plopsaCalendarSchedule({schedule: null} as any)).toEqual([]);
    expect(plopsaCalendarSchedule({schedule: {'2027-02': null, '2027-03': 'x'} as any})).toEqual([]);
  });
});
