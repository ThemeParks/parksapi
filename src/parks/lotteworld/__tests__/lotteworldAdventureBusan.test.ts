/**
 * Lotte World Adventure Busan on the Lotte World base class.
 *
 * The park shares Seoul's API: one request returns the attraction list, each
 * ride carrying a status code, a wait and its own hours for one date. Three
 * things about that feed drive these tests, all from a real sample:
 *
 *  - the status outlives the day. Two hours after the park shut on
 *    2026-12-14, 15 rides still said "Normal operation" with no wait;
 *  - the wait is empty for most rides, so an empty wait does not mean shut;
 *  - two entries (a talking tree and a mirror maze) never carry a status.
 *
 * So "Normal operation" is read against the park's own hours, a positive wait
 * is published whatever the clock says, and a hold that only makes sense
 * during the day (wind, rain, a temporary check) is DOWN inside the hours and
 * CLOSED outside them.
 *
 * The fixture `busan-all-list-after-close-2026-12-14.json` is the trimmed
 * English feed read at 20:44 in Seoul, after the 18:55 close. Tests of the
 * open-hours path change rows of it and say so.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {AttractionVo, LotteWorld, LotteWorldAdventureBusan} from '../lotteworld.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

type Row = AttractionVo;

const FEED = fixture('busan-all-list-after-close-2026-12-14.json');
const AFTER_CLOSE: Row[] = FEED.atrctVoList;

const TZ = 'Asia/Seoul';

/** Monday 2026-12-14, 20:30 in Seoul: the park shut at 18:55. */
const SHUT = new Date('2026-12-14T20:30:00+09:00');
/** The same day at 13:00: inside every ride's hours. */
const OPEN = new Date('2026-12-14T13:00:00+09:00');
/** The same day at 10:30: the park is open, Candy Train opens at 11:00. */
const MORNING = new Date('2026-12-14T10:30:00+09:00');

/** Attraction codes, by ride. */
const ID = {
  giantRevolution: '6331',
  forbiddenCastle: '6330',
  piratesSwingShip: '6329',
  bangAndDrop: '6325',
  giantSplash: '142',
  giantDigger: '120',
  giantSwing: '121',
  ogresFlume: '138',
  candyTrain: '139',
  mysteriousCookieTrain: '150',
  fantasticFountains: '141',
  gallopingGoats: '148',
  kidstoria: '140',
  talkingTree: '135',
  mirrorMaze: '126',
  caveOfTheGhosts: '6212',
};

const row = (id: string): Row => {
  const found = AFTER_CLOSE.find((r) => r.shopSysCd === id);
  if (!found) throw new Error(`no attraction ${id} in the fixture`);
  return found;
};

/** The fixture with a few rows changed, by attraction code. */
const feed = (...changes: Array<Partial<Row> & {shopSysCd: string}>): Row[] =>
  AFTER_CLOSE.map((r) => {
    const change = changes.find((c) => c.shopSysCd === r.shopSysCd);
    return change ? {...r, ...change} : r;
  });

/** Every row stamped with another status and wait. */
const allRows = (code: string | null, name: string | null, wait = ''): Row[] =>
  AFTER_CLOSE.map((r) => ({...r, atrctSttsCd: code, atrctSttsNm: name, waitTm: wait}));

const at = (date: Date) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(date);
};

class Probe extends LotteWorldAdventureBusan {
  constructor(private rows: Row[] = AFTER_CLOSE) {
    super();
  }

