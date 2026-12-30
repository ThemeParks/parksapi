import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  linkKey,
  type MobilitylandDay,
  type MobilitylandWaitPage,
  MobilityResortMotegi,
  mobilitylandLiveData,
  mobilitylandWindow,
  motegiAttractions,
  motegiHours,
  parseWaitPage,
  SuzukaCircuitPark,
  suzukaAttractions,
  suzukaHours,
} from '../mobilityland.js';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';
import {AttractionTypeEnum} from '@themeparks/typelib';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => readFileSync(resolve(here, 'fixtures', name), 'utf8');

// The parks' own pages, each captured as the park served it. The after-close
// pages are from the evening of 2026-12-29, the before-opening pages from the
// morning of 2026-12-30, and the in-hours pages from 10:20 in Tokyo that day,
// with both parks open.
const motegiAfterClose = fixture('motegi-wait-after-close-2026-12-29.html');
const motegiBeforeOpening = fixture('motegi-wait-before-opening-2026-12-30.html');
const motegiInHours = fixture('motegi-wait-in-hours-2026-12-30.html');
const suzukaDatedTomorrow = fixture('suzuka-wait-dated-tomorrow-2026-12-29.html');
const suzukaBeforeOpening = fixture('suzuka-wait-before-opening-2026-12-30.html');
const suzukaInHours = fixture('suzuka-wait-in-hours-2026-12-30.html');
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
    // The two lists name an attraction as the table does, in both languages.
    expect(page.suspended).toEqual([{nameJa: '森の教習所', nameEn: 'Forest Driving School'}]);
    expect(page.lastEntryEnded).toEqual([
      {nameJa: 'メガジップライン つばさ', nameEn: 'Mega Zipline, Tsubasa'},
      {nameJa: 'チャレンジカート', nameEn: 'Challenge Kart'},
    ]);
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
      id: 'mobilityresortmotegi_wild-racer', nameJa: 'ワイルドレーサー', nameEn: 'Wild Racer', link: 'wild-racer', row: 6, attractionType: AttractionTypeEnum.RIDE,
    });
    // Two attractions on one page are two entities.
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_rindobike-bike1')).toMatchObject({
      nameJa: 'オフロードツーリングRINDO BIKE', nameEn: 'Off-road Touring RINDO BIKE', row: 11,
    });
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_rindobike-bike2')).toMatchObject({
      nameJa: 'キッズバイク フィールド', nameEn: 'KIDS BIKE Field', row: 12,
    });

    // Not on the wait page at all: the guide's own title, and no Latin name.
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_event-jet')).toEqual({
      id: 'mobilityresortmotegi_event-jet', nameJa: 'HondaJet 搭乗体験', nameEn: null, link: 'event-jet', row: null, attractionType: AttractionTypeEnum.OTHER,
    });
    // Off the table but on the page, in a list: the Latin name from the list.
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_tsubasa')).toMatchObject({nameJa: 'メガジップライン つばさ', nameEn: 'Mega Zipline, Tsubasa', row: null});
    expect(attractions.find((a) => a.id === 'mobilityresortmotegi_challenge')).toMatchObject({nameJa: 'チャレンジカート', nameEn: 'Challenge Kart', row: null});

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
      id: 'suzukacircuitpark_2', nameJa: 'コチラドライビングスクール', nameEn: "Kochira's Driving School", link: 'driving-school', row: 1, attractionType: AttractionTypeEnum.RIDE,
    });
    expect(attractions.find((a) => a.id === 'suzukacircuitpark_12')).toMatchObject({nameJa: 'ene-1（エネワン）', nameEn: null, link: 'ene-1'});
    // Four on the list are not on the wait page.
    expect(attractions.find((a) => a.id === 'suzukacircuitpark_34')).toMatchObject({nameJa: 'カートアタッカー', nameEn: null, row: null});
    expect(attractions.map((a) => a.id).filter((id) => /^suzukacircuitpark_\d+$/.test(id))).toHaveLength(31);

    // The wait page's row number for the two it alone lists, where the list has no id.
    expect(attractions.filter((a) => a.link === 'licence')).toEqual([
      {id: 'suzukacircuitpark_w9', nameJa: 'メンキョセンター', nameEn: 'Menkyo Center', link: 'licence', row: 9, attractionType: AttractionTypeEnum.OTHER},
      {id: 'suzukacircuitpark_w20', nameJa: 'ライセンスセンター', nameEn: 'License Center', link: 'licence', row: 20, attractionType: AttractionTypeEnum.OTHER},
    ]);

    // Every row of the wait page joins one attraction.
    expect(attractions.filter((a) => a.row !== null)).toHaveLength(29);
    expect(new Set(attractions.map((a) => a.id)).size).toBe(33);
  });

  test('Suzuka: a list that is not a list is a failure', () => {
    expect(() => suzukaAttractions({error: 'maintenance'}, suzukaDatedTomorrowPage)).toThrow(/no attractions/);
  });

  test('Motegi: its play structures, walks, exhibits, tour and workshop are OTHER, and its thirteen rides are RIDE', () => {
    const types = new Map(motegiAttractions(motegiGuide, motegiAfterClosePage).map((a) => [a.link, a.attractionType]));
    expect(types).toHaveLength(25);
    expect([...types].filter(([, type]) => type === AttractionTypeEnum.OTHER).map(([link]) => link).sort()).toEqual([
      'dokidoki', 'event-guide', 'event-jet', 'event-pit', 'event-uni-one_touch',
      'itadaki', 'konomi', 'labo-aqua-labo', 'labo-mammal-labo', 'program-free-walk', 'program-tekuteku', 'sumika',
    ]);
    expect([...types.values()].filter((type) => type !== AttractionTypeEnum.OTHER)).toEqual(Array(13).fill(AttractionTypeEnum.RIDE));
  });

  test('Suzuka: its gallery, its play area and its two licence centres are OTHER, and its twenty-nine rides are RIDE', () => {
    const attractions = suzukaAttractions(suzukaListParsed, suzukaDatedTomorrowPage);
    expect(attractions.filter((a) => a.attractionType === AttractionTypeEnum.OTHER).map((a) => [a.id, a.nameJa])).toEqual([
      ['suzukacircuitpark_29', 'Honda RACING Gallery'],
      ['suzukacircuitpark_32', 'アクア・アドベンチャー'],
      ['suzukacircuitpark_w9', 'メンキョセンター'],
      ['suzukacircuitpark_w20', 'ライセンスセンター'],
    ]);
    expect(attractions.filter((a) => a.attractionType === AttractionTypeEnum.RIDE)).toHaveLength(29);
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

  test('Motegi: a local time is the park\'s own time, with its seconds or without, and in a named zone or none', () => {
    for (const [zone, open, close] of [
      [';TZID=Asia/Tokyo', '20270110T093000', '20270110T170000'],
      ['', '20270110T093000', '20270110T170000'],
      [';TZID=Asia/Tokyo', '20270110T0930', '20270110T1700'],
      ['', '20270110T003000Z', '20270110T080000Z'],
    ]) {
      const calendar = [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT', `DTSTART${zone}:${open}`, 'SUMMARY:OPEN', 'END:VEVENT',
        'BEGIN:VEVENT', `DTSTART${zone}:${close}`, 'SUMMARY:CLOSE', 'END:VEVENT',
        'END:VCALENDAR', '',
      ].join('\r\n');
      expect(motegiHours(calendar, 'Asia/Tokyo'), `${zone}:${open}`).toEqual([
        {date: '2027-01-10', openingTime: '2027-01-10T09:30:00+09:00', closingTime: '2027-01-10T17:00:00+09:00'},
      ]);
    }
  });

  test('Motegi: a closed day has no hours', () => {
    const byDate = days(motegiHours(motegiCalendar, 'Asia/Tokyo'));
    // Its winter closing days in December are the Tuesdays and Wednesdays before Christmas.
    expect(byDate.has('2026-12-22')).toBe(false);
    expect(byDate.has('2026-12-23')).toBe(false);
  });

  test('Motegi: a rule from years ago is history while days are listed past it, and is not expanded', () => {
    // The park's calendar keeps a daily open from 2009 that never ends, beside a day listed one by one.
    const history = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:old-rule',
      'DTSTART:20090702T100000',
      'RRULE:FREQ=DAILY;WKST=MO',
      'SUMMARY:OPEN',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:listed-open',
      'DTSTART:20261221T010000Z',
      'SUMMARY:OPEN',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:listed-close',
      'DTSTART:20261221T070000Z',
      'SUMMARY:CLOSE',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    expect(motegiHours(history, 'Asia/Tokyo')).toEqual([
      {date: '2026-12-21', openingTime: '2026-12-21T10:00:00+09:00', closingTime: '2026-12-21T16:00:00+09:00'},
    ]);
  });

  test('Motegi: a rule with no day listed past where it begins is refused, not guessed at', () => {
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
      'DTSTART:20270101T070000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=SA',
      'SUMMARY:CLOSE',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    expect(() => motegiHours(recurring, 'Asia/Tokyo')).toThrow(/recurring from 20270101 with no open day listed past it/);
    // Listed before the rule began only: the rule is what the hours now hang on.
    const before = recurring.replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:old\r\nDTSTART:20261221T010000Z\r\nSUMMARY:OPEN\r\nEND:VEVENT\r\nEND:VCALENDAR');
    expect(() => motegiHours(before, 'Asia/Tokyo')).toThrow(/recurring/);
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

  test('Suzuka: a calendar that starts with January, read on the last day of December, is next year\'s', () => {
    const cell = (month: number) => `<td data-month="${month}" data-day="1"><span class="fcal_time">10:00〜17:00</span></td>`;
    expect(suzukaHours(cell(1) + cell(7), 'Asia/Tokyo', '2026-12-31').map((day) => day.date)).toEqual(['2027-01-01', '2027-07-01']);
  });

  test('Suzuka: a calendar with no day cells is a failure', () => {
    expect(() => suzukaHours('<html><body>メンテナンス中</body></html>', 'Asia/Tokyo', '2026-12-30')).toThrow(/no days/);
  });
});

// The pages as they would stand at 12:00 on 30 December 2026, with each park's attractions.
const motegiOpen = () => motegiAttractions(motegiGuide, parseWaitPage(motegiInHours));
const suzukaOpen = () => suzukaAttractions(suzukaListParsed, parseWaitPage(suzukaInHours));
const MOTEGI = (key: string): string => `mobilityresortmotegi_${key}`;

describe('window', () => {
  const motegiDays = motegiHours(motegiCalendar, 'Asia/Tokyo');
  const suzukaDays = suzukaHours(suzukaCalendar, 'Asia/Tokyo', '2026-12-30');
  const at = (dayList: MobilitylandDay[], monthDay: string | null, iso: string): string =>
    mobilitylandWindow(dayList, monthDay, new Date(iso), 'Asia/Tokyo');

  test('open only between the hours of the day the page is dated', () => {
    expect(at(motegiDays, '12-30', '2026-12-30T00:30:00Z')).toBe('open'); // 09:30 in Tokyo
    expect(at(motegiDays, '12-30', '2026-12-30T00:29:00Z')).toBe('closed');
    expect(at(motegiDays, '12-30', '2026-12-30T07:30:00Z')).toBe('open'); // 16:30
    expect(at(motegiDays, '12-30', '2026-12-30T07:31:00Z')).toBe('closed');
    // A day the park is shut.
    expect(at(motegiDays, '12-22', '2026-12-22T03:00:00Z')).toBe('closed');
    // The day before the calendar starts, and one it does not reach.
    expect(at(motegiDays, '12-19', '2026-12-19T03:00:00Z')).toBe('closed');
    expect(at(motegiDays, '02-15', '2027-02-15T03:00:00Z')).toBe('closed');
  });

  test('the day is the park\'s own', () => {
    // 15:30 UTC is still the 29th there, but 00:30 on the 30th in Tokyo, before the park opens.
    expect(at(motegiDays, '12-30', '2026-12-29T15:30:00Z')).toBe('closed');
    expect(at(motegiDays, '12-29', '2026-12-29T15:30:00Z')).toBe('closed');
  });

  test('a page dated another day than today is closed, hours or no hours', () => {
    // Suzuka's page is dated tomorrow from the moment the park has closed.
    expect(at(suzukaDays, '12-30', '2026-12-29T14:50:00Z')).toBe('closed');
    // Inside the hours, a page dated tomorrow still says nothing about today, and one dated yesterday nothing about now.
    expect(at(suzukaDays, '12-31', '2026-12-30T03:00:00Z')).toBe('closed');
    expect(at(suzukaDays, '12-29', '2026-12-30T03:00:00Z')).toBe('closed');
    expect(at(suzukaDays, '12-30', '2026-12-30T03:00:00Z')).toBe('open');
    expect(at(suzukaDays, null, '2026-12-30T03:00:00Z')).toBe('closed');
  });
});

describe('live data', () => {
  test('inside the hours, the limit of a row\'s band is the standby wait', () => {
    const live = byId(mobilitylandLiveData(motegiOpen(), parseWaitPage(motegiInHours), 'open'));
    expect(live.get(MOTEGI('wild-racer'))).toEqual({id: MOTEGI('wild-racer'), status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    expect(live.get(MOTEGI('rindobike-bike1'))).toEqual({id: MOTEGI('rindobike-bike1'), status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
    expect(live.get(MOTEGI('program-tekuteku'))).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 5}}});
  });

  test('inside the hours, a row that is booked rather than queued is a paid queue with no wait', () => {
    const live = byId(mobilitylandLiveData(motegiOpen(), parseWaitPage(motegiInHours), 'open'));
    for (const link of ['racingkart', 'musasabi', 'tsubasa', 'challenge']) {
      expect(live.get(MOTEGI(link))).toEqual({id: MOTEGI(link), status: 'OPERATING', queue: {PAID_STANDBY: {waitTime: null}}});
    }
  });

  test('inside the hours, an attraction the page lists as no longer admitting is closed, and one it lists as not running is down', () => {
    // By day Tsubasa is a row of the table. Once its last entry has ended it leaves the table for that list.
    const inHours = parseWaitPage(motegiInHours);
    const endedToday: MobilitylandWaitPage = {
      ...inHours,
      rows: inHours.rows.filter((row) => row.link !== 'tsubasa'),
      lastEntryEnded: [{nameJa: 'メガジップライン つばさ', nameEn: 'Mega Zipline, Tsubasa'}],
    };
    expect(endedToday.rows).toHaveLength(16);
    const live = byId(mobilitylandLiveData(motegiOpen(), endedToday, 'open'));
    expect(live.get(MOTEGI('tsubasa'))).toEqual({id: MOTEGI('tsubasa'), status: 'CLOSED'});

    // The free walk is on the guide only, so the list is the one place the page can speak about it.
    const stopped = motegiInHours.replace('・【2026年10月12日', '・フリーウォーク(Free Walk)　点検中<br>\n・【2026年10月12日');
    expect(stopped).not.toBe(motegiInHours);
    const withStop = byId(mobilitylandLiveData(motegiOpen(), parseWaitPage(stopped), 'open'));
    expect(withStop.get(MOTEGI('program-free-walk'))).toEqual({id: MOTEGI('program-free-walk'), status: 'DOWN'});
  });

  test('Suzuka: a listed attraction is read whether or not it has a Latin name, first in its list or not', () => {
    const other = suzukaOpen().find((attraction) => attraction.nameEn === 'Tic-Tac Train')!;
    const without = (name: string) => suzukaInHours.replace(/<tr class="attraction\d+">[\s\S]*?<\/tr>/g, (row) => (row.includes(name) ? '' : row));
    const listing = (html: string, list: 'suspend' | 'closed', entries: string) =>
      parseWaitPage(html.replace(/<div id="suspend">[\s\S]*?<\/div>/, `<div id="${list}"><h2>\n 運休アトラクション\n </h2><p>\n${entries}</p></div>`));
    for (const [list, status] of [['suspend', 'DOWN'], ['closed', 'CLOSED']] as const) {
      // Its Japanese name has a bracket of its own, and what follows it is not part of the name.
      for (const entry of ['・ene-1（エネワン）<br>', '・⑫ene-1（エネワン）　乗車時間:約3分<br>', '・ene-1（エネワン）(乗車時間:約3分)<br>', '・ene-1（エネワン）　WEB予約または当日現地受付<br>']) {
        const live = byId(mobilitylandLiveData(suzukaOpen(), listing(without('エネワン'), list, entry), 'open'));
        expect(live.get('suzukacircuitpark_12'), entry).toEqual({id: 'suzukacircuitpark_12', status});
      }
      const live = byId(mobilitylandLiveData(suzukaOpen(), listing(without(other.nameEn!), list, `・${other.nameJa}(${other.nameEn})<br>`), 'open'));
      expect(live.get(other.id)).toEqual({id: other.id, status});
    }
    // The sentence that says everything is running names nothing.
    expect(parseWaitPage(suzukaInHours).suspended).toEqual([]);
  });

  test('outside the hours every attraction on the page is closed, whatever band it shows', () => {
    // Motegi's page after the close still shows bands of 30, 45 and 60, dated today.
    const page = motegiAfterClosePage;
    const live = byId(mobilitylandLiveData(motegiAttractions(motegiGuide, page), page, 'closed'));
    expect(live.get(MOTEGI('rindobike-bike1'))).toEqual({id: MOTEGI('rindobike-bike1'), status: 'CLOSED'});
    expect(live.get(MOTEGI('sumika'))).toEqual({id: MOTEGI('sumika'), status: 'CLOSED'});
    expect(live.get(MOTEGI('racingkart'))).toEqual({id: MOTEGI('racingkart'), status: 'CLOSED'});
    // The fifteen rows and the two listed as no longer admitting.
    expect(live.size).toBe(17);
    expect(live.get(MOTEGI('tsubasa'))).toEqual({id: MOTEGI('tsubasa'), status: 'CLOSED'});
    expect([...live.values()].every((entry) => entry.status === 'CLOSED' && entry.queue === undefined)).toBe(true);
  });

  test('an attraction the page does not list gets no live data, inside the hours or outside', () => {
    for (const window of ['open', 'closed'] as const) {
      const live = byId(mobilitylandLiveData(motegiOpen(), parseWaitPage(motegiInHours), window));
      expect(live.has(MOTEGI('event-jet'))).toBe(false);
      expect(live.has(MOTEGI('program-free-walk'))).toBe(false);
      expect(live.has(MOTEGI('event-uni-one_walk'))).toBe(false);
      expect(live.size).toBe(17);
    }
  });

  test('Suzuka inside the hours: every row of the page, the licence centres included', () => {
    const live = byId(mobilitylandLiveData(suzukaOpen(), parseWaitPage(suzukaInHours), 'open'));
    expect(live.get('suzukacircuitpark_2')).toEqual({id: 'suzukacircuitpark_2', status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
    expect(live.get('suzukacircuitpark_25')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    expect(live.get('suzukacircuitpark_18')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 120}}});
    expect(live.get('suzukacircuitpark_12')).toEqual({id: 'suzukacircuitpark_12', status: 'OPERATING', queue: {STANDBY: {waitTime: 25}}});
    expect(live.get('suzukacircuitpark_w9')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    expect(live.get('suzukacircuitpark_w20')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    // On the list, not on the wait page.
    expect(live.has('suzukacircuitpark_34')).toBe(false);
    expect(live.size).toBe(29);
    // The bands widen through the morning: 10, 20, 25, 30, 45, 60, 75, 80, 90 and 120 were read at 10:20.
    expect(new Set([...live.values()].map((entry) => entry.queue?.STANDBY?.waitTime))).toEqual(new Set([10, 20, 25, 30, 45, 60, 75, 80, 90, 120]));
  });

  test('Suzuka outside the hours: the page dated tomorrow, every row closed although each reads "within 10"', () => {
    const page = suzukaDatedTomorrowPage;
    const live = byId(mobilitylandLiveData(suzukaAttractions(suzukaListParsed, page), page, 'closed'));
    expect(live.size).toBe(29);
    expect(live.get('suzukacircuitpark_2')).toEqual({id: 'suzukacircuitpark_2', status: 'CLOSED'});
    expect(live.get('suzukacircuitpark_w20')).toEqual({id: 'suzukacircuitpark_w20', status: 'CLOSED'});
  });

  test('a row that joins no attraction is reported, and nothing is invented for it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const racer = motegiInHours.slice(motegiInHours.indexOf('<tr class="attraction06">'), motegiInHours.indexOf('</tr>', motegiInHours.indexOf('<tr class="attraction06">')) + 5);
    const added = racer.replace('attraction06', 'attraction19').replaceAll('ワイルドレーサー(Wild Racer)', '真新しい乗り物(Brand New Ride)').replace('/wild-racer.html', '/brand-new-ride/');
    expect(added).not.toBe(racer);
    const page = parseWaitPage(motegiInHours.replace(racer, racer + added));
    const live = byId(mobilitylandLiveData(motegiOpen(), page, 'open'));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"真新しい乗り物" \(Brand New Ride\) matches no attraction/));
    expect(live.has(MOTEGI('brand-new-ride'))).toBe(false);
    expect(live.size).toBe(17); // the seventeen real rows; the new one adds nothing
  });
});

// ── The destinations ────────────────────────────────────────────

type Pages = {
  wait?: string | Error;
  guide?: string | Error;
  motegiCalendar?: string | Error;
  suzukaCalendar?: string | Error;
  suzukaList?: unknown | Error;
};

/** Answer each of a park's requests with a kept page, or fail it. */
function serve<T extends MobilityResortMotegi | SuzukaCircuitPark>(park: T, pages: Pages): T {
  const text = (body: string | Error | undefined, fallback: string) => () => {
    const page = body === undefined ? fallback : body;
    return page instanceof Error ? Promise.reject(page) : Promise.resolve({text: async () => page} as any as HTTPObj);
  };
  park.fetchWaitPage = vi.fn(text(pages.wait, park instanceof MobilityResortMotegi ? motegiInHours : suzukaInHours)) as any;
  if (park instanceof MobilityResortMotegi) {
    park.fetchGuide = vi.fn(text(pages.guide, motegiGuide)) as any;
    park.fetchMotegiCalendar = vi.fn(text(pages.motegiCalendar, motegiCalendar)) as any;
  } else {
    park.fetchSuzukaCalendar = vi.fn(text(pages.suzukaCalendar, suzukaCalendar)) as any;
    park.fetchAttractionList = vi.fn(() => (pages.suzukaList instanceof Error ? Promise.reject(pages.suzukaList) : Promise.resolve({json: async () => suzukaListParsed} as any as HTTPObj))) as any;
  }
  return park;
}

const motegiPark = (pages: Pages = {}) => serve(new MobilityResortMotegi({
  config: {apiBase: 'https://wait.invalid', guideUrl: 'https://park.invalid/park/guide/', calendarUrl: 'https://calendar.invalid/motegi.ics'},
}), pages);
const suzukaPark = (pages: Pages = {}) => serve(new SuzukaCircuitPark({
  config: {apiBase: 'https://wait.invalid', calendarUrl: 'https://park.invalid/park/fee/'},
}), pages);

describe('Mobility Resort Motegi', () => {
  test('a destination, a park, and its attractions under the park', async () => {
    const entities = byId(await motegiPark().getEntities());
    expect(entities.size).toBe(27); // destination, park, 25 attractions
    expect(entities.get('mobilityresortmotegi')).toMatchObject({entityType: 'DESTINATION', name: {en: 'Mobility Resort Motegi', ja: 'モビリティリゾートもてぎ'}, timezone: 'Asia/Tokyo'});
    expect(entities.get('mobilityresortmotegi-park')).toMatchObject({
      entityType: 'PARK', parentId: 'mobilityresortmotegi', destinationId: 'mobilityresortmotegi', location: {latitude: 36.533611, longitude: 140.2275},
    });
    expect(entities.get('mobilityresortmotegi_wild-racer')).toMatchObject({
      entityType: 'ATTRACTION', name: {ja: 'ワイルドレーサー', en: 'Wild Racer'}, parentId: 'mobilityresortmotegi-park', destinationId: 'mobilityresortmotegi', timezone: 'Asia/Tokyo',
      attractionType: AttractionTypeEnum.RIDE,
    });
    // The ten the wait page does not name keep the guide's title, in Japanese only.
    expect(entities.get('mobilityresortmotegi_event-jet')).toMatchObject({entityType: 'ATTRACTION', name: {ja: 'HondaJet 搭乗体験'}, attractionType: AttractionTypeEnum.OTHER});
    // Every attraction carries one of the attraction types, and nothing else does.
    const attractions = [...entities.values()].filter((entity) => entity.entityType === 'ATTRACTION');
    expect(attractions.filter((entity) => entity.attractionType === AttractionTypeEnum.OTHER)).toHaveLength(12);
    expect(attractions.every((entity) => entity.attractionType === AttractionTypeEnum.RIDE || entity.attractionType === AttractionTypeEnum.OTHER)).toBe(true);
    expect(entities.get('mobilityresortmotegi-park')?.attractionType).toBeUndefined();
  });

  test('before the park opens, everything the page names is closed', async () => {
    vi.setSystemTime(new Date('2026-12-30T00:00:00Z')); // 09:00 in Tokyo; it opens at 09:30
    const live = byId(await motegiPark().getLiveData());
    expect(live.size).toBe(17);
    expect(live.get(MOTEGI('wild-racer'))).toEqual({id: MOTEGI('wild-racer'), status: 'CLOSED'});
    expect(live.get(MOTEGI('racingkart'))).toEqual({id: MOTEGI('racingkart'), status: 'CLOSED'});
    expect(live.has(MOTEGI('event-jet'))).toBe(false);
  });

  test('at the opening minute the page is still yesterday\'s, bands and all, so everything is closed', async () => {
    // The page as served at 09:30 in Tokyo on 2026-12-30, the minute the park opened.
    vi.setSystemTime(new Date('2026-12-30T00:30:00Z'));
    const page = parseWaitPage(motegiBeforeOpening);
    expect(page.monthDay).toBe('12-29');
    expect(page.rows.find((r) => r.link === 'rindobike-bike1')!.band).toBe(60);
    const live = byId(await motegiPark({wait: motegiBeforeOpening}).getLiveData());
    expect(live.size).toBe(17);
    expect([...live.values()].every((entry) => entry.status === 'CLOSED' && entry.queue === undefined)).toBe(true);
  });

  test('after the park has closed, everything is closed although the page still shows bands of 30, 45 and 60', async () => {
    vi.setSystemTime(new Date('2026-12-29T14:50:00Z')); // 23:50 in Tokyo on the 29th, the day the page is dated
    const live = byId(await motegiPark({wait: motegiAfterClose}).getLiveData());
    expect(parseWaitPage(motegiAfterClose).rows.find((r) => r.link === 'rindobike-bike1')!.band).toBe(60);
    expect(live.size).toBe(17);
    expect(live.get(MOTEGI('rindobike-bike1'))).toEqual({id: MOTEGI('rindobike-bike1'), status: 'CLOSED'});
    expect(live.get(MOTEGI('sumika'))).toEqual({id: MOTEGI('sumika'), status: 'CLOSED'});
  });

  test('inside the hours: waits, the four paid queues, and nothing for what the page does not name', async () => {
    const live = byId(await motegiPark().getLiveData()); // 12:00 in Tokyo
    expect(live.get(MOTEGI('wild-racer'))).toEqual({id: MOTEGI('wild-racer'), status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});
    for (const link of ['musasabi', 'racingkart', 'tsubasa', 'challenge']) {
      expect(live.get(MOTEGI(link))).toEqual({id: MOTEGI(link), status: 'OPERATING', queue: {PAID_STANDBY: {waitTime: null}}});
    }
    expect(live.has(MOTEGI('event-guide'))).toBe(false);
    expect(live.size).toBe(17);
  });

  test('hours from today onward, the days the park is shut left out', async () => {
    const schedules = await motegiPark().getSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0].id).toBe('mobilityresortmotegi-park');
    const dates = schedules[0].schedule!.map((entry) => entry.date);
    expect(dates[0]).toBe('2026-12-30');
    expect(dates).not.toContain('2026-12-29');
    expect(dates).not.toContain('2026-12-23');
    expect(dates[dates.length - 1]).toBe('2027-01-11');
    expect(schedules[0].schedule!.find((entry) => entry.date === '2027-01-02')).toEqual({
      date: '2027-01-02', type: 'OPERATING', openingTime: '2027-01-02T09:30:00+09:00', closingTime: '2027-01-02T17:00:00+09:00',
    });
  });

  test('a calendar that cannot be read fails the hours and the live data, and the failure is not kept', async () => {
    const park = motegiPark({motegiCalendar: new Error('calendar down')});
    await expect(park.getSchedules()).rejects.toThrow(/calendar down/);
    await expect(park.getLiveData()).rejects.toThrow(/calendar down/);
    park.fetchMotegiCalendar = vi.fn(async () => ({text: async () => motegiCalendar} as any as HTTPObj)) as any;
    expect((await park.getSchedules())[0].schedule!.length).toBe(13); // 30 December to 11 January, where the kept calendar ends
  });

  test('a wait page that is not a wait page is a failure, not an empty answer, and is not kept', async () => {
    const park = motegiPark({wait: '<html><body>メンテナンス中</body></html>'});
    await expect(park.getEntities()).rejects.toThrow(/wait table/);
    park.fetchWaitPage = vi.fn(async () => ({text: async () => motegiInHours} as any as HTTPObj)) as any;
    expect(await park.getEntities()).toHaveLength(27);
  });

  test('missing settings are errors that name the setting', async () => {
    const bare = new MobilityResortMotegi({config: {guideUrl: 'https://park.invalid/park/guide/', calendarUrl: 'https://calendar.invalid/motegi.ics'}});
    await expect(bare.getEntities()).rejects.toThrow(/MOBILITYLAND_APIBASE/);
    await expect(new MobilityResortMotegi({config: {apiBase: 'https://wait.invalid', calendarUrl: 'https://calendar.invalid/motegi.ics'}}).fetchGuide()).rejects.toThrow(/MOBILITYLAND_MOTEGI_GUIDEURL/);
    await expect(new MobilityResortMotegi({config: {apiBase: 'https://wait.invalid', guideUrl: 'https://park.invalid/park/guide/'}}).fetchMotegiCalendar()).rejects.toThrow(/MOBILITYLAND_MOTEGI_CALENDARURL/);
  });
});

