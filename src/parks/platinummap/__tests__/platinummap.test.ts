/**
 * Nagashima Spa Land and Tokyo Joypolis on the Platinum Map feed.
 *
 * Both parks publish their waits on one digital-map platform. A wait feed
 * lists each spot's status, and a per-spot request gives its name, its place
 * and its categories. The feeds here were read on 2026-12-14 after both parks
 * had shut, which is what shows the two things the code has to handle:
 *
 *  - the feed keeps its daytime rows after the close. Nagashima still showed
 *    19 rides with a visible wait stamped at 15:59, two hours after closing;
 *  - a spot's `statusType` is the kind of status it shows, not whether it is
 *    running. The map's own code names the kinds: 1 a crowd level, 2 a
 *    waiting time, and a row with 0 takes the spot's setting.
 *
 * So a row is read against the park's hours, and where there are no hours
 * against the time it was stamped.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';
import {stopHttpQueue} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {
  NAGASHIMA_CROWD_TABLE,
  NagashimaSpaLand,
  TokyoJoypolis,
  platinumCalendar,
  platinumCrowdItems,
  platinumCrowdStatus,
  platinumLiveData,
  platinumRideTitle,
  platinumRides,
  platinumTodayWindow,
  platinumWaitRows,
  type PlatinumCrowdItem,
  type PlatinumSpot,
  type PlatinumWaitRow,
} from '../platinummap.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

type Feed = {waitingtime: PlatinumWaitRow[]; spots: PlatinumSpot[]};

const JOYPOLIS: Feed = fixture('joypolis-after-close-2026-12-14.json');
const NAGASHIMA: Feed = fixture('nagashima-after-close-2026-12-14.json');
/** Nagashima Spa Land's crowd-status labels, read the same evening (stamps cut to the second). */
const CROWD: {items: PlatinumCrowdItem[]; fileUpdatedAt: string} = fixture('nagashima-crowdstatus-2026-12-14.json');
const CALENDAR_JANUARY = readFileSync(resolve(here, 'fixtures', 'nagashima-calendar-2027-01.html'), 'utf8');

const TZ = 'Asia/Tokyo';
const API = 'https://map.example.invalid';
const CDN = 'https://files.example.invalid';
const CALENDAR = 'https://park.example.invalid/calendar';

/** 2026-12-14, 18:00 in Tokyo: Nagashima Spa Land shut at 16:30. */
const SHUT = new Date('2026-12-14T18:00:00+09:00');
/** The same day at 13:00: inside the 9:30 to 16:30 hours. */
const OPEN = new Date('2026-12-14T13:00:00+09:00');
/** 02:30 the next morning in Tokyo: more than an hour after the feed's last stamp. */
const NIGHT = new Date('2026-12-15T02:30:00+09:00');

/** Nagashima Spa Land's hours that day, as the calendar states them. */
const HOURS: EntitySchedule['schedule'] = [{
  date: '2026-12-14',
  type: 'OPERATING',
  openingTime: '2026-12-14T09:30:00+09:00',
  closingTime: '2026-12-14T16:30:00+09:00',
}];

const NAGASHIMA_RIDES = platinumRides(NAGASHIMA.spots, ['thrill', 'enjoy', 'kids']);
const JOYPOLIS_RIDES = platinumRides(JOYPOLIS.spots, ['Attractions']);
const ride = (rides: PlatinumSpot[], title: string) => rides.find((r) => platinumRideTitle(r.title) === title)!;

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

class Probe extends NagashimaSpaLand {
  constructor(
    private feeds: {rows?: PlatinumWaitRow[]; spots?: PlatinumSpot[]; schedule?: EntitySchedule['schedule']} = {},
    site = API,
  ) {
    super({config: {apiBase: site, scheduleUrl: CALENDAR}});
    this.site = site;
  }

  private site: string;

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

  test('asks the CDN for the crowd-status labels, from the map\'s page, only where the park has them', async () => {
    const asked: Array<{url: string; referer?: string}> = [];
    setHttpTransport(async (request) => {
      asked.push({url: request.url, referer: request.headers?.referer});
      return new Response(JSON.stringify(CROWD));
    });
    // A park with no CDN set, and Tokyo Joypolis, which shows no labels, ask for nothing.
    expect(await new NagashimaSpaLand({config: {apiBase: API}}).getCrowdItems()).toEqual([]);
    expect(await new TokyoJoypolis({config: {apiBase: API, cdnBase: CDN}}).getCrowdItems()).toEqual([]);
    expect(asked).toEqual([]);
    // The cached answer is per map, so the empty one above must not stand for the next park.
    CacheLib.clear();
    const items = await new NagashimaSpaLand({config: {apiBase: API, cdnBase: CDN}}).getCrowdItems();
    expect(items).toHaveLength(74);
    expect(asked).toEqual([{url: `${CDN}/maps/827/crowdstatus.json.gz`, referer: `${API}/d/nagashima-resort`}]);
  });

