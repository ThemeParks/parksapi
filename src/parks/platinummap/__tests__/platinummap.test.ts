/**
 * Nagashima Spa Land and Tokyo Joypolis on the Platinum Map feed.
 *
 * Both parks publish their waits on one digital-map platform. A wait feed
 * lists each spot's status, and a per-spot request gives its name, its place,
 * its categories and the label it shows. The feeds were read twice:
 *
 *  - after both parks had shut on 2026-12-14, which shows that the feed keeps
 *    its daytime rows. Nagashima still showed 19 rides with a visible wait
 *    stamped at 15:59, two hours after closing;
 *  - on 2026-12-15 while both were open, every ten minutes, which shows how
 *    each park's map turns a row into a wait. They differ:
 *
 *    Nagashima Spa Land draws a wait only on a row of the waiting-time kind
 *    (statusType 2) that the park is showing. Its other rides show a label
 *    instead (under inspection, suspended, opens at 11:00), read from the
 *    ride's own record. A ride with neither a flag nor a label of the day is
 *    running as usual: that afternoon the eight rides read as closed were the
 *    five on the long-term closure list of the park's own site and the three
 *    labelled suspended that day;
 *    Tokyo Joypolis prints the number of every row the park is still stamping
 *    as "N分待ち", whatever kind the row says, and prints a row it has stopped
 *    stamping in words instead.
 *
 * So a row is read against the park's hours, and where there are no hours
 * against the time it was stamped.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue, type HTTPObj} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {formatDate} from '../../../datetime.js';
import {
  NAGASHIMA_CROWD_TABLE,
  NagashimaSpaLand,
  TokyoJoypolis,
  joypolisHours,
  nagashimaClosures,
  platinumCalendar,
  platinumClosedRides,
  platinumCrowdStatus,
  platinumLabels,
  platinumLiveData,
  platinumRideTitle,
  platinumRides,
  platinumSpot,
  platinumTodayWindow,
  platinumWaitRows,
  type PlatinumCrowdItem,
  type PlatinumSpot,
  type PlatinumWaitRow,
} from '../platinummap.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

type Feed = {waitingtime: PlatinumWaitRow[]; spots: PlatinumSpot[]};
/** A park's ride records as the per-spot request states them, by spot id. */
type Records = Record<string, {id: number; title: string; [key: string]: unknown}>;

const JOYPOLIS: Feed = fixture('joypolis-after-close-2026-12-14.json');
const NAGASHIMA: Feed = fixture('nagashima-after-close-2026-12-14.json');
/** Tokyo Joypolis's wait feed at 13:01 on 2026-12-15, an hour after the park filled up. */
const JOYPOLIS_DAY: PlatinumWaitRow[] = fixture('joypolis-inside-hours-2026-12-15.json').waitingtime;
/** The same feed at 08:59 that day: every row was reset to 0 and is being stamped, 61 minutes before the park opens. */
const JOYPOLIS_EARLY: PlatinumWaitRow[] = fixture('joypolis-before-open-2026-12-15.json').waitingtime;
/** Nagashima Spa Land's wait feed at 16:22 on 2026-12-15, and each ride's record, which holds the label it shows. */
const NAGASHIMA_DAY: {readAt: string; waitingtime: PlatinumWaitRow[]; records: Records} = fixture('nagashima-inside-hours-2026-12-15.json');
// The spot list was captured without each spot's operational status type. Each
// ride's own record, read the next day, carries it: give the rides theirs, as
// getSpots does, so the list is the one the park builds.
for (const spot of NAGASHIMA.spots) {
  const kind = NAGASHIMA_DAY.records[String(spot.id)]?.spotOperationalStatusType;
  if (typeof kind === 'number') spot.statusKind = kind;
}
/** Nagashima Spa Land's announcement of a ride opening in summer 2027: a ride category, no status of any kind. */
const STAR_SHAPE = 'Summer 2027 - Launching Star Shape';
/** Tokyo Joypolis's hours page, which states today's hours in a short script. */
const JOYPOLIS_OPENTIME = readFileSync(resolve(here, 'fixtures', 'joypolis-opentime-2026-12-15.html'), 'utf8');
/** Nagashima Spa Land's status page on 2026-12-16, with its calendar of the one ride closed each day. */
const STATUS_PAGE = readFileSync(resolve(here, 'fixtures', 'nagashima-status-2026-12-16.html'), 'utf8');
/** Each Nagashima ride's title as the map states it in Japanese, by spot id: the names the status page uses. */
const TITLES_JA: Record<string, string> = fixture('nagashima-titles-ja-2026-12-16.json').titles;
const JA = new Map(Object.entries(TITLES_JA).map(([id, title]) => [Number(id), title]));
const CALENDAR_JANUARY = readFileSync(resolve(here, 'fixtures', 'nagashima-calendar-2027-01.html'), 'utf8');

const TZ = 'Asia/Tokyo';
const API = 'https://map.example.invalid';
const CALENDAR = 'https://park.example.invalid/calendar';
const HOURS_PAGE = 'https://park.example.invalid/opentime/index.html';
const STATUS_URL = 'https://park.example.invalid/attraction/status.html';

/** 2026-12-14, 18:00 in Tokyo: Nagashima Spa Land shut at 16:30. */
const SHUT = new Date('2026-12-14T18:00:00+09:00');
/** The same day at 13:00: inside the 9:30 to 16:30 hours. */
const OPEN = new Date('2026-12-14T13:00:00+09:00');
/** 02:30 the next morning in Tokyo: more than an hour after the feed's last stamp. */
const NIGHT = new Date('2026-12-15T02:30:00+09:00');
/** 2026-12-15, 13:01 in Tokyo: the minute Tokyo Joypolis's daytime feed was read. */
const JOYPOLIS_DAY_AT = new Date('2026-12-15T13:01:00+09:00');
/** The same morning at 08:59: Tokyo Joypolis's early feed was read then. It opens at 10:00. */
const JOYPOLIS_EARLY_AT = new Date('2026-12-15T08:59:00+09:00');
/** 2026-12-15, 16:29 in Tokyo: a minute before Nagashima Spa Land shut, with every label of the day set. */
const NAGASHIMA_LATE = new Date('2026-12-15T16:29:00+09:00');

/** Nagashima Spa Land's hours on the 14th, as the calendar states them. */
const HOURS: EntitySchedule['schedule'] = [{
  date: '2026-12-14',
  type: 'OPERATING',
  openingTime: '2026-12-14T09:30:00+09:00',
  closingTime: '2026-12-14T16:30:00+09:00',
}];
/** The same hours on the 15th, the day the daytime feeds were read. */
const DAY_HOURS: EntitySchedule['schedule'] = [{
  date: '2026-12-15',
  type: 'OPERATING',
  openingTime: '2026-12-15T09:30:00+09:00',
  closingTime: '2026-12-15T16:30:00+09:00',
}];

const NAGASHIMA_RIDES = platinumRides(NAGASHIMA.spots, ['thrill', 'enjoy', 'kids']);
const JOYPOLIS_RIDES = platinumRides(JOYPOLIS.spots, ['Attractions']);
const ride = (rides: PlatinumSpot[], title: string) => rides.find((r) => platinumRideTitle(r.title) === title)!;
/** The ride's record as the map states it, in the answer the per-spot request gives. */
const recordOf = (title: string) => ({spot: NAGASHIMA_DAY.records[String(ride(NAGASHIMA_RIDES, title).id)]});

const at = (date: Date) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(date);
};

/** A row in the shape the feed sends, with the fields a running ride that shows a wait carries. */
const row = (spotId: number, extra: Partial<PlatinumWaitRow> = {}): PlatinumWaitRow => ({
  spotId,
  statusType: 2,
  waitingTime: 20,
  waitingTimeType: 0,
  waitingTimeVisible: true,
  isTemporallyClosed: false,
  isTemporallyPaused: false,
  waitingTimeUpdatedAt: OPEN.toISOString(),
  ...extra,
});

const liveOf = (live: LiveData[], id: string) => live.find((l) => l.id === id);

/** Nagashima Spa Land with its requests answered from fixtures, so the clock can be set freely. */
class Probe extends NagashimaSpaLand {
  constructor(
    private feeds: {
      rows?: PlatinumWaitRow[];
      spots?: PlatinumSpot[];
      schedule?: EntitySchedule['schedule'];
      /** Each ride's record by spot id. A ride without one is a record the map cannot give. */
      records?: Records;
      /** The status page. Left out, the park has no closure page configured; `null` is a page that cannot be read. */
      status?: string | null;
      /** Each ride's Japanese title by spot id. */
      titles?: Record<string, string>;
    } = {},
    site = API,
  ) {
    super({config: {apiBase: site, scheduleUrl: CALENDAR, closureUrl: feeds.status === undefined ? '' : STATUS_URL}});
    this.site = site;
  }

  private site: string;

  /** How many ride records were asked for. */
  recordReads = 0;
  /** How many Japanese titles were asked for. */
  titleReads = 0;
  /** How many times the status page was asked for. */
  pageReads = 0;

  override async fetchClosurePage(): Promise<HTTPObj> {
    this.pageReads++;
    if (this.feeds.status === null) throw new Error('GET /attraction/status.html: 503');
    return {text: async () => this.feeds.status} as unknown as HTTPObj;
  }

  override async fetchSpotJa(spotId: number): Promise<HTTPObj> {
    this.titleReads++;
    const title = (this.feeds.titles ?? TITLES_JA)[String(spotId)];
    if (!title) throw new Error(`GET /spot/${spotId}: 404`);
    return {json: async () => ({spot: {id: spotId, title}})} as unknown as HTTPObj;
  }

  override getCacheKeyPrefix(): string {
    return `platinummap:test:${this.site}`;
  }

  override async getWaitRows(): Promise<PlatinumWaitRow[]> {
    return this.feeds.rows ?? NAGASHIMA.waitingtime;
  }

  override async getSpots(): Promise<PlatinumSpot[]> {
    return this.feeds.spots ?? NAGASHIMA.spots;
  }

  override async getSchedule(): Promise<EntitySchedule['schedule']> {
    return this.feeds.schedule ?? HOURS;
  }

