import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  Yomiuriland,
  nameKey,
  parseAttractionIndex,
  parseCalendarPayload,
  parseRowStatus,
  parseWaitPage,
} from '../yomiuriland.js';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

// The park's own pages, trimmed. The wait pages are the five states the page
// has been seen in; the open one was published on 11 November 2026 at 18:37.
const index = fixture('attractions.html');
const waitOpen = fixture('wait-open.html');
const waitQuiet = fixture('wait-all-under-15.html');
const waitClosedDay = fixture('wait-closed-day.html');
const waitEnded = fixture('wait-ended.html');
const waitBeforeOpen = fixture('wait-before-open.html');
const calendarPage = fixture('calendar-page.html');
// The calendar page's data file for December 2026 and January 2027. Values
// that are not opening hours are blanked; their positions are kept.
const payload = fixture('calendar-payload.js');

type Pages = {
  index?: string | Error;
  wait?: string | Error;
  calendarPage?: string | Error;
  payload?: string | Error;
};

function stubbedPark(pages: Pages = {}) {
  const park = new Yomiuriland({config: {baseUrl: 'https://park.invalid', waitUrl: 'https://wait.invalid/waiting/'}});
  const respond = (body: string | Error) => {
    if (body instanceof Error) throw body;
    return {text: async () => body} as any as HTTPObj;
  };
  const fetchPayload = vi.fn(async (_path: string) => respond(pages.payload ?? payload));
  park.fetchAttractionIndex = vi.fn(async () => respond(pages.index ?? index)) as any;
  park.fetchWaitPage = vi.fn(async () => respond(pages.wait ?? waitEnded)) as any;
  park.fetchCalendarPage = vi.fn(async () => respond(pages.calendarPage ?? calendarPage)) as any;
  park.fetchCalendarPayload = fetchPayload as any;
  return {park, fetchPayload};
}

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

