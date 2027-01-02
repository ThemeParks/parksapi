/**
 * SeaWorld Abu Dhabi, the third park on Yas Island.
 *
 * The park is on the same content and timings feeds as Ferrari World and
 * Warner Bros. World, under its own tenant code. Two things about it differ
 * from its siblings and are pinned here:
 *
 *  - its wait feed is not its own. Asked for this tenant, the gateway answers
 *    with Ferrari World's ride list (`wait-placeholder-bilingual.json` is that
 *    body). None of the park's rides carries a wait id, so nothing is joined
 *    today; these tests hold that line if an id ever appears.
 *  - it is the only park of the three with titled shows, in two feeds: seven
 *    under shows, three animal presentations under characters. Every show
 *    carries the same 09:00 to 18:00 window, which is a placeholder rather than
 *    performance times, so shows are published without a schedule.
 *
 * Fixtures are trimmed live responses from 2026-12-14.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {
  YAS_PARKS,
  YasIsland,
  yasFeedIsParkOwn,
  yasSchedule,
  yasParkRides,
  yasParkShows,
  type YasContentRide,
  type YasTiming,
  type YasWaitRow,
} from '../yasisland.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

const TZ = 'Asia/Dubai';
const SEAWORLD = 'SWADB2C';
const FERRARI = 'FWB2C';

/** The two parks that were already on the island, as their trimmed content has them. */
const SIBLINGS: YasContentRide[] = (fixture('content-rides.json') as YasContentRide[]).filter((r) => r.tenantInfo !== SEAWORLD);
const SW_RIDES: YasContentRide[] = fixture('content-seaworld-rides.json');
const SHOWS: YasContentRide[] = fixture('content-shows.json');
const CHARACTERS: YasContentRide[] = fixture('content-characters.json');
const TIMINGS: YasTiming[] = fixture('timings-seaworld.json').parkTimingslist.parkTimings;
/** Ferrari World's ride list, as the gateway answers the SeaWorld tenant. */
const PLACEHOLDER: YasWaitRow[] = fixture('wait-placeholder-bilingual.json').$rootArray;

const CONTENT = [...SIBLINGS, ...SW_RIDES];
const seaworldRides = yasParkRides(CONTENT, SEAWORLD);
const byTitle = (title: string) => seaworldRides.find((r) => r.appTitle === title)!;

/** `wait` is keyed by tenant: a park left out of it gets no rows. */
type Feeds = {
  content?: YasContentRide[];
  wait?: Record<string, YasWaitRow[]>;
  timings?: YasTiming[];
  /** Tenants whose timings request fails. */
  timingsFail?: string[];
  showsFail?: boolean;
};

/** The park with its feeds replaced, at the cached getters, so no cache is read or written. */
class Probe extends YasIsland {
  asked: string[] = [];

  constructor(private feeds: Feeds = {}) {
    super();
  }

  override async getRides(): Promise<YasContentRide[]> {
    return this.feeds.content ?? CONTENT;
  }

  override async getShows(): Promise<YasContentRide[]> {
    if (this.feeds.showsFail) throw new Error('shows feed down');
    return SHOWS;
  }

  override async getCharacters(): Promise<YasContentRide[]> {
    return CHARACTERS;
  }

  override async getWaitRows(tenant: string): Promise<YasWaitRow[]> {
    this.asked.push(tenant);
    return this.feeds.wait?.[tenant] ?? [];
  }

