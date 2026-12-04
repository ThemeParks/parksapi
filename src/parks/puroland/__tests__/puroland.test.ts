import {describe, test, expect, vi, beforeEach, afterEach} from 'vitest';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {
  Puroland,
  displayName,
  matchRow,
  mergeStatuses,
  nameKey,
  parseContentIndex,
  parseDay,
  parseMonth,
  parseWaitFeed,
  rowStatus,
  type PuroContentType,
  type PuroWaitRow,
} from '../puroland.js';
import {CacheLib} from '../../../cache.js';
import type {HTTPObj} from '../../../http.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => JSON.parse(readFileSync(resolve(here, 'fixtures', name), 'utf8'));

// The park's own files, trimmed to the fields that are read (plus a few that
// must be ignored). Editors' notes in the content titles are replaced by
// 【note】. The content index and the programme are from December
// 2026. The open wait feed is an afternoon's feed from October 2025: the tests
// restamp its `updated_at` to the time they run at, and say so where they do.
const content: Record<PuroContentType, any> = {
  'ride-amusement': fixture('content-ride-amusement.json'),
  'parade-show': fixture('content-parade-show.json'),
  'greeting': fixture('content-greeting.json'),
  'restaurant': fixture('content-restaurant.json'),
};
const waitingClosed = fixture('waiting-closed.json');
const waitingOpen = fixture('waiting-open.json');
const day = fixture('day-20261205.json');
const month = fixture('month-202612.json');

/** The open feed, restamped as written at the given park-local time. */
const feedAt = (stamp: string, edit?: (feed: any) => void) => {
  const feed = structuredClone(waitingOpen);
  feed.updated_at = stamp;
  edit?.(feed);
  return feed;
};

const items = (Object.keys(content) as PuroContentType[]).flatMap((t) => parseContentIndex(content[t], t));

type Sources = {
  waiting?: any | Error;
  day?: any | Error;
  months?: Record<string, any>;
};

function stubbedPark(sources: Sources = {}) {
  const park = new Puroland({config: {baseUrl: 'https://park.invalid'}});
  const respond = (body: any) => {
    if (body instanceof Error) throw body;
    return {json: async () => body} as any as HTTPObj;
  };
  const fetchDay = vi.fn(async (_day: string) => respond(sources.day ?? day));
  const fetchMonth = vi.fn(async (key: string) => respond((sources.months ?? {'202612': month})[key] ?? new Error('HTTP request not OK: 404')));
  park.fetchContentIndex = vi.fn(async (t: PuroContentType) => respond(content[t])) as any;
  park.fetchWaitFeed = vi.fn(async () => respond(sources.waiting ?? waitingClosed)) as any;
  park.fetchDay = fetchDay as any;
  park.fetchMonth = fetchMonth as any;
  return {park, fetchDay, fetchMonth};
}

const byId = <T extends {id: string}>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

// Content ids used below.
const BOAT_RIDE = '11122';
const MYMEROAD = '10887';
const CINNAMOROLL = '35267'; // runs in the Discovery Theater
const BUDDYEDDY = '12552';
const FUWAFUWA = '11874'; // three sessions a day
const STORYTIME = '109858'; // one 15-minute session
const ATARIKUJI = '12327'; // not on the day's programme
const RESIDENCE = '12283'; // greeting, in Strawberry Hall
const LADY_KITTY = '12417';
const KABUKI = '11749'; // show, in the Marchen Theater
const BEYOND_WORDS = '53268'; // show, in the Fairyland Theater
const PARADE = '80718';
const CEREMONY = '116518'; // show not yet running
const YAKATA = '6691';
const RAINBOW = '6683'; // restaurant with two counters
const FOOD_COURT = '6504';

