/**
 * Park hours from the resort-areas `/park-hours` endpoint.
 *
 * In December 2026 the legacy `/venues/{id}/hours` endpoint stopped at
 * 31 December for the Orlando parks, while `/park-hours` carried the same
 * parks into 2027. The fixture holds real days from both resorts, captured
 * 2026-12-26 and trimmed to a few dates.
 */
import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'fs';
import {CacheLib} from '../../../cache.js';
import {UniversalOrlando, UniversalStudios} from '../universal.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/parkHours.json', import.meta.url), 'utf8'),
);
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** One legacy day, so a fallback is recognisable by its 11:00 opening. */
const LEGACY_DAY = {
  Date: '2026-12-26',
  VenueStatus: '',
  OpenTimeString: '2026-12-26T11:00:00-05:00',
  CloseTimeString: '2026-12-26T17:00:00-05:00',
};

function stub(park: any, body: unknown) {
  park.udxBase = 'https://udx.invalid';
  park.getEventNights = async () => [];
  park._init = async () => undefined;
  park.fetchParkHours = vi.fn(async () => {
    if (body instanceof Error) throw body;
    return {json: async () => copy(body)};
  });
  park.getVenueSchedule = vi.fn(async () => [LEGACY_DAY]);
  return park;
}
const orlando = (body: unknown = fixture.orlando) => stub(new UniversalOrlando(), body);
const hollywood = (body: unknown = fixture.hollywood) => stub(new UniversalStudios(), body);