  override async getSchedule(tenant: string): Promise<EntitySchedule['schedule']> {
    if (this.feeds.timingsFail?.includes(tenant)) throw new Error('timings feed down');
    return tenant === SEAWORLD ? yasSchedule(this.feeds.timings ?? TIMINGS, TZ) : [];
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

const attractionsOf = (entities: Entity[], parentId: string) => entities.filter((e) => e.entityType === 'ATTRACTION' && e.parentId === parentId);
const showsOf = (entities: Entity[], parentId: string) => entities.filter((e) => e.entityType === 'SHOW' && e.parentId === parentId);
const titles = (entities: Entity[]) => entities.map((e) => String(e.name)).sort();

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('the third park on the island', () => {
  test('is listed under its tenant code', () => {
    expect(YAS_PARKS.find((p) => p.id === 'seaworldabudhabi')).toEqual({
      tenant: SEAWORLD,
      id: 'seaworldabudhabi',
      name: 'SeaWorld Abu Dhabi',
      latitude: 24.485668,
      longitude: 54.618535,
    });
  });

  test('the destination is still one island', async () => {
    expect(await new Probe().getDestinations()).toEqual([
      expect.objectContaining({id: 'yasisland', name: 'Yas Island', entityType: 'DESTINATION'}),
    ]);
  });

  test('publishes the park and its twelve attractions', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const entities = await new Probe().entities();
    expect(entities.find((e) => e.id === 'seaworldabudhabi')).toMatchObject({
      entityType: 'PARK',
      parentId: 'yasisland',
      destinationId: 'yasisland',
      timezone: TZ,
      location: {latitude: 24.485668, longitude: 54.618535},
    });
    const attractions = attractionsOf(entities, 'seaworldabudhabi');
    expect(attractions).toHaveLength(12);
    for (const ride of SW_RIDES) {
      expect(titles(attractions), String(ride.appTitle)).toContain(ride.appTitle);
    }
    // The siblings are as their trimmed content has them.
    expect(attractionsOf(entities, 'ferrariworldabudhabi')).toHaveLength(6);
    expect(attractionsOf(entities, 'warnerbrosworldabudhabi')).toHaveLength(4);
  });
});

// ---------------------------------------------------------------------------
describe('what is a ride', () => {
  test('the six rides are rides', async () => {
    const attractions = attractionsOf(await new Probe().entities(), 'seaworldabudhabi');
    const rides = attractions.filter((e) => e.attractionType === 'RIDE').map((e) => String(e.name)).sort();
    expect(rides).toEqual(['Eel Racer', 'Hypersphere 360°', 'Jelly Plunge', 'Manta Coaster', 'Octozoom!', 'Turtle Twist']);
  });

  test('a play structure and the midway are not typed as rides', async () => {
    const attractions = attractionsOf(await new Probe().entities(), 'seaworldabudhabi');
    const others = attractions.filter((e) => e.attractionType === 'OTHER').map((e) => String(e.name)).sort();
    expect(others).toEqual(['Explorers’ Sea Base', 'Gallery Games', 'Kelp Climb', 'Launch Bay', 'Penguin Play', 'Shipwreck Cove']);
  });

  test('height limits are tagged as for the other parks', async () => {
    const attractions = attractionsOf(await new Probe().entities(), 'seaworldabudhabi');
    const manta = attractions.find((e) => e.name === 'Manta Coaster')!;
    expect(manta.tags).toEqual([
      expect.objectContaining({tag: 'MINIMUM_HEIGHT', value: {height: 130, unit: 'cm'}}),
      expect.objectContaining({tag: 'MAXIMUM_HEIGHT', value: {height: 196, unit: 'cm'}}),
    ]);
  });

  test('the siblings keep the ride type for every row', async () => {
    const entities = await new Probe().entities();
    for (const park of ['ferrariworldabudhabi', 'warnerbrosworldabudhabi']) {
      for (const attraction of attractionsOf(entities, park)) {
        expect(attraction.attractionType, String(attraction.name)).toBe('RIDE');
      }
    }
  });
});

// ---------------------------------------------------------------------------
describe('shows', () => {
  test('the seven shows and the three animal presentations are published', async () => {
    const shows = showsOf(await new Probe().entities(), 'seaworldabudhabi');
    expect(titles(shows)).toEqual([
      'A Pearl Diver’s Life', 'Animal Care Center', 'Armillary Show', 'Costume Characters', 'Dolphin Presentation',
      'Sea Lion Presentation', 'Stilt Walkers', 'The Camel and Heron Puppets', 'The Fisherman & The Mermaid', 'The Seafarer Jugglers',
    ].sort());
  });

  test('a show takes the id of its content row and sits under the park', async () => {
    const shows = showsOf(await new Probe().entities(), 'seaworldabudhabi');
    const dolphin = shows.find((e) => e.name === 'Dolphin Presentation')!;
    expect(dolphin.id).toBe('f5dd17eb6ccb4f2581fe8226fc3ed05b');
    expect(dolphin).toMatchObject({parentId: 'seaworldabudhabi', destinationId: 'yasisland', timezone: TZ});
  });

  test('the other parks publish no show: their rows have no title', () => {
    expect(yasParkShows(SHOWS, CHARACTERS, FERRARI)).toEqual([]);
    // An untitled or inactive SeaWorld row is left out for the same reason.
    const base = {id: 's', appTitle: 'A Show', tenantInfo: SEAWORLD, active: '1', subTypeKey: 'Swad-Live-Show'};
    expect(yasParkShows([{...base, appTitle: null}], [], SEAWORLD)).toEqual([]);
    expect(yasParkShows([{...base, active: '0'}], [], SEAWORLD)).toEqual([]);
    expect(yasParkShows([{...base, id: null}], [], SEAWORLD)).toEqual([]);
    expect(yasParkShows([base], [], SEAWORLD)).toHaveLength(1);
    expect(yasParkShows([base, {...base}], [], SEAWORLD)).toHaveLength(1);
    // A habitat or a feeding under characters is not a show.
    expect(yasParkShows([], [{...base, subTypeKey: 'Swad-Habitat'}], SEAWORLD)).toEqual([]);
    expect(yasParkShows([], [{...base, subTypeKey: 'Swad-Feeding'}], SEAWORLD)).toEqual([]);
  });

  test('no show has a schedule or live data', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new Probe();
    const schedules = await probe.schedules();
    expect(schedules.filter((s) => s.schedule.length > 0).map((s) => s.id)).toEqual(['seaworldabudhabi']);
    // Every show states the same 09:00 to 18:00: a placeholder, not a performance.
    expect(new Set(SHOWS.filter((s) => s.tenantInfo === SEAWORLD).map((s) => `${s.startTime}-${s.endTime}`))).toEqual(new Set(['09:00-18:00']));
    const liveIds = (await probe.live()).map((l) => l.id);
    for (const show of showsOf(await probe.entities(), 'seaworldabudhabi')) {
      expect(liveIds).not.toContain(show.id);
    }
  });
});

