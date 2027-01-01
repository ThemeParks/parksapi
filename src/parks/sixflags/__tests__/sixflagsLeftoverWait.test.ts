import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {SixFlags} from '../sixflags.js';
import {CacheLib} from '../../../cache.js';
import type {LiveData} from '@themeparks/typelib';

/**
 * A ride missing from venue-status is read from its posted wait alone, and
 * the vendor does not clear that wait when the park shuts. Kings Island,
 * 2026-12-30 and 2026-12-31: Orion (2 minutes), Charlie Brown's Rushing
 * River Log Ride (67) and Adventure Express (15) each posted one wait in the
 * evening and were published as open until the feed's 06:05 reset, hours
 * after the rest of the park closed.
 */

const PARK = 20;
const MASON = {latitude: '39.34', longitude: '-84.27'};
const ROSTERED = 'RIDE-020-00001';
const LEFTOVER = 'RIDE-020-00327';

type Hours = {open?: string; close?: string; haunt?: [string, string]};

function day(date: string, {open, close, haunt}: Hours = {}) {
  const block = (id: number, name: string, from: string, to: string) =>
    ({operatingTypeId: id, operatingTypeName: name, items: [{timeFrom: from, timeTo: to}]});
  return {
    date,
    isParkClosed: !open,
    venues: [],
    operatings: [
      ...(open && close ? [block(24, 'Park', open, close)] : []),
      ...(haunt ? [block(25, 'Haunt', ...haunt)] : []),
    ],
  };
}

class Probe extends SixFlags {
  public days: any[] = [];
  /** Day keys (YYYYMMDD) whose hours request fails. */
  public failing = new Set<string>();
  public hoursRequests: string[] = [];
  public poi: any[] = [{fimsId: ROSTERED, name: 'Mystic Timbers', parkId: PARK, venueId: 1, location: MASON}];
  public leftover: Record<string, unknown> = {regularWaittime: {waitTime: 2}};
  public roster: any[] = [{fimsId: ROSTERED, status: 'Not Scheduled'}];

  constructor() {
    super({config: {timezone: 'UTC'}});
  }

  override async getParkData(): Promise<any> {
    return [{parkId: PARK, code: 'KI', name: 'Kings Island', waterParks: []}];
  }

  override async getPOI(): Promise<any> {
    return this.poi;
  }

  override async getVenueStatus(): Promise<any> {
    return {venues: [{venueId: 1, details: this.roster}]};
  }

  override async getWaitTimes(): Promise<any> {
    return {venues: [{venueId: 1, details: [{fimsId: LEFTOVER, name: 'Orion', ...this.leftover}]}]};
  }

  override async getOperatingHours(_parkId: number, key: string): Promise<any> {
    this.hoursRequests.push(key);
    if (this.failing.has(key)) return null;
    const label = `${key.slice(4, 6)}/${key.slice(6, 8)}/${key.slice(0, 4)}`;
    return {dates: this.days.filter(d => d.date === label)};
  }

  public async ride(id = LEFTOVER): Promise<LiveData | undefined> {
    return (await this.getLiveData()).find(l => l.id === id);
  }
}

/** Kings Island's published hours around the two nights. */
function kingsIsland(): Probe {
  const probe = new Probe();
  probe.days = [
    day('12/30/2026', {open: '17:00', close: '22:00'}),
    day('12/31/2026', {open: '17:00', close: '00:00'}),
    day('01/01/2027'),
  ];
  return probe;
}

/** Eastern wall clock in winter, as an instant. */
const at = (local: string) => vi.setSystemTime(new Date(`${local}-05:00`));

