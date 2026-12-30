import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  facilityHours,
  parseHours,
  parseStatusPage,
  SeaParadise,
  seaParadiseAttractions,
  seaParadiseLiveData,
  seaParadiseStatus,
} from '../seaparadise.js';
import {AttractionTypeEnum, type EntitySchedule, type LiveData} from '@themeparks/typelib';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';
import {setHttpTransport} from '../../../httpProxy.js';
import {formatDate} from '../../../datetime.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

/** One facility of a captured day's hours. */
type Facility = {id: string; heading: string; businessHours: Record<string, unknown>};

// The park's own pages and answers, each captured as the park served it: the
// status page in Japanese and in English, the status feed after the close on
// 2026-12-29, before opening and inside the hours on 2026-12-30, and the
// hours of two published days and of a day the park had not published yet.
const pageJa = fixture('status-page-ja.html');
const pageEn = fixture('status-page-en.html');
const afterClose = JSON.parse(fixture('status-after-close-2026-12-29.json'));
const beforeOpening = JSON.parse(fixture('status-before-opening-2026-12-30.json'));
const inHours = JSON.parse(fixture('status-in-hours-2026-12-30.json'));
const hours30: Facility[] = JSON.parse(fixture('hours-2026-12-30.json'));
const hours31: Facility[] = JSON.parse(fixture('hours-2026-12-31.json'));
const unpublished = JSON.parse(fixture('hours-unpublished.json'));

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

