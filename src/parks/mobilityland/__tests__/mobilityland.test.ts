import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {linkKey, motegiAttractions, motegiHours, parseWaitPage, suzukaAttractions, suzukaHours} from '../mobilityland.js';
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
const suzukaListParsed = JSON.parse(suzukaList);
const motegiAfterClosePage = parseWaitPage(motegiAfterClose);
const suzukaDatedTomorrowPage = parseWaitPage(suzukaDatedTomorrow);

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

describe('roster', () => {
  test('Motegi: every attraction on the guide except the three not operating, named as the wait page or the guide names it', () => {
    const attractions = motegiAttractions(motegiGuide, motegiAfterClosePage);
    expect(attractions).toHaveLength(25);
    // Closed for good on 12 October 2026, ended on 31 July 2026, and opening on 6 March 2027.
    for (const gone of ['森の教習所', '森の調査隊 UNI-ONE×AR', 'Hello Driving']) {
      expect(attractions.map((a) => a.nameJa)).not.toContain(gone);
    }
    expect(attractions.map((a) => a.link)).not.toEqual(expect.arrayContaining(['forest-driving-school', 'motegi-mirai-uni-one', 'hellodriving']));

    // On the wait page: the page's names, Japanese and Latin, and its row.
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_wild-racer')).toEqual({
      id: 'mobilityresortmotegi_wild-racer', nameJa: 'ワイルドレーサー', nameEn: 'Wild Racer', link: 'wild-racer', row: 6,
    });
    // Two attractions on one page are two entities.
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_rindobike-bike1')).toMatchObject({
      nameJa: 'オフロードツーリングRINDO BIKE', nameEn: 'Off-road Touring RINDO BIKE', row: 11,
    });
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_rindobike-bike2')).toMatchObject({
      nameJa: 'キッズバイク フィールド', nameEn: 'KIDS BIKE Field', row: 12,
    });

    // Not on the wait page: the guide's own title, and no Latin name.
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_event-jet')).toEqual({
      id: 'mobilityresortmotegi_event-jet', nameJa: 'HondaJet 搭乗体験', nameEn: null, link: 'event-jet', row: null,
    });
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_tsubasa')).toMatchObject({nameJa: 'メガジップライン つばさ', nameEn: null, row: null});
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_challenge')).toMatchObject({nameJa: 'チャレンジカート', row: null});

    // Fifteen on the wait page, ten only on the guide, and no two ids alike.
    expect(attractions.filter((a) => a.row !== null)).toHaveLength(15);
    expect(new Set(attractions.map((a) => a.id)).size).toBe(25);
  });

  test('Motegi: anything new on the guide is an attraction too', () => {
    const item = motegiGuide.slice(motegiGuide.indexOf('<li class="guide-items"'), motegiGuide.indexOf('</li>') + 5);
    const added = item.replaceAll('/konomi/', '/brand-new/').replace('空のアスレチック広場 KONOMI', '真新しい乗り物');
    expect(added).not.toBe(item);
    const attractions = motegiAttractions(motegiGuide.replace(item, item + added), motegiAfterClosePage);
    expect(attractions).toHaveLength(26);
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_brand-new')).toMatchObject({nameJa: '真新しい乗り物'});
  });

  test('Motegi: a guide with no attractions on it is a failure', () => {
    expect(() => motegiAttractions('<html><body>メンテナンス中</body></html>', motegiAfterClosePage)).toThrow(/no attractions/);
  });

  test('Suzuka: the attraction list plus the two licence centres, which only the wait page knows', () => {
    const attractions = suzukaAttractions(suzukaListParsed, suzukaDatedTomorrowPage);
    expect(attractions).toHaveLength(33);
    // The list's own ids for its 31.
    expect(attractions.find((a) => a.id === 'suzukacircuitpark_2')).toEqual({
      id: 'suzukacircuitpark_2', nameJa: 'コチラドライビングスクール', nameEn: "Kochira's Driving School", link: 'driving-school', row: 1,
    });
    expect(attractions.find((a) => a.id === 'suzukacircuitpark_12')).toMatchObject({nameJa: 'ene-1（エネワン）', nameEn: null, link: 'ene-1'});
    // Four on the list are not on the wait page.
    expect(attractions.find((a) => a.id === 'suzukacircuitpark_34')).toMatchObject({nameJa: 'カートアタッカー', nameEn: null, row: null});
    expect(attractions.map((a) => a.id).filter((id) => /^suzukacircuitpark_\d+$/.test(id))).toHaveLength(31);

    // The wait page's row number for the two it alone lists, where the list has no id.
    expect(attractions.filter((a) => a.link === 'licence')).toEqual([
      {id: 'suzukacircuitpark_w9', nameJa: 'メンキョセンター', nameEn: 'Menkyo Center', link: 'licence', row: 9},
      {id: 'suzukacircuitpark_w20', nameJa: 'ライセンスセンター', nameEn: 'License Center', link: 'licence', row: 20},
    ]);

    // Every row of the wait page joins one attraction.
    expect(attractions.filter((a) => a.row !== null)).toHaveLength(29);
    expect(new Set(attractions.map((a) => a.id)).size).toBe(33);
  });

  test('Suzuka: a list that is not a list is a failure', () => {
    expect(() => suzukaAttractions({error: 'maintenance'}, suzukaDatedTomorrowPage)).toThrow(/no attractions/);
  });
});

