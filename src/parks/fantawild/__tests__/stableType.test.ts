/**
 * fantawildEntityType: an item's SHOW / ATTRACTION type is a function of the
 * fields that do not change from day to day, and nothing else.
 *
 * The rows below are real feed rows for one item on different dates in 2026:
 * same name, tags and height wording, a different showTimeList each day. The
 * type used to follow the day's showTimeList (and what a local cache happened
 * to remember), so these items flipped between SHOW and ATTRACTION.
 */
import {afterEach, describe, expect, test} from 'vitest';
import {FANTAWILD_CHAIN_SHOW_TITLES, fantawildEntityType, fantawildNameParts, isFantawildWaterPark, stripFantawildOperatingNote, type FantawildItem} from '../fantawild.js';
import {FANTAWILD_SHOW_ITEMS} from '../showItems.js';
import {FANTAWILD_PARKS} from '../fantawild.js';
import {CacheLib} from '../../../cache.js';

const row = (o: Partial<FantawildItem>): FantawildItem => ({
  parkId: 19, id: 1, itemName: 'Test', waitTime: 0, itemOpened: true,
  statusStr: null, showTimeList: [], featureList: [], heightStr: '适合所有身高', ...o,
});

/** Each day's showTimeList for one item, as the feed listed it. */
const days = (base: Partial<FantawildItem>, lists: string[][]) =>
  lists.map(showTimeList => row({...base, showTimeList}));

// 火烧赤壁, Oriental Heritage Jingzhou (63:950).
const chibi = days({parkId: 63, id: 950, itemName: '火烧赤壁', featureList: ['观赏']}, [
  ['12:30', '14:30'],              // 2026-12-21
  ['12:30-15:00'],                 // 2026-12-20
  ['11:00-17:00'],                 // 2026-12-24
  ['11:30-12:30', '15:00-17:00'],  // 2026-11-10
  ['12:30', '13:50-15:00'],        // 2026-06-15
  [],                              // a closed day
]);

// 牛郎织女, Oriental Heritage Taiyuan (73:1184). The last row the park listed
// before closing for the season (2026-11-15) is the mixed one.
const cowherd = days({parkId: 73, id: 1184, itemName: '牛郎织女', featureList: ['3D/4D', '观赏', '浪漫']}, [
  ['11:20', '13:20', '15:20', '16:40'],                                    // 2026-11-10
  ['10:30-12:30', '13:20', '15:20', '16:20', '17:20', '19:20', '20:10'],   // 2026-11-15
  ['10:30-20:10'],                                                         // 2026-11-14
  ['09:30-11:30', '13:20-17:20', '18:50-20:20'],                           // 2026-10-05
]);

describe('fantawildEntityType: the reported items', () => {
  test('火烧赤壁 is a SHOW on every day', () => {
    for (const item of chibi) expect(fantawildEntityType(item)).toBe('SHOW');
  });

  test('牛郎织女 at Taiyuan is a SHOW on every day', () => {
    for (const item of cowherd) expect(fantawildEntityType(item)).toBe('SHOW');
  });

  test('a status note or open flag does not change it', () => {
    expect(fantawildEntityType({...chibi[1], itemOpened: false, statusStr: '项目维护，暂停开放'})).toBe('SHOW');
  });
});

describe('Fantawild.classify keeps no memory', () => {
  afterEach(() => CacheLib.clear({includePersistent: true}));

  async function dest() {
    const {Fantawild} = await import('../fantawild.js');
    return new Fantawild({config: {baseUrl: 'https://image.fangte.com', apiBaseUrl: 'https://leyou.fangte.com'}});
  }

  test('the same row gives the same type with an empty cache, in any order', async () => {
    for (const rows of [chibi, cowherd]) {
      const seen = new Set<string>();
      for (const order of [rows, [...rows].reverse()]) {
        for (const item of order) {
          CacheLib.clear({includePersistent: true});
          seen.add((await dest() as any).classify(item.parkId, item));
        }
      }
      expect([...seen]).toEqual(['SHOW']);
    }
  });

  test('a ride that once listed start times is not remembered as a show', async () => {
    const d = await dest();
    // 丝路之旅, Adventure Jiayuguan (45:70): start times on one sampled day, a window on the rest.
    const base = {parkId: 45, id: 70, itemName: '丝路之旅', featureList: ['电影/动画', '科普']};
    expect((d as any).classify(45, row({...base, showTimeList: ['11:00', '12:00', '12:30', '13:30']}))).toBe('ATTRACTION');
    expect((d as any).classify(45, row({...base, showTimeList: ['09:00-19:30']}))).toBe('ATTRACTION');
  });
});