// ---------------------------------------------------------------------------
describe('opening hours', () => {
  test('come from the timings feed, as for the other parks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const [park] = (await new Probe().schedules()).filter((s) => s.id === 'seaworldabudhabi');
    expect(park.schedule).toHaveLength(108);
    expect(park.schedule[0]).toEqual({
      date: '2026-12-14',
      type: 'OPERATING',
      openingTime: '2026-12-14T10:00:00+04:00',
      closingTime: '2026-12-14T19:00:00+04:00',
    });
    expect(park.schedule[4]).toMatchObject({date: '2026-12-18', closingTime: '2026-12-18T20:00:00+04:00'});
  });
});

// ---------------------------------------------------------------------------
describe('live data', () => {
  test('no attraction has a wait id, so the wait feed is not even asked for', async () => {
    expect(seaworldRides.every((r) => r.rideWaitTimeId == null)).toBe(true);
    const probe = new Probe();
    const live = await probe.live();
    expect(live).toEqual([]);
    // Ferrari World and Warner Bros. World are asked; this park is not.
    expect(probe.asked).toEqual(expect.arrayContaining([FERRARI]));
    expect(probe.asked).not.toContain(SEAWORLD);
  });

  test('a feed is the park’s own when one of its rows names one of its rides', () => {
    expect(yasFeedIsParkOwn(seaworldRides, PLACEHOLDER)).toBe(false);
    expect(yasFeedIsParkOwn(seaworldRides, [])).toBe(true);
    // Ferrari World's rows name Ferrari World's rides, whatever their case and spacing.
    const ferrari = yasParkRides(CONTENT, FERRARI);
    const own: YasWaitRow[] = [
      {RideID: '3', RideName: 'Bell’ Italia'},
      {RideID: '5', RideName: '  flying aces '},
      {RideID: '99', RideName: 'A Ride The Content Feed Has Retired'},
    ];
    expect(yasFeedIsParkOwn(ferrari, own)).toBe(true);
    expect(yasFeedIsParkOwn(ferrari, [{RideID: '3', RideName: 'Manta Coaster'}])).toBe(false);
  });

  test('a feed that is not the park’s own publishes nothing, even when a wait id lines up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Row 21 is Turbo Track on the placeholder feed. Give Manta Coaster that id.
    expect(PLACEHOLDER.find((r) => r.RideID === '21')!.RideName).toBe('Turbo Track');
    const manta = byTitle('Manta Coaster');
    const content = CONTENT.map((r) => (r.id === manta.id ? {...r, rideWaitTimeId: '21'} : r));
    const live = await new Probe({content, wait: {[SEAWORLD]: PLACEHOLDER}}).live();
    expect(live).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('not the park');
  });

  test('the park’s own feed, should it come, is published on the id', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manta = byTitle('Manta Coaster');
    const content = CONTENT.map((r) => (r.id === manta.id ? {...r, rideWaitTimeId: '21'} : r));
    const rows: YasWaitRow[] = [{RideID: '21', RideName: 'Manta Coaster  ', RideStatus: 'ACTIVE', BronzeStatus: '40', SilverGoldStatus: '10'}];
    expect(await new Probe({content, wait: {[SEAWORLD]: rows}}).live()).toEqual([
      {id: manta.id, status: 'OPERATING', queue: {STANDBY: {waitTime: 40}, PAID_STANDBY: {waitTime: 10}}},
    ]);
  });
});

