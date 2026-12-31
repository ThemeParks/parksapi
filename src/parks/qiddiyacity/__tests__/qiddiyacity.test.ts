/**
 * Unit tests for Qiddiya City's opening hours and ride statuses.
 *
 * The calendar comes from the website (getWebsiteSchedule), which can answer
 * 403 independently of the API subdomain that supplies activities, live data
 * and today's own hours (the dashboard).
 */
import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {CacheLib} from '../../../cache.js';
import {
  QiddiyaCity,
  parseDashboardHours,
  buildTodayScheduleFromDashboard,
  closesNextDay,
  buildWeeklyScheduleFromMegaMenu,
  websiteScheduleTtl,
  chooseWebsiteSchedule,
  parseMonthBanners,
  websiteHoursOn,
  stripClosedSuffix,
  isWithinParkHours,
} from '../qiddiyacity.js';

describe('buildWeeklyScheduleFromMegaMenu', () => {
  const OPEN = {open: '16:00', close: '00:00'};

  test('parses the "Weekdays/Weekends" wording the live site emits (Saudi week)', () => {
    // Weekdays = Sun–Thu, Weekends = Fri–Sat; Mon & Tue closed.
    const schedule = buildWeeklyScheduleFromMegaMenu({
      weekdaysSchedule: 'Weekdays: 4 PM - 12 AM',
      weekendsSchedule: 'Weekends: 4 PM - 12 AM',
      currentWeatherProTips: [{relatedWeather: 'all', proTipText: 'Mondays & Tuesdays'}],
    });
    expect(schedule).toEqual({
      0: OPEN, // Sunday
      3: OPEN, // Wednesday
      4: OPEN, // Thursday
      5: OPEN, // Friday
      6: OPEN, // Saturday
    });
    // Mon (1) and Tue (2) are closed → absent
    expect(schedule[1]).toBeUndefined();
    expect(schedule[2]).toBeUndefined();
  });

  test('still parses legacy day-range wording ("Wed to Fri & Sun", "Saturdays")', () => {
    const schedule = buildWeeklyScheduleFromMegaMenu({
      weekdaysSchedule: 'Wed to Fri & Sun 3 PM - 11 PM',
      weekendsSchedule: 'Saturdays 12 PM - 12 AM',
      currentWeatherProTips: [{relatedWeather: 'all', proTipText: 'Mondays & Tuesdays'}],
    });
    expect(schedule).toEqual({
      0: {open: '15:00', close: '23:00'}, // Sunday
      3: {open: '15:00', close: '23:00'}, // Wednesday
      4: {open: '15:00', close: '23:00'}, // Thursday
      5: {open: '15:00', close: '23:00'}, // Friday
      6: {open: '12:00', close: '00:00'}, // Saturday
    });
  });

  describe('day ranges written with a dash', () => {
    const EVENING = {open: '16:00', close: '00:00'};
    const WED_TO_SUN = {
      0: EVENING, 3: EVENING, 4: EVENING, 5: EVENING, // Sun, Wed, Thu, Fri
      6: {open: '12:00', close: '00:00'}, // Saturday
    };
    const week = (weekdaysSchedule: string) => buildWeeklyScheduleFromMegaMenu({
      weekdaysSchedule,
      weekendsSchedule: 'Saturday: 12 PM - 12 AM',
      currentWeatherProTips: [{relatedWeather: 'all', proTipText: 'Monday & Tuesday'}],
    });

    test.each([
      ['hyphen', 'Wed - Fri & Sun: 4 PM - 12 AM'],
      ['hyphen without spaces', 'Wed-Fri & Sun: 4 PM-12 AM'],
      ['en dash', 'Wed \u2013 Fri & Sun: 4 PM \u2013 12 AM'],
      ['em dash', 'Wed \u2014 Fri & Sun: 4 PM \u2014 12 AM'],
      ['"to"', 'Wed to Fri & Sun: 4 PM to 12 AM'],
      ['comma', 'Wed - Fri, Sun: 4 PM - 12 AM'],
      ['"and"', 'Wednesday - Friday and Sunday: 4 PM - 12 AM'],
    ])('covers every day of the range: %s', (_label, line) => {
      expect(week(line)).toEqual(WED_TO_SUN);
    });

    test('a range can run over the end of the week', () => {
      expect(Object.keys(buildWeeklyScheduleFromMegaMenu({weekdaysSchedule: 'Fri - Sun: 4 PM - 12 AM'}))).toEqual(['0', '5', '6']);
    });

    test('a line that names no days sets no hours', () => {
      expect(buildWeeklyScheduleFromMegaMenu({
        weekdaysSchedule: 'New January Opening Hours: 3 PM \u2013 11 PM daily',
      })).toEqual({});
    });
  });

  test('returns an empty map for null/empty input', () => {
    expect(buildWeeklyScheduleFromMegaMenu(null)).toEqual({});
    expect(buildWeeklyScheduleFromMegaMenu({})).toEqual({});
  });

  test('does not apply closed days it was not told about', () => {
    const schedule = buildWeeklyScheduleFromMegaMenu({
      weekdaysSchedule: 'Weekdays: 4 PM - 12 AM',
      weekendsSchedule: 'Weekends: 4 PM - 12 AM',
    });
    // No proTip → all 7 days open
    expect(Object.keys(schedule).sort()).toEqual(['0', '1', '2', '3', '4', '5', '6']);
  });
});