describe('fantawildEntityType: rules on stable fields', () => {
  test('a show word, parade tag or fireworks name is a SHOW', () => {
    expect(fantawildEntityType(row({itemName: '水秀表演', parkId: 33}))).toBe('SHOW');
    expect(fantawildEntityType(row({itemName: '熊出没剧场', heightStr: '适合1.2米或以上'}))).toBe('SHOW');
    expect(fantawildEntityType(row({itemName: '飞上蓝天（座满截止）'}))).toBe('SHOW');
    expect(fantawildEntityType(row({itemName: '花车', featureList: ['巡游'], heightStr: '适合1.2米或以上'}))).toBe('SHOW');
    expect(fantawildEntityType(row({itemName: '璀璨烟花'}))).toBe('SHOW');
    expect(fantawildEntityType(row({itemName: '梦幻焰火⭐⭐⭐'}))).toBe('SHOW');
  });

  test('a water park item is an ATTRACTION, timetable or stage tag or not', () => {
    // 飓风湾 (wave pool): discrete session times, and at some parks the live-performance tag.
    const wave = {itemName: '飓风湾', featureList: ['亲子', '刺激', '真人表演'], showTimeList: ['11:00', '14:00', '16:00']};
    expect(fantawildEntityType(row({...wave, parkId: 117}))).toBe('ATTRACTION');
    expect(fantawildEntityType(row({...wave, parkId: 137, featureList: ['刺激', '亲子', '浪漫']}))).toBe('ATTRACTION');
  });

  test('"Water World" is a water park', () => {
    expect(isFantawildWaterPark(137)).toBe(true);   // Fantawild Water World Ziyang
    expect(isFantawildWaterPark(33)).toBe(true);    // Fantawild Water Park Wuhu
    expect(isFantawildWaterPark(129)).toBe(false);  // Fantawild Glory of Kungfu Ziyang
  });

  test('a boat-ride tag is an ATTRACTION', () => {
    expect(fantawildEntityType(row({featureList: ['\t漂流'], showTimeList: ['10:00', '11:00']}))).toBe('ATTRACTION');
  });

  test('a live-performance tag is a SHOW on any day, height limit or not', () => {
    const stunt = {itemName: '决战金山寺', featureList: ['VR/AR', '水花四溅', '真人表演'], heightStr: '适合1.0米或以上'};
    for (const showTimeList of [[], ['11:00-20:30'], ['11:00', '15:00']]) {
      expect(fantawildEntityType(row({...stunt, showTimeList}))).toBe('SHOW');
    }
  });

  test('a scare maze with live actors is an ATTRACTION', () => {
    // 蒲府, Adventure Zhengzhou: the 惊吓 (scare) tag beside the live-actor tag.
    expect(fantawildEntityType(row({parkId: 27, id: 2316, itemName: '蒲府', showTimeList: ['15:30-20:40'],
      featureList: ['刺激', '惊吓', '真人表演']}))).toBe('ATTRACTION');
  });

  test('a haunted house by tag or name is an ATTRACTION beside a live-actor tag', () => {
    expect(fantawildEntityType(row({itemName: '古堡惊魂', featureList: ['刺激', '鬼屋', '真人表演']}))).toBe('ATTRACTION');
    expect(fantawildEntityType(row({itemName: '新倩女幽魂（鬼屋）', featureList: ['刺激', '真人表演']}))).toBe('ATTRACTION');
    expect(fantawildEntityType(row({itemName: '生化研究所（尖叫屋）', featureList: ['真人表演']}))).toBe('ATTRACTION');
  });

  test('a height limit is an ATTRACTION, dispatch times or not', () => {
    expect(fantawildEntityType(row({showTimeList: ['10:00', '11:00'], heightStr: '适合1.2米或以上'}))).toBe('ATTRACTION');
  });

  test('anything else is an ATTRACTION, whatever its times', () => {
    for (const showTimeList of [[], ['09:30-21:00'], ['14:00', '15:30'], ['10:00-12:00', '13:00']]) {
      expect(fantawildEntityType(row({id: 424242, showTimeList}))).toBe('ATTRACTION');
    }
  });
});

