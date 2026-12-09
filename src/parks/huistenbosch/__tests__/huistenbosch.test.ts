import {describe, test, expect, vi, afterEach, afterAll} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {AttractionTypeEnum, type LiveData} from '@themeparks/typelib';
import {setHttpTransport, stopHttpQueue} from '../../../http.js';
import {
  HuisTenBosch,
  HUISTENBOSCH_LOCATION,
  HUISTENBOSCH_PARK_ID,
  hbAttractions,
  hbAttractionType,
  hbCalendarDays,
  hbData,
  hbFacilities,
  hbFacilityLiveData,
  hbFacilitySchedules,
  hbFeedDay,
  hbFeedDays,
  hbFeedDescribes,
  hbLiveData,
  hbLocation,
  hbMinutes,
  hbNames,
  hbParkSchedule,
  type HbFacility,
} from '../huistenbosch.js';

/**
 * The official app is a shell around a web app. Two JSON calls carry everything:
 *
 *  - `init`: every facility, and the opening hours of today and tomorrow;
 *  - `wait_time`: the attractions that have a live status, refreshed every minute.
 *
 * The opening hours further ahead are a calendar file on the park's website.
 *
 * The fixtures are trimmed real responses. The app feed was recorded twice:
 *
 *  - `*-park-shut.json`  2026-12-06 21:03 in the park, an hour after close;
 *  - `*-park-open.json`  2026-12-07 18:02 in the park, with rides running.
 *
 * The park is on Japan time, nine hours ahead of UTC.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

const INIT = fixture('init-park-shut.json');
const WAIT_SHUT = fixture('wait-time-park-shut.json');
const WAIT_OPEN = fixture('wait-time-park-open.json');
const CALENDAR = fixture('calendar.json');
const OPEN_DAYS = fixture('feed-days-park-open.json');

const TZ = 'Asia/Tokyo';
const ALL = (): HbFacility[] => hbFacilities(INIT.data);
const facility = (id: number): HbFacility => ALL().find((f) => f.id === id)!;
const shutRow = (id: number): HbFacility => WAIT_SHUT.data.facilities.find((f: HbFacility) => f.id === id)!;
const openRow = (id: number): HbFacility => WAIT_OPEN.data.facilities.find((f: HbFacility) => f.id === id)!;

/** Today's park hours, as `hbFeedDay` hands them to the live data. */
const PARK_TODAY = {open: '10:00', close: '21:00'};
/** 21:03 on 2026-12-06 in the park. */
const SHUT = new Date('2026-12-06T12:03:00Z');
/** 18:02 on 2026-12-07 in the park, the moment the open feed was recorded. */
const OPEN = new Date('2026-12-07T09:02:34Z');
/** Noon on 2026-12-06 in the park. */
const NOON = new Date('2026-12-06T03:00:00Z');

/** A status row as the wait feed writes one. The park's own defaults fill the rest. */
const row = (id: number, wait: string | number | null, extra: Partial<HbFacility> = {}): HbFacility => ({
  id, kind: 1, type: 'regular', hour_open: '10:00', hour_close: '20:00',
  is_close: false, is_wait: true, wait_time: wait, wait_name: '', ...extra,
});

const statusOf = (rows: LiveData[], id: number) => rows.find((r) => r.id === String(id))?.status;
const countStatus = (rows: LiveData[], status: string) => rows.filter((r) => r.status === status).length;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setHttpTransport(null);
});

afterAll(() => {
  stopHttpQueue();
});

// ---------------------------------------------------------------------------
describe('hbData: the response envelope', () => {
  test('returns the data of a successful call', () => {
    expect(hbData(INIT)).toBe(INIT.data);
    expect(hbData(WAIT_OPEN)).toBe(WAIT_OPEN.data);
  });

  test('a status other than 1 is an error, not an empty answer', () => {
    expect(() => hbData({status_code: 0, message: 'maintaining', data: {facilities: []}})).toThrow(/status_code/);
    // An error page served with HTTP 200 must not read as "nothing is open".
    expect(() => hbData('<html>')).toThrow();
  });

  test('junk is an error', () => {
    for (const junk of [null, undefined, 42, 'x', [], {data: {}}, {status_code: 1, data: null}]) {
      expect(() => hbData(junk)).toThrow();
    }
  });
});

