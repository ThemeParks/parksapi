/**
 * Wild Adventures on the Herschend base class.
 *
 * The park files its content differently from its siblings: rides carry a
 * "Rides" category (none is tagged "All Attractions"), the water slides carry
 * only "Slides", and its seasonal shows sit in the events list rather than the
 * show list. These tests pin what that produces, offline, from trimmed real
 * responses taken on 2026-12-14.
 *
 * Fixtures:
 *  - `wild-adventures-activities-2026-12-14.json`: the activities feed, every
 *    record, trimmed to the fields the base class reads
 *  - `wild-adventures-schedule-2026-12-14.json`: two days of the daily
 *    schedule, one shut (2026-12-14) and one open (2026-12-19)
 *  - `wild-adventures-wait-times-closed-2026-12-14.json`: the wait feed while
 *    the park is shut, which keeps the previous day's statuses
 *
 * The schedule's park key is a stand-in here. A test passes the same stand-in
 * as the park's own id, so the base class's key filter is exercised without a
 * configured value in the repo.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue} from '../../../http.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {HFEActivity, WildAdventures} from '../hfe.js';

type WaitRow = {rideId: number | null; rideName: string; operationStatus: string; waitTime: number | null; waitTimeDisplay: string};

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

const ACTIVITIES: HFEActivity[] = fixture('wild-adventures-activities-2026-12-14.json');
const DAYS: any[] = fixture('wild-adventures-schedule-2026-12-14.json');
const CLOSED_WAIT: WaitRow[] = fixture('wild-adventures-wait-times-closed-2026-12-14.json');

/** The park key in the schedule fixture (the real one is a configured value). */
const PARK_KEY = '00000000-0000-4000-8000-000000000000';
const TZ = 'America/New_York';

/** Saturday 2026-12-19, 18:30, inside the park's published 12:00 to 21:00. */
const OPEN_NOW = new Date('2026-12-19T18:30:00-05:00');
/** Monday 2026-12-14, 15:00: the park is shut and the schedule has no hours. */
const CLOSED_NOW = new Date('2026-12-14T15:00:00-05:00');

const SHOW_LIST = '3216c686-7a0d-467d-8af3-2c1e8aa11b1d';
const EVENT_LIST = '4d75beb5-05e8-407f-87f8-265bd6c188b5';

const byTitle = (title: string): HFEActivity | undefined => ACTIVITIES.find((a) => a.title === title);
const inList = (listId: string) => ACTIVITIES.filter((a) => a.activityListId === listId);
const names = (entities: Entity[]) => entities.map((e) => String(e.name)).sort();

class Probe extends WildAdventures {
  constructor(
    private overrides: {activities?: HFEActivity[]; days?: any[]; waitTimes?: WaitRow[]} = {},
  ) {
    super({config: {parkId: PARK_KEY}});
  }

  override async getActivities(): Promise<HFEActivity[]> {
    return this.overrides.activities ?? ACTIVITIES;
  }

  override async getSchedule(): Promise<any[]> {
    return this.overrides.days ?? DAYS;
  }

