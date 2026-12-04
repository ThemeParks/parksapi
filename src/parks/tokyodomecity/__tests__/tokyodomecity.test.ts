import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  TokyoDomeCity,
  parseAttractionIndex,
  parseCalendar,
  parseHeightLimits,
  parseWaitFragment,
} from '../tokyodomecity.js';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

// The park's own pages, trimmed: eight cards of the attraction index in
// Japanese and English, and the opening-hours calendar for three months.
const indexJa = fixture('attractions-ja.html');
const indexEn = fixture('attractions-en.html');
const december = fixture('calendar-2026-12.html');
const january = fixture('calendar-2027-01.html');
const unpublished = fixture('calendar-2027-03.html');

// Wait fragments. The first five were served by the site as written here. The
// site was closed when this was built, so the wait-time ones are rebuilt from
// the wording the site's own pages carry for an open attraction.
const CLOSED_FOR_THE_DAY = '<strong>営業時間外</strong>';
const NOT_RUNNING = '<strong>休止中</strong>';
const CANCELLED_ALL_DAY = '<strong>終日中止</strong>';
const RAIN = '<strong>雨天休止</strong>';
const NO_READING = '<strong>-</strong>';
const WAIT_30 = '現在<strong>30分</strong>待ち';
const WAIT_BAND = '現在<strong>0分～10分</strong>待ち';

const BIG_O = '44';
const THUNDER_DOLPHIN = '676';
const WONDER_DROP = '677';
const WATER_SYMPHONY = '681';
const POWER_TOWER = '582';
const COSMIC_TRAVELER = '591';
const MAGICAL_MIST = '593';

type Pages = {
  indexJa?: string;
  indexEn?: string | Error;
  fragments?: Record<string, string | Error>;
  calendars?: Record<string, string | Error>;
};

function stubbedPark(pages: Pages = {}) {
  const park = new TokyoDomeCity({config: {baseUrl: 'https://park.invalid'}});
  const respond = (body: string | Error | undefined, fallback = '') => {
    if (body instanceof Error) throw body;
    return {text: async () => body ?? fallback} as any as HTTPObj;
  };
  const fetchIndex = vi.fn(async (language: string) =>
    language === 'en' ? respond(pages.indexEn ?? indexEn) : respond(pages.indexJa ?? indexJa));
  const fetchFragment = vi.fn(async (id: string) => respond(pages.fragments?.[id], CLOSED_FOR_THE_DAY));
  const fetchCalendar = vi.fn(async (date: string) => respond(pages.calendars?.[date.slice(0, 7)], unpublished));
  park.fetchAttractionIndex = fetchIndex as any;
  park.fetchWaitFragment = fetchFragment as any;
  park.fetchCalendar = fetchCalendar as any;
  return {park, fetchIndex, fetchFragment, fetchCalendar};
}

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

