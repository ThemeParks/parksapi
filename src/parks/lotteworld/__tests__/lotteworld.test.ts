/**
 * Unit tests for Lotte World Adventure's schedule build.
 *
 * The schedule is read one day per request. These tests replace the request
 * with a stub and check how the day loop reacts to each kind of answer,
 * offline.
 */
import {describe, test, expect, vi, afterEach} from 'vitest';
import {LotteWorld, SCHEDULE_DAYS, isRefusal} from '../lotteworld.js';

type Answer = {operTime: {bgnTmFmt: string; endTmFmt: string; operYn: string} | null} | Error;

/** What the HTTP layer rejects with for a non-OK response, wrapped the way the queue wraps it. */
const httpError = (status: number, text: string) =>
  new Error(`GET https://example.invalid/closed-list: HTTP request not OK: ${status} ${text}`, {
    cause: new Error(`HTTP request not OK: ${status} ${text}\n  URL: GET https://example.invalid/closed-list\n`),
  });

const open = (bgnTmFmt = '10:00', endTmFmt = '21:00'): Answer => ({operTime: {bgnTmFmt, endTmFmt, operYn: 'Y'}});

class Probe extends LotteWorld {
  /** Every date asked for, in order (YYYYMMDD). */
  public asked: string[] = [];

  constructor(private readonly answer: (index: number, searchDt: string) => Answer) {
    super();
  }

  override async fetchClosedList(_storeCd: string, _langCd: string, searchDt: string): Promise<any> {
    const result = this.answer(this.asked.length, searchDt);
    this.asked.push(searchDt);
    if (result instanceof Error) throw result;
    return {json: async () => result};
  }

  public schedules(): Promise<any[]> {
    return (this as any).buildSchedules();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isRefusal', () => {
  test('a 403 from the HTTP layer is a refusal', () => {
    expect(isRefusal(new Error('HTTP request not OK: 403 Forbidden'))).toBe(true);
  });

  test('a 403 found on the cause chain is a refusal', () => {
    expect(isRefusal(new Error('schedule failed', {cause: httpError(403, 'Bad Request')}))).toBe(true);
  });

  test.each([[400, 'Bad Request'], [404, 'Not Found'], [429, 'Too Many Requests'], [500, 'Server Error'], [4030, 'Odd']])(
    'a %i is not a refusal',
    (status, text) => {
      expect(isRefusal(httpError(status, text))).toBe(false);
    },
  );

  test.each([[null], [undefined], ['HTTP request not OK: 403'], [{message: 'HTTP request not OK: 403'}], [new Error('fetch failed')]])(
    'a value that is not a 403 error is not a refusal: %j',
    (value) => {
      expect(isRefusal(value)).toBe(false);
    },
  );
});

describe('buildSchedules', () => {
  test('every open day is published, one request per day', async () => {
    const probe = new Probe(() => open());
    const [park] = await probe.schedules();
    expect(probe.asked).toHaveLength(SCHEDULE_DAYS);
    expect(new Set(probe.asked).size).toBe(SCHEDULE_DAYS);
    expect(park.schedule).toHaveLength(SCHEDULE_DAYS);
    expect(park.schedule[0]).toMatchObject({type: 'OPERATING'});
    expect(park.schedule[0].openingTime).toMatch(/T10:00:00\+09:00$/);
    expect(park.schedule[0].closingTime).toMatch(/T21:00:00\+09:00$/);
  });

  test('a day that is not operating, or has no hours, is left out', async () => {
    const probe = new Probe((i) => (i === 0 ? {operTime: {bgnTmFmt: '10:00', endTmFmt: '21:00', operYn: 'N'}} : i === 1 ? {operTime: null} : open()));
    const [park] = await probe.schedules();
    expect(probe.asked).toHaveLength(SCHEDULE_DAYS);
    expect(park.schedule).toHaveLength(SCHEDULE_DAYS - 2);
  });

  test('a refusal on the first day stops the loop after one request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new Probe(() => httpError(403, 'Bad Request'));
    const [park] = await probe.schedules();
    expect(probe.asked).toHaveLength(1);
    expect(park.schedule).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`${SCHEDULE_DAYS - 1} later dates not requested`);
  });

  test('a refusal part way through keeps the days already read and asks for no more', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new Probe((i) => (i < 3 ? open() : httpError(403, 'Bad Request')));
    const [park] = await probe.schedules();
    expect(probe.asked).toHaveLength(4);
    expect(park.schedule).toHaveLength(3);
  });

  test('a day that fails for another reason is skipped and the loop carries on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const probe = new Probe((i) => (i === 5 ? httpError(500, 'Server Error') : i === 6 ? new Error('fetch failed') : open()));
    const [park] = await probe.schedules();
    expect(probe.asked).toHaveLength(SCHEDULE_DAYS);
    expect(park.schedule).toHaveLength(SCHEDULE_DAYS - 2);
    expect(warn).not.toHaveBeenCalled();
  });

  test('the schedule belongs to the park entity', async () => {
    const probe = new Probe(() => open());
    const [park] = await probe.schedules();
    expect(park.id).toBe('lotteworldpark');
  });
});