beforeEach(() => {
  CacheLib.clearAll();
  vi.useFakeTimers({toFake: ['Date']});
  vi.setSystemTime(new Date('2026-12-05T06:30:00Z')); // 15:30 in Tokyo, park open 8:30-18:00
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('content index', () => {
  test("editors' notes in leading brackets are not part of the name", () => {
    expect(displayName('【11/3更新】レディキティハウス')).toBe('レディキティハウス');
    expect(displayName('【PN30th】【第二弾】 POMPOMPURIN 30th')).toBe('POMPOMPURIN 30th');
    expect(displayName('びょんわぁ～beyond words～')).toBe('びょんわぁ～beyond words～');
    expect(displayName('Kiki&#038;Lala')).toBe('Kiki&Lala');
    // Brackets that are not at the start belong to the name.
    expect(displayName('ショー【昼の部】')).toBe('ショー【昼の部】');
  });

  test('each content type becomes its entity type', () => {
    expect(items).toHaveLength(35);
    const type = (id: string) => items.find((i) => i.id === id)!.entityType;
    expect(type(BOAT_RIDE)).toBe('ATTRACTION');
    expect(type(RESIDENCE)).toBe('ATTRACTION');
    expect(type(KABUKI)).toBe('SHOW');
    expect(type(YAKATA)).toBe('RESTAURANT');
    expect(items.find((i) => i.id === BOAT_RIDE)!.name).toBe('サンリオキャラクターボートライド');
    expect(items.every((i) => !i.name.startsWith('【'))).toBe(true);
  });

  test('entries with no id or no name, and a body that is not a list, are dropped', () => {
    expect(parseContentIndex([{id: 5, title: {rendered: '【更新】'}}, {title: {rendered: 'x'}}, null, {id: 7, title: {rendered: 'ok'}}], 'greeting'))
      .toEqual([{id: '7', contentType: 'greeting', entityType: 'ATTRACTION', name: 'ok'}]);
    expect(parseContentIndex({code: 'rest_no_route'}, 'greeting')).toEqual([]);
  });

  test('entities sit under the park, with Japanese names', async () => {
    const {park} = stubbedPark();
    const entities = byId(await park.getEntities());
    expect(entities.size).toBe(37); // destination, park, 35 items
    expect(entities.get(KABUKI)).toMatchObject({
      entityType: 'SHOW',
      name: {ja: 'KAWAII KABUKI ～ハローキティ一座の桃太郎～'},
      parentId: 'puroland-park',
      destinationId: 'puroland',
      timezone: 'Asia/Tokyo',
    });
    expect(entities.get(RAINBOW)).toMatchObject({entityType: 'RESTAURANT'});
  });

  test('a missing base URL is an error that names the setting', async () => {
    await expect(new Puroland({config: {baseUrl: ''}}).getEntities()).rejects.toThrow(/PUROLAND_BASEURL/);
  });
});

describe("the day's programme", () => {
  const parsed = parseDay(day);

  test('a show listed once per performance becomes one entry with every performance', () => {
    expect(parsed.entries.get(KABUKI)).toEqual({
      venue: 'メルヘンシアター',
      windows: [
        {start: '09:45', end: '10:25'},
        {start: '12:20', end: '13:00'},
        {start: '13:45', end: '14:25'},
        {start: '16:00', end: '16:40'},
        {start: '17:20', end: '18:00'},
      ],
    });
    expect(parsed.entries.get(PARADE)!.windows.map((w) => w.start)).toEqual(['11:00', '15:00']);
  });

  test('rides, greetings and restaurants are found wherever the file nests them', () => {
    expect(parsed.entries.get(BOAT_RIDE)).toEqual({venue: '2F ピューロビレッジ', windows: [{start: '08:30', end: '17:20'}]});
    expect(parsed.entries.get(FUWAFUWA)!.windows).toHaveLength(3);
    expect(parsed.entries.get(RESIDENCE)).toEqual({venue: 'ストロベリーホール', windows: [{start: '08:30', end: '17:45'}]});
    expect(parsed.entries.get(YAKATA)!.windows).toEqual([{start: '10:30', end: '14:30'}]);
    expect(parsed.entries.has(ATARIKUJI)).toBe(false);
  });

  test("a greeting's room timetable is not read as its hours", () => {
    // The rooms inside a greeting have times of their own and no content id.
    expect(parsed.entries.get(RESIDENCE)!.windows).toHaveLength(1);
  });

  // The pause list was empty in every file seen. Its shape here is taken from
  // the park's own page, which renders pause items like any other entry.
  test('suspended items are read from the pause list', () => {
    expect(parsed.paused.size).toBe(0);
    const withPause = {...day, pause: [{post: {post_id: 11122, title: 'x'}, time: {}}]};
    expect([...parseDay(withPause).paused]).toEqual([BOAT_RIDE]);
  });

  test('empty values written as [] or {} and a file of the wrong shape are no entries', () => {
    expect(parseDay({schedule: {attraction: {normal: [{post: {post_id: 1}, floor: [], time: {start_end: {}}}]}}, pause: {}}).entries.get('1'))
      .toEqual({venue: '', windows: []});
    expect(parseDay(null).entries.size).toBe(0);
    expect(parseDay({schedule: []}).entries.size).toBe(0);
  });
});

describe('wait feed', () => {
  test('outside opening hours the feed has no rows and says so', () => {
    const feed = parseWaitFeed(waitingClosed, '+09:00');
    expect(feed.open).toBe(false);
    expect(feed.rows).toEqual([]);
    expect(feed.updatedAt).toBe(Date.parse('2026-12-04T22:31:02+09:00'));
  });

  test('open: one row per numbered place, read as the flags say', () => {
    const feed = parseWaitFeed(waitingOpen, '+09:00');
    expect(feed.open).toBe(true);
    expect(feed.rows).toHaveLength(14);
    expect(feed.updatedAt).toBe(Date.parse('2025-10-02T15:30:00+09:00'));
    expect(feed.rows[3]).toEqual({
      name: 'キャラクターボートライド', holiday: false, closed: false, timed: false, facilityClass: 1, waitTime: 100, startAt: '09:30',
    });
    expect(feed.rows[1]).toMatchObject({name: 'エンターテイメントホール', holiday: true});
  });

  test('a feed with no timestamp, or one that is not a feed, still parses', () => {
    expect(parseWaitFeed({item: waitingOpen.item}, '+09:00')).toMatchObject({open: true, updatedAt: null});
    expect(parseWaitFeed('<html>', '+09:00')).toEqual({open: false, updatedAt: null, rows: []});
    expect(parseWaitFeed({holiday: 0, item: []}, '+09:00').open).toBe(false);
  });

  const row = (over: Partial<PuroWaitRow>): PuroWaitRow => ({
    name: 'x', holiday: false, closed: false, timed: false, facilityClass: 1, waitTime: 5, startAt: '09:30', ...over,
  });

  test.each([
    ['a queue length', row({waitTime: 80}), {status: 'OPERATING', waitTime: 80}],
    ['no number', row({waitTime: null}), {status: 'OPERATING'}],
    ['not running today, whatever else it says', row({holiday: true, waitTime: 5}), {status: 'CLOSED'}],
    ['finished for today, with a leftover number', row({closed: true, waitTime: 80}), {status: 'CLOSED'}],
    ['next session time: open, and the leftover number is not a queue', row({timed: true, startAt: '15:15', waitTime: 5}), {status: 'OPERATING'}],
    ['a restaurant before its opening time', row({timed: true, facilityClass: 2, startAt: '16:00'}), {status: 'CLOSED'}],
    ['a restaurant at its opening time', row({timed: true, facilityClass: 2, startAt: '15:30'}), {status: 'OPERATING'}],
    ['a restaurant with a single-digit opening hour, compared as a time', row({timed: true, facilityClass: 2, startAt: '09:30'}), {status: 'OPERATING'}],
  ])('%s', (_label, r, expected) => {
    expect(rowStatus(r, '15:30')).toEqual(expected);
  });

  test('rows for one place merge: open if any is, with the longest wait', () => {
    expect(mergeStatuses([])).toBeNull();
    expect(mergeStatuses([{status: 'OPERATING', waitTime: 5}, {status: 'OPERATING', waitTime: 40}])).toEqual({status: 'OPERATING', waitTime: 40});
    expect(mergeStatuses([{status: 'CLOSED'}, {status: 'OPERATING', waitTime: 5}])).toEqual({status: 'OPERATING', waitTime: 5});
    expect(mergeStatuses([{status: 'CLOSED'}, {status: 'OPERATING'}])).toEqual({status: 'OPERATING'});
    expect(mergeStatuses([{status: 'CLOSED'}, {status: 'CLOSED'}])).toEqual({status: 'CLOSED'});
  });
});

describe('matching a wait row to an item', () => {
  const parsedDay = parseDay(day);
  const match = (name: string, d = parsedDay) => matchRow({name}, items, d)?.id ?? null;

  test('names differing in width, case, spacing and punctuation are the same name', () => {
    expect(nameKey('~キキ&ララ~トゥインクリングスタジオ')).toBe(nameKey('キキ＆ララ トゥインクリングスタジオ'));
    expect(nameKey('ＢＵＤＤＹＥＤＤＹ　WONDERFUL CLUB')).toBe(nameKey('buddyeddy wonderful club'));
  });

  test.each([
    ['キャラクターボートライド', BOAT_RIDE], // part of the full name
    ['マイメロードドライブ', MYMEROAD],
    ['BUDDYEDDY WONDERFUL CLUB', BUDDYEDDY], // exact
    ['レディキティハウス', LADY_KITTY],
    ['館のレストラン', YAKATA],
    ['キャラクターフードコート', FOOD_COURT],
    ['レインボーワールドレストラン [フードカウンター]', RAINBOW], // brackets say nothing, the name does
    ['レインボーワールドレストラン [スイーツカウンター]', RAINBOW],
    ['ストロベリーホール [キャラグリレジデンス]', RESIDENCE], // the brackets name the item
    ['ディスカバリーシアター[シナモロールの小さな大冒険]', CINNAMOROLL],
    ['メルヘンシアター [KAWAII KABUKI ]', KABUKI],
    ['メルヘンシアター [演目はスケジュールにてご確認ください]', KABUKI], // the hall, one show there today
    ['フェアリーランドシアター', BEYOND_WORDS],
  ])('%s', (name, id) => {
    expect(match(name)).toBe(id);
  });

  test('a hall with two things on today, and a place that is not in the index, match nothing', () => {
    expect(match('エンターテイメントホール ')).toBeNull(); // story time and the kids' area
    expect(match('~キキ&ララ~トゥインクリングスタジオ')).toBeNull(); // a photo spot, not indexed
  });

  test('a hall cannot be matched without the programme, a name still can', () => {
    expect(matchRow({name: 'フェアリーランドシアター'}, items, null)).toBeNull();
    expect(matchRow({name: 'キャラクターボートライド'}, items, null)?.id).toBe(BOAT_RIDE);
  });

  test('a short or ambiguous fragment matches nothing', () => {
    expect(match('ショー')).toBeNull();
    expect(match('レストラン')).toBeNull(); // part of two restaurant names
  });
});

describe('live data', () => {
  // The open feed is restamped to 15:30 on 5 December 2026, the day of the programme fixture.
  const open = () => feedAt('20261205153000');

  test('open: queues from the feed, the rest from the programme', async () => {
    const {park, fetchDay} = stubbedPark({waiting: open()});
    const live = byId(await park.getLiveData());
    expect(fetchDay).toHaveBeenCalledWith('20261205');
    expect(live.size).toBe(35);

    // Rides and greetings with a queue.
    expect(live.get(BOAT_RIDE)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 100}}});
    expect(live.get(MYMEROAD)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 65}}});
    expect(live.get(LADY_KITTY)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
    expect(live.get(CINNAMOROLL)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 40}}});
    // Finished for today, though the programme has it open until 17:45.
    expect(live.get(RESIDENCE)).toMatchObject({status: 'CLOSED'});
    expect(live.get(RESIDENCE)!.queue).toBeUndefined();

    // No row: the programme's hours decide.
    expect(live.get(FUWAFUWA)).toMatchObject({status: 'CLOSED'}); // between its 12:00-13:30 and 15:45-17:00 sessions
    expect(live.get(FUWAFUWA)!.operatingHours).toHaveLength(3);
    expect(live.get(STORYTIME)).toMatchObject({status: 'CLOSED'}); // its one session was 13:15-13:30
    expect(live.get(ATARIKUJI)).toMatchObject({status: 'CLOSED'}); // not on the programme
    expect(live.get(ATARIKUJI)!.operatingHours).toBeUndefined();
    expect(live.get(BOAT_RIDE)!.operatingHours).toEqual([
      {type: 'OPERATING', startTime: '2026-12-05T08:30:00+09:00', endTime: '2026-12-05T17:20:00+09:00'},
    ]);

    // Restaurants: the wait goes in dining availability, two counters merge.
    expect(live.get(RAINBOW)).toMatchObject({status: 'OPERATING', diningAvailability: [{waitTime: 40}]});
    expect(live.get(RAINBOW)!.queue).toBeUndefined();
    expect(live.get(FOOD_COURT)).toMatchObject({status: 'OPERATING', diningAvailability: [{waitTime: 5}]});
    expect(live.get(YAKATA)).toMatchObject({status: 'CLOSED'}); // 終了
  });

  test('shows carry their performances; a hall row can close one for the day', async () => {
    const {park} = stubbedPark({waiting: open()});
    const live = byId(await park.getLiveData());

    expect(live.get(PARADE)).toMatchObject({status: 'OPERATING'});
    expect(live.get(PARADE)!.showtimes).toEqual([
      {type: 'Performance Time', startTime: '2026-12-05T11:00:00+09:00', endTime: '2026-12-05T11:25:00+09:00'},
      {type: 'Performance Time', startTime: '2026-12-05T15:00:00+09:00', endTime: '2026-12-05T15:25:00+09:00'},
    ]);
    expect(live.get(PARADE)!.queue).toBeUndefined();

    // The Marchen Theater's row says 終了; the show keeps its listed times.
    expect(live.get(KABUKI)).toMatchObject({status: 'CLOSED'});
    expect(live.get(KABUKI)!.showtimes).toHaveLength(5);

    // A show not on today's programme.
    expect(live.get(CEREMONY)).toMatchObject({status: 'CLOSED'});
    expect(live.get(CEREMONY)!.showtimes).toBeUndefined();
  });

  test('a hall row with a queue length puts the queue on the show in that hall', async () => {
    const feed = feedAt('20261205153000', (f) => {
      Object.assign(f.item[2].info, {is_closed: '0', is_show: '0', waiting_time: '25'}); // Fairyland Theater
    });
    const {park} = stubbedPark({waiting: feed});
    expect(byId(await park.getLiveData()).get(BEYOND_WORDS)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 25}}});
  });

  test('a "next session" row is open with no queue, and its leftover number is not published', async () => {
    const feed = feedAt('20261205153000', (f) => {
      Object.assign(f.item[9].info, {is_show: '1', start_at: '16:00', waiting_time: '15'}); // BUDDYEDDY
    });
    const {park} = stubbedPark({waiting: feed});
    const ld = byId(await park.getLiveData()).get(BUDDYEDDY)!;
    expect(ld.status).toBe('OPERATING');
    expect(ld.queue).toBeUndefined();
  });

  test('an item on the pause list with no row is closed inside its hours', async () => {
    const paused = {...day, pause: [{post: {post_id: 12303}}]}; // game corner, open 8:30-18:00
    const before = byId(await stubbedPark({waiting: open()}).park.getLiveData());
    expect(before.get('12303')).toMatchObject({status: 'OPERATING'});
    CacheLib.clearAll();
    const after = byId(await stubbedPark({waiting: open(), day: paused}).park.getLiveData());
    expect(after.get('12303')).toMatchObject({status: 'CLOSED'});
  });

  test('outside opening hours everything is closed, and shows keep the day\'s times', async () => {
    vi.setSystemTime(new Date('2026-12-05T13:40:00Z')); // 22:40
    const {park} = stubbedPark({waiting: {...waitingClosed, updated_at: '20261205223602'}});
    const live = await park.getLiveData();
    expect(live).toHaveLength(35);
    expect(live.every((l) => l.status === 'CLOSED' && !l.queue && !l.diningAvailability)).toBe(true);
    expect(byId(live).get(PARADE)!.showtimes).toHaveLength(2);
  });

  test('the freshness band: inside, at the edge, outside, and slightly in the future', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queueAt = async (stamp: string) => {
      CacheLib.clearAll();
      const live = byId(await stubbedPark({waiting: feedAt(stamp)}).park.getLiveData());
      return {ride: live.get(BOAT_RIDE)!, residence: live.get(RESIDENCE)!};
    };
    // Read at 15:30. The feed is rewritten every ten minutes or so.
    expect((await queueAt('20261205152000')).ride.queue).toEqual({STANDBY: {waitTime: 100}}); // 10 minutes
    expect((await queueAt('20261205143000')).ride.queue).toEqual({STANDBY: {waitTime: 100}}); // 60: still used
    expect((await queueAt('20261205153200')).ride.queue).toEqual({STANDBY: {waitTime: 100}}); // 2 minutes ahead
    expect(warn).not.toHaveBeenCalled();

    const old = await queueAt('20261205142900'); // 61 minutes
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/61 minutes old/));
    expect(old.ride).toMatchObject({status: 'OPERATING'}); // from the programme: inside 8:30-17:20
    expect(old.ride.queue).toBeUndefined();
    expect(old.residence).toMatchObject({status: 'OPERATING'}); // the stale 終了 is not believed either
  });

  test('a feed stuck on "closed" since last night does not close the park in the afternoon', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({waiting: waitingClosed}); // written 22:31 the evening before
    const live = byId(await park.getLiveData());
    expect(live.get(BOAT_RIDE)).toMatchObject({status: 'OPERATING'});
    expect(live.get(PARADE)).toMatchObject({status: 'OPERATING'});
  });

  test.each([
    ['at 03:00', '2026-12-04T18:00:00Z'],
    ['an hour before opening', '2026-12-04T22:30:00Z'],
    ['after closing', '2026-12-05T09:30:00Z'],
  ])("%s, with last night's feed left untouched, the calendar closes everything, shows included", async (_label, at) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(new Date(at));
    const {park} = stubbedPark({waiting: waitingClosed}); // written 22:31 on the 4th
    const live = await park.getLiveData();
    expect(live).toHaveLength(35);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
    expect(warn).not.toHaveBeenCalled(); // an old feed overnight is normal, not news
  });

  test('on a day the calendar marks closed, with no feed and no programme, everything is closed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(new Date('2026-12-09T05:00:00Z')); // 14:00 on a 休館日
    const {park} = stubbedPark({waiting: new Error('HTTP request not OK: 503'), day: new Error('HTTP request not OK: 404')});
    const live = await park.getLiveData();
    expect(live).toHaveLength(35);
    expect(live.every((l) => l.status === 'CLOSED')).toBe(true);
  });

  test('with no feed, the calendar day that applies is Tokyo\'s', async () => {
    // 08:45 on the 5th in Tokyo is still the 4th in UTC. The 5th opens at
    // 8:30; the 4th ran 9:30-17:00, so read as the UTC day the park is "shut".
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(new Date('2026-12-04T23:45:00Z'));
    const {park} = stubbedPark({waiting: new Error('HTTP request not OK: 503')});
    expect(byId(await park.getLiveData()).get(BOAT_RIDE)).toMatchObject({status: 'OPERATING'});
  });

  test('a fresh feed is believed over the calendar', async () => {
    // 19:00, an hour after the calendar's close, and the feed is fresh and open.
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    const {park} = stubbedPark({waiting: feedAt('20261205185500')});
    expect(byId(await park.getLiveData()).get(BOAT_RIDE)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 100}}});
  });

  test("the feed's timestamp is read in Tokyo time, not UTC", async () => {
    // Written 00:25 on the 6th in Tokyo, read at 00:30: five minutes old.
    // Read as UTC it would be nine hours in the future or the past.
    vi.setSystemTime(new Date('2026-12-05T15:30:00Z'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park, fetchDay} = stubbedPark({waiting: feedAt('20261206002500')});
    const live = byId(await park.getLiveData());
    expect(fetchDay).toHaveBeenCalledWith('20261206'); // and the programme asked for is Tokyo's day
    expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/minutes old/));
    expect(live.get(BOAT_RIDE)!.queue).toEqual({STANDBY: {waitTime: 100}});
  });

  test('no programme: rows that match by name are published, everything else is left out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({waiting: open(), day: new Error('HTTP request not OK: 404')});
    const live = byId(await park.getLiveData());
    expect(live.get(BOAT_RIDE)).toMatchObject({status: 'OPERATING', queue: {STANDBY: {waitTime: 100}}});
    expect(live.get(KABUKI)).toMatchObject({status: 'CLOSED'}); // named in the row's brackets
    expect(live.has(BEYOND_WORDS)).toBe(false); // only reachable through its hall
    expect(live.has(FUWAFUWA)).toBe(false);
    expect(live.has(PARADE)).toBe(false);
  });

  test('no feed: the programme alone, with no queues', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({waiting: new Error('HTTP request not OK: 503')});
    const live = byId(await park.getLiveData());
    expect(live.size).toBe(35);
    expect(live.get(BOAT_RIDE)).toMatchObject({status: 'OPERATING'});
    expect([...live.values()].every((l) => !l.queue && !l.diningAvailability)).toBe(true);
  });

  test('neither feed nor programme: nothing is published', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park} = stubbedPark({waiting: new Error('503'), day: new Error('404')});
    expect(await park.getLiveData()).toEqual([]);
  });
});

