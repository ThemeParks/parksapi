import {describe, test, expect, vi, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import type {LiveData} from '@themeparks/typelib';
import {
  YasIsland,
  YAS_PARKS,
  yasLocation,
  yasMinutes,
  yasParkLiveData,
  yasParkRides,
  yasParkWindow,
  yasRideState,
  yasSchedule,
  yasStatusText,
  yasWaitRows,
  type YasContentRide,
  type YasTiming,
  type YasWaitRow,
} from '../yasisland.js';

/**
 * Yas Island joins three feeds:
 *
 *  - content: every ride on the island, with the park's tenant code and, for
 *    rides that report a queue, a `rideWaitTimeId`;
 *  - wait: per park, a status string and two queue lengths per ride;
 *  - timings: per park, one row per day.
 *
 * The fixtures are trimmed real responses. `wait-placeholder-bilingual.json` is
 * what one park's wait feed returns when it has no real readings: another
 * park's ride names, bilingual statuses, numbers that do not move. It is kept
 * because it is the only place the bilingual and "RIDE OPENS AT" strings occur.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

const CONTENT: YasContentRide[] = fixture('content-rides.json');
const WAIT_FERRARI_WRAPPED = fixture('wait-ferrari-wrapped.json');
const WAIT_PLACEHOLDER = fixture('wait-placeholder-bilingual.json');
const TIMINGS_FERRARI = fixture('timings-ferrari.json');

const TZ = 'Asia/Dubai';
const FERRARI = 'FWB2C';
const WARNER = 'WBWB2C';

/** Content ids used below, by ride. */
const ID = {
  missionFerrari: '3f490ab2c233473dbf0a48f5bc220fcc', // FWB2C, wait id 31
  mantaCoaster: '60fc39c6cef54989a1bfa52caa6b5b28', // SWADB2C, no wait id
  bellItalia: '8a79000487c4456384410903e0b27b77', // FWB2C, wait id 3
  flyingAces: '1ca980a302c6414cab59f1dc5c27c61b', // FWB2C, wait id 5
  speedOfMagic: '1f52566933d84f7d9c4d7e0dd8cb1e97', // FWB2C, wait id 7
  kartingAcademy: '2870375641b043ad960d5be67249f9b0', // FWB2C, wait id 22
  motorMidway: '7254b30009e64675a52040b469a05fe8', // FWB2C, no wait id
  jokerFunhouse: '2f29c3fb903247d8875a50a591e1983b', // WBWB2C, wait id 22
  tomAndJerry: 'b5b04a7ed90b4360b947bd2f2374616a', // WBWB2C, wait id 1
  fastAndFurryous: '0bef8b21ddbe4ff9b8a4436ba852eea1', // WBWB2C, wait id 2
  kryptonite: 'dfb0ed05dc1945ceb3f42a1ce47f88a8', // WBWB2C, no wait id
};

const row = (RideID: string, RideStatus: string, bronze = '15', silver = '5', extra: Partial<YasWaitRow> = {}): YasWaitRow =>
  ({RideID, RideName: 'x', RideStatus, BronzeStatus: bronze, SilverGoldStatus: silver, ...extra});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
describe('yasWaitRows: the wait feed envelope', () => {
  test('reads the rows out of {responseHeader, $rootArray}', () => {
    const rows = yasWaitRows(WAIT_FERRARI_WRAPPED);
    expect(rows).toHaveLength(10);
    expect(rows[0]).toMatchObject({RideID: '3', RideStatus: 'ACTIVE', BronzeStatus: '10'});
  });

  test('reads a bare array, the older shape of the same feed', () => {
    const bare = WAIT_FERRARI_WRAPPED.$rootArray;
    expect(yasWaitRows(bare)).toEqual(bare);
  });

  test('an error body is no rows, not a throw', () => {
    // Served with HTTP 200 for a park whose backend has nothing.
    expect(yasWaitRows({status: 400, error: 'No data available from backend', park: 'X'})).toEqual([]);
    expect(yasWaitRows({
      responseHeader: {status: 'Bad Request', code: '400'},
      error: {message: 'Invalid or missing park paramter'},
    })).toEqual([]);
    expect(yasWaitRows({error: {errorcode: '500', errordescription: 'Something went wrong'}})).toEqual([]);
  });

  test('a non-200 header wins even when rows are present', () => {
    expect(yasWaitRows({responseHeader: {code: '500'}, $rootArray: [row('3', 'ACTIVE')]})).toEqual([]);
  });

  test('junk is no rows', () => {
    expect(yasWaitRows(null)).toEqual([]);
    expect(yasWaitRows('<html>')).toEqual([]);
    expect(yasWaitRows({$rootArray: 'nope'})).toEqual([]);
    expect(yasWaitRows([null, 'x', row('3', 'ACTIVE')])).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe('status strings', () => {
  test('takes the English half of a bilingual status', () => {
    expect(yasStatusText('ACTIVE / متاح')).toBe('ACTIVE');
    expect(yasStatusText('UNAVAILABLE / اللعبة غير متاحة')).toBe('UNAVAILABLE');
    expect(yasStatusText('  active ')).toBe('ACTIVE');
    expect(yasStatusText(null)).toBe('');
  });

  test('every status in the bilingual fixture is recognised', () => {
    for (const r of yasWaitRows(WAIT_PLACEHOLDER)) {
      expect(yasRideState(r.RideStatus).known, String(r.RideStatus)).toBe(true);
    }
  });

  test('maps each known status', () => {
    expect(yasRideState('ACTIVE').state).toBe('OPERATING');
    expect(yasRideState('UNAVAILABLE').state).toBe('DOWN');
    expect(yasRideState('TICKETS AVAILABLE').state).toBe('OPERATING_NO_QUEUE');
    expect(yasRideState('RIDE OPENS AT 10:40 AM / تفتح اللعبة في الساعة 10:40 صباحا').state).toBe('CLOSED');
    expect(yasRideState('CLOSED').state).toBe('CLOSED');
    expect(yasRideState('').state).toBe('CLOSED');
  });

  test('an unknown status is CLOSED and flagged, never OPERATING', () => {
    expect(yasRideState('ACTIVE SOON')).toEqual({state: 'CLOSED', known: false});
    expect(yasRideState('WEATHER DELAY')).toEqual({state: 'CLOSED', known: false});
    expect(yasRideState(undefined)).toEqual({state: 'CLOSED', known: true});
  });
});

// ---------------------------------------------------------------------------
describe('yasMinutes', () => {
  test('parses the string numbers the feed sends', () => {
    expect(yasMinutes('15')).toBe(15);
    expect(yasMinutes('0')).toBe(0);
    expect(yasMinutes(' 5 ')).toBe(5);
    expect(yasMinutes(20)).toBe(20);
  });

  test('an empty or non-numeric value is null, not zero', () => {
    expect(yasMinutes('')).toBeNull();
    expect(yasMinutes(' ')).toBeNull();
    expect(yasMinutes(null)).toBeNull();
    expect(yasMinutes(undefined)).toBeNull();
    expect(yasMinutes('N/A')).toBeNull();
    expect(yasMinutes('-5')).toBeNull();
    expect(yasMinutes(-1)).toBeNull();
    expect(yasMinutes(NaN)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('yasParkRides: the content feed', () => {
  test('keeps only the named park', () => {
    const ferrari = yasParkRides(CONTENT, FERRARI).map((r) => r.appTitle);
    expect(ferrari).toEqual([
      'Mission Ferrari', 'Karting Academy', 'Flying Aces', 'Bell’ Italia', 'Motor Midway Games', 'Speed of Magic',
    ]);
    const warner = yasParkRides(CONTENT, WARNER).map((r) => r.appTitle);
    expect(warner).toEqual([
      'The Joker Funhouse', 'Kryptonite Collider', 'Fast and Furry-ous', 'Tom and Jerry: Swiss Cheese Spin',
    ]);
  });

  test('drops the untitled row the feed carries', () => {
    const untitled = CONTENT.filter((r) => r.tenantInfo === WARNER && r.appTitle == null);
    expect(untitled).toHaveLength(1); // the fixture has it
    expect(yasParkRides(CONTENT, WARNER).some((r) => r.appTitle == null)).toBe(false);
  });

  test('drops inactive rows, non-ride rows and repeats', () => {
    const base = {id: 'a', appTitle: 'A', tenantInfo: FERRARI, active: '1', templateName: 'Ride'};
    expect(yasParkRides([base, {...base}], FERRARI)).toHaveLength(1);
    expect(yasParkRides([{...base, active: '0'}], FERRARI)).toHaveLength(0);
    expect(yasParkRides([{...base, templateName: 'Show'}], FERRARI)).toHaveLength(0);
    expect(yasParkRides([{...base, id: null}], FERRARI)).toHaveLength(0);
    expect(yasParkRides([{...base, appTitle: '   '}], FERRARI)).toHaveLength(0);
  });

  test('the tenant code is matched exactly', () => {
    expect(yasParkRides(CONTENT, 'fwb2c')).toHaveLength(0);
  });
});

describe('yasLocation', () => {
  test('a text value in a coordinate is no location', () => {
    const joker = CONTENT.find((r) => r.id === ID.jokerFunhouse)!;
    expect(joker.longitude).toBe('age'); // real value in the feed
    expect(yasLocation(joker)).toBeUndefined();
  });

  test('accepts a numeric pair on the island, as strings or numbers', () => {
    expect(yasLocation({latitude: '24.4910130', longitude: '54.5993300'})).toEqual({latitude: 24.491013, longitude: 54.59933});
    expect(yasLocation({latitude: 24.48, longitude: 54.6})).toEqual({latitude: 24.48, longitude: 54.6});
  });

  test('rejects empty values and points nowhere near the island', () => {
    expect(yasLocation({latitude: null, longitude: null})).toBeUndefined();
    expect(yasLocation({latitude: '', longitude: ''})).toBeUndefined();
    expect(yasLocation({latitude: 0, longitude: 0})).toBeUndefined();
    // A real row in a sibling feed: test values, nowhere near.
    expect(yasLocation({latitude: '54.878787', longitude: '76.89785'})).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe('yasParkLiveData', () => {
  const ferrariRides = yasParkRides(CONTENT, FERRARI);
  const warnerRides = yasParkRides(CONTENT, WARNER);
  const ferrariRows = yasWaitRows(WAIT_FERRARI_WRAPPED);
  const byId = (live: LiveData[]): Record<string, LiveData> => Object.fromEntries(live.map((l) => [l.id, l]));

  test('publishes both queues for an ACTIVE ride, as numbers', () => {
    const live = byId(yasParkLiveData(ferrariRides, ferrariRows, 'open'));
    expect(live[ID.bellItalia]).toEqual({
      id: ID.bellItalia,
      status: 'OPERATING',
      queue: {STANDBY: {waitTime: 10}, PAID_STANDBY: {waitTime: 5}},
    });
  });

  test('a ride the wait feed does not list gets no entry, not CLOSED', () => {
    // The feed returned 10 of the park's rows; Mission Ferrari (31) and Karting
    // Academy (22) are not among them.
    const live = byId(yasParkLiveData(ferrariRides, ferrariRows, 'open'));
    expect(live[ID.missionFerrari]).toBeUndefined();
    expect(live[ID.kartingAcademy]).toBeUndefined();
    expect(Object.keys(live).sort()).toEqual([ID.bellItalia, ID.flyingAces, ID.speedOfMagic].sort());
  });

  test('a ride with no wait id gets no entry', () => {
    const live = byId(yasParkLiveData(ferrariRides, [row('', 'ACTIVE'), ...ferrariRows], 'open'));
    expect(live[ID.motorMidway]).toBeUndefined();
  });

  test('a wait row with no content ride publishes nothing', () => {
    // Row 4 (Formula Rossa) is in the wait feed and not in the content feed.
    expect(ferrariRows.some((r) => r.RideID === '4')).toBe(true);
    const live = yasParkLiveData(ferrariRides, ferrariRows, 'open');
    expect(live).toHaveLength(3);
  });

  test('wait ids are per park: 22 is a different ride in each', () => {
    const rows = [row('22', 'ACTIVE', '40', '10')];
    const ferrari = byId(yasParkLiveData(ferrariRides, rows, 'open'));
    const warner = byId(yasParkLiveData(warnerRides, rows, 'open'));
    expect(Object.keys(ferrari)).toEqual([ID.kartingAcademy]);
    expect(Object.keys(warner)).toEqual([ID.jokerFunhouse]);
  });

  test('UNAVAILABLE is DOWN and its leftover numbers are not published', () => {
    // Seen for real: UNAVAILABLE with BronzeStatus "15".
    const live = byId(yasParkLiveData(ferrariRides, [row('3', 'UNAVAILABLE', '15', '5')], 'open'));
    expect(live[ID.bellItalia]).toEqual({id: ID.bellItalia, status: 'DOWN'});
  });

  test('"RIDE OPENS AT" is CLOSED with no queue', () => {
    const live = byId(yasParkLiveData(ferrariRides, [row('3', 'RIDE OPENS AT 10:40 AM / x', '17', '20')], 'open'));
    expect(live[ID.bellItalia]).toEqual({id: ID.bellItalia, status: 'CLOSED'});
  });

  test('TICKETS AVAILABLE is OPERATING without its placeholder queue', () => {
    const live = byId(yasParkLiveData(ferrariRides, [row('22', 'TICKETS AVAILABLE', '5', '5')], 'open'));
    expect(live[ID.kartingAcademy]).toEqual({id: ID.kartingAcademy, status: 'OPERATING'});
  });

  test('an unknown status is CLOSED and reported once per call site', () => {
    const seen: string[] = [];
    const live = byId(yasParkLiveData(ferrariRides, [row('3', 'STORM HOLD', '10', '5')], 'open', (s) => seen.push(s)));
    expect(live[ID.bellItalia]).toEqual({id: ID.bellItalia, status: 'CLOSED'});
    expect(seen).toEqual(['STORM HOLD']);
  });

  test('outside the park hours every listed ride is CLOSED, whatever the feed says', () => {
    // The feed has no timestamp and keeps serving ACTIVE with numbers at night.
    const live = yasParkLiveData(ferrariRides, ferrariRows, 'closed');
    expect(live).toHaveLength(3);
    for (const l of live) expect(l).toEqual({id: l.id, status: 'CLOSED'});
  });

  test('ParkClosed "1" closes the ride even inside the hours', () => {
    const rows = [row('1', 'ACTIVE', '30', '10', {ParkClosed: '1'}), row('2', 'ACTIVE', '15', '5', {ParkClosed: '0'})];
    const live = byId(yasParkLiveData(warnerRides, rows, 'open'));
    expect(live[ID.tomAndJerry]).toEqual({id: ID.tomAndJerry, status: 'CLOSED'});
    expect(live[ID.fastAndFurryous].status).toBe('OPERATING');
  });

  test('unknown hours do not close anything', () => {
    const live = byId(yasParkLiveData(ferrariRides, ferrariRows, 'unknown'));
    expect(live[ID.bellItalia].status).toBe('OPERATING');
    expect(live[ID.bellItalia].queue?.STANDBY?.waitTime).toBe(10);
  });

  test('a blank queue value is left out rather than published as 0', () => {
    const live = byId(yasParkLiveData(ferrariRides, [row('3', 'ACTIVE', '', '5'), row('5', 'ACTIVE', '', '')], 'open'));
    expect(live[ID.bellItalia]).toEqual({id: ID.bellItalia, status: 'OPERATING', queue: {PAID_STANDBY: {waitTime: 5}}});
    expect(live[ID.flyingAces]).toEqual({id: ID.flyingAces, status: 'OPERATING'});
  });

  test('a 0 minute queue on an ACTIVE ride is a real 0', () => {
    const live = byId(yasParkLiveData(ferrariRides, [row('3', 'ACTIVE', '0', '0')], 'open'));
    expect(live[ID.bellItalia].queue).toEqual({STANDBY: {waitTime: 0}, PAID_STANDBY: {waitTime: 0}});
  });

  test('no rows is no live data', () => {
    expect(yasParkLiveData(ferrariRides, [], 'open')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('yasSchedule: the timings feed', () => {
  const timings: YasTiming[] = TIMINGS_FERRARI.parkTimingslist.parkTimings;

  test('reads the Z times as park wall-clock time, not UTC', () => {
    expect(timings[0].start).toBe('2026-12-01T10:00:00Z');
    const schedule = yasSchedule(timings, TZ);
    expect(schedule).toHaveLength(7);
    expect(schedule[0]).toEqual({
      date: '2026-12-01',
      type: 'OPERATING',
      openingTime: '2026-12-01T10:00:00+04:00',
      closingTime: '2026-12-01T20:00:00+04:00',
    });
  });

  test('the day is the date written in the row', () => {
    // 23:00 "Z" must stay on its own date: read as UTC it is the next day in Abu Dhabi.
    const [entry] = yasSchedule([{
      start: '2026-12-31T18:00:00Z', end: '2026-12-31T23:00:00Z',
      extendedProps: {isOpeningHours: true, isClosed: false},
    }], TZ);
    expect(entry.date).toBe('2026-12-31');
    expect(entry.closingTime).toBe('2026-12-31T23:00:00+04:00');
  });

  test('skips closed days, rows that are not opening hours and rows with no times', () => {
    const rows: YasTiming[] = [
      {start: '2026-12-01T10:00:00Z', end: '2026-12-01T20:00:00Z', extendedProps: {isOpeningHours: true, isClosed: true}},
      {start: '2026-12-02T10:00:00Z', end: '2026-12-02T20:00:00Z', extendedProps: {isOpeningHours: false, isClosed: false}},
      // Real shape of a day the feed has no hours for.
      {start: null, end: null, extendedProps: {isOpeningHours: false, isClosed: false}},
      {start: '2026-12-03T10:00:00Z', end: null, extendedProps: {isOpeningHours: true, isClosed: false}},
      {start: 'soon', end: 'later', extendedProps: {isOpeningHours: true, isClosed: false}},
      {start: '2026-12-04T10:00:00Z', end: '2026-12-04T20:00:00Z'},
    ];
    expect(yasSchedule(rows, TZ)).toEqual([]);
  });

  test('a close after midnight lands on the next day, either way it is written', () => {
    const props = {isOpeningHours: true, isClosed: false};
    const [sameDate] = yasSchedule([{start: '2026-12-31T10:00:00Z', end: '2026-12-31T01:00:00Z', extendedProps: props}], TZ);
    expect(sameDate).toMatchObject({date: '2026-12-31', closingTime: '2027-01-01T01:00:00+04:00'});
    const [nextDate] = yasSchedule([{start: '2026-12-31T10:00:00Z', end: '2027-01-01T01:00:00Z', extendedProps: props}], TZ);
    expect(nextDate).toMatchObject({date: '2026-12-31', closingTime: '2027-01-01T01:00:00+04:00'});
  });

  test('a close equal to the open is dropped', () => {
    const props = {isOpeningHours: true, isClosed: false};
    expect(yasSchedule([{start: '2026-12-31T10:00:00Z', end: '2026-12-31T10:00:00Z', extendedProps: props}], TZ)).toEqual([]);
  });

  test('a repeated row is published once', () => {
    expect(yasSchedule([timings[0], timings[0]], TZ)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe('yasParkWindow', () => {
  const schedule = yasSchedule(TIMINGS_FERRARI.parkTimingslist.parkTimings, TZ);
  // 2026-12-04 is 10:00 to 20:00 in Abu Dhabi, which is 06:00Z to 16:00Z.
  const at = (iso: string) => yasParkWindow(schedule, new Date(iso), TZ, 30);

  test('open during the hours', () => {
    expect(at('2026-12-04T06:00:00Z')).toBe('open');
    expect(at('2026-12-04T12:00:00Z')).toBe('open');
    expect(at('2026-12-04T16:00:00Z')).toBe('open');
  });

  test('opens the lead time early and no earlier', () => {
    expect(at('2026-12-04T05:30:00Z')).toBe('open');
    expect(at('2026-12-04T05:29:00Z')).toBe('closed');
    expect(yasParkWindow(schedule, new Date('2026-12-04T05:30:00Z'), TZ, 0)).toBe('closed');
  });

  test('closed after the close', () => {
    expect(at('2026-12-04T16:01:00Z')).toBe('closed');
  });

  test('the day is the park day, not the UTC day', () => {
    // 21:00Z on the 4th is 01:00 on the 5th in Abu Dhabi: closed, and "today"
    // is the 5th, which the fixture covers.
    expect(at('2026-12-04T21:00:00Z')).toBe('closed');
    // 21:00Z on the 7th is 01:00 on the 8th, a day the fixture does not cover.
    // Read as the UTC day (the 7th) this would wrongly say closed.
    expect(at('2026-12-07T21:00:00Z')).toBe('unknown');
  });

  test('a day with no entry is unknown, not closed', () => {
    expect(at('2026-12-20T12:00:00Z')).toBe('unknown');
    expect(yasParkWindow([], new Date('2026-12-04T12:00:00Z'), TZ, 30)).toBe('unknown');
  });

  test('a close after midnight keeps the park open into the next day', () => {
    const late = yasSchedule([{
      start: '2026-12-31T10:00:00Z', end: '2027-01-01T01:00:00Z',
      extendedProps: {isOpeningHours: true, isClosed: false},
    }], TZ);
    // 00:30 on 1 January in Abu Dhabi. There is no entry for the 1st, so only
    // yesterday's entry can answer.
    expect(yasParkWindow(late, new Date('2026-12-31T20:30:00Z'), TZ, 30)).toBe('open');
    expect(yasParkWindow(late, new Date('2026-12-31T21:30:00Z'), TZ, 30)).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
describe('YasIsland destination', () => {
  function mocked(opts: {waitFails?: boolean; timingsFail?: boolean} = {}) {
    const dest = new YasIsland();
    dest.getRides = async () => CONTENT;
    dest.getShows = async () => [];
    dest.getCharacters = async () => [];
    dest.getWaitRows = async (tenant: string) => {
      if (opts.waitFails) throw new Error('upstream down');
      return tenant === FERRARI ? yasWaitRows(WAIT_FERRARI_WRAPPED) : [];
    };
    dest.getSchedule = async (tenant: string) => {
      if (opts.timingsFail) throw new Error('upstream down');
      return tenant === FERRARI ? yasSchedule(TIMINGS_FERRARI.parkTimingslist.parkTimings, TZ) : [];
    };
    return dest;
  }

  const pin = (iso: string) => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(iso));
  };

  test('has no URL or key in source', () => {
    const dest = new YasIsland({config: {}} as any);
    expect(dest.apiBase).toBe('');
    expect(dest.contentKey).toBe('');
    expect(dest.waitKey).toBe('');
  });

  test('one destination, a park per tenant, rides under their own park', async () => {
    const dest = mocked();
    expect((await dest.getDestinations()).map((d) => d.id)).toEqual(['yasisland']);

    const entities = await dest.getEntities();
    const parks = entities.filter((e) => e.entityType === 'PARK');
    expect(parks.map((p) => p.id)).toEqual(YAS_PARKS.map((p) => p.id));
    expect(parks.map((p) => p.id)).toEqual(['ferrariworldabudhabi', 'warnerbrosworldabudhabi', 'seaworldabudhabi']);

    // Six Ferrari World rows, four Warner Bros. World rows and SeaWorld's one in this fixture.
    const rides = entities.filter((e) => e.entityType === 'ATTRACTION');
    expect(rides).toHaveLength(11);
    const parentOf = Object.fromEntries(rides.map((r) => [r.id, r.parentId]));
    expect(parentOf[ID.missionFerrari]).toBe('ferrariworldabudhabi');
    expect(parentOf[ID.jokerFunhouse]).toBe('warnerbrosworldabudhabi');
    expect(parentOf[ID.mantaCoaster]).toBe('seaworldabudhabi');
    // Rides of parks this destination does not publish stay out.
    expect(rides.some((r) => r.name === 'Liwa Loop')).toBe(false);
    for (const e of entities) {
      expect(e.timezone).toBe(TZ);
      expect(typeof e.id).toBe('string');
    }
  });

  test('ride ids are the content ids, with or without a wait id', async () => {
    const ids = (await mocked().getEntities()).filter((e) => e.entityType === 'ATTRACTION').map((e) => e.id);
    expect(ids).toContain(ID.kryptonite); // no wait id
    expect(ids).toContain(ID.bellItalia); // wait id 3
  });

  test('height tags come through in centimetres', async () => {
    const entities = await mocked().getEntities();
    const mission = entities.find((e) => e.id === ID.missionFerrari)!;
    const tags = (mission.tags ?? []).map((t: any) => [t.tag ?? t.type, t.value]);
    expect(tags).toEqual([
      ['MINIMUM_HEIGHT', {height: 130, unit: 'cm'}],
      ['MAXIMUM_HEIGHT', {height: 196, unit: 'cm'}],
    ]);
  });

  test('live data inside the hours: waits for listed rides only', async () => {
    pin('2026-12-04T12:00:00Z'); // 16:00 in Abu Dhabi
    const live = await mocked().getLiveData();
    expect(live.map((l) => l.id).sort()).toEqual([ID.bellItalia, ID.flyingAces, ID.speedOfMagic].sort());
    const bell = live.find((l) => l.id === ID.bellItalia)!;
    expect(bell.status).toBe('OPERATING');
    expect(bell.queue?.STANDBY?.waitTime).toBe(10);
    expect(bell.queue?.PAID_STANDBY?.waitTime).toBe(5);
  });

  test('live data after the close: the same rows read CLOSED', async () => {
    pin('2026-12-04T18:41:00Z'); // 22:41 in Abu Dhabi, park shut at 20:00
    const live = await mocked().getLiveData();
    expect(live).toHaveLength(3);
    for (const l of live) {
      expect(l.status).toBe('CLOSED');
      expect(l.queue).toBeUndefined();
    }
  });

  test('a failed timings fetch does not close the park', async () => {
    pin('2026-12-04T18:41:00Z');
    const live = await mocked({timingsFail: true}).getLiveData();
    expect(live.find((l) => l.id === ID.bellItalia)?.status).toBe('OPERATING');
  });

  test('every wait fetch failing fails the live data rather than publishing nothing as fact', async () => {
    pin('2026-12-04T12:00:00Z');
    await expect(mocked({waitFails: true}).getLiveData()).rejects.toThrow();
  });

  test('a park with no wait id to join is not asked, and does not count as a failure', async () => {
    pin('2026-12-04T12:00:00Z');
    const dest = mocked();
    const asked: string[] = [];
    dest.getWaitRows = async (tenant: string) => {
      asked.push(tenant);
      return tenant === FERRARI ? yasWaitRows(WAIT_FERRARI_WRAPPED) : [];
    };
    const live = await dest.getLiveData();
    expect(live.map((l) => l.id)).toContain(ID.bellItalia);
    expect(asked.sort()).toEqual([FERRARI, WARNER].sort());
  });

  test('one park failing leaves the other park published', async () => {
    pin('2026-12-04T12:00:00Z');
    const dest = mocked();
    dest.getWaitRows = async (tenant: string) => {
      if (tenant === WARNER) throw new Error('upstream down');
      return yasWaitRows(WAIT_FERRARI_WRAPPED);
    };
    const live = await dest.getLiveData();
    expect(live.map((l) => l.id).sort()).toEqual([ID.bellItalia, ID.flyingAces, ID.speedOfMagic].sort());
  });

  test('schedules are published per park', async () => {
    pin('2026-12-04T12:00:00Z');
    const schedules = await mocked().getSchedules();
    expect(schedules.map((s) => s.id)).toEqual(['ferrariworldabudhabi', 'warnerbrosworldabudhabi', 'seaworldabudhabi']);
    expect(schedules[0].schedule).toHaveLength(7);
    expect(schedules[0].schedule[3]).toEqual({
      date: '2026-12-04',
      type: 'OPERATING',
      openingTime: '2026-12-04T10:00:00+04:00',
      closingTime: '2026-12-04T20:00:00+04:00',
    });
  });

  test('the timings request window starts from the park day, not the UTC day', async () => {
    // 21:00Z on the 4th is already the 5th in Abu Dhabi.
    pin('2026-12-04T21:00:00Z');
    const dest = mocked();
    const calls: string[][] = [];
    dest.getSchedule = async (tenant: string, from: string, to: string) => {
      calls.push([tenant, from, to]);
      return [];
    };
    await dest.getSchedules();
    expect(calls[0]).toEqual([FERRARI, '2026-12-04', '2027-03-05']);
    expect(calls[1][0]).toBe(WARNER);
  });
});