describe('fantawildEntityType: real rows from the parks', () => {
  test('a theatre name is a SHOW on an all-day-window day and a dark day', () => {
    const theatre = row({parkId: 105, id: 1455, itemName: '熊出没剧场【熊大推荐】', showTimeList: ['11:00-20:00']});
    expect(fantawildEntityType(theatre)).toBe('SHOW');
    expect(fantawildEntityType({...theatre, showTimeList: []})).toBe('SHOW');
  });

  test('a seated show that closes entry when full (座满截止) is a SHOW with no times', () => {
    expect(fantawildEntityType(row({parkId: 83, id: 1357, itemName: '海螺湾（座满截止）',
      featureList: ['亲子', '3D/4D']}))).toBe('SHOW');
  });

  test('every seat-note show is a SHOW by its raw name and by its published name', () => {
    // All eight items the parks list with a 座满 note, December 2026. The type
    // reads the raw name; the published name drops the note. Both must agree.
    const seatNote = [
      row({parkId: 53, id: 1063, itemName: '千古蝶恋（提前入场座满即止）', featureList: ['真人表演', '观赏']}),
      row({parkId: 53, id: 496, itemName: '纵横华夏（提前入场座满即止）', featureList: ['舒缓']}),
      row({parkId: 53, id: 491, itemName: '天河之恋（提前入场座满即止）', featureList: ['VR/AR', '观赏', '浪漫']}),
      row({parkId: 53, id: 1064, itemName: '长城绝恋（提前入场座满即止）', featureList: ['真人表演']}),
      row({parkId: 83, id: 1365, itemName: '飞上蓝天（座满截止）', featureList: ['真人表演', '观赏']}),
      row({parkId: 83, id: 1357, itemName: '海螺湾（座满截止）', featureList: ['亲子', '3D/4D', '电影/动画']}),
      row({parkId: 83, id: 1354, itemName: '生命之光（座满截止）', featureList: ['亲子', '科普', '电影/动画']}),
      row({parkId: 83, id: 1351, itemName: '神话纪事（座满截止）', featureList: ['亲子']}),
    ];
    for (const item of seatNote) {
      const published = stripFantawildOperatingNote(item.itemName);
      expect(published).not.toContain('座满');
      expect(fantawildEntityType(item)).toBe('SHOW');
      expect(fantawildEntityType({...item, itemName: published})).toBe('SHOW');
    }
  });

  test('a 座满 show stays a SHOW if the note leaves its name', () => {
    expect(fantawildEntityType(row({parkId: 83, id: 1357, itemName: '海螺湾', featureList: ['亲子', '3D/4D']}))).toBe('SHOW');
    expect(fantawildEntityType(row({parkId: 53, id: 496, itemName: '纵横华夏', featureList: ['舒缓']}))).toBe('SHOW');
  });

  test('names that look like shows and are not stay ATTRACTIONs', () => {
    // 马戏 (circus) names rides here, and 4D轨道 is a dark ride.
    for (const itemName of ['马戏飞车', '龙王传说【4D轨道】']) {
      expect(fantawildEntityType(row({itemName, showTimeList: ['10:00', '11:00']}))).toBe('ATTRACTION');
    }
  });

  test('a film theatre closed for refurbishment stays a SHOW', () => {
    // 魅力戏曲, Oriental Heritage Changsha (61:1889): no settling name or tag, in FANTAWILD_SHOW_ITEMS.
    const open = row({parkId: 61, id: 1889, itemName: '魅力戏曲', showTimeList: ['10:30', '14:00'], featureList: ['亲子']});
    expect(fantawildEntityType(open)).toBe('SHOW');
    expect(fantawildEntityType({...open, showTimeList: [], statusStr: '项目升级，暂停开放'})).toBe('SHOW');
  });

  test('a wave pool on a timetable is an ATTRACTION', () => {
    // 乘风破浪, Water Park Tianjin: waves at fixed times.
    expect(fantawildEntityType(row({parkId: 93, id: 1128, itemName: '乘风破浪',
      showTimeList: ['11:30', '13:00', '14:30', '16:00', '18:00', '20:00'], featureList: ['刺激', '水花四溅']}))).toBe('ATTRACTION');
    // 飓风湾, Water Park Yichun: a wave pool with a stage, closed with no times.
    expect(fantawildEntityType(row({parkId: 121, id: 1678, itemName: '飓风湾', statusStr: '已闭园',
      featureList: ['刺激', '亲子', '真人表演'], heightStr: '适合1.2米或以上'}))).toBe('ATTRACTION');
  });

  test('a boat ride is an ATTRACTION on a day of discrete times', () => {
    // 缤纷华夏, Oriental Heritage Jingzhou: a boat ride through scenes.
    const boat = row({parkId: 63, id: 954, itemName: '缤纷华夏', featureList: ['亲子', '观赏', '漂流']});
    expect(fantawildEntityType({...boat, showTimeList: ['09:30-17:00']})).toBe('ATTRACTION');
    expect(fantawildEntityType({...boat, showTimeList: ['10:00', '11:00']})).toBe('ATTRACTION');
  });
});