beforeEach(() => {
  CacheLib.clearAll({includePersistent: true});
  setHttpTransport(null);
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

  test('an attraction the park lists later is listed too, with the name its pages give it', () => {
    // One more ride block on each page, copied from the Viking block and given a key the park does not use.
    const block = (page: string, key: string) => {
      // The Viking block: from its heading to the end of its table.
      const status = page.indexOf('data-operation-status="viking"');
      const start = page.lastIndexOf('<h3', status);
      const end = page.indexOf('</table>', status) + '</table>'.length;
      expect(start).toBeGreaterThan(page.lastIndexOf('<h3', page.indexOf('data-operation-status="surf_coaster"')));
      const copy = page.slice(start, end).replace('data-operation-status="viking"', `data-operation-status="${key}"`);
      return page.slice(0, end) + copy + page.slice(end);
    };
    const attractions = seaParadiseAttractions(block(pageJa, 'brand_new_ride'), block(pageEn, 'brand_new_ride'));
    expect(attractions).toHaveLength(17);
    expect(attractions.find((a) => a.key === 'brand_new_ride')).toEqual({key: 'brand_new_ride', nameJa: 'バイキング', nameEn: 'Viking', kind: 'wait'});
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

  test('with no English page at all, every attraction keeps its Japanese name only', () => {
    const attractions = seaParadiseAttractions(pageJa, null);
    expect(attractions).toHaveLength(16);
    expect(attractions.every((attraction) => attraction.nameEn === null)).toBe(true);
    expect(attractions.find((a) => a.key === 'tour_bus')).toEqual({key: 'tour_bus', nameJa: '島内周遊バス', nameEn: null, kind: 'running'});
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
  });

  test('an answer that is not a list is an error, not a day with no hours', () => {
    expect(() => parseHours({error: 'maintenance'})).toThrow(/not a list/);
    expect(() => parseHours('{"error":"maintenance"}')).toThrow(/not a list/);
    expect(() => parseHours(null)).toThrow(/not a list/);
  });

  test('a facility without times, or closed for the day, has no hours', () => {
    const shut = {id: '1', heading: 'プレジャーランド', startAt: null, endAt: null, lastAt: null, temporaryClosure: true};
    expect(facilityHours(shut, '2026-12-30', 'Asia/Tokyo')).toBeNull();
    expect(facilityHours({...shut, temporaryClosure: false}, '2026-12-30', 'Asia/Tokyo')).toBeNull();
    expect(facilityHours({...shut, temporaryClosure: false, startAt: '10:00:00', endAt: '10:00:00'}, '2026-12-30', 'Asia/Tokyo')).toBeNull();
  });

  test('a facility with times has them in the park\'s time, and each day can differ', () => {
    const day30 = parseHours(hours30).find((f) => f.heading === 'プレジャーランド')!;
    const day31 = parseHours(hours31).find((f) => f.heading === 'プレジャーランド')!;
    expect(facilityHours(day30, '2026-12-30', 'Asia/Tokyo')).toEqual({openingTime: '2026-12-30T10:30:00+09:00', closingTime: '2026-12-30T17:30:00+09:00'});
    // On the 31st the game houses close earlier than Pleasure Land.
    expect(facilityHours(day31, '2026-12-31', 'Asia/Tokyo')).toEqual({openingTime: '2026-12-31T10:30:00+09:00', closingTime: '2026-12-31T17:30:00+09:00'});
    const games31 = parseHours(hours31).find((f) => f.heading === 'カーニバルハウス')!;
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

// ── The destination ──────────────────────────────────────────────


// The captured day, with one facility closed for the day.
const shutForTheDay = (heading: string): Facility[] => hours30.map((facility) => (facility.heading === heading
  ? {...facility, businessHours: {...facility.businessHours, temporaryClosure: true}}
  : facility));

type Pages = {
  status?: unknown | Error;
  pageJa?: string | Error;
  pageEn?: string | Error;
  hours?: Record<string, unknown | Error>;
};

/** Answer each of the park's requests with a captured answer, or fail it. */
function stubbedPark(pages: Pages = {}) {
  const park = new SeaParadise({config: {baseUrl: 'https://park.invalid', statusUrl: 'https://status.invalid/seaparaOperationStatus.php'}});
  const respond = (body: unknown | Error | undefined, fallback: unknown, json: boolean): Promise<HTTPObj> => {
    if (body instanceof Error) return Promise.reject(body);
    const value = body === undefined ? fallback : body;
    return Promise.resolve((json ? {json: async () => value} : {text: async () => String(value)}) as any as HTTPObj);
  };
  const fetchStatus = vi.fn(() => respond(pages.status, inHours, true));
  const fetchStatusPage = vi.fn((language: string) => respond(language === 'en' ? pages.pageEn : pages.pageJa, language === 'en' ? pageEn : pageJa, false));
  // A day the test says nothing about is as captured on the 30th if it is today, and not published at all if it is later.
  const fetchHours = vi.fn((date: string) => respond(pages.hours?.[date], date === '2026-12-30' ? hours30 : unpublished, true));
  park.fetchStatus = fetchStatus as any;
  park.fetchStatusPage = fetchStatusPage as any;
  park.fetchHours = fetchHours as any;
  return {park, fetchStatus, fetchStatusPage, fetchHours};
}

const allClosed = (live: LiveData[]) =>
  live.length === 16 && live.every((entry) => entry.status === 'CLOSED' && entry.queue === undefined);

describe('Yokohama Hakkeijima Sea Paradise', () => {
  test('a destination, a park, and its sixteen attractions under the park', async () => {
    const entities = byId(await stubbedPark().park.getEntities());
    expect(entities.size).toBe(18);
    expect(entities.get('seaparadise')).toMatchObject({
      entityType: 'DESTINATION', name: {en: 'Yokohama Hakkeijima Sea Paradise', ja: '横浜・八景島シーパラダイス'}, timezone: 'Asia/Tokyo',
      location: {latitude: 35.337442, longitude: 139.647333},
    });
    expect(entities.get('seaparadise-park')).toMatchObject({entityType: 'PARK', parentId: 'seaparadise', destinationId: 'seaparadise'});
    expect(entities.get('viking')).toMatchObject({
      entityType: 'ATTRACTION', name: {ja: 'バイキング', en: 'Viking'}, attractionType: AttractionTypeEnum.RIDE,
      parentId: 'seaparadise-park', parkId: 'seaparadise-park', destinationId: 'seaparadise', timezone: 'Asia/Tokyo',
    });
    // Where the park gives no Latin name the name is Japanese only.
    expect(entities.get('rock_and_rock')!.name).toEqual({ja: 'ソニックチューン'});
    // The three the page gives a running state are transport: a cruise, a tour bus and a train.
    for (const key of ['paradise_cruise', 'tour_bus', 'sea_train']) {
      expect(entities.get(key)).toMatchObject({entityType: 'ATTRACTION', attractionType: AttractionTypeEnum.TRANSPORT});
    }
    const attractions = [...entities.values()].filter((entity) => entity.entityType === 'ATTRACTION');
    expect(attractions.filter((entity) => entity.attractionType === AttractionTypeEnum.RIDE)).toHaveLength(13);
  });

  test('inside the hours: waits, the three that run, and what is suspended for the day', async () => {
    const live = byId(await stubbedPark().park.getLiveData()); // 12:00 in Tokyo
    expect(live.get('surf_coaster')).toEqual({id: 'surf_coaster', status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
    expect(live.get('viking')).toEqual({id: 'viking', status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    expect(live.get('paradise_cruise')).toEqual({id: 'paradise_cruise', status: 'OPERATING'});
    expect(live.get('tour_bus')).toEqual({id: 'tour_bus', status: 'OPERATING'});
    expect(live.get('aqua_ride_ii')).toEqual({id: 'aqua_ride_ii', status: 'CLOSED'});
    expect(live.size).toBe(16);
  });

  test('before the rides open, everything is closed although the feed says each is under inspection', async () => {
    vi.setSystemTime(new Date('2026-12-30T01:10:00Z')); // 10:10 in Tokyo. The island opened at 09:00 and the rides open at 10:30
    expect(allClosed(await stubbedPark({status: beforeOpening}).park.getLiveData())).toBe(true);
  });

  test('after the rides have closed, everything is closed although the feed still carries bands', async () => {
    vi.setSystemTime(new Date('2026-12-30T08:31:00Z')); // 17:31 in Tokyo. The island is open until 21:30
    expect(allClosed(await stubbedPark().park.getLiveData())).toBe(true);
  });

  test('a day the park has not published the rides\' hours for yet is closed all day', async () => {
    expect(allClosed(await stubbedPark({hours: {'2026-12-30': []}}).park.getLiveData())).toBe(true);
  });

  test('hours that cannot be read fail the live data, and the failure is not kept', async () => {
    const {park} = stubbedPark({hours: {'2026-12-30': new Error('hours down')}});
    await expect(park.getLiveData()).rejects.toThrow(/hours down/);
    park.fetchHours = vi.fn(async () => ({json: async () => hours30}) as any as HTTPObj);
    expect(await park.getLiveData()).toHaveLength(16);
  });

  test('an error message where today\'s hours should be fails the live data rather than close every ride', async () => {
    const {park} = stubbedPark();
    park.fetchHours = vi.fn(async () => ({json: async () => ({error: 'maintenance'})}) as any as HTTPObj);
    await expect(park.getLiveData()).rejects.toThrow(/not a list/);
  });

  test('a status page that is not the status page is a failure, not an empty roster, and the failure is not kept', async () => {
    const {park} = stubbedPark({pageJa: '<html><body>メンテナンス中</body></html>'});
    await expect(park.getEntities()).rejects.toThrow(/no status/i);
    await expect(park.getLiveData()).rejects.toThrow(/no status/i);
    park.fetchStatusPage = vi.fn(async (language: string) => ({text: async () => (language === 'en' ? pageEn : pageJa)} as any as HTTPObj));
    expect(await park.getEntities()).toHaveLength(18);
  });

  test('a status feed with no status on it is a failure, not an empty answer', async () => {
    const {park} = stubbedPark({status: '<html><body>メンテナンス中</body></html>'});
    await expect(park.getLiveData()).rejects.toThrow(/no status/i);
  });

  test('schedules: the island\'s hours for the park and the rides\' area for each ride, with thirty days asked for in order', async () => {
    const {park, fetchHours} = stubbedPark();
    const schedules = await park.getSchedules();
    expect(schedules).toHaveLength(14); // the park and the thirteen rides
    expect(schedules[0].id).toBe('seaparadise-park');
    expect(schedules[0].schedule).toEqual([
      {date: '2026-12-30', type: 'OPERATING', openingTime: '2026-12-30T09:00:00+09:00', closingTime: '2026-12-30T21:30:00+09:00'},
    ]);
    const viking = schedules.find((entry) => entry.id === 'viking')!;
    expect(viking.schedule).toEqual([
      {date: '2026-12-30', type: 'OPERATING', openingTime: '2026-12-30T10:30:00+09:00', closingTime: '2026-12-30T17:30:00+09:00'},
    ]);
    // The park publishes no hours of their own for the cruise, the tour bus and the sea train.
    for (const key of ['paradise_cruise', 'tour_bus', 'sea_train']) {
      expect(schedules.some((entry) => entry.id === key)).toBe(false);
    }
    const asked = fetchHours.mock.calls.map((call) => call[0]);
    expect(asked).toHaveLength(30);
    expect(asked[0]).toBe('2026-12-30');
    expect(asked[1]).toBe('2026-12-31');
    expect(asked[29]).toBe('2027-01-28');
    expect(new Set(asked).size).toBe(30);
  });

  test('the days ahead are read once every twelve hours, not each time the schedule is asked for', async () => {
    const {park, fetchHours} = stubbedPark();
    await park.getSchedules();
    await park.getSchedules();
    expect(fetchHours).toHaveBeenCalledTimes(30);
    // An hour later the quarter-hour cache of a single day has lapsed, and the days are not asked for again.
    vi.setSystemTime(new Date('2026-12-30T04:00:00Z'));
    await park.getSchedules();
    expect(fetchHours).toHaveBeenCalledTimes(30);
    // Twelve hours after they were read, they are read again.
    vi.setSystemTime(new Date('2026-12-30T15:00:01Z'));
    await park.getSchedules();
    expect(fetchHours).toHaveBeenCalledTimes(60);
  });

  test('a list with a day that could not be read is asked for again a quarter of an hour later', async () => {
    const parkDays = (schedules: EntitySchedule[]) => schedules.find((entry) => entry.id === 'seaparadise-park')!.schedule!.map((entry) => entry.date);
    const {park} = stubbedPark({hours: {'2027-01-03': new Error('that day is down')}});
    expect(parkDays(await park.getSchedules())).not.toContain('2027-01-03');

    // The day can be read again. The list that lacks it is kept for the rest of the quarter of an hour ...
    const again = vi.fn(async (date: string) => ({json: async () => (date === '2026-12-30' || date === '2027-01-03' ? hours30 : unpublished)}) as any as HTTPObj);
    park.fetchHours = again as any;
    vi.setSystemTime(new Date('2026-12-30T03:10:00Z'));
    expect(parkDays(await park.getSchedules())).not.toContain('2027-01-03');
    expect(again).not.toHaveBeenCalled();

    // ... and no longer.
    vi.setSystemTime(new Date('2026-12-30T03:16:00Z'));
    expect(parkDays(await park.getSchedules())).toEqual(['2026-12-30', '2027-01-03']);
    expect(again).toHaveBeenCalledTimes(30);
  });

  test('a day the rides\' area is shut, unpublished or unreadable is left out while the other days stand', async () => {
    const {park} = stubbedPark({hours: {
      '2026-12-30': hours30,
      '2026-12-31': hours31,
      '2027-01-01': shutForTheDay('プレジャーランド'),
      '2027-01-02': shutForTheDay('開島時間'),
      '2027-01-03': new Error('that day is down'),
      '2027-01-05': hours30,
    }});
    const schedules = await park.getSchedules();
    const dates = (id: string) => schedules.find((entry) => entry.id === id)!.schedule!.map((entry) => entry.date);
    // The 4th is unpublished, so it is not there. The 3rd could not be read, so it is not there either.
    expect(dates('seaparadise-park')).toEqual(['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-05']);
    expect(dates('viking')).toEqual(['2026-12-30', '2026-12-31', '2027-01-02', '2027-01-05']);
    // The two lists are not one list: each entity has its own.
    expect(schedules.find((entry) => entry.id === 'viking')!.schedule).not.toBe(schedules.find((entry) => entry.id === 'surf_coaster')!.schedule);
  });

  test('when the park\'s English page cannot be read, attractions keep their Japanese names and the live data still publishes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({pageEn: new Error('english page down')});
    const entities = byId(await park.getEntities());
    expect(entities.size).toBe(18);
    expect(entities.get('viking')!.name).toEqual({ja: 'バイキング'});
    expect(await park.getLiveData()).toHaveLength(16);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/English/));

    // A roster built without its Latin names is not kept for long: sixteen minutes later the pages are asked for again.
    const restored = vi.fn(async (language: string) => ({text: async () => (language === 'en' ? pageEn : pageJa)} as any as HTTPObj));
    park.fetchStatusPage = restored as any;
    vi.setSystemTime(new Date('2026-12-30T03:16:00Z'));
    expect(byId(await park.getEntities()).get('viking')!.name).toEqual({ja: 'バイキング', en: 'Viking'});
    expect(restored).toHaveBeenCalledTimes(2);
    // A complete roster is kept: an hour later nothing is asked for again.
    vi.setSystemTime(new Date('2026-12-30T04:30:00Z'));
    await park.getEntities();
    expect(restored).toHaveBeenCalledTimes(2);
  });

  test('an English page that answers without a status on it costs the Latin names only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({pageEn: '<html><body>Under maintenance</body></html>'});
    expect(await park.getLiveData()).toHaveLength(16);
    expect(byId(await park.getEntities()).get('viking')!.name).toEqual({ja: 'バイキング'});
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/English/));
  });

  test('an English page that does not answer holds the attractions up for ten seconds, no longer', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout'], now: new Date('2026-12-30T03:00:00Z')});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark();
    park.fetchStatusPage = ((language: string) => (language === 'en'
      ? new Promise(() => {})
      : Promise.resolve({text: async () => pageJa}))) as any;
    const roster = park.getRoster();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await roster).toMatchObject({latinNames: false, attractions: {length: 16}});
  });

  test('a Japanese page that fails while the English one is still loading is a handled failure', async () => {
    const unhandled = vi.fn();
    const others = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', unhandled);
    try {
      const {park} = stubbedPark();
      park.fetchStatusPage = ((language: string) => (language === 'ja'
        ? Promise.reject(new Error('japanese page down'))
        : new Promise((resolve) => setTimeout(() => resolve({text: async () => pageEn}), 20)))) as any;
      await expect(park.getRoster()).rejects.toThrow(/japanese page down/);
      await new Promise((resolve) => setTimeout(resolve, 40));
    } finally {
      process.removeListener('unhandledRejection', unhandled);
      for (const listener of others) process.on('unhandledRejection', listener);
    }
    expect(unhandled).not.toHaveBeenCalled();
  });

  test('the rides\' hours are inclusive at both ends', async () => {
    vi.setSystemTime(new Date('2026-12-30T01:30:00Z')); // 10:30 in Tokyo, when the rides open
    expect(byId(await stubbedPark().park.getLiveData()).get('viking')).toMatchObject({status: 'OPERATING'});
    vi.setSystemTime(new Date('2026-12-30T08:30:00Z')); // 17:30, when they close
    expect(byId(await stubbedPark().park.getLiveData()).get('viking')).toMatchObject({status: 'OPERATING'});
    vi.setSystemTime(new Date('2026-12-30T08:30:01Z')); // a second later
    expect(byId(await stubbedPark().park.getLiveData()).get('viking')).toMatchObject({status: 'CLOSED'});
  });

  // These two send real requests through the HTTP queue, which schedules its work by the clock, so they run on the real one.
  test('requests go where the park publishes: its status file, its page in two languages, and one day of hours per date', async () => {
    vi.useRealTimers();
    const today = formatDate(new Date(), 'Asia/Tokyo');
    const urls: string[] = [];
    setHttpTransport(async (request) => {
      urls.push(request.url);
      if (request.url.includes('park.invalid')) {
        if (request.url.includes('businessHours.jsp')) return new Response(JSON.stringify(hours30), {status: 200});
        return new Response(request.url.includes('/en/') ? pageEn : pageJa, {status: 200, headers: {'content-type': 'text/html'}});
      }
      return new Response(JSON.stringify(inHours), {status: 200});
    });
    try {
      const park = new SeaParadise({config: {baseUrl: 'https://park.invalid/', statusUrl: 'https://status.invalid/seaparaOperationStatus.php'}});
      await park.getEntities();
      await park.getLiveData();
    } finally {
      setHttpTransport(null);
    }
    expect(urls).toContain('https://park.invalid/pleasureland/attraction/time.html');
    expect(urls).toContain('https://park.invalid/en/pleasureland/attraction/time.html');
    expect(urls).toContain('https://status.invalid/seaparaOperationStatus.php');
    // The trailing slash on the base is not doubled, and the date is the only parameter.
    expect(urls).toContain(`https://park.invalid/api/cache/v1/businessHours.jsp?dateAt=${today}`);
    expect(urls.filter((url) => url.includes('businessHours.jsp'))).toEqual([`https://park.invalid/api/cache/v1/businessHours.jsp?dateAt=${today}`]);
    // Every request is a plain GET. The park asks for no header of its own.
    expect(urls).toHaveLength(4); // the page in two languages, the status feed and today's hours
  });

  test('missing settings are errors that name the setting', async () => {
    vi.useRealTimers();
    await expect(new SeaParadise({config: {statusUrl: 'https://status.invalid/file.php'}}).getEntities()).rejects.toThrow(/SEAPARADISE_BASEURL/);
    await expect(new SeaParadise({config: {baseUrl: 'https://park.invalid'}}).fetchStatus()).rejects.toThrow(/SEAPARADISE_STATUSURL/);
    await expect(new SeaParadise().getEntities()).rejects.toThrow(/SEAPARADISE_BASEURL/);
  });
});

describe('how often the status feed and today\'s hours are asked for', () => {
  /** Reads of each when live data is asked for at each of these times, in Tokyo. The rides open at 10:30 and close at 17:30. */
  const reads = async (stub: ReturnType<typeof stubbedPark>, times: string[]) => {
    for (const time of times) {
      vi.setSystemTime(new Date(`2026-12-30T${time}+09:00`));
      await stub.park.getLiveData();
    }
    return [stub.fetchStatus.mock.calls.length, stub.fetchHours.mock.calls.length];
  };

  test('shut: once per half hour, and again half an hour before the rides open', async () => {
    const stub = stubbedPark({status: beforeOpening});
    expect(await reads(stub, ['05:00:00', '05:29:00'])).toEqual([1, 1]);
    expect(await reads(stub, ['05:31:00'])).toEqual([2, 2]);
    // An answer of 09:45 is not kept past 10:00.
    expect(await reads(stub, ['09:45:00', '09:59:00'])).toEqual([3, 3]);
    expect(await reads(stub, ['10:00:01'])).toEqual([4, 4]);
  });

  test('open: the statuses once per minute and the hours once per quarter of an hour', async () => {
    const stub = stubbedPark();
    expect(await reads(stub, ['12:00:00', '12:00:50'])).toEqual([1, 1]);
    expect(await reads(stub, ['12:01:01', '12:14:00'])).toEqual([3, 1]);
    expect(await reads(stub, ['12:15:01'])).toEqual([4, 2]);
  });

  test('hours that cannot be read keep the open rate, and the statuses are still kept', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park, fetchStatus} = stubbedPark({hours: {'2026-12-30': new Error('hours down')}});
    vi.setSystemTime(new Date('2026-12-30T22:00:00+09:00'));
    expect((await park.getStatusFeed()).keepSeconds).toBe(60);
    await park.getStatusFeed();
    expect(fetchStatus).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/No hours/));
  });
});