describe('Suzuka Circuit Park', () => {
  test('a destination, a park, and its 33 attractions under the park', async () => {
    const entities = byId(await suzukaPark().getEntities());
    expect(entities.size).toBe(35);
    expect(entities.get('suzukacircuitpark')).toMatchObject({entityType: 'DESTINATION', name: {en: 'Suzuka Circuit Park', ja: '鈴鹿サーキットパーク'}, timezone: 'Asia/Tokyo'});
    expect(entities.get('suzukacircuitpark-park')).toMatchObject({entityType: 'PARK', location: {latitude: 34.8436092, longitude: 136.5342313}});
    expect(entities.get('suzukacircuitpark_2')).toMatchObject({
      entityType: 'ATTRACTION', name: {ja: 'コチラドライビングスクール', en: "Kochira's Driving School"}, parentId: 'suzukacircuitpark-park', destinationId: 'suzukacircuitpark',
    });
    expect(entities.get('suzukacircuitpark_12')).toMatchObject({name: {ja: 'ene-1（エネワン）'}});
    expect(entities.get('suzukacircuitpark_34')).toMatchObject({name: {ja: 'カートアタッカー'}});
    expect(entities.get('suzukacircuitpark_w9')).toMatchObject({name: {ja: 'メンキョセンター', en: 'Menkyo Center'}});
  });

  test('after the park has closed, everything is closed although the page is already dated tomorrow', async () => {
    vi.setSystemTime(new Date('2026-12-29T14:50:00Z')); // 23:50 in Tokyo on the 29th
    const live = byId(await suzukaPark({wait: suzukaDatedTomorrow}).getLiveData());
    expect(parseWaitPage(suzukaDatedTomorrow).monthDay).toBe('12-30');
    expect(live.size).toBe(29);
    expect(live.get('suzukacircuitpark_2')).toEqual({id: 'suzukacircuitpark_2', status: 'CLOSED'});
  });

  test('inside the hours, before opening and after closing, by the day the page is dated', async () => {
    const inside = byId(await suzukaPark().getLiveData()); // 12:00 in Tokyo
    expect(inside.get('suzukacircuitpark_2')).toEqual({id: 'suzukacircuitpark_2', status: 'OPERATING', queue: {STANDBY: {waitTime: 30}}});
    expect(inside.get('suzukacircuitpark_w20')).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 10}}});

    // The page as served at 09:50 in Tokyo on 2026-12-30: dated today, every row at the floor of the band.
    vi.setSystemTime(new Date('2026-12-30T00:50:00Z')); // it opens at 10:00
    const page = parseWaitPage(suzukaBeforeOpening);
    expect(page.monthDay).toBe('12-30');
    expect(new Set(page.rows.map((row) => row.band))).toEqual(new Set([10]));
    const before = byId(await suzukaPark({wait: suzukaBeforeOpening}).getLiveData());
    expect(before.size).toBe(29);
    expect([...before.values()].every((entry) => entry.status === 'CLOSED' && entry.queue === undefined)).toBe(true);

    vi.setSystemTime(new Date('2026-12-30T08:01:00Z')); // 17:01
    const after = byId(await suzukaPark().getLiveData());
    expect(after.get('suzukacircuitpark_2')).toEqual({id: 'suzukacircuitpark_2', status: 'CLOSED'});
  });

  test('hours from today onward, the closed days and anything past the calendar left out', async () => {
    const schedule = (await suzukaPark().getSchedules())[0];
    expect(schedule.id).toBe('suzukacircuitpark-park');
    const dates = schedule.schedule!.map((entry) => entry.date);
    expect(dates[0]).toBe('2026-12-30');
    expect(dates).not.toContain('2027-01-12');
    expect(dates).not.toContain('2027-01-29');
    expect(dates.at(-1)).toBe('2027-06-25');
    expect(schedule.schedule![0]).toEqual({date: '2026-12-30', type: 'OPERATING', openingTime: '2026-12-30T10:00:00+09:00', closingTime: '2026-12-30T17:00:00+09:00'});
  });

  test('a day past the calendar is closed, all day', async () => {
    vi.setSystemTime(new Date('2027-07-01T03:00:00Z')); // noon on 1 July 2027
    const live = byId(await suzukaPark({wait: suzukaDatedTomorrow.replace('<p>12月30日（水）</p>', '<p>7月1日（木）</p>')}).getLiveData());
    expect(live.size).toBe(29);
    expect([...live.values()].every((entry) => entry.status === 'CLOSED')).toBe(true);
  });

  test('missing settings are errors that name the setting', async () => {
    await expect(new SuzukaCircuitPark({config: {calendarUrl: 'https://park.invalid/park/fee/'}}).getEntities()).rejects.toThrow(/MOBILITYLAND_APIBASE/);
    await expect(new SuzukaCircuitPark({config: {apiBase: 'https://wait.invalid'}}).fetchSuzukaCalendar()).rejects.toThrow(/MOBILITYLAND_SUZUKA_CALENDARURL/);
    await expect(new SuzukaCircuitPark({config: {apiBase: 'https://wait.invalid'}}).fetchAttractionList()).rejects.toThrow(/MOBILITYLAND_SUZUKA_CALENDARURL/);
  });
});

