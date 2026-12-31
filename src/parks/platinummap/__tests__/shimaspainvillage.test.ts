/**
 * Shima Spain Village on the Platinum Map feed.
 *
 * The park's own app has no wait module: its map is a page on the digital-map
 * platform that also serves Nagashima Spa Land and Tokyo Joypolis, and the
 * waits are on that platform's feed. Every fixture is the park's or the
 * platform's own answer, read on 2026-12-30:
 *
 *  - the wait feed at 06:55 in Tokyo, 25 minutes before the park opened, and
 *    at 10:40 with it open;
 *  - eight spot records: seven attractions and a restaurant;
 *  - the calendar page for December 2026 and for January 2027.
 *
 * The map files its rides under `attractions`. A ride's record says its status
 * is a waiting time and that it shows no label, so the feed is read the way
 * Nagashima Spa Land's is: a wait is a row of the waiting-time kind that the
 * park is showing, stamped today inside the hours.
 *
 * The hours are on the park's own calendar, which is one page per month. A
 * page's strip names every month the calendar lists and the page that holds
 * each.
 */
import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {Entity, EntitySchedule, LiveData} from '@themeparks/typelib';

type ScheduleEntry = EntitySchedule['schedule'][number];
import {stopHttpQueue, type HTTPObj} from '../../../http.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {getDestinationById} from '../../../destinationRegistry.js';
import {
  NagashimaSpaLand,
  ShimaSpainVillage,
  TokyoJoypolis,
  platinumKeepSeconds,
  platinumLiveData,
  platinumRides,
  platinumSpot,
  shimaCalendar,
  shimaCalendarMonth,
  shimaCalendarMonths,
  type PlatinumSpot,
  type PlatinumWaitRow,
} from '../platinummap.js';

const here = dirname(fileURLToPath(import.meta.url));
const text = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');
const json = (name: string) => JSON.parse(text(name));

type Records = Record<string, {id: number; title: string; [key: string]: unknown}>;

/** The wait feed at 06:55 in Tokyo on 2026-12-30, before the park opened. */
const EARLY: PlatinumWaitRow[] = json('shima-before-opening-2026-12-30.json').waitingtime;
/** The wait feed at 10:40 in Tokyo that day, with the park open. */
const DAY: PlatinumWaitRow[] = json('shima-inside-hours-2026-12-30.json').waitingtime;
const RECORDS: Records = json('shima-records-2026-12-30.json').records;
const DECEMBER = text('shima-calendar-2026-12.html');
const JANUARY = text('shima-calendar-2027-01.html');

const TZ = 'Asia/Tokyo';
const API = 'https://map.example.invalid';
const CALENDAR = 'https://park.example.invalid/calendar/index.html';
const SPOTS: PlatinumSpot[] = Object.values(RECORDS).map((record) => platinumSpot({spot: record}, record.id)!);
const RIDES = platinumRides(SPOTS, ['attractions']);
const EARLY_AT = new Date('2026-12-30T06:55:00+09:00');
const DAY_AT = new Date('2026-12-30T10:40:00+09:00');

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));