  /** The attraction list as the cached getter would hand it to the builders. */
  override async getAllAttractions(): Promise<Row[]> {
    return this.rows;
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

const liveOf = (live: LiveData[], id: string) => live.find((l) => l.id === id);
const entityOf = (entities: Entity[], id: string) => entities.find((e) => e.id === id);
const scheduleOf = (schedules: EntitySchedule[], id: string) => schedules.find((s) => s.id === id);

afterEach(() => {
  vi.useRealTimers();
  for (const key of ['LOTTEWORLD_APIURL', 'LOTTEWORLDADVENTUREBUSAN_APIURL']) delete process.env[key];
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('registration', () => {
  test('is registered beside Seoul under Lotte World', async () => {
    const entry = await getDestinationById('lotteworldadventurebusan');
    expect(entry).toBeDefined();
    expect(entry!.category).toBe('Lotte World');
    expect(entry!.name).toBe('Lotte World Adventure Busan');
    expect((await getDestinationById('lotteworld'))!.DestinationClass).toBe(LotteWorld);
  });

  test('reads the API address and key through the prefix it shares with Seoul', () => {
    process.env.LOTTEWORLD_APIURL = 'https://seoul.example.invalid';
    process.env.LOTTEWORLD_APIKEY = 'shared-key';
    const park = new LotteWorldAdventureBusan();
    expect(park.apiURL).toBe('https://seoul.example.invalid');
    expect(park.apiKey).toBe('shared-key');
    // The class name comes first, so the park can be pointed at its own.
    process.env.LOTTEWORLDADVENTUREBUSAN_APIURL = 'https://busan.example.invalid';
    expect(new LotteWorldAdventureBusan().apiURL).toBe('https://busan.example.invalid');
  });

  test('keeps Seoul’s settings on Seoul', () => {
    process.env.LOTTEWORLD_APIURL = 'https://seoul.example.invalid';
    process.env.LOTTEWORLD_SCHEDULEURL = 'https://hours.example.invalid';
    const seoul = new LotteWorld();
    expect(seoul.apiURL).toBe('https://seoul.example.invalid');
    expect(seoul.scheduleURL).toBe('https://hours.example.invalid');
    expect(seoul.getCacheKeyPrefix()).toBe('lotteworld');
    expect(new LotteWorldAdventureBusan().getCacheKeyPrefix()).toBe('lotteworldadventurebusan');
  });

  test('publishes the destination in Seoul time at the park’s own pin', async () => {
    const [destination] = await new Probe().getDestinations();
    expect(destination).toMatchObject({
      id: 'lotteworldadventurebusan',
      name: 'Lotte World Adventure Busan',
      entityType: 'DESTINATION',
      timezone: TZ,
      location: {latitude: 35.196388888, longitude: 129.215},
    });
  });
});

// ---------------------------------------------------------------------------
describe('buildEntityList', () => {
  test('publishes the park and every attraction the park lists', async () => {
    const entities = await new Probe().entities();
    expect(entities).toHaveLength(26);
    expect(entities.find((e) => e.entityType === 'PARK')).toMatchObject({
      id: 'lotteworldadventurebusanpark',
      name: 'Lotte World Adventure Busan',
      entityType: 'PARK',
      parentId: 'lotteworldadventurebusan',
      destinationId: 'lotteworldadventurebusan',
      timezone: TZ,
    });
    const attractions = entities.filter((e) => e.entityType === 'ATTRACTION');
    expect(attractions).toHaveLength(24);
    for (const r of AFTER_CLOSE) {
      expect(entityOf(entities, r.shopSysCd), r.shopSysCd).toBeDefined();
    }
  });

  test('asks the API for this park’s store, with the key, under its own name', async () => {
    const requests: Array<{request: HttpRequestOptions; caller: any}> = [];
    setHttpTransport(async (request, caller) => {
      requests.push({request, caller});
      return new Response(JSON.stringify({atrctVoList: [
        {...row(ID.giantRevolution), useYn: 'Y'},
        {...row(ID.giantDigger), useYn: 'N'},
      ]}), {status: 200, headers: {'content-type': 'application/json'}});
    });
    try {
      const park = new LotteWorldAdventureBusan({config: {apiURL: 'https://api.example.invalid', apiKey: 'test-key'}});
      // The real path: the request, then the cached getter, which drops what is out of use.
      expect((await park.getAllAttractions()).map((a) => a.shopSysCd)).toEqual([ID.giantRevolution]);
      expect(requests).toHaveLength(1);
      const {request, caller} = requests[0];
      expect(request.method).toBe('POST');
      expect(request.url).toBe('https://api.example.invalid/master/allList');
      const body = typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body as Uint8Array);
      expect(JSON.parse(body)).toEqual({storeCd: 'HC01806', langCd: 'HC01702', custId: '', loginId: ''});
      expect((request.headers as Record<string, string>).apikey).toBe('test-key');
      // Alerts key on this name, so the park is reported apart from Seoul.
      expect(caller.className).toBe('LotteWorldAdventureBusan');
      expect(caller.methodName).toBe('fetchAllList');
    } finally {
      setHttpTransport(null);
    }
  });

  test('decodes the HTML entities the feed leaves in names', async () => {
    const entities = await new Probe().entities();
    expect(entityOf(entities, ID.ogresFlume)!.name).toBe('Ogre’s Flume');
  });

  test('a walk-through or a play area is not typed as a ride', async () => {
    const entities = await new Probe().entities();
    expect(entityOf(entities, ID.caveOfTheGhosts)).toMatchObject({attractionType: 'OTHER'});
    expect(entityOf(entities, ID.mirrorMaze)).toMatchObject({attractionType: 'OTHER'});
    expect(entityOf(entities, ID.kidstoria)).toMatchObject({attractionType: 'OTHER'});
  });

  test('the talking tree is typed as a show', async () => {
    const entities = await new Probe().entities();
    expect(entityOf(entities, ID.talkingTree)).toMatchObject({attractionType: 'SHOW'});
  });

  test('everything else is a ride', async () => {
    const entities = await new Probe().entities();
    const rides = entities.filter((e) => (e as any).attractionType === 'RIDE');
    expect(rides).toHaveLength(20);
    expect(entityOf(entities, ID.giantDigger)).toMatchObject({attractionType: 'RIDE'});
  });

  test('a height range becomes a minimum and a maximum', async () => {
    const entities = await new Probe().entities();
    expect(entityOf(entities, ID.gallopingGoats)!.tags).toEqual([
      expect.objectContaining({tag: 'MINIMUM_HEIGHT', value: {height: 90, unit: 'cm'}}),
      expect.objectContaining({tag: 'MAXIMUM_HEIGHT', value: {height: 140, unit: 'cm'}}),
    ]);
  });

  test('a ride children may board with an adult gets the lower minimum and the solo minimum', async () => {
    const entities = await new Probe().entities();
    // 140 cm to ride alone; from 120 cm with a companion. It soaks its riders.
    expect(entityOf(entities, ID.ogresFlume)!.tags).toEqual([
      expect.objectContaining({tag: 'MINIMUM_HEIGHT', value: {height: 120, unit: 'cm'}}),
      expect.objectContaining({tag: 'MINIMUM_HEIGHT_UNACCOMPANIED', value: {height: 140, unit: 'cm'}}),
      expect.objectContaining({tag: 'MAY_GET_WET'}),
    ]);
  });

  test('a ride with a plain minimum gets one tag', async () => {
    const entities = await new Probe().entities();
    expect(entityOf(entities, ID.giantDigger)!.tags).toEqual([
      expect.objectContaining({tag: 'MINIMUM_HEIGHT', value: {height: 130, unit: 'cm'}}),
    ]);
  });

  test('a children-only area gets its maximum and no minimum', async () => {
    const entities = await new Probe().entities();
    expect(entityOf(entities, ID.kidstoria)!.tags).toEqual([
      expect.objectContaining({tag: 'MAXIMUM_HEIGHT', value: {height: 125, unit: 'cm'}}),
    ]);
  });

  test('single rider and the two splash rides are tagged', async () => {
    const entities = await new Probe().entities();
    const withTag = (tag: string) => entities.filter((e) => (e.tags ?? []).some((t) => t.tag === tag)).map((e) => e.id).sort();
    expect(withTag('SINGLE_RIDER')).toEqual(
      [ID.mysteriousCookieTrain, ID.fantasticFountains, ID.forbiddenCastle, ID.giantRevolution, ID.piratesSwingShip].sort(),
    );
    expect(withTag('MAY_GET_WET')).toEqual([ID.giantSplash, ID.ogresFlume].sort());
  });
});

// ---------------------------------------------------------------------------
describe('buildLiveData after the park has shut', () => {
  test('a ride still saying "Normal operation" is CLOSED', async () => {
    at(SHUT);
    expect(AFTER_CLOSE.filter((r) => r.atrctSttsCd === 'HC02901')).toHaveLength(15);
    const live = await new Probe().live();
    for (const r of AFTER_CLOSE.filter((r) => r.atrctSttsCd === 'HC02901')) {
      expect(liveOf(live, r.shopSysCd), r.shopSysCd).toEqual({id: r.shopSysCd, status: 'CLOSED'});
    }
  });

  test('a weather hold or a temporary check after close is CLOSED, not DOWN', async () => {
    at(SHUT);
    const live = await new Probe().live();
    for (const r of AFTER_CLOSE.filter((r) => ['HC02909', 'HC02906', 'HC02907'].includes(String(r.atrctSttsCd)))) {
      expect(liveOf(live, r.shopSysCd), r.shopSysCd).toEqual({id: r.shopSysCd, status: 'CLOSED'});
    }
  });

  test('a ride under a scheduled check stays REFURBISHMENT after close', async () => {
    at(SHUT);
    const live = await new Probe().live();
    expect(liveOf(live, ID.ogresFlume)).toEqual({id: ID.ogresFlume, status: 'REFURBISHMENT'});
  });

  test('an entry that never reports a status gets no live data', async () => {
    at(SHUT);
    const live = await new Probe().live();
    expect(liveOf(live, ID.talkingTree)).toBeUndefined();
    expect(liveOf(live, ID.mirrorMaze)).toBeUndefined();
    expect(live).toHaveLength(22);
  });
});

// ---------------------------------------------------------------------------
describe('buildLiveData while the park is open', () => {
  test('a ride saying "Normal operation" with no wait is OPERATING', async () => {
    at(OPEN);
    const live = await new Probe().live();
    for (const r of AFTER_CLOSE.filter((r) => r.atrctSttsCd === 'HC02901')) {
      expect(liveOf(live, r.shopSysCd), r.shopSysCd).toEqual({id: r.shopSysCd, status: 'OPERATING'});
    }
  });

  test('a wait is published with the ride', async () => {
    at(OPEN);
    const live = await new Probe(feed({shopSysCd: ID.giantRevolution, atrctSttsCd: 'HC02901', waitTm: '35'})).live();
    expect(liveOf(live, ID.giantRevolution)).toEqual({
      id: ID.giantRevolution,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 35}},
    });
  });

  test('a wait of zero is a real reading', async () => {
    at(OPEN);
    const live = await new Probe(feed({shopSysCd: ID.giantRevolution, atrctSttsCd: 'HC02901', waitTm: '0'})).live();
    expect(liveOf(live, ID.giantRevolution)).toEqual({
      id: ID.giantRevolution,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 0}},
    });
  });

