import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  facilityHours,
  parseHours,
  parseStatusPage,
  seaParadiseAttractions,
  seaParadiseLiveData,
  seaParadiseStatus,
} from '../seaparadise.js';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

// The park's own pages and answers, each captured as the park served it: the
// status page in Japanese and in English, the status feed after the close on
// 2026-12-29, before opening and inside the hours on 2026-12-30, and the
// hours of two published days and of a day the park had not published yet.
const pageJa = fixture('status-page-ja.html');
const pageEn = fixture('status-page-en.html');
const afterClose = JSON.parse(fixture('status-after-close-2026-12-29.json'));
const beforeOpening = JSON.parse(fixture('status-before-opening-2026-12-30.json'));
const inHours = JSON.parse(fixture('status-in-hours-2026-12-30.json'));
const hours30 = JSON.parse(fixture('hours-2026-12-30.json'));
const hours31 = JSON.parse(fixture('hours-2026-12-31.json'));
const unpublished = JSON.parse(fixture('hours-unpublished.json'));

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

beforeEach(() => {
  CacheLib.clearAll();
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-30T03:00:00Z')); // 12:00 in Tokyo, with Pleasure Land open
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the status page', () => {
  test('lists every attraction the park lists, with its key, its name and whether the page gives it a wait or a running state', () => {
    const listed = parseStatusPage(pageJa);
    expect(listed).toHaveLength(16);
    expect(listed.map((item) => item.key)).toEqual([
      'dekkai', 'rock_and_rock', 'flight_eagle', 'marine_cart', 'aqua_ride_ii', 'surf_coaster', 'viking', 'bubble_shooter',
      'butterflyder', 'red_baron', 'merry_go_round', 'sea_paradise_tower', 'sea_boat', 'paradise_cruise', 'tour_bus', 'sea_train',
    ]);
    expect(listed.find((item) => item.key === 'surf_coaster')).toEqual({key: 'surf_coaster', name: 'サーフコースター リヴァイアサン', kind: 'wait'});
    // A notice in lenticular brackets comes before the name. It is not part of it.
    expect(listed.find((item) => item.key === 'dekkai')).toEqual({key: 'dekkai', name: 'サウンドウェーブ', kind: 'wait'});
    expect(listed.find((item) => item.key === 'marine_cart')).toMatchObject({name: 'XRクロッシングミッション', kind: 'wait'});
    // The three the page gives a running state instead of a wait.
    expect(listed.filter((item) => item.kind === 'running').map((item) => [item.key, item.name])).toEqual([
      ['paradise_cruise', 'パラダイスクルーズⅡ'], ['tour_bus', '島内周遊バス'], ['sea_train', 'シートレイン'],
    ]);
    expect(listed.filter((item) => item.kind === 'wait')).toHaveLength(13);
  });

  test('a page with no status on it is no status page', () => {
    expect(() => parseStatusPage('<html><body>メンテナンス中</body></html>')).toThrow(/no status/i);
  });

  test('names: Japanese as the park writes it, and the Latin name its English page gives where it gives one', () => {
    const attractions = seaParadiseAttractions(pageJa, pageEn);
    expect(attractions).toHaveLength(16);
    expect(attractions.find((a) => a.key === 'surf_coaster')).toEqual({
      key: 'surf_coaster', nameJa: 'サーフコースター リヴァイアサン', nameEn: 'Surf Coaster LEVIATHAN', kind: 'wait',
    });
    expect(attractions.find((a) => a.key === 'tour_bus')).toEqual({key: 'tour_bus', nameJa: '島内周遊バス', nameEn: 'Island Tour Bus', kind: 'running'});
    // The park's own spelling and case are kept.
    expect(attractions.find((a) => a.key === 'bubble_shooter')).toMatchObject({nameEn: 'bubble shooter'});
    expect(attractions.find((a) => a.key === 'aqua_ride_ii')).toMatchObject({nameJa: 'アクアライドⅡ', nameEn: 'Aqua RideⅡ'});
    // Where its English page repeats the Japanese, the park gives no Latin name.
    expect(attractions.find((a) => a.key === 'rock_and_rock')).toEqual({key: 'rock_and_rock', nameJa: 'ソニックチューン', nameEn: null, kind: 'wait'});
    expect(attractions.find((a) => a.key === 'paradise_cruise')).toMatchObject({nameEn: null});
    // The notice before a name is left off. Its English page repeats the Japanese for those rides, so they have no Latin name either.
    expect(attractions.find((a) => a.key === 'dekkai')).toEqual({key: 'dekkai', nameJa: 'サウンドウェーブ', nameEn: null, kind: 'wait'});
    expect(attractions.find((a) => a.key === 'marine_cart')).toEqual({key: 'marine_cart', nameJa: 'XRクロッシングミッション', nameEn: null, kind: 'wait'});
    expect(attractions.find((a) => a.key === 'flight_eagle')).toEqual({key: 'flight_eagle', nameJa: 'ロッキーイーグル', nameEn: null, kind: 'wait'});
  });

  test('an attraction its English page does not list keeps its Japanese name only', () => {
    const shorter = pageEn.replace(/<h3\b[^>]*>[\s\S]*?<\/h3>(?![\s\S]*data-operation-status="viking")/, '');
    expect(shorter).not.toBe(pageEn);
    const attractions = seaParadiseAttractions(pageJa, shorter);
    expect(attractions).toHaveLength(16);
    expect(attractions.find((a) => a.key === 'viking')).toMatchObject({nameEn: null});
  });
});