  override async getWaitTimes(): Promise<WaitRow[]> {
    return this.overrides.waitTimes ?? CLOSED_WAIT;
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

const liveById = (live: LiveData[], id: string) => live.find((l) => l.id === id);
const scheduleOf = (schedules: EntitySchedule[], id: string) => schedules.find((s) => s.id === id);

afterEach(() => {
  vi.useRealTimers();
  delete process.env.WILDADVENTURES_TIMEZONE;
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('registration', () => {
  test('is registered under Herschend', async () => {
    const entry = await getDestinationById('wildadventures');
    expect(entry).toBeDefined();
    expect(entry!.category).toEqual(['Herschend', 'Wild Adventures']);
    expect(entry!.name).toBe('Wild Adventures');
  });

  test('reads its settings under WILDADVENTURES_', () => {
    process.env.WILDADVENTURES_TIMEZONE = 'test/park';
    expect(new WildAdventures().timezone).toBe('test/park');
  });

  test('publishes the destination in the park’s own time zone and place', async () => {
    const [destination] = await new Probe().getDestinations();
    expect(destination).toMatchObject({
      id: 'wildadventures',
      name: 'Wild Adventures',
      entityType: 'DESTINATION',
      timezone: TZ,
      location: {latitude: 30.72, longitude: -83.323333},
    });
  });
});

// ---------------------------------------------------------------------------
describe('buildEntityList', () => {
  test('publishes the park entity', async () => {
    const park = (await new Probe().entities()).find((e) => e.entityType === 'PARK');
    expect(park).toMatchObject({
      id: 'wildadventurespark',
      name: 'Wild Adventures',
      parentId: 'wildadventures',
      destinationId: 'wildadventures',
      timezone: TZ,
    });
  });

  test('publishes every ride and every water slide', async () => {
    const attractions = (await new Probe().entities()).filter((e) => e.entityType === 'ATTRACTION');
    // 29 records tagged Rides and 10 tagged only Slides.
    expect(attractions).toHaveLength(39);
    for (const title of ['Boomerang', 'Twisted Typhoon', 'Hakini Rapids', 'Ohana Bay', 'Kona Cliffs']) {
      expect(names(attractions), title).toContain(title);
    }
  });

  test('leaves out what the park files under other attractions', async () => {
    const attractions = (await new Probe().entities()).filter((e) => e.entityType === 'ATTRACTION');
    for (const title of ['Adventure Arcade', 'Geronimo', 'Gator Games', 'Dinosaur Explore', 'Face Painting']) {
      expect(names(attractions), title).not.toContain(title);
    }
    // Animals, venues and services never become attractions either.
    expect(names(attractions)).not.toContain('Tiger Tales Theater');
    expect(names(attractions)).not.toContain('Restroom');
  });

  test('publishes the dining outlets as restaurants', async () => {
    const restaurants = (await new Probe().entities()).filter((e) => e.entityType === 'RESTAURANT');
    const dining = ACTIVITIES.filter((a) => (a.activityCategories ?? []).includes('All Dining'));
    expect(restaurants).toHaveLength(dining.length);
    expect(names(restaurants)).toContain('Lonestar BBQ');
  });

  test('a ride carries its coordinates and height limits', async () => {
    const americanFlyers = (await new Probe().entities()).find((e) => e.name === 'American Flyers');
    expect(americanFlyers!.id).toBe(byTitle('American Flyers')!.id);
    expect(americanFlyers!.location).toEqual({latitude: 30.719592834015923, longitude: -83.32332411800861});
    expect(americanFlyers!.tags).toEqual([expect.objectContaining({tag: 'MINIMUM_HEIGHT', value: {height: 36, unit: 'in'}})]);
  });

  test('publishes a show only while the schedule lists it', async () => {
    const shows = (await new Probe().entities()).filter((e) => e.entityType === 'SHOW');
    // Every record in the show list that the 2026-12-19 schedule names.
    for (const title of ['Giraffe Feeding', 'Tiger Tales', 'Zookeeper Talk: Lions']) {
      expect(names(shows), title).toContain(title);
    }
    // Categorised as shows, but their season ended in 2025 or 2026 and nothing is scheduled.
    for (const title of ['Potato Sack Race', 'Hay Maze', 'Just Larry', 'LumiNight Sky Drone Show']) {
      expect(names(shows), title).not.toContain(title);
    }
  });

  test('the Christmas shows filed with the events are shows too', async () => {
    const shows = (await new Probe().entities()).filter((e) => e.entityType === 'SHOW');
    const scheduled = [
      'The Miracle of Christmas - A Living Nativity',
      'A Very Puppet Christmas',
      'Gingie\'s Kitchen Show',
      'Carol of the Animals Lake Show',
      'Rudolph and Friends Meet & Greet!',
      'The Magic of Christmas Tree Lighting',
      'The Spirit of Christmas',
      'Visit with Santa',
      'Mrs. Claus\' Story Time',
    ];
    for (const title of scheduled) {
      expect(names(shows), title).toContain(title);
    }
    // Scheduled, but in the events list without a show category: lights, trails and campfires.
    for (const title of ['Twinkling Timbers', 'Holly Jolly Junction', 'Campfire S’mores', 'Frosted Garden']) {
      expect(names(shows), title).not.toContain(title);
    }
    // Last Christmas's shows, still filed as shows but not scheduled.
    expect(names(shows)).not.toContain('Christmas with Tiger Friends');
    expect(shows).toHaveLength(12);
  });

  test('an uncategorised record in the show list is still a show once it is scheduled', async () => {
    const gatorsLive = byTitle('Gators Live')!;
    expect(gatorsLive.activityListId).toBe(SHOW_LIST);
    expect(gatorsLive.activityCategories ?? []).toEqual([]);
    const summerDay = {
      date: '2026-07-04T00:00:00',
      parkHours: [],
      activities: [{cmsKey: gatorsLive.id, events: [{from: '2026-07-04T13:00:00', to: null}]}],
    };
    const shows = (await new Probe({days: [summerDay, DAYS[1]]}).entities()).filter((e) => e.entityType === 'SHOW');
    expect(names(shows)).toContain('Gators Live');
  });

  test('a show takes the id of its own record', async () => {
    const shows = (await new Probe().entities()).filter((e) => e.entityType === 'SHOW');
    const tigerTales = shows.find((e) => e.name === 'Tiger Tales');
    expect(tigerTales!.id).toBe(byTitle('Tiger Tales')!.id);
    expect(tigerTales!.parentId).toBe('wildadventurespark');
  });

  test('the fixtures really do hold the two lists this park is configured with', () => {
    // Guards the tests above against the upstream renumbering its lists.
    expect(inList(SHOW_LIST).map((a) => a.title)).toContain('Tiger Tales');
    expect(inList(EVENT_LIST).map((a) => a.title)).toContain('Visit with Santa');
  });
});

// ---------------------------------------------------------------------------
describe('buildLiveData while the park is shut', () => {
  test('every ride the feed still lists is CLOSED', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(CLOSED_NOW);
    const live = await new Probe().live();
    // 34 rows in the feed, 6 of which name no attraction (see the orphan test).
    expect(live).toHaveLength(28);
    for (const entry of live) {
      expect(entry.status, String(entry.id)).toBe('CLOSED');
      expect(entry.queue).toBeUndefined();
    }
    expect(liveById(live, byTitle('Boomerang')!.id)).toEqual({id: byTitle('Boomerang')!.id, status: 'CLOSED'});
  });

  test('the feed’s misspelling of Pharaoh’s Fury still finds the ride', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(CLOSED_NOW);
    const pharaohsFury = byTitle("Pharaoh's Fury")!;
    expect(CLOSED_WAIT.map((w) => w.rideName)).toContain("Pharoah's Fury");
    const live = await new Probe().live();
    expect(liveById(live, pharaohsFury.id)).toEqual({id: pharaohsFury.id, status: 'CLOSED'});
  });

  test('a water slide listed with a suffix still finds the ride', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(CLOSED_NOW);
    // No wait id on the record and none on the row: only the name can join
    // them, and the feed writes it "Ohana Bay (SI)".
    const ohanaBay = byTitle('Ohana Bay')!;
    expect(ohanaBay.rideWaitTimeRideId).toBeNull();
    expect(CLOSED_WAIT.find((w) => w.rideName === 'Ohana Bay (SI)')!.rideId).toBeNull();
    const live = await new Probe().live();
    expect(liveById(live, ohanaBay.id)).toEqual({id: ohanaBay.id, status: 'CLOSED'});
  });

  test('a wait row with no attraction of its own gets no entry', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(CLOSED_NOW);
    const entities = await new Probe().entities();
    const live = await new Probe().live();
    const orphanRows = ['Critter Crawl', 'Kite Flyer', 'Turtle Race', 'Frog Hopper(WA)', 'Yo-Yo (BY)', 'Jungle Rumble (BY)'];
    expect(orphanRows.filter((name) => CLOSED_WAIT.some((w) => w.rideName === name))).toHaveLength(6);
    for (const row of orphanRows) {
      expect(names(entities), row).not.toContain(row);
    }
    const ids = new Set(entities.map((e) => e.id));
    for (const entry of live) {
      expect(ids.has(entry.id), entry.id).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
describe('buildLiveData while the park is open', () => {
  const row = (rideName: string, operationStatus: string, waitTime: number | null, waitTimeDisplay = ''): WaitRow =>
    ({rideId: null, rideName, operationStatus, waitTime, waitTimeDisplay});

  test('a reading is published with its wait', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(OPEN_NOW);
    const americanFlyers = byTitle('American Flyers')!;
    const probe = new Probe({waitTimes: [row('American Flyers', 'OPEN', 25, '25 minutes')]});
    expect(await probe.live()).toEqual([{id: americanFlyers.id, status: 'OPERATING', queue: {STANDBY: {waitTime: 25}}}]);
  });

  test('the Horizon Wheel takes the wait the feed lists under its old name', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(OPEN_NOW);
    // The ride was renamed in 2025 and the feed was not. Its record carries no
    // wait id, so only the alias joins them. The row is a reading from
    // 2026-12-18, while the park was open.
    const horizonWheel = byTitle('Horizon Wheel')!;
    expect(horizonWheel.rideWaitTimeRideId).toBeNull();
    expect(byTitle('Century Wheel')).toBeUndefined();
    const reading: WaitRow = {rideId: 3004, rideName: 'Century Wheel', operationStatus: 'OPEN', waitTime: 15, waitTimeDisplay: '15'};
    expect(CLOSED_WAIT.find((w) => w.rideName === reading.rideName)!.rideId).toBe(reading.rideId);
    const probe = new Probe({waitTimes: [reading]});
    expect(await probe.live()).toEqual([{id: horizonWheel.id, status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}}]);
  });

  test('an empty status is CLOSED, never operating', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(OPEN_NOW);
    const konaCliffs = byTitle('Kona Cliffs')!;
    const probe = new Probe({waitTimes: [row('Kona Cliffs', '', null)]});
    expect(await probe.live()).toEqual([{id: konaCliffs.id, status: 'CLOSED'}]);
  });

  test('a temporary closure is DOWN while the park is open', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(OPEN_NOW);
    const aviator = byTitle('Aviator')!;
    const probe = new Probe({waitTimes: [row('Aviator', 'TEMPORARILY CLOSED', null, 'TEMPORARILY CLOSED')]});
    expect(await probe.live()).toEqual([{id: aviator.id, status: 'DOWN'}]);
  });

  test('the same closure is CLOSED once the park has shut', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date('2026-12-19T22:00:00-05:00'));
    const aviator = byTitle('Aviator')!;
    const probe = new Probe({waitTimes: [row('Aviator', 'TEMPORARILY CLOSED', null, 'TEMPORARILY CLOSED')]});
    expect(await probe.live()).toEqual([{id: aviator.id, status: 'CLOSED'}]);
  });

  test('a wait row is joined to the ride by its id before its name', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(OPEN_NOW);
    const boomerang = byTitle('Boomerang')!;
    expect(boomerang.rideWaitTimeRideId).toBe('3003');
    const probe = new Probe({waitTimes: [{...row('A Name The Content Does Not Use', 'OPEN', 10), rideId: 3003}]});
    expect(await probe.live()).toEqual([{id: boomerang.id, status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}}]);
  });
});