  test('a wait is published even outside the ride’s own hours', async () => {
    // Candy Train opens at 11:00. A queue at 10:30 is a ride running early:
    // the reading wins over the timetable.
    at(MORNING);
    const live = await new Probe(feed({shopSysCd: ID.candyTrain, atrctSttsCd: 'HC02901', waitTm: '25'})).live();
    expect(liveOf(live, ID.candyTrain)).toEqual({
      id: ID.candyTrain,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 25}},
    });
  });

  test('before a ride’s own hours, and with no wait, it is CLOSED', async () => {
    at(MORNING);
    const live = await new Probe().live();
    expect(liveOf(live, ID.candyTrain)).toEqual({id: ID.candyTrain, status: 'CLOSED'});
    // The park is open, so a ride with the park's hours is running, and one
    // that opens at noon is not yet.
    expect(liveOf(live, ID.bangAndDrop)).toEqual({id: ID.bangAndDrop, status: 'OPERATING'});
    expect(liveOf(live, ID.forbiddenCastle)).toEqual({id: ID.forbiddenCastle, status: 'CLOSED'});
  });

  test.each([
    ['HC02903', 'Reservation suspended'],
    ['HC02904', 'System maintenance in progress'],
    ['HC02906', 'Temporary Maintenance'],
    ['HC02907', 'Rain Delay'],
    ['HC02908', 'Extreme Cold Alert'],
    ['HC02909', 'Strong Wind Advisory'],
    ['HC02912', 'Heavy Snow Watch'],
    ['HC02914', 'Waiting list is closed'],
    ['HC02918', 'Heat Wave Watch'],
    ['HC02921', 'Track Drying'],
  ])('%s %s is DOWN inside the park’s hours and CLOSED outside them', async (code, name) => {
    at(OPEN);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'DOWN')).toBe(true);
    at(SHUT);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test.each([
    ['HC02905', 'Regular Inspection'],
    ['HC02917', 'Midterm check'],
    ['HC02919', 'Special Inspection'],
    ['HC02920', 'Daily Check'],
  ])('%s %s is REFURBISHMENT at any hour', async (code, name) => {
    at(OPEN);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'REFURBISHMENT')).toBe(true);
    at(SHUT);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'REFURBISHMENT')).toBe(true);
  });

  test.each([
    ['HC02902', 'Reservation Complete'],
    ['HC02910', 'Regular Closure'],
    ['HC02911', 'End of operation'],
    ['HC02913', 'Regular Closing Day'],
    ['HC02915', 'Winter Season Closed'],
    ['HC02916', 'Summer Vacation'],
    ['HC02922', 'Ready for operation'],
    ['HC02925', 'Part 1 is fully booked.'],
    ['HC02927', '2nd Session Booking Closed'],
    ['HC02929', 'Booking Closed'],
    ['HC02930', 'Open at 4 PM'],
  ])('%s %s is CLOSED at any hour, without a warning', async (code, name) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    at(OPEN);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'CLOSED')).toBe(true);
    at(SHUT);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'CLOSED')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    ['HC02924', 'Part 1 Bookable'],
    ['HC02926', 'Part 2 reservations available'],
    ['HC02928', 'Part 3 Bookable'],
  ])('%s %s follows the ride’s hours, like "Normal operation"', async (code, name) => {
    at(OPEN);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'OPERATING')).toBe(true);
    at(SHUT);
    expect((await new Probe(allRows(code, name)).live()).every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test.each([
    ['HC02999', 'Something New'],
    // In the park's code table, but not on a ride yet: "Cross Operation".
    ['HC02931', 'Cross Operation'],
    // Whether it speaks of the ride or only of the express lane is not known.
    ['HC02923', 'Magic Pass not in operation'],
  ])('a status with no settled meaning, %s %s, is CLOSED and reported once', async (code, name) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    at(OPEN);
    const live = await new Probe(allRows(code, name)).live();
    expect(live).toHaveLength(24);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(code);
  });

  test('when the feed describes another date, nothing is called open', async () => {
    // Between midnight and the morning reload the rows can still carry
    // yesterday's date: the park is shut, but on yesterday's timetable.
    at(new Date('2026-12-14T23:30:00+09:00'));
    const stale = AFTER_CLOSE.map((r) => ({...r, resvDt: '20261213'}));
    const live = await new Probe(stale).live();
    expect(liveOf(live, ID.forbiddenCastle)).toBeUndefined();
    // A hold is still what the feed says about the ride.
    expect(liveOf(live, ID.giantSwing)).toEqual({id: ID.giantSwing, status: 'DOWN'});
  });
});