  override async fetchSpot(spotId: number): Promise<HTTPObj> {
    this.recordReads++;
    const record = this.feeds.records?.[String(spotId)];
    if (!record) throw new Error(`GET /spot/${spotId}: 404`);
    return {json: async () => ({spot: record})} as unknown as HTTPObj;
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

/** Tokyo Joypolis with its requests answered from fixtures. */
class JoyProbe extends TokyoJoypolis {
  /** How many times the hours page was asked for. */
  pageReads = 0;

  constructor(
    private feeds: {rows?: PlatinumWaitRow[]; page?: string | null} = {},
  ) {
    super({config: {apiBase: API, scheduleUrl: HOURS_PAGE}});
  }

  override getCacheKeyPrefix(): string {
    return 'platinummap:test:joypolis';
  }

  override async getWaitRows(): Promise<PlatinumWaitRow[]> {
    return this.feeds.rows ?? JOYPOLIS.waitingtime;
  }

  override async getSpots(): Promise<PlatinumSpot[]> {
    return JOYPOLIS.spots;
  }

  /** The park states today's hours on one page: it has no monthly calendar to ask for. */
  override async fetchCalendar(): Promise<HTTPObj> {
    throw new Error('Tokyo Joypolis must not ask for a monthly calendar');
  }

  /** The hours page as the park's site states it. `null` is a page that cannot be read. */
  override async fetchHoursPage(): Promise<HTTPObj> {
    this.pageReads++;
    if (this.feeds.page === null) throw new Error('GET /opentime/: 503');
    return {text: async () => this.feeds.page ?? JOYPOLIS_OPENTIME} as unknown as HTTPObj;
  }

  live(): Promise<LiveData[]> {
    return this.getLiveData();
  }

  schedules(): Promise<EntitySchedule[]> {
    return this.getSchedules();
  }

  entities(): Promise<Entity[]> {
    return this.getEntities();
  }
}

afterEach(() => {
  vi.useRealTimers();
  setHttpTransport(null);
  // The HTTP cache is keyed by address, so one test's answers must not serve the next.
  CacheLib.clear();
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('registration', () => {
  test('each park is its own destination', async () => {
    for (const [id, name] of [['nagashimaspaland', 'Nagashima Spa Land'], ['tokyojoypolis', 'Tokyo Joypolis']]) {
      const entry = await getDestinationById(id);
      expect(entry, id).toBeDefined();
      expect(entry!.name).toBe(name);
    }
  });

  test('the park is published in Tokyo time at its own pin', async () => {
    const [nagashima] = await new Probe().getDestinations();
    expect(nagashima).toMatchObject({
      id: 'nagashimaspaland',
      name: 'Nagashima Spa Land',
      entityType: 'DESTINATION',
      timezone: TZ,
      location: {latitude: 35.029698, longitude: 136.730014},
    });
    const [joypolis] = await new TokyoJoypolis().getDestinations();
    expect(joypolis).toMatchObject({id: 'tokyojoypolis', timezone: TZ, location: {latitude: 35.628508, longitude: 139.775161}});
  });

  test('reads its address from its own name first, then from the shared one', () => {
    process.env.PLATINUMMAP_APIBASE = 'https://shared.example.invalid';
    expect(new NagashimaSpaLand().apiBase).toBe('https://shared.example.invalid');
    process.env.NAGASHIMASPALAND_APIBASE = 'https://own.example.invalid';
    expect(new NagashimaSpaLand().apiBase).toBe('https://own.example.invalid');
    expect(new TokyoJoypolis().apiBase).toBe('https://shared.example.invalid');
    for (const key of ['PLATINUMMAP_APIBASE', 'NAGASHIMASPALAND_APIBASE']) delete process.env[key];
  });
});

// ---------------------------------------------------------------------------
describe('the requests it makes', () => {
  // The clock stays real here: the HTTP queue paces its requests by it.
  test('asks the map for the wait feed, each spot and the calendar', async () => {
    const [first, second] = NAGASHIMA.spots;
    const asked: string[] = [];
    // A one-day calendar page, written for whichever month is asked for.
    const monthPage = (ym: string) => `<a href="./${ym}01.html"><dl><dt>1</dt></dl><p>9:30～17:00</p></a>`;
    const gone = NAGASHIMA.waitingtime.find((row) => !NAGASHIMA.spots.some((spot) => spot.id === row.spotId))!;
    const feed = [{spotId: first.id}, {spotId: second.id}, gone];
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      // The map answers 404 for a spot the feed still lists.
      const missing = request.url.endsWith(`/spot/${gone.spotId}`);
      const ym = /[?&]ym=(\d{6})$/.exec(request.url)?.[1];
      if (ym) asked.push(ym);
      const body = request.url.endsWith('/waitingtime') ? JSON.stringify(feed)
        : request.url.includes('/spot/') ? JSON.stringify({spot: request.url.endsWith(`/spot/${first.id}`) ? first : second})
        : monthPage(ym!);
      return new Response(missing ? 'gone' : body, {status: missing ? 404 : 200});
    });
    const park = new NagashimaSpaLand({config: {apiBase: API, scheduleUrl: CALENDAR}});
    expect(await park.getWaitRows()).toEqual(feed);
    expect((await park.getSpots()).map((spot) => spot.id)).toEqual([first.id, second.id]);
    // Asked for this month and the next: a day from each comes back.
    const published = (await park.getSchedules())[0].schedule.map((entry) => entry.date);
    expect(asked).toHaveLength(2);
    expect(published).toEqual(asked.map((ym) => `${ym.slice(0, 4)}-${ym.slice(4, 6)}-01`));
    expect(urls[0]).toBe(`${API}/map/api/maps/827/waitingtime`);
    expect(urls.slice(1, 4)).toEqual([
      `${API}/map/api/maps/827/spot/${first.id}`,
      `${API}/map/api/maps/827/spot/${second.id}`,
      `${API}/map/api/maps/827/spot/${gone.spotId}`,
    ]);
    expect(urls.filter((url) => url.startsWith(CALENDAR)).every((url) => /[?&]ym=\d{6}$/.test(url))).toBe(true);
  }, 30_000);

  test('each park asks for its own map', async () => {
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      return new Response(JSON.stringify([{spotId: 1}]), {status: 200});
    });
    await new TokyoJoypolis({config: {apiBase: API}}).getWaitRows();
    await new NagashimaSpaLand({config: {apiBase: API}}).getWaitRows();
    expect(urls).toEqual([`${API}/map/api/maps/767/waitingtime`, `${API}/map/api/maps/827/waitingtime`]);
  });

  test('a spot keeps the kind of status the map sets on it', async () => {
    const [a, b, c] = NAGASHIMA.spots;
    // The per-spot answer carries spotOperationalStatusType; a spot without one has no kind.
    const kinds: Record<number, unknown> = {[a.id]: 2, [b.id]: 1};
    setHttpTransport(async (request) => {
      if (request.url.endsWith('/waitingtime')) return new Response(JSON.stringify([a, b, c].map((spot) => ({spotId: spot.id}))));
      const id = Number(request.url.split('/').pop());
      const spot = [a, b, c].find((s) => s.id === id)!;
      return new Response(JSON.stringify({spot: id in kinds ? {...spot, spotOperationalStatusType: kinds[id]} : spot}));
    });
    const spots = await new NagashimaSpaLand({config: {apiBase: API}}).getSpots();
    expect(spots.map((spot) => spot.statusKind)).toEqual([2, 1, null]);
  }, 30_000);

  test('reads each label from the ride\'s own record, for the rides that show labels and no others', async () => {
    const asked: string[] = [];
    const stamp = '2026-12-15T00:22:58.4606621Z';
    setHttpTransport(async (request) => {
      asked.push(request.url);
      if (request.url.endsWith('/waitingtime')) {
        return new Response(JSON.stringify([
          {spotId: 312158, statusType: 2},
          {spotId: 494963, statusType: 1},
          {spotId: 494964, statusType: 1, isTemporallyPaused: true},
        ]));
      }
      // Each record as it stood at the close on 2026-12-15, with the label stamps moved to the morning.
      const id = request.url.split('/').pop()!;
      return new Response(JSON.stringify({spot: {...NAGASHIMA_DAY.records[id], crowdStatusUpdatedAt: stamp}}));
    });
    const items = await new NagashimaSpaLand({config: {apiBase: API}}).getLabels();
    // Steel Dragon 2000 shows a waiting time, so it is not read for a label.
    expect(asked.filter((url) => url.includes('/spot/')).map((url) => Number(url.split('/').pop())).sort()).toEqual([312158, 494963, 494964]);
    expect(items).toEqual([
      // Roller coaster: 休止中, suspended.
      {id: 494963, configId: 0, crowdStatus: 4, crowdStatusVisible: true, crowdStatusUpdatedAt: stamp, isTemporallyClosed: false, isTemporallyPaused: false},
      // Telecombat shows no label; the flags of its row travel with it.
      {id: 494964, configId: 0, crowdStatus: 0, crowdStatusVisible: false, crowdStatusUpdatedAt: stamp, isTemporallyClosed: false, isTemporallyPaused: true},
    ]);
    // Tokyo Joypolis shows no labels and asks for nothing.
    asked.length = 0;
    expect(await new TokyoJoypolis({config: {apiBase: API}}).getLabels()).toEqual([]);
    expect(asked).toEqual([]);
  }, 30_000);

  test('a ride whose record cannot be read gets no label, and the others keep theirs', async () => {
    at(OPEN);
    const steelDragon = ride(NAGASHIMA_RIDES, 'Steel Dragon 2000');
    const rollerCoaster = ride(NAGASHIMA_RIDES, 'Roller coaster');
    const shuttleLoop = ride(NAGASHIMA_RIDES, 'Shuttle Loop');
    const suspended = {...NAGASHIMA_DAY.records[String(shuttleLoop.id)], crowdStatusUpdatedAt: OPEN.toISOString()};
    const probe = new Probe({
      rows: [row(steelDragon.id, {waitingTime: 45}), row(rollerCoaster.id, {statusType: 1}), row(shuttleLoop.id, {statusType: 1})],
      records: {[String(shuttleLoop.id)]: suspended},
    });
    // In title order, as the rides are.
    expect(await probe.live()).toEqual([
      {id: String(rollerCoaster.id), status: 'OPERATING'},
      {id: String(shuttleLoop.id), status: 'CLOSED'},
      {id: String(steelDragon.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}},
    ]);
  });

  test('a spot the map answers oddly for is left out, not an error', async () => {
    // 404, a body that is not the spot asked for, and a body that is not JSON.
    const ids = [NAGASHIMA.spots[0].id, NAGASHIMA.spots[1].id, NAGASHIMA.spots[2].id];
    setHttpTransport(async (request) => {
      const id = Number(request.url.split('/').pop());
      if (request.url.endsWith('/waitingtime')) return new Response(JSON.stringify(ids.map((spotId) => ({spotId}))));
      if (id === ids[0]) return new Response('gone', {status: 404});
      if (id === ids[1]) return new Response(JSON.stringify({spot: NAGASHIMA.spots[0]}));
      return new Response('<html>maintenance</html>', {status: 200});
    });
    const park = new NagashimaSpaLand({config: {apiBase: API}});
    expect(await park.getSpots()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('which spots are rides', () => {
  test('Nagashima Spa Land: the spots tagged thrill, enjoy or kids', () => {
    expect(NAGASHIMA_RIDES).toHaveLength(57);
    expect(platinumRideTitle(ride(NAGASHIMA_RIDES, 'Steel Dragon 2000').title)).toBe('Steel Dragon 2000');
    for (const title of ['Restaurant', 'Main Gate Shop', 'Hotel Hanamizuki']) {
      expect(NAGASHIMA_RIDES.some((r) => r.title.startsWith(title)), title).toBe(false);
    }
  });

  test('Tokyo Joypolis: the spots tagged Attractions', () => {
    expect(JOYPOLIS_RIDES).toHaveLength(21);
    expect(JOYPOLIS_RIDES.map((r) => r.title)).toContain('Halfpipe Tokyo');
    for (const title of ['JP STORE', 'Prize Corner', "Dippin'Dots Ice Cream"]) {
      expect(JOYPOLIS_RIDES.some((r) => r.title.startsWith(title)), title).toBe(false);
    }
  });

  test('the category is matched as the map spells it', () => {
    const spots: PlatinumSpot[] = [
      {id: 1, title: 'A', categories: ['Attractions']},
      {id: 2, title: 'B', categories: ['attractions']},
      {id: 3, title: 'C', categories: []},
    ];
    expect(platinumRides(spots, ['Attractions']).map((r) => r.id)).toEqual([1]);
    expect(platinumRides(spots, ['attractions']).map((r) => r.id)).toEqual([2]);
  });

  test('a park whose rides all carry a status can ask for that: a spot with none is not a ride yet', () => {
    const spots: PlatinumSpot[] = [
      {id: 1, title: 'Wait', categories: ['thrill'], statusKind: 2},
      {id: 2, title: 'Label', categories: ['thrill'], statusKind: 1},
      {id: 3, title: 'Announcement', categories: ['thrill'], statusKind: 0},
      {id: 4, title: 'Unread', categories: ['thrill']},
      {id: 5, title: 'Other kind', categories: ['thrill'], statusKind: 7},
    ];
    expect(platinumRides(spots, ['thrill'], {needStatus: true}).map((r) => r.id)).toEqual([2, 1]);
    expect(platinumRides(spots, ['thrill']).map((r) => r.id)).toHaveLength(5);
  });

  test('Nagashima Spa Land leaves out its summer 2027 announcement, and only that', async () => {
    const rides = await new Probe().getRides();
    expect(rides).toHaveLength(56);
    expect(rides.some((r) => r.title === STAR_SHAPE)).toBe(false);
    expect(NAGASHIMA_RIDES.filter((r) => !rides.some((x) => x.id === r.id)).map((r) => r.title)).toEqual([STAR_SHAPE]);
  });

  test('Tokyo Joypolis keeps every ride: its spots carry no status type at all', () => {
    expect(JOYPOLIS_RIDES.every((r) => !r.statusKind)).toBe(true);
    expect(new TokyoJoypolis({config: {apiBase: API}})['ridesNeedStatus']).toBe(false);
  });

  test('a leading star is the park marking a ride that sells priority tickets', () => {
    expect(platinumRideTitle('★ Steel Dragon 2000')).toBe('Steel Dragon 2000');
    expect(platinumRideTitle('  Star Flyer ')).toBe('Star Flyer');
    expect(platinumRideTitle('★')).toBe('★');
  });
});

// ---------------------------------------------------------------------------
describe('buildEntityList', () => {
  test('publishes the park and one attraction per ride, with its place', async () => {
    const entities = await new Probe().entities();
    expect(entities.find((e) => e.entityType === 'PARK')).toMatchObject({
      id: 'nagashimaspalandpark',
      name: 'Nagashima Spa Land',
      parentId: 'nagashimaspaland',
      destinationId: 'nagashimaspaland',
    });
    const attractions = entities.filter((e) => e.entityType === 'ATTRACTION');
    expect(attractions).toHaveLength(56);
    const steelDragon = attractions.find((e) => e.name === 'Steel Dragon 2000')!;
    expect(steelDragon.id).toBe(String(ride(NAGASHIMA_RIDES, 'Steel Dragon 2000').id));
    expect(steelDragon.attractionType).toBe('RIDE');
    expect(steelDragon.location).toEqual({latitude: 35.0322695040645, longitude: 136.733519004645});
    expect(new Set(attractions.map((a) => a.id)).size).toBe(56);
  });

  test('Tokyo Joypolis: every ride takes the park\'s pin, not its place on the floor drawing', async () => {
    const entities = await new JoyProbe().entities();
    const park = entities.find((e) => e.entityType === 'PARK')!;
    expect(park.location).toEqual({latitude: 35.628508, longitude: 139.775161});
    const attractions = entities.filter((e) => e.entityType === 'ATTRACTION');
    expect(attractions).toHaveLength(21);
    // The map's spots are points on a three-floor isometric drawing: Halfpipe
    // Tokyo sits 130 m east of the park's pin, outside the building.
    expect(ride(JOYPOLIS_RIDES, 'Halfpipe Tokyo').lng).toBeGreaterThan(139.7765);
    for (const a of attractions) expect(a.location, String(a.name)).toEqual(park.location);
  });

  test('Nagashima Spa Land keeps each ride\'s own pin', async () => {
    const entities = await new Probe().entities();
    const park = entities.find((e) => e.entityType === 'PARK')!;
    const attractions = entities.filter((e) => e.entityType === 'ATTRACTION');
    expect(attractions.filter((a) => a.location?.latitude === park.location?.latitude)).toHaveLength(0);
  });

  test('a ride the map no longer has is not published', async () => {
    // The wait feed lists three spots the map answers 404 for across the two parks.
    expect(NAGASHIMA.waitingtime.length - NAGASHIMA.spots.length).toBe(2);
    const entities = await new Probe().entities();
    expect(entities.filter((e) => e.entityType === 'ATTRACTION')).toHaveLength(56);
  });
});

// ---------------------------------------------------------------------------
describe('platinumLiveData', () => {
  test('after the close every ride is CLOSED, including the ones still showing a wait', () => {
    const visible = NAGASHIMA.waitingtime.filter((r) => r.waitingTimeVisible && r.waitingTime! > 0);
    expect(visible.length).toBeGreaterThan(10);
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'closed', SHUT);
    expect(live).toHaveLength(57);
    for (const entry of live) {
      expect(entry, entry.id).toEqual({id: entry.id, status: 'CLOSED'});
    }
  });

  test('inside the hours a visible wait is OPERATING with its number', () => {
    const steelDragon = ride(NAGASHIMA_RIDES, 'Steel Dragon 2000');
    const starFlyer = ride(NAGASHIMA_RIDES, 'Star Flyer');
    const live = platinumLiveData([steelDragon, starFlyer], [
      row(steelDragon.id),
      row(starFlyer.id, {waitingTime: 10, waitingTimeType: 1}),
    ], 'open', OPEN);
    expect(liveOf(live, String(steelDragon.id))).toEqual({id: String(steelDragon.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}});
    // "Under 10 minutes": the number is published as it stands.
    expect(liveOf(live, String(starFlyer.id))?.queue).toEqual({STANDBY: {waitTime: 10}});
  });

  test('a ride the park has paused is DOWN, one it has closed is CLOSED', () => {
    const a = NAGASHIMA_RIDES[0];
    const b = NAGASHIMA_RIDES[1];
    const live = platinumLiveData([a, b], [row(a.id, {isTemporallyPaused: true}), row(b.id, {isTemporallyClosed: true})], 'open', OPEN);
    expect(liveOf(live, String(a.id))?.status).toBe('DOWN');
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
  });

  test('a row the park is not showing is CLOSED, and a ride with no row gets no entry', () => {
    const a = NAGASHIMA_RIDES[0];
    const b = NAGASHIMA_RIDES[1];
    const c = NAGASHIMA_RIDES[2];
    const live = platinumLiveData([a, b, c], [row(a.id, {waitingTimeVisible: false}), row(b.id, {waitingTime: null, waitingTimeVisible: true})], 'open', OPEN);
    expect(live).toHaveLength(2);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test('with no hours to judge by, a row counts only while its stamp is recent', () => {
    // Nagashima's leftover rows, read two hours after they were stamped: not running either.
    // Nagashima's leftover rows, read two hours after they were stamped: not running either.
    const stale = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'unknown', NIGHT);
    expect(stale.some((l) => l.status === 'OPERATING')).toBe(false);
    // Read within the hour of the stamp, the same rows are readings again.
    const reread = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'unknown', new Date('2026-12-14T16:40:00+09:00'));
    expect(reread.some((l) => l.status === 'DOWN')).toBe(true);
  });

  test('a row is current for the stale period and no longer', () => {
    const [a, b, c, d] = NAGASHIMA_RIDES;
    const at = new Date('2026-12-14T16:10:00+09:00'); // 07:10Z
    const live = platinumLiveData([a, b, c, d], [
      row(a.id, {waitingTimeUpdatedAt: '2026-12-14T07:05:00Z'}),
      row(b.id, {waitingTimeUpdatedAt: '2026-12-14T06:09:00Z'}),
      // A stamp a little ahead of the clock is the park's clock.
      row(c.id, {waitingTimeUpdatedAt: '2026-12-14T07:13:00Z'}),
      // The feed really keeps such rows: a "0 minute" wait stamped in November.
      row(d.id, {waitingTime: 0, waitingTimeUpdatedAt: '2026-11-17T05:15:13Z'}),
    ], 'unknown', at);
    expect(liveOf(live, String(a.id))?.status).toBe('OPERATING');
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
    expect(liveOf(live, String(c.id))?.status).toBe('OPERATING');
    expect(liveOf(live, String(d.id))?.status).toBe('CLOSED');
    // The period is a setting: an hour and a minute old, the 06:09 row is
    // still a reading when the park allows two hours.
    expect(platinumLiveData([b], [row(b.id, {waitingTimeUpdatedAt: '2026-12-14T06:09:00Z'})], 'unknown', at, 120)[0].status).toBe('OPERATING');
  });

  test('inside the hours, a row the feed kept from another day publishes no wait', () => {
    // The fixture's rows read at 10:00 the next morning, inside the hours:
    // every one was stamped on the 14th or before, so none is today's
    // reading. Without the stamp check, Shuttle Loop (stamped 12 Dec),
    // Merry-go-round (3 Dec) and Children's car (17 Nov) published OPERATING
    // with a 0 minute wait.
    const nextMorning = new Date('2026-12-15T10:00:00+09:00');
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'open', nextMorning);
    expect(live.some((l) => l.queue)).toBe(false);
    // The flags still stand: five rides closed for the long term, and nine the park paused at the close the evening before.
    expect(live.filter((l) => l.status === 'CLOSED')).toHaveLength(5);
    expect(live.filter((l) => l.status === 'DOWN')).toHaveLength(9);
    // The other 42 are running with no wait to give. The ride announced for 2027 is left out.
    expect(live.filter((l) => l.status === 'OPERATING')).toHaveLength(42);
    expect(live).toHaveLength(56);
  });

  test('inside the hours, the stamp has to fall on today in the park, not in UTC', () => {
    const [a, b, c, d] = NAGASHIMA_RIDES;
    const live = platinumLiveData([a, b, c, d], [
      // 00:30 on the 14th in Tokyo, still the 13th in UTC: today's.
      row(a.id, {waitingTimeUpdatedAt: '2026-12-13T15:30:00Z'}),
      // 23:50 on the 13th in Tokyo: yesterday's, so not a wait. The ride is still running.
      row(b.id, {waitingTimeUpdatedAt: '2026-12-13T14:50:00Z'}),
      // Stamped at 09:29 and unchanged since: a status that held all morning still counts.
      row(c.id, {waitingTimeUpdatedAt: '2026-12-14T00:29:05Z'}),
      // No stamp at all: nothing says it is today's.
      row(d.id, {waitingTimeUpdatedAt: null}),
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))?.queue).toEqual({STANDBY: {waitTime: 20}});
    // A row that is not today's reading is no wait, and the ride is running as usual.
    expect(liveOf(live, String(b.id))).toEqual({id: String(b.id), status: 'OPERATING'});
    expect(liveOf(live, String(c.id))?.queue).toEqual({STANDBY: {waitTime: 20}});
    expect(liveOf(live, String(d.id))).toEqual({id: String(d.id), status: 'OPERATING'});
    // The park's day is the destination's timezone: read as UTC, row a would be yesterday's.
    expect(platinumLiveData([a], [row(a.id, {waitingTimeUpdatedAt: '2026-12-13T15:30:00Z'})], 'open', OPEN, 60, 'UTC')[0]).toEqual({id: String(a.id), status: 'OPERATING'});
  });

  test('inside the hours, a stamp from the future is not a reading', () => {
    const [a, b] = NAGASHIMA_RIDES;
    const live = platinumLiveData([a, b], [
      row(a.id, {waitingTimeUpdatedAt: '2026-12-14T04:04:00Z'}), // 4 minutes ahead of 13:00 Tokyo
      row(b.id, {waitingTimeUpdatedAt: '2026-12-14T04:30:00Z'}), // 30 minutes ahead
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))?.queue).toEqual({STANDBY: {waitTime: 20}});
    expect(liveOf(live, String(b.id))).toEqual({id: String(b.id), status: 'OPERATING'});
  });

  test('only a waiting-time row publishes a wait; a crowd-level row with no label is OPERATING with none', () => {
    const [a, b, c, d] = NAGASHIMA_RIDES;
    const live = platinumLiveData([a, b, c, d], [
      // Kind 2, a waiting time: "at most 15" is published as 15.
      row(a.id, {statusType: 2, waitingTime: 15, waitingTimeType: 1}),
      // Kind 1, a crowd status: the map does not show this number at all.
      row(b.id, {statusType: 1, waitingTime: 10, waitingTimeType: 1}),
      // The flags hold whatever kind the row is.
      row(c.id, {statusType: 1, isTemporallyPaused: true}),
      row(d.id, {statusType: 1, isTemporallyClosed: true}),
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))).toEqual({id: String(a.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}});
    // Every label of the park's sets names a state out of the ordinary, so a
    // crowd-status ride carrying none is running as usual. It is published,
    // not left out: a store only upserts, so a ride left out keeps its last
    // status, which after the nightly close is CLOSED, for the whole day.
    expect(liveOf(live, String(b.id))).toEqual({id: String(b.id), status: 'OPERATING'});
    expect(liveOf(live, String(c.id))?.status).toBe('DOWN');
    expect(liveOf(live, String(d.id))?.status).toBe('CLOSED');
  });

  test('a row with no kind takes the spot\'s, as the map does', () => {
    const [a, b, c] = NAGASHIMA_RIDES;
    const live = platinumLiveData([
      {...a, statusKind: 2},
      {...b, statusKind: 1},
      {...c, statusKind: 0},
    ], [
      row(a.id, {statusType: 0, waitingTime: 25}),
      row(b.id, {statusType: 0, waitingTime: 25}),
      row(c.id, {statusType: 0, waitingTime: 25}),
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))?.queue).toEqual({STANDBY: {waitTime: 25}});
    expect(liveOf(live, String(b.id))).toEqual({id: String(b.id), status: 'OPERATING'});
    // A row and a spot that both read 0 say nothing: it is how this park lists the ride announced for 2027.
    expect(liveOf(live, String(c.id))).toBeUndefined();
    // A row's own kind wins over the spot's.
    expect(platinumLiveData([{...a, statusKind: 1}], [row(a.id, {statusType: 2})], 'open', OPEN)[0].status).toBe('OPERATING');
  });