afterEach(() => {
  vi.useRealTimers();
  setHttpTransport(null);
  // The cache is keyed by address, so one test's answers must not serve the next.
  CacheLib.clear();
  // Stored hours outlive that, and several tests share one park day.
  CacheLib.clearAll({includePersistent: true});
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('Shima Spain Village calendar', () => {
  test('the strip names each month the calendar lists and the page that holds it', () => {
    const months = shimaCalendarMonths(DECEMBER);
    expect(months.size).toBe(13);
    expect(months.get('2026-12')).toBe('1');
    expect(months.get('2027-01')).toBe('11');
    expect(months.get('2027-02')).toBe('12');
    expect(months.get('2027-12')).toBe('22');
  });

  test('a page with no strip names no month', () => {
    expect(shimaCalendarMonths('<html><body>メンテナンス中</body></html>').size).toBe(0);
  });

  test('the page says which month it shows', () => {
    expect(shimaCalendarMonth(DECEMBER)).toBe('2026-12');
    expect(shimaCalendarMonth(JANUARY)).toBe('2027-01');
    expect(shimaCalendarMonth('<html><body>メンテナンス中</body></html>')).toBeNull();
  });

  test('each day with a time is an open day with its hours', () => {
    const december = shimaCalendar(DECEMBER, TZ);
    expect(december).toHaveLength(31);
    expect(december[0]).toEqual({
      date: '2026-12-01',
      type: 'OPERATING',
      openingTime: '2026-12-01T10:00:00+09:00',
      closingTime: '2026-12-01T17:30:00+09:00',
    });
    // The calendar writes "9:30": the hour is padded for the time builder.
    expect(december[29]).toEqual({
      date: '2026-12-30',
      type: 'OPERATING',
      openingTime: '2026-12-30T09:30:00+09:00',
      closingTime: '2026-12-30T17:30:00+09:00',
    });
  });

  test('a day the park is shut (休園) is a day with no hours', () => {
    const january = shimaCalendar(JANUARY, TZ);
    expect(january).toHaveLength(11);
    expect(january[0]).toMatchObject({date: '2027-01-01', openingTime: '2027-01-01T09:30:00+09:00', closingTime: '2027-01-01T17:30:00+09:00'});
    expect(january.map((entry) => entry.date)).not.toContain('2027-01-12');
    expect(january.some((entry) => entry.date === '2027-01-31')).toBe(false);
  });

  test('a page that is not a calendar yields nothing', () => {
    expect(shimaCalendar('<html><body>メンテナンス中</body></html>', TZ)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
const at = (date: Date) => {
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(date);
};

type Pages = {waitingtime?: PlatinumWaitRow[] | Error; records?: Records; calendar?: string | Error; month?: string | Error};

/** The park with each of its requests answered by a kept page, or failed. */
function serve(pages: Pages = {}, settings: {apiBase?: string; scheduleUrl?: string} = {apiBase: API, scheduleUrl: CALENDAR}) {
  const park = new ShimaSpainVillage({config: settings}) as any;
  const page = (body: string | Error | undefined, fallback: string) => async () => {
    const answer = body === undefined ? fallback : body;
    if (answer instanceof Error) throw answer;
    return {text: async () => answer} as any as HTTPObj;
  };
  park.fetchWaitingTime = vi.fn(async () => {
    const feed = pages.waitingtime ?? DAY;
    if (feed instanceof Error) throw feed;
    return {json: async () => feed} as any as HTTPObj;
  });
  const records = pages.records ?? RECORDS;
  park.fetchSpot = vi.fn(async (id: number) => ({json: async () => ({spot: records[String(id)] ?? null})}) as any as HTTPObj);
  // The first calendar page is December 2026, the month of the first fixture; the id 11 is January 2027.
  park.fetchHoursPage = vi.fn(page(pages.calendar, DECEMBER));
  park.fetchCalendarPage = vi.fn(page(pages.month, JANUARY));
  return park;
}

describe('Shima Spain Village', () => {
  test('it is its own destination', async () => {
    const entry = await getDestinationById('shimaspainvillage');
    expect(entry?.name).toBe('Shima Spain Village');
  });

  test('published in Tokyo time at its own pin', async () => {
    const [park] = await new ShimaSpainVillage().getDestinations();
    expect(park).toMatchObject({
      id: 'shimaspainvillage',
      name: 'Shima Spain Village',
      entityType: 'DESTINATION',
      timezone: TZ,
      location: {latitude: 34.361806, longitude: 136.844278},
    });
  });

  test('its map, its ride category, and a row read as at Nagashima Spa Land', () => {
    // Every attraction record says its status is a waiting time and that it shows no label.
    const park = new ShimaSpainVillage() as any;
    expect(park.mapId).toBe(584);
    expect(park.rideCategories).toEqual(['attractions']);
    expect(park.waitDisplay).toBe('kind');
    expect(park.crowdTable).toEqual({});
    expect(park.ridesAtParkPin).toBe(false);
    expect(park.ridesNeedStatus).toBe(false);
    expect(park.staleMinutes).toBe(60);
  });

  test('reads its calendar from its own name first, then the shared address', () => {
    process.env.PLATINUMMAP_APIBASE = 'https://shared.example.invalid';
    expect(new ShimaSpainVillage().apiBase).toBe('https://shared.example.invalid');
    expect(new ShimaSpainVillage().scheduleUrl).toBe('');
    process.env.SHIMASPAINVILLAGE_SCHEDULEURL = CALENDAR;
    expect(new ShimaSpainVillage().scheduleUrl).toBe(CALENDAR);
    for (const key of ['PLATINUMMAP_APIBASE', 'SHIMASPAINVILLAGE_SCHEDULEURL']) delete process.env[key];
  });
});

describe('Shima Spain Village hours', () => {
  test('the calendar as it stands, then next month by the id the strip gives it', async () => {
    at(DAY_AT);
    const park = serve();
    const [parkSchedule, ...others] = await park.getSchedules();
    expect(others).toEqual([]);
    expect(parkSchedule.id).toBe('shimaspainvillagepark');
    // 31 open days of December 2026 and the 11 of January 2027, the month it shuts on the 12th.
    expect(parkSchedule.schedule).toHaveLength(42);
    expect(parkSchedule.schedule[0]).toMatchObject({date: '2026-12-01', openingTime: '2026-12-01T10:00:00+09:00'});
    expect(parkSchedule.schedule[30]).toMatchObject({date: '2026-12-31', openingTime: '2026-12-31T09:30:00+09:00'});
    expect(parkSchedule.schedule[41]).toMatchObject({date: '2027-01-11'});
    // December's page is the one asked for as it stands, so it is not asked for again.
    expect(vi.mocked(park.fetchHoursPage)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(park.fetchCalendarPage).mock.calls).toEqual([['11']]);
  });

  test('a month the strip does not list is not asked for, and yields nothing', async () => {
    at(new Date('2027-12-15T12:00:00+09:00'));
    // The page as it stands then is still the strip's own: it lists to December 2027 and not January 2028.
    const december2027 = JANUARY.replace('class="cale-month">2027年1月', 'class="cale-month">2027年12月');
    expect(december2027).not.toBe(JANUARY);
    const park = serve({month: december2027});
    const [parkSchedule] = await park.getSchedules();
    expect(parkSchedule.schedule).toHaveLength(11);
    expect(parkSchedule.schedule[0]).toMatchObject({date: '2027-12-01'});
    expect(vi.mocked(park.fetchCalendarPage).mock.calls).toEqual([['22']]);
  });

  test('none with no calendar set, and nothing asked', async () => {
    at(DAY_AT);
    const park = new ShimaSpainVillage({config: {apiBase: API}}) as any;
    park.fetchHoursPage = vi.fn(async () => ({text: async () => DECEMBER}) as any);
    expect(await park.getSchedules()).toEqual([]);
    expect(vi.mocked(park.fetchHoursPage)).not.toHaveBeenCalled();
  });

  test('a month that cannot be read yields nothing, and the other month still stands', async () => {
    at(DAY_AT);
    const [parkSchedule] = await serve({month: new Error('calendar down')}).getSchedules();
    expect(parkSchedule.schedule).toHaveLength(31);
    expect(parkSchedule.schedule.every((entry: ScheduleEntry) => entry.date.startsWith('2026-12'))).toBe(true);
  });

  test('a first page that cannot be read yields no hours at all', async () => {
    at(DAY_AT);
    expect(await serve({calendar: new Error('calendar down')}).getSchedules()).toEqual([]);
  });

  test('asks for the feed at its own map and for a month with the id in the query', async () => {
    // The clock stays real here: the HTTP queue paces its requests by it.
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      return new Response('[]');
    });
    const park = new ShimaSpainVillage({config: {apiBase: API, scheduleUrl: CALENDAR}});
    await park.getWaitRows();
    await park.fetchCalendarPage('11');
    expect(urls[0]).toBe(`${API}/map/api/maps/584/waitingtime`);
    // The calendar as it stands is read with the feed, to tell how long to keep the feed's answer.
    expect(urls.filter((url) => url.startsWith(CALENDAR))).toEqual([CALENDAR, `${CALENDAR}?id=11`]);
  });
});

// ---------------------------------------------------------------------------
describe('Shima Spain Village rides', () => {
  test('the spots filed under attractions are the rides, and a restaurant is not one', () => {
    // In title order: the map's number comes first in each title.
    expect(RIDES.map((ride) => ride.id)).toEqual([203751, 426629, 218225, 218212, 218219, 218221, 218235]);
    expect(SPOTS.map((spot) => spot.id)).toContain(219591);
    // Each attraction says its status is a waiting time, and shows no label.
    for (const ride of RIDES) {
      expect(ride, String(ride.id)).toMatchObject({statusKind: 2, categories: ['attractions', 'all']});
      expect(ride.label, String(ride.id)).toBeUndefined();
    }
  });

  test('the number the map prints before a ride\'s name is left off it', () => {
    const park = new ShimaSpainVillage() as any;
    expect(park.rideTitle('(13) Ghost Hunter 3D ~360° Great Showdown~')).toBe('Ghost Hunter 3D ~360° Great Showdown~');
    // In Japanese the number is a circled digit.
    expect(park.rideTitle('⑬オバケハンター３Ｄ ～360°の大決戦～')).toBe('オバケハンター３Ｄ ～360°の大決戦～');
    expect(park.rideTitle('㉑ピエロ・ザ・サーカス')).toBe('ピエロ・ザ・サーカス');
    // Where a ride is, in brackets after its name, is not part of it. Other brackets are.
    expect(park.rideTitle('Aerial Circus Adventure ((2) Inside the Clown the Circus)')).toBe('Aerial Circus Adventure');
    expect(park.rideTitle('Fire Shoot ((2) inside Pierrot the Circus)')).toBe('Fire Shoot');
    expect(park.rideTitle('Ice Castle (Castillo)')).toBe('Ice Castle (Castillo)');
    expect(park.rideTitle('(13)')).toBe('(13)');
  });

  test('the other two parks\' names are left as they were', () => {
    expect((new NagashimaSpaLand() as any).rideTitle('★ スチールドラゴン2000')).toBe('スチールドラゴン2000');
    expect((new NagashimaSpaLand() as any).rideTitle('(13) Pyrenees')).toBe('(13) Pyrenees');
    expect((new TokyoJoypolis() as any).rideTitle('⑬オバケハンター３Ｄ')).toBe('⑬オバケハンター３Ｄ');
  });
});

describe('Shima Spain Village live data', () => {
  const liveAt = (rows: PlatinumWaitRow[], window: 'open' | 'closed' | 'unknown', now: Date) =>
    byId(platinumLiveData(RIDES, rows, window, now, 60, TZ, undefined, 'kind', undefined, true));

  test('inside the hours, a wait the park is showing and stamped today is the ride\'s wait', () => {
    const live = liveAt(DAY, 'open', DAY_AT);
    expect(live.get('426629')).toEqual({id: '426629', status: 'OPERATING', queue: {STANDBY: {waitTime: 60}}});
    expect(live.get('218225')).toEqual({id: '218225', status: 'OPERATING', queue: {STANDBY: {waitTime: 50}}});
    expect(live.get('203751')).toEqual({id: '203751', status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
  });

  test('inside the hours, a row the park has stopped stamping says nothing, so the ride runs with no wait', () => {
    const live = liveAt(DAY, 'open', DAY_AT);
    // Shown still, but stamped on 20 December; and stamped the day before, no longer shown.
    for (const id of ['218235', '218212', '218219', '218221']) {
      expect(live.get(id), id).toEqual({id, status: 'OPERATING'});
    }
  });

  test('inside the hours, a wait stamped today that the park has hidden is a running ride with no wait, unless the ride is flagged', () => {
    const hidden = (extra: Partial<PlatinumWaitRow>) =>
      DAY.map((row) => (row.spotId === 203751 ? {...row, waitingTimeVisible: false, ...extra} : row));
    expect(liveAt(hidden({}), 'open', DAY_AT).get('203751')).toEqual({id: '203751', status: 'OPERATING'});
    expect(liveAt(hidden({isTemporallyClosed: true}), 'open', DAY_AT).get('203751')).toEqual({id: '203751', status: 'CLOSED'});
    expect(liveAt(hidden({isTemporallyPaused: true}), 'open', DAY_AT).get('203751')).toEqual({id: '203751', status: 'DOWN'});
    expect(liveAt(hidden({}), 'closed', DAY_AT).get('203751')).toEqual({id: '203751', status: 'CLOSED'});
    // With no hours to judge by, a hidden wait still says nothing for the ride.
    expect(liveAt(hidden({}), 'unknown', DAY_AT).get('203751')).toEqual({id: '203751', status: 'CLOSED'});
    // It is this park's reading only: Nagashima Spa Land's hidden wait is a closed ride.
    expect(byId(platinumLiveData(RIDES, hidden({}), 'open', DAY_AT, 60, TZ)).get('203751')).toEqual({id: '203751', status: 'CLOSED'});
  });

  test('inside the hours, an attraction with no kind of status is open with no wait, unless it is flagged', () => {
    const read = (extra: Partial<PlatinumWaitRow>, window: 'open' | 'closed' | 'unknown', hiddenWaitRuns = true) => {
      const rides = RIDES.map((ride) => (ride.id === 218212 ? {...ride, statusKind: 0} : ride));
      const rows = DAY.map((row) => (row.spotId === 218212 ? {...row, statusType: 0, ...extra} : row));
      return byId(platinumLiveData(rides, rows, window, DAY_AT, 60, TZ, undefined, 'kind', undefined, hiddenWaitRuns)).get('218212');
    };
    expect(read({}, 'open')).toEqual({id: '218212', status: 'OPERATING'});
    expect(read({isTemporallyClosed: true}, 'open')).toEqual({id: '218212', status: 'CLOSED'});
    expect(read({isTemporallyPaused: true}, 'open')).toEqual({id: '218212', status: 'DOWN'});
    expect(read({}, 'closed')).toEqual({id: '218212', status: 'CLOSED'});
    // Nagashima Spa Land lists an announced ride that way, so there it still gets no entry.
    expect(read({}, 'open', false)).toBeUndefined();
  });

  test('before the park opens, every ride is closed', () => {
    const live = liveAt(EARLY, 'closed', EARLY_AT);
    expect(live.size).toBe(7);
    expect([...live.values()].every((entry) => entry.status === 'CLOSED' && entry.queue === undefined)).toBe(true);
  });

  test('with no hours to judge by, a row counts while its stamp is recent and is closed once it is not', () => {
    const live = liveAt(DAY, 'unknown', DAY_AT);
    expect(live.get('426629')).toEqual({id: '426629', status: 'OPERATING', queue: {STANDBY: {waitTime: 60}}});
    expect(live.get('218212')).toEqual({id: '218212', status: 'CLOSED'});
    expect(live.get('218235')).toEqual({id: '218235', status: 'CLOSED'});
  });
});

describe('the park', () => {
  test('a destination, a park, and its rides under the park, each at its own place on the map', async () => {
    at(DAY_AT);
    const entities = byId<Entity>(await serve().getEntities());
    expect(entities.size).toBe(9); // destination, park, seven rides
    expect(entities.get('shimaspainvillage')).toMatchObject({entityType: 'DESTINATION', name: 'Shima Spain Village', timezone: TZ});
    expect(entities.get('shimaspainvillagepark')).toMatchObject({
      entityType: 'PARK', name: 'Parque España', parentId: 'shimaspainvillage', destinationId: 'shimaspainvillage',
      location: {latitude: 34.361806, longitude: 136.844278},
    });
    expect(entities.get('426629')).toMatchObject({
      entityType: 'ATTRACTION', attractionType: 'RIDE', parentId: 'shimaspainvillagepark', destinationId: 'shimaspainvillage',
      location: {latitude: 34.3610420914717, longitude: 136.84460820394},
    });
    expect(entities.get('426629')!.name).toBe('Ghost Hunter 3D ~360° Great Showdown~');
    // The restaurant is on the map and in the feed, but is not a ride.
    expect(entities.has('219591')).toBe(false);
  });

  test('attractions that are not ridden are typed OTHER', async () => {
    at(DAY_AT);
    const entities = byId<Entity>(await serve().getEntities());
    expect(entities.get('218219')).toMatchObject({name: 'Ice Castle', attractionType: 'OTHER'});
    expect(entities.get('218221')).toMatchObject({attractionType: 'OTHER'});
    expect(entities.get('203751')).toMatchObject({attractionType: 'RIDE'});
  });

  test('the prize games and the photo spots have no entity and no live data', async () => {
    at(DAY_AT);
    const template = RECORDS['218219'];
    const waitingtime = [...DAY];
    const records: Records = {...RECORDS};
    for (const id of [220292, 220323]) {
      records[String(id)] = {...template, id};
      if (!waitingtime.some((row) => row.spotId === id)) waitingtime.push({...DAY[0], spotId: id});
    }
    const park = serve({waitingtime, records});
    expect(byId<Entity>(await park.getEntities()).size).toBe(9);
    expect((await park.getLiveData()).some((entry: LiveData) => ['220292', '220323'].includes(entry.id))).toBe(false);
  });

  test('a ride the map no longer has is left out, though the feed still lists it', async () => {
    at(DAY_AT);
    // The map answered 404 for this spot on 2026-12-30; its row is still in the feed with a closed flag.
    expect(DAY.some((row) => row.spotId === 304343 && row.isTemporallyClosed)).toBe(true);
    const park = serve();
    park.fetchSpot = vi.fn(async (id: number) => ({json: async () => ({spot: RECORDS[String(id)] ?? null})}) as any);
    expect(byId<Entity>(await park.getEntities()).has('304343')).toBe(false);
    expect((await park.getLiveData()).some((entry: LiveData) => entry.id === '304343')).toBe(false);
  });

  test('live data inside the hours: the three waits shown that morning', async () => {
    at(DAY_AT);
    const live = byId<LiveData>(await serve().getLiveData());
    expect(live.size).toBe(7);
    expect(live.get('426629')).toEqual({id: '426629', status: 'OPERATING', queue: {STANDBY: {waitTime: 60}}});
    expect(live.get('203751')).toEqual({id: '203751', status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
    expect([...live.values()].filter((entry) => entry.queue?.STANDBY)).toHaveLength(3);
  });

  test('live data inside the hours: a hidden wait is a running ride with no wait', async () => {
    at(DAY_AT);
    const waitingtime = DAY.map((row) => (row.spotId === 203751 ? {...row, waitingTimeVisible: false} : row));
    const live = byId<LiveData>(await serve({waitingtime}).getLiveData());
    expect(live.get('203751')).toEqual({id: '203751', status: 'OPERATING'});
  });

  test('live data before the park opens: every ride closed, whatever its row says', async () => {
    at(EARLY_AT);
    const live = await serve({waitingtime: EARLY}).getLiveData();
    expect(live).toHaveLength(7);
    expect(live.every((entry: LiveData) => entry.status === 'CLOSED' && entry.queue === undefined)).toBe(true);
  });

  test('with no calendar set, the rows are judged by their stamps alone', async () => {
    at(DAY_AT);
    const park = serve({}, {apiBase: API});
    expect(vi.mocked(park.fetchHoursPage)).not.toHaveBeenCalled();
    const live = byId<LiveData>(await park.getLiveData());
    expect(live.get('426629')).toEqual({id: '426629', status: 'OPERATING', queue: {STANDBY: {waitTime: 60}}});
    expect(live.get('218212')).toEqual({id: '218212', status: 'CLOSED'});
    expect(await park.getSchedules()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('how often the wait feed is asked', () => {
  /** Reads of the feed when live data is asked for at each of these times. */
  const reads = async (park: any, times: string[]) => {
    for (const time of times) {
      at(new Date(`${time}+09:00`));
      await park.getLiveData();
    }
    return vi.mocked(park.fetchWaitingTime).mock.calls.length;
  };

  test('shut: once per half hour, and again when the opening is half an hour off', async () => {
    const park = serve({waitingtime: EARLY});
    expect(await reads(park, ['2026-12-30T05:00:00', '2026-12-30T05:29:00'])).toBe(1);
    expect(await reads(park, ['2026-12-30T05:31:00'])).toBe(2);
    // It opens at 09:30: an answer of 08:45 is not kept past 09:00.
    expect(await reads(park, ['2026-12-30T08:45:00', '2026-12-30T08:59:00'])).toBe(3);
    expect(await reads(park, ['2026-12-30T09:00:01'])).toBe(4);
  });

  test('open: once per minute', async () => {
    const park = serve();
    expect(await reads(park, ['2026-12-30T10:40:00', '2026-12-30T10:40:50'])).toBe(1);
    expect(await reads(park, ['2026-12-30T10:41:01'])).toBe(2);
  });

  test('hours that cannot be read keep the open rate', async () => {
    const park = serve({calendar: new Error('calendar down')});
    expect(await reads(park, ['2026-12-30T22:00:00', '2026-12-30T22:01:01'])).toBe(2);
  });

  test('a day the calendar lists as shut, unless a row is being stamped', () => {
    const schedule = shimaCalendar(JANUARY, TZ);
    const now = new Date('2027-01-20T12:00:00+09:00');
    const row = (stamp: string): PlatinumWaitRow => ({spotId: 1, statusType: 2, waitingTime: 5, waitingTimeUpdatedAt: stamp});
    expect(platinumKeepSeconds([], schedule, now, 60, TZ)).toBe(1800);
    expect(platinumKeepSeconds([row('2027-01-11T06:00:00Z')], schedule, now, 60, TZ)).toBe(1800);
    expect(platinumKeepSeconds([row('2027-01-20T02:50:00Z')], schedule, now, 60, TZ)).toBe(60);
    // February is not in it, so nothing says the park is shut then.
    expect(platinumKeepSeconds([], schedule, new Date('2027-02-03T12:00:00+09:00'), 60, TZ)).toBe(60);
  });

  test('the two parks that share this code keep the open rate day and night', async () => {
    for (const Park of [NagashimaSpaLand, TokyoJoypolis]) {
      const park = new Park({config: {apiBase: API}}) as any;
      park.fetchWaitingTime = vi.fn(async () => ({json: async () => []}) as any);
      at(new Date('2026-12-30T02:00:00+09:00'));
      expect((await park.getWaitFeed()).keepSeconds).toBe(60);
    }
  });
});