// ---------------------------------------------------------------------------
describe('buildSchedules', () => {
  test('publishes each attraction’s hours for the date the feed describes', async () => {
    at(OPEN);
    const schedules = await new Probe().schedules();
    expect(scheduleOf(schedules, ID.giantRevolution)!.schedule).toEqual([
      {date: '2026-12-14', type: 'OPERATING', openingTime: '2026-12-14T10:00:00+09:00', closingTime: '2026-12-14T18:55:00+09:00'},
    ]);
    expect(scheduleOf(schedules, ID.candyTrain)!.schedule).toEqual([
      {date: '2026-12-14', type: 'OPERATING', openingTime: '2026-12-14T11:00:00+09:00', closingTime: '2026-12-14T17:20:00+09:00'},
    ]);
  });

  test('an entry with no hours gets no schedule', async () => {
    at(OPEN);
    const schedules = await new Probe().schedules();
    expect(scheduleOf(schedules, ID.talkingTree)).toBeUndefined();
    expect(scheduleOf(schedules, ID.mirrorMaze)).toBeUndefined();
  });

  test('does not invent park hours', async () => {
    at(OPEN);
    const schedules = await new Probe().schedules();
    expect(scheduleOf(schedules, 'lotteworldadventurebusanpark')).toBeUndefined();
  });

  test('a date still to come is published', async () => {
    at(new Date('2026-12-14T23:30:00+09:00'));
    const tomorrow = AFTER_CLOSE.map((r) => ({...r, resvDt: '20261215'}));
    const schedules = await new Probe(tomorrow).schedules();
    expect(scheduleOf(schedules, ID.giantRevolution)!.schedule[0]).toMatchObject({date: '2026-12-15'});
  });

  test('a date that has passed is not published', async () => {
    at(OPEN);
    const yesterday = AFTER_CLOSE.map((r) => ({...r, resvDt: '20261213'}));
    expect(await new Probe(yesterday).schedules()).toEqual([]);
  });
});