  test('a failed crowd-status feed leaves the waits standing', async () => {
    at(OPEN);
    const steelDragon = ride(NAGASHIMA_RIDES, 'Steel Dragon 2000');
    const probe = new Probe({rows: [row(steelDragon.id, {waitingTime: 45})]});
    probe.getCrowdItems = async () => {
      throw new Error('403');
    };
    expect(await probe.live()).toEqual([{id: String(steelDragon.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}}]);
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
    expect(attractions).toHaveLength(57);
    const steelDragon = attractions.find((e) => e.name === 'Steel Dragon 2000')!;
    expect(steelDragon.id).toBe(String(ride(NAGASHIMA_RIDES, 'Steel Dragon 2000').id));
    expect(steelDragon.attractionType).toBe('RIDE');
    expect(steelDragon.location).toEqual({latitude: 35.0322695040645, longitude: 136.733519004645});
    expect(new Set(attractions.map((a) => a.id)).size).toBe(57);
  });

  test('a ride the map no longer has is not published', async () => {
    // The wait feed lists three spots the map answers 404 for across the two parks.
    expect(NAGASHIMA.waitingtime.length - NAGASHIMA.spots.length).toBe(2);
    const entities = await new Probe().entities();
    expect(entities.filter((e) => e.entityType === 'ATTRACTION')).toHaveLength(57);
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
    // Tokyo Joypolis after its close: every row is invisible, so none is running.
    expect(platinumLiveData(JOYPOLIS_RIDES, JOYPOLIS.waitingtime, 'unknown', SHUT).every((l) => l.status === 'CLOSED')).toBe(true);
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

  test('inside the hours, a row the feed kept from another day is CLOSED', () => {
    // The fixture's rows read at 10:00 the next morning, inside the hours: every
    // one was stamped on the 14th or before, so none is today's reading. Without
    // the stamp check, Shuttle Loop (stamped 12 Dec), Merry-go-round (3 Dec) and
    // Children's car (17 Nov) published OPERATING with a 0 minute wait.
    const nextMorning = new Date('2026-12-15T10:00:00+09:00');
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'open', nextMorning);
    expect(live).toHaveLength(57);
    for (const entry of live) {
      expect(entry, entry.id).toEqual({id: entry.id, status: 'CLOSED'});
    }
  });

  test('inside the hours, the stamp has to fall on today in the park, not in UTC', () => {
    const [a, b, c, d] = NAGASHIMA_RIDES;
    const live = platinumLiveData([a, b, c, d], [
      // 00:30 on the 14th in Tokyo, still the 13th in UTC: today's.
      row(a.id, {waitingTimeUpdatedAt: '2026-12-13T15:30:00Z'}),
      // 23:50 on the 13th in Tokyo: yesterday's.
      row(b.id, {waitingTimeUpdatedAt: '2026-12-13T14:50:00Z'}),
      // Stamped at 09:29 and unchanged since: a status that held all morning still counts.
      row(c.id, {waitingTimeUpdatedAt: '2026-12-14T00:29:05Z'}),
      // No stamp at all: nothing says it is today's.
      row(d.id, {waitingTimeUpdatedAt: null}),
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))?.status).toBe('OPERATING');
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
    expect(liveOf(live, String(c.id))?.status).toBe('OPERATING');
    expect(liveOf(live, String(d.id))?.status).toBe('CLOSED');
    // The park's day is the destination's timezone: read as UTC, row a would be yesterday's.
    expect(platinumLiveData([a], [row(a.id, {waitingTimeUpdatedAt: '2026-12-13T15:30:00Z'})], 'open', OPEN, 60, 'UTC')[0].status).toBe('CLOSED');
  });