// ---------------------------------------------------------------------------
describe('hbFeedDays: the two days the app feed describes', () => {
  test('reads today and tomorrow with their hours and last entry', () => {
    expect(hbFeedDays(INIT.data)).toEqual([
      {date: '2026-12-06', open: '10:00', close: '21:00', last: '20:00'},
      {date: '2026-12-07', open: '10:00', close: '21:00', last: '20:00'},
    ]);
  });

  test('an hour that cannot be read is kept as it stands, so that it can be reported', () => {
    // Dropped here, the day would look closed, and nothing would say so.
    expect(hbFeedDays({calendars: [{date: '2026-12-07', open: '10:00', close: '夜まで'}]}))
      .toEqual([{date: '2026-12-07', open: '10:00', close: '夜まで', last: null}]);
    expect(hbFeedDays({calendars: [{date: '2026-12-07', open: '10:00'}]}))
      .toEqual([{date: '2026-12-07', open: '10:00', close: null, last: null}]);
  });

  test('no calendars is an empty list', () => {
    expect(hbFeedDays({})).toEqual([]);
    expect(hbFeedDays(null)).toEqual([]);
    expect(hbFeedDays({calendars: 'x'})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('hbFeedDay: what the feed says about one day', () => {
  test('a day the feed names is answered wherever it appears', () => {
    // Its hours carry their own date, so tomorrow's are tomorrow's however
    // recently the feed was cached.
    expect(hbFeedDay(hbFeedDays(INIT.data), '2026-12-06')).toEqual({open: '10:00', close: '21:00'});
    expect(hbFeedDay(hbFeedDays(INIT.data), '2026-12-07')).toEqual({open: '10:00', close: '21:00'});
    expect(hbFeedDay(OPEN_DAYS, '2026-12-07')).toEqual({open: '10:00', close: '21:00'});
  });

  test('a day named without hours is a closed day', () => {
    expect(hbFeedDay([{date: '2027-01-12', open: null, close: null, last: null}], '2027-01-12')).toBe('closed');
  });

  test('a day the feed does not name, or cannot read, is nothing', () => {
    expect(hbFeedDay(hbFeedDays(INIT.data), '2026-12-08')).toBeNull();
    expect(hbFeedDay(OPEN_DAYS, '2026-12-09')).toBeNull();
    expect(hbFeedDay([], '2026-12-06')).toBeNull();
    expect(hbFeedDay([{date: '2026-12-06', open: 'ten', close: 'nine', last: null}], '2026-12-06')).toBeNull();
    // Half a day cannot be read either way: it is not open, and not shut.
    expect(hbFeedDay([{date: '2026-12-06', open: '10:00', close: null, last: null}], '2026-12-06')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('hbFeedDescribes: whether the feed\'s hours belong to that day', () => {
  test('only when the day asked for is the feed\'s first day', () => {
    expect(hbFeedDescribes(hbFeedDays(INIT.data), '2026-12-06')).toBe(true);
    expect(hbFeedDescribes(OPEN_DAYS, '2026-12-07')).toBe(true);
  });

  test('yesterday\'s feed names today only as its second day, and is not believed', () => {
    // 00:30 in the park: the feed is under an hour old and still lists yesterday
    // first. A facility's hours belong to the day the feed describes, which is
    // yesterday, so they cannot stand for today.
    expect(hbFeedDescribes(hbFeedDays(INIT.data), '2026-12-07')).toBe(false);
    expect(hbFeedDescribes(OPEN_DAYS, '2026-12-08')).toBe(false);
    expect(hbFeedDescribes([], '2026-12-07')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('hbAttractions: which rows are attractions', () => {
  test('takes the park\'s own attraction rows, less its transport', () => {
    expect(ALL().filter((f) => f.kind === 1)).toHaveLength(46);
    expect(hbAttractions(ALL())).toHaveLength(37);
  });

  test('leaves out the transport that reports no status', () => {
    // Six park bus stops, two rental-cycle desks and the resort ship.
    const ids = hbAttractions(ALL()).map((f) => f.id);
    for (const id of [706, 712, 708, 713, 709, 178, 183, 314, 801]) {
      expect(ids).not.toContain(id);
    }
  });

  test('keeps the boats, which report their next departure', () => {
    const ids = hbAttractions(ALL()).map((f) => f.id);
    for (const id of [174, 204, 315, 705, 790]) expect(ids).toContain(id);
  });

  test('leaves out shops, restaurants and the onsen', () => {
    expect([...new Set(hbAttractions(ALL()).map((f) => f.kind))]).toEqual([1]);
    expect(hbAttractions(ALL()).map((f) => f.id)).not.toContain(456);
  });

  test('a row with no name or no id is dropped, and an id is used once', () => {
    const base = {kind: 1, genre: 'ライド', is_wait: true};
    const out = hbAttractions([
      {...base, id: 7, name: 'Seven'},
      {...base, id: 7, name: 'Seven again'},
      {...base, id: 8, name: ''},
      {...base, id: null, name: 'No id'},
      {...base, name: 'No id either'},
    ] as HbFacility[]);
    expect(out.map((f) => f.name)).toEqual(['Seven']);
  });

  test('the output is in id order, whatever order the feed uses', () => {
    const ids = hbAttractions(ALL()).map((f) => Number(f.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  test('junk is no attractions', () => {
    expect(hbAttractions(null as unknown as HbFacility[])).toEqual([]);
    expect(hbAttractions(['x', null] as unknown as HbFacility[])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('hbNames, hbLocation, hbAttractionType', () => {
  test('carries each language the feed fills in', () => {
    expect(hbNames(facility(110))).toEqual({
      en: 'Space Fantasia',
      ja: '宇宙のファンタジア',
      ko: '우주의 판타지아',
      zh: '宇宙幻想城',
    });
  });

  test('a ride with no translation is Japanese only', () => {
    expect(hbNames(facility(866))).toEqual({ja: 'エヴァンゲリオン・ザ・ライド - 8K -'});
  });

  test('an empty translation is not a language', () => {
    expect(hbNames({id: 1, name: '公園', name_en: '  ', name_ko: '', name_zh_chs: null} as HbFacility))
      .toEqual({ja: '公園'});
  });

  test('coordinates arrive as strings and are published as numbers', () => {
    expect(hbLocation(facility(866))).toEqual({latitude: 33.086287, longitude: 129.790216});
    expect(hbLocation({id: 1, lat: 33.1, lng: 129.8} as HbFacility)).toEqual({latitude: 33.1, longitude: 129.8});
  });

  test('a missing or far-away coordinate is no location', () => {
    expect(hbLocation({id: 1, lat: '', lng: '129.79'} as HbFacility)).toBeUndefined();
    expect(hbLocation({id: 1, lat: null, lng: null} as HbFacility)).toBeUndefined();
    // Empty strings would otherwise read as 0,0.
    expect(hbLocation({id: 1, lat: '', lng: ''} as HbFacility)).toBeUndefined();
    expect(hbLocation({id: 1, lat: 'x', lng: 'y'} as HbFacility)).toBeUndefined();
    expect(hbLocation({id: 1, lat: 35.6249, lng: 139.5172} as HbFacility)).toBeUndefined();
  });

  test('the park\'s genre decides the attraction type', () => {
    expect(hbAttractionType('ライド')).toBe(AttractionTypeEnum.RIDE);
    expect(hbAttractionType('乗り物／周遊')).toBe(AttractionTypeEnum.TRANSPORT);
    expect(hbAttractionType('ミュージアム')).toBe(AttractionTypeEnum.OTHER);
    expect(hbAttractionType('体験型／ウォークスルー')).toBe(AttractionTypeEnum.OTHER);
    expect(hbAttractionType(null)).toBe(AttractionTypeEnum.OTHER);
    expect(hbAttractionType('something new')).toBe(AttractionTypeEnum.OTHER);
  });
});

// ---------------------------------------------------------------------------
describe('hbMinutes: a queue length', () => {
  test('a number, or digits sent as text', () => {
    expect(hbMinutes(30)).toBe(30);
    expect(hbMinutes('30')).toBe(30);
    expect(hbMinutes(' 30 ')).toBe(30);
    expect(hbMinutes(0)).toBe(0);
    expect(hbMinutes('0')).toBe(0);
  });

  test('anything else is no number', () => {
    for (const notANumber of ['', '  ', null, undefined, '営業時間外', '30分', '-5', '1e3', NaN, Infinity]) {
      expect(hbMinutes(notANumber)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
describe('hbFacilityLiveData: one status row', () => {
  test('a running ride: minutes sent as text, published as a standby queue', () => {
    expect(hbFacilityLiveData(openRow(782), OPEN, TZ, PARK_TODAY)).toEqual({
      id: '782', status: 'OPERATING', queue: {STANDBY: {waitTime: 30}},
    });
    expect(hbFacilityLiveData(openRow(125), OPEN, TZ, PARK_TODAY)?.queue?.STANDBY?.waitTime).toBe(5);
  });

  test('suspended for the moment is DOWN', () => {
    expect(hbFacilityLiveData(openRow(866), OPEN, TZ, PARK_TODAY)).toEqual({id: '866', status: 'DOWN'} as LiveData);
  });

  test('suspended for the day is DOWN', () => {
    expect(hbFacilityLiveData(openRow(705), OPEN, TZ, PARK_TODAY)?.status).toBe('DOWN');
  });

  test('under maintenance is DOWN', () => {
    expect(hbFacilityLiveData(openRow(200), OPEN, TZ, PARK_TODAY)).toEqual({id: '200', status: 'DOWN'} as LiveData);
  });

  test('a ride whose own day has ended is CLOSED while the park is open', () => {
    // 18:02: this ride closes at 18:00, the park at 21:00.
    expect(hbFacilityLiveData(openRow(266), OPEN, TZ, PARK_TODAY)).toEqual({id: '266', status: 'CLOSED'} as LiveData);
  });

  test('outside the park\'s hours is CLOSED', () => {
    expect(hbFacilityLiveData(shutRow(866), SHUT, TZ, null)).toEqual({id: '866', status: 'CLOSED'} as LiveData);
  });

  test('reception closed is CLOSED', () => {
    expect(hbFacilityLiveData(shutRow(117), SHUT, TZ, null)).toEqual({id: '117', status: 'CLOSED'} as LiveData);
  });

  test('a boat publishes its next departure as running, with no queue', () => {
    expect(hbFacilityLiveData(openRow(790), OPEN, TZ, PARK_TODAY)).toEqual({id: '790', status: 'OPERATING'} as LiveData);
  });

  test('a boat outside its sailing hours is CLOSED', () => {
    // 21:03 on the 6th, and 12:00 on the 7th: this boat sails 12:10 to 19:40.
    expect(hbFacilityLiveData(shutRow(790), SHUT, TZ, null)?.status).toBe('CLOSED');
    expect(hbFacilityLiveData(openRow(790), new Date('2026-12-07T03:00:00Z'), TZ, PARK_TODAY)?.status).toBe('CLOSED');
    expect(hbFacilityLiveData(openRow(790), new Date('2026-12-07T03:10:00Z'), TZ, PARK_TODAY)?.status).toBe('OPERATING');
  });

  test('a queue is published even outside the published hours', () => {
    // A ride reporting a queue is believed over any calendar: private hires and
    // unlisted evenings exist. 22:00 in the park.
    const late = new Date('2026-12-06T13:00:00Z');
    expect(hbFacilityLiveData(row(1, '45'), late, TZ, null)?.queue?.STANDBY?.waitTime).toBe(45);
    expect(hbFacilityLiveData(row(1, 45), late, TZ, null)?.queue?.STANDBY?.waitTime).toBe(45);
  });

  test('the label alone can carry the minutes', () => {
    expect(hbFacilityLiveData(row(1, null, {wait_name: '25分'}), NOON, TZ, PARK_TODAY)?.queue?.STANDBY?.waitTime).toBe(25);
  });

  test('a suspended label wins over a queue length left beside it', () => {
    expect(hbFacilityLiveData(row(4, '20', {wait_name: '一時見合わせ'}), NOON, TZ, PARK_TODAY)?.status).toBe('DOWN');
  });

  test('a closed flag with a queue length beside it is CLOSED', () => {
    expect(hbFacilityLiveData(row(5, '20', {is_close: true}), NOON, TZ, PARK_TODAY)?.status).toBe('CLOSED');
  });

  test('zero is "no queue" inside the ride\'s hours and nothing after them', () => {
    // Not seen in a recording: every running ride had a queue. The app prints
    // zero as "none", and only while the ride is open.
    const noQueue = row(2, 0);
    expect(hbFacilityLiveData(noQueue, NOON, TZ, PARK_TODAY)).toEqual({
      id: '2', status: 'OPERATING', queue: {STANDBY: {waitTime: 0}},
    });
    expect(hbFacilityLiveData(row(2, '0', {wait_name: '0分'}), NOON, TZ, PARK_TODAY)?.queue?.STANDBY?.waitTime).toBe(0);
    // 21:30 and 09:30 in the park.
    expect(hbFacilityLiveData(noQueue, new Date('2026-12-06T12:30:00Z'), TZ, PARK_TODAY)?.status).toBe('CLOSED');
    expect(hbFacilityLiveData(noQueue, new Date('2026-12-06T00:30:00Z'), TZ, PARK_TODAY)?.status).toBe('CLOSED');
  });

  test('zero with no ride hours borrows the park\'s hours', () => {
    const noHours = row(3, 0, {hour_open: null, hour_close: null});
    expect(hbFacilityLiveData(noHours, new Date('2026-12-06T11:00:00Z'), TZ, PARK_TODAY)?.status).toBe('OPERATING');
    expect(hbFacilityLiveData(noHours, new Date('2026-12-06T12:30:00Z'), TZ, PARK_TODAY)?.status).toBe('CLOSED');
  });

  test('zero with no hours anywhere is not held back by a missing calendar', () => {
    const noHours = row(3, 0, {hour_open: null, hour_close: null});
    expect(hbFacilityLiveData(noHours, new Date('2026-12-06T12:30:00Z'), TZ, null)).toMatchObject({status: 'OPERATING'});
  });

  test('in operation, the word a boat uses, is OPERATING', () => {
    // Named in the app's own page. Not seen in a recording.
    expect(hbFacilityLiveData(row(6, '運営中', {wait_name: '運営中'}), NOON, TZ, PARK_TODAY)?.status).toBe('OPERATING');
  });

  test('a status word that is not known is CLOSED, and is reported', () => {
    const unknown = vi.fn();
    expect(hbFacilityLiveData(row(7, '準備中', {wait_name: '準備中'}), NOON, TZ, PARK_TODAY, unknown))
      .toEqual({id: '7', status: 'CLOSED'} as LiveData);
    expect(unknown).toHaveBeenCalledExactlyOnceWith('準備中');
  });

  test('a row with no status at all gives no reading', () => {
    expect(hbFacilityLiveData(row(8, null, {wait_name: null}), NOON, TZ, PARK_TODAY)).toBeNull();
    // The feed marks rows that have no wait display.
    expect(hbFacilityLiveData(row(9, '20', {is_wait: false}), NOON, TZ, PARK_TODAY)).toBeNull();
  });

  test('a status word is read before the number beside it', () => {
    // Every status word that is not a queue arrives with a zero beside it.
    const unknown = vi.fn();
    expect(hbFacilityLiveData(row(7, 0, {wait_name: '準備中'}), NOON, TZ, PARK_TODAY, unknown))
      .toEqual({id: '7', status: 'CLOSED'} as LiveData);
    expect(hbFacilityLiveData(row(7, 0, {wait_name: '準備中', is_close: true}), NOON, TZ, PARK_TODAY, unknown))
      .toEqual({id: '7', status: 'CLOSED'} as LiveData);
    expect(hbFacilityLiveData(row(7, '20', {wait_name: '準備中'}), NOON, TZ, PARK_TODAY, unknown))
      .toEqual({id: '7', status: 'CLOSED'} as LiveData);
    expect(unknown).toHaveBeenCalledTimes(3);
  });

  test('a boat is never given a queue, whatever number sits beside its departure', () => {
    expect(hbFacilityLiveData(row(6, 0, {wait_name: '次回出港: 18:10'}), NOON, TZ, PARK_TODAY))
      .toEqual({id: '6', status: 'OPERATING'} as LiveData);
    expect(hbFacilityLiveData(row(6, 0, {wait_name: '運営中'}), NOON, TZ, PARK_TODAY))
      .toEqual({id: '6', status: 'OPERATING'} as LiveData);
    const afterMidnight = new Date('2026-12-06T15:30:00Z'); // 00:30, the feed says the park is shut
    expect(hbFacilityLiveData(row(6, 0, {wait_name: '次回出港: 10:15', hour_open: null, hour_close: null}), afterMidnight, TZ, 'closed'))
      .toEqual({id: '6', status: 'CLOSED'} as LiveData);
  });

  test('hours that run past midnight reach into the next morning', () => {
    // New Year's Eve runs 10:00 to 26:00, which is two in the morning.
    const eve = row(12, 0, {hour_open: '10:00', hour_close: '26:00'});
    const evening = {open: '10:00', close: '26:00'};
    const halfPastMidnight = new Date('2026-12-31T15:30:00Z'); // 00:30 on 1 January in the park
    const halfPastTwo = new Date('2026-12-31T17:30:00Z');      // 02:30 on 1 January in the park
    expect(hbFacilityLiveData(eve, halfPastMidnight, TZ, null)?.status).toBe('OPERATING');
    expect(hbFacilityLiveData(eve, halfPastTwo, TZ, null)?.status).toBe('CLOSED');
    // The same hours as the park's, for a ride with none of its own.
    const noHours = row(13, 0, {hour_open: null, hour_close: null});
    expect(hbFacilityLiveData(noHours, halfPastMidnight, TZ, evening)?.status).toBe('OPERATING');
    expect(hbFacilityLiveData(noHours, halfPastTwo, TZ, evening)?.status).toBe('CLOSED');
    // A boat on the same night.
    const nightBoat = row(14, 0, {wait_name: '次回出港: 01:10', hour_open: '12:00', hour_close: '26:00'});
    expect(hbFacilityLiveData(nightBoat, halfPastMidnight, TZ, null)?.status).toBe('OPERATING');
    expect(hbFacilityLiveData(nightBoat, halfPastTwo, TZ, null)?.status).toBe('CLOSED');
  });

  test('on a day the feed says the park is shut, zero is not a queue', () => {
    const noHours = row(3, 0, {hour_open: null, hour_close: null});
    expect(hbFacilityLiveData(noHours, NOON, TZ, 'closed')).toEqual({id: '3', status: 'CLOSED'} as LiveData);
  });
});

// ---------------------------------------------------------------------------
describe('hbLiveData: the whole feed', () => {
  const attractions = hbAttractions(hbFacilities(INIT.data));

  test('with the park open: 12 queues, 3 boats running, 9 not running, 1 closed', () => {
    const live = hbLiveData(attractions, WAIT_OPEN.data.facilities, OPEN, TZ, PARK_TODAY);
    expect(live).toHaveLength(25);
    expect(countStatus(live, 'OPERATING')).toBe(15);
    expect(countStatus(live, 'DOWN')).toBe(9);
    expect(countStatus(live, 'CLOSED')).toBe(1);
    expect(live.filter((l) => l.queue?.STANDBY).map((l) => l.queue!.STANDBY!.waitTime).sort((a, b) => a! - b!))
      .toEqual([5, 5, 5, 5, 10, 10, 10, 10, 15, 20, 30, 40]);
    expect(statusOf(live, 790)).toBe('OPERATING');
  });

  test('after close: the same 25 rows read CLOSED, except the three suspended for the day', () => {
    const live = hbLiveData(attractions, WAIT_SHUT.data.facilities, SHUT, TZ, null);
    expect(live).toHaveLength(25);
    expect(countStatus(live, 'CLOSED')).toBe(22);
    expect(countStatus(live, 'DOWN')).toBe(3);
    for (const l of live) expect(l.queue).toBeUndefined();
  });

  test('an attraction the feed does not list gets no entry, never CLOSED', () => {
    const ids = hbLiveData(attractions, WAIT_OPEN.data.facilities, OPEN, TZ, PARK_TODAY).map((l) => l.id);
    expect(ids).not.toContain('160'); // a museum
    expect(ids).not.toContain('899');
    expect(ids).toHaveLength(25);
  });

  test('rows that are not attractions give no entry', () => {
    const ids = hbLiveData(attractions, WAIT_OPEN.data.facilities, OPEN, TZ, PARK_TODAY).map((l) => l.id);
    expect(ids).not.toContain('58'); // a restaurant
    expect(ids).not.toContain('456'); // the onsen
  });

  test('a repeated row is read once, the first one winning', () => {
    expect(hbLiveData([row(11, '20', {name: 'Eleven'})], [row(11, '20'), row(11, '50')], NOON, TZ, PARK_TODAY)).toEqual([
      {id: '11', status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}},
    ]);
  });

  test('every row with an unknown status word is reported', () => {
    const unknown = vi.fn();
    hbLiveData(attractions, [row(110, '準備中', {wait_name: '準備中'}), row(125, '準備中', {wait_name: '準備中'})], NOON, TZ, PARK_TODAY, unknown);
    expect(unknown).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
describe('hbCalendarDays: the calendar file on the website', () => {
  test('reads every day of every month, closed days included, in date order', () => {
    const days = hbCalendarDays(CALENDAR);
    expect(days).toHaveLength(15);
    expect(days[0]).toEqual({date: '2026-11-13', open: '10:00', close: '21:00', last: '20:00'});
    expect(days.find((d) => d.date === '2027-01-12')).toEqual({date: '2027-01-12', open: null, close: null, last: null});
    expect(days.find((d) => d.date === '2026-12-04')).toMatchObject({open: '10:00', close: '21:00'});
    expect(days.map((d) => d.date)).toEqual([...days.map((d) => d.date)].sort());
  });

  test('an hour that cannot be read is kept as it stands, so that it can be reported', () => {
    expect(hbCalendarDays({202612: {dates: {7: {open_hour: '10:00', close_hour: '夜まで'}}}}))
      .toEqual([{date: '2026-12-07', open: '10:00', close: '夜まで', last: null}]);
  });

  test('junk is no days', () => {
    for (const junk of [null, 'x', [], {}, {202612: null}, {202612: {dates: []}}, {202612: {dates: {x: {}}}}]) {
      expect(hbCalendarDays(junk)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
describe('hbParkSchedule: the park\'s opening hours', () => {
  const days = hbCalendarDays(CALENDAR);
  const feed = hbFeedDays(INIT.data);

  test('every open day from today on, in date order', () => {
    const schedule = hbParkSchedule(days, feed, '2026-12-06', TZ);
    expect(schedule.map((s) => s.date)).toEqual([
      '2026-12-06', '2026-12-07', '2026-12-12', '2026-12-31', '2027-01-11', '2027-01-16',
    ]);
    expect(schedule[0]).toEqual({
      date: '2026-12-06',
      type: 'OPERATING',
      openingTime: '2026-12-06T10:00:00+09:00',
      closingTime: '2026-12-06T21:00:00+09:00',
    });
  });

  test('a Saturday closes later', () => {
    expect(hbParkSchedule(days, feed, '2026-12-12', TZ)[0].closingTime).toBe('2026-12-12T22:00:00+09:00');
  });

  test('the four closed days in January are left out', () => {
    const dates = hbParkSchedule(days, feed, '2026-12-06', TZ).map((s) => s.date);
    for (const d of ['2027-01-12', '2027-01-13', '2027-01-14', '2027-01-15']) expect(dates).not.toContain(d);
  });

  test('a close written after midnight is the next morning', () => {
    // New Year's Eve runs 10:00 to 26:00, which is two in the morning.
    expect(hbParkSchedule(days, feed, '2026-12-31', TZ)[0]).toEqual({
      date: '2026-12-31',
      type: 'OPERATING',
      openingTime: '2026-12-31T10:00:00+09:00',
      closingTime: '2027-01-01T02:00:00+09:00',
    });
  });

  test('days before today are not published', () => {
    expect(hbParkSchedule(days, feed, '2026-12-13', TZ).map((s) => s.date)).toEqual([
      '2026-12-31', '2027-01-11', '2027-01-16',
    ]);
  });

  test('without the calendar file, the two days of the app feed stand in', () => {
    expect(hbParkSchedule([], feed, '2026-12-06', TZ)).toEqual([
      {date: '2026-12-06', type: 'OPERATING', openingTime: '2026-12-06T10:00:00+09:00', closingTime: '2026-12-06T21:00:00+09:00'},
      {date: '2026-12-07', type: 'OPERATING', openingTime: '2026-12-07T10:00:00+09:00', closingTime: '2026-12-07T21:00:00+09:00'},
    ]);
  });

  test('the calendar file wins for a day both describe', () => {
    const other = [{date: '2026-12-06', open: '09:00', close: '23:00', last: null}];
    expect(hbParkSchedule(days, other, '2026-12-06', TZ)[0]).toMatchObject({
      openingTime: '2026-12-06T10:00:00+09:00',
      closingTime: '2026-12-06T21:00:00+09:00',
    });
  });

  test('a day the calendar file does not carry is taken from the app feed', () => {
    const later = [{date: '2027-04-01', open: '09:00', close: '20:00', last: null}];
    expect(hbParkSchedule([], later, '2027-04-01', TZ)).toEqual([
      {date: '2027-04-01', type: 'OPERATING', openingTime: '2027-04-01T09:00:00+09:00', closingTime: '2027-04-01T20:00:00+09:00'},
    ]);
  });

  test('a day whose hours cannot be read is skipped, and the rest kept', () => {
    const onSkip = vi.fn();
    const odd = [
      {date: '2026-12-06', open: '10:00', close: '21:00', last: null},
      {date: '2026-12-07', open: '10:00', close: '夜まで', last: null},
      {date: '2026-12-08', open: '10:00', close: '21:00', last: null},
    ];
    const schedule = hbParkSchedule(odd, [], '2026-12-06', TZ, onSkip);
    expect(schedule.map((s) => s.date)).toEqual(['2026-12-06', '2026-12-08']);
    expect(onSkip).toHaveBeenCalledExactlyOnceWith('2026-12-07', expect.any(String));
  });

  test('a day that closes before it opens is skipped', () => {
    const backwards = [{date: '2026-12-06', open: '21:00', close: '10:00', last: null}];
    expect(hbParkSchedule(backwards, [], '2026-12-06', TZ)).toEqual([]);
  });

  test('a day the calendar cannot be read is taken from the app feed', () => {
    const onSkip = vi.fn();
    const broken = hbCalendarDays({202612: {dates: {6: {open_hour: '10:00', close_hour: '夜まで'}}}});
    const schedule = hbParkSchedule(broken, feed, '2026-12-06', TZ, onSkip);
    expect(schedule).toHaveLength(2);
    expect(schedule[0]).toMatchObject({date: '2026-12-06', closingTime: '2026-12-06T21:00:00+09:00'});
    expect(onSkip).not.toHaveBeenCalled();
  });

  test('a day no source can read is skipped, and reported', () => {
    // The first day's close is not a clock time. The second has no close at all.
    const onSkip = vi.fn();
    const broken = hbCalendarDays({202612: {dates: {
      6: {open_hour: '10:00', close_hour: '夜まで'},
      7: {open_hour: '10:00', close_hour: null},
    }}});
    expect(hbParkSchedule(broken, [], '2026-12-06', TZ, onSkip)).toEqual([]);
    expect(onSkip).toHaveBeenCalledTimes(2);
    expect(onSkip).toHaveBeenCalledWith('2026-12-06', expect.any(String));
    expect(onSkip).toHaveBeenCalledWith('2026-12-07', expect.any(String));
  });
});

// ---------------------------------------------------------------------------
describe('hbFacilitySchedules: each attraction\'s hours for today', () => {
  const attractions = hbAttractions(hbFacilities(INIT.data));
  const feed = hbFeedDays(INIT.data);

  test('one operating entry per attraction that has hours today', () => {
    const schedules = hbFacilitySchedules(attractions, feed, '2026-12-06', TZ);
    expect(schedules).toHaveLength(34);
    expect(schedules.find((s) => s.id === '866')!.schedule).toEqual([{
      date: '2026-12-06', type: 'OPERATING',
      openingTime: '2026-12-06T10:00:00+09:00', closingTime: '2026-12-06T20:00:00+09:00',
    }]);
    // An attraction with no hours today gets no schedule.
    expect(schedules.map((s) => s.id)).not.toContain('899');
  });

  test('rides keep their own hours, which differ from the park\'s', () => {
    const byId = Object.fromEntries(hbFacilitySchedules(attractions, feed, '2026-12-06', TZ).map((s) => [s.id, s.schedule[0].closingTime]));
    expect(byId['266']).toBe('2026-12-06T18:00:00+09:00');
    expect(byId['330']).toBe('2026-12-06T21:00:00+09:00');
    expect(byId['122']).toBe('2026-12-06T18:00:00+09:00');
  });

  test('a feed that describes yesterday publishes no attraction hours', () => {
    // However recent it is: its hours belong to the day before.
    expect(hbFacilitySchedules(attractions, feed, '2026-12-07', TZ)).toEqual([]);
  });

  test('an attraction whose hours cannot be read is skipped, and reported', () => {
    const onSkip = vi.fn();
    const odd = [
      {...row(20, 0), name: 'Odd', hour_open: '10:00', hour_close: '夜まで'},
      {...row(21, 0), name: 'Half', hour_open: '10:00', hour_close: null},
    ];
    expect(hbFacilitySchedules(odd, feed, '2026-12-06', TZ, onSkip)).toEqual([]);
    expect(onSkip).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
describe('HuisTenBosch destination', () => {
  function mocked(opts: {open?: boolean; waitFails?: boolean; calendarFails?: boolean; noCalendar?: boolean} = {}) {
    const dest = new HuisTenBosch();
    dest.getInit = async () => ({
      facilities: hbFacilities(INIT.data),
      days: opts.open ? OPEN_DAYS : hbFeedDays(INIT.data),
    });
    dest.getWaitFacilities = async () => {
      if (opts.waitFails) throw new Error('upstream down');
      return (opts.open ? WAIT_OPEN : WAIT_SHUT).data.facilities as HbFacility[];
    };
    dest.getCalendarDays = async () => {
      if (opts.noCalendar) return [];
      if (opts.calendarFails) throw new Error('upstream down');
      return hbCalendarDays(CALENDAR);
    };
    return dest;
  }

  const pin = (iso: string) => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(iso));
  };

  test('has no URL in source', () => {
    const dest = new HuisTenBosch({config: {}} as any);
    expect(dest.apiBase).toBe('');
    expect(dest.calendarUrl).toBe('');
    expect(dest.timezone).toBe('Asia/Tokyo');
  });

  test('names the setting that is missing', async () => {
    const dest = new HuisTenBosch({config: {}} as any);
    await expect(dest.getInit()).rejects.toThrow(/HUISTENBOSCH_APIBASE/);
    await expect(dest.getWaitFacilities()).rejects.toThrow(/HUISTENBOSCH_APIBASE/);
  });

  test('the calendar setting is optional', async () => {
    expect(await new HuisTenBosch({config: {}} as any).getCalendarDays()).toEqual([]);
  });

  test('one destination, one park, the attractions beneath it', async () => {
    const dest = mocked();
    expect((await dest.getDestinations()).map((d) => [d.id, d.entityType])).toEqual([['huistenbosch', 'DESTINATION']]);

    const entities = await dest.getEntities();
    const parks = entities.filter((e) => e.entityType === 'PARK');
    expect(parks.map((p) => p.id)).toEqual([HUISTENBOSCH_PARK_ID]);
    expect(parks[0].parentId).toBe('huistenbosch');
    expect(parks[0].location).toEqual(HUISTENBOSCH_LOCATION);
    expect(entities.filter((e) => e.entityType === 'ATTRACTION')).toHaveLength(37);

    for (const e of entities) {
      expect(e.timezone).toBe(TZ);
      expect(typeof e.id).toBe('string');
      if (e.entityType === 'ATTRACTION') {
        expect(e.parentId).toBe(HUISTENBOSCH_PARK_ID);
        expect(e.parkId).toBe(HUISTENBOSCH_PARK_ID);
        expect(e.destinationId).toBe('huistenbosch');
      }
    }
  });

  test('attraction ids are the park\'s facility ids, and none of them is bare transport', async () => {
    const ids = (await mocked().getEntities()).filter((e) => e.entityType === 'ATTRACTION').map((e) => e.id);
    expect(ids).toContain('866');
    expect(ids).toContain('790');
    expect(ids).not.toContain('706');
  });

  test('names come in every language the park publishes', async () => {
    const space = (await mocked().getEntities()).find((e) => e.id === '110')!;
    expect(space.name).toEqual({en: 'Space Fantasia', ja: '宇宙のファンタジア', ko: '우주의 판타지아', zh: '宇宙幻想城'});
  });

  test('attraction type follows the park\'s genre, and each attraction has its place', async () => {
    const entities = await mocked().getEntities();
    const typeOf = (id: string) => entities.find((e) => e.id === id)?.attractionType;
    expect(typeOf('122')).toBe('RIDE');
    expect(typeOf('790')).toBe('TRANSPORT');
    expect(typeOf('163')).toBe('OTHER');
    expect(entities.find((e) => e.id === '866')?.location).toEqual({latitude: 33.086287, longitude: 129.790216});
  });

  test('live data with the park open', async () => {
    pin('2026-12-07T09:02:34Z'); // 18:02 in the park
    const live = await mocked({open: true}).getLiveData();
    expect(live).toHaveLength(25);
    expect(countStatus(live, 'OPERATING')).toBe(15);
    expect(countStatus(live, 'DOWN')).toBe(9);
    expect(countStatus(live, 'CLOSED')).toBe(1);
    expect(live.find((l) => l.id === '782')?.queue?.STANDBY?.waitTime).toBe(30);
    expect(statusOf(live, 866)).toBe('DOWN');
    expect(statusOf(live, 266)).toBe('CLOSED');
  });

  test('live data after close', async () => {
    pin('2026-12-06T12:03:00Z'); // 21:03 in the park
    const live = await mocked().getLiveData();
    expect(live).toHaveLength(25);
    expect(countStatus(live, 'CLOSED')).toBe(22);
    expect(countStatus(live, 'DOWN')).toBe(3);
    for (const l of live) expect(l.queue).toBeUndefined();
  });

  test('a failed wait fetch fails the live data rather than publishing nothing as fact', async () => {
    pin('2026-12-07T09:02:34Z');
    await expect(mocked({open: true, waitFails: true}).getLiveData()).rejects.toThrow();
  });

  test('schedules: the park\'s days, then each attraction\'s hours today', async () => {
    pin('2026-12-06T12:03:00Z'); // 21:03: the feed still describes today
    const schedules = await mocked().getSchedules();
    expect(schedules[0].id).toBe(HUISTENBOSCH_PARK_ID);
    expect(schedules[0].schedule.map((s) => s.date)).toEqual([
      '2026-12-06', '2026-12-07', '2026-12-12', '2026-12-31', '2027-01-11', '2027-01-16',
    ]);
    expect(schedules).toHaveLength(35);
    expect(schedules.find((s) => s.id === '266')!.schedule).toEqual([{
      date: '2026-12-06', type: 'OPERATING',
      openingTime: '2026-12-06T10:00:00+09:00', closingTime: '2026-12-06T18:00:00+09:00',
    }]);
  });

  test('today is the park\'s day, not the UTC day', async () => {
    // 15:30 UTC on the 6th is 00:30 on the 7th in the park. The feed still
    // describes the 6th, so only the park is published, for the 7th.
    pin('2026-12-06T15:30:00Z');
    const schedules = await mocked({noCalendar: true}).getSchedules();
    expect(schedules.map((s) => s.id)).toEqual([HUISTENBOSCH_PARK_ID]);
    expect(schedules[0].schedule.map((s) => s.date)).toEqual(['2026-12-07']);
  });

  test('a calendar file that cannot be read costs the far days, not the schedule', async () => {
    pin('2026-12-06T12:03:00Z');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const schedules = await mocked({calendarFails: true}).getSchedules();
    expect(schedules[0].schedule.map((s) => s.date)).toEqual(['2026-12-06', '2026-12-07']);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/calendar/i));
  });

  test('an unknown status word is warned about once, then left alone', async () => {
    pin('2026-12-07T09:02:34Z');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dest = mocked({open: true});
    const rows = WAIT_OPEN.data.facilities as HbFacility[];
    dest.getWaitFacilities = async () => rows.map((r) => (r.id === 125 ? {...r, wait_time: '準備中', wait_name: '準備中'} : r));
    await dest.getLiveData();
    await dest.getLiveData();
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('準備中'))).toHaveLength(1);
    expect(warn.mock.calls.find((c) => String(c[0]).includes('準備中'))?.[0]).toMatch(/CLOSED/);
  });
});

// ---------------------------------------------------------------------------
describe('HuisTenBosch on the wire', () => {
  /** A reserved example address: the park's real one never appears in this repository. */
  const API = 'https://park.example/api/v2';
  const CALENDAR_URL = 'https://park.example/calendar.json';

  /** A destination whose calls `reply` answers, recording every address asked for. */
  function online(reply: (url: string) => unknown, config: Record<string, string>) {
    const asked: string[] = [];
    setHttpTransport(async (request) => {
      const url = String(request.url);
      asked.push(url);
      return new Response(JSON.stringify(reply(url)), {status: 200, headers: {'content-type': 'application/json'}});
    });
    return {dest: new HuisTenBosch({config} as any), asked};
  }

  test('asks the park under the configured base, with or without a trailing slash', async () => {
    // Two spellings on two addresses, so neither answer can be served from the other's.
    const spellings = ['https://slash.park.example/api/v2/', 'https://plain.park.example/api/v2'];
    for (const apiBase of spellings) {
      const {dest, asked} = online(() => INIT, {apiBase});
      const base = apiBase.replace(/\/+$/, '');
      await (await dest.fetchInit()).json();
      await (await dest.fetchWaitTime()).json();
      expect(asked).toEqual([`${base}/init`, `${base}/wait_time`]);
    }
  });

  test('an error page served with HTTP 200 is not kept', async () => {
    let serving: 'error' | 'park' = 'error';
    const {dest} = online((url) => (url.endsWith('/init') && serving === 'error'
      ? {status_code: 0, message: 'maintaining', data: {facilities: []}}
      : INIT), {apiBase: API});
    await expect(dest.getInit()).rejects.toThrow(/status_code/);
    serving = 'park';
    expect((await dest.getInit()).facilities).toHaveLength(53);
  });

  test('asks for the calendar where it is configured, and not at all where it is not', async () => {
    const withCalendar = online((url) => (url.endsWith('/calendar.json') ? CALENDAR : INIT), {apiBase: API, calendarUrl: CALENDAR_URL});
    expect(await withCalendar.dest.getCalendarDays()).toHaveLength(15);
    expect(withCalendar.asked).toEqual([CALENDAR_URL]);

    const without = online(() => INIT, {apiBase: API});
    expect(await without.dest.getCalendarDays()).toEqual([]);
    expect(without.asked).toEqual([]);
  });

  test('an empty calendar is an error, and is not kept', async () => {
    // Its own address, so that no earlier test's answer can be served for it.
    const emptyUrl = 'https://empty.park.example/calendar.json';
    const {dest, asked} = online((url) => (url === emptyUrl ? {} : INIT), {apiBase: API, calendarUrl: emptyUrl});
    for (let i = 0; i < 2; i++) {
      await expect(dest.getCalendarDays()).rejects.toThrow(/no days/);
    }
    // Asked for again, so nothing was stored.
    expect(asked).toEqual([emptyUrl, emptyUrl]);
  });

  test('an unconfigured calendar fails as a request, which the health check passes over', async () => {
    const {dest} = online(() => INIT, {apiBase: API});
    await expect(dest.fetchCalendar()).rejects.toThrow(/Invalid URL/);
  });
});
