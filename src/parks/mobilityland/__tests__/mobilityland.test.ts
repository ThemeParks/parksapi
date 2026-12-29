import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {linkKey, parseWaitPage} from '../mobilityland.js';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

// The parks' own pages. Both wait pages were captured after the close on
// 2026-12-29; the two marked SYNTHETIC are copies of them with the date and a
// few bands changed, until a real page captured inside the hours can replace them.
const motegiAfterClose = fixture('motegi-wait-after-close-2026-12-29.html');
const motegiInHours = fixture('motegi-wait-in-hours-SYNTHETIC.html');
const suzukaDatedTomorrow = fixture('suzuka-wait-dated-tomorrow-2026-12-29.html');
const suzukaInHours = fixture('suzuka-wait-in-hours-SYNTHETIC.html');
const motegiGuide = fixture('motegi-guide.html');
const motegiCalendar = fixture('motegi-calendar-2026-12-20-to-2027-01-20.ics');
const suzukaCalendar = fixture('suzuka-fee-calendar.html');
const suzukaList = fixture('suzuka-attractions.json');

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

beforeEach(() => {
  CacheLib.clearAll({includePersistent: true});
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-30T03:00:00Z')); // 12:00 in Tokyo; both parks are open
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('link key', () => {
  test('the last leg of an attraction page, with any anchor or query that tells two apart', () => {
    expect(linkKey('/konomi/')).toBe('konomi');
    expect(linkKey('./../attractions/dekoboko.html')).toBe('dekoboko');
    expect(linkKey('https://www.mr-motegi.jp/park/attractions/rindobike.html?bike=1')).toBe('rindobike-bike1');
    expect(linkKey('https://www.mr-motegi.jp/park/attractions/rindobike.html?bike=2')).toBe('rindobike-bike2');
    expect(linkKey('https://www.mr-motegi.jp/sumika/#honobono')).toBe('sumika-honobono');
    expect(linkKey('https://www.suzukacircuit.jp/park/attraction/driving-school/')).toBe('driving-school');
    expect(linkKey('driving-school/')).toBe('driving-school');
    expect(linkKey('ene-1/')).toBe('ene-1');
    expect(linkKey('https://www.suzukacircuit.jp/park/licence/')).toBe('licence');
  });
});

describe('wait page', () => {
  test('the Motegi page after the close: its date, fifteen rows with the limit of each band, and the two lists', () => {
    const page = parseWaitPage(motegiAfterClose);
    expect(page.monthDay).toBe('12-29');
    expect(page.rows).toHaveLength(15);
    expect(page.rows.find((r) => r.nameEn === 'Wild Racer')).toEqual({
      row: 6, link: 'wild-racer', nameJa: 'ワイルドレーサー', nameEn: 'Wild Racer', note: '乗車時間:約5分', band: 30,
    });
    // A ride that is booked rather than queued, showing "within 0".
    expect(page.rows.find((r) => r.nameEn === 'Racing Kart')).toEqual({
      row: 9, link: 'racingkart', nameJa: 'レーシングカート', nameEn: 'Racing Kart', note: 'WEB予約または当日現地受付', band: 0,
    });
    // Two rows that share one page, told apart by the query.
    expect(page.rows.filter((r) => r.link.startsWith('rindobike-')).map((r) => [r.link, r.nameEn, r.band])).toEqual([
      ['rindobike-bike1', 'Off-road Touring RINDO BIKE', 60],
      ['rindobike-bike2', 'KIDS BIKE Field', 20],
    ]);
    // Full-width brackets, a space inside the name, and a padded Latin name.
    expect(page.rows.find((r) => r.nameJa === 'ほのぼのドライブ')).toMatchObject({link: 'sumika-honobono', nameEn: 'HONOBONO DRIVE', band: 10});
    expect(page.rows.find((r) => r.nameJa === 'キッズバイク フィールド')).toMatchObject({nameEn: 'KIDS BIKE Field', band: 20});
    // The page's own row numbers are not ids: two rows carry the same circled number.
    expect(new Set(page.rows.map((r) => r.row)).size).toBe(15);
    expect(page.suspended).toEqual(['森の教習所']);
    expect(page.lastEntryEnded).toEqual(['メガジップライン つばさ', 'チャレンジカート']);
  });

  test('the Suzuka page dated tomorrow: twenty-nine rows, every one at the floor of the band', () => {
    const page = parseWaitPage(suzukaDatedTomorrow);
    expect(page.monthDay).toBe('12-30');
    expect(page.rows).toHaveLength(29);
    expect(new Set(page.rows.map((r) => r.band))).toEqual(new Set([10]));
    expect(page.rows[0]).toEqual({
      row: 1, link: 'driving-school', nameJa: 'コチラドライビングスクール', nameEn: "Kochira's Driving School", note: '乗車時間:約5分', band: 10,
    });
    // The only row whose bracket is not a Latin name: it holds the ride time.
    expect(page.rows.find((r) => r.nameJa.startsWith('ene-1'))).toMatchObject({nameJa: 'ene-1（エネワン）', nameEn: null, link: 'ene-1'});
    // The two licence centres are on this page only.
    expect(page.rows.filter((r) => r.link === 'licence').map((r) => [r.row, r.nameJa, r.nameEn])).toEqual([
      [9, 'メンキョセンター', 'Menkyo Center'],
      [20, 'ライセンスセンター', 'License Center'],
    ]);
    expect(page.suspended).toEqual([]);
    expect(page.lastEntryEnded).toEqual([]);
  });

  test('a page with no wait table is no page', () => {
    expect(() => parseWaitPage('<html><body>メンテナンス中</body></html>')).toThrow(/wait table/);
  });
});