async function rows(park: any, id: string, date?: string): Promise<any[]> {
  const all = (await park.getSchedules()).find((s: any) => s.id === id)!.schedule;
  return date ? all.filter((r: any) => r.date === date) : all;
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  CacheLib.clearByClassName('UniversalOrlando', {includePersistent: true});
  CacheLib.clearByClassName('UniversalStudios', {includePersistent: true});
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('schedules from /park-hours', () => {
  test('publishes 2027 days the legacy endpoint no longer has', async () => {
    const park = orlando();
    expect(await rows(park, 'uor.ioa', '2027-01-31')).toEqual([
      {date: '2027-01-31', type: 'OPERATING', openingTime: '2027-01-31T09:00:00-05:00', closingTime: expect.any(String)},
      {date: '2027-01-31', type: 'EXTRA_HOURS', openingTime: '2027-01-31T08:00:00-05:00', closingTime: '2027-01-31T09:00:00-05:00'},
    ]);
    expect(await rows(park, 'uor.usf', '2027-01-31')).toHaveLength(1);
    expect(await rows(park, 'uor.eu', '2027-01-31')).toHaveLength(2);
    expect(park.getVenueSchedule).not.toHaveBeenCalled();
    expect(park.fetchParkHours).toHaveBeenCalledTimes(1);
  });

  test('keeps a past-midnight close on the following date', async () => {
    const nye = await rows(orlando(), 'uor.usf', '2026-12-31');
    expect(nye).toEqual([
      {date: '2026-12-31', type: 'OPERATING', openingTime: '2026-12-31T09:00:00-05:00', closingTime: '2027-01-01T01:00:00-05:00'},
    ]);
  });

  test('converts Hollywood to Pacific time', async () => {
    expect(await rows(hollywood(), 'ush.ush', '2026-12-31')).toEqual([
      {date: '2026-12-31', type: 'OPERATING', openingTime: '2026-12-31T09:00:00-08:00', closingTime: '2027-01-01T02:00:00-08:00'},
      {date: '2026-12-31', type: 'EXTRA_HOURS', openingTime: '2026-12-31T08:00:00-08:00', closingTime: '2026-12-31T09:00:00-08:00'},
    ]);
  });

  test('a seasonal closure publishes no hours and does not fall back', async () => {
    const park = orlando();
    expect(await rows(park, 'uor.vb')).toEqual([]);
    expect(park.getVenueSchedule).not.toHaveBeenCalled();
  });

  test('ignores the Early Park Access block', async () => {
    // It opens ten minutes before Early Access; 07:50 must not be published.
    const times = (await rows(orlando(), 'uor.eu', '2026-12-26')).map(r => r.openingTime);
    expect(times).toEqual(['2026-12-26T09:00:00-05:00', '2026-12-26T08:00:00-05:00']);
  });

  test('ignores the HHN block, which covers the whole day as well as the night', async () => {
    const park = orlando(fixture.orlandoOctober);
    expect(await rows(park, 'uor.usf', '2026-10-07')).toEqual([
      {date: '2026-10-07', type: 'OPERATING', openingTime: '2026-10-07T09:00:00-04:00', closingTime: '2026-10-07T17:00:00-04:00'},
    ]);
  });

  test('publishes UO Nights as a ticketed event beside unchanged park hours', async () => {
    const park = orlando(fixture.orlandoOctober);
    expect(await rows(park, 'uor.eu', '2026-10-17')).toEqual([
      {date: '2026-10-17', type: 'OPERATING', openingTime: '2026-10-17T09:00:00-04:00', closingTime: '2026-10-17T20:00:00-04:00'},
      {date: '2026-10-17', type: 'EXTRA_HOURS', openingTime: '2026-10-17T08:00:00-04:00', closingTime: '2026-10-17T09:00:00-04:00'},
      {date: '2026-10-17', type: 'TICKETED_EVENT', openingTime: '2026-10-17T20:00:00-04:00', closingTime: '2026-10-18T00:00:00-04:00', description: 'UO Nights'},
    ]);
  });

  test('an event that starts before the park closes leaves the closing time alone', async () => {
    expect((await rows(orlando(fixture.orlandoOctober), 'uor.eu', '2026-11-06')).map(r => [r.type, r.openingTime, r.closingTime])).toEqual([
      ['OPERATING', '2026-11-06T10:00:00-05:00', '2026-11-06T20:00:00-05:00'],
      ['EXTRA_HOURS', '2026-11-06T09:00:00-05:00', '2026-11-06T10:00:00-05:00'],
      ['TICKETED_EVENT', '2026-11-06T19:00:00-05:00', '2026-11-07T00:00:00-05:00'],
    ]);
  });

  test('an event night belongs only to the park that lists it', async () => {
    const all = await orlando(fixture.orlandoOctober).getSchedules();
    const withEvents = all.filter((s: any) => s.schedule.some((r: any) => r.type === 'TICKETED_EVENT'));
    expect(withEvents.map((s: any) => s.id)).toEqual(['uor.eu']);
  });

  /** The October fixture with its first UO Nights block changed. */
  const withEvent = (change: object) => {
    const body = copy(fixture.orlandoOctober);
    const block = body.find((p: any) => p.place_id === 'uor.eu').calendar[0].operating_hours
      .find((b: any) => b.type_name === 'UO Nights');
    Object.assign(block, change);
    return body;
  };
  const eventRows = async (body: unknown) =>
    (await rows(orlando(body), 'uor.eu', '2026-10-17')).filter(r => r.type === 'TICKETED_EVENT');

  test('an event running past midnight closes on the following date', async () => {
    expect(await eventRows(withEvent({end_time: '2026-10-18T05:30:00.000Z'}))).toEqual([
      expect.objectContaining({date: '2026-10-17', closingTime: '2026-10-18T01:30:00-04:00'}),
    ]);
  });

  test.each([
    ['not for publication', {is_hidden: true}],
    ['without an end', {end_time: null}],
    ['ending before it starts', {end_time: '2026-10-17T20:00:00.000Z'}],
    ['covering the day as well as the night', {start_time: '2026-10-17T13:00:00.000Z'}],
  ])('leaves out an event block %s, and keeps the park hours', async (_name, change) => {
    const body = withEvent(change);
    expect(await eventRows(body)).toEqual([]);
    expect(await rows(orlando(body), 'uor.eu', '2026-10-17')).toHaveLength(2);
  });

  test('the event does not open the park in the show clock gate', async () => {
    const park = orlando(fixture.orlandoOctober);
    expect(await park.isParkOperatingNow('uor.eu', new Date('2026-10-17T19:00:00-04:00'))).toBe(true);
    expect(await park.isParkOperatingNow('uor.eu', new Date('2026-10-17T22:00:00-04:00'))).toBe(false);
  });

  test('on the legacy fallback the park keeps its hours and has no event nights', async () => {
    const all = await rows(orlando(new Error('403')), 'uor.eu');
    expect(all.map(r => r.type)).toEqual(['OPERATING']);
  });

  test('Hollywood publishes no ticketed event from park hours', async () => {
    const all = await rows(hollywood(), 'ush.ush');
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter(r => r.type === 'TICKETED_EVENT')).toEqual([]);
  });

  test('never publishes a Buyout block', async () => {
    // Real Buyout day, seen on the Upper Lot; read here as the park's own.
    const body = copy(fixture.hollywood);
    const lot = body.find((p: any) => p.place_id === 'ush.upper_lot');
    expect(JSON.stringify(lot)).toContain('Buyout');
    body.find((p: any) => p.place_id === 'ush.ush').calendar = lot.calendar;
    const day = await rows(hollywood(body), 'ush.ush', '2027-01-22');
    expect(day.map(r => [r.type, r.closingTime])).toEqual([
      ['OPERATING', '2027-01-22T18:00:00-08:00'],
      ['EXTRA_HOURS', '2027-01-22T10:00:00-08:00'],
    ]);
  });

  test('does not publish a Regular block marked hidden', async () => {
    const body = copy(fixture.orlando);
    const day = body.find((p: any) => p.place_id === 'uor.usf').calendar
      .find((d: any) => d.business_date === '2027-01-01');
    day.operating_hours[0].is_hidden = true;
    expect(await rows(orlando(body), 'uor.usf', '2027-01-01')).toEqual([]);
  });
});