const days = (rows: Array<{date: string}>) => new Map(rows.map((row) => [row.date, row]));

describe('hours', () => {
  test('Motegi: each day between its open and its close, in the park\'s time', () => {
    const hours = motegiHours(motegiCalendar, 'Asia/Tokyo');
    const byDate = days(hours);
    expect(hours).toHaveLength(21); // every day from 20 December to 11 January but 22 and 23 December
    expect([...byDate.keys()]).toEqual([...byDate.keys()].sort());
    expect(byDate.get('2026-12-30')).toEqual({
      date: '2026-12-30', openingTime: '2026-12-30T09:30:00+09:00', closingTime: '2026-12-30T16:30:00+09:00',
    });
    // The open and the close are written as UTC instants that are morning and afternoon in Tokyo.
    expect(byDate.get('2026-12-21')).toMatchObject({openingTime: '2026-12-21T10:00:00+09:00', closingTime: '2026-12-21T16:00:00+09:00'});
    expect(byDate.get('2027-01-04')).toMatchObject({openingTime: '2027-01-04T10:00:00+09:00', closingTime: '2027-01-04T16:00:00+09:00'});
    // A day whose close is announced as a plan for every facility ("各施設CLOSE予定") closes at that time.
    expect(byDate.get('2027-01-02')).toMatchObject({openingTime: '2027-01-02T09:30:00+09:00', closingTime: '2027-01-02T17:00:00+09:00'});
  });

  test('Motegi: a closed day has no hours', () => {
    const byDate = days(motegiHours(motegiCalendar, 'Asia/Tokyo'));
    // Its winter closing days in December are the Tuesdays and Wednesdays before Christmas.
    expect(byDate.has('2026-12-22')).toBe(false);
    expect(byDate.has('2026-12-23')).toBe(false);
  });

  test('Motegi: an open or close that recurs is refused, not guessed at', () => {
    const recurring = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:recurring-open',
      'DTSTART:20270101T003000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=SA',
      'SUMMARY:OPEN',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:recurring-close',
      'DTSTART:20270101T073000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=SA',
      'SUMMARY:CLOSE',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    expect(() => motegiHours(recurring, 'Asia/Tokyo')).toThrow(/recur/);
    // One that ran out long ago is simply in the past.
    const past = recurring.replaceAll('RRULE:FREQ=WEEKLY;BYDAY=SA', 'RRULE:FREQ=WEEKLY;BYDAY=SA;UNTIL=20151002T010000Z');
    expect(motegiHours(past, 'Asia/Tokyo')).toEqual([]);
  });

  test('Motegi: a calendar with no open events is a failure', () => {
    expect(() => motegiHours('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:New Year HANABI\r\nDTSTART;VALUE=DATE:20270102\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n', 'Asia/Tokyo')).toThrow(/no open days/);
  });

  test('Suzuka: a day cell gives the hours, a closed day has none', () => {
    const byDate = days(suzukaHours(suzukaCalendar, 'Asia/Tokyo', '2026-12-30'));
    expect(byDate.get('2026-12-30')).toEqual({
      date: '2026-12-30', openingTime: '2026-12-30T10:00:00+09:00', closingTime: '2026-12-30T17:00:00+09:00',
    });
    expect(byDate.has('2027-01-11')).toBe(true);
    expect(byDate.get('2027-01-22')).toMatchObject({openingTime: '2027-01-22T10:00:00+09:00'});
    // パーク休園日 from 12 to 21 January and from 26 to 29 January.
    for (const shut of ['2027-01-12', '2027-01-21', '2027-01-26', '2027-01-29']) expect(byDate.has(shut)).toBe(false);
    // The calendar ends in June.
    expect(byDate.has('2027-06-25') || byDate.has('2027-06-24')).toBe(true);
    expect(byDate.has('2027-07-01')).toBe(false);
    expect([...byDate.keys()]).toEqual([...byDate.keys()].sort());
  });

  test('Suzuka: the cells carry no year, so it is placed by the day the calendar is read', () => {
    // Read in January: December is the month just gone.
    expect(days(suzukaHours(suzukaCalendar, 'Asia/Tokyo', '2027-01-15')).has('2026-12-30')).toBe(true);
    expect(days(suzukaHours(suzukaCalendar, 'Asia/Tokyo', '2027-01-15')).has('2027-06-25') || days(suzukaHours(suzukaCalendar, 'Asia/Tokyo', '2027-01-15')).has('2027-06-24')).toBe(true);
    // Read in November, before it starts: December is the month to come.
    expect(days(suzukaHours(suzukaCalendar, 'Asia/Tokyo', '2026-11-15')).has('2026-12-30')).toBe(true);
  });

  test('Suzuka: a calendar with no day cells is a failure', () => {
    expect(() => suzukaHours('<html><body>メンテナンス中</body></html>', 'Asia/Tokyo', '2026-12-30')).toThrow(/no days/);
  });
});