const TZ = 'Asia/Riyadh';

describe('closesNextDay', () => {
  test('rolls over for an exact midnight close', () => {
    expect(closesNextDay('16:00', '00:00')).toBe(true);
  });

  test('rolls over for a post-midnight close that is not exactly 00:00', () => {
    // e.g. a Fright Fest night running 4pm-1am — this used to be missed by
    // a check that only fired on an exact "00:00" close.
    expect(closesNextDay('16:00', '01:00')).toBe(true);
  });

  test('does not roll over for a same-day close', () => {
    expect(closesNextDay('10:00', '18:00')).toBe(false);
  });
});

describe('parseDashboardHours', () => {
  test('parses a standard AM/PM range with a trailing timezone abbreviation', () => {
    expect(parseDashboardHours('4:00 PM - 12:00 AM KSA')).toEqual({open: '16:00', close: '00:00'});
  });

  test('parses a range entirely within one half of the day', () => {
    expect(parseDashboardHours('10:30 AM - 6:00 PM')).toEqual({open: '10:30', close: '18:00'});
  });

  test('returns null for non-matching strings like "Closed"', () => {
    expect(parseDashboardHours('Closed')).toBeNull();
  });

  test('returns null for empty or missing input', () => {
    expect(parseDashboardHours('')).toBeNull();
    expect(parseDashboardHours(undefined as unknown as string)).toBeNull();
  });
});

describe('buildTodayScheduleFromDashboard', () => {
  const today = new Date('2026-07-19T12:00:00Z');

  test('builds a single OPERATING entry for today from openingHours', () => {
    const dashboard = {parkInfo: {isOpen: true, openingHours: '4:00 PM - 12:00 AM KSA'}};
    const schedule = buildTodayScheduleFromDashboard(dashboard, today, TZ);
    expect(schedule).toHaveLength(1);
    expect(schedule[0].date).toBe('2026-07-19');
    expect(schedule[0].type).toBe('OPERATING');
  });

  test('rolls a midnight closing time over to the next calendar day', () => {
    const dashboard = {parkInfo: {isOpen: true, openingHours: '4:00 PM - 12:00 AM KSA'}};
    const schedule = buildTodayScheduleFromDashboard(dashboard, today, TZ);
    expect(schedule[0].closingTime).toContain('2026-07-20');
  });

  test('rolls a past-midnight closing time (not exactly 00:00) over to the next calendar day', () => {
    const dashboard = {parkInfo: {isOpen: true, openingHours: '4:00 PM - 1:00 AM KSA'}};
    const schedule = buildTodayScheduleFromDashboard(dashboard, today, TZ);
    expect(schedule[0].closingTime).toContain('2026-07-20');
  });

  test('returns no schedule when the dashboard reports the park closed', () => {
    const dashboard = {parkInfo: {isOpen: false, openingHours: '4:00 PM - 12:00 AM KSA'}};
    expect(buildTodayScheduleFromDashboard(dashboard, today, TZ)).toEqual([]);
  });

  test('returns no schedule when openingHours is missing or unparseable', () => {
    expect(buildTodayScheduleFromDashboard({parkInfo: {}}, today, TZ)).toEqual([]);
    expect(buildTodayScheduleFromDashboard(undefined, today, TZ)).toEqual([]);
  });
});