  test('the fixture read just before the close: only waiting-time rides publish waits', () => {
    // 16:20 in Tokyo, inside the hours, after every stamp of the 14th.
    const late = new Date('2026-12-14T16:20:00+09:00');
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'open', late);
    const kinds = new Map(NAGASHIMA.waitingtime.map((r) => [String(r.spotId), r.statusType]));
    const withWait = live.filter((l) => l.queue);
    expect(withWait.length).toBeGreaterThan(0);
    for (const entry of withWait) expect(kinds.get(entry.id), entry.id).toBe(2);
    // Arashi shows a waiting time, "at most 15 minutes" (15分以下 on the map).
    expect(liveOf(live, String(ride(NAGASHIMA_RIDES, 'Arashi').id))).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}});
    // Balloon Race is a crowd-status ride with no label given here: running, with no wait to give. Its row's "0" is not one.
    const balloonRace = ride(NAGASHIMA_RIDES, 'Balloon Race');
    expect(liveOf(live, String(balloonRace.id))).toEqual({id: String(balloonRace.id), status: 'OPERATING'});
    // The ride announced for summer 2027 has no kind and a row stamped in November: no entry.
    const summer = NAGASHIMA_RIDES.find((r) => r.title.startsWith('Summer 2027'))!;
    expect(liveOf(live, String(summer.id))).toBeUndefined();
    // Rides whose rows are days old are running with no wait to give. What the
    // park said about Shuttle Loop and Balloon Race that day was on their labels.
    for (const title of ['Shuttle Loop', 'Merry-go-round', "Children's car", "Children's Coaster"]) {
      expect(liveOf(live, String(ride(NAGASHIMA_RIDES, title).id)), title).toEqual({id: String(ride(NAGASHIMA_RIDES, title).id), status: 'OPERATING'});
    }
    expect(live).toHaveLength(56);
  });

  test('a feed that is not a list is no rows', () => {
    expect(platinumWaitRows({error: 'maintenance'})).toEqual([]);
    expect(platinumWaitRows('<html>')).toEqual([]);
    expect(platinumWaitRows([null, 'x', row(5)])).toEqual([row(5)]);
  });
});

