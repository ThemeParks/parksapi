/**
 * Rides the live feed marks as working around the clock.
 *
 * LEGOLAND feeds carry `IsOperational: true` with no `IsOpen` and no queue
 * reading for rides without a queue sign, and leave it on overnight. Those
 * rides were published OPERATING all night.
 *
 * The fixture holds the ride records of four real feeds, read on 2027-01-02 at
 * 13:38 UTC, with the first days of each park's calendar at that moment:
 *   - LEGOLAND Japan, 22:38 local, more than four hours after closing
 *   - LEGOLAND Deutschland, 14:38 local, open 11:00-19:00
 *   - LEGOLAND Billund, closed for the season until 2027-03-20
 *   - Chessington, 13:38 local, open 10:00-16:00, with a two-day calendar
 */
import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {AttractionsIOV1, insideHoursToday, insideParkHours} from '../attractionsiov1.js';
import {CacheLib} from '../../../cache.js';

type Day = {key: string; openingHours: string};
type Feed = {readAt: string; timezone: string; calendarDays: Day[]; rides: any[]};

const FEEDS: Record<string, Feed> = JSON.parse(
  readFileSync(new URL('./fixtures/unmetered-rides-live-2027-01-02.json', import.meta.url), 'utf8'),
);
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** A ride with nothing but the flag: the rides this file is about. */
const flagOnly = (ride: any) =>
  ride.IsOperational === true && ride.IsOpen === undefined && ride.QueueTime === undefined;
const flagOnlyIds = (feed: Feed) => feed.rides.filter(flagOnly).map(r => String(r._id)).sort();

class Park extends AttractionsIOV1 {
  calendarReads = 0;

  constructor(private readonly feed: Feed, private readonly calendar?: () => Promise<any>) {
    super({config: {destinationId: 'probe-resort', parkId: 'probe-park', timezone: feed.timezone}});
  }
  override async init(): Promise<void> {}
  override async getPOIData(): Promise<any> {
    return {
      Resort: [{_id: 1, Name: 'Probe'}],
      Category: [{_id: 10, Name: 'Rides'}],
      Item: this.feed.rides.map(r => ({_id: r._id, Name: `Ride ${r._id}`, Category: 10})),
    };
  }
  override async fetchLiveData(): Promise<any> {
    return {json: async () => ({entities: {Item: {records: copy(this.feed.rides)}}})};
  }
  override async fetchCalendar(): Promise<any> {
    this.calendarReads++;
    if (this.calendar) return this.calendar();
    return {json: async () => ({Locations: [{days: this.feed.calendarDays}]})};
  }
  async operating(): Promise<string[]> {
    return (await this.getLiveData()).filter(l => l.status === 'OPERATING').map(l => l.id).sort();
  }
}

/** The rides the feed itself says are open, read the way they always were. */
const asReported = (feed: Feed) => feed.rides
  .filter(r => (typeof r.IsOpen === 'boolean' ? r.IsOpen : !!r.IsOperational))
  .map(r => String(r._id)).sort();

/** The same feed with the park shut down for the night: no ride IsOpen. */
const shutDown = (feed: Feed): Feed => ({
  ...copy(feed),
  rides: copy(feed.rides).map((r: any) => (r.IsOpen === true ? {...r, IsOpen: false, QueueTime: null} : r)),
});

