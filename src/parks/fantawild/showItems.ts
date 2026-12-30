/**
 * Fantawild items that are shows although nothing stable in their feed row
 * says so, as [parkId, item id].
 *
 * Most items settle from fields that do not change from day to day (see
 * fantawildEntityType): a show word in the name, a parade or live-performance
 * tag, a water park. These do not. They are the chain's film
 * theatres, dome cinemas, rotating theatres and fountain shows: no live-actor
 * tag, no height limit, a name with no show word. Their showTimeList is the
 * only hint, and it changes shape from day to day for the same item: discrete
 * start times one day (`12:30`, `14:30`), one operating window the next
 * (`12:30-15:00`), several windows or a mix after that. Reading the type from
 * it made these items flip between SHOW and ATTRACTION.
 *
 * So the type is recorded here, once, for the parks in
 * FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS and only those. Each entry was listed
 * with discrete start times on at least one of thirteen dates sampled across
 * 2026 (January to December), and was a SHOW where the shape settled it.
 * 熊湾影城 at Boonie Bears Park Yichun (a cinema) never listed discrete times
 * in the sample and is here as the cinema it is. Four more (江湖笑谈, two 孟姜女
 * legend shows and 帽妖传) were not in the feed on any sampled date; they are
 * here as the stage shows they are, so they keep that type if they return.
 *
 * The first sample left out four parks: Adventure Tai'an (17), Glorious
 * Orient Ganzhou (77), Glorious Orient Huai'an (85) and Boonie Bears Park
 * Huai'an (95). They were sampled later over the same thirteen dates and their
 * shows added on the same evidence. Rides there that list a dispatch time
 * each hour on some days (转转杯, 旋转小蜜蜂 at Tai'an) are not shows and are not
 * listed.
 *
 * Five more are shows today only through the note in their name, `座满截止`
 * or `座满即止` ("entry closes when the seats are full"). They are listed so
 * they stay shows if the parks drop the note or a name clean-up removes it.
 *
 * Four were left out of the first pass and added after review:
 * 牛郎织女 at Silk Road Heritage Jiayuguan (55:855), a rotating film theatre
 * (tags 旋转, 电影/动画, 观赏) that listed start times on one sampled date and
 * an operating window on every other, and is a show at every other park that
 * runs it; and two cinemas that listed one operating window on every sampled
 * date, 熊湾影城 at Boonie Bears Park Huai'an (95:2077), the same cinema that is
 * a show at Yichun (119:1652), 熊熊影院 at Adventure Tai'an (17:1801) and
 * 港湾影城 at Boonie Bears Happy Harbor Ningbo (109:1794).
 *
 * Not listed, and left as an attraction: 丝路之旅 (Adventure Jiayuguan, 45:70),
 * which listed start times on one sampled date and an operating window on
 * every other, too thin to call a show.
 *
 * A new item a park adds that is a show of this kind publishes as an
 * ATTRACTION until it is added here. A park the library starts collecting
 * has none of its shows here until its feed is sampled and the park is added
 * to FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS; a test fails until then.
 */
