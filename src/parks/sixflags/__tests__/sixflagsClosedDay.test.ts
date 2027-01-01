import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {SixFlags} from '../sixflags.js';
import {CacheLib} from '../../../cache.js';
import type {LiveData} from '@themeparks/typelib';

/**
 * Venue-status can read "Opened" on a day the park never opens. Knott's Berry
 * Farm, 2027-01-01, shut for weather: the hours feed listed the day with
 * `isParkClosed: true`, and venue-status still turned 36 rides to "Opened" at
 * the usual opening time, every posted wait at 0.
 */

const PARK = 4;
const BUENA_PARK = {latitude: '33.84', longitude: '-118.00'};
const COASTER = 'RIDE-004-00001';
const FLAT = 'RIDE-004-00002';
const BROKEN = 'RIDE-004-00003';
const UNROSTERED = 'RIDE-004-00004';
const SHOW = 'SHOW-004-00001';

type Hours = {closed?: boolean; park?: [string, string]; haunt?: [string, string]; showtimes?: string};

function day(date: string, {closed = false, park, haunt, showtimes}: Hours = {}) {
  const block = (id: number, name: string, [from, to]: [string, string]) =>
    ({operatingTypeId: id, operatingTypeName: name, items: [{timeFrom: from, timeTo: to}]});
  return {
    date,
    isParkClosed: closed,
    venues: [],
    operatings: [...(park ? [block(24, 'Park', park)] : []), ...(haunt ? [block(25, 'Haunt', haunt)] : [])],
    shows: showtimes ? [{extLocationID: SHOW, items: [{times: showtimes}]}] : [],
  };
}

class Probe extends SixFlags {
  public days: any[] = [
    day('12/31/2026', {park: ['10:00', '22:00']}),
    day('01/01/2027', {closed: true}),
  ];
  public failing = new Set<string>();
  public hoursRequests: string[] = [];
  public poi: any[] = [{fimsId: COASTER, name: 'GhostRider', parkId: PARK, venueId: 1, location: BUENA_PARK}];
  public rides: any[] = [
    {fimsId: COASTER, status: 'Opened'},
    {fimsId: FLAT, status: 'Opened'},
    {fimsId: BROKEN, status: 'Temp Closed'},
  ];
  public shows: any[] = [];
  public waits: any[] | null = [{fimsId: COASTER, regularWaittime: {waitTime: 0}}];

  constructor() {
    super({config: {timezone: 'UTC'}});
  }

  override async getParkData(): Promise<any> {
    return [{parkId: PARK, code: 'KBF', name: "Knott's Berry Farm", waterParks: []}];
  }

  override async getPOI(): Promise<any> {
    return this.poi;
  }

  override async getVenueStatus(): Promise<any> {
    return {venues: [{venueId: 1, details: this.rides}, ...(this.shows.length ? [{venueId: 2, details: this.shows}] : [])]};
  }

  override async getWaitTimes(): Promise<any> {
    return this.waits && {venues: [{venueId: 1, details: this.waits}]};
  }

  override async getOperatingHours(_parkId: number, key: string): Promise<any> {
    this.hoursRequests.push(key);
    if (this.failing.has(key)) return null;
    const label = `${key.slice(4, 6)}/${key.slice(6, 8)}/${key.slice(0, 4)}`;
    return {dates: this.days.filter(d => d.date === label)};
  }

  public async statuses(): Promise<Record<string, string>> {
    return Object.fromEntries((await this.rows()).map(l => [l.id, l.status as string]));
  }

  public rows(): Promise<LiveData[]> {
    return this.getLiveData();
  }
}

/** Pacific wall clock in winter, as an instant. */
const at = (local: string) => vi.setSystemTime(new Date(`${local}-08:00`));

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date']});
  at('2027-01-01T12:33:00');
  CacheLib.clearByClassName('Probe');
  CacheLib.clearByClassName('SixFlags');
});

afterEach(() => {
  vi.useRealTimers();
});

const ALL_CLOSED = {[COASTER]: 'CLOSED', [FLAT]: 'CLOSED', [BROKEN]: 'CLOSED'};
const AS_THE_FEED_SAYS = {[COASTER]: 'OPERATING', [FLAT]: 'OPERATING', [BROKEN]: 'DOWN'};