// ---------------------------------------------------------------------------
describe('a feed that fails', () => {
  const BASE = 'https://gateway.example';

  /** The park on a stub transport: `shows` and `characters` answer with the given status and body. */
  function onWire(feeds: {shows?: [number, unknown]; characters?: [number, unknown]}): YasIsland {
    setHttpTransport(async (request) => {
      const [status, body] =
        request.url.endsWith('/shows') ? feeds.shows ?? [200, []]
        : request.url.endsWith('/characters') ? feeds.characters ?? [200, []]
        : [404, {}];
      return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
    });
    return new YasIsland({config: {apiBase: BASE, contentKey: 'k', waitKey: 'k'}} as any);
  }

  afterEach(() => {
    setHttpTransport(null);
    CacheLib.clearAll();
  });

  test.each([
    ['shows', 'getShows' as const],
    ['characters', 'getCharacters' as const],
  ])('a 200 answer that is not a list is an error for %s, not an empty list', async (feed, method) => {
    const dest = onWire({[feed]: [200, {status: 500, error: 'Something went wrong'}]});
    await expect(dest[method]()).rejects.toThrow(`${feed} feed did not return a list`);
    // The failure is not stored: the next call asks again and reads the list.
    setHttpTransport(async () => new Response(JSON.stringify(SHOWS), {status: 200, headers: {'content-type': 'application/json'}}));
    CacheLib.clearAll();
    expect(await dest[method]()).toHaveLength(SHOWS.length);
  });

  test('an empty list is still a list', async () => {
    const dest = onWire({shows: [200, []], characters: [200, []]});
    expect(await dest.getShows()).toEqual([]);
    expect(await dest.getCharacters()).toEqual([]);
  });

  test('a failing shows feed fails the entity list: shows are not dropped from a published one', async () => {
    // A list without the shows would read as every show having been removed.
    await expect(new Probe({showsFail: true}).entities()).rejects.toThrow('shows feed down');
  });

  test('one park\'s failing timings do not take the other parks\' hours down', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const schedules = await new Probe({timingsFail: [SEAWORLD]}).schedules();
    expect(schedules.map((s) => s.id)).toEqual(['ferrariworldabudhabi', 'warnerbrosworldabudhabi']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('SeaWorld Abu Dhabi');
  });

  test('every park\'s timings failing is an error, not an empty list of hours', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(new Probe({timingsFail: YAS_PARKS.map((p) => p.tenant)}).schedules()).rejects.toThrow('timings feed down');
  });
});