// The website scrape 403s intermittently. Before this, the
// {} it returned on a 403 was cached for 12 h, so one refused request cut
// the 30-day schedule to today only for half a day.
describe('weekly hours survive an intermittent website block', () => {
  const WEEK = {weekly: {0: {open: '16:00', close: '00:00'}, 5: {open: '16:00', close: '00:00'}}, months: {}};
  const EMPTY = {weekly: {}, months: {}};
  const LAST_GOOD_KEY = 'qiddiyacity:lastGoodWebsiteSchedule';

  afterEach(() => {
    CacheLib.delete(LAST_GOOD_KEY);
    vi.restoreAllMocks();
  });

  test('a parsed week is cached 12 h, an empty scrape only 15 min', () => {
    expect(websiteScheduleTtl(WEEK)).toBe(12 * 60 * 60);
    expect(websiteScheduleTtl(EMPTY)).toBe(15 * 60);
  });

  test('chooseWebsiteSchedule prefers fresh, then last good, then nothing', () => {
    const older = {weekly: {3: {open: '15:00', close: '23:00'}}, months: {}};
    expect(chooseWebsiteSchedule(WEEK, older)).toBe(WEEK);
    expect(chooseWebsiteSchedule(EMPTY, older)).toBe(older);
    expect(chooseWebsiteSchedule(EMPTY, null)).toEqual(EMPTY);
    expect(chooseWebsiteSchedule(EMPTY, {} as any)).toEqual(EMPTY);
  });

  test('a blocked scrape after a good one keeps the multi-day schedule', async () => {
    const park = new QiddiyaCity();
    const scrape = vi.spyOn(park, 'getWebsiteSchedule').mockResolvedValueOnce(WEEK).mockResolvedValueOnce(EMPTY);
    vi.spyOn(park, 'getDashboard').mockResolvedValue({parkInfo: {isOpen: true, openingHours: '4:00 PM - 12:00 AM KSA'}} as any);

    const good = await (park as any).buildSchedules();
    const blocked = await (park as any).buildSchedules();

    expect(scrape).toHaveBeenCalledTimes(2);
    const days = (s: any[]) => s.find((e) => e.id === 'sixflagsqiddiyacity')?.schedule.length ?? 0;
    expect(days(good)).toBeGreaterThan(1);
    // Same projection from the stored pattern, not the dashboard's one day.
    expect(days(blocked)).toBe(days(good));
  });

  // A calendar holding only today reads as "nothing else is published": whoever
  // consumes it drops the later days. An error says "no answer" instead.
  test('with no saved hours, a blocked scrape is an error and not a one-day calendar', async () => {
    const park = new QiddiyaCity();
    vi.spyOn(park, 'getWebsiteSchedule').mockResolvedValue(EMPTY);
    vi.spyOn(park, 'getDashboard').mockResolvedValue({parkInfo: {isOpen: true, openingHours: '4:00 PM - 12:00 AM KSA'}} as any);
    await expect(park.getSchedules()).rejects.toThrow(/no opening hours/);
  });

  test('rides still follow today\'s hours when there is no calendar', async () => {
    const at = async (local: string) => {
      vi.useFakeTimers({now: new Date(`${local}:00+03:00`), toFake: ['Date']});
      const park = new QiddiyaCity() as any;
      vi.spyOn(park, 'getWebsiteSchedule').mockResolvedValue(EMPTY);
      vi.spyOn(park, 'getDashboard').mockResolvedValue({parkInfo: {isOpen: true, openingHours: '4:00 PM - 12:00 AM KSA'}});
      vi.spyOn(park, 'getActivities').mockResolvedValue([{id: 'r1', category: 'RIDES', waitTime: 20}]);
      return (await park.buildLiveData())[0].status;
    };
    try {
      expect(await at('2027-02-10T17:00')).toBe('OPERATING');
      expect(await at('2027-02-10T15:00')).toBe('CLOSED');
    } finally {
      vi.useRealTimers();
      CacheLib.delete('qiddiyacity:dashboardHours:2027-02-10');
    }
  });
});