describe('fallback to the legacy endpoint', () => {
  const renamed = () => {
    const body = copy(fixture.orlando);
    for (const place of body) for (const day of place.calendar) {
      for (const block of day.operating_hours) block.type_name = 'Renamed';
    }
    return body;
  };
  test.each([
    ['the request fails', () => new Error('500')],
    ['the body is not a list', () => ({title: 'validation error'})],
    ['the park is missing', () => []],
    ['the calendar is empty', () => [{place_id: 'uor.usf', calendar: []}]],
    ['no day has readable hours', renamed],
  ])('when %s', async (_name, body) => {
    const park = orlando(body());
    expect(await rows(park, 'uor.usf')).toEqual([
      expect.objectContaining({type: 'OPERATING', openingTime: '2026-12-26T11:00:00-05:00'}),
    ]);
    expect(park.getVenueSchedule).toHaveBeenCalledWith('10010');
    expect(warn).toHaveBeenCalled();
  });

  test('is per park: one bad calendar leaves the others on the new endpoint', async () => {
    const body = copy(fixture.orlando);
    body.find((p: any) => p.place_id === 'uor.eu').calendar = [];
    const park = orlando(body);
    await park.getSchedules();
    expect(park.getVenueSchedule.mock.calls).toEqual([['24000']]);
  });

  test('a failure is not cached: the next read uses the new endpoint again', async () => {
    const park = orlando(new Error('500'));
    await park.getSchedules();
    park.fetchParkHours = async () => ({json: async () => copy(fixture.orlando)});
    expect(await rows(park, 'uor.usf', '2027-01-31')).toHaveLength(1);
  });

  test('goes straight to legacy when the UDX API is not configured', async () => {
    const park = orlando();
    park.udxBase = '';
    await park.getSchedules();
    expect(park.fetchParkHours).not.toHaveBeenCalled();
    expect(park.getVenueSchedule).toHaveBeenCalledTimes(4);
  });
});

describe('show clock gate reads the same hours', () => {
  const at = (iso: string) => new Date(iso);

  test('open and shut on a 2027 day the legacy endpoint lacks', async () => {
    const park = orlando();
    expect(await park.isParkOperatingNow('uor.usf', at('2027-01-02T12:00:00-05:00'))).toBe(true);
    expect(await park.isParkOperatingNow('uor.usf', at('2027-01-02T03:00:00-05:00'))).toBe(false);
    expect(park.getVenueSchedule).not.toHaveBeenCalled();
  });

  test('stays open past midnight on New Year\'s Eve', async () => {
    const park = orlando();
    expect(await park.isParkOperatingNow('uor.ioa', at('2027-01-01T00:30:00-05:00'))).toBe(true);
    expect(await park.isParkOperatingNow('uor.ioa', at('2027-01-01T01:30:00-05:00'))).toBe(false);
  });

  test('counts early entry as open', async () => {
    expect(await orlando().isParkOperatingNow('uor.ioa', at('2027-01-02T08:30:00-05:00'))).toBe(true);
  });

  test('a seasonal closure is a confident shut', async () => {
    expect(await orlando().isParkOperatingNow('uor.vb', at('2027-01-02T12:00:00-05:00'))).toBe(false);
  });

  test('a current day with no readable hours leaves shows ungated', async () => {
    const body = copy(fixture.orlando);
    body.find((p: any) => p.place_id === 'uor.usf').calendar
      .find((d: any) => d.business_date === '2027-01-02').operating_hours = [];
    expect(await orlando(body).isParkOperatingNow('uor.usf', at('2027-01-02T03:00:00-05:00'))).toBe(true);
  });
});

describe('fetchParkHours request', () => {
  afterEach(() => vi.useRealTimers());

  test('asks for yesterday to 190 days ahead, in the park\'s own dates', async () => {
    vi.useFakeTimers({toFake: ['Date']});
    // 01:30 on 1 January in Orlando, still 31 December in Hollywood.
    vi.setSystemTime(new Date('2027-01-01T06:30:00Z'));
    const range = (park: any) => {
      park.udxBase = 'https://udx.invalid';
      return park.parkHoursRange();
    };
    expect(range(new UniversalOrlando())).toEqual({start_date: '2026-12-31', end_date: '2027-07-10'});
    expect(range(new UniversalStudios())).toEqual({start_date: '2026-12-30', end_date: '2027-07-09'});
  });
});