describe('the hours of a day', () => {
  test('every facility the park gives hours for, with its times and whether it is closed for the day', () => {
    const facilities = parseHours(hours30);
    expect(facilities).toHaveLength(11);
    expect(facilities.find((f) => f.heading === 'プレジャーランド')).toEqual({
      id: '4100', heading: 'プレジャーランド', startAt: '10:30:00', endAt: '17:30:00', lastAt: '17:30:00', temporaryClosure: false,
    });
    expect(facilities.find((f) => f.heading === '開島時間')).toMatchObject({startAt: '09:00:00', endAt: '21:30:00'});
  });

  test('a day the park has not published yet has no facilities', () => {
    expect(parseHours(unpublished)).toEqual([]);
    expect(parseHours('')).toEqual([]);
    expect(parseHours({error: 'maintenance'})).toEqual([]);
  });

  test('a facility without times, or closed for the day, has no hours', () => {
    const shut = {id: '1', heading: 'プレジャーランド', startAt: null, endAt: null, lastAt: null, temporaryClosure: true};
    expect(facilityHours(shut, '2026-12-30', 'Asia/Tokyo')).toBeNull();
    expect(facilityHours({...shut, temporaryClosure: false}, '2026-12-30', 'Asia/Tokyo')).toBeNull();
    expect(facilityHours({...shut, temporaryClosure: false, startAt: '10:00:00', endAt: '10:00:00'}, '2026-12-30', 'Asia/Tokyo')).toBeNull();
  });

  test('a facility with times has them in the park\'s time, and each day can differ', () => {
    const day30 = parseHours(hours30).find((f) => f.heading === 'プレジャーランド');
    const day31 = parseHours(hours31).find((f) => f.heading === 'プレジャーランド');
    expect(facilityHours(day30, '2026-12-30', 'Asia/Tokyo')).toEqual({openingTime: '2026-12-30T10:30:00+09:00', closingTime: '2026-12-30T17:30:00+09:00'});
    // On the 31st the game houses close earlier than Pleasure Land.
    expect(facilityHours(day31, '2026-12-31', 'Asia/Tokyo')).toEqual({openingTime: '2026-12-31T10:30:00+09:00', closingTime: '2026-12-31T17:30:00+09:00'});
    const games31 = parseHours(hours31).find((f) => f.heading === 'カーニバルハウス');
    expect(facilityHours(games31, '2026-12-31', 'Asia/Tokyo')!.closingTime).toBe('2026-12-31T17:00:00+09:00');
  });
});