// The dashboard gives the hours of today's own date, so they beat the pattern
// for that one day, as they already do for ride statuses.
describe('today in the published calendar', () => {
  const HOURS = {open: '15:00', close: '23:00'};
  // Every day but Tuesday.
  const WEBSITE = {weekly: {0: HOURS, 1: HOURS, 3: HOURS, 4: HOURS, 5: HOURS, 6: HOURS}, months: {}};

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    CacheLib.delete('qiddiyacity:lastGoodWebsiteSchedule');
  });

  const publishedAt = async (local: string, dashboard: any) => {
    vi.useFakeTimers({now: new Date(`${local}:00+03:00`), toFake: ['Date']});
    const park = new QiddiyaCity() as any;
    vi.spyOn(park, 'getWebsiteSchedule').mockResolvedValue(WEBSITE);
    const dash = vi.spyOn(park, 'getDashboard');
    if (dashboard instanceof Error) dash.mockRejectedValue(dashboard);
    else dash.mockResolvedValue(dashboard);
    const all = await park.buildSchedules();
    return Object.fromEntries(all.find((e: any) => e.id === 'sixflagsqiddiyacity').schedule
      .map((d: any) => [d.date, `${d.openingTime.slice(11, 16)}-${d.closingTime.slice(11, 16)}`]));
  };

  test('takes the dashboard\'s hours, and only today does', async () => {
    const days = await publishedAt('2026-12-31T18:00', {parkInfo: {isOpen: true, openingHours: '4:00 PM - 12:00 AM KSA'}});
    expect(days['2026-12-31']).toBe('16:00-00:00');
    expect(days['2027-01-01']).toBe('15:00-23:00');
    expect(Object.keys(days).length).toBeGreaterThan(20);
  });

  test('is left out when the dashboard says the park does not open', async () => {
    const days = await publishedAt('2026-12-31T18:00', {parkInfo: {isOpen: false, openingHours: '4:00 PM - 12:00 AM KSA'}});
    expect(days['2026-12-31']).toBeUndefined();
    expect(days['2027-01-01']).toBe('15:00-23:00');
  });

  test('keeps the website\'s hours when the dashboard has none or fails', async () => {
    for (const dashboard of [{}, {parkInfo: {isOpen: true, openingHours: ''}}, new Error('HTTP 500')]) {
      const days = await publishedAt('2026-12-31T18:00', dashboard);
      expect(days['2026-12-31']).toBe('15:00-23:00');
      expect(days['2027-01-01']).toBe('15:00-23:00');
    }
  });

  // Just after midnight the dashboard can still describe the day before.
  test('is not opened by the dashboard on a day the website has closed', async () => {
    const days = await publishedAt('2027-01-05T00:02', {parkInfo: {isOpen: true, openingHours: '3:00 PM - 11:00 PM KSA'}});
    expect(days['2027-01-05']).toBeUndefined(); // Tuesday
    expect(days['2027-01-06']).toBe('15:00-23:00');
  });
});

// The activities feed appends "(temporarily closed)" to a ride's title while
// it is shut. The suffix is status, not part of the name: it must not reach
// entity names (which would rename the ride twice a day) and the ride must
// read CLOSED in live data while it is present.
describe('stripClosedSuffix', () => {
  test('strips the suffix from the names the feed sends', () => {
    expect(stripClosedSuffix('Big Splash (temporarily closed)')).toEqual({name: 'Big Splash', closed: true});
    expect(stripClosedSuffix('Sirocco Tower (temporarily closed)')).toEqual({name: 'Sirocco Tower', closed: true});
  });

  test('leaves a name without the suffix unchanged', () => {
    expect(stripClosedSuffix('Big Splash')).toEqual({name: 'Big Splash', closed: false});
    expect(stripClosedSuffix('Closed Circuit Cafe')).toEqual({name: 'Closed Circuit Cafe', closed: false});
    expect(stripClosedSuffix('')).toEqual({name: '', closed: false});
    expect(stripClosedSuffix(undefined)).toEqual({name: '', closed: false});
  });

  test('ignores casing, odd spacing, other brackets and a dash separator', () => {
    for (const raw of [
      'Big Splash (Temporarily Closed)',
      'Big Splash   ( TEMPORARILY  CLOSED )  ',
      'Big Splash(temporarily closed)',
      'Big Splash [Temporarily Closed]',
      'Big Splash - Temporarily Closed',
      'Big Splash temporarily closed',
      'Big Splash (temporarily closed).',
      'Big Splash (closed temporarily)',
    ]) {
      expect(stripClosedSuffix(raw), raw).toEqual({name: 'Big Splash', closed: true});
    }
  });

  test('only a trailing suffix counts', () => {
    expect(stripClosedSuffix('Temporarily Closed Zone')).toEqual({name: 'Temporarily Closed Zone', closed: false});
    expect(stripClosedSuffix('Big (temporarily closed) Splash')).toEqual({name: 'Big (temporarily closed) Splash', closed: false});
  });

  test('strips a repeated suffix and the slug form used as the English fallback', () => {
    expect(stripClosedSuffix('Big Splash (temporarily closed) (temporarily closed)')).toEqual({name: 'Big Splash', closed: true});
    expect(stripClosedSuffix('big-splash-temporarily-closed')).toEqual({name: 'big-splash', closed: true});
  });

  test('a title that is only the suffix leaves an empty name, flagged closed', () => {
    expect(stripClosedSuffix('(temporarily closed)')).toEqual({name: '', closed: true});
  });
});