beforeEach(() => {
  vi.useFakeTimers({toFake: ['Date']});
  CacheLib.clearByClassName('Probe');
  CacheLib.clearByClassName('SixFlags');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('a wait left on a ride with no status', () => {
  test.each([
    ['the minute the park closes', '2026-12-30T22:00:00'],
    ['before midnight', '2026-12-30T23:30:00'],
    ['after midnight, with the park opening again that day', '2026-12-31T03:00:00'],
    ['after a close at midnight, with the next day shut', '2027-01-01T01:13:00'],
  ])('is CLOSED with no wait: %s', async (_when, local) => {
    at(local);
    const ride = await kingsIsland().ride();

    expect(ride?.status).toBe('CLOSED');
    expect(ride?.queue?.STANDBY?.waitTime).toBeUndefined();
  });

  test('drops the Fast Lane wait with it', async () => {
    at('2026-12-30T23:30:00');
    const probe = kingsIsland();
    probe.leftover = {regularWaittime: {waitTime: 67}, isFastLane: true, fastlaneWaittime: {waitTime: 15}};

    expect((await probe.ride())?.queue?.PAID_STANDBY).toBeUndefined();
  });

  test('covers a rostered ride whose status is blank', async () => {
    at('2026-12-30T23:30:00');
    const probe = kingsIsland();
    probe.roster = [{fimsId: LEFTOVER, status: ''}];

    expect((await probe.ride())?.status).toBe('CLOSED');
  });
});

describe('a wait on a ride with no status still counts', () => {
  test.each([
    ['during park hours', '2026-12-30T19:50:00'],
    ['the minute before closing', '2026-12-30T21:59:00'],
    ['in a session that runs to midnight', '2026-12-31T23:59:00'],
    ['shortly before opening, when early entry runs', '2026-12-31T16:00:00'],
  ])('%s', async (_when, local) => {
    at(local);
    const ride = await kingsIsland().ride();

    expect(ride?.status).toBe('OPERATING');
    expect(ride?.queue?.STANDBY?.waitTime).toBe(2);
  });

  test('past midnight while last night\'s session runs', async () => {
    at('2026-12-31T00:30:00');
    const probe = kingsIsland();
    probe.days[0] = day('12/30/2026', {open: '09:00', close: '01:00'});

    expect((await probe.ride())?.status).toBe('OPERATING');
  });

  test('during a haunt event that outlasts the park', async () => {
    at('2026-12-31T00:30:00');
    const probe = kingsIsland();
    probe.days[0] = day('12/30/2026', {open: '10:00', close: '18:00', haunt: ['19:00', '01:00']});

    expect((await probe.ride())?.status).toBe('OPERATING');
  });

  test('between the park closing and a haunt event opening', async () => {
    at('2026-12-30T18:30:00');
    const probe = kingsIsland();
    probe.days[0] = day('12/30/2026', {open: '10:00', close: '18:00', haunt: ['19:00', '01:00']});

    expect((await probe.ride())?.status).toBe('OPERATING');
  });
});

describe('without evidence that the session ended, nothing changes', () => {
  test.each([
    ['today', '20261231'],
    ['yesterday', '20261230'],
  ])('the hours request for %s fails', async (_which, key) => {
    at('2026-12-31T03:00:00');
    const probe = kingsIsland();
    probe.failing.add(key);

    expect((await probe.ride())?.status).toBe('OPERATING');
  });

  test('the hours leave today out', async () => {
    at('2026-12-31T03:00:00');
    const probe = kingsIsland();
    probe.days.splice(1, 1);

    expect((await probe.ride())?.status).toBe('OPERATING');
  });

  test('the park has no coordinates, so its clock is a guess', async () => {
    at('2026-12-30T23:30:00');
    const probe = kingsIsland();
    probe.poi = [];

    expect((await probe.ride())?.status).toBe('OPERATING');
  });
});

describe('scope', () => {
  test('a ride the feed calls Opened stays open after hours', async () => {
    at('2026-12-30T23:30:00');
    const probe = kingsIsland();
    probe.roster = [{fimsId: ROSTERED, status: 'Opened'}];

    expect((await probe.ride(ROSTERED))?.status).toBe('OPERATING');
  });

  test('asks for no hours when no blank ride posts a wait', async () => {
    at('2026-12-30T23:30:00');
    const probe = kingsIsland();
    probe.leftover = {regularWaittime: {waitTime: 0}};
    await probe.ride();

    expect(probe.hoursRequests).toEqual([]);
  });
});