export const FANTAWILD_SHOW_ITEMS: ReadonlyArray<readonly [parkId: number, itemId: number]> = [
  [17, 109], // 海螺湾【4D嘉年华】
  [17, 147], // 生命之光【震撼巨幕】
  [17, 1801], // 熊熊影院
  [19, 45], // 盘丝洞
  [19, 47], // 生命之光
  [21, 161], // 生命之光
  [23, 207], // 生命之光-需提前入场
  [23, 209], // 海螺湾-需提前入场
  [23, 2314], // 欢乐音乐喷泉
  [25, 382], // 海螺湾
  [25, 387], // 生命之光
  [25, 705], // 熊熊乐园
  [27, 284], // 海螺湾
  [27, 290], // 生命之光
  [31, 127], // 生命之光
  [31, 1230], // 丛林的故事
  [39, 333], // 海螺湾
  [39, 334], // 蓝色地球
  [39, 337], // 大闹水晶宫
  [39, 350], // 东方神韵
  [39, 352], // 西游传说
  [43, 218], // 【震撼巨幕】九州神韵
  [43, 221], // 【经典国粹】梨园游记
  [43, 222], // 【球幕影院】牛郎织女
  [45, 72], // 生命之光
  [45, 73], // 海螺湾
  [47, 572], // 华夏五千年
  [47, 575], // 生命之光
  [47, 580], // 海螺湾
  [47, 581], // 电影科技大揭秘
  [47, 2313], // 江湖笑谈
  [49, 188], // 魅力戏曲
  [49, 189], // 大闹水晶宫
  [49, 193], // 九州神韵
  [49, 194], // 牛郎织女
  [51, 414], // 决战金山寺【水幕实景】
  [53, 491], // 天河之恋（提前入场座满即止）
  [53, 492], // 梨园游记
  [53, 496], // 纵横华夏（提前入场座满即止）
  [55, 850], // 九州神韵
  [55, 855], // 牛郎织女
  [57, 601], // 华夏五千年-需提前入场
  [57, 602], // 大闹天宫-需提前入场
  [61, 795], // 九州神韵
  [61, 806], // 牛郎织女
  [61, 1132], // 周易
  [61, 1134], // 孟姜女
  [61, 1889], // 魅力戏曲
  [63, 945], // 千古风华
  [63, 946], // 牛郎织女
  [63, 947], // 九州神韵
  [63, 950], // 火烧赤壁
  [67, 899], // 【九州神韵】华夏五千年
  [67, 900], // 【牛郎织女】-爱情神话
  [67, 904], // 【孟姜女】-长城绝恋
  [69, 1012], // 九州神韵
  [69, 1017], // 水漫金山
  [69, 2340], // 帽妖传
  [71, 624], // 牛郎织女
  [71, 626], // 梨园游记
  [71, 628], // 九州神韵
  [73, 1175], // 九州神韵
  [73, 1184], // 牛郎织女
  [77, 1085], // 巾帼
  [77, 1089], // 东方欲晓
  [77, 2117], // 东方欲晓（生命之光）
  [79, 714], // 塔銮盛典
  [79, 715], // 走进吴哥
  [79, 718], // 马尼拉马尼拉
  [81, 1267], // 熊出没之重返侏罗纪
  [81, 1268], // 生命之光
  [83, 1351], // 神话纪事（座满截止）
  [83, 1354], // 生命之光（座满截止）
  [83, 1357], // 海螺湾（座满截止）
  [85, 1313], // 巾帼【巾帼英雄】
  [85, 1314], // 东方欲晓【震撼巨幕】
  [89, 1139], // 生命之光（核心项目）
  [89, 1142], // 巾帼（核心项目）
  [95, 2077], // 熊湾影城
  [97, 1498], // 九州神韵
  [105, 1470], // 生命之光【请提前入场】
  [109, 1794], // 港湾影城
  [119, 1652], // 熊湾影城
  [129, 2234], // 重返侏罗纪
];

/**
 * The parks whose feed was sampled to build FANTAWILD_SHOW_ITEMS. The table
 * can only be complete for these. Every park in FANTAWILD_PARKS must be here;
 * a test fails when one is not, so a park added to the library without its
 * feed being sampled cannot publish its film theatres as attractions unseen.
 */
export const FANTAWILD_SHOW_ITEMS_SAMPLED_PARKS: ReadonlyArray<number> = [
  17, 19, 21, 23, 25, 27, 31, 33, 37, 39, 43, 45, 47, 49, 51, 53, 55, 57, 61,
  63, 67, 69, 71, 73, 75, 77, 79, 81, 83, 85, 87, 89, 93, 95, 97, 101, 105,
  109, 113, 115, 117, 119, 121, 127, 129, 131, 135, 137, 139,
];
