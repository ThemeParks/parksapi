import {describe, test, expect, vi, afterEach} from 'vitest';
import {Everland, SCHEDULE_DAYS, isScheduleRefusal, mapStatus} from '../everland.js';
import {HttpTransportError, setHttpTransport} from '../../../http.js';

type OpenTimeAnswer = Array<{openTime: string; closeTime: string}> | Error;

const httpError = (status: number, text: string) =>
  new Error(`GET https://example.invalid/parkOpenTime: HTTP request not OK: ${status} ${text}`, {
    cause: new Error(`HTTP request not OK: ${status} ${text}\n  URL: GET https://example.invalid/parkOpenTime\n`),
  });

const openHours = (openTime = '10:00', closeTime = '20:00'): OpenTimeAnswer => [{openTime, closeTime}];

class ScheduleProbe extends Everland {
  public asked: Array<{salesDate: string; parkKindCd: string}> = [];

  constructor(private readonly answer: (index: number, salesDate: string, parkKindCd: string) => OpenTimeAnswer) {
    super();
  }

  override async fetchParkOpenTime(salesDate: string, parkKindCd: string): Promise<any> {
    const result = this.answer(this.asked.length, salesDate, parkKindCd);
    this.asked.push({salesDate, parkKindCd});
    if (result instanceof Error) throw result;
    return {json: async () => result};
  }

  public schedules() {
    return (this as any).buildSchedules();
  }
}

afterEach(() => {
  setHttpTransport(null);
  vi.restoreAllMocks();
});

// DOWN means "meant to be running and is not": a weather hold, an inspection.
// CLOSED means "not meant to be running": a seasonal suspension, a private hire.
// A ride the park has suspended for the whole season is not interrupted, so it
// must never read DOWN.
describe('Everland operStatusCd mapping', () => {
  test.each([
    ['OPEN', 'OPERATING'],
    ['RSVP', 'OPERATING'],
  ])('%s is %s', (code, expected) => {
    expect(mapStatus(code)).toBe(expected);
  });

  test.each([
    ['RAIN', 'heavy rain'],
    ['SNOW', 'snow'],
    ['THUN', 'thunderstorm'],
    ['WIND', 'heavy wind'],
    ['LTMP', 'low temperature'],
    ['HTMP', 'high temperature'],
    ['PMCH', 'PM inspection'],
  ])('%s (%s) is DOWN', (code) => {
    expect(mapStatus(code)).toBe('DOWN');
  });

  test.each([
    ['SMMR', 'summer suspension'],
    ['WNTR', 'winter suspension'],
    ['RNTR', 'suspension by renting (private event)'],
    ['CLOS', 'closed'],
    ['OVER', 'over'],
    ['STND', 'standby'],
    ['PEND', 'pending'],
  ])('%s (%s) is CLOSED', (code) => {
    expect(mapStatus(code)).toBe('CLOSED');
  });

  test('CONR is REFURBISHMENT', () => {
    expect(mapStatus('CONR')).toBe('REFURBISHMENT');
  });

  test.each(['', 'ZZZZ', 'open'])('an unknown or malformed code %j is CLOSED, never a guess at open', (code) => {
    expect(mapStatus(code)).toBe('CLOSED');
  });
});

describe('isScheduleRefusal', () => {
  test.each([
    [403, 'Forbidden'],
    [302, 'Found'],
  ])('HTTP %i from the HTTP layer is a refusal', (status, text) => {
    expect(isScheduleRefusal(httpError(status, text))).toBe(true);
  });

  test('a 403 or 302 wrapped in a cause chain is a refusal', () => {
    expect(isScheduleRefusal(new Error('schedule failed', {cause: httpError(403, 'Forbidden')}))).toBe(true);
    expect(isScheduleRefusal(new Error('schedule failed', {cause: httpError(302, 'Found')}))).toBe(true);
  });

  test('an HttpTransportError on the cause chain is a refusal', () => {
    expect(isScheduleRefusal(new HttpTransportError('redirect refused'))).toBe(true);
    expect(
      isScheduleRefusal(new Error('outer', {cause: new HttpTransportError('redirect refused')})),
    ).toBe(true);
  });

  test.each([
    [400, 'Bad Request'],
    [404, 'Not Found'],
    [429, 'Too Many Requests'],
    [500, 'Server Error'],
    [4030, 'Odd'],
  ])('HTTP %i is not a refusal', (status, text) => {
    expect(isScheduleRefusal(httpError(status, text))).toBe(false);
  });

  test.each([[null], [undefined], ['HTTP request not OK: 403'], [new Error('fetch failed')]])(
    'non-refusal value %j returns false',
    (value) => {
      expect(isScheduleRefusal(value)).toBe(false);
    },
  );
});

describe('Everland buildSchedules', () => {
  test('publishes operating hours for both parks across SCHEDULE_DAYS', async () => {
    const probe = new ScheduleProbe(() => openHours());
    const schedules = await probe.schedules();
    expect(probe.asked).toHaveLength(SCHEDULE_DAYS * 2);
    expect(schedules.map((s: any) => s.id)).toEqual(['everland', 'caribbeanbay']);
    expect(schedules[0].schedule).toHaveLength(SCHEDULE_DAYS);
    expect(schedules[1].schedule).toHaveLength(SCHEDULE_DAYS);
    expect(schedules[0].schedule[0]).toMatchObject({type: 'OPERATING'});
    expect(schedules[0].schedule[0].openingTime).toMatch(/T10:00:00\+09:00$/);
    expect(schedules[0].schedule[0].closingTime).toMatch(/T20:00:00\+09:00$/);
  });

  test.each([
    ['HTTP 403', httpError(403, 'Forbidden')],
    ['HTTP 302', httpError(302, 'Found')],
    ['HttpTransportError', new HttpTransportError('redirect refused')],
  ])('a %s refusal on the first day stops immediately across both parks', async (_label, err) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new ScheduleProbe(() => err);
    const schedules = await probe.schedules();
    expect(probe.asked).toHaveLength(1);
    expect(schedules).toEqual([
      {id: 'everland', schedule: []},
      {id: 'caribbeanbay', schedule: []},
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`${SCHEDULE_DAYS * 2 - 1} later requests skipped`);
  });

  test('a refusal mid-way keeps days already read and skips remaining days and parks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new ScheduleProbe((i) => (i < 4 ? openHours() : httpError(403, 'Forbidden')));
    const schedules = await probe.schedules();
    expect(probe.asked).toHaveLength(5);
    expect(schedules[0].schedule).toHaveLength(4);
    expect(schedules[1].schedule).toEqual([]);
  });

  test('a non-refusal error skips only that day and keeps going', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new ScheduleProbe((i) =>
      i === 2 ? httpError(500, 'Server Error') : i === 5 ? new Error('fetch failed') : openHours(),
    );
    const schedules = await probe.schedules();
    expect(probe.asked).toHaveLength(SCHEDULE_DAYS * 2);
    expect(schedules[0].schedule).toHaveLength(SCHEDULE_DAYS - 2);
    expect(schedules[1].schedule).toHaveLength(SCHEDULE_DAYS);
    expect(warn).not.toHaveBeenCalled();
  });

  test('stops after one request through the real @http pipeline when transport refuses', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    setHttpTransport(async () => {
      calls++;
      throw new Error('redirect not followed');
    });
    const dest = new Everland({config: {baseURL: 'https://example.invalid'}});
    const schedules = await (dest as any).buildSchedules();
    expect(calls).toBe(1);
    expect(schedules).toEqual([
      {id: 'everland', schedule: []},
      {id: 'caribbeanbay', schedule: []},
    ]);
  });
});