describe('closed suffix in entities and live data', () => {
  const ride = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
    id, name: title.toLowerCase().replace(/[^a-z]+/g, '-'), title, category: 'RIDES', categoryTitle: 'Rides', ...extra,
  });
  const activities = [
    ride('r1', 'Big Splash (temporarily closed)', {waitTime: 25}),
    ride('r2', 'Sirocco Tower (temporarily closed)', {waitTime: 0}),
    ride('r3', 'Falcon Flight', {waitTime: 15}),
    // Arabic title: the English name comes from the slug, which carries no suffix.
    {id: 'r4', name: 'desert-drift', title: '\u0627\u0646\u0632\u0644\u0627\u0642 (temporarily closed)', category: 'RIDES', categoryTitle: 'Rides', waitTime: 10},
    {id: 'd1', name: 'cafe', title: 'Oasis Cafe (Temporarily Closed)', category: 'DINING', categoryTitle: 'Dining'},
  ];

  const makePark = () => {
    const park = new QiddiyaCity();
    vi.spyOn(park, 'getActivities').mockResolvedValue(activities as any);
    vi.spyOn(park, 'getDashboard').mockResolvedValue({parkInfo: {isOpen: true}} as any);
    return park as any;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('entity names never carry the suffix', async () => {
    const entities = await makePark().buildEntityList();
    const names = new Map(entities.map((e: any) => [e.id, e.name]));
    expect(names.get('r1')).toBe('Big Splash');
    expect(names.get('r2')).toBe('Sirocco Tower');
    expect(names.get('r3')).toBe('Falcon Flight');
    expect(names.get('r4')).toBe('Desert Drift');
    expect(names.get('d1')).toBe('Oasis Cafe');
    expect(entities.some((e: any) => /temporarily closed/i.test(e.name))).toBe(false);
  });

  test('a ride whose upstream name carries the suffix is CLOSED with no queue, even with a wait time', async () => {
    const live = await makePark().buildLiveData();
    const byId = new Map(live.map((l: any) => [l.id, l]));
    expect(byId.get('r1')).toEqual({id: 'r1', status: 'CLOSED'});
    expect(byId.get('r2')).toEqual({id: 'r2', status: 'CLOSED'});
    expect(byId.get('r4')).toEqual({id: 'r4', status: 'CLOSED'});
  });

  test('rides without the suffix keep their normal status and queue', async () => {
    const live = await makePark().buildLiveData();
    const falcon: any = live.find((l: any) => l.id === 'r3');
    expect(falcon.status).toBe('OPERATING');
    expect(falcon.queue).toEqual({STANDBY: {waitTime: 15}});
  });
});

