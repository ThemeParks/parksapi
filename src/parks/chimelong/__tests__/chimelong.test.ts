import {describe, test, expect, vi, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  Chimelong,
  chimelongEntities,
  chimelongLiveData,
  parseChimelongSchedule,
  type WaitTimeEntry,
} from '../chimelong.js';

/**
 * Chimelong publishes one wait-time list per park, keyed by a park code, and
 * prints opening hours as Chinese text on each park's web page.
 *
 * Fixtures are trimmed from the live responses for Chimelong Forest Kingdom
 * (park code QY62) on 2026-12-04 at 20:54 park time, after the park had shut:
 * every ride reads 暂停接待 ("not receiving guests"). Rows with a number in
 * `waitingTime` are written by hand below and marked as such; no open-hours
 * response for this park has been recorded.
 */

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const closedFeed: {data: WaitTimeEntry[]} = JSON.parse(
  readFileSync(resolve(FIXTURES, 'waitTimes-QY62-closed.json'), 'utf8'),
);
const hoursHtml = readFileSync(resolve(FIXTURES, 'forestkingdom-hours.html'), 'utf8');

const forestKingdomRows = closedFeed.data.map(entry => ({...entry, parkId: 'QY62'}));
const row = (overrides: Partial<WaitTimeEntry>): WaitTimeEntry => ({
  code: '41000004',
  name: '花丛过山车',
  waitingTime: '暂停接待',
  ...overrides,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('destinations', () => {
  test('Qingyuan is its own resort, apart from Guangzhou and Zhuhai', async () => {
    const destinations = await new Chimelong().getDestinations();
    expect(destinations.map(d => d.id)).toEqual(['chimelongguangzhou', 'chimelongzhuhai', 'chimelongqingyuan']);

    const qingyuan = destinations.find(d => d.id === 'chimelongqingyuan')!;
    expect(qingyuan.entityType).toBe('DESTINATION');
    expect(qingyuan.timezone).toBe('Asia/Shanghai');
    // About 65 km north of the Guangzhou resort (23.005, 113.327): not one cluster.
    expect(qingyuan.location!.latitude).toBeGreaterThan(23.5);
    expect(qingyuan.location!.latitude).toBeLessThan(23.7);
    expect(qingyuan.location!.longitude).toBeGreaterThan(113.1);
    expect(qingyuan.location!.longitude).toBeLessThan(113.2);
  });
});

describe('chimelongEntities', () => {
  const entities = chimelongEntities(forestKingdomRows);

  test('Forest Kingdom is a park under the Qingyuan resort', () => {
    const park = entities.find(e => e.id === 'park_QY62')!;
    expect(park).toMatchObject({
      name: 'Chimelong Forest Kingdom',
      entityType: 'PARK',
      parentId: 'chimelongqingyuan',
      destinationId: 'chimelongqingyuan',
      timezone: 'Asia/Shanghai',
    });
  });

  test('every feed row becomes a ride under Forest Kingdom', () => {
    const rides = entities.filter(e => e.entityType === 'ATTRACTION');
    expect(rides).toHaveLength(14);
    for (const ride of rides) {
      expect(ride.parentId).toBe('park_QY62');
      expect(ride.destinationId).toBe('chimelongqingyuan');
    }
    expect(rides.find(r => r.id === 'attraction_41000004')!.name).toBe('花丛过山车');
  });

  test('a row with no operating times still becomes an entity', () => {
    // 飞鸟观光塔 carries no startTime/endTime/plan times at all.
    const tower = closedFeed.data.find(e => e.code === '41000014')!;
    expect(tower.startTime).toBeUndefined();
    expect(entities.find(e => e.id === 'attraction_41000014')!.name).toBe('飞鸟观光塔');
  });

  test('the other parks keep their resorts', () => {
    const parent = (id: string) => entities.find(e => e.id === id)!.parentId;
    expect(parent('park_GZ51')).toBe('chimelongguangzhou');
    expect(parent('park_ZH56')).toBe('chimelongzhuhai');
  });

  test('rows without a code or a name, or from an unknown park, are dropped', () => {
    const out = chimelongEntities([
      {code: '', name: 'x', waitingTime: '5', parkId: 'QY62'},
      {code: '1', name: '', waitingTime: '5', parkId: 'QY62'},
      {code: '2', name: 'y', waitingTime: '5', parkId: 'XX99'},
    ]);
    expect(out.filter(e => e.entityType === 'ATTRACTION')).toEqual([]);
  });
});

describe('chimelongLiveData', () => {
  test('the park shut: every ride is CLOSED with no queue', () => {
    const live = chimelongLiveData(closedFeed.data);
    expect(live).toHaveLength(14);
    for (const entry of live) {
      expect(entry.status).toBe('CLOSED');
      expect(entry.queue).toBeUndefined();
    }
  });

  test('a number of minutes is OPERATING with a standby wait (hand-written rows)', () => {
    const [plain, withUnit, zero] = chimelongLiveData([
      row({waitingTime: '25'}),
      row({waitingTime: '25分钟'}),
      row({waitingTime: '0'}),
    ]);
    expect(plain).toMatchObject({id: 'attraction_41000004', status: 'OPERATING', queue: {STANDBY: {waitTime: 25}}});
    expect(withUnit.queue).toEqual({STANDBY: {waitTime: 25}});
    expect(zero).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 0}}});
  });

  test('null, a missing field or a negative number is CLOSED, never a wait', () => {
    const {waitingTime: _dropped, ...noField} = row({});
    for (const entry of chimelongLiveData([row({waitingTime: null}), noField as WaitTimeEntry, row({waitingTime: '-1'})])) {
      expect(entry.status).toBe('CLOSED');
      expect(entry.queue).toBeUndefined();
    }
  });

  test('a row without a code is skipped', () => {
    expect(chimelongLiveData([row({code: ''})])).toEqual([]);
  });
});

