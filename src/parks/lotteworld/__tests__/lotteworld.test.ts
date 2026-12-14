/**
 * Unit tests for Lotte World Adventure, Seoul.
 *
 * The schedule is read one day per request. The first group replaces the
 * request with a stub and checks how the day loop reacts to each kind of
 * answer, offline.
 *
 * The second group pins how Seoul reads its attraction feed. Busan shares the
 * class's API client (see lotteworldAdventureBusan.test.ts), so these are the
 * proof that the sharing changed nothing for Seoul.
 */
import {describe, test, expect, vi, afterEach} from 'vitest';
import {AttractionVo, LotteWorld, SCHEDULE_DAYS, isRefusal} from '../lotteworld.js';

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

// ---------------------------------------------------------------------------
describe('Seoul on the shared base class', () => {
  const rows: AttractionVo[] = [
    {shopSysCd: '6313', atrctNm: 'Stone Express', atrctSttsCd: 'HC02914', atrctSttsNm: 'Waiting list is closed', waitTm: '', useYn: 'Y'},
    {shopSysCd: '1214', atrctNm: 'Pharaoh&rsquo;s Fury', atrctSttsCd: 'HC02901', atrctSttsNm: 'Normal operation', waitTm: '30', useYn: 'Y'},
    {shopSysCd: '1193', atrctNm: 'Spinning Basket', atrctSttsCd: 'HC02911', atrctSttsNm: 'End of operation', waitTm: '', useYn: 'Y'},
    {shopSysCd: '1188', atrctNm: 'The Adventure of Sindbad', atrctSttsCd: 'HC02905', atrctSttsNm: 'Regular Inspection', waitTm: '', useYn: 'Y'},
    {shopSysCd: '1190', atrctNm: 'The Conquistador', atrctSttsCd: null, atrctSttsNm: null, waitTm: '', useYn: 'Y'},
    {shopSysCd: '6314', atrctNm: 'Eos Tower', atrctSttsCd: 'HC02920', atrctSttsNm: 'Daily Check', waitTm: '', useYn: 'Y'},
    {shopSysCd: '9001', atrctNm: 'Retired Ride', atrctSttsCd: 'HC02901', atrctSttsNm: 'Normal operation', waitTm: '5', useYn: 'N'},
  ];

  class Feed extends LotteWorld {
    override async fetchAllList(): Promise<any> {
      return {json: async () => ({atrctVoList: rows})};
    }
  }

  test('keeps its ids and its park pin', async () => {
    const seoul = new LotteWorld();
    expect((await seoul.getDestinations())[0]).toMatchObject({
      id: 'lotteworld',
      name: 'Lotte World Adventure',
      timezone: 'Asia/Seoul',
      location: {latitude: 37.51136, longitude: 127.099768},
    });
    const entities = await new Feed().getEntities();
    expect(entities.find((e) => e.entityType === 'PARK')).toMatchObject({id: 'lotteworldpark', parentId: 'lotteworld', destinationId: 'lotteworld'});
  });

  test('publishes every attraction in use, with the park pin and no other type', async () => {
    const attractions = (await new Feed().getEntities()).filter((e) => e.entityType === 'ATTRACTION');
    expect(attractions.map((e) => e.id)).toEqual(['6313', '1214', '1193', '1188', '1190', '6314']);
    expect(attractions[0]).toMatchObject({
      name: 'Stone Express',
      attractionType: 'RIDE',
      location: {latitude: 37.51136, longitude: 127.099768},
    });
  });

  test('decodes the HTML entities the feed leaves in names', async () => {
    const entities = await new Feed().getEntities();
    expect(entities.find((e) => e.id === '1214')!.name).toBe('Pharaoh’s Fury');
  });

  test('reads the status by its name and publishes a wait only while operating', async () => {
    const live = await new Feed().getLiveData();
    const byId = Object.fromEntries(live.map((l) => [l.id, l]));
    expect(byId['6313']).toEqual({id: '6313', status: 'DOWN'});
    expect(byId['1214']).toEqual({id: '1214', status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
    expect(byId['1193']).toEqual({id: '1193', status: 'CLOSED'});
    expect(byId['1188']).toEqual({id: '1188', status: 'REFURBISHMENT'});
    expect(byId['6314']).toEqual({id: '6314', status: 'REFURBISHMENT'});
    expect(byId['1190']).toEqual({id: '1190', status: 'CLOSED'});
    expect(byId['9001']).toBeUndefined();
  });
});