describe('calendar', () => {
  test('open days carry hours, closed days are marked closed', () => {
    const days = parseMonth(month);
    const byDate = new Map(days.map((d) => [d.date, d]));
    expect(byDate.get('2026-12-01')).toEqual({date: '2026-12-01', closed: false, open: '09:30', close: '17:00'});
    expect(byDate.get('2026-12-05')).toEqual({date: '2026-12-05', closed: false, open: '08:30', close: '18:00'});
    expect(byDate.get('2026-12-03')).toEqual({date: '2026-12-03', closed: true}); // 休館日: status 0, start and end are {}
    expect(byDate.get('2026-12-09')).toEqual({date: '2026-12-09', closed: true});
    expect(days.map((d) => d.date)).toEqual([...days.map((d) => d.date)].sort());
  });

  test('a file of the wrong shape is no days', () => {
    expect(parseMonth(null)).toEqual([]);
    expect(parseMonth({month_year: '2026/12', schedule: []})).toEqual([]);
    expect(parseMonth({month_year: 'December', schedule: {1: {status: 1, start: '9:00', end: '17:00'}}})).toEqual([]);
    expect(parseMonth({month_year: '2026/12', schedule: {1: {status: 1, start: {}, end: '17:00'}, 2: {status: '1', start: '9:00', end: '17:00'}}}))
      .toEqual([{date: '2026-12-02', closed: false, open: '09:00', close: '17:00'}]);
  });

  test('published from the park-local today onward, in Tokyo time; a missing month is skipped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {park, fetchMonth} = stubbedPark();
    const [schedule] = await park.getSchedules();
    const days = new Map(schedule.schedule!.map((d) => [d.date, d]));

    expect(schedule.id).toBe('puroland-park');
    expect(fetchMonth.mock.calls.map((c) => c[0])).toEqual(['202612', '202701', '202702', '202703']);
    expect(schedule.schedule![0].date).toBe('2026-12-05');
    expect(days.get('2026-12-05')).toMatchObject({
      type: 'OPERATING',
      openingTime: '2026-12-05T08:30:00+09:00',
      closingTime: '2026-12-05T18:00:00+09:00',
    });
    expect(days.has('2026-12-04')).toBe(false);
    expect(days.has('2026-12-09')).toBe(false);
  });

  test('"today" and the first month are Tokyo\'s: 00:30 on 1 January in Tokyo is still December in UTC', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(new Date('2026-12-31T15:30:00Z'));
    const {park, fetchMonth} = stubbedPark();
    const [schedule] = await park.getSchedules();
    expect(fetchMonth.mock.calls.map((c) => c[0])).toEqual(['202701', '202702', '202703', '202704']);
    expect(schedule.schedule).toEqual([]); // December's days are all in the past
  });

  test('a close after midnight ends on the next morning', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const late = structuredClone(month);
    late.schedule['5'].end = '25:00';
    const {park} = stubbedPark({months: {'202612': late}});
    const day5 = (await park.getSchedules())[0].schedule!.find((d) => d.date === '2026-12-05')!;
    expect(day5.closingTime).toBe('2026-12-06T01:00:00+09:00');
  });
});