  test('inside the hours, a stamp from the future is not a reading', () => {
    const [a, b] = NAGASHIMA_RIDES;
    const live = platinumLiveData([a, b], [
      row(a.id, {waitingTimeUpdatedAt: '2026-12-14T04:04:00Z'}), // 4 minutes ahead of 13:00 Tokyo
      row(b.id, {waitingTimeUpdatedAt: '2026-12-14T04:30:00Z'}), // 30 minutes ahead
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))?.status).toBe('OPERATING');
    expect(liveOf(live, String(b.id))?.status).toBe('CLOSED');
  });

  test('only a waiting-time row publishes a wait; a crowd-level row gets no entry', () => {
    const [a, b, c, d] = NAGASHIMA_RIDES;
    const live = platinumLiveData([a, b, c, d], [
      // Kind 2, a waiting time: "at most 15" is published as 15.
      row(a.id, {statusType: 2, waitingTime: 15, waitingTimeType: 1}),
      // Kind 1, a crowd level: the map does not show this number at all.
      row(b.id, {statusType: 1, waitingTime: 10, waitingTimeType: 1}),
      // The flags hold whatever kind the row is.
      row(c.id, {statusType: 1, isTemporallyPaused: true}),
      row(d.id, {statusType: 1, isTemporallyClosed: true}),
    ], 'open', OPEN);
    expect(liveOf(live, String(a.id))).toEqual({id: String(a.id), status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}});
    expect(liveOf(live, String(b.id))).toBeUndefined();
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
    expect(liveOf(live, String(b.id))).toBeUndefined();
    // Tokyo Joypolis's rows and spots both read 0 after the close: no wait from either.
    expect(liveOf(live, String(c.id))).toBeUndefined();
    // A row's own kind wins over the spot's.
    expect(platinumLiveData([{...a, statusKind: 1}], [row(a.id, {statusType: 2})], 'open', OPEN)[0].status).toBe('OPERATING');
  });

  test('the fixture read just before the close: only waiting-time rides publish waits', () => {
    // 16:20 in Tokyo, inside the hours, after every stamp of the 14th.
    const late = new Date('2026-12-14T16:20:00+09:00');
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'open', late);
    const kinds = new Map(NAGASHIMA.waitingtime.map((r) => [String(r.spotId), r.statusType]));
    const operating = live.filter((l) => l.status === 'OPERATING');
    expect(operating.length).toBeGreaterThan(0);
    for (const entry of operating) expect(kinds.get(entry.id), entry.id).toBe(2);
    // Arashi shows a waiting time, "at most 15 minutes" (15分以下 on the map).
    expect(liveOf(live, String(ride(NAGASHIMA_RIDES, 'Arashi').id))).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}});
    // Balloon Race shows a crowd level; its row's "0" stamped that morning is not a wait.
    expect(liveOf(live, String(ride(NAGASHIMA_RIDES, 'Balloon Race').id))).toBeUndefined();
    // The ride announced for summer 2027 has no kind and a row stamped in November.
    const summer = NAGASHIMA_RIDES.find((r) => r.title.startsWith('Summer 2027'))!;
    expect(liveOf(live, String(summer.id))?.status).toBe('CLOSED');
    for (const title of ['Shuttle Loop', 'Merry-go-round', "Children's car", "Children's Coaster"]) {
      expect(liveOf(live, String(ride(NAGASHIMA_RIDES, title).id))?.status, title).toBe('CLOSED');
    }
  });

  test('a feed that is not a list is no rows', () => {
    expect(platinumWaitRows({error: 'maintenance'})).toEqual([]);
    expect(platinumWaitRows('<html>')).toEqual([]);
    expect(platinumWaitRows([null, 'x', row(5)])).toEqual([row(5)]);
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

  test('a feed without an items list is no labels', () => {
    expect(platinumCrowdItems(CROWD)).toHaveLength(74);
    expect(platinumCrowdItems([label(1)])).toEqual([]);
    expect(platinumCrowdItems({items: [null, 'x', label(1)]})).toEqual([label(1)]);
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

  test('the evening\'s two feeds together, read at 16:20 inside the hours', () => {
    const late = new Date('2026-12-14T16:20:00+09:00');
    const live = platinumLiveData(NAGASHIMA_RIDES, NAGASHIMA.waitingtime, 'open', late, 60, TZ, {items: CROWD.items, table: NAGASHIMA_CROWD_TABLE});
    const of = (title: string) => liveOf(live, String(ride(NAGASHIMA_RIDES, title).id));
    // Shuttle Loop: 休止中 set that afternoon. Its row alone gave no entry.
    expect(of('Shuttle Loop')).toEqual({id: String(ride(NAGASHIMA_RIDES, 'Shuttle Loop').id), status: 'CLOSED'});
    // Balloon Race: 休止中 in set 160, set at 07:40 that morning.
    expect(of('Balloon Race')?.status).toBe('CLOSED');
    // Acrobatics: 点検中 with the paused flag.
    expect(of('Acrobatics')?.status).toBe('DOWN');
    // Merry-go-round: 休止中 set on 3 December is too old to read; its row is too.
    expect(of('Merry-go-round')?.status).toBe('CLOSED');
    // The waiting-time rides are untouched by the labels.
    expect(of('Arashi')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 15}}});
  });
});

// ---------------------------------------------------------------------------
describe('the park buildLiveData', () => {
  test('uses the calendar to shut the rides after the close', async () => {
    at(SHUT);
    const live = await new Probe().live();
    expect(live).toHaveLength(57);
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
    expect(live).toHaveLength(57);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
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

  test('Tokyo Joypolis has no calendar and publishes none', async () => {
    expect(await new TokyoJoypolis({config: {apiBase: API}}).getSchedules()).toEqual([]);
  });
});