const at = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(() => {
  CacheLib.clearAll();
  vi.useFakeTimers({toFake: ['Date']});
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('real feeds', () => {
  test('LEGOLAND Japan, hours after closing: the 13 flagged rides are CLOSED', async () => {
    const feed = FEEDS.LegolandJapan;
    at(feed.readAt);
    expect(asReported(feed)).toEqual(flagOnlyIds(feed));
    expect(flagOnlyIds(feed)).toHaveLength(13);
    expect(await new Park(feed).operating()).toEqual([]);
  });

  test('LEGOLAND Deutschland, park open: nothing changes', async () => {
    const feed = FEEDS.LegolandDeutschland;
    at(feed.readAt);
    expect(asReported(feed)).toHaveLength(39);
    expect(await new Park(feed).operating()).toEqual(asReported(feed));
  });

  test('Chessington, park open: nothing changes', async () => {
    const feed = FEEDS.ChessingtonWorldOfAdventures;
    at(feed.readAt);
    expect(flagOnlyIds(feed)).toHaveLength(1);
    expect(await new Park(feed).operating()).toEqual(asReported(feed));
  });
});

describe('LEGOLAND Deutschland through the day', () => {
  const feed = FEEDS.LegolandDeutschland; // 11:00-19:00, UTC+1
  const night = shutDown(feed);

  test('after closing, every flagged ride is CLOSED, with or without its own hours', async () => {
    at('2027-01-02T20:00:00Z');
    expect(flagOnlyIds(night)).toHaveLength(19);
    expect(await new Park(night).operating()).toEqual([]);
  });

  test('inside hours with no queue ride open, flagged rides stay OPERATING', async () => {
    at('2027-01-02T12:00:00Z');
    expect(await new Park(night).operating()).toEqual(flagOnlyIds(night));
  });

  test('before opening they are CLOSED, unless a queue ride is already open', async () => {
    at('2027-01-02T09:30:00Z'); // 10:30 local, half an hour early
    expect(await new Park(night).operating()).toEqual([]);
    expect(await new Park(feed).operating()).toEqual(asReported(feed));
  });

  test('one ride still running after closing keeps the others as reported', async () => {
    at('2027-01-02T20:00:00Z');
    const late = copy(night);
    const ride = late.rides.find(r => r.IsOpen === false);
    Object.assign(ride, {IsOpen: true, QueueTime: 300});
    expect(await new Park(late).operating()).toEqual([...flagOnlyIds(late), String(ride._id)].sort());
  });

  test('a ride whose own hours run later than the park stays OPERATING until they end', async () => {
    const own = copy(night);
    const ride = own.rides.find(flagOnly);
    ride.OpeningTimes = JSON.stringify({type: 'range', start: '2027-01-02 11:00:00', end: '2027-01-02 22:00:00'});
    at('2027-01-02T20:00:00Z'); // 21:00 local
    expect(await new Park(own).operating()).toEqual([String(ride._id)]);
    at('2027-01-02T21:00:00Z'); // 22:00 local
    expect(await new Park(own).operating()).toEqual([]);
  });

  test('own hours left over from another day give way to the park hours', async () => {
    at('2027-01-03T12:00:00Z'); // the 3rd, park open 11:00-19:00, OpeningTimes still of the 2nd
    expect(await new Park(night).operating()).toEqual(flagOnlyIds(night));
  });
});

describe('sessions past midnight', () => {
  const feed = {
    ...FEEDS.LegolandJapan,
    calendarDays: [{key: '20270102', openingHours: '10am - 1am'}, {key: '20270103', openingHours: '10am - 6pm'}],
  };
  test('open until the session ends on the next date, CLOSED after it', async () => {
    at('2027-01-02T15:30:00Z'); // 00:30 on the 3rd in Nagoya
    expect(await new Park(feed).operating()).toEqual(flagOnlyIds(feed));
    at('2027-01-02T16:30:00Z'); // 01:30
    expect(await new Park(feed).operating()).toEqual([]);
  });
});

describe('hours that say nothing change nothing', () => {
  const feed = FEEDS.LegolandJapan;
  test.each([
    ['the calendar cannot be fetched', async () => { throw new Error('503'); }],
    ['the calendar is empty', async () => ({json: async () => ({Locations: [{days: []}]})})],
    ['the calendar has no locations', async () => ({json: async () => ({})})],
  ])('%s', async (_name, calendar) => {
    at(feed.readAt);
    expect(await new Park(feed, calendar).operating()).toEqual(asReported(feed));
  });

  test('the schedule throws', async () => {
    at(feed.readAt);
    const park = new Park(feed);
    (park as any).buildSchedules = async () => { throw new Error('unreadable'); };
    expect(await park.operating()).toEqual(asReported(feed));
  });

  test('the calendar is too short to say a day it leaves out is a closed day', async () => {
    const chessington = shutDown(FEEDS.ChessingtonWorldOfAdventures);
    at('2027-01-01T12:00:00Z'); // the two days it lists are the 2nd and 3rd
    expect(chessington.calendarDays).toHaveLength(2);
    expect(await new Park(chessington).operating()).toEqual(flagOnlyIds(chessington));
  });

  test('the calendar is over', async () => {
    at('2027-06-01T12:00:00Z');
    expect(await new Park(feed).operating()).toEqual(asReported(feed));
  });
});

describe('a day the calendar leaves out, with later days listed', () => {
  const feed = FEEDS.LegolandBillund; // first listed day is 2027-03-20

  test('LEGOLAND Billund, closed for the season: the 21 flagged rides are CLOSED', async () => {
    at(feed.readAt);
    expect(flagOnlyIds(feed)).toHaveLength(21);
    expect(asReported(feed)).toEqual(flagOnlyIds(feed));
    expect(await new Park(feed).operating()).toEqual([]);
  });

  test('a ride with a queue reading open means the park is open after all', async () => {
    at(feed.readAt);
    const open = copy(feed);
    const ride = open.rides.find(r => r.IsOpen === false);
    Object.assign(ride, {IsOpen: true, QueueTime: 600});
    expect(await new Park(open).operating()).toEqual([...flagOnlyIds(open), String(ride._id)].sort());
  });

  test('rides closed in the evening do not reopen at midnight before a closed day', async () => {
    const japan = FEEDS.LegolandJapan;
    const gap = {...japan, calendarDays: japan.calendarDays.filter(d => d.key !== '20270103')};
    for (const time of ['2027-01-02T14:30:00Z', '2027-01-02T15:30:00Z', '2027-01-03T03:00:00Z']) {
      at(time); // 23:30 on the 2nd, 00:30 and noon on the 3rd
      expect(await new Park(gap).operating(), time).toEqual([]);
    }
  });
});

test('the calendar is not read when no ride depends on it', async () => {
  at('2027-01-02T20:00:00Z');
  const feed = shutDown(FEEDS.LegolandDeutschland);
  const metered = new Park({...feed, rides: feed.rides.filter(r => !flagOnly(r))});
  await metered.getLiveData();
  expect(metered.calendarReads).toBe(0);
});

test('a calendar that is down is asked again after ten minutes, not on every read', async () => {
  const feed = FEEDS.LegolandJapan;
  let up = false;
  const park = new Park(feed, async () => {
    if (!up) throw new Error('503');
    return {json: async () => ({Locations: [{days: feed.calendarDays}]})};
  });
  at('2027-01-02T13:40:00Z');
  await park.operating();
  up = true;
  at('2027-01-02T13:45:00Z');
  expect(await park.operating()).toEqual(asReported(feed));
  expect(park.calendarReads).toBe(1);
  at('2027-01-02T13:51:00Z');
  expect(await park.operating()).toEqual([]);
});

describe('insideHoursToday', () => {
  const window = {startTime: '2027-01-02T10:00:00+09:00', endTime: '2027-01-03T01:00:00+09:00'};
  const ask = (iso: string, windows: any[] = [window]) => insideHoursToday(windows, Date.parse(iso), 'Asia/Tokyo');

  test('start inclusive, end exclusive', () => {
    expect(ask('2027-01-02T10:00:00+09:00')).toBe(true);
    expect(ask('2027-01-03T00:59:59+09:00')).toBe(true);
  });
  test('outside a window on its own day is a confident no', () => {
    expect(ask('2027-01-02T09:59:59+09:00')).toBe(false);
  });
  test('the day after the window has no hours of its own', () => {
    expect(ask('2027-01-03T01:00:00+09:00')).toBeNull();
  });
  test('no windows, or unreadable ones, say nothing', () => {
    expect(ask('2027-01-02T12:00:00+09:00', [])).toBeNull();
    expect(ask('2027-01-02T12:00:00+09:00', [{startTime: 'x'}, {startTime: window.endTime, endTime: window.startTime}])).toBeNull();
  });
});

describe('insideParkHours', () => {
  const days = (n: number) => Array.from({length: n}, (_, i) => ({
    startTime: `2027-01-${String(10 + i)}T10:00:00+09:00`,
    endTime: `2027-01-${String(10 + i)}T18:00:00+09:00`,
  }));
  const ask = (iso: string, windows: any[]) => insideParkHours(windows, Date.parse(iso), 'Asia/Tokyo');

  test('a missing day is closed once seven later days are listed', () => {
    expect(ask('2027-01-05T12:00:00+09:00', days(6))).toBeNull();
    expect(ask('2027-01-05T12:00:00+09:00', days(7))).toBe(false);
  });
  test('days already past do not count', () => {
    expect(ask('2027-01-25T12:00:00+09:00', days(10))).toBeNull();
  });
  test('two sessions on one day count once', () => {
    expect(ask('2027-01-05T12:00:00+09:00', [...days(6), ...days(6)])).toBeNull();
  });
  test('a listed day reads as before', () => {
    expect(ask('2027-01-10T12:00:00+09:00', days(1))).toBe(true);
    expect(ask('2027-01-10T19:00:00+09:00', days(1))).toBe(false);
  });
});