// The dashboard's isOpen turns true just after midnight on a day the park
// opens, so it must not be read as "open now". Riyadh is UTC+3 all year.
describe('rides follow the opening hours, not isOpen', () => {
  const EVENING = '4:00 PM - 12:00 AM KSA';
  const WEEKLY_KEY = 'qiddiyacity:lastGoodWebsiteSchedule';
  // Entries are stored on the real clock and read on the pinned one.
  const LONG_TTL = 10 * 365 * 24 * 60 * 60;
  const DATES = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'];
  const clearStored = () => {
    CacheLib.delete(WEEKLY_KEY);
    for (const d of DATES) CacheLib.delete(`qiddiyacity:dashboardHours:${d}`);
  };

  const ride = (id: string, status?: string | null, waitTime: number | null = 0) => ({
    id, name: id, title: id, category: 'RIDES', categoryTitle: 'Rides', waitTime,
    ...(status === undefined ? {} : {locationTime: {currentStatus: status === null ? null : {status}}}),
  });
  const RIDES = [ride('coaster', 'open', 15), ride('carousel', 'open'), ride('games', null)];

  /** Live statuses at a Riyadh wall-clock time. */
  const statusesAt = async (local: string, parkInfo: object | undefined, rides: object[] = RIDES) => {
    vi.useFakeTimers({now: new Date(`${local}:00+03:00`), toFake: ['Date']});
    const park = new QiddiyaCity() as any;
    vi.spyOn(park, 'getActivities').mockResolvedValue(rides);
    vi.spyOn(park, 'getDashboard').mockResolvedValue(parkInfo ? {parkInfo} : {});
    const live = await park.buildLiveData();
    return Object.fromEntries(live.map((l: any) => [l.id, l.status]));
  };
  const all = (status: string) => ({coaster: status, carousel: status, games: status});

  beforeEach(clearStored);
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearStored();
  });

  test('during hours rides are OPERATING, from the opening minute to the last', async () => {
    const info = {isOpen: true, openingHours: EVENING};
    expect(await statusesAt('2026-12-31T16:00', info)).toEqual(all('OPERATING'));
    expect(await statusesAt('2026-12-31T23:59', info)).toEqual(all('OPERATING'));
  });

  test('before opening rides are CLOSED although isOpen is true', async () => {
    const info = {isOpen: true, openingHours: EVENING};
    expect(await statusesAt('2026-12-31T00:05', info)).toEqual(all('CLOSED'));
    expect(await statusesAt('2026-12-31T15:59', info)).toEqual(all('CLOSED'));
  });

  test('after a same-day close rides are CLOSED', async () => {
    const info = {isOpen: true, openingHours: '10:00 AM - 10:00 PM KSA'};
    expect(await statusesAt('2026-12-31T21:59', info)).toEqual(all('OPERATING'));
    expect(await statusesAt('2026-12-31T22:00', info)).toEqual(all('CLOSED'));
  });

  test('a close after midnight keeps the previous evening open', async () => {
    const late = {isOpen: true, openingHours: '4:00 PM - 1:00 AM KSA'};
    expect(await statusesAt('2026-12-31T23:00', late)).toEqual(all('OPERATING'));
    // The dashboard has moved on to the next date's shorter hours.
    const next = {isOpen: true, openingHours: EVENING};
    expect(await statusesAt('2027-01-01T00:30', next)).toEqual(all('OPERATING'));
    expect(await statusesAt('2027-01-01T01:00', next)).toEqual(all('CLOSED'));
  });

  test('a close after midnight holds when the next day is a closed day', async () => {
    await statusesAt('2026-12-31T23:00', {isOpen: true, openingHours: '4:00 PM - 1:00 AM KSA'});
    expect(await statusesAt('2027-01-01T00:30', {isOpen: false})).toEqual(all('OPERATING'));
    expect(await statusesAt('2027-01-01T01:00', {isOpen: false})).toEqual(all('CLOSED'));
  });

  test('late hours for tonight do not open the park the morning before', async () => {
    await statusesAt('2026-12-30T23:00', {isOpen: true, openingHours: EVENING});
    const late = {isOpen: true, openingHours: '4:00 PM - 1:00 AM KSA'};
    expect(await statusesAt('2026-12-31T00:30', late)).toEqual(all('CLOSED'));
  });

  test('isOpen false closes the park whatever the weekly pattern says', async () => {
    CacheLib.set(WEEKLY_KEY, {weekly: {4: {open: '16:00', close: '00:00'}}, months: {}}, LONG_TTL);
    expect(await statusesAt('2026-12-31T18:00', {isOpen: false, openingHours: EVENING})).toEqual(all('CLOSED'));
  });

  test('the hours of the day on the dashboard win over the weekly pattern', async () => {
    // Saturday: noon to midnight in the weekly pattern, 15:00 to 23:00 on the day.
    CacheLib.set(WEEKLY_KEY, {weekly: {6: {open: '12:00', close: '00:00'}}, months: {}}, LONG_TTL);
    const info = {isOpen: true, openingHours: '3:00 PM - 11:00 PM KSA'};
    expect(await statusesAt('2027-01-02T14:59', info)).toEqual(all('CLOSED'));
    expect(await statusesAt('2027-01-02T15:00', info)).toEqual(all('OPERATING'));
    expect(await statusesAt('2027-01-02T22:59', info)).toEqual(all('OPERATING'));
    expect(await statusesAt('2027-01-02T23:00', info)).toEqual(all('CLOSED'));
  });

  test('longer hours on the dashboard also win, before and after midnight', async () => {
    const evening = {open: '16:00', close: '00:00'};
    CacheLib.set(WEEKLY_KEY, {weekly: {4: evening, 5: evening}, months: {}}, LONG_TTL);
    const info = {isOpen: true, openingHours: '2:00 PM - 1:00 AM KSA'};
    expect(await statusesAt('2026-12-31T14:00', info)).toEqual(all('OPERATING'));
    expect(await statusesAt('2027-01-01T00:30', info)).toEqual(all('OPERATING'));
    expect(await statusesAt('2027-01-01T01:00', info)).toEqual(all('CLOSED'));
  });

  test('a later close in the weekly pattern does not extend last night', async () => {
    CacheLib.set(WEEKLY_KEY, {weekly: {4: {open: '16:00', close: '01:00'}}, months: {}}, LONG_TTL);
    const info = {isOpen: true, openingHours: EVENING};
    await statusesAt('2026-12-31T23:00', info);
    expect(await statusesAt('2027-01-01T00:30', info)).toEqual(all('CLOSED'));
  });

  test('the weekly pattern is used on a day the dashboard gives no hours', async () => {
    CacheLib.set(WEEKLY_KEY, {weekly: {4: {open: '16:00', close: '00:00'}}, months: {}}, LONG_TTL);
    expect(await statusesAt('2026-12-31T15:59', {isOpen: true})).toEqual(all('CLOSED'));
    expect(await statusesAt('2026-12-31T16:00', {isOpen: true})).toEqual(all('OPERATING'));
  });

  test('with no hours the rides\' own state decides, and rides without one follow it', async () => {
    const unknown = {isOpen: true, openingHours: ''};
    expect(await statusesAt('2026-12-31T03:00', unknown)).toEqual(all('OPERATING'));
    const shut = [ride('coaster', 'closed'), ride('carousel', 'closed'), ride('games', null)];
    expect(await statusesAt('2026-12-31T03:00', unknown, shut)).toEqual(all('CLOSED'));
    expect(await statusesAt('2026-12-31T03:00', undefined, shut)).toEqual(all('CLOSED'));
  });

  test('with neither hours nor ride state, an open park is not closed on a guess', async () => {
    const plain = [ride('coaster', undefined, 15), ride('carousel'), ride('games')];
    expect(await statusesAt('2026-12-31T18:00', {isOpen: true}, plain)).toEqual(all('OPERATING'));
    expect(await statusesAt('2026-12-31T18:00', undefined, plain)).toEqual(all('OPERATING'));
  });

  test('a ride the feed reports closed is CLOSED while the park is open', async () => {
    const info = {isOpen: true, openingHours: EVENING};
    const rides = [ride('coaster', 'closed', 15), ride('carousel', 'open'), ride('games', null)];
    expect(await statusesAt('2026-12-31T18:00', info, rides))
      .toEqual({coaster: 'CLOSED', carousel: 'OPERATING', games: 'OPERATING'});
  });

  test('isWithinParkHours says nothing when it has no hours for today', () => {
    expect(isWithinParkHours('18:00', null, undefined)).toBeUndefined();
    expect(isWithinParkHours('18:00', undefined, {open: '16:00', close: '00:00'})).toBeUndefined();
  });
});

