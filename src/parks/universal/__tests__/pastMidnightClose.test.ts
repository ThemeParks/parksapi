/**
 * Past-midnight closes on the legacy venue-hours endpoint.
 *
 * When a park runs past midnight, `/api/venues/{id}/hours` keeps the close on
 * the opening day's date, so the window comes back inverted. Seen live on
 * 2026-12-01 for New Year's Eve 2026: Universal Studios Florida and Islands of
 * Adventure close at 01:00 and Epic Universe at 00:00 on 1 January, but all
 * three rows were stamped 2026-12-31. buildSchedules dropped the whole day as
 * "malformed", and the show clock gate would have marked every show CLOSED
 * between midnight and the real close.
 */
import {describe, test, expect, vi, afterEach} from 'vitest';
import {UniversalOrlando, resolveVenueCloseMs} from '../universal.js';

// Verbatim row from the live endpoint on 2026-12-01.
const USF_NYE = {
  Date: '2026-12-31',
  OpenTimeString: '2026-12-31T09:00:00-05:00',
  CloseTimeString: '2026-12-31T01:00:00-05:00',
  EarlyEntryString: '2026-12-31T08:00:00-05:00',
  OpenTimeUnix: 1798725600,
  CloseTimeUnix: 1798696800,
  EarlyEntryUnix: 1798722000,
  VenueStatus: '',
  SpecialEntryUnix: 0,
  Holiday: false,
  IsShowScheduled: false,
};
// Same live response, trimmed to the fields the parser reads.
const EPIC_NYE = {
  Date: '2026-12-31',
  OpenTimeString: '2026-12-31T10:00:00-05:00',
  CloseTimeString: '2026-12-31T00:00:00-05:00',
  EarlyEntryString: '2026-12-31T09:00:00-05:00',
  VenueStatus: '',
};
// Constructed: an ordinary day either side.
const USF_JAN1 = {
  Date: '2027-01-01',
  OpenTimeString: '2027-01-01T09:00:00-05:00',
  CloseTimeString: '2027-01-01T21:00:00-05:00',
  VenueStatus: '',
};
const EPIC_DEC30 = {
  Date: '2026-12-30',
  OpenTimeString: '2026-12-30T09:00:00-05:00',
  CloseTimeString: '2026-12-30T21:00:00-05:00',
  VenueStatus: '',
};
const EPIC_JAN1 = {
  Date: '2027-01-01',
  OpenTimeString: '2027-01-01T09:00:00-05:00',
  CloseTimeString: '2027-01-01T21:00:00-05:00',
  VenueStatus: '',
};

const ms = (iso: string) => new Date(iso).getTime();

describe('resolveVenueCloseMs', () => {
  test('rolls a small-hours close on the opening date forward one day', () => {
    expect(resolveVenueCloseMs(ms(USF_NYE.OpenTimeString), USF_NYE.CloseTimeString))
      .toBe(ms('2027-01-01T01:00:00-05:00'));
  });

  test('treats a 00:00 close as midnight at the end of the day', () => {
    expect(resolveVenueCloseMs(ms(EPIC_NYE.OpenTimeString), EPIC_NYE.CloseTimeString))
      .toBe(ms('2027-01-01T00:00:00-05:00'));
  });

  test('leaves an ordinary same-day close untouched', () => {
    expect(resolveVenueCloseMs(ms('2026-12-30T09:00:00-05:00'), '2026-12-30T21:00:00-05:00'))
      .toBe(ms('2026-12-30T21:00:00-05:00'));
  });

  test('keeps an already-correct next-day close as is', () => {
    expect(resolveVenueCloseMs(ms('2026-12-31T09:00:00-05:00'), '2027-01-01T01:00:00-05:00'))
      .toBe(ms('2027-01-01T01:00:00-05:00'));
  });

  test('keeps the wall-clock close across the autumn DST change', () => {
    // 1 November 2026 has 25 hours in Orlando. Adding 24h would publish 01:00.
    expect(resolveVenueCloseMs(ms('2026-10-31T09:00:00-04:00'), '2026-10-31T02:00:00-04:00'))
      .toBe(ms('2026-11-01T02:00:00-05:00'));
  });

  test('keeps the wall-clock close across the spring DST change', () => {
    // 14 March 2027 has 23 hours in Orlando. Adding 24h would publish 04:00.
    expect(resolveVenueCloseMs(ms('2027-03-13T09:00:00-05:00'), '2027-03-13T03:00:00-05:00'))
      .toBe(ms('2027-03-14T03:00:00-04:00'));
  });

  test('reads the close hour in Eastern time whatever offset the string carries', () => {
    // 06:00Z is 01:00 Eastern on 31 December.
    expect(resolveVenueCloseMs(ms(USF_NYE.OpenTimeString), '2026-12-31T06:00:00Z'))
      .toBe(ms('2027-01-01T01:00:00-05:00'));
  });

  test('still rejects an inverted window whose close is not in the small hours', () => {
    expect(resolveVenueCloseMs(ms('2026-08-29T17:00:00-04:00'), '2026-08-29T09:00:00-04:00')).toBeNaN();
    expect(resolveVenueCloseMs(ms('2026-08-29T09:00:00-04:00'), '2026-08-29T06:00:00-04:00')).toBeNaN();
  });

  test('rejects a close equal to the open, even at midnight', () => {
    // 00:00/00:00 is a common "no hours" placeholder; it must not become a
    // 24-hour operating day.
    expect(resolveVenueCloseMs(ms('2026-08-29T00:00:00-04:00'), '2026-08-29T00:00:00-04:00')).toBeNaN();
    expect(resolveVenueCloseMs(ms('2026-08-29T09:00:00-04:00'), '2026-08-29T09:00:00-04:00')).toBeNaN();
  });

  test('rejects a close dated before the opening day', () => {
    expect(resolveVenueCloseMs(ms('2026-12-31T09:00:00-05:00'), '2026-12-30T01:00:00-05:00')).toBeNaN();
  });

  test('rejects a rolled window longer than any real late night', () => {
    // 06:00 open, 05:59 close would become a 23h59m day.
    expect(resolveVenueCloseMs(ms('2026-12-31T06:00:00-05:00'), '2026-12-31T05:59:00-05:00')).toBeNaN();
  });

  test('rejects missing or unparseable input', () => {
    expect(resolveVenueCloseMs(ms('2026-12-31T09:00:00-05:00'), undefined)).toBeNaN();
    expect(resolveVenueCloseMs(ms('2026-12-31T09:00:00-05:00'), 'not-a-date')).toBeNaN();
    expect(resolveVenueCloseMs(NaN, USF_NYE.CloseTimeString)).toBeNaN();
  });
});

