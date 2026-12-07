/**
 * fantawildTypeEvidence: the SHOW / ATTRACTION evidence that does not change
 * from day to day, and Fantawild.classify, which remembers it.
 *
 * Every row below is the shape of a real feed row from December 2026 (name,
 * tags, times, height wording), with the park it came from. Those rows flipped
 * between SHOW and ATTRACTION as their day's showTimeList changed shape.
 */
import {describe, expect, test} from 'vitest';
import {fantawildTypeEvidence, isFantawildShow, isFantawildWaterPark, type FantawildItem} from '../fantawild.js';

const row = (o: Partial<FantawildItem>): FantawildItem => ({
  parkId: 19, id: 1, itemName: 'Test', waitTime: 0, itemOpened: true,
  statusStr: null, showTimeList: [], featureList: [], heightStr: '适合所有身高', ...o,
});

describe('isFantawildWaterPark', () => {
  test('reads the configured park name', () => {
    expect(isFantawildWaterPark(33)).toBe(true);    // Fantawild Water Park Wuhu
    expect(isFantawildWaterPark(131)).toBe(true);   // Boonie Bears Water Park Linhai
    expect(isFantawildWaterPark(19)).toBe(false);   // Fantawild Dreamland Wuhu
    expect(isFantawildWaterPark(999_999)).toBe(false);
  });
});

describe('fantawildTypeEvidence: show names', () => {
  test('a performance name is a SHOW whatever its times', () => {
    // 水秀表演 ("water show"), Water Park Wuhu: four 10-minute sessions, read as a ride by shape.
    const waterShow = row({parkId: 33, id: 707, itemName: '水秀表演',
      showTimeList: ['10:15-10:25', '13:10-13:20', '15:45-15:55', '18:20-18:30'], featureList: ['水花四溅']});
    expect(isFantawildShow(waterShow)).toBe(false);
    expect(fantawildTypeEvidence(waterShow)).toBe('SHOW');
  });

  test('a theatre name is a SHOW, on an all-day-window day and a dark day', () => {
    const theatre = row({parkId: 105, id: 1455, itemName: '熊出没剧场【熊大推荐】', showTimeList: ['11:00-20:00']});
    expect(fantawildTypeEvidence(theatre)).toBe('SHOW');
    expect(fantawildTypeEvidence({...theatre, showTimeList: []})).toBe('SHOW');
  });

  test('a seated show that closes entry when full (座满截止) is a SHOW with no times', () => {
    // Glorious Orient Ganzhou, 2026-12: three of these, all closed for the day.
    expect(fantawildTypeEvidence(row({parkId: 83, id: 1357, itemName: '海螺湾（座满截止）',
      featureList: ['亲子', '3D/4D']}))).toBe('SHOW');
  });

  test('names that look like shows and are not stay unsettled', () => {
    // 马戏 (circus) names rides here; 4D轨道 is a dark ride; 戏曲 (opera) is a film exhibit at one park.
    for (const itemName of ['马戏飞车', '龙王传说【4D轨道】', '魅力戏曲']) {
      expect(fantawildTypeEvidence(row({itemName, showTimeList: ['09:00-17:30']}))).toBeNull();
    }
  });
});

describe('fantawildTypeEvidence: water parks', () => {
  test('a wave pool on a timetable is an ATTRACTION', () => {
    // 乘风破浪, Water Park Tianjin: a wave pool, waves at fixed times. Read by shape, a show.
    const wavePool = row({parkId: 93, id: 1128, itemName: '乘风破浪',
      showTimeList: ['11:30', '13:00', '14:30', '16:00', '18:00', '20:00'], featureList: ['刺激', '水花四溅']});
    expect(isFantawildShow(wavePool)).toBe(true);
    expect(fantawildTypeEvidence(wavePool)).toBe('ATTRACTION');
  });

  test('a wave pool with a stage (live-performance tag) is an ATTRACTION, open or closed', () => {
    // 飓风湾 ("Hurricane Bay"), Water Park Yichun: a wave pool with a stage. Closed, no times.
    const closed = row({parkId: 121, id: 1678, itemName: '飓风湾', statusStr: '已闭园',
      featureList: ['刺激', '亲子', '真人表演'], heightStr: '适合1.2米或以上'});
    expect(isFantawildShow(closed)).toBe(true);
    expect(fantawildTypeEvidence(closed)).toBe('ATTRACTION');
    // Yingtan's 飓风湾 lists its wave sessions as windows.
    expect(fantawildTypeEvidence(row({parkId: 117, id: 1598, itemName: '飓风湾', featureList: ['刺激', '亲子', '真人表演'],
      showTimeList: ['11:30-12:00', '13:00-13:30', '14:30-15:00']}))).toBe('ATTRACTION');
  });

  test('a show in a water park says so in its name', () => {
    expect(fantawildTypeEvidence(row({parkId: 33, itemName: '水秀表演', showTimeList: ['10:15-10:25']}))).toBe('SHOW');
  });
});