// The banner announces a month's hours while the weekly lines still show the
// old ones. The wording is the park's; the markup around it here is made up,
// because where the banner sits in the page is not known.
describe('month banner', () => {
  const BANNER = 'New January Opening Hours: 3 PM \u2013 11 PM daily (except Tuesdays). Saturdays from 12 PM \u2013 11 PM.';
  const LONG_DAY = {open: '15:00', close: '23:00'};
  const JANUARY = {
    0: LONG_DAY, 1: LONG_DAY, 3: LONG_DAY, 4: LONG_DAY, 5: LONG_DAY,
    6: {open: '12:00', close: '23:00'},
  };
  const NONE = {months: {}, incomplete: false};
  const INCOMPLETE = {months: {}, incomplete: true};

  test('reads daily hours, the closed day and the Saturday hours', () => {
    expect(parseMonthBanners(BANNER, '2026-12-31')).toEqual({months: {'2027-01': JANUARY}, incomplete: false});
  });

  test('a month without a year is the current one or the next to come', () => {
    const monthRead = (today: string) => Object.keys(parseMonthBanners(BANNER, today).months);
    expect(monthRead('2026-12-31')).toEqual(['2027-01']);
    expect(monthRead('2027-01-01')).toEqual(['2027-01']);
    expect(monthRead('2027-01-31')).toEqual(['2027-01']);
    expect(monthRead('2027-02-01')).toEqual(['2028-01']);
  });

  test.each([
    ['its own element, next to a title', `<h2>JANUARY HOURS</h2><p>${BANNER}</p>`],
    ['bold and line breaks inside', `<p>New <strong>January Opening Hours:</strong> 3 PM &ndash; 11 PM daily (except Tuesdays).<br>Saturdays from 12 PM &#8211; 11 PM.</p>`],
    ['component JSON in an attribute', `<div data-json-content="{&quot;title&quot;:&quot;JANUARY HOURS&quot;,&quot;text&quot;:&quot;&lt;p&gt;${BANNER.replace(/\u2013/g, '\\u2013')}&lt;/p&gt;&quot;}"></div>`],
    ['repeated for scrolling', `<span>${BANNER}</span><span>${BANNER}</span>`],
    ['the weekly lines right after it', `<p>${BANNER}</p><p>Wed - Fri &amp; Sun: 4 PM - 12 AM</p>`],
  ])('finds it in %s', (_label, html) => {
    expect(parseMonthBanners(html, '2026-12-31')).toEqual({months: {'2027-01': JANUARY}, incomplete: false});
  });

  test.each([
    ['cut off', 'New January Opening Hours: 3 PM \u2013 11 PM daily (exce'],
    ['a date as the exception', 'New January Opening Hours: 3 PM \u2013 11 PM daily (except 5 January).'],
    ['an end date', 'New January Opening Hours: 3 PM \u2013 11 PM daily until 20 January.'],
    ['an extra sentence', `${BANNER} Closed on 5 January.`],
    ['an extra day it cannot read', `<p>${BANNER}</p><p>Fridays from noon</p>`],
    ['an impossible time', 'New January Opening Hours: 15 PM \u2013 11 PM daily.'],
    ['no hours at all', '<h2>JANUARY HOURS</h2>'],
    ['two that disagree', `<p>${BANNER}</p><p>January Opening Hours: 1 PM - 9 PM daily</p>`],
  ])('reads nothing from a banner it does not fully understand: %s', (_label, html) => {
    expect(parseMonthBanners(html, '2026-12-31')).toEqual(INCOMPLETE);
  });

  test('a page without a banner is not a failure', () => {
    expect(parseMonthBanners('<p>Wed - Fri &amp; Sun: 4 PM - 12 AM</p><p>Opened in January 2026</p>', '2026-12-31')).toEqual(NONE);
  });

  describe('in the published schedule', () => {
    const page = (banner: string) => {
      const menu = JSON.stringify({locationWeatherSchedule: {
        weekdaysSchedule: 'Wed - Fri & Sun: 4 PM - 12 AM',
        weekendsSchedule: 'Saturday: 12 PM - 12 AM',
        currentWeatherProTips: [{relatedWeather: 'all', proTipText: 'Monday & Tuesday'}],
      }}).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return `<div data-component="megaMenu" data-json-content="${menu}"></div><p>${banner}</p>`;
    };
    const clearStored = () => {
      CacheLib.delete('qiddiyacity:lastGoodWebsiteSchedule');
      CacheLib.clearMatching('QiddiyaCity', {contains: 'getWebsiteSchedule'});
    };
    beforeEach(clearStored);
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      clearStored();
    });

    /** Published days as date -> "open-close", local time. */
    const publishedAt = async (local: string, banner: string) => {
      vi.useFakeTimers({now: new Date(`${local}:00+03:00`), toFake: ['Date']});
      const park = new QiddiyaCity() as any;
      vi.spyOn(park, 'getDashboard').mockResolvedValue({});
      vi.spyOn(park, 'fetchWebsite').mockResolvedValue({text: async () => page(banner)});
      const all = await park.buildSchedules();
      return Object.fromEntries(all.find((e: any) => e.id === 'sixflagsqiddiyacity').schedule
        .map((d: any) => [d.date, `${d.openingTime.slice(11, 16)}-${d.closingTime.slice(11, 16)}`]));
    };

    test('replaces the weekly lines in January only', async () => {
      const days = await publishedAt('2026-12-31T16:00', BANNER);
      expect(days['2026-12-31']).toBe('16:00-00:00'); // Thursday, still December
      expect(days['2027-01-01']).toBe('15:00-23:00'); // Friday
      expect(days['2027-01-02']).toBe('12:00-23:00'); // Saturday
      expect(days['2027-01-04']).toBe('15:00-23:00'); // Monday, open in January
      expect(days['2027-01-05']).toBeUndefined(); // Tuesday
    });

    test('February goes back to the weekly lines', async () => {
      const days = await publishedAt('2027-01-20T12:00', BANNER);
      expect(days['2027-01-25']).toBe('15:00-23:00'); // Monday
      expect(days['2027-01-31']).toBe('15:00-23:00'); // Sunday
      expect(days['2027-02-01']).toBeUndefined(); // Monday, closed again
      expect(days['2027-02-03']).toBe('16:00-00:00'); // Wednesday
      expect(days['2027-02-06']).toBe('12:00-00:00'); // Saturday
    });

    test('a banner it cannot read leaves the weekly lines, with a warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const days = await publishedAt('2026-12-31T16:00', 'New January Opening Hours: 3 PM \u2013 11 PM daily (exce');
      expect(days['2027-01-01']).toBe('16:00-00:00');
      expect(days['2027-01-04']).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('month banner'));
    });
  });

  test('websiteHoursOn uses the month where there is one, else the week', () => {
    const schedule = {weekly: {1: {open: '10:00', close: '18:00'}}, months: {'2027-01': {}}};
    expect(websiteHoursOn(schedule, '2027-01-04')).toBeUndefined();
    expect(websiteHoursOn(schedule, '2027-02-01')).toEqual({open: '10:00', close: '18:00'});
  });
});