describe('FANTAWILD_SHOW_ITEMS', () => {
  test('has no duplicates', () => {
    const keys = FANTAWILD_SHOW_ITEMS.map(([p, i]) => `${p}:${i}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test('lists no water-park item', () => {
    for (const [parkId] of FANTAWILD_SHOW_ITEMS) expect(isFantawildWaterPark(parkId)).toBe(false);
  });

  test('is keyed by park and item id, not by name', () => {
    // 火烧赤壁 is listed at Jingzhou; another item of the same name at the same park is not. (A chain
    // production such as 牛郎织女 is a show by its title wherever it runs: see the name rules below.)
    expect(fantawildEntityType(row({parkId: 63, id: 950, itemName: '火烧赤壁'}))).toBe('SHOW');
    expect(fantawildEntityType(row({parkId: 63, id: 99999, itemName: '火烧赤壁'}))).toBe('ATTRACTION');
  });

  test('the four added after review are SHOWs on any day', () => {
    // 牛郎织女, Silk Road Heritage Jiayuguan (55:855): a rotating film theatre.
    const cowherdJiayuguan = {parkId: 55, id: 855, itemName: '牛郎织女', featureList: ['旋转', '电影/动画', '观赏']};
    // Cinemas: 熊湾影城, Boonie Bears Park Huai'an (95:2077); 熊熊影院, Adventure Tai'an (17:1801);
    // 港湾影城, Boonie Bears Happy Harbor Ningbo (109:1794).
    const cinemas = [{parkId: 95, id: 2077, itemName: '熊湾影城'}, {parkId: 17, id: 1801, itemName: '熊熊影院'},
      {parkId: 109, id: 1794, itemName: '港湾影城'}];
    for (const base of [cowherdJiayuguan, ...cinemas]) {
      for (const item of days(base, [['10:00-17:00'], ['11:00', '14:00'], []])) {
        expect(fantawildEntityType(item)).toBe('SHOW');
      }
    }
  });
});

// Items no table entry lists: park 9999 is no park, item ids are made up.
const unlisted = (itemName: string, o: Partial<FantawildItem> = {}) => row({parkId: 9999, id: 1, itemName, ...o});

describe('fantawildEntityType: cinemas and chain productions by name', () => {
  test('a cinema or screen-theatre word makes an unlisted item a SHOW on any day', () => {
    for (const name of ['熊熊影院', '港湾影城', '生态巨幕', '【球幕影院】新片', '环幕飞行馆']) {
      for (const item of days({parkId: 9999, id: 1, itemName: name}, [['10:00-17:00'], ['11:00', '14:00'], []])) {
        expect(fantawildEntityType(item), name).toBe('SHOW');
      }
    }
  });

  test('a chain production is a SHOW at a park that has not been listed, in any of the parks\' name styles', () => {
    for (const name of ['生命之光', '生命之光-需提前入场', '生命之光【请提前入场】', '海螺湾（座满截止）', '【牛郎织女】-爱情神话',
      '【孟姜女】-长城绝恋', '东方欲晓（生命之光）', '【九州神韵】华夏五千年', '巾帼（核心项目）', '梨园游记⭐⭐⭐']) {
      expect(fantawildEntityType(unlisted(name)), name).toBe('SHOW');
    }
  });

  test('every chain title is a SHOW on its own', () => {
    for (const title of FANTAWILD_CHAIN_SHOW_TITLES) expect(fantawildEntityType(unlisted(title)), title).toBe('SHOW');
  });

  test('a title inside a longer word, 4D, and look-alike rides stay ATTRACTIONs', () => {
    for (const name of ['海螺湾过山车', '生命之光大冒险', '龙王传说【4D轨道】', '魔法城堡【4D轨道】', '飞越极限', '大闹水晶宫',
      '古宅魅影（鬼屋）', '维苏威火山-受天气影响']) {
      expect(fantawildEntityType(unlisted(name)), name).toBe('ATTRACTION');
    }
  });

  test('a water park\'s screen or production name is still an ATTRACTION', () => {
    const waterPark = FANTAWILD_PARKS.find(p => isFantawildWaterPark(p.parkId))!;
    for (const name of ['熊熊影院', '生命之光']) {
      expect(fantawildEntityType(row({parkId: waterPark.parkId, id: 1, itemName: name})), name).toBe('ATTRACTION');
    }
  });

  test('name parts split on every bracket style and dash, and keep notes as parts', () => {
    expect(fantawildNameParts('【牛郎织女】-爱情神话')).toEqual(['牛郎织女', '爱情神话']);
    expect(fantawildNameParts('生命之光（座满截止）')).toEqual(['生命之光', '座满截止']);
    expect(fantawildNameParts('东方欲晓[生命之光]')).toEqual(['东方欲晓', '生命之光']);
    expect(fantawildNameParts('九州神韵(核心项目）')).toEqual(['九州神韵', '核心项目']);
    expect(fantawildNameParts('海螺湾过山车')).toEqual(['海螺湾过山车']);
  });
});