describe('parseChimelongSchedule', () => {
  const at = (iso: string) => new Date(iso);

  test('Forest Kingdom December block: 31 days, 10:00 to 18:00 in park time', () => {
    const schedule = parseChimelongSchedule(hoursHtml, at('2026-12-04T12:54:00Z'));
    expect(schedule).toHaveLength(31);
    expect(schedule[0]).toEqual({
      date: '2026-12-01',
      type: 'OPERATING',
      openingTime: '2026-12-01T10:00:00+08:00',
      closingTime: '2026-12-01T18:00:00+08:00',
    });
    expect(schedule[30].date).toBe('2026-12-31');
  });

  test('the year comes from the park day, not the UTC day', () => {
    // 2026-12-31T17:00Z is already 1 January 2027 in China.
    const schedule = parseChimelongSchedule('1月1日-1月3日：10:00-18:00', at('2026-12-31T17:00:00Z'));
    expect(schedule.map(d => d.date)).toEqual(['2027-01-01', '2027-01-02', '2027-01-03']);
  });

  test('a January block published in December is next year', () => {
    const schedule = parseChimelongSchedule('1月1日-1月31日：10:00-18:00', at('2026-12-28T04:00:00Z'));
    expect(schedule).toHaveLength(31);
    expect(schedule[0].date).toBe('2027-01-01');
    expect(schedule[0].openingTime).toBe('2027-01-01T10:00:00+08:00');
  });

  test('a December block still shown in early January is last year', () => {
    const schedule = parseChimelongSchedule(hoursHtml, at('2027-01-02T04:00:00Z'));
    expect(schedule[0].date).toBe('2026-12-01');
    expect(schedule[30].date).toBe('2026-12-31');
  });

  test('a range over New Year keeps going into January', () => {
    const html = '12月30日-1月2日：09:30-20:00';
    const expected = ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02'];
    expect(parseChimelongSchedule(html, at('2026-12-20T04:00:00Z')).map(d => d.date)).toEqual(expected);
    // Read again from inside the range, on the January side.
    expect(parseChimelongSchedule(html, at('2027-01-01T04:00:00Z')).map(d => d.date)).toEqual(expected);
  });

  test('29 February exists only in a leap year', () => {
    const schedule = parseChimelongSchedule('2月27日-3月1日：10:00-18:00', at('2028-02-20T04:00:00Z'));
    expect(schedule.map(d => d.date)).toEqual(['2028-02-27', '2028-02-28', '2028-02-29', '2028-03-01']);
  });

  test('weekday and weekend blocks split one range', () => {
    // December 2026: the 5th and 6th are Saturday and Sunday.
    const html = '12月1日-12月7日：周一至周五：10:00-18:00 <br> 12月1日-12月7日：周六至周日：09:30-19:00';
    const schedule = parseChimelongSchedule(html, at('2026-12-04T04:00:00Z'));
    const byDate = Object.fromEntries(schedule.map(d => [d.date, d]));
    expect(Object.keys(byDate).sort()).toEqual([
      '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07',
    ]);
    expect(byDate['2026-12-04'].closingTime).toBe('2026-12-04T18:00:00+08:00');
    expect(byDate['2026-12-05'].openingTime).toBe('2026-12-05T09:30:00+08:00');
    expect(byDate['2026-12-06'].closingTime).toBe('2026-12-06T19:00:00+08:00');
  });

  test('a page with only a daily time is read as the park day', () => {
    const html = '<div class="h5">园区营业时间</div><div class="h5">10:00-20:00</div>';
    // 17:30Z on the 4th is 01:30 on the 5th in China.
    expect(parseChimelongSchedule(html, at('2026-12-04T17:30:00Z'))).toEqual([
      {
        date: '2026-12-05',
        type: 'OPERATING',
        openingTime: '2026-12-05T10:00:00+08:00',
        closingTime: '2026-12-05T20:00:00+08:00',
      },
    ]);
  });

  test('a page with no hours gives no days', () => {
    expect(parseChimelongSchedule('<div>客服热线</div>', at('2026-12-04T04:00:00Z'))).toEqual([]);
  });
});

describe('schedules without a configured website', () => {
  test('no page is requested and no hours are published', async () => {
    const park = new Chimelong({config: {calendarBaseURL: ''}});
    const fetchPage = vi.spyOn(park, 'fetchCalendarPage');
    expect(await (park as any).buildSchedules()).toEqual([]);
    expect(fetchPage).not.toHaveBeenCalled();
  });
});