// ---------------------------------------------------------------------------
describe('buildSchedules', () => {
  test('publishes the park hours for the days it opens and nothing for a shut day', async () => {
    const park = scheduleOf(await new Probe().schedules(), 'wildadventurespark');
    expect(park!.schedule).toEqual([
      {
        date: '2026-12-19',
        type: 'OPERATING',
        openingTime: '2026-12-19T12:00:00-05:00',
        closingTime: '2026-12-19T21:00:00-05:00',
      },
    ]);
  });

  test('a show with a start and an end gets each performance', async () => {
    const visitWithSanta = scheduleOf(await new Probe().schedules(), byTitle('Visit with Santa')!.id);
    expect(visitWithSanta!.schedule).toEqual([
      {date: '2026-12-19', type: 'OPERATING', openingTime: '2026-12-19T14:00:00-05:00', closingTime: '2026-12-19T16:00:00-05:00'},
      {date: '2026-12-19', type: 'OPERATING', openingTime: '2026-12-19T18:00:00-05:00', closingTime: '2026-12-19T21:00:00-05:00'},
    ]);
  });

  test('a show with only a start time gets no showtime', async () => {
    // Tiger Tales lists 15:00 and 17:00 with no end, and the record has no
    // duration: an end would have to be invented.
    const schedules = await new Probe().schedules();
    expect(scheduleOf(schedules, byTitle('Tiger Tales')!.id)).toBeUndefined();
  });

  test('every show schedule belongs to a show the entity list published', async () => {
    const entities = await new Probe().entities();
    const schedules = await new Probe().schedules();
    const showIds = new Set(entities.filter((e) => e.entityType === 'SHOW').map((e) => e.id));
    for (const s of schedules) {
      expect(s.id === 'wildadventurespark' || showIds.has(s.id), s.id).toBe(true);
    }
  });
});