beforeEach(() => {
  CacheLib.clearAll();
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-04T05:00:00Z')); // 14:00 in Tokyo, park open 11:00-19:00
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('attraction index', () => {
  test('every card is keyed on the id of its own wait fragment', () => {
    const attractions = parseAttractionIndex(indexJa);
    expect(attractions.map((a) => a.id)).toEqual(['44', '676', '677', '681', '682', '582', '593', '591']);
    expect(attractions[0]).toEqual({id: '44', name: 'ビッグ・オー', restrictions: '年齢：制限なし / 身長：制限なし / 7歳まで要付添'});
  });

  test('the translated index keeps the ids and drops the translation markers from names', () => {
    const names = byId(parseAttractionIndex(indexEn));
    expect(names.get(BIG_O)!.name).toBe('Big-O');
    expect(names.get(THUNDER_DOLPHIN)!.name).toBe('Thunder Dolphin');
  });

  test('a card listed twice yields one attraction', () => {
    const card = indexJa.slice(indexJa.indexOf('<li class="m-layout-card__item">'), indexJa.indexOf('</li>') + 5);
    expect(parseAttractionIndex(indexJa + card)).toHaveLength(8);
  });

  test('height limits: a minimum, a range, none, and supervision heights are not limits', () => {
    expect(parseHeightLimits('年齢：8歳〜64歳 / 身長：130cm以上')).toEqual({min: 130});
    expect(parseHeightLimits('年齢：制限なし / 身長：105cm〜190cm / 120cm未満要付添／190cm以上乗車不可')).toEqual({min: 105, max: 190});
    expect(parseHeightLimits('年齢：制限なし / 身長：制限なし / 7歳まで要付添')).toEqual({});
    // "130㎝未満要付添" is who needs a companion, not who may ride.
    expect(parseHeightLimits('年齢：5歳以上 / 身長：110cm以上 / 8歳まで要付添／130㎝未満要付添')).toEqual({min: 110});
    expect(parseHeightLimits('')).toEqual({});
  });
});

describe('entities', () => {
  test('attractions carry Japanese and English names and sit under the park', async () => {
    const {park} = stubbedPark();
    const entities = byId(await park.getEntities());

    expect(entities.size).toBe(10); // destination, park, eight attractions
    expect(entities.get('tokyodomecity-park')).toMatchObject({entityType: 'PARK', timezone: 'Asia/Tokyo'});
    expect(entities.get(THUNDER_DOLPHIN)).toMatchObject({
      entityType: 'ATTRACTION',
      name: {ja: 'サンダードルフィン', en: 'Thunder Dolphin'},
      parentId: 'tokyodomecity-park',
      destinationId: 'tokyodomecity',
      timezone: 'Asia/Tokyo',
    });

    const tagTypes = (id: string) => ((entities.get(id) as any).tags ?? []).map((t: any) => `${t.tag}:${t.value?.height}`);
    expect(tagTypes(THUNDER_DOLPHIN)).toEqual(['MINIMUM_HEIGHT:130']);
    expect(tagTypes('682')).toEqual(['MINIMUM_HEIGHT:105', 'MAXIMUM_HEIGHT:190']);
    expect(tagTypes(BIG_O)).toEqual([]);
  });

  test('an attraction missing from the English index keeps its Japanese name in both', async () => {
    const start = indexEn.indexOf('<li class="m-layout-card__item">');
    const withoutFirst = indexEn.slice(0, start) + indexEn.slice(indexEn.indexOf('</li>', start) + 5);
    const {park} = stubbedPark({indexEn: withoutFirst});
    const entities = byId(await park.getEntities());
    expect(entities.get(BIG_O)!.name).toEqual({ja: 'ビッグ・オー', en: 'ビッグ・オー'});
    expect(entities.get(THUNDER_DOLPHIN)!.name).toEqual({ja: 'サンダードルフィン', en: 'Thunder Dolphin'});
  });

  test('losing the English index costs the translation, not the attractions', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({indexEn: new Error('HTTP request not OK: 503')});
    const entities = await park.getEntities();
    expect(entities).toHaveLength(10);
    expect(byId(entities).get(BIG_O)!.name).toEqual({ja: 'ビッグ・オー', en: 'ビッグ・オー'});
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/No English attraction names/));
  });

  test('a missing base URL is an error that names the setting', async () => {
    const park = new TokyoDomeCity({config: {baseUrl: ''}});
    await expect(park.getEntities()).rejects.toThrow(/TOKYODOMECITY_BASEURL/);
  });
});

describe('wait fragments', () => {
  test.each([
    [WAIT_30, {status: 'OPERATING', waitTime: 30}],
    ['<span>現在<strong>60分</strong>待ち</span>', {status: 'OPERATING', waitTime: 60}],
    ['現在<strong> 5分 </strong>待ち\n', {status: 'OPERATING', waitTime: 5}],
    // The shortest queue is a band; it is reported as its upper end.
    [WAIT_BAND, {status: 'OPERATING', waitTime: 10}],
    ['現在<strong>0分〜10分</strong>待ち', {status: 'OPERATING', waitTime: 10}],
    [CLOSED_FOR_THE_DAY, {status: 'CLOSED'}],
    ['<strong>受付終了</strong>', {status: 'CLOSED'}],
    [CANCELLED_ALL_DAY, {status: 'CLOSED'}],
    [NOT_RUNNING, {status: 'CLOSED'}],
    [RAIN, {status: 'DOWN'}],
    ['<strong>強風休止</strong>', {status: 'DOWN'}],
    ['<strong>システム調整</strong>', {status: 'DOWN'}],
    ['<strong>定期点検</strong>', {status: 'REFURBISHMENT'}],
  ])('%s', (html, expected) => {
    expect(parseWaitFragment(html)).toEqual(expected);
  });

  test('a lone dash or an empty fragment is no reading at all', () => {
    expect(parseWaitFragment(NO_READING)).toBeNull();
    expect(parseWaitFragment('')).toBeNull();
    expect(parseWaitFragment('<strong> </strong>')).toBeNull();
  });

  test('a word the site has not used before is closed, and says so once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseWaitFragment('<strong>貸切営業</strong>')).toEqual({status: 'CLOSED'});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('貸切営業'));
  });

  test('a wait time is never read out of a status word that carries a clock time', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseWaitFragment('<strong>17:30受付終了</strong>')).toEqual({status: 'CLOSED'});
  });
});

