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
import {describe, test, expect} from 'vitest';
import {UniversalOrlando, resolveVenueCloseMs} from '../universal.js';

// Verbatim rows from the live endpoint on 2026-12-01.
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
const EPIC_NYE = {
  Date: '2026-12-31',
  OpenTimeString: '2026-12-31T10:00:00-05:00',
  CloseTimeString: '2026-12-31T00:00:00-05:00',
  EarlyEntryString: '2026-12-31T09:00:00-05:00',
  VenueStatus: '',
};
const USF_JAN1 = {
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

  test('still rejects an inverted window whose close is not in the small hours', () => {
    expect(resolveVenueCloseMs(ms('2026-08-29T17:00:00-04:00'), '2026-08-29T09:00:00-04:00')).toBeNaN();
    expect(resolveVenueCloseMs(ms('2026-08-29T09:00:00-04:00'), '2026-08-29T06:00:00-04:00')).toBeNaN();
  });

  test('rejects a close equal to the open', () => {
    expect(resolveVenueCloseMs(ms('2026-08-29T09:00:00-04:00'), '2026-08-29T09:00:00-04:00')).toBeNaN();
  });

  test('rejects missing or unparseable input', () => {
    expect(resolveVenueCloseMs(ms('2026-12-31T09:00:00-05:00'), undefined)).toBeNaN();
    expect(resolveVenueCloseMs(ms('2026-12-31T09:00:00-05:00'), 'not-a-date')).toBeNaN();
    expect(resolveVenueCloseMs(NaN, USF_NYE.CloseTimeString)).toBeNaN();
  });
});

describe('Universal Orlando New Year\'s Eve hours', () => {
  function park(byVenue: Record<string, any[]>) {
    const p: any = new UniversalOrlando();
    p.getVenueSchedule = async (venueId: string) => byVenue[venueId] ?? [];
    p.getEventNights = async () => [];
    p._init = async () => undefined;
    return p;
  }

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
    expect(await p.isParkOperatingNow('10010', new Date('2027-01-01T00:30:00-05:00'))).toBe(true);
    expect(await p.isParkOperatingNow('10010', new Date('2027-01-01T01:30:00-05:00'))).toBe(false);
  });
});