beforeEach(() => {
  CacheLib.clearAll({includePersistent: true}); // the rides seen listed survive a plain clear
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-04T05:00:00Z')); // 14:00 in Tokyo, park open 10:00-20:30
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('attraction index', () => {
  test('one attraction per item, keyed on its slug; the item that links elsewhere is left out', () => {
    const attractions = parseAttractionIndex(index);
    expect(attractions).toHaveLength(43); // 44 items, one is the sea lion show
    expect(attractions[0]).toEqual({slug: 'lipovitan', name: 'リポビタンロケット☆ルナ'});
    expect(attractions.map((a) => a.slug)).toContain('bandit');
    expect(attractions.map((a) => a.name)).not.toContain('アシカショー');
    expect(new Set(attractions.map((a) => a.slug)).size).toBe(43);
  });

  test('entities sit under the park, with Japanese names', async () => {
    const {park} = stubbedPark();
    const entities = byId(await park.getEntities());
    expect(entities.size).toBe(43); // destination, park, 41 attractions
    expect(entities.get('yomiuriland-park')).toMatchObject({entityType: 'PARK', timezone: 'Asia/Tokyo'});
    expect(entities.get('bandit')).toMatchObject({
      entityType: 'ATTRACTION',
      name: {ja: 'バンデット'},
      parentId: 'yomiuriland-park',
      destinationId: 'yomiuriland',
      timezone: 'Asia/Tokyo',
    });
  });

  test('the game corner and the prize stall are not attractions; anything new on the index is', async () => {
    const item = index.slice(index.indexOf('<li class="yl-attractions__item">'), index.indexOf('</li>') + 5);
    const added = item.replaceAll('lipovitan', 'brand-new').replace('リポビタンロケット☆ルナ', '新アトラクション');
    const withNew = index.replace(item, item + added);
    expect(withNew).not.toBe(index);
    const entities = byId(await stubbedPark({index: withNew}).park.getEntities());
    expect(entities.size).toBe(44);
    expect(entities.has('playpark')).toBe(false);
    expect(entities.has('shateki')).toBe(false);
    expect(entities.get('brand-new')).toMatchObject({entityType: 'ATTRACTION'});
  });

  test('an index with no attractions on it is a failure and is not kept', async () => {
    const {park} = stubbedPark({index: '<html><body>maintenance</body></html>'});
    await expect(park.getEntities()).rejects.toThrow(/no attractions/);
    park.fetchAttractionIndex = (async () => ({text: async () => index})) as any;
    expect(await park.getEntities()).toHaveLength(43);
  });

  test('missing settings are errors that name the setting', async () => {
    await expect(new Yomiuriland({config: {baseUrl: '', waitUrl: 'https://wait.invalid/'}}).getEntities())
      .rejects.toThrow(/YOMIURILAND_BASEURL/);
    await expect(new Yomiuriland({config: {baseUrl: 'https://park.invalid', waitUrl: ''}}).fetchWaitPage())
      .rejects.toThrow(/YOMIURILAND_WAITURL/);
  });
});

describe('wait page', () => {
  test('the four states', () => {
    expect(parseWaitPage(waitOpen).state).toBe('open');
    expect(parseWaitPage(waitBeforeOpen)).toEqual({state: 'beforeOpen', rows: [], othersUnder15: false});
    expect(parseWaitPage(waitEnded)).toEqual({state: 'ended', rows: [], othersUnder15: false});
    expect(parseWaitPage(waitClosedDay)).toEqual({state: 'closedDay', rows: [], othersUnder15: false});
    expect(parseWaitPage('<html><body>maintenance</body></html>').state).toBeNull();
  });

  test('rows come from the wait block only, not from the navigation list', () => {
    const page = parseWaitPage(waitOpen);
    expect(page.rows).toHaveLength(16);
    expect(page.rows.map((r) => r.name)).not.toContain('料金・チケット');
    expect(page.othersUnder15).toBe(true);
    expect(page.rows[0]).toEqual({kind: 'suspend', name: 'スプラッシュU.F.O.', slug: 'splashufo', text: '終日運休'});
    // Old ".html" links and new "/slug/" links, http and https, all reduce to the slug.
    expect(page.rows.find((r) => r.name === 'バンデット')).toEqual({kind: 'wait_time', name: 'バンデット', slug: 'bandit', text: '45分'});
    expect(page.rows.find((r) => r.name === 'ミルキーウェイ')!.slug).toBe('swinger');
  });

  test('the quiet-day page says everything is under 15 minutes and lists only what is stopped', () => {
    const page = parseWaitPage(waitQuiet);
    expect(page.state).toBe('open');
    expect(page.othersUnder15).toBe(true);
    expect(page.rows.filter((r) => r.kind === 'wait_time').map((r) => r.name)).toEqual(['ゴンドラ スカイシャトル']);
  });

  test('names differing only in brackets, spacing and dashes are the same name', () => {
    expect(nameKey('お化け屋敷「ひゅ～どろ」')).toBe(nameKey('お化け屋敷ひゅ～どろ'));
    expect(nameKey('シーチキンGO！')).toBe(nameKey('シーチキン GO！'));
    expect(nameKey('ゴーカート ハイウェイコース')).toBe(nameKey('ゴーカート　ハイウェイコース'));
    expect(nameKey('クレージーヒュー')).not.toBe(nameKey('クレージーストン'));
  });
});

describe('row status', () => {
  const at = (text: string, now = '14:00', kind: 'wait_time' | 'suspend' = 'suspend') => parseRowStatus({kind, text}, now);

  test.each([
    ['45分', {status: 'OPERATING', waitTime: 45}],
    ['150分', {status: 'OPERATING', waitTime: 150}],
    ['運行中', {status: 'OPERATING'}],
    ['時間指定券販売中', {status: 'OPERATING'}],
    ['運休', {status: 'DOWN'}],
    ['運休中', {status: 'DOWN'}],
    ['終日運休', {status: 'CLOSED'}],
    ['受付終了', {status: 'CLOSED'}],
    ['受付終了 ', {status: 'CLOSED'}],
    ['整理券発券終了', {status: 'CLOSED'}],
    ['整理券配布終了', {status: 'CLOSED'}],
    ['強風のため運休', {status: 'DOWN'}],
    ['11:00の回から再開', {status: 'DOWN'}],
  ])('%s', (text, expected) => {
    expect(at(text)).toEqual(expected);
  });

  test('an ending with a time is open until that time and closed from it', () => {
    expect(at('17:55受付終了', '17:54')).toEqual({status: 'OPERATING'});
    expect(at('17:55受付終了', '17:55')).toEqual({status: 'CLOSED'});
    expect(at('17:55受付終了', '18:37')).toEqual({status: 'CLOSED'});
    expect(at('15:30時間指定券販売終了', '09:59')).toEqual({status: 'OPERATING'});
    expect(at('15:30時間指定券販売終了', '15:31')).toEqual({status: 'CLOSED'});
    // A single-digit hour is still compared as a time, not as text.
    expect(at('9:30受付終了', '10:00')).toEqual({status: 'CLOSED'});
  });

  // Seen on the page on 29 December 2026: the pair seats stopped, the ride did not.
  test.each([
    ['ペアシートのみ受付終了', {status: 'OPERATING'}],
    ['ペアシートのみ 受付終了 ', {status: 'OPERATING'}],
    ['20:00ペアシートのみ受付終了', {status: 'OPERATING'}],
    ['ペアシートのみ20:00受付終了', {status: 'OPERATING'}],
    ['VRコースのみ整理券発券終了', {status: 'OPERATING'}],
    ['2人乗りのみ受付終了', {status: 'OPERATING'}],
    ['30分 ペアシートのみ受付終了', {status: 'OPERATING', waitTime: 30}],
    ['30分（ペアシートのみ受付終了）', {status: 'OPERATING', waitTime: 30}],
    ['ペアシートのみ受付終了 30分', {status: 'OPERATING', waitTime: 30}],
  ])('an ending for one part only leaves the attraction open: %s', (text, expected) => {
    expect(at(text, '20:22')).toEqual(expected);
  });

  test.each([
    '受付終了', '20:15受付終了', '整理券発券終了', '時間指定券販売終了',
    // "Today only" is about the day, not about a part of the attraction.
    '本日のみ受付終了', '本日のみ運休', '平日のみ営業 受付終了',
    // The whole attraction ends after one part did.
    'ペアシートのみ受付終了、20:15受付終了', 'ペアシートのみ受付終了 終日運休',
  ])('an ending for the whole attraction is still closed: %s', (text) => {
    expect(at(text, '20:22')).toEqual({status: 'CLOSED'});
  });

  test('a part that stopped does not make unknown text readable', () => {
    expect(at('ペアシートのみ受付終了 貸切')).toBeNull();
    expect(at('ペアシートのみ')).toBeNull();
  });

  // `一時受付中止` was on the page on 30 December 2026 for three rides, each of
  // which listed a queue again within 90 minutes.
  test.each([
    '一時受付中止', '一時受付中止 ', '一時 受付中止', '一時中止', '一時運休', '一時休止', '一時停止中', '一時的に受付中止',
    '強風のため一時受付中止', '機材調整のため一時受付中止', '一時受付中止（安全確認のため）', '安全点検終了まで一時受付中止',
  ])('a temporary stop is down, not closed, whatever reason stands beside it: %s', (text) => {
    expect(at(text)).toEqual({status: 'DOWN'});
  });

  test.each([
    '受付中止', '本日受付中止', '終日中止', '機材調整のため受付中止', '休止',
    // Said for the day, or already ended: the temporary stop before it no longer counts.
    '一時受付中止 終日運休', '一時受付中止、受付終了', '一時受付中止 13:50受付終了',
  ])('a stop that is not said to be temporary is closed: %s', (text) => {
    expect(at(text)).toEqual({status: 'CLOSED'});
  });

  // Only 運休 on its own is down. With a day, dates or a planned closure it is
  // closed, also when the weather is the reason given.
  test.each([
    '終日運休', '本日運休', '本日は運休', '本日のみ運休', '今日は運休', '当日運休', '強風のため終日運休', '本日は強風のため運休',
    '12/30～1/5運休', '12月30日～1月5日運休', '1/5まで運休', '1月5日まで運休', '12月30日から運休', '1/6より再開 12/30～1/5運休',
    '定期点検のため運休', '点検のため運休', '冬季運休', '期間運休', '機材調整のため運休', '計画運休',
  ])('運休 for a day, a period or a planned closure is closed: %s', (text) => {
    expect(at(text)).toEqual({status: 'CLOSED'});
  });

  test.each(['強風のため運休', '雨天のため運休', '本日運休 15:00から再開', '本日運休、15:00の回から再開'])(
    '運休 for the weather, or with a time it resumes that day, is down: %s', (text) => {
      expect(at(text)).toEqual({status: 'DOWN'});
    });

  test('a temporary stop with an ending still to come is down until that time', () => {
    expect(at('一時受付中止 19:50受付終了', '19:49')).toEqual({status: 'DOWN'});
    expect(at('一時受付中止 19:50受付終了', '19:50')).toEqual({status: 'CLOSED'});
  });

  // Every wording the page showed on 29 and 30 December 2026, at 14:00.
  test.each([
    ['15分', 'OPERATING'], ['運行中', 'OPERATING'], ['時間指定券販売中', 'OPERATING'],
    ['ペアシートのみ受付終了', 'OPERATING'], ['20:20受付終了', 'OPERATING'],
    ['10:10時間指定券販売終了', 'CLOSED'], ['時間指定券販売終了', 'CLOSED'], ['整理券発券終了', 'CLOSED'],
    ['終日運休', 'CLOSED'], ['運休', 'DOWN'], ['一時受付中止', 'DOWN'],
  ])('recorded wording %s is %s', (text, status) => {
    expect(at(text)?.status).toBe(status);
  });

  test('text that is neither a wait nor a known word is no status', () => {
    expect(at('')).toBeNull();
    expect(at('貸切')).toBeNull();
  });
});

describe('live data', () => {
  test('open page: listed queues, stopped attractions, and everything else open with no queue length', async () => {
    vi.setSystemTime(new Date('2026-12-04T09:37:00Z')); // 18:37 in Tokyo
    const {park} = stubbedPark({wait: waitOpen});
    const live = byId(await park.getLiveData());

    expect(live.size).toBe(34);
    expect(live.get('bandit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
    expect(live.get('carthighway')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 60}}});
    expect(live.get('splashufo')).toMatchObject({status: 'CLOSED'}); // 終日運休
    expect(live.get('hashibiro-go')).toEqual({id: 'hashibiro-go', status: 'DOWN'}); // 運休, on the page that says 終日運休 above
    expect(live.get('hyuu')).toMatchObject({status: 'CLOSED'}); // 17:55受付終了, and it is 18:37
    expect(live.get('gondola')).toMatchObject({status: 'OPERATING'}); // 運行中
    expect(live.get('gondola')!.queue).toBeUndefined();

    // Not listed: open, and no number is invented for "under 15 minutes".
    expect(live.get('merry')).toMatchObject({status: 'OPERATING'});
    expect(live.get('merry')!.queue).toBeUndefined();
  });

  test('a row joins by name before link, so two rows sharing a link stay two attractions', async () => {
    // The page has carried both towers under one link.
    const shared = waitOpen.replace('https://park.invalid/attraction/hyuu/', 'http://park.invalid/attraction/houston.html');
    expect(shared).not.toBe(waitOpen);
    const page = parseWaitPage(shared);
    expect(page.rows.filter((r) => r.slug === 'houston')).toHaveLength(2);

    vi.setSystemTime(new Date('2026-12-04T08:00:00Z')); // 17:00, before the 17:55 ending
    const {park} = stubbedPark({wait: shared.replace('<div class="status">17:55受付終了</div>', '<div class="status">30分</div>')});
    const live = byId(await park.getLiveData());
    expect(live.get('hyuu')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
    expect(live.get('houston')).toMatchObject({status: 'OPERATING'});
    expect(live.get('houston')!.queue).toBeUndefined(); // 17:55受付終了 at 17:00
  });

  test('every row of the open page joins an attraction, and no two index names reduce to the same key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const attractions = parseAttractionIndex(index);
    expect(new Set(attractions.map((a) => nameKey(a.name))).size).toBe(attractions.length);
    vi.setSystemTime(new Date('2026-12-04T09:37:00Z'));
    const {park} = stubbedPark({wait: waitOpen});
    await park.getLiveData();
    expect(warn).not.toHaveBeenCalled();
  });

  test('a row that joins nothing is reported, not silently dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stray = waitOpen
      .replace('<div class="name">バンデット</div>', '<div class="name">EV-グランプリ</div>')
      .replace('/attraction/bandit.html', '/attraction/ev-grandprix/');
    expect(parseWaitPage(stray).rows.find((r) => r.name === 'EV-グランプリ')!.slug).toBe('ev-grandprix');
    const {park} = stubbedPark({wait: stray});
    const live = byId(await park.getLiveData());
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"EV-グランプリ" \(45分\) matches no attraction/));
    // Known weakness: the attraction the row meant is then read as not listed.
    expect(live.get('bandit')).toMatchObject({status: 'OPERATING'});
    expect(live.get('bandit')!.queue).toBeUndefined();
  });

  test('a row whose name is not in the index joins by its link', async () => {
    const renamed = waitOpen.replace('<div class="name">バンデット</div>', '<div class="name">バンデット(新)コース</div>');
    expect(renamed).not.toBe(waitOpen);
    const {park} = stubbedPark({wait: renamed});
    expect(byId(await park.getLiveData()).get('bandit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
  });

  test('a row with an unknown status publishes nothing for that attraction, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const odd = waitOpen.replace('<div class="name">バンデット</div><div class="status">45分</div>', '<div class="name">バンデット</div><div class="status">貸切</div>');
    expect(odd).not.toBe(waitOpen);
    const {park} = stubbedPark({wait: odd});
    const live = byId(await park.getLiveData());
    expect(live.has('bandit')).toBe(false);
    expect(live.size).toBe(33);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Unknown wait status "貸切" for bandit/));
  });

  test.each([
    ['before opening', waitBeforeOpen],
    ['after closing', waitEnded],
    ['on a closed day', waitClosedDay],
  ])('%s every attraction the page tracks is closed', async (_label, wait) => {
    const {park} = stubbedPark({wait});
    const live = await park.getLiveData();
    expect(live).toHaveLength(34);
    expect(live.every((l) => l.status === 'CLOSED' && !l.queue)).toBe(true);
  });

  test('a row that stops only the pair seats leaves the ride open, and its full ending closes it', async () => {
    const swinger = /(<div class="name">ミルキーウェイ<\/div>\s*<div class="status">)[^<]*/;
    expect(waitOpen).toMatch(swinger);
    const on = async (text: string, now: string) => {
      vi.setSystemTime(new Date(now));
      return byId(await stubbedPark({wait: waitOpen.replace(swinger, `$1${text}`)}).park.getLiveData()).get('swinger')!;
    };
    const partial = await on('ペアシートのみ受付終了', '2026-12-29T11:22:00Z'); // 20:22 in Tokyo
    expect(partial).toMatchObject({status: 'OPERATING'});
    expect(partial.queue).toBeUndefined();
    CacheLib.clearAll();
    expect(await on('20:25受付終了', '2026-12-29T11:30:00Z')).toMatchObject({status: 'CLOSED'});
  });

  test.each(['一時受付中止', '運休'])('a ride marked %s is down while the park is open and closed once it shuts', async (text) => {
    const starship = /(<div class="name">ルーピングスターシップ<\/div>\s*<div class="status">)[^<]*/;
    const row = '<li class="suspend goodjobaarea"><a href="/attraction/starship/"><div class="name">ルーピングスターシップ</div><div class="status">' + text + '</div></a></li>';
    const wait = starship.test(waitOpen)
      ? waitOpen.replace(starship, `$1${text}`)
      : waitOpen.replace('<li class="suspend', `${row}<li class="suspend`);
    const on = async (now: string, pages: Pages = {}) => {
      CacheLib.clearAll();
      vi.setSystemTime(new Date(now));
      return byId(await stubbedPark({wait, ...pages}).park.getLiveData()).get('starship');
    };
    // The park is open 10:00-20:30 that day.
    expect(await on('2026-12-04T05:00:00Z')).toEqual({id: 'starship', status: 'DOWN'});
    expect(await on('2026-12-04T11:29:00Z')).toEqual({id: 'starship', status: 'DOWN'}); // 20:29
    expect(await on('2026-12-04T11:31:00Z')).toEqual({id: 'starship', status: 'CLOSED'}); // 20:31, row still there
    expect(await on('2026-12-04T18:00:00Z')).toEqual({id: 'starship', status: 'CLOSED'}); // 03:00
    expect(await on('2026-12-04T18:00:00Z', {wait: waitEnded})).toEqual({id: 'starship', status: 'CLOSED'});
    // Nothing to say the park is shut: the page is taken at its word.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await on('2026-12-04T18:00:00Z', {payload: new Error('HTTP request not OK: 404')})).toEqual({id: 'starship', status: 'DOWN'});
  });

  test('a page in no known state is a failure, not an empty answer, and is not kept', async () => {
    const {park} = stubbedPark({wait: '<html><body>Service Temporarily Unavailable</body></html>'});
    await expect(park.getLiveData()).rejects.toThrow(/no known state/);
    park.fetchWaitPage = (async () => ({text: async () => waitEnded})) as any;
    expect(await park.getLiveData()).toHaveLength(34);
  });

  describe('small attractions the page lists only on a busy day', () => {
    // Each was listed with a queue, then with an ending, on the evening of 29 December 2026.
    const SMALL = ['customgarage', 'nobottower', 'rescure'];

    test('not listed while the park is open: open, no number, with nothing remembered from an earlier page', async () => {
      const live = byId(await stubbedPark({wait: waitOpen}).park.getLiveData());
      for (const slug of SMALL) {
        expect(live.get(slug), slug).toMatchObject({status: 'OPERATING'});
        expect(live.get(slug)!.queue, slug).toBeUndefined();
      }
    });

    test('listed with an ending that has passed, on an open page: closed', async () => {
      vi.setSystemTime(new Date('2026-12-29T11:22:00Z')); // 20:22 in Tokyo
      const row = '<li class="suspend goodjobaarea"><a href="/attraction/customgarage/"><div class="name">カスタムガレージ</div><div class="status">20:15受付終了</div></a></li>';
      const wait = waitOpen.replace('<li class="suspend', `${row}<li class="suspend`);
      const live = byId(await stubbedPark({wait}).park.getLiveData());
      expect(live.get('customgarage')).toMatchObject({status: 'CLOSED'});
      expect(live.get('nobottower')).toMatchObject({status: 'OPERATING'});
    });

    test.each([
      ['before opening', waitBeforeOpen], ['after closing', waitEnded], ['on a closed day', waitClosedDay],
    ])('closed %s', async (_label, wait) => {
      const live = byId(await stubbedPark({wait}).park.getLiveData());
      for (const slug of SMALL) expect(live.get(slug), slug).toMatchObject({status: 'CLOSED'});
    });
  });

  describe('attractions the page is not known to report when they stop', () => {
    // Small attractions. The page's "everything else is under 15
    // minutes" cannot be told apart from "not on this page at all" for them.
    const UNTRACKED = ['myracing', 'tamagoro', 'myknit', 'gogotorokko', 'sweetscup', 'keshippy', 'spindrive'];

    test.each([
      ['open', waitOpen], ['before opening', waitBeforeOpen], ['after closing', waitEnded], ['on a closed day', waitClosedDay],
    ])('publish nothing: %s', async (_label, wait) => {
      const {park} = stubbedPark({wait});
      const live = byId(await park.getLiveData());
      for (const slug of UNTRACKED) expect(live.has(slug)).toBe(false);
      // A CLOSED overnight and nothing by day would read closed all day.
      expect(live.has('merry')).toBe(true);
    });

    test('they are still entities', async () => {
      const entities = byId(await stubbedPark().park.getEntities());
      for (const slug of UNTRACKED) expect(entities.has(slug)).toBe(true);
    });

    test('once one is listed it is followed from then on, also after a cache flush', async () => {
      const listed = waitOpen.replace('/attraction/bandit.html', '/attraction/myknit/').replace('>バンデット<', '>マイニット<');
      expect(listed).not.toBe(waitOpen);
      const first = stubbedPark({wait: listed});
      expect(byId(await first.park.getLiveData()).get('myknit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});

      // Off the list again: were nothing published now, the 45 minutes would stand for good.
      CacheLib.clearAll();
      const quiet = byId(await stubbedPark({wait: waitOpen}).park.getLiveData());
      expect(quiet.get('myknit')).toMatchObject({status: 'OPERATING'});
      expect(quiet.get('myknit')!.queue).toBeUndefined();
      expect(quiet.has('myracing')).toBe(false);

      CacheLib.clearAll();
      expect(byId(await stubbedPark({wait: waitEnded}).park.getLiveData()).get('myknit')).toMatchObject({status: 'CLOSED'});
    });
  });

  test('a row for the game corner or the prize stall is left out without a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const row = (slug: string, name: string) => `<li class="wait_time"><a href="/attraction/${slug}.html"><div class="name">${name}</div><div class="status">30分</div></a></li>`;
    const listed = waitOpen.replace('<li class="suspend', `${row('playpark', 'プレイパーク')}${row('shateki', 'SHATEKI')}<li class="suspend`);
    expect(parseWaitPage(listed).rows).toHaveLength(18);
    const live = byId(await stubbedPark({wait: listed}).park.getLiveData());
    expect(live.size).toBe(34);
    expect(live.has('playpark')).toBe(false);
    expect(live.has('shateki')).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test('the workshops the page lists beside the attractions are left out without a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const workshop = (page: string, name: string) => `<li class="suspend goodjobaarea"><a href="http://park.invalid/gj/${page}.html#WS" target="_top">`
      + `<div class="text"><div class="name">${name}</div><div class="status">整理券発券終了</div></div></a></li>`;
    const withWorkshops = waitOpen.replace('<li class="suspend', `${workshop('food', 'マイU.F.O.ファクトリー')}${workshop('fashion', 'ファッションラボ')}<li class="suspend`);
    expect(withWorkshops).not.toBe(waitOpen);
    expect(parseWaitPage(withWorkshops).rows).toEqual(parseWaitPage(waitOpen).rows);
    const {park} = stubbedPark({wait: withWorkshops});
    expect(await park.getLiveData()).toHaveLength(34);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a calendar that does not answer holds the wait times up for ten seconds at most, and is not asked again each run', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({toFake: ['Date', 'setTimeout', 'clearTimeout']});
    vi.setSystemTime(new Date('2026-12-04T05:00:00Z'));
    const {park} = stubbedPark({wait: waitOpen});
    let fail!: (err: Error) => void;
    const fetchCalendar = vi.fn(() => new Promise<HTTPObj>((_resolve, reject) => { fail = reject; }));
    park.fetchCalendarPage = fetchCalendar as any;

    const live = park.getLiveData();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(byId(await live).get('bandit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});

    fail(new Error('timeout'));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(await park.getLiveData()).toHaveLength(34);
    expect(fetchCalendar).toHaveBeenCalledTimes(1);
  });

  test('past midnight on a late night the park is open on the hours of the day before', async () => {
    const late = payload.replace('"20:30"', '"25:00"');
    vi.setSystemTime(new Date('2026-12-04T15:30:00Z')); // 00:30 on the 5th in Tokyo
    const open = stubbedPark({wait: waitOpen, payload: late});
    expect(byId(await open.park.getLiveData()).get('merry')).toMatchObject({status: 'OPERATING'});
  });

  test('a close written as 00:00 is midnight that night, not the start of the day', async () => {
    const midnight = payload.replace('"20:30"', '"00:00"');
    const {park} = stubbedPark({wait: waitOpen, payload: midnight});
    expect(byId(await park.getLiveData()).get('merry')).toMatchObject({status: 'OPERATING'});
  });

  test('an open page with no "under 15 minutes" sentence says nothing about unlisted attractions', async () => {
    const silent = waitOpen.replace(/<div id="other">[\s\S]*?<\/div>\s*<\/div>/, '');
    expect(parseWaitPage(silent).othersUnder15).toBe(false);
    const {park} = stubbedPark({wait: silent});
    const live = byId(await park.getLiveData());
    expect(live.has('merry')).toBe(false);
    expect(live.get('bandit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
  });

  test('a page left in its open state after closing: reported queues stand, unlisted attractions are closed', async () => {
    vi.setSystemTime(new Date('2026-12-04T18:00:00Z')); // 03:00 on the 5th in Tokyo, park opens at 10:00
    const {park} = stubbedPark({wait: waitOpen});
    const live = byId(await park.getLiveData());
    expect(live.size).toBe(34);
    // A calendar never overrides a queue the page reports.
    expect(live.get('bandit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
    expect(live.get('splashufo')).toMatchObject({status: 'CLOSED'});
    // But "everything else is under 15 minutes" is not believed at 03:00.
    expect(live.get('merry')).toMatchObject({status: 'CLOSED'});
  });

  test('on a day the calendar marks closed, unlisted attractions are closed too', async () => {
    vi.setSystemTime(new Date('2027-01-12T05:00:00Z')); // 14:00 on a closed day
    const {park} = stubbedPark({wait: waitOpen});
    const live = byId(await park.getLiveData());
    expect(live.get('merry')).toMatchObject({status: 'CLOSED'});
    expect(live.get('bandit')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 45}}});
  });

  test('the park-local day decides which hours apply', async () => {
    // 08:00 on 1 February in Tokyo is still 23:00 on 31 January in UTC. The
    // calendar does not reach February, so nothing contradicts the page. Read
    // as the UTC day it would be "after the 31st closed" and wrongly closed.
    vi.setSystemTime(new Date('2027-01-31T23:00:00Z'));
    const {park} = stubbedPark({wait: waitOpen});
    expect(byId(await park.getLiveData()).get('merry')).toMatchObject({status: 'OPERATING'});
  });

  test('with no readable calendar the page is taken at its word', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(new Date('2026-12-04T18:00:00Z')); // 03:00, but nothing to check the page against
    const {park} = stubbedPark({wait: waitOpen, payload: new Error('HTTP request not OK: 404')});
    expect(byId(await park.getLiveData()).get('merry')).toMatchObject({status: 'OPERATING'});
  });
});

describe('calendar data file', () => {
  test('hours are resolved from the argument list without running the file', () => {
    const days = parseCalendarPayload(payload);
    const byDate = new Map(days.map((d) => [d.date, d]));
    expect(byDate.get('2026-12-04')).toEqual({date: '2026-12-04', closed: false, open: '10:00', close: '20:30'});
    expect(byDate.get('2026-12-31')).toEqual({date: '2026-12-31', closed: false, open: '09:30', close: '20:30'});
    expect(byDate.get('2027-01-31')).toEqual({date: '2027-01-31', closed: false, open: '09:30', close: '20:30'});
    // The calendar is embedded once per page component; each day is read once.
    expect(new Set(days.map((d) => d.date)).size).toBe(days.length);
  });

  test('closed days (open false, empty times) are marked closed, not given hours', () => {
    const days = parseCalendarPayload(payload);
    expect(days).toHaveLength(62); // December and January
    const closed = days.filter((d) => d.closed).map((d) => d.date);
    expect(closed).toEqual(['2027-01-12', '2027-01-13', '2027-01-14', '2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-28']);
  });

  test("the pool's hours, nested under the same key names, are never read as the park's", () => {
    const js = '__NUXT_JSONP__("/p", (function(a,b,c,d,e,f){return {calendar:{"2027-07":{'
      + '"2027-07-20":{pool:{open:c,time:{start:f,end:e}},open:c,time:{start:d,end:e}},'
      + '"2027-07-21":{open:b,time:{start:a,end:a},pool:{open:c,time:{start:f,end:e}}}'
      + '}}}}("",false,true,"10:00","20:00","9:00")));';
    expect(parseCalendarPayload(js)).toEqual([
      {date: '2027-07-20', closed: false, open: '10:00', close: '20:00'},
      {date: '2027-07-21', closed: true},
    ]);
  });

  test('literal values and quoted keys are read as well as bound names', () => {
    const js = '__NUXT_JSONP__("/p", (function(a,b){return {calendar:{"2027-07":{'
      + '"2027-07-20":{"open":true,"time":{"start":"9:00","end":b}}}}}}("x","21:00")));';
    expect(parseCalendarPayload(js)).toEqual([{date: '2027-07-20', closed: false, open: '09:00', close: '21:00'}]);
  });

  test('an argument that is itself a string containing "}(" or a nested value does not shift the names', () => {
    const js = '__NUXT_JSONP__("/p", (function(a,b,c,d){return {calendar:{"2027-07":{'
      + '"2027-07-20":{open:a,time:{start:c,end:d}}}}}}(true,"}(tricky),\\"x",{k:[1,2]},"18:00")));';
    // c is an object, not a time, so the day is unreadable and dropped, not misread.
    expect(parseCalendarPayload(js)).toEqual([]);
    const ok = js.replace('{k:[1,2]}', '"10:00"');
    expect(parseCalendarPayload(ok)).toEqual([{date: '2027-07-20', closed: false, open: '10:00', close: '18:00'}]);
  });

  test('a file that is not the expected shape yields no days', () => {
    expect(parseCalendarPayload('')).toEqual([]);
    expect(parseCalendarPayload('<html>404</html>')).toEqual([]);
    expect(parseCalendarPayload('__NUXT_JSONP__("/p", (function(a,b){return {calendar:{"2027-07":{"2027-07-20":{open:a,time:{start:b,end:b}}}}}}(true)));')).toEqual([]);
  });
});

describe('schedules', () => {
  test('published from the park-local today onward, in Tokyo time', async () => {
    const {park, fetchPayload} = stubbedPark();
    const [schedule] = await park.getSchedules();
    const days = new Map(schedule.schedule!.map((d) => [d.date, d]));

    expect(schedule.id).toBe('yomiuriland-park');
    expect(fetchPayload).toHaveBeenCalledWith('/_nuxt/static/1796379369/information/payload.js');
    expect(schedule.schedule![0].date).toBe('2026-12-04');
    expect(days.has('2026-12-03')).toBe(false);
    expect(days.get('2026-12-04')).toMatchObject({
      type: 'OPERATING',
      openingTime: '2026-12-04T10:00:00+09:00',
      closingTime: '2026-12-04T20:30:00+09:00',
    });
    expect(days.get('2026-12-31')).toMatchObject({openingTime: '2026-12-31T09:30:00+09:00'});
  });

  test('"today" is the Tokyo day: at 00:30 on the 5th in Tokyo the 4th is already past', async () => {
    vi.setSystemTime(new Date('2026-12-04T15:30:00Z'));
    const {park} = stubbedPark();
    const [schedule] = await park.getSchedules();
    expect(schedule.schedule![0].date).toBe('2026-12-05');
  });

  test('a close after midnight ends on the next morning', async () => {
    const late = payload.replace('"20:30"', '"25:00"');
    expect(late).not.toBe(payload);
    const {park} = stubbedPark({payload: late});
    const day = (await park.getSchedules())[0].schedule!.find((d) => d.date === '2026-12-04')!;
    expect(day.closingTime).toBe('2026-12-05T01:00:00+09:00');
  });

  test('a calendar that cannot be read is a failure, not an empty schedule', async () => {
    await expect(stubbedPark({calendarPage: '<html></html>'}).park.getSchedules()).rejects.toThrow(/names no data file/);
    await expect(stubbedPark({payload: new Error('HTTP request not OK: 404')}).park.getSchedules()).rejects.toThrow(/404/);
    const {park} = stubbedPark({payload: '__NUXT_JSONP__("/p", {})'});
    await expect(park.getSchedules()).rejects.toThrow(/no days/);
    park.fetchCalendarPayload = (async () => ({text: async () => payload})) as any;
    expect((await park.getSchedules())[0].schedule!.length).toBeGreaterThan(0);
  });

  test('a day whose close equals its opening has no hours and is left out', async () => {
    const zero = payload.replace('"20:30"', '"10:00"');
    const dates = (await stubbedPark({payload: zero}).park.getSchedules())[0].schedule!.map((d) => d.date);
    expect(dates).not.toContain('2026-12-04');
    expect(dates).toContain('2026-12-31'); // opens at 09:30
  });
});