describe('live data', () => {
  test('waits, closures and attractions with no reading, during opening hours', async () => {
    const {park, fetchFragment} = stubbedPark({
      calendars: {'2026-12': december},
      fragments: {
        [BIG_O]: WAIT_30,
        [THUNDER_DOLPHIN]: WAIT_BAND,
        [WONDER_DROP]: RAIN,
        [WATER_SYMPHONY]: NO_READING,
        [MAGICAL_MIST]: NO_READING,
        [POWER_TOWER]: CANCELLED_ALL_DAY,
        [COSMIC_TRAVELER]: NOT_RUNNING,
      },
    });
    const live = byId(await park.getLiveData());

    expect(fetchFragment).toHaveBeenCalledTimes(8);
    expect(live.get(BIG_O)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
    expect(live.get(THUNDER_DOLPHIN)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    expect(live.get(WONDER_DROP)).toMatchObject({status: 'DOWN'});
    expect(live.get(WONDER_DROP)!.queue).toBeUndefined();
    expect(live.get(POWER_TOWER)).toMatchObject({status: 'CLOSED'});
    expect(live.get(COSMIC_TRAVELER)).toMatchObject({status: 'CLOSED'});
    expect(live.get('682')).toMatchObject({status: 'CLOSED'}); // 営業時間外
    // The free, unqueued attractions publish nothing rather than a guess.
    expect(live.has(WATER_SYMPHONY)).toBe(false);
    expect(live.has(MAGICAL_MIST)).toBe(false);
  });

  test('one fragment failing costs that attraction only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({
      calendars: {'2026-12': december},
      fragments: {[BIG_O]: new Error('HTTP request not OK: 502'), [THUNDER_DOLPHIN]: WAIT_30},
    });
    const live = byId(await park.getLiveData());
    expect(live.has(BIG_O)).toBe(false);
    expect(live.get(THUNDER_DOLPHIN)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
    expect(live.size).toBe(7);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/No wait fragment for 44/));
  });

  test('a weather stop left on the fragment after closing is closed, not down', async () => {
    vi.setSystemTime(new Date('2026-12-04T13:00:00Z')); // 22:00 in Tokyo, closed at 19:00
    const {park} = stubbedPark({calendars: {'2026-12': december}, fragments: {[WONDER_DROP]: RAIN}});
    const live = byId(await park.getLiveData());
    expect(live.get(WONDER_DROP)).toMatchObject({status: 'CLOSED'});
  });

  test('the same stop before opening is closed too, judged on the park-local day', async () => {
    // 08:30 on 1 December in Tokyo is still 30 November in UTC, a month the
    // stub has no hours for. Read in UTC there would be no hours to be outside of.
    vi.setSystemTime(new Date('2026-11-30T23:30:00Z'));
    const {park} = stubbedPark({calendars: {'2026-12': december}, fragments: {[WONDER_DROP]: RAIN}});
    expect(byId(await park.getLiveData()).get(WONDER_DROP)).toMatchObject({status: 'CLOSED'});
  });

  test('during opening hours a weather stop stays down, on that day\'s own hours', async () => {
    // 10:30 on the 5th: open on the 5th's hours (10:00-20:00), not yet on the 4th's (11:00-19:00).
    vi.setSystemTime(new Date('2026-12-05T01:30:00Z'));
    const {park} = stubbedPark({calendars: {'2026-12': december}, fragments: {[WONDER_DROP]: RAIN}});
    expect(byId(await park.getLiveData()).get(WONDER_DROP)).toMatchObject({status: 'DOWN'});
  });

  test('the calendar never closes an attraction that reports a queue', async () => {
    vi.setSystemTime(new Date('2026-12-04T13:00:00Z')); // 22:00 in Tokyo, after the published close
    const {park} = stubbedPark({calendars: {'2026-12': december}, fragments: {[BIG_O]: WAIT_30}});
    const live = byId(await park.getLiveData());
    expect(live.get(BIG_O)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
  });

  test('with no hours published for today, a stop is published as the site gave it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(new Date('2026-12-04T13:00:00Z'));
    const noCalendar = stubbedPark({calendars: {'2026-12': new Error('HTTP request not OK: 500')}, fragments: {[WONDER_DROP]: RAIN}});
    expect(byId(await noCalendar.park.getLiveData()).get(WONDER_DROP)).toMatchObject({status: 'DOWN'});

    CacheLib.clearAll();
    const blankMonth = stubbedPark({calendars: {'2026-12': unpublished}, fragments: {[WONDER_DROP]: RAIN}});
    expect(byId(await blankMonth.park.getLiveData()).get(WONDER_DROP)).toMatchObject({status: 'DOWN'});
  });
});

