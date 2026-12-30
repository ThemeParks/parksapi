/**
 * FANTAWILD_SHOW_ITEMS can only be complete for the parks whose feed was
 * sampled to build it. Four parks (Adventure Tai'an 17, Glorious Orient
 * Ganzhou 77, Glorious Orient Huai'an 85 and Boonie Bears Park Huai'an 95)
 * were left out of the first sample, so their film theatres and dome cinemas
 * published as ATTRACTION. The rows below are real feed rows for those items
 * on sampled dates in 2026, trimmed to the fields the type reads.
 */
import {describe, expect, test} from 'vitest';
import {FANTAWILD_PARKS, fantawildEntityType, type FantawildItem} from '../fantawild.js';
import {FANTAWILD_SHOW_ITEMS, FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS} from '../showItems.js';

const row = (o: Partial<FantawildItem>): FantawildItem => ({
  parkId: 0, id: 0, itemName: '', waitTime: 0, itemOpened: true,
  statusStr: null, showTimeList: [], featureList: [], heightStr: '适合所有身高', ...o,
});

/** Each day's showTimeList for one item, as the feed listed it. */
const days = (base: Partial<FantawildItem>, lists: string[][]) =>
  lists.map(showTimeList => row({...base, showTimeList}));

describe('film theatres in the four parks the first sample missed', () => {
  const shows: Record<string, FantawildItem[]> = {
    // Adventure Tai'an: the dome film and the 4D theatre, the same shows as
    // 生命之光 and 海螺湾 at every other Adventure park.
    '17:147 生命之光【震撼巨幕】': days({parkId: 17, id: 147, itemName: '生命之光【震撼巨幕】', featureList: ['电影/动画']}, [
      ['12:00', '14:30', '16:30'],  // 2026-06-15
      ['12:00', '16:00'],           // 2026-09-10
      ['11:30', '16:00'],           // 2026-11-10
    ]),
    '17:109 海螺湾【4D嘉年华】': days({parkId: 17, id: 109, itemName: '海螺湾【4D嘉年华】', featureList: ['亲子', '电影/动画', '3D/4D']}, [
      ['10:30', '13:30', '16:30'],  // 2026-06-15
      ['10:30', '13:30', '16:30'],  // 2026-11-10
    ]),
    // Glorious Orient Ganzhou.
    '77:1089 东方欲晓': days({parkId: 77, id: 1089, itemName: '东方欲晓', featureList: ['适合儿童', '观赏', '3D/4D']}, [
      ['11:30', '13:00', '14:50', '16:00'],  // 2026-03-15
      ['12:00'],                             // 2026-09-10
      ['11:30', '13:00', '15:00'],           // 2026-12-27
    ]),
    '77:2117 东方欲晓（生命之光）': days({parkId: 77, id: 2117, itemName: '东方欲晓（生命之光）', featureList: ['适合儿童', '观赏', '3D/4D']}, [
      ['13:20'],  // 2026-06-15
      ['12:00'],  // 2026-11-10
    ]),
    // 巾帼 is a show at Glorious Orient Ningbo (89:1142) too.
    '77:1085 巾帼': days({parkId: 77, id: 1085, itemName: '巾帼', featureList: ['适合儿童', '观赏', '科普']}, [
      ['11:30', '13:30', '15:00'],  // 2026-03-15
      ['14:00'],                    // 2026-12-22
    ]),
    // Glorious Orient Huai'an.
    '85:1314 东方欲晓【震撼巨幕】': days({parkId: 85, id: 1314, itemName: '东方欲晓【震撼巨幕】', featureList: ['观赏', '科普']}, [
      ['11:30'],                    // 2026-03-15
      ['12:00', '15:10', '18:40'],  // 2026-08-15
    ]),
    '85:1313 巾帼【巾帼英雄】': days({parkId: 85, id: 1313, itemName: '巾帼【巾帼英雄】', featureList: ['观赏', '科普']}, [
      ['12:30', '14:30', '18:00'],  // 2026-05-01
      [],                           // 2026-07-20, no times listed
    ]),
  };

  for (const [label, rows] of Object.entries(shows)) {
    test(`${label} is a SHOW on every sampled day`, () => {
      for (const item of rows) expect(fantawildEntityType(item)).toBe('SHOW');
    });
  }

  test('the spinning rides at Adventure Tai\'an stay ATTRACTIONs on a day of dispatch times', () => {
    // 转转杯 (teacups) and 旋转小蜜蜂 (a spinning bee ride) list a dispatch
    // time each hour on some days and one operating window on others.
    const rides = [
      ...days({parkId: 17, id: 554, itemName: '转转杯【旋转游乐】', featureList: ['舒缓', '旋转', '亲子']}, [
        ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '16:50'],  // 2026-11-10
        ['09:00-20:40'],                                                           // 2026-10-05
      ]),
      ...days({parkId: 17, id: 549, itemName: '旋转小蜜蜂【亲子专属】', featureList: ['舒缓', '旋转', '亲子']}, [
        ['10:30', '11:30', '12:30', '13:30', '14:30', '15:30', '16:30'],  // 2026-11-10
        ['09:00-20:30'],                                                  // 2026-10-05
      ]),
    ];
    for (const item of rides) expect(fantawildEntityType(item)).toBe('ATTRACTION');
  });

  test('the live show at Boonie Bears Park Huai\'an keeps its type', () => {
    const theatre = days({parkId: 95, id: 2078, itemName: '熊出没剧场', featureList: ['旋转', '真人表演']}, [
      ['14:00'],                           // 2026-01-15
      ['13:30', '14:30', '15:30', '16:10'],  // 2026-03-15
      [],                                  // a dark day
    ]);
    for (const item of theatre) expect(fantawildEntityType(item)).toBe('SHOW');
  });
});

describe('FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS', () => {
  test('covers every park the library collects', () => {
    // A park missing here was never sampled, so any film theatre or dome
    // cinema it runs publishes as an ATTRACTION. Sample its feed, add its
    // shows to FANTAWILD_SHOW_ITEMS, then add the park here.
    const sampled = new Set(FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS);
    const unsampled = FANTAWILD_PARKS.map(p => p.parkId).filter(id => !sampled.has(id));
    expect(unsampled).toEqual([]);
  });

  test('names only parks the library collects', () => {
    const known = new Set(FANTAWILD_PARKS.map(p => p.parkId));
    expect(FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS.filter(id => !known.has(id))).toEqual([]);
  });

  test('has no duplicates', () => {
    expect(new Set(FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS).size).toBe(FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS.length);
  });

  test('includes the park of every listed show', () => {
    const sampled = new Set(FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS);
    expect(FANTAWILD_SHOW_ITEMS.filter(([parkId]) => !sampled.has(parkId))).toEqual([]);
  });
});