describe('Universal Orlando New Year\'s Eve hours', () => {
  function park(byVenue: Record<string, any[]>, shows: any[] = []) {
    const p: any = new UniversalOrlando();
    p.getVenueSchedule = async (venueId: string) => byVenue[venueId] ?? [];
    p.getEventNights = async () => [];
    p._init = async () => undefined;
    p.getWaitTimes = async () => [];
    p.getVirtualQueueStates = async () => [];
    p.getPlaces = async () => [];
    p.getShowList = async () => shows;
    return p;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  test('publishes the day with the close on 1 January instead of dropping it', async () => {
    // 10010 = USF, 24000 = Epic Universe (legacy venue ids).
    const p = park({'10010': [USF_NYE], '24000': [EPIC_NYE]});
    const schedules = await p.getSchedules();

    const usf = schedules.find((s: any) => s.id === 'uor.usf');
    const usfOp = usf.schedule.find((d: any) => d.date === '2026-12-31' && d.type === 'OPERATING');
    expect(usfOp).toMatchObject({
      openingTime: '2026-12-31T09:00:00-05:00',
      closingTime: '2027-01-01T01:00:00-05:00',
    });
    expect(usf.schedule.find((d: any) => d.date === '2026-12-31' && d.type === 'EXTRA_HOURS')).toMatchObject({
      openingTime: '2026-12-31T08:00:00-05:00',
      closingTime: '2026-12-31T09:00:00-05:00',
    });

    const epic = schedules.find((s: any) => s.id === 'uor.eu');
    expect(epic.schedule.find((d: any) => d.date === '2026-12-31' && d.type === 'OPERATING')).toMatchObject({
      openingTime: '2026-12-31T10:00:00-05:00',
      closingTime: '2027-01-01T00:00:00-05:00',
    });
  });

  test('the clock gate counts 00:30 on 1 January as open, and 01:30 as closed', async () => {
    const p = park({'10010': [USF_NYE, USF_JAN1]});
    expect(await p.isParkOperatingNow('uor.usf', new Date('2027-01-01T00:30:00-05:00'))).toBe(true);
    expect(await p.isParkOperatingNow('uor.usf', new Date('2027-01-01T01:30:00-05:00'))).toBe(false);
  });

  test('just after a past-midnight close, the nearest window is the late night, not the next day', async () => {
    const p = park({'10010': [USF_NYE, USF_JAN1]});
    const day = await p.resolveParkDay('uor.usf', new Date('2027-01-01T01:10:00-05:00'));
    expect(day.operating).toBe(false);
    expect(day.window.closesAt).toBe(ms('2027-01-01T01:00:00-05:00'));
  });

  test('a show that started just before a past-midnight close keeps its grace hour', async () => {
    // Epic closes at 00:00 on NYE; its closing show starts at 23:55 and is
    // still running at 00:20. Same shape as an ordinary night (21:00 close,
    // show 20:55, checked 21:20), which reads OPERATING.
    const show = {
      show_id: 'uor.eu.shows.celestialgoodnight', resort_area_code: 'UOR',
      venue_id: 'uor.eu', name: 'Universal Celestial Goodnight', status: 'CLOSED',
      show_externally: true,
      show_times: [{show_time_id: '0', status: 'ENABLED', start_time: '2026-12-31T23:55:00-05:00'}],
    };
    const p = park({
      '10010': [USF_NYE, USF_JAN1],
      '10000': [USF_NYE, USF_JAN1],
      '24000': [EPIC_DEC30, EPIC_NYE, EPIC_JAN1],
      '13801': [EPIC_DEC30, EPIC_JAN1],
    }, [show]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:20:00-05:00'));
    const rows = await p.getLiveData();
    vi.useRealTimers();
    const row = rows.find((r: any) => r.id === 'uor.eu.shows.celestialgoodnight');
    expect(row.status).toBe('OPERATING');
  });
});