describe('what a status publishes', () => {
  test('a band publishes its limit, and an open-ended band the number the park states', () => {
    expect(seaParadiseStatus('time10less', 'wait')).toEqual({status: 'OPERATING', waitTime: 10});
    expect(seaParadiseStatus('time20', 'wait')).toEqual({status: 'OPERATING', waitTime: 20});
    expect(seaParadiseStatus('time40', 'wait')).toEqual({status: 'OPERATING', waitTime: 40});
    for (const minutes of [50, 60, 70, 80]) {
      expect(seaParadiseStatus(`time${minutes}`, 'wait')).toEqual({status: 'OPERATING', waitTime: minutes});
    }
    expect(seaParadiseStatus('time60more', 'wait')).toEqual({status: 'OPERATING', waitTime: 60});
    expect(seaParadiseStatus('time90more', 'wait')).toEqual({status: 'OPERATING', waitTime: 90});
  });

  test('a running state is operating with no wait, even when its key carries a number', () => {
    // Read on 2026-12-30: the cruise's hakkeijima_time60 is titled "八景島さん橋発着運航", a pier.
    for (const key of ['in_service', 'ticket_being', 'hakkeijima_time60', 'hakkeijima_time30', 'nishijima_time30', 'hakkeijima', 'nishijima']) {
      expect(seaParadiseStatus(key, 'running')).toEqual({status: 'OPERATING'});
    }
    // The page gives these three a running state, so a wait key on one of them is not read as a wait.
    expect(seaParadiseStatus('time60', 'running')).toEqual({status: 'OPERATING'});
  });

  test('finished for the day, suspended for the day and past its last ticket are closed', () => {
    for (const key of ['closed', 'all_day_suspension', 'ticket_end']) {
      expect(seaParadiseStatus(key, 'wait')).toEqual({status: 'CLOSED'});
    }
  });

  test('under inspection and stopped for the moment are down', () => {
    for (const key of ['under_inspection', 'temporary_suspension']) {
      expect(seaParadiseStatus(key, 'wait')).toEqual({status: 'DOWN'});
    }
  });

  test('no status, and a key the page does not style, publish nothing', () => {
    expect(seaParadiseStatus('no_setting', 'wait')).toBeNull();
    expect(seaParadiseStatus('something_new', 'wait')).toBeNull();
    expect(seaParadiseStatus('', 'wait')).toBeNull();
  });
});

describe('live data', () => {
  const attractions = seaParadiseAttractions(pageJa, pageEn);

  test('inside the hours, the limit of each band is the standby wait', () => {
    const live = byId(seaParadiseLiveData(attractions, inHours, true));
    expect(live.get('surf_coaster')).toEqual({id: 'surf_coaster', status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
    expect(live.get('marine_cart')).toEqual({id: 'marine_cart', status: 'OPERATING', queue: {STANDBY: {waitTime: 20}}});
    expect(live.get('viking')).toEqual({id: 'viking', status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
  });

  test('inside the hours, the three that run are operating with no wait, and a ride suspended for the day is closed', () => {
    const live = byId(seaParadiseLiveData(attractions, inHours, true));
    expect(live.get('paradise_cruise')).toEqual({id: 'paradise_cruise', status: 'OPERATING'});
    expect(live.get('tour_bus')).toEqual({id: 'tour_bus', status: 'OPERATING'});
    for (const key of ['aqua_ride_ii', 'sea_paradise_tower', 'sea_train']) {
      expect(live.get(key)).toEqual({id: key, status: 'CLOSED'});
    }
    expect(live.size).toBe(16);
  });

  test('inside the hours, a ride under inspection is down', () => {
    const live = byId(seaParadiseLiveData(attractions, beforeOpening, true));
    expect(live.get('viking')).toEqual({id: 'viking', status: 'DOWN'});
    expect(live.get('aqua_ride_ii')).toEqual({id: 'aqua_ride_ii', status: 'CLOSED'});
  });

  test('outside the hours every attraction is closed, whatever the feed says', () => {
    // After the close the feed reads "営業終了", before opening "点検中", and inside the hours it carries bands.
    for (const statuses of [afterClose, beforeOpening, inHours]) {
      const live = seaParadiseLiveData(attractions, statuses, false);
      expect(live).toHaveLength(16);
      expect(live.every((entry) => entry.status === 'CLOSED' && entry.queue === undefined)).toBe(true);
    }
  });

  test('a key the feed carries that the page does not list gets nothing, and is reported', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const live = byId(seaParadiseLiveData(attractions, {...inHours, brand_new_ride: {statusKey: 'time20', statusTitle: '20分'}}, true));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/brand_new_ride/));
    expect(live.has('brand_new_ride')).toBe(false);
    expect(live.size).toBe(16);
  });

  test('a status the page does not style publishes nothing for that attraction, and is reported', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const live = byId(seaParadiseLiveData(attractions, {...inHours, viking: {statusKey: 'something_new', statusTitle: '新しい状態'}}, true));
    expect(live.has('viking')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/viking.*something_new/));
    expect(live.get('surf_coaster')).toMatchObject({status: 'OPERATING'});
    expect(live.size).toBe(15);
  });

  test('an attraction the feed says nothing about gets nothing, and no status is no entry', () => {
    const {surf_coaster, ...rest} = inHours;
    expect(byId(seaParadiseLiveData(attractions, rest, true)).has('surf_coaster')).toBe(false);
    const quiet = byId(seaParadiseLiveData(attractions, {...inHours, viking: {statusKey: 'no_setting', statusTitle: '-'}}, true));
    expect(quiet.has('viking')).toBe(false);
    expect(quiet.size).toBe(15);
  });
});