describe('schedules', () => {
  test('each published day becomes its Tokyo opening hours', async () => {
    const {park, fetchCalendar} = stubbedPark({calendars: {'2026-12': december, '2027-01': january}});
    const [schedule] = await park.getSchedules();
    const days = byId(schedule.schedule!.map((d) => ({...d, id: d.date})));

    expect(schedule.id).toBe('tokyodomecity-park');
    expect(fetchCalendar.mock.calls.map((c) => c[0])).toEqual(['2026-12-01', '2027-01-01', '2027-02-01']);
    expect(days.size).toBe(62); // 31 + 31; February is not published in this fixture set

    expect(days.get('2026-12-04')).toMatchObject({
      type: 'OPERATING',
      openingTime: '2026-12-04T11:00:00+09:00',
      closingTime: '2026-12-04T19:00:00+09:00',
    });
    expect(days.get('2026-12-24')).toMatchObject({
      openingTime: '2026-12-24T10:00:00+09:00',
      closingTime: '2026-12-24T21:00:00+09:00',
    });
    expect(days.get('2027-01-01')).toMatchObject({openingTime: '2027-01-01T11:00:00+09:00'});
  });

  test('the first month asked for is the month it is in Tokyo, not in UTC', async () => {
    vi.setSystemTime(new Date('2026-12-31T16:00:00Z')); // 01:00 on 1 January in Tokyo
    const {park, fetchCalendar} = stubbedPark({calendars: {'2027-01': january}});
    const [schedule] = await park.getSchedules();
    expect(fetchCalendar.mock.calls.map((c) => c[0])).toEqual(['2027-01-01', '2027-02-01', '2027-03-01']);
    expect(schedule.schedule).toHaveLength(31);
  });

  test('a month with no hours published yields no days', () => {
    expect(parseCalendar(unpublished)).toEqual([]);
  });

  test('a day with no hours is a closed day and is left out; its neighbours stay', async () => {
    const cell = /(<td[^>]*data-date="2026-12-09"[^>]*>)[\s\S]*?<\/td>/;
    const withClosedDay = december.replace(cell, '$1<div class="m-table-calendar__cellHead">9</div><div class="m-table-calendar__cellBody">休園日</div></td>');
    expect(withClosedDay).not.toBe(december);
    const {park} = stubbedPark({calendars: {'2026-12': withClosedDay}});
    const dates = (await park.getSchedules())[0].schedule!.map((d) => d.date);
    expect(dates).toHaveLength(30);
    expect(dates).not.toContain('2026-12-09');
    expect(dates).toContain('2026-12-08');
    expect(dates).toContain('2026-12-10');
  });

  test('a close after midnight ("10:00～25:00") ends on the next morning', async () => {
    const late = december.replace(/(data-date="2026-12-31">[\s\S]*?)10:00～19:00/, '$110:00～25:00');
    expect(late).not.toBe(december);
    const {park} = stubbedPark({calendars: {'2026-12': late}});
    const nye = (await park.getSchedules())[0].schedule!.find((d) => d.date === '2026-12-31')!;
    expect(nye.openingTime).toBe('2026-12-31T10:00:00+09:00');
    expect(nye.closingTime).toBe('2027-01-01T01:00:00+09:00');
  });

  test('one unreadable day is dropped and named; the rest of the month survives', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = december.replace(/(data-date="2026-12-31">[\s\S]*?)10:00～19:00/, '$110:00～99:00');
    const {park} = stubbedPark({calendars: {'2026-12': broken}});
    const dates = (await park.getSchedules())[0].schedule!.map((d) => d.date);
    expect(dates).toHaveLength(30);
    expect(dates).not.toContain('2026-12-31');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Skipping schedule day 2026-12-31/));
  });

  test('a site that answers every month with the current one does not repeat its days', async () => {
    const {park} = stubbedPark({calendars: {'2026-12': december, '2027-01': december, '2027-02': december}});
    const [schedule] = await park.getSchedules();
    expect(schedule.schedule).toHaveLength(31);
  });

  test('a calendar that cannot be fetched costs that month only', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({calendars: {'2026-12': new Error('HTTP request not OK: 500'), '2027-01': january}});
    const [schedule] = await park.getSchedules();
    expect(schedule.schedule).toHaveLength(31);
    expect(schedule.schedule![0].date).toBe('2027-01-01');
  });
});