describe('fantawildTypeEvidence: boat rides', () => {
  test('a boat ride is an ATTRACTION even after a day of discrete times', () => {
    // 缤纷华夏, Oriental Heritage Jingzhou: a boat ride through scenes.
    const boat = row({parkId: 63, id: 954, itemName: '缤纷华夏', showTimeList: ['09:30-17:00'],
      featureList: ['亲子', '观赏', '漂流']});
    expect(fantawildTypeEvidence(boat)).toBe('ATTRACTION');
    expect(fantawildTypeEvidence({...boat, showTimeList: ['10:00', '11:00']})).toBe('ATTRACTION');
  });
});

describe('fantawildTypeEvidence: live performance', () => {
  // 水漫金山, Dreamland Qingdao: a live water stunt show with a splash-zone height limit.
  const stunt = row({parkId: 21, id: 163, itemName: '水漫金山',
    showTimeList: ['11:00', '12:00', '13:00'], featureList: ['真人表演', '电影/动画', '水花四溅'], heightStr: '适合1.0米或以上'});

  test('with session times it is a SHOW, height limit or not', () => {
    expect(fantawildTypeEvidence(stunt)).toBe('SHOW');
  });

  test('with no times or one all-day window nothing is settled, so the height limit cannot make it a ride', () => {
    expect(fantawildTypeEvidence({...stunt, showTimeList: []})).toBeNull();
    expect(fantawildTypeEvidence({...stunt, showTimeList: ['11:00-20:30']})).toBeNull();
  });

  test('a live-actor maze in one all-day window is never settled as a SHOW', () => {
    // 蒲府, Adventure Zhengzhou: a scare walk-through with actors.
    expect(fantawildTypeEvidence(row({parkId: 27, id: 2316, itemName: '蒲府', showTimeList: ['15:30-20:30'],
      featureList: ['刺激', '惊吓', '真人表演']}))).toBeNull();
  });
});

describe('fantawildTypeEvidence: the rest', () => {
  test('a height limit is an ATTRACTION', () => {
    expect(fantawildTypeEvidence(row({showTimeList: ['10:00', '11:00'], heightStr: '适合1.2米或以上'}))).toBe('ATTRACTION');
  });

  test('discrete start times are a SHOW', () => {
    expect(fantawildTypeEvidence(row({showTimeList: ['14:00', '15:30']}))).toBe('SHOW');
  });

  test('no times, one window, several windows or a mix settle nothing', () => {
    for (const showTimeList of [[], ['09:30-21:00'], ['10:00-10:20', '11:30-11:50'], ['10:00-12:00', '13:00']]) {
      expect(fantawildTypeEvidence(row({showTimeList}))).toBeNull();
    }
  });

  test('parade and fireworks still win', () => {
    expect(fantawildTypeEvidence(row({featureList: ['巡游'], heightStr: '适合1.2米或以上'}))).toBe('SHOW');
    expect(fantawildTypeEvidence(row({itemName: '烟花表演秀', showTimeList: ['19:30-20:00']}))).toBe('SHOW');
  });

  test('a tag with stray whitespace still counts', () => {
    expect(fantawildTypeEvidence(row({featureList: ['\t 漂流'], showTimeList: ['10:00', '11:00']}))).toBe('ATTRACTION');
  });
});

describe('Fantawild.classify over days', () => {
  async function dest() {
    const {Fantawild} = await import('../fantawild.js');
    return new Fantawild({config: {baseUrl: 'https://image.fangte.com', apiBaseUrl: 'https://leyou.fangte.com'}});
  }
  let nextPark = 9_200_000;

  test('a show that closes for refurbishment stays a SHOW', async () => {
    // 魅力戏曲, Oriental Heritage Changsha: no settling name, and closed with no times.
    const d = await dest();
    const park = ++nextPark;
    const open = row({parkId: park, id: 1889, itemName: '魅力戏曲', showTimeList: ['10:30', '14:00'], featureList: ['亲子']});
    const closed = {...open, showTimeList: [], statusStr: '项目升级，暂停开放'};
    expect((d as any).classify(park, open)).toBe('SHOW');
    expect((d as any).classify(park, closed)).toBe('SHOW');
  });

  test('a ride a past day read as a show is a ride from the first settling day on', async () => {
    const d = await dest();
    const park = ++nextPark;
    const looksLikeShow = row({parkId: park, id: 7, itemName: '某项目', showTimeList: ['10:00', '11:00']});
    const settled = {...looksLikeShow, featureList: ['漂流']};
    expect((d as any).classify(park, looksLikeShow)).toBe('SHOW');
    expect((d as any).classify(park, settled)).toBe('ATTRACTION');
    expect((d as any).classify(park, {...looksLikeShow, showTimeList: ['09:30-17:00']})).toBe('ATTRACTION');
  });

  test('with nothing remembered the day shape decides, as before', async () => {
    const d = await dest();
    const park = ++nextPark;
    expect((d as any).classify(park, row({parkId: park, id: 8, showTimeList: [], featureList: ['真人表演']}))).toBe('SHOW');
    expect((d as any).classify(park, row({parkId: park, id: 9, showTimeList: ['09:30-21:00']}))).toBe('ATTRACTION');
  });
});
