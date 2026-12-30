import {describe, test, expect, beforeAll, afterEach, vi} from 'vitest';
import {
  parseBusinessTime,
  stripFantawildStars,
  stripFantawildOperatingNote,
  fantawildEntityType,
  type FantawildBusinessTimeResponse,
  type FantawildItem,
} from '../fantawild.js';

const TZ = 'Asia/Shanghai';

describe('parseBusinessTime', () => {
  test('maps a single activated day to an OPERATING entry', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-21 00:00:00',
        startTime: '09:30',
        endTime: '18:00',
        isNight: false, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null,
        stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({date: '2026-06-21', type: 'OPERATING'});
    expect(out[0].openingTime).toBe('2026-06-21T09:30:00+08:00');
    expect(out[0].closingTime).toBe('2026-06-21T18:00:00+08:00');
  });

  test('emits an EXTRA_HOURS entry alongside OPERATING when a night event is configured', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-21 00:00:00',
        startTime: '09:30',
        endTime: '21:00',
        isNight: true, isMorrow: false,
        nightStartTime: '15:00', nightEndTime: '21:00',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null,
        stopIntoPark: '20:30',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(2);
    expect(out[0].type).toBe('OPERATING');
    expect(out[1].type).toBe('EXTRA_HOURS');
    expect(out[1].openingTime).toBe('2026-06-21T15:00:00+08:00');
    expect(out[1].closingTime).toBe('2026-06-21T21:00:00+08:00');
  });

  test('skips deactivated entries', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-22 00:00:00',
        startTime: '09:30', endTime: '18:00',
        isNight: false, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: false, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null,
        stopIntoPark: '',
      }],
    };
    expect(parseBusinessTime(json, TZ)).toEqual([]);
  });

  test('skips entries with no start/end time even if activated (closed days)', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-23 00:00:00',
        startTime: '', endTime: '',
        isNight: false, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: true, statusTips: '休园',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null,
        stopIntoPark: '',
      }],
    };
    expect(parseBusinessTime(json, TZ)).toEqual([]);
  });

  test('skips entries with malformed currentDate', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [
        {
          currentDate: 'tomorrow',
          startTime: '09:30', endTime: '18:00',
          isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '',
          activated: true, statusTips: '',
          parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
        },
        {
          currentDate: '',
          startTime: '09:30', endTime: '18:00',
          isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '',
          activated: true, statusTips: '',
          parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
        },
      ],
    };
    expect(parseBusinessTime(json, TZ)).toEqual([]);
  });

  test('does NOT emit EXTRA_HOURS when isNight is true but night times are empty', () => {
    // Real fixture: API sometimes flips `isNight` flag on days without
    // populating night times. Treat as a normal-hours day.
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-24 00:00:00',
        startTime: '09:30', endTime: '18:00',
        isNight: true, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('OPERATING');
  });

  test('returns [] for null / undefined / empty payloads', () => {
    expect(parseBusinessTime(null, TZ)).toEqual([]);
    expect(parseBusinessTime(undefined, TZ)).toEqual([]);
    expect(parseBusinessTime({key: 'k', value: []}, TZ)).toEqual([]);
  });

  test('rolls closing time onto the next day when it crosses midnight', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-21 00:00:00',
        startTime: '18:00', endTime: '00:30',
        isNight: false, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(1);
    expect(out[0].openingTime).toBe('2026-06-21T18:00:00+08:00');
    // close should be 2026-06-22, NOT 2026-06-21 (which would be before opening).
    expect(out[0].closingTime).toBe('2026-06-22T00:30:00+08:00');
  });

  test('rolls EXTRA_HOURS closing onto the next day when night event crosses midnight', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-21 00:00:00',
        startTime: '09:30', endTime: '21:00',
        isNight: true, isMorrow: false,
        nightStartTime: '22:00', nightEndTime: '01:00',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(2);
    expect(out[0].type).toBe('OPERATING');
    expect(out[0].closingTime).toBe('2026-06-21T21:00:00+08:00');
    expect(out[1].type).toBe('EXTRA_HOURS');
    expect(out[1].openingTime).toBe('2026-06-21T22:00:00+08:00');
    expect(out[1].closingTime).toBe('2026-06-22T01:00:00+08:00');
  });

  test('rolls past month boundary correctly', () => {
    // 2026-06-30 → 2026-07-01 (month rollover).
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-30 00:00:00',
        startTime: '20:00', endTime: '02:00',
        isNight: false, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out[0].closingTime).toBe('2026-07-01T02:00:00+08:00');
  });

  test('skips entries with malformed startTime/endTime instead of throwing', () => {
    // A garbage time string would otherwise blow up constructDateTime and abort
    // the entire sweep. Make sure only the bad entry is dropped, the good one
    // is still parsed.
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [
        // Bad: non-HH:MM startTime
        {currentDate: '2026-06-21 00:00:00', startTime: 'morning', endTime: '18:00', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
        // Bad: out-of-range hour (25)
        {currentDate: '2026-06-22 00:00:00', startTime: '25:00', endTime: '18:00', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
        // Bad: 24:30 — 24 is not a valid wall-clock hour; the carve-out for 24:00 is
        // out of scope for Fantawild's API and would just complicate constructDateTime.
        {currentDate: '2026-06-23 00:00:00', startTime: '09:00', endTime: '24:30', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
        // Bad: out-of-range minute
        {currentDate: '2026-06-24 00:00:00', startTime: '09:60', endTime: '18:00', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
        // Good: should still parse
        {currentDate: '2026-06-25 00:00:00', startTime: '09:30', endTime: '18:00', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
      ],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(1);
    expect(out[0].date).toBe('2026-06-25');
  });

  test('skips night event with malformed nightStartTime but keeps the OPERATING entry', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-21 00:00:00',
        startTime: '09:30', endTime: '21:00',
        isNight: true, isMorrow: false,
        nightStartTime: 'evening', nightEndTime: '23:00',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out).toHaveLength(1);
    expect(out[0].type).toBe('OPERATING');
  });

  test('does NOT roll when closing time is strictly after opening', () => {
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [{
        currentDate: '2026-06-21 00:00:00',
        startTime: '09:30', endTime: '23:59',
        isNight: false, isMorrow: false,
        nightStartTime: '', nightEndTime: '',
        activated: true, statusTips: '',
        parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: '',
      }],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out[0].closingTime).toBe('2026-06-21T23:59:00+08:00');
  });

  test('processes a multi-day fixture in the order the API returns it', () => {
    // The API doesn't sort by date — entries arrive in app-storage order.
    // The parser should NOT re-sort; the destination's schedule renderer
    // handles ordering downstream.
    const json: FantawildBusinessTimeResponse = {
      key: 'k', value: [
        {currentDate: '2026-06-21 00:00:00', startTime: '09:30', endTime: '18:00', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
        {currentDate: '2026-06-27 00:00:00', startTime: '09:30', endTime: '18:00', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
        {currentDate: '2026-06-22 00:00:00', startTime: '09:30', endTime: '17:30', isNight: false, isMorrow: false, nightStartTime: '', nightEndTime: '', activated: true, statusTips: '', parkCloseDesc: null, closeRemarkUrl: null, remarkUrl: null, stopIntoPark: ''},
      ],
    };
    const out = parseBusinessTime(json, TZ);
    expect(out.map(s => s.date)).toEqual(['2026-06-21', '2026-06-27', '2026-06-22']);
  });
});

describe('stripFantawildStars', () => {
  test('strips trailing star glyphs from itemName', () => {
    expect(stripFantawildStars('孟姜女⭐⭐️⭐️⭐')).toBe('孟姜女');
    expect(stripFantawildStars('伴你飞翔⭐⭐️⭐️⭐⭐')).toBe('伴你飞翔');
    expect(stripFantawildStars('女娲补天 ⭐⭐⭐⭐⭐')).toBe('女娲补天');
  });

  test('returns name unchanged when there are no trailing stars', () => {
    expect(stripFantawildStars('魔法城堡')).toBe('魔法城堡');
    expect(stripFantawildStars('Magic Castle')).toBe('Magic Castle');
  });

  test('does NOT strip stars that appear mid-string', () => {
    // Stars only at the END are decorations; an embedded star is part of the name.
    expect(stripFantawildStars('Star⭐Show extra')).toBe('Star⭐Show extra');
  });

  test('handles empty string', () => {
    expect(stripFantawildStars('')).toBe('');
  });
});

describe('stripFantawildStars invisible fillers', () => {
  // Fantawild Oriental Heritage Mianyang names from 2026-09, with a trailing
  // U+3164 HANGUL FILLER that renders as blank space.
  test.each([
    ['飞天团子\u3164', '飞天团子'],
    ['马戏大狂欢[过山车]\u3164', '马戏大狂欢[过山车]'],
    ['超级大摆锤\u3164', '超级大摆锤'],
    ['孟姜女⭐⭐\u3164', '孟姜女'],
    ['\u200B秦陵历险\uFEFF', '秦陵历险'],
  ])('%j is cleaned', (input, expected) => {
    expect(stripFantawildStars(input)).toBe(expected);
  });

  test('leaves ordinary names alone, including real Hangul', () => {
    for (const name of ['飞越狗熊岭[过山车]', '파라오의 분노', '熊出没剧场【熊大推荐】']) {
      expect(stripFantawildStars(name)).toBe(name);
    }
  });
});

const baseItem = (overrides: Partial<FantawildItem> = {}): FantawildItem => ({
  parkId: 19, id: 1, itemName: 'Test', waitTime: 0, itemOpened: true,
  statusStr: null, showTimeList: [], featureList: [], ...overrides,
});

describe('fantawildEntityType', () => {
  test('does not read showTimeList: an untagged item is an ATTRACTION whatever its times', () => {
    for (const showTimeList of [['09:30-21:00'], ['14:00', '15:30'], ['09:45-12:15', '13:45', '14:15'], []]) {
      expect(fantawildEntityType(baseItem({showTimeList, featureList: ['亲子']}))).toBe('ATTRACTION');
    }
  });

  test('respects 真人表演 feature tag with session windows, discrete times or none', () => {
    // Real shape: a water show at Dreamland Zhuzhou, run in three sessions.
    expect(fantawildEntityType(baseItem({
      showTimeList: ['10:00-11:45', '13:30-17:30', '18:30-19:30'],
      featureList: ['真人表演'],
    }))).toBe('SHOW');
    expect(fantawildEntityType(baseItem({
      showTimeList: ['11:30', '14:30', '17:00'],
      featureList: ['必玩', '真人表演', '观赏'],
    }))).toBe('SHOW');
    expect(fantawildEntityType(baseItem({
      showTimeList: [],
      featureList: ['真人表演', '观赏', '需提前入场'],
    }))).toBe('SHOW');
  });

  test('a live-actor scare maze is a walk-through, not a show', () => {
    // Real shape (Glorious Orient Jining, item 2016): a haunted-school scare
    // maze with live actors, published with the park's operating window.
    expect(fantawildEntityType(baseItem({
      parkId: 87, id: 2016, itemName: '南洋诡校（增值体验）',
      showTimeList: ['09:30-21:00'],
      featureList: ['刺激', '惊吓', '真人表演'],
    }))).toBe('ATTRACTION');
  });

  test('respects 巡游 (parade) feature tag with any times', () => {
    for (const showTimeList of [['09:30-21:00'], [], ['15:00', '16:30']]) {
      expect(fantawildEntityType(baseItem({showTimeList, featureList: ['巡游', '亲子']}))).toBe('SHOW');
    }
  });
});

describe('Fantawild.parkIsOpenNow', () => {
  // We test the protected helper directly via casting — it has subtle edge cases
  // (the post-midnight tail in particular) that need explicit coverage.
  let dest: import('../fantawild.js').Fantawild;

  // ScheduleEntry openingTime/closingTime are absolute ISO strings with offset,
  // so parkIsOpenNow can be tested against any current Date.now() — we craft
  // entries whose windows straddle / surround / miss "now" relative to the
  // real clock at test time, with no need for fake timers.
  const nowIso = (offsetMinutes: number): string => {
    const ms = Date.now() + offsetMinutes * 60_000;
    // emit as +08:00 since `parkIsOpenNow` ignores the offset and parses
    // absolute moments — any well-formed offset works.
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00Z`;
  };

  beforeAll(async () => {
    const {Fantawild} = await import('../fantawild.js');
    dest = new Fantawild({config: {
      baseUrl: 'https://image.fangte.com',
      apiBaseUrl: 'https://leyou.fangte.com',
    }});
  });

  test('returns false when no schedule covers now', () => {
    const sched = [{
      date: '2020-01-01', type: 'OPERATING' as const,
      openingTime: nowIso(-120 * 24 * 60), closingTime: nowIso(-119 * 24 * 60),
    }];
    expect((dest as any).parkIsOpenNow(sched)).toBe(false);
  });

  test('returns true when an OPERATING window contains now', () => {
    const sched = [{
      date: '2026-06-21', type: 'OPERATING' as const,
      openingTime: nowIso(-60), closingTime: nowIso(+60),
    }];
    expect((dest as any).parkIsOpenNow(sched)).toBe(true);
  });

  test('returns false when now falls in the gap between two windows', () => {
    const sched = [
      {date: '2026-06-21', type: 'OPERATING' as const,
       openingTime: nowIso(-180), closingTime: nowIso(-60)},
      {date: '2026-06-21', type: 'EXTRA_HOURS' as const,
       openingTime: nowIso(+60), closingTime: nowIso(+180)},
    ];
    expect((dest as any).parkIsOpenNow(sched)).toBe(false);
  });

  test('returns true when EXTRA_HOURS night event contains now', () => {
    const sched = [
      {date: '2026-06-21', type: 'OPERATING' as const,
       openingTime: nowIso(-9 * 60), closingTime: nowIso(-3 * 60)},
      {date: '2026-06-21', type: 'EXTRA_HOURS' as const,
       openingTime: nowIso(-30), closingTime: nowIso(+30)},
    ];
    expect((dest as any).parkIsOpenNow(sched)).toBe(true);
  });

  test('honours post-midnight tail: window opened yesterday, closes today', () => {
    // The schedule entry's date is YESTERDAY (when the window opened),
    // but its closingTime is on TODAY's calendar date because the window
    // crosses midnight (e.g. 22:00 → 01:00). Earlier versions filtered by
    // `entry.date === today` and missed the tail; this test pins the fix.
    const sched = [{
      date: '2026-06-20', // a fixed past date — value doesn't matter
      type: 'OPERATING' as const,
      openingTime: nowIso(-90),
      closingTime: nowIso(+30),
    }];
    expect((dest as any).parkIsOpenNow(sched)).toBe(true);
  });

  test('treats malformed openingTime/closingTime as a non-match instead of throwing', () => {
    const sched = [{
      date: '2026-06-21', type: 'OPERATING' as const,
      openingTime: 'not a date', closingTime: 'also not',
    }] as readonly any[];
    expect((dest as any).parkIsOpenNow(sched)).toBe(false);
  });
});

describe('Fantawild.recordLiveWaitObservation', () => {
  // Verify the "cache only TRUE, never FALSE" invariant.
  let dest: import('../fantawild.js').Fantawild;

  beforeAll(async () => {
    const {Fantawild} = await import('../fantawild.js');
    dest = new Fantawild({config: {
      baseUrl: 'https://image.fangte.com',
      apiBaseUrl: 'https://leyou.fangte.com',
    }});
  });

  // Use a unique parkId per test so we don't see leakage from other tests
  // (the cache is process-global). Sequential within this describe.
  const PARK_A = 9_000_001;
  const PARK_B = 9_000_002;
  const PARK_C = 9_000_003;

  test('returns false when no item has waitTime > 0 and writes nothing', async () => {
    const items = [{waitTime: 0}, {waitTime: 0}] as any;
    const result = await (dest as any).recordLiveWaitObservation(PARK_A, items);
    expect(result).toBe(false);
    // Re-running with no positive observation must still return false (no
    // sticky cached FALSE).
    expect(await (dest as any).recordLiveWaitObservation(PARK_A, items)).toBe(false);
  });

  test('returns true when an item has waitTime > 0 and remembers permanently', async () => {
    const observed = [{waitTime: 0}, {waitTime: 25}] as any;
    expect(await (dest as any).recordLiveWaitObservation(PARK_B, observed)).toBe(true);
    // Subsequent zero-only sweep must still return true — once observed,
    // the park stays marked as live-broadcasting.
    const zeros = [{waitTime: 0}, {waitTime: 0}] as any;
    expect(await (dest as any).recordLiveWaitObservation(PARK_B, zeros)).toBe(true);
  });

  test('caches per parkId — one park observing live waits does not affect another', async () => {
    const observed = [{waitTime: 15}] as any;
    expect(await (dest as any).recordLiveWaitObservation(PARK_C, observed)).toBe(true);
    // A different parkId starts fresh
    const freshPark = 9_000_004;
    expect(await (dest as any).recordLiveWaitObservation(freshPark, [{waitTime: 0}] as any)).toBe(false);
  });

  test('ignores non-finite waitTime values', async () => {
    const garbage = [{waitTime: NaN}, {waitTime: undefined}] as any;
    const fresh = 9_000_005;
    expect(await (dest as any).recordLiveWaitObservation(fresh, garbage)).toBe(false);
  });
});

describe('Fantawild.getStableRoster', () => {
  // Verify the never-shrink-within-TTL roster cache, including merge-by-id,
  // fresh-overwriting-cached, and the sustained-shrinkage TTL-expiry path.
  let Fantawild: typeof import('../fantawild.js').Fantawild;
  // Use parkIds well outside the real chain to avoid colliding with any
  // residual cache entries from earlier integration runs.
  const PA = 9_100_001, PB = 9_100_002, PC = 9_100_003, PD = 9_100_004, PE = 9_100_005;

  beforeAll(async () => {
    const mod = await import('../fantawild.js');
    Fantawild = mod.Fantawild;
  });

  // Build a Fantawild instance with `getItems` stubbed to return a fixed
  // payload, so we can control "fresh" without touching the network.
  function makeDest(freshItems: any[]): import('../fantawild.js').Fantawild {
    const d = new Fantawild({config: {
      baseUrl: 'https://image.fangte.com',
      apiBaseUrl: 'https://leyou.fangte.com',
    }});
    (d as unknown as {getItems: () => Promise<any[]>}).getItems = async () => freshItems;
    return d;
  }

  test('returns fresh items when cache is empty (first call)', async () => {
    const d = makeDest([{id: 1, itemName: 'A'}, {id: 2, itemName: 'B'}]);
    const r = await (d as any).getStableRoster(PA, 'Asia/Shanghai');
    expect(r.map((i: any) => i.id).sort()).toEqual([1, 2]);
  });

  test('NEVER SHRINKS within TTL — fresh=[2 items], cached=[30 items] returns 30', async () => {
    // Seed with a 4-item roster
    const seed = makeDest([{id: 1}, {id: 2}, {id: 3}, {id: 4}]);
    await (seed as any).getStableRoster(PB, 'Asia/Shanghai');
    // Now simulate the API returning only 1 of those (overnight prune)
    const pruned = makeDest([{id: 1, itemName: 'pruned'}]);
    const r = await (pruned as any).getStableRoster(PB, 'Asia/Shanghai');
    expect(r.map((i: any) => i.id).sort()).toEqual([1, 2, 3, 4]);
  });

  test('GROWS — fresh adds new id not in cache, surface immediately', async () => {
    const seed = makeDest([{id: 10}, {id: 11}]);
    await (seed as any).getStableRoster(PC, 'Asia/Shanghai');
    const grown = makeDest([{id: 10}, {id: 11}, {id: 12, itemName: 'new ride'}]);
    const r = await (grown as any).getStableRoster(PC, 'Asia/Shanghai');
    expect(r.map((i: any) => i.id).sort()).toEqual([10, 11, 12]);
    // Confirm the new entry is the fresh one (with itemName).
    expect(r.find((i: any) => i.id === 12)?.itemName).toBe('new ride');
  });

  test('FRESH OVERWRITES CACHED on matching id (name/coord updates surface)', async () => {
    const seed = makeDest([{id: 20, itemName: 'Old Name', waitTime: 0}]);
    await (seed as any).getStableRoster(PD, 'Asia/Shanghai');
    const renamed = makeDest([{id: 20, itemName: 'New Name', waitTime: 5}]);
    const r = await (renamed as any).getStableRoster(PD, 'Asia/Shanghai');
    expect(r).toHaveLength(1);
    expect(r[0].itemName).toBe('New Name');
    expect(r[0].waitTime).toBe(5);
  });

  test('EMPTY FRESH preserves cache — handles closed-today parks', async () => {
    const seed = makeDest([{id: 30}, {id: 31}, {id: 32}]);
    await (seed as any).getStableRoster(PE, 'Asia/Shanghai');
    // The API answers a park closed for the day with an empty list
    const dropped = makeDest([]);
    const r = await (dropped as any).getStableRoster(PE, 'Asia/Shanghai');
    expect(r.map((i: any) => i.id).sort()).toEqual([30, 31, 32]);
  });
});


describe('Fantawild.buildEntityList walk-through classification', () => {
  // Sanitised from the live Glorious Orient Jining (parkId 87) roster.
  const JINING = 87;
  const roster = [
    {parkId: JINING, id: 2016, itemName: '南洋诡校（增值体验）', waitTime: 0, itemOpened: true, statusStr: null,
      showTimeList: ['09:30-21:00'], featureList: ['刺激', '惊吓', '真人表演'], latitude: 35.33, longitude: 116.69},
    {parkId: JINING, id: 1714, itemName: '圆明园【盛世遗韵】', waitTime: 0, itemOpened: true, statusStr: null,
      showTimeList: ['11:30', '14:30', '17:00'], featureList: ['必玩', '真人表演', '观赏']},
    {parkId: JINING, id: 2295, itemName: '沪上风云', waitTime: 0, itemOpened: true, statusStr: null,
      showTimeList: ['18:00'], featureList: ['必玩', '真人表演', '观赏']},
    {parkId: JINING, id: 2015, itemName: '真人CS（增值体验）', waitTime: 0, itemOpened: true, statusStr: null,
      showTimeList: ['09:30-21:00'], featureList: ['刺激', '人偶互动']},
  ];

  async function entities() {
    const {Fantawild} = await import('../fantawild.js');
    const d = new Fantawild({config: {
      baseUrl: 'https://image.fangte.com',
      apiBaseUrl: 'https://leyou.fangte.com',
    }});
    (d as any).getStableRoster = async (parkId: number) => (parkId === JINING ? roster : []);
    return await (d as any).buildEntityList() as any[];
  }

  test('the haunted school is an ATTRACTION under its existing id', async () => {
    const e = (await entities()).find(x => x.id === 'fantawild_attraction_87_2016');
    expect(e).toMatchObject({
      id: 'fantawild_attraction_87_2016',
      name: '南洋诡校（增值体验）',
      entityType: 'ATTRACTION',
      attractionType: 'RIDE',
      parkId: 'fantawild_park_87',
    });
  });

  test('scheduled live performances stay SHOW', async () => {
    const all = await entities();
    for (const id of ['fantawild_attraction_87_1714', 'fantawild_attraction_87_2295']) {
      const e = all.find(x => x.id === id);
      expect(e.entityType).toBe('SHOW');
      expect(e.attractionType).toBeUndefined();
    }
  });

  test('ids are unchanged and nothing is dropped', async () => {
    const ids = (await entities()).filter(x => x.parkId === 'fantawild_park_87').map(x => x.id).sort();
    expect(ids).toEqual([
      'fantawild_attraction_87_1714',
      'fantawild_attraction_87_2015',
      'fantawild_attraction_87_2016',
      'fantawild_attraction_87_2295',
    ]);
  });
});

describe('Fantawild.buildEntityList: types do not follow the day', () => {
  // The feed changes showTimeList's shape for the same item from day to day.
  // Real rows: 火烧赤壁 (Oriental Heritage Jingzhou, item 950) listed
  // `12:30-15:00` on 2026-12-20 and `12:30`, `14:30` on 2026-12-21; 熊出没剧场
  // (Fantawild Park Xuzhou, item 1455) discrete performances on one day and a
  // single all-day window on 2026-09-27; 转转杯, a teacup ride, one window.
  const chibi = {parkId: 63, id: 950, itemName: '火烧赤壁', waitTime: 0, itemOpened: true, statusStr: null,
    showTimeList: ['12:30', '14:30'], featureList: ['观赏'], heightStr: '适合所有身高'};
  const theatre = {parkId: 105, id: 1455, itemName: '熊出没剧场【熊大推荐】', waitTime: 0, itemOpened: true,
    statusStr: null, showTimeList: ['11:00', '13:00', '15:00', '17:00'], featureList: ['3D/4D', '观赏']};
  const teacups = {parkId: 105, id: 554, itemName: '转转杯【旋转游乐】', waitTime: 0, itemOpened: true,
    statusStr: null, showTimeList: ['09:30-20:40'], featureList: ['舒缓', '旋转', '亲子']};

  async function entities(rosters: Record<number, any[]>) {
    const {Fantawild} = await import('../fantawild.js');
    const d = new Fantawild({config: {baseUrl: 'https://image.fangte.com', apiBaseUrl: 'https://leyou.fangte.com'}});
    (d as any).getStableRoster = async (parkId: number) => rosters[parkId] ?? [];
    return await (d as any).buildEntityList() as any[];
  }

  const typeOf = (all: any[], id: string) => all.find(x => x.id === id)?.entityType;

  test('each item has one type on every day, with an empty cache before each run', async () => {
    const {CacheLib} = await import('../../../cache.js');
    const days = [
      {chibi: ['12:30', '14:30'], theatre: ['11:00', '13:00'], teacups: ['09:30-20:40']},
      {chibi: ['12:30-15:00'], theatre: ['11:00-20:00'], teacups: ['10:00', '11:00']},
      {chibi: [], theatre: [], teacups: []},
    ];
    const seen: Record<string, Set<string>> = {};
    for (const day of days) {
      CacheLib.clear({includePersistent: true});
      const all = await entities({
        63: [{...chibi, showTimeList: day.chibi}],
        105: [{...theatre, showTimeList: day.theatre}, {...teacups, showTimeList: day.teacups}],
      });
      for (const id of ['fantawild_attraction_63_950', 'fantawild_attraction_105_1455', 'fantawild_attraction_105_554']) {
        (seen[id] ??= new Set()).add(typeOf(all, id));
      }
    }
    expect(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, [...v]]))).toEqual({
      'fantawild_attraction_63_950': ['SHOW'],
      'fantawild_attraction_105_1455': ['SHOW'],
      'fantawild_attraction_105_554': ['ATTRACTION'],
    });
  });

  test('builds the entity list without writing any per-item type to the cache', async () => {
    const {CacheLib} = await import('../../../cache.js');
    CacheLib.clear({includePersistent: true});
    await entities({63: [chibi], 105: [theatre, teacups]});
    expect(CacheLib.keys().filter(k => /:type:v\d+:|:seenAsShow:/.test(k))).toEqual([]);
  });

  test('ids, names and the ride subtype are unchanged', async () => {
    const own = (await entities({63: [chibi], 105: [theatre, teacups]})).filter(x => x.id.startsWith('fantawild_attraction_'));
    expect(own.map(x => [x.id, x.name, x.entityType, x.attractionType]).sort()).toEqual([
      ['fantawild_attraction_105_1455', '熊出没剧场【熊大推荐】', 'SHOW', undefined],
      ['fantawild_attraction_105_554', '转转杯【旋转游乐】', 'ATTRACTION', 'RIDE'],
      ['fantawild_attraction_63_950', '火烧赤壁', 'SHOW', undefined],
    ]);
  });
});

describe('stripFantawildOperatingNote', () => {
  // Names as the item list writes them, across the parks that carry notes.
  test.each([
    ['南岭雪境（受天气影响）', '南岭雪境'],
    ['火流星(受天气影响)', '火流星'],
    ['海盗船【受天气影响】', '海盗船'],
    ['唐古拉雪山（开放受天气影响）', '唐古拉雪山'],
    // The feed cuts some notes short, closing bracket and all.
    ['熊熊大转盘（受天气影响', '熊熊大转盘'],
    ['丛林飞龙（7°以上）', '丛林飞龙'],
    ['骠国乐（需云排队）', '骠国乐'],
    ['屈原（需云排队取号）', '屈原'],
    ['纵横华夏（提前入场座满即止）', '纵横华夏'],
    ['童话传说剧场（提前入场座满即止', '童话传说剧场'],
    ['飞上蓝天（座满截止）', '飞上蓝天'],
    ['生命之光【请提前入场】', '生命之光'],
    ['大风歌【需提前入场】', '大风歌'],
    ['暗黑地宫（凭手环体验）', '暗黑地宫'],
    ['天河之恋（单层接待）', '天河之恋'],
    ['旋风飞椅（项目维护，暂停开放）', '旋风飞椅'],
    ['龙谷漂流（季节性营业）', '龙谷漂流'],
    ['海盗船（受天气影响） ', '海盗船'],
    // Cold-weather notes, December 2026: Adventure Zhengzhou and Glorious Orient Ningbo.
    ['转转杯【受低温影响】', '转转杯'],
    ['UFO【受低温影响】', 'UFO'],
    ['旋转小蜜蜂-受低温影响', '旋转小蜜蜂'],
    ['唐古拉雪山 - 受低温影响', '唐古拉雪山'],
    ['火线追击（达5℃开放）', '火线追击'],
    ['空中赛车（达8℃开放）', '空中赛车'],
  ])('%s -> %s', (input, expected) => {
    expect(stripFantawildOperatingNote(input)).toBe(expected);
  });

  // Brackets that say what the ride is, or label it the same way every day.
  test.each([
    '南洋蛊墓（鬼屋）',
    '极速飞车（三环过山车）',
    '南洋诡校（增值体验）',
    '星际战车（核心项目）',
    '神兽部落【无动力】',
    '海盗船【刺激惊险】',
    '龙谷漂流【水上冒险】',
    '水战营（全新升级）',
    '罗姹海市（付费）',
    '旋转小花杯(宠物友好)',
    '过山车[过山车]',
    '魔法城堡',
    'Magic Castle',
    // A dash that is part of the name, and a leading label, are not notes.
    '飞越极限-飞越中华',
    'X-战车',
    '【唯美浪漫】梁祝',
  ])('%s is kept whole', name => {
    expect(stripFantawildOperatingNote(name)).toBe(name);
  });

  test('a note in the middle of a name is left alone', () => {
    expect(stripFantawildOperatingNote('（受天气影响）南岭雪境')).toBe('（受天气影响）南岭雪境');
  });

  test('a name that is only a note is kept rather than emptied', () => {
    expect(stripFantawildOperatingNote('（受天气影响）')).toBe('（受天气影响）');
  });
});

describe('Fantawild.buildEntityList operating notes', () => {
  // Sanitised from the live ASEAN Heritage Nanning (parkId 79) and
  // Oriental Heritage Ningbo (parkId 53) rosters.
  const NANNING = 79;
  const NINGBO = 53;
  const rosters: Record<number, FantawildItem[]> = {
    [NANNING]: [
      {parkId: NANNING, id: 2346, itemName: '南岭雪境（受天气影响）', waitTime: 0, itemOpened: true, statusStr: null,
        showTimeList: ['09:30-17:30'], featureList: ['刺激']},
      {parkId: NANNING, id: 1566, itemName: '南洋蛊墓（鬼屋）', waitTime: 0, itemOpened: true, statusStr: null,
        showTimeList: ['09:30-17:30'], featureList: ['惊吓']},
    ],
    [NINGBO]: [
      {parkId: NINGBO, id: 496, itemName: '纵横华夏（提前入场座满即止）', waitTime: 0, itemOpened: true, statusStr: null,
        showTimeList: ['10:00-10:20', '14:00-14:20'], featureList: []},
    ],
  };

  async function entities() {
    const {Fantawild} = await import('../fantawild.js');
    const d = new Fantawild({config: {
      baseUrl: 'https://image.fangte.com',
      apiBaseUrl: 'https://leyou.fangte.com',
    }});
    (d as any).getStableRoster = async (parkId: number) => rosters[parkId] ?? [];
    return await (d as any).buildEntityList() as any[];
  }

  test('the weather note is not part of the published name', async () => {
    const e = (await entities()).find(x => x.id === 'fantawild_attraction_79_2346');
    expect(e).toMatchObject({name: '南岭雪境', entityType: 'ATTRACTION'});
  });

  test('a bracket that is part of the name is published as it is', async () => {
    const e = (await entities()).find(x => x.id === 'fantawild_attraction_79_1566');
    expect(e.name).toBe('南洋蛊墓（鬼屋）');
  });

  test('a seated show keeps its SHOW type when its seating note is stripped', async () => {
    const e = (await entities()).find(x => x.id === 'fantawild_attraction_53_496');
    expect(e).toMatchObject({name: '纵横华夏', entityType: 'SHOW'});
  });
});