describe('the two parks side by side', () => {
  test('one park\'s pages and hours never answer for the other', async () => {
    const motegiLive = byId(await motegiPark({wait: motegiAfterClose}).getLiveData());
    const suzukaLive = byId(await suzukaPark().getLiveData());
    expect(motegiLive.size).toBe(17);
    expect(suzukaLive.size).toBe(29);
    expect(suzukaLive.get('suzukacircuitpark_2')).toMatchObject({status: 'OPERATING'});
    expect(motegiLive.get(MOTEGI('wild-racer'))).toMatchObject({status: 'CLOSED'}); // the Motegi page is dated the 29th and today is the 30th
  });
});

describe('how often the wait page is asked for', () => {
  /** Reads of the page when live data is asked for at each of these times, in Tokyo. */
  const reads = async (park: MobilityResortMotegi | SuzukaCircuitPark, times: string[]) => {
    for (const time of times) {
      vi.setSystemTime(new Date(`${time}+09:00`));
      await park.getLiveData();
    }
    return vi.mocked(park.fetchWaitPage).mock.calls.length;
  };

  test('shut: once per half hour, and again half an hour before the park opens', async () => {
    const motegi = motegiPark({wait: motegiBeforeOpening});
    expect(await reads(motegi, ['2026-12-30T05:00:00', '2026-12-30T05:29:00'])).toBe(1);
    expect(await reads(motegi, ['2026-12-30T05:31:00'])).toBe(2);
    // It opens at 09:30: an answer of 08:45 is not kept past 09:00.
    expect(await reads(motegi, ['2026-12-30T08:45:00', '2026-12-30T08:59:00'])).toBe(3);
    expect(await reads(motegi, ['2026-12-30T09:00:01'])).toBe(4);
  });

  test('open: once per minute, then at the shut rate from the close', async () => {
    const suzuka = suzukaPark();
    expect(await reads(suzuka, ['2026-12-30T12:00:00', '2026-12-30T12:00:50'])).toBe(1);
    expect(await reads(suzuka, ['2026-12-30T12:01:01'])).toBe(2);
    expect(await reads(suzuka, ['2026-12-30T17:01:00', '2026-12-30T17:30:00'])).toBe(3);
  });

  test('hours that cannot be read keep the open rate, and the page is still kept', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const motegi = motegiPark({motegiCalendar: new Error('calendar down')});
    vi.setSystemTime(new Date('2026-12-30T22:00:00+09:00'));
    expect((await motegi.getWaitFeed()).keepSeconds).toBe(60);
    await motegi.getWaitFeed();
    expect(motegi.fetchWaitPage).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/No hours/));
  });
});