// ---------------------------------------------------------------------------
describe('Tokyo Joypolis: every row the park is still stamping is a wait', () => {
  const NO_LABELS = {items: [] as PlatinumCrowdItem[], table: {}};
  const liveAt = (
    rows: PlatinumWaitRow[],
    window: 'open' | 'closed' | 'unknown' = 'open',
    now = JOYPOLIS_DAY_AT,
    staleMinutes = 15,
  ) => platinumLiveData(JOYPOLIS_RIDES, rows, window, now, staleMinutes, TZ, NO_LABELS, 'stamp');
  const idOf = (title: string) => String(ride(JOYPOLIS_RIDES, title).id);

  test('inside the hours, a row the park is stamping publishes its number, whatever kind it says', () => {
    // Read at 13:01 on 2026-12-15. Every row says statusType 0 and is not
    // marked visible, and the park's map prints each of them as "N分待ち".
    const live = liveAt(JOYPOLIS_DAY);
    expect(live).toHaveLength(21);
    const withWait = live.filter((l) => l.queue);
    expect(withWait).toHaveLength(18);
    for (const entry of withWait) expect(entry.status).toBe('OPERATING');
    expect(liveOf(live, idOf('Halfpipe Tokyo'))).toEqual({id: idOf('Halfpipe Tokyo'), status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}});
    expect(liveOf(live, idOf('Storm Zee'))).toEqual({id: idOf('Storm Zee'), status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
    // "0分待ち" is a ride running with no queue behind it.
    expect(liveOf(live, idOf('Fortune Forest'))).toEqual({id: idOf('Fortune Forest'), status: 'OPERATING', queue: {STANDBY: {waitTime: 0}}});
  });

  test('a row the park has stopped stamping is CLOSED: its map prints that one in words', () => {
    // A next start time, out of operation and the like. The feed does not
    // carry the words, only that the row has no stamp.
    for (const title of ["Laura and Carla's beautiful girl interview", 'Murder Lodge', 'Yoyashiki: Oedo Hundred Demons Night Journey Tale']) {
      const id = idOf(title);
      expect(JOYPOLIS_DAY.find((r) => r.spotId === Number(id))!.waitingTimeUpdatedAt, title).toBeNull();
      expect(liveOf(liveAt(JOYPOLIS_DAY), id), title).toEqual({id, status: 'CLOSED'});
    }
  });

  test('the same rows read the way Nagashima Spa Land is read publish no wait', () => {
    // Kind 0 and not visible: no wait under the other reading. Which way a
    // park's rows are read is the park's own setting.
    // Every row is kind 0, which says nothing under that reading.
    expect(platinumLiveData(JOYPOLIS_RIDES, JOYPOLIS_DAY, 'open', JOYPOLIS_DAY_AT)).toEqual([]);
  });

  test('before the park opens the rows read 0 and are being stamped: with hours they are CLOSED', () => {
    // Read at 08:59, 61 minutes before the park opens at 10:00.
    const shut = liveAt(JOYPOLIS_EARLY, 'closed', JOYPOLIS_EARLY_AT);
    expect(shut).toHaveLength(21);
    expect(shut.every((l) => l.status === 'CLOSED')).toBe(true);
    // With no hours to judge by, the same rows are running with no wait: what the park's own map shows then.
    expect(liveAt(JOYPOLIS_EARLY, 'unknown', JOYPOLIS_EARLY_AT).filter((l) => l.status === 'OPERATING')).toHaveLength(21);
  });

  test('where there are no hours, a row counts only while its stamp is recent', () => {
    // The park stamps a row every five minutes while the attraction shows a
    // wait, and stops at the close. The feed read after the close on the 14th
    // holds the last waits of that day, stamped between 17:14 and 18:55.
    const evening = new Date('2026-12-14T19:40:00+09:00');
    const shut = liveAt(JOYPOLIS.waitingtime, 'unknown', evening);
    expect(shut).toHaveLength(21);
    expect(shut.every((l) => l.status === 'CLOSED')).toBe(true);
    // A row keeps its last wait and its last stamp when the attraction's
    // reception closes, so ten minutes after its stamp a row is still a
    // reading; sixteen, it is not.
    // Read on 2026-12-15 at 17:45: Ace Attorney had shown 10 minutes, stamped
    // 17:20, while the park's map already printed it as reception closed.
    const [a, b] = JOYPOLIS_RIDES;
    const stamped = (spotId: number, iso: string): PlatinumWaitRow => ({
      spotId, statusType: 0, waitingTime: 15, waitingTimeType: 0, waitingTimeVisible: false,
      isTemporallyClosed: false, isTemporallyPaused: false, waitingTimeUpdatedAt: iso,
    });
    const minutesAgo = (minutes: number) => new Date(JOYPOLIS_DAY_AT.getTime() - minutes * 60_000).toISOString();
    const live = platinumLiveData([a, b], [stamped(a.id, minutesAgo(10)), stamped(b.id, minutesAgo(16))], 'unknown', JOYPOLIS_DAY_AT, 15, TZ, NO_LABELS, 'stamp');
    expect(liveOf(live, String(a.id))?.queue).toEqual({STANDBY: {waitTime: 15}});
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
    // A stamp from before the park reset its rows that morning is not a reading inside the hours either.
    const lastNight = platinumLiveData([a], [stamped(a.id, '2026-12-14T09:25:00Z')], 'open', JOYPOLIS_DAY_AT, 15, TZ, NO_LABELS, 'stamp');
    expect(liveOf(lastNight, String(a.id))?.status).toBe('CLOSED');
  });

  test('the flags hold, and a row with no number is no wait', () => {
    const [a, b, c] = JOYPOLIS_RIDES;
    const stamped = (spotId: number, extra: Partial<PlatinumWaitRow>): PlatinumWaitRow => ({
      spotId, statusType: 0, waitingTime: 15, waitingTimeType: 0, waitingTimeVisible: false,
      isTemporallyClosed: false, isTemporallyPaused: false, waitingTimeUpdatedAt: JOYPOLIS_DAY_AT.toISOString(), ...extra,
    });
    const live = platinumLiveData(
      [a, b, c],
      [stamped(a.id, {isTemporallyPaused: true}), stamped(b.id, {isTemporallyClosed: true}), stamped(c.id, {waitingTime: null})],
      'open', JOYPOLIS_DAY_AT, 15, TZ, NO_LABELS, 'stamp',
    );
    expect(liveOf(live, String(a.id))?.status).toBe('DOWN');
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
    expect(liveOf(live, String(c.id))?.status).toBe('CLOSED');
  });
});

// ---------------------------------------------------------------------------
describe('crowd-status labels', () => {
  /** A label as the feed sends it, set at 13:00 in Tokyo on the 14th. */
  const label = (id: number, extra: Partial<PlatinumCrowdItem> = {}): PlatinumCrowdItem => ({
    id,
    configId: 0,
    crowdStatus: 1,
    crowdStatusVisible: true,
    crowdStatusUpdatedAt: OPEN.toISOString(),
    isTemporallyClosed: false,
    isTemporallyPaused: false,
    ...extra,
  });
  const status = (item: PlatinumCrowdItem, now = OPEN, window: 'open' | 'closed' | 'unknown' = 'open') =>
    platinumCrowdStatus(item, NAGASHIMA_CROWD_TABLE, window, now, TZ);

  test('the default set: inspections are DOWN, a closed queue, suspended and "opens at" are CLOSED', () => {
    expect(status(label(1, {crowdStatus: 1}))).toBe('DOWN'); // 点検中
    expect(status(label(1, {crowdStatus: 2}))).toBe('DOWN'); // 中間点検中
    expect(status(label(1, {crowdStatus: 3}))).toBe('CLOSED'); // 受付休止中
    expect(status(label(1, {crowdStatus: 4}))).toBe('CLOSED'); // 休止中
    for (const value of [5, 6, 7, 8]) expect(status(label(1, {crowdStatus: value})), String(value)).toBe('CLOSED');
  });

  test('each label set is read by its own values', () => {
    // In set 160, 8 is 休止中 and 7 is 調整中.
    expect(status(label(1, {configId: 160, crowdStatus: 8}))).toBe('CLOSED');
    expect(status(label(1, {configId: 160, crowdStatus: 7}))).toBe('DOWN');
    // In set 137, 1 to 5 are crowd levels on a running ride, with no wait.
    expect(status(label(1, {configId: 137, crowdStatus: 3}))).toBe('OPERATING');
    expect(status(label(1, {configId: 137, crowdStatus: 8}))).toBe('CLOSED');
    expect(status(label(1, {configId: 152, crowdStatus: 1}))).toBe('DOWN');
    expect(status(label(1, {configId: 152, crowdStatus: 4}))).toBe('CLOSED');
    // A set this code does not know is read as the default set.
    expect(status(label(1, {configId: 999, crowdStatus: 2}))).toBe('DOWN');
  });

  test('no label, a hidden label and a value the set lacks say nothing', () => {
    expect(status(label(1, {crowdStatus: 0, crowdStatusVisible: false}))).toBeNull();
    expect(status(label(1, {crowdStatusVisible: false}))).toBeNull();
    expect(status(label(1, {crowdStatus: 9}))).toBeNull();
  });

  test('the park\'s flags win over the label', () => {
    expect(status(label(1, {crowdStatus: 1, isTemporallyClosed: true}))).toBe('CLOSED');
    expect(status(label(1, {configId: 137, crowdStatus: 2, isTemporallyPaused: true}))).toBe('DOWN');
  });

  test('a label counts only on the day it was set, within its set\'s hours, and never when the park is shut', () => {
    // "Suspended" set on 23 November, still in the feed on 14 December.
    expect(status(label(1, {configId: 160, crowdStatus: 8, crowdStatusUpdatedAt: '2026-11-23T01:04:16Z'}))).toBeNull();
    // Set 160 shows a label for 12 hours; set 137 has no limit. Read at 23:30 the same day, with no hours to judge by.
    const late = new Date('2026-12-14T23:30:00+09:00');
    const morning = '2026-12-14T00:30:00Z'; // 09:30 in Tokyo, 14 hours earlier
    expect(status(label(1, {configId: 160, crowdStatus: 1, crowdStatusUpdatedAt: morning}), late, 'unknown')).toBeNull();
    expect(status(label(1, {configId: 137, crowdStatus: 2, crowdStatusUpdatedAt: morning}), late, 'unknown')).toBe('OPERATING');
    // Set 137 has no limit, so only the day keeps a crowd level from last month reading as open now.
    expect(status(label(1, {configId: 137, crowdStatus: 1, crowdStatusUpdatedAt: '2026-10-18T08:29:18Z'}))).toBeNull();
    expect(status(label(1, {configId: 137, crowdStatus: 1, crowdStatusUpdatedAt: '2026-12-13T14:50:00Z'}))).toBeNull(); // 23:50 the day before
    // From the future, or with no stamp: not a reading.
    expect(status(label(1, {crowdStatusUpdatedAt: '2026-12-14T04:30:00Z'}))).toBeNull();
    expect(status(label(1, {crowdStatusUpdatedAt: null}))).toBeNull();
    expect(status(label(1), OPEN, 'closed')).toBeNull();
  });

  test('a record carries the label the ride shows, where the map lets it show one', () => {
    const rollerCoaster = ride(NAGASHIMA_RIDES, 'Roller coaster');
    const starFlyer = ride(NAGASHIMA_RIDES, 'Star Flyer');
    const telecombat = ride(NAGASHIMA_RIDES, 'Telecombat');
    const record = NAGASHIMA_DAY.records[String(rollerCoaster.id)];
    // Roller coaster: 休止中, set at 09:22 that morning.
    expect(platinumSpot({spot: record}, rollerCoaster.id)).toEqual({
      id: rollerCoaster.id,
      title: record.title,
      lat: record.lat,
      lng: record.lng,
      categories: record.categories,
      statusKind: 1,
      label: {id: rollerCoaster.id, configId: 0, crowdStatus: 4, crowdStatusVisible: true, crowdStatusUpdatedAt: '2026-12-15T00:22:58.4606621Z'},
    });
    // Star Flyer's record holds a 4 as well, set when the park closed it. The map shows no label on a waiting-time ride, so it is not one.
    expect(platinumSpot(recordOf('Star Flyer'), starFlyer.id)?.label).toBeUndefined();
    // No label is 0, and it is not visible.
    expect(platinumSpot(recordOf('Telecombat'), telecombat.id)?.label).toMatchObject({configId: 0, crowdStatus: 0, crowdStatusVisible: false});
    // Another spot's record, an error body, a record with no title: nothing.
    expect(platinumSpot(recordOf('Roller coaster'), starFlyer.id)).toBeNull();
    expect(platinumSpot({error: {type: 'NoSpot'}}, rollerCoaster.id)).toBeNull();
    expect(platinumSpot({spot: {id: rollerCoaster.id}}, rollerCoaster.id)).toBeNull();
  });

  test('a label is read for the rides that show labels, and for no others', async () => {
    const steelDragon = ride(NAGASHIMA_RIDES, 'Steel Dragon 2000');
    const arashi = ride(NAGASHIMA_RIDES, 'Arashi');
    const summer = NAGASHIMA_RIDES.find((r) => r.title.startsWith('Summer 2027'))!;
    const asked: number[] = [];
    const items = await platinumLabels(NAGASHIMA_RIDES, NAGASHIMA_DAY.waitingtime, async (id) => {
      asked.push(id);
      return platinumSpot({spot: NAGASHIMA_DAY.records[String(id)]}, id);
    });
    // 5 rides show a waiting time at 16:22, so 52 are asked: the 51 with a status label and the one with no kind.
    expect(asked).toHaveLength(52);
    // Arashi shows a waiting time, so it is not read for a label. Steel Dragon
    // 2000 showed one until 13:21 and is asked like the rest.
    expect(asked).not.toContain(arashi.id);
    expect(asked).toContain(steelDragon.id);
    expect(asked).toContain(summer.id);
    // The ride announced for 2027 has no label to give, so it yields none: 51 labels.
    expect(items).toHaveLength(51);
    // A record that cannot be read is no label, not an error.
    expect(await platinumLabels([steelDragon], [row(steelDragon.id, {statusType: 1})], async () => null)).toEqual([]);
  });

  test('live data: a crowd-status ride takes its label; a waiting-time ride ignores labels', () => {
    const [a, b] = NAGASHIMA_RIDES;
    const crowd = {items: [label(a.id, {crowdStatus: 2}), label(b.id, {crowdStatus: 4})], table: NAGASHIMA_CROWD_TABLE};
    const live = platinumLiveData([a, b], [row(a.id, {statusType: 1}), row(b.id, {statusType: 2, waitingTime: 35})], 'open', OPEN, 60, TZ, crowd);
    expect(liveOf(live, String(a.id))).toEqual({id: String(a.id), status: 'DOWN'});
    expect(liveOf(live, String(b.id))).toEqual({id: String(b.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 35}}});
    // A crowd level is a running ride with no wait to give.
    const level = platinumLiveData([a], [row(a.id, {statusType: 1})], 'open', OPEN, 60, TZ, {items: [label(a.id, {configId: 137, crowdStatus: 1})], table: NAGASHIMA_CROWD_TABLE});
    expect(level).toEqual([{id: String(a.id), status: 'OPERATING'}]);
    // After the close the label is not read: every ride is CLOSED.
    expect(platinumLiveData([a], [row(a.id, {statusType: 1})], 'closed', SHUT, 60, TZ, crowd)).toEqual([{id: String(a.id), status: 'CLOSED'}]);
  });

  test('the daytime feed with each ride\'s record, read at 16:29 inside the hours', async () => {
    // The wait feed was read at 16:22 on 2026-12-15 and each ride's record
    // after the close, when every label of the day had been set. The last
    // nine of them were set between 16:10 and 16:28, as the park wound down.
    const items = await platinumLabels(NAGASHIMA_RIDES, NAGASHIMA_DAY.waitingtime, async (id) => platinumSpot({spot: NAGASHIMA_DAY.records[String(id)]}, id));
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA_DAY.waitingtime, 'open', NAGASHIMA_LATE, 60, TZ, {items, table: NAGASHIMA_CROWD_TABLE});
    const of = (title: string) => liveOf(live, String(ride(NAGASHIMA_RIDES, title).id));
    // The one ride still showing a waiting time: "at most 10" (10分以下), set at 10:00.
    expect(of('Arashi')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    // 点検中, in the default set and in set 160.
    for (const title of ['Acrobatics', 'Moby Dick (HAKUGEI)', 'Space Shot', 'Jumbo Viking', 'Ferris wheel aurora', 'Water Ace', 'Go-kart', 'Peter Rabbit Skyliner', 'Automotive']) {
      expect(of(title)?.status, title).toBe('DOWN');
    }
    // 休止中, each labelled that day: Steel Dragon 2000 showed "at most 20"
    // until 13:21 and was suspended at 14:32. The jet coaster is the park's
    // regular closure of the day on its own site.
    for (const title of ['Steel Dragon 2000', 'Shuttle Loop', 'Roller coaster']) {
      expect(of(title)?.status, title).toBe('CLOSED');
    }
    // Closed by the flag on the row: the five rides on the long-term closure list of the park's site.
    for (const title of ['Star Flyer', 'Looping Star', 'Flying Carpet', 'Rock and roll', 'Magic Bike']) {
      expect(of(title)?.status, title).toBe('CLOSED');
    }
    // A suspension from an earlier day is off the map after its twelve hours,
    // and the ride is running again: Merry-go-round was the regular closure of
    // 3 December. So is a row the park has not stamped since the day before.
    for (const title of ['Merry-go-round', "Let's Go Thomas", 'Wave Swinger', 'Paratroopers', 'Free Fall']) {
      expect(of(title), title).toEqual({id: String(ride(NAGASHIMA_RIDES, title).id), status: 'OPERATING'});
    }
    // Running with nothing shown on them.
    for (const title of ['Giant Frisbee', 'Telecombat', 'Haunted house', 'Kite Flyer', 'Corkscrew', 'Tea cup', 'Arcade Games']) {
      expect(of(title), title).toEqual({id: String(ride(NAGASHIMA_RIDES, title).id), status: 'OPERATING'});
    }
    // The day in counts: one with a wait, 9 down, 8 closed, 39 operating and
    // the ride announced for 2027 left out.
    const count = (status: string) => live.filter((l) => l.status === status).length;
    expect([count('OPERATING'), count('DOWN'), count('CLOSED'), live.length]).toEqual([39, 9, 8, 56]);
    expect(live.filter((l) => l.queue)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe('the park buildLiveData', () => {
  test('uses the calendar to shut the rides after the close', async () => {
    at(SHUT);
    const live = await new Probe().live();
    expect(live).toHaveLength(56);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test('a ride that the calendar says is open, and that shows a wait, is OPERATING', async () => {
    at(OPEN);
    const steelDragon = ride(NAGASHIMA_RIDES, 'Steel Dragon 2000');
    const live = await new Probe({rows: [row(steelDragon.id, {waitingTime: 45})]}).live();
    expect(live).toEqual([{id: String(steelDragon.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}}]);
  });

  test('a failed calendar leaves the rides to their stamps', async () => {
    at(NIGHT);
    const probe = new Probe();
    probe.getSchedule = async () => {
      throw new Error('upstream down');
    };
    const live = await probe.live();
    expect(live).toHaveLength(56);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test('reads each ride\'s record for its label: the 15th read at 16:29, a minute before the close', async () => {
    at(NAGASHIMA_LATE);
    const live = await new Probe({rows: NAGASHIMA_DAY.waitingtime, schedule: DAY_HOURS, records: NAGASHIMA_DAY.records}).live();
    const of = (title: string) => liveOf(live, String(ride(NAGASHIMA_RIDES, title).id));
    // Suspended that afternoon by its label alone, with no flag on its row.
    expect(of('Steel Dragon 2000')?.status).toBe('CLOSED');
    // A wait the park stamped the day before is not today's: the ride is running with none.
    expect(of('Paratroopers')).toEqual({id: String(ride(NAGASHIMA_RIDES, 'Paratroopers').id), status: 'OPERATING'});
    expect(of('Space Shot')?.status).toBe('DOWN');
    // Running with nothing shown on it.
    expect(of('Telecombat')).toEqual({id: String(ride(NAGASHIMA_RIDES, 'Telecombat').id), status: 'OPERATING'});
    expect(of('Arashi')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    const count = (status: string) => live.filter((l) => l.status === status).length;
    expect([count('OPERATING'), count('DOWN'), count('CLOSED'), live.length]).toEqual([39, 9, 8, 56]);
    expect(live.filter((l) => l.queue)).toHaveLength(1);
  });

  test('after the close it does not ask for a label: every ride is CLOSED whatever they say', async () => {
    // Fifty records take twelve seconds of the request queue, and the park is shut for fourteen hours.
    at(NAGASHIMA_LATE);
    const open = new Probe({rows: NAGASHIMA_DAY.waitingtime, schedule: DAY_HOURS, records: NAGASHIMA_DAY.records});
    await open.live();
    expect(open.recordReads).toBeGreaterThan(40);
    CacheLib.clear();
    const shut = new Probe({rows: NAGASHIMA_DAY.waitingtime, schedule: DAY_HOURS, records: NAGASHIMA_DAY.records});
    vi.setSystemTime(new Date('2026-12-15T16:31:00+09:00'));
    expect((await shut.live()).every((l) => l.status === 'CLOSED')).toBe(true);
    expect(shut.recordReads).toBe(0);
  });

  test('with no records to read, the label rides are running with no wait and the flags still hold', async () => {
    // A label that cannot be read must not leave a ride on yesterday's status.
    at(NAGASHIMA_LATE);
    const live = await new Probe({rows: NAGASHIMA_DAY.waitingtime, schedule: DAY_HOURS}).live();
    const of = (title: string) => liveOf(live, String(ride(NAGASHIMA_RIDES, title).id));
    expect(of('Steel Dragon 2000')).toEqual({id: String(ride(NAGASHIMA_RIDES, 'Steel Dragon 2000').id), status: 'OPERATING'});
    expect(of('Acrobatics')?.status).toBe('DOWN');
    expect(of('Star Flyer')?.status).toBe('CLOSED');
  });
});

// ---------------------------------------------------------------------------
describe('Tokyo Joypolis inside its hours', () => {
  test('its rows are published as waits, and the ones with no stamp as CLOSED', async () => {
    at(JOYPOLIS_DAY_AT);
    const live = await new JoyProbe({rows: JOYPOLIS_DAY}).live();
    expect(live).toHaveLength(21);
    expect(live.filter((l) => l.queue)).toHaveLength(18);
    expect(liveOf(live, String(ride(JOYPOLIS_RIDES, 'Storm Zee').id))).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
    expect(liveOf(live, String(ride(JOYPOLIS_RIDES, 'Murder Lodge').id))).toMatchObject({status: 'CLOSED'});
  });

  test('before the park opens the rides read CLOSED although their rows are stamped', async () => {
    at(JOYPOLIS_EARLY_AT);
    const live = await new JoyProbe({rows: JOYPOLIS_EARLY}).live();
    expect(live).toHaveLength(21);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test('a row the park stopped stamping sixteen minutes ago is CLOSED: the park allows a quarter of an hour', async () => {
    at(JOYPOLIS_DAY_AT);
    const [a, b] = JOYPOLIS_RIDES;
    const stamped = (spotId: number, minutes: number): PlatinumWaitRow => ({
      spotId, statusType: 0, waitingTime: 15, waitingTimeType: 0, waitingTimeVisible: false,
      isTemporallyClosed: false, isTemporallyPaused: false,
      waitingTimeUpdatedAt: new Date(JOYPOLIS_DAY_AT.getTime() - minutes * 60_000).toISOString(),
    });
    const live = await new JoyProbe({rows: [stamped(a.id, 10), stamped(b.id, 16)]}).live();
    expect(liveOf(live, String(a.id))?.queue).toEqual({STANDBY: {waitTime: 15}});
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
  });

  test('a failed hours page leaves the rides to their stamps', async () => {
    // Before the open with no hours to judge by, the stamped rows read as
    // running with no wait. That is what the park's own map shows then.
    at(JOYPOLIS_EARLY_AT);
    const live = await new JoyProbe({rows: JOYPOLIS_EARLY, page: null}).live();
    expect(live).toHaveLength(21);
    expect(live.every((l) => l.status === 'OPERATING' && l.queue?.STANDBY?.waitTime === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('opening hours', () => {
  const january = platinumCalendar(CALENDAR_JANUARY, '202701', TZ);

  test('each day the calendar links is an open day with its hours', () => {
    expect(january).toHaveLength(23);
    expect(january[0]).toEqual({
      date: '2027-01-01',
      type: 'OPERATING',
      openingTime: '2027-01-01T09:30:00+09:00',
      closingTime: '2027-01-01T17:00:00+09:00',
    });
    // A shut day has no link on the calendar, so it yields nothing.
    expect(january.some((entry) => entry.date === '2027-01-12')).toBe(false);
  });

  test('a page with no calendar, or a day with no times, yields nothing', () => {
    expect(platinumCalendar('<html>maintenance</html>', '202701', TZ)).toEqual([]);
    expect(platinumCalendar(CALENDAR_JANUARY, '202702', TZ)).toEqual([]);
  });

  test('the window follows today’s entry, and a day with none is unknown', () => {
    expect(platinumTodayWindow(HOURS, OPEN, TZ)).toBe('open');
    expect(platinumTodayWindow(HOURS, SHUT, TZ)).toBe('closed');
    expect(platinumTodayWindow([], OPEN, TZ)).toBe('unknown');
    expect(platinumTodayWindow(HOURS, new Date('2026-12-13T13:00:00+09:00'), TZ)).toBe('unknown');
  });

  test('schedules are published for the days the calendar gives', async () => {
    at(new Date('2026-12-31T12:00:00+09:00'));
    const [park, ...others] = await new Probe({schedule: january}).schedules();
    expect(others).toEqual([]);
    expect(park.id).toBe('nagashimaspalandpark');
    expect(park.schedule).toHaveLength(23);
  });

  test('Tokyo Joypolis publishes no hours with no page set', async () => {
    expect(await new TokyoJoypolis({config: {apiBase: API}}).getSchedules()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('Tokyo Joypolis hours', () => {
  const hoursOf = (date: string) => joypolisHours(JOYPOLIS_OPENTIME, date, TZ);

  test('the hours page states today\'s hours: a dated day its own, any other day the usual ones', () => {
    expect(hoursOf('2026-12-15')).toEqual([{
      date: '2026-12-15',
      type: 'OPERATING',
      openingTime: '2026-12-15T10:00:00+09:00',
      closingTime: '2026-12-15T20:00:00+09:00',
    }]);
    // 11 August opens earlier and shuts later. The page names a day without a year, so it holds for that day in any year.
    expect(hoursOf('2026-08-11')[0]).toMatchObject({date: '2026-08-11', openingTime: '2026-08-11T09:00:00+09:00', closingTime: '2026-08-11T21:00:00+09:00'});
    expect(hoursOf('2027-07-18')[0]).toMatchObject({date: '2027-07-18', openingTime: '2027-07-18T10:00:00+09:00', closingTime: '2027-07-18T19:00:00+09:00'});
    expect(hoursOf('2027-07-22')).toHaveLength(1);
  });

  test('a page that does not state the hours yields none', () => {
    expect(joypolisHours('<html>maintenance</html>', '2026-12-15', TZ)).toEqual([]);
    // Hours that cross midnight cannot be written as one calendar day.
    const overnight = `if ((month + '月' + day + '日') == '12月31日') {$('.opentime .time').html('10:00～05:00');} else {$('.opentime .time').html('8:30～20:00');}`;
    expect(joypolisHours(overnight, '2026-12-31', TZ)).toEqual([]);
    expect(joypolisHours(overnight, '2026-12-30', TZ)[0]).toMatchObject({openingTime: '2026-12-30T08:30:00+09:00', closingTime: '2026-12-30T20:00:00+09:00'});
  });

  test('the window follows the page: shut before the park opens, open inside its hours', () => {
    expect(platinumTodayWindow(hoursOf('2026-12-15'), JOYPOLIS_EARLY_AT, TZ)).toBe('closed');
    expect(platinumTodayWindow(hoursOf('2026-12-15'), JOYPOLIS_DAY_AT, TZ)).toBe('open');
    expect(platinumTodayWindow(hoursOf('2026-12-15'), new Date('2026-12-15T20:01:00+09:00'), TZ)).toBe('closed');
  });

  test('the park asks for the page as it stands, with no month, and publishes today\'s hours', async () => {
    // The clock stays real here: the HTTP queue paces its requests by it.
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      return new Response(JOYPOLIS_OPENTIME);
    });
    const [park, ...others] = await new TokyoJoypolis({config: {apiBase: API, scheduleUrl: HOURS_PAGE}}).getSchedules();
    expect(others).toEqual([]);
    expect(urls).toEqual([HOURS_PAGE]);
    const today = formatDate(new Date(), TZ);
    expect(park.id).toBe('tokyojoypolispark');
    expect(park.schedule).toEqual(joypolisHours(JOYPOLIS_OPENTIME, today, TZ));
    expect(park.schedule[0].date).toBe(today);
  });

  test('the hours are read again when the park\'s day changes', async () => {
    const probe = new JoyProbe();
    at(new Date('2026-12-15T23:50:00+09:00'));
    expect((await probe.schedules())[0].schedule[0].date).toBe('2026-12-15');
    expect((await probe.schedules())[0].schedule[0].date).toBe('2026-12-15');
    expect(probe.pageReads).toBe(1);
    at(new Date('2026-12-16T00:10:00+09:00'));
    expect((await probe.schedules())[0].schedule[0].date).toBe('2026-12-16');
    expect(probe.pageReads).toBe(2);
  });
});

// ---------------------------------------------------------------------------
describe('Nagashima Spa Land: the one ride closed each day', () => {
  // The status page's calendar names, for each day of this month and the next,
  // the ride the park closes that day, sometimes only until a stated time. On
  // 2026-12-16 it named Space Shot, which showed neither a flag nor a label all
  // day, so it read OPERATING.
  const day = (iso: string) => new Date(iso);

  test('reads today\'s entry from the page as the park published it', () => {
    expect(nagashimaClosures(STATUS_PAGE, day('2026-12-16T10:00:00+09:00'), TZ)).toEqual([{name: 'スペースショット', until: null}]);
  });

  test('a ride closed only until a stated time: "10:30~", and "午後から" (from the afternoon) as 12:00', () => {
    expect(nagashimaClosures(STATUS_PAGE, day('2026-12-08T09:00:00+09:00'), TZ)).toEqual([{name: '白鯨', until: '10:30'}]);
    expect(nagashimaClosures(STATUS_PAGE, day('2026-12-17T09:00:00+09:00'), TZ)).toEqual([{name: 'スチールドラゴン2000', until: '12:00'}]);
  });

  test('a day marked "-" closes nothing', () => {
    expect(nagashimaClosures(STATUS_PAGE, day('2026-12-24T10:00:00+09:00'), TZ)).toEqual([]);
  });

  test('reads the next month\'s table once the month turns, several rides on one day included', () => {
    const page = STATUS_PAGE;
    // January's first entry on the page: one ride, then a day with two.
    expect(nagashimaClosures(page, day('2027-01-06T10:00:00+09:00'), TZ)).toEqual([{name: 'ワイルドマウス', until: null}]);
    const two = page.replace(/(<th[^>]*>16日<\/th>\s*<td[^>]*>)スペースショット/, '$1スペースショット、汽車');
    expect(nagashimaClosures(two, day('2026-12-16T10:00:00+09:00'), TZ)).toEqual([
      {name: 'スペースショット', until: null},
      {name: '汽車', until: null},
    ]);
  });

  test('two rides on two lines of one day', () => {
    const lines = STATUS_PAGE.replace(/(<th[^>]*>16日<\/th>\s*<td[^>]*>)スペースショット/, '$1スペースショット<br />\n汽車');
    expect(nagashimaClosures(lines, day('2026-12-16T10:00:00+09:00'), TZ)).toEqual([
      {name: 'スペースショット', until: null},
      {name: '汽車', until: null},
    ]);
  });

  test('on the 15th the calendar and the map agreed: its ride, Roller coaster, carried the "suspended" label', () => {
    // The calendar's ride that day, read from the page, and the label the park set on it at 09:22.
    expect(nagashimaClosures(STATUS_PAGE, NAGASHIMA_LATE, TZ)).toEqual([{name: 'ジェットコースター', until: null}]);
    const closed = platinumClosedRides(nagashimaClosures(STATUS_PAGE, NAGASHIMA_LATE, TZ), NAGASHIMA_LATE, TZ, JA);
    expect([...closed]).toEqual([ride(NAGASHIMA_RIDES, 'Roller coaster').id]);
    const record = NAGASHIMA_DAY.records[String(ride(NAGASHIMA_RIDES, 'Roller coaster').id)];
    expect([record.crowdStatus, record.crowdStatusConfigId, NAGASHIMA_CROWD_TABLE[0].statuses[4]]).toEqual([4, 0, 'CLOSED']);
  });

  test('the day is the park\'s: 23:30 UTC on the 15th is the 16th in Tokyo', () => {
    expect(nagashimaClosures(STATUS_PAGE, day('2026-12-15T23:30:00Z'), TZ)).toEqual([{name: 'スペースショット', until: null}]);
  });

  test('a page without the calendar, or a month it does not list, closes nothing', () => {
    expect(nagashimaClosures('<html><body>maintenance</body></html>', day('2026-12-16T10:00:00+09:00'), TZ)).toEqual([]);
    expect(nagashimaClosures(STATUS_PAGE, day('2027-03-16T10:00:00+09:00'), TZ)).toEqual([]);
  });

  test('every ride the page names matches one ride\'s Japanese title', () => {
    // 33 names across December and January, written without the map's "★" or its readings ("嵐" for "★嵐（ARASHI）").
    const section = STATUS_PAGE.slice(STATUS_PAGE.indexOf('定期運休情報'));
    const names = new Set<string>();
    for (const m of section.matchAll(/<th[^>]*>(\d{1,2})日<\/th>\s*<td[^>]*>([^<]*)<\/td>/g)) {
      for (const part of m[2].split(/[、,]/)) {
        const name = part.replace(/[（(].*$/, '').trim();
        if (name && name !== '-') names.add(name);
      }
    }
    expect(names.size).toBe(33);
    const unmatched = [...names].filter((name) => platinumClosedRides([{name, until: null}], new Date(), TZ, JA).size !== 1);
    expect(unmatched).toEqual([]);
  });

  test('matches a name to its ride, and a name it cannot match closes nothing', () => {
    const now = day('2026-12-16T10:00:00+09:00');
    expect([...platinumClosedRides([{name: 'スペースショット', until: null}], now, TZ, JA)]).toEqual([491530]);
    expect([...platinumClosedRides([{name: '嵐', until: null}], now, TZ, JA)]).toEqual([490116]);
    expect([...platinumClosedRides([{name: 'ワイルドマウス', until: null}], now, TZ, JA)]).toEqual([494711]);
    expect(platinumClosedRides([{name: 'まだない乗り物', until: null}], now, TZ, JA).size).toBe(0);
    // A ride name the map files under a priority ticket or a toilet is not the ride: only ride titles are given.
    expect(platinumClosedRides([{name: 'コースター', until: null}], now, TZ, JA).size).toBe(0);
    // A name two rides answer to is not a match: neither is closed.
    const twice = new Map([...JA, [999001, '★スペースショット']]);
    expect(platinumClosedRides([{name: 'スペースショット', until: null}], now, TZ, twice).size).toBe(0);
  });

  test('a ride closed until a time is closed before it and not from it', () => {
    const steel = [{name: 'スチールドラゴン2000', until: '12:00'}];
    expect([...platinumClosedRides(steel, day('2026-12-17T11:59:00+09:00'), TZ, JA)]).toEqual([312158]);
    expect(platinumClosedRides(steel, day('2026-12-17T12:00:00+09:00'), TZ, JA).size).toBe(0);
  });

  describe('in the park\'s live data', () => {
    const spaceShot = () => ride(NAGASHIMA_RIDES, 'Space Shot');
    const at16 = new Date('2026-12-16T14:30:00+09:00');
    const hours16: EntitySchedule['schedule'] = [{
      date: '2026-12-16', type: 'OPERATING',
      openingTime: '2026-12-16T09:30:00+09:00', closingTime: '2026-12-16T16:30:00+09:00',
    }];
    // Space Shot as the feed and its record stated it on the 16th: a label row with a staff number, no flag, no label.
    const rows16 = () => [row(spaceShot().id, {statusType: 1, waitingTime: 30, waitingTimeUpdatedAt: '2026-12-16T00:57:01Z'})];
    const records16 = (): Records => ({
      [String(spaceShot().id)]: {id: spaceShot().id, title: 'Space Shot', useCrowdStatus: true, crowdStatus: 0, crowdStatusConfigId: 0, spotOperationalStatusType: 1},
    });

    test('the ride the calendar closes today is CLOSED, not running with nothing shown', async () => {
      at(at16);
      const live = await new Probe({rows: rows16(), schedule: hours16, records: records16(), status: STATUS_PAGE}).live();
      expect(live).toEqual([{id: String(spaceShot().id), status: 'CLOSED'}]);
    });

    test('without the calendar it reads OPERATING, as it did on the 16th', async () => {
      at(at16);
      const live = await new Probe({rows: rows16(), schedule: hours16, records: records16()}).live();
      expect(live).toEqual([{id: String(spaceShot().id), status: 'OPERATING'}]);
    });

    test('titles that cannot be read close nothing, and are asked for again on the next read', async () => {
      at(at16);
      const probe = new Probe({rows: rows16(), schedule: hours16, records: records16(), status: STATUS_PAGE, titles: {}});
      expect(await probe.live()).toEqual([{id: String(spaceShot().id), status: 'OPERATING'}]);
      const first = probe.titleReads;
      expect(first).toBeGreaterThan(0);
      await probe.live();
      expect(probe.titleReads).toBe(first * 2);
    });

    test('a page that cannot be read closes nothing', async () => {
      at(at16);
      const live = await new Probe({rows: rows16(), schedule: hours16, records: records16(), status: null}).live();
      expect(live).toEqual([{id: String(spaceShot().id), status: 'OPERATING'}]);
    });

    test('what the park shows today wins over the calendar: a current wait, a label, a flag', async () => {
      at(at16);
      const id = spaceShot().id;
      const waiting = await new Probe({
        rows: [row(id, {statusType: 2, waitingTime: 15, waitingTimeUpdatedAt: at16.toISOString()})],
        schedule: hours16, records: records16(), status: STATUS_PAGE,
      }).live();
      expect(waiting).toEqual([{id: String(id), status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}}]);
      CacheLib.clear();
      const inspecting = await new Probe({
        rows: rows16(), schedule: hours16, status: STATUS_PAGE,
        records: {[String(id)]: {...records16()[String(id)], crowdStatus: 1, crowdStatusUpdatedAt: '2026-12-16T05:00:00Z'}},
      }).live();
      expect(inspecting).toEqual([{id: String(id), status: 'DOWN'}]);
      CacheLib.clear();
      const paused = await new Probe({rows: [{...rows16()[0], isTemporallyPaused: true}], schedule: hours16, records: records16(), status: STATUS_PAGE}).live();
      expect(paused).toEqual([{id: String(id), status: 'DOWN'}]);
    });

    test('a waiting-time ride whose row is old is closed by the calendar until the stated time', async () => {
      // Steel Dragon 2000 on the 17th: "from the afternoon". Its last wait was stamped the day before.
      const steel = ride(NAGASHIMA_RIDES, 'Steel Dragon 2000');
      const hours17 = [{...hours16[0], date: '2026-12-17', openingTime: '2026-12-17T09:30:00+09:00', closingTime: '2026-12-17T16:30:00+09:00'}];
      const rows17 = [row(steel.id, {waitingTimeUpdatedAt: '2026-12-16T06:00:00Z'})];
      at(new Date('2026-12-17T10:00:00+09:00'));
      expect(await new Probe({rows: rows17, schedule: hours17, status: STATUS_PAGE}).live()).toEqual([{id: String(steel.id), status: 'CLOSED'}]);
      CacheLib.clear();
      vi.setSystemTime(new Date('2026-12-17T12:30:00+09:00'));
      expect(await new Probe({rows: rows17, schedule: hours17, status: STATUS_PAGE}).live()).toEqual([{id: String(steel.id), status: 'OPERATING'}]);
    });

    test('a day the calendar names no ride asks for no Japanese titles', async () => {
      at(new Date('2026-12-24T10:00:00+09:00'));
      const hours24 = [{...hours16[0], date: '2026-12-24', openingTime: '2026-12-24T09:30:00+09:00', closingTime: '2026-12-24T16:30:00+09:00'}];
      const probe = new Probe({rows: rows16(), schedule: hours24, records: records16(), status: STATUS_PAGE});
      await probe.live();
      expect(probe.titleReads).toBe(0);
    });

    test('after the close it reads neither the page nor the titles', async () => {
      at(new Date('2026-12-16T18:00:00+09:00'));
      const probe = new Probe({rows: rows16(), schedule: hours16, records: records16(), status: STATUS_PAGE});
      expect(await probe.live()).toEqual([{id: String(spaceShot().id), status: 'CLOSED'}]);
      expect([probe.pageReads, probe.titleReads]).toEqual([0, 0]);
    });

    test('a park with no closure page configured asks for none', async () => {
      at(at16);
      const probe = new Probe({rows: rows16(), schedule: hours16, records: records16()});
      await probe.live();
      expect([probe.pageReads, probe.titleReads]).toEqual([0, 0]);
    });
  });

  test('asks the map for a ride\'s Japanese title in Japanese, and the status page as configured', async () => {
    const seen: {url: string; lang?: string}[] = [];
    setHttpTransport(async (request) => {
      seen.push({url: request.url, lang: request.headers?.['accept-language']});
      const body = request.url.includes('/spot/') ? JSON.stringify({spot: {id: 491530, title: 'スペースショット'}}) : STATUS_PAGE;
      return new Response(body, {status: 200});
    });
    const park = new NagashimaSpaLand({config: {apiBase: API, scheduleUrl: CALENDAR, closureUrl: STATUS_URL}});
    await (await park.fetchSpotJa(491530)).json();
    await (await park.fetchClosurePage()).text();
    expect(seen).toEqual([
      {url: `${API}/map/api/maps/827/spot/491530`, lang: 'ja'},
      {url: STATUS_URL, lang: undefined},
    ]);
  }, 30_000);
});