describe('a day the park lists as closed, with no wait posted anywhere', () => {
  test('publishes every ride CLOSED, with no wait', async () => {
    const probe = new Probe();

    expect(await probe.statuses()).toEqual(ALL_CLOSED);
    for (const row of await probe.rows()) expect(row.queue?.STANDBY?.waitTime).toBeUndefined();
  });

  test('covers a park with no wait-times feed', async () => {
    const probe = new Probe();
    probe.waits = null;

    expect(await probe.statuses()).toEqual(ALL_CLOSED);
  });

  test('covers a show the feed reads as on, and drops its times', async () => {
    const probe = new Probe();
    probe.shows = [{fimsId: SHOW, status: 'On Time'}];
    probe.days[1] = day('01/01/2027', {closed: true, showtimes: '03:00 PM'});
    const show = (await probe.rows()).find(r => r.id === SHOW) as any;

    expect(show.status).toBe('CLOSED');
    expect(show.showtimes).toBeUndefined();
  });

  test('starts once last night\'s session is over', async () => {
    at('2027-01-01T01:00:00');
    const probe = new Probe();
    probe.days[0] = day('12/31/2026', {park: ['10:00', '01:00']});

    expect(await probe.statuses()).toEqual(ALL_CLOSED);
  });
});

describe('a wait proves the park is open, whatever the hours say', () => {
  test.each([
    ['a standby wait', {regularWaittime: {waitTime: 5}}],
    ['a Fast Lane wait', {regularWaittime: {waitTime: 0}, isFastLane: true, fastlaneWaittime: {waitTime: 5}}],
  ])('%s on one ride keeps them all', async (_what, wait) => {
    const probe = new Probe();
    probe.waits = [{fimsId: COASTER, ...wait}];

    expect(await probe.statuses()).toEqual(AS_THE_FEED_SAYS);
  });

  test('a wait on a ride missing from venue-status counts', async () => {
    const probe = new Probe();
    // No session has ended today or yesterday, so the wait is not a leftover.
    probe.days[0] = day('12/31/2026', {closed: true});
    probe.waits = [{fimsId: UNROSTERED, regularWaittime: {waitTime: 30}}];

    expect(await probe.statuses()).toEqual({...AS_THE_FEED_SAYS, [UNROSTERED]: 'OPERATING'});
  });

  test('a wait left over from last night does not', async () => {
    const probe = new Probe();
    probe.waits = [{fimsId: UNROSTERED, regularWaittime: {waitTime: 30}}];

    expect(await probe.statuses()).toEqual({...ALL_CLOSED, [UNROSTERED]: 'CLOSED'});
  });
});

describe('anything short of a listed closed day changes nothing', () => {
  test.each([
    // Six Flags Great America ran on days its hours were blanked at short notice.
    ['the day is listed with no hours', (p: Probe) => { p.days[1] = day('01/01/2027'); }],
    ['the day is not listed', (p: Probe) => { p.days.splice(1, 1); }],
    ['today\'s hours request fails', (p: Probe) => { p.failing.add('20270101'); }],
    ['yesterday\'s hours request fails', (p: Probe) => { p.failing.add('20261231'); }],
    ['a haunt event is listed for the day', (p: Probe) => { p.days[1] = day('01/01/2027', {closed: true, haunt: ['19:00', '23:00']}); }],
    ['the park has no coordinates, so its date is a guess', (p: Probe) => { p.poi = []; }],
  ])('%s', async (_when, change) => {
    const probe = new Probe();
    change(probe);

    expect(await probe.statuses()).toEqual(AS_THE_FEED_SAYS);
  });

  test.each([
    ['park hours', {park: ['10:00', '01:00']} as Hours],
    ['a haunt event', {park: ['10:00', '18:00'], haunt: ['19:00', '02:00']} as Hours],
  ])('past midnight, while last night\'s %s still run', async (_what, lastNight) => {
    at('2027-01-01T00:30:00');
    const probe = new Probe();
    probe.days[0] = day('12/31/2026', lastNight);

    expect(await probe.statuses()).toEqual(AS_THE_FEED_SAYS);
  });

  test('a show carried past midnight stays on until it ends', async () => {
    at('2027-01-01T01:10:00');
    const probe = new Probe();
    probe.shows = [{fimsId: SHOW, status: 'Not Scheduled'}];
    probe.days[0] = day('12/31/2026', {park: ['10:00', '01:00'], showtimes: '11:00 PM, 12:45 AM'});

    expect(await probe.statuses()).toEqual({...ALL_CLOSED, [SHOW]: 'OPERATING'});
  });
});

test('asks for no hours when every ride already reads closed', async () => {
  const probe = new Probe();
  probe.rides = [{fimsId: COASTER, status: 'Not Scheduled'}];
  await probe.rows();

  expect(probe.hoursRequests).toEqual([]);
});
