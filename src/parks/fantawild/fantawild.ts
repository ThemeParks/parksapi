/**
 * Fantawild (方特 / Fang Te) — single registered destination class that
 * emits one DESTINATION/PARK pair per real-world Fantawild park, plus
 * the chain's attractions and shows.
 *
 * The Fantawild chain operates ~50 parks across China under several brand
 * lines (Dreamland 梦幻王国, Oriental Heritage 东方神画, Adventure 欢乐世界,
 * Boonie Bears 熊出没, Water Park 水上乐园, etc.). All parks share a common
 * mobile app (`方特旅游`, package `com.hytch.ftthemepark`).
 *
 * Two backends, both anonymous-callable in practice (the app sends bearer +
 * HMAC headers, but neither is enforced server-side):
 *
 *   - Static CDN: `image.fangte.com`
 *       /UploadFiles/Launch/BusinessTime/{businessTimeVersion}/{parkId}.json
 *         Per-park daily opening hours, keyed by the small parkId.
 *
 *   - JSON API: `leyou.fangte.com`
 *       /project/api/ParkItem/GetItemBusinessList?parkId=…&selectedDate=…
 *         Full ride + show list with live `waitTime`, `itemOpened` flag,
 *         `statusStr` (e.g. `项目维护` = under maintenance), per-ride
 *         lat/lng, and `showTimeList` of operating-hours range or discrete
 *         show times.
 *
 * Pattern follows SixFlags: one `@destinationController` class that loops
 * the FANTAWILD_PARKS array inside getDestinations/buildEntityList/etc.
 */

import {Destination, type DestinationConstructor} from '../../destination.js';
import {http, type HTTPObj} from '../../http.js';
import {cache, CacheLib} from '../../cache.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {reusable} from '../../promiseReuse.js';
import type {Entity, LiveData, EntitySchedule, ScheduleEntry} from '@themeparks/typelib';
import {constructDateTime, formatInTimezone, formatDate} from '../../datetime.js';
import {FANTAWILD_SHOW_ITEMS} from './showItems.js';

// ── Curated park list ───────────────────────────────────────────────────────

/**
 * One Fantawild theme park.
 *
 * `hasLiveWaitTimes` is a per-park flag: when `true`, `buildLiveData`
 * surfaces the API's `waitTime` field as a STANDBY queue; when `false`,
 * we still emit OPERATING/CLOSED/REFURBISHMENT status but skip waitTime
 * entirely. This avoids fabricating `waitTime: 0` for parks that don't
 * actually broadcast live queue data — every ride at such a park would
 * otherwise report a permanent zero-minute queue.
 *
 * `hasLiveWaitTimes` was set from a single weekday-afternoon probe of
 * the live API (2026-06-21 ~15:00 China time). Parks that returned at
 * least one ride with `waitTime > 0` in that probe are marked true.
 * Flip new entries to true as evidence appears.
 */
export interface FantawildParkConfig {
  /** Numeric Fantawild parkId (from CityPark) — keyed in BusinessTime + API URLs. */
  parkId: number;
  /** English display name for the destination. Used for DESTINATION + PARK entities. */
  name: string;
  /** IANA timezone (almost always `Asia/Shanghai` for mainland China). */
  timezone: string;
  /** Park-level geographic centroid (lat/lng). */
  location: {latitude: number; longitude: number};
  /** Whether the live API broadcasts real waitTime values for this park. */
  hasLiveWaitTimes: boolean;
}

/**
 * Every Fantawild park this library exposes. Curated from CityPark master list
 * (50 parks across 30 cities, 49 of which return ride data). Excluded:
 * `Boonie Cubs 熊熊乐园` Shenzhen (parkId 133) — returns no items, app
 * placeholder for an unfinished sub-park. Names are English where Fantawild
 * provides one; otherwise translated from the Chinese brand line + city.
 *
 * Adding a park: append one entry. No new class file needed.
 *
 * `EXCLUDED_PARK_IDS` are CityPark entries we deliberately drop (currently
 * only parkId 133 — `Boonie Cubs 熊熊乐园` Shenzhen, an app placeholder
 * with 0 items and a (0,0) location).
 */
export const EXCLUDED_PARK_IDS: ReadonlySet<number> = new Set([133]);

export const FANTAWILD_PARKS: readonly FantawildParkConfig[] = [
  {parkId: 17,  name: "Fantawild Adventure Tai'an",                timezone: 'Asia/Shanghai', location: {latitude: 36.2387, longitude: 117.1933}, hasLiveWaitTimes: false},
  {parkId: 19,  name: 'Fantawild Dreamland Wuhu',                  timezone: 'Asia/Shanghai', location: {latitude: 31.3599, longitude: 118.4582}, hasLiveWaitTimes: false},
  {parkId: 21,  name: 'Fantawild Dreamland Qingdao',               timezone: 'Asia/Shanghai', location: {latitude: 36.2103, longitude: 120.2820}, hasLiveWaitTimes: true},
  {parkId: 23,  name: 'Fantawild Adventure Zhuzhou',               timezone: 'Asia/Shanghai', location: {latitude: 27.9900, longitude: 113.1932}, hasLiveWaitTimes: false},
  {parkId: 25,  name: 'Fantawild Adventure Shenyang',              timezone: 'Asia/Shanghai', location: {latitude: 41.9648, longitude: 123.4195}, hasLiveWaitTimes: true},
  {parkId: 27,  name: 'Fantawild Adventure Zhengzhou',             timezone: 'Asia/Shanghai', location: {latitude: 34.7666, longitude: 113.9324}, hasLiveWaitTimes: false},
  {parkId: 31,  name: 'Fantawild Dreamland Xiamen',                timezone: 'Asia/Shanghai', location: {latitude: 24.6799, longitude: 118.1737}, hasLiveWaitTimes: false},
  {parkId: 33,  name: 'Fantawild Water Park Wuhu',                 timezone: 'Asia/Shanghai', location: {latitude: 31.3594, longitude: 118.4618}, hasLiveWaitTimes: false},
  {parkId: 37,  name: 'Fantawild Water Park Zhengzhou',            timezone: 'Asia/Shanghai', location: {latitude: 34.7663, longitude: 113.9364}, hasLiveWaitTimes: false},
  {parkId: 39,  name: 'Fantawild Adventure Tianjin',               timezone: 'Asia/Shanghai', location: {latitude: 39.1555, longitude: 117.7395}, hasLiveWaitTimes: false},
  {parkId: 43,  name: 'Fantawild Oriental Heritage Jinan',         timezone: 'Asia/Shanghai', location: {latitude: 36.7065, longitude: 116.8781}, hasLiveWaitTimes: false},
  {parkId: 45,  name: 'Fantawild Adventure Jiayuguan',             timezone: 'Asia/Shanghai', location: {latitude: 39.7560, longitude:  98.3450}, hasLiveWaitTimes: false},
  {parkId: 47,  name: 'Fantawild Adventure Datong',                timezone: 'Asia/Shanghai', location: {latitude: 40.0599, longitude: 113.3676}, hasLiveWaitTimes: true},
  {parkId: 49,  name: 'Fantawild Oriental Heritage Wuhu',          timezone: 'Asia/Shanghai', location: {latitude: 31.3591, longitude: 118.4687}, hasLiveWaitTimes: false},
  {parkId: 51,  name: 'Fantawild Dreamland Zhengzhou',             timezone: 'Asia/Shanghai', location: {latitude: 34.7661, longitude: 113.9261}, hasLiveWaitTimes: false},
  {parkId: 53,  name: 'Fantawild Oriental Heritage Ningbo',        timezone: 'Asia/Shanghai', location: {latitude: 30.3199, longitude: 121.1824}, hasLiveWaitTimes: false},
  {parkId: 55,  name: 'Fantawild Silk Road Heritage Jiayuguan',    timezone: 'Asia/Shanghai', location: {latitude: 39.8030, longitude:  98.2454}, hasLiveWaitTimes: false},
  {parkId: 57,  name: 'Fantawild Dreamland Zhuzhou',               timezone: 'Asia/Shanghai', location: {latitude: 27.9844, longitude: 113.1917}, hasLiveWaitTimes: false},
  {parkId: 61,  name: 'Fantawild Oriental Heritage Changsha',      timezone: 'Asia/Shanghai', location: {latitude: 28.2021, longitude: 112.5932}, hasLiveWaitTimes: true},
  {parkId: 63,  name: 'Fantawild Oriental Heritage Jingzhou',      timezone: 'Asia/Shanghai', location: {latitude: 30.3901, longitude: 112.2400}, hasLiveWaitTimes: false},
  {parkId: 67,  name: 'Fantawild Glory of Kungfu Handan',          timezone: 'Asia/Shanghai', location: {latitude: 36.2856, longitude: 114.3927}, hasLiveWaitTimes: false},
  {parkId: 69,  name: 'Fantawild Oriental Heritage Mianyang',      timezone: 'Asia/Shanghai', location: {latitude: 31.7305, longitude: 104.7071}, hasLiveWaitTimes: false},
  {parkId: 71,  name: 'Fantawild Oriental Heritage Xiamen',        timezone: 'Asia/Shanghai', location: {latitude: 24.6801, longitude: 118.1722}, hasLiveWaitTimes: false},
  {parkId: 73,  name: 'Fantawild Oriental Heritage Taiyuan',       timezone: 'Asia/Shanghai', location: {latitude: 38.0467, longitude: 112.6505}, hasLiveWaitTimes: true},
  {parkId: 75,  name: 'Fantawild Water Park Xiamen',               timezone: 'Asia/Shanghai', location: {latitude: 24.6796, longitude: 118.1743}, hasLiveWaitTimes: false},
  {parkId: 77,  name: "Fantawild Glorious Orient Ganzhou",         timezone: 'Asia/Shanghai', location: {latitude: 25.9066, longitude: 114.9340}, hasLiveWaitTimes: true},
  {parkId: 79,  name: 'Fantawild ASEAN Heritage Nanning',          timezone: 'Asia/Shanghai', location: {latitude: 22.7638, longitude: 108.4160}, hasLiveWaitTimes: true},
  {parkId: 81,  name: 'Fantawild Dinosaur Kingdom Zigong',         timezone: 'Asia/Shanghai', location: {latitude: 29.4030, longitude: 104.8257}, hasLiveWaitTimes: false},
  {parkId: 83,  name: 'Fantawild FT Wild Land Taizhou',            timezone: 'Asia/Shanghai', location: {latitude: 28.5516, longitude: 121.5746}, hasLiveWaitTimes: false},
  {parkId: 85,  name: "Fantawild Glorious Orient Huai'an",         timezone: 'Asia/Shanghai', location: {latitude: 33.2680, longitude: 118.8390}, hasLiveWaitTimes: false},
  {parkId: 87,  name: 'Fantawild Glorious Orient Jining',          timezone: 'Asia/Shanghai', location: {latitude: 35.3352, longitude: 116.6941}, hasLiveWaitTimes: false},
  {parkId: 89,  name: 'Fantawild Glorious Orient Ningbo',          timezone: 'Asia/Shanghai', location: {latitude: 30.3258, longitude: 121.1794}, hasLiveWaitTimes: false},
  {parkId: 93,  name: 'Fantawild Water Park Tianjin',              timezone: 'Asia/Shanghai', location: {latitude: 39.1570, longitude: 117.7404}, hasLiveWaitTimes: false},
  {parkId: 95,  name: "Boonie Bears Park Huai'an",                 timezone: 'Asia/Shanghai', location: {latitude: 33.2763, longitude: 118.8404}, hasLiveWaitTimes: true},
  {parkId: 97,  name: 'Fantawild Oriental Heritage Yingtan',       timezone: 'Asia/Shanghai', location: {latitude: 28.2888, longitude: 117.0340}, hasLiveWaitTimes: false},
  {parkId: 101, name: 'Boonie Bears Adventure Park Linhai',        timezone: 'Asia/Shanghai', location: {latitude: 28.8602, longitude: 121.1950}, hasLiveWaitTimes: false},
  {parkId: 105, name: 'Fantawild Park Xuzhou',                     timezone: 'Asia/Shanghai', location: {latitude: 34.1480, longitude: 117.3605}, hasLiveWaitTimes: false},
  {parkId: 109, name: 'Boonie Bears Happy Harbor Ningbo',          timezone: 'Asia/Shanghai', location: {latitude: 30.3211, longitude: 121.1717}, hasLiveWaitTimes: false},
  {parkId: 113, name: 'Fantawild Water Park Taizhou',              timezone: 'Asia/Shanghai', location: {latitude: 28.5447, longitude: 121.5809}, hasLiveWaitTimes: false},
  {parkId: 115, name: 'Fantawild Water Park Xuzhou',               timezone: 'Asia/Shanghai', location: {latitude: 34.1488, longitude: 117.3568}, hasLiveWaitTimes: false},
  {parkId: 117, name: 'Fantawild Water Park Yingtan',              timezone: 'Asia/Shanghai', location: {latitude: 28.2872, longitude: 117.0302}, hasLiveWaitTimes: false},
  {parkId: 119, name: 'Boonie Bears Park Yichun',                  timezone: 'Asia/Shanghai', location: {latitude: 27.8186, longitude: 114.3378}, hasLiveWaitTimes: true},
  {parkId: 121, name: 'Fantawild Water Park Yichun',               timezone: 'Asia/Shanghai', location: {latitude: 27.8248, longitude: 114.3387}, hasLiveWaitTimes: false},
  {parkId: 127, name: 'Fantawild Glory of Kungfu Ziyang',          timezone: 'Asia/Shanghai', location: {latitude: 30.1904, longitude: 104.5763}, hasLiveWaitTimes: false},
  {parkId: 129, name: 'Fantawild FT Wild Land Xiaogan',            timezone: 'Asia/Shanghai', location: {latitude: 30.8198, longitude: 114.1074}, hasLiveWaitTimes: true},
  {parkId: 131, name: 'Boonie Bears Water Park Linhai',            timezone: 'Asia/Shanghai', location: {latitude: 28.8601, longitude: 121.1962}, hasLiveWaitTimes: false},
  {parkId: 135, name: 'Fantawild Water Park Ganzhou',              timezone: 'Asia/Shanghai', location: {latitude: 25.9100, longitude: 114.9334}, hasLiveWaitTimes: false},
  {parkId: 137, name: 'Fantawild Water World Ziyang',              timezone: 'Asia/Shanghai', location: {latitude: 30.1886, longitude: 104.5732}, hasLiveWaitTimes: false},
  {parkId: 139, name: 'Fantawild Water Park Xiaogan',              timezone: 'Asia/Shanghai', location: {latitude: 30.8182, longitude: 114.1067}, hasLiveWaitTimes: false},
] as const;

// ── API types ───────────────────────────────────────────────────────────────

export interface FantawildBusinessTimeEntry {
  /** "YYYY-MM-DD HH:MM:SS" wall-clock in the park timezone */
  currentDate: string;
  /** "HH:MM" — empty string when closed */
  startTime: string;
  /** "HH:MM" — empty string when closed */
  endTime: string;
  isNight: boolean;
  /**
   * Field name suggests "is the next day," but its exact semantics have not
   * been confirmed against a real cross-midnight fixture — every observed
   * entry has `isMorrow: false`. We detect midnight-crossing closing times
   * directly from the wall-clock values (close < open → roll) rather than
   * trusting this flag, which is strictly safer either way.
   */
  isMorrow: boolean;
  nightStartTime: string;
  nightEndTime: string;
  activated: boolean;
  statusTips: string;
  parkCloseDesc: string | null;
  closeRemarkUrl: string | null;
  remarkUrl: string | null;
  /** Last entry time, "HH:MM" or empty */
  stopIntoPark: string;
}

export interface FantawildBusinessTimeResponse {
  key: string;
  value: FantawildBusinessTimeEntry[];
  version?: string;
}

/** One ride/show entry from the `GetItemBusinessList` endpoint. */
export interface FantawildItem {
  parkId: number;
  /** Numeric id stable across days; used to derive entity IDs. */
  id: number;
  /** Display name. May contain trailing star-rating glyphs (⭐) that we strip. */
  itemName: string;
  /** Live wait time in minutes. 0 when the park is closed or there's no queue. */
  waitTime: number;
  /** Open/closed flag set by the app's data ops team. */
  itemOpened: boolean;
  /** Free-form status string (e.g. `项目维护，暂停开放` = "under maintenance"). */
  statusStr: string | null;
  longitude?: number;
  latitude?: number;
  /**
   * Mixed-purpose. For attractions, typically a single "HH:MM-HH:MM" range of
   * operating hours. For shows, often a list of discrete "HH:MM" start times.
   * Rides can list discrete dispatch times too, and the shape for one item
   * changes from day to day, so it is not read for the entity type (see
   * `fantawildEntityType`).
   */
  showTimeList?: string[];
  nextShowTimeList?: string[];
  /**
   * Height requirement as the park words it: `适合1.2米或以上` (at least),
   * `适合1.2米到2.0米` (range), `适合1.2米或以下` (at most), or `适合所有身高`
   * (all heights, which says nothing).
   */
  heightStr?: string;
  featureList?: string[];
  mainPic?: string;
  recommendType?: number;
  distanceStr?: string;
}

export interface FantawildItemListResponse {
  /** The items. Empty for a park closed for the day; missing when the API reports an error. */
  data?: FantawildItem[];
  /** 0 for a good answer. The API reports its own errors with HTTP 200 and a negative code here. */
  code?: number;
}

// ── Parsers ─────────────────────────────────────────────────────────────────

/**
 * Trailing star-rating glyphs Fantawild bakes into itemName (e.g. `孟姜女⭐⭐⭐⭐`).
 * Matches U+2B50 ⭐ with an optional U+FE0F variation selector after each.
 */
const STAR_RE = /(?:⭐️?)+\s*$/u;

/** Strip trailing star-rating glyphs from a Fantawild item name. */
export function stripFantawildStars(name: string): string {
  return name.replace(INVISIBLE_FILLER_RE, '').replace(STAR_RE, '').trim();
}

/**
 * Invisible characters that render as blank space and that `trim()` does not
 * remove. Fantawild Oriental Heritage Mianyang began appending U+3164 HANGUL
 * FILLER to item names in September 2026 ("飞天团子ㅤ"), renaming every one.
 * Also covers the other Hangul fillers, zero-width characters and the BOM.
 */
const INVISIBLE_FILLER_RE = /[\u115F\u1160\u3164\uFFA0\u200B-\u200D\u2060\uFEFF]/gu;

/**
 * Wording that marks a trailing bracket as an operating note rather than part
 * of the name. Park editors append these to an item's name and take them off
 * again as conditions change, so the name itself flips:
 *
 *  - weather: \u53D7\u5929\u6C14\u5F71\u54CD / \u5F00\u653E\u53D7\u5929\u6C14\u5F71\u54CD ("affected by weather"), 7\u00B0\u4EE5\u4E0A
 *    (runs only above 7 degrees), \u53D7\u4F4E\u6E29\u5F71\u54CD ("affected by low temperature"), \u8FBE5\u2103\u5F00\u653E
 *    ("opens at 5 \u2103"), and the other temperature words \u9AD8\u6E29 and \u6C14\u6E29;
 *  - closure and maintenance: \u7EF4\u62A4, \u68C0\u4FEE, \u7EF4\u4FEE, \u4FDD\u517B, \u6682\u505C, \u6682\u7F13, \u505C\u8FD0, \u505C\u4E1A,
 *    \u5173\u95ED, \u95ED\u56ED, \u95ED\u9986, \u5B63\u8282\u6027 (the same wording the feed puts in `statusStr`);
 *  - queue and entry instructions: \u4E91\u6392\u961F / \u53D6\u53F7 (virtual queue), \u63D0\u524D\u5165\u573A
 *    (enter early), \u5EA7\u6EE1 (entry closes when seats are full), \u51ED\u624B\u73AF (wristband
 *    holders only), \u5355\u5C42\u63A5\u5F85 (one floor in use).
 *
 * Brackets that describe the item or label it the same way every day are not
 * matched and stay in the name: \uFF08\u9B3C\u5C4B\uFF09 haunted house, \uFF08\u4E09\u73AF\u8FC7\u5C71\u8F66\uFF09 triple-loop
 * coaster, \u3010\u523A\u6FC0\u60CA\u9669\u3011, \uFF08\u6838\u5FC3\u9879\u76EE\uFF09, \uFF08\u589E\u503C\u4F53\u9A8C\uFF09, \uFF08\u4ED8\u8D39\uFF09, \uFF08\u5168\u65B0\u5347\u7EA7\uFF09.
 */
const OPERATING_NOTE_WORDS = /\u5929\u6C14|\u4F4E\u6E29|\u9AD8\u6E29|\u6C14\u6E29|\d+\s*[\u00B0\u2103]|\u7EF4\u62A4|\u68C0\u4FEE|\u7EF4\u4FEE|\u4FDD\u517B|\u6682\u505C|\u6682\u7F13|\u505C\u8FD0|\u505C\u4E1A|\u5173\u95ED|\u95ED\u56ED|\u95ED\u9986|\u5B63\u8282\u6027|\u4E91\u6392\u961F|\u53D6\u53F7|\u63D0\u524D\u5165\u573A|\u5EA7\u6EE1|\u51ED\u624B\u73AF|\u5355\u5C42\u63A5\u5F85/;

/**
 * One trailing bracket group in any of the feed's styles: full-width \uFF08\uFF09,
 * half-width (), \u3010\u3011 or [], mixed pairs like `(\u2026\uFF09`, and a missing closer, which
 * the feed produces when it cuts a name short (`\u718A\u718A\u5927\u8F6C\u76D8\uFF08\u53D7\u5929\u6C14\u5F71\u54CD`).
 */
/**
 * A trailing note set off by a dash instead of brackets (`\u65CB\u8F6C\u5C0F\u871C\u8702-\u53D7\u4F4E\u6E29\u5F71\u54CD`, Fantawild
 * Adventure Zhengzhou, December 2026). Only stripped when it holds operating-note wording, like a bracket.
 */
const TRAILING_DASH_NOTE_RE = /\s*[-\uFF0D\u2014\u2013]\s*([^-\uFF0D\u2014\u2013]+?)\s*$/u;

const TRAILING_BRACKET_RE = /\s*[\uFF08(\u3010[]([^\uFF08()\uFF09\u3010\u3011[\]]*)[\uFF09)\u3011\]]?\s*$/u;

/**
 * Strip a trailing operating note (see OPERATING_NOTE_WORDS) from an item
 * name: `\u5357\u5CAD\u96EA\u5883\uFF08\u53D7\u5929\u6C14\u5F71\u54CD\uFF09` becomes `\u5357\u5CAD\u96EA\u5883`. Any other bracket is kept.
 * A name that would be left empty is returned unchanged.
 */
export function stripFantawildOperatingNote(name: string): string {
  const m = TRAILING_BRACKET_RE.exec(name) ?? TRAILING_DASH_NOTE_RE.exec(name);
  if (!m || !OPERATING_NOTE_WORDS.test(m[1])) return name.trim();
  const rest = name.slice(0, m.index).trim();
  return rest || name.trim();
}

/**
 * True when the park itself labels an item a paid add-on SERVICE.
 *
 * The label is 增值服务 ("value-added service"), written into the item name in
 * whichever bracket style the editor used (`卡丁车【增值服务】`,
 * `冰雪城堡(增值服务）`, `冰雪世界[增值服务]`), sometimes with trailing tabs.
 * Dreamland Wuhu and Oriental Heritage Wuhu carried nine of them in 2026: a
 * boat dock, a go-kart track, a VR hall. The park lists them as services it
 * sells, not as rides, so they are not published.
 *
 * Only this label is matched. The feed's sibling labels (增值体验
 * "value-added experience", 付费 "paid", 商业项目 "commercial project") sit on
 * attractions with their own staff and queue, such as the scare maze 南洋诡校,
 * which is published as an attraction; none of them is matched here.
 */
export function isValueAddedService(itemName: string | null | undefined): boolean {
  return typeof itemName === 'string' && itemName.includes('增值服务');
}

/**
 * Fireworks shows: 烟花 and 焰火 both mean fireworks, and a fireworks display
 * is a show, so a name containing either makes the item a SHOW whatever its
 * tags. The rule is narrow on purpose: neither word occurs in the name of any
 * other item the parks list today, 烈焰神龙, 赤焰小摆锤 and 穿越火焰山 are rides
 * that contain neither, and 烟火 ("worldly life") is not matched.
 */
const FIREWORKS_NAME_RE = /烟花|焰火/;

/**
 * Words in an item name that make it a show: 表演 (performance), 演出
 * (performance), 剧 (theatre, play: 剧场, 剧院) and 座满 (from `座满截止`,
 * "entry closes when the seats are full", which only a seated theatre says).
 * Measured over the 1,601 items the parks listed in December 2026: every one
 * of them whose name has any of these is a show. Words that looked likely and
 * are not on the list: 戏 (马戏 circus is a ride theme here: 马戏飞车), 戏曲
 * (opera: one park's 魅力戏曲 is a film exhibit), 秀 and 4D (4D轨道 is a dark
 * ride). Cinema words are a rule of their own (CINEMA_NAME_RE).
 */
const SHOW_NAME_RE = /表演|演出|剧|座满/;

/**
 * Words in an item name that make it a cinema or a screen theatre, so a show:
 * 影院 and 影城 (cinema), 巨幕 (giant screen), 球幕 (dome screen) and 环幕
 * (surround screen). Measured over the 1,421 items the non-water parks listed
 * in December 2026, with four cinemas the parks had published as rides
 * corrected (FANTAWILD_SHOW_ITEMS): every item whose name has one of these is
 * a show. 4D is not one of them: 4D轨道 is a dark ride. Applied after the
 * water-park rule, so a water park's screen is not made a show by its name.
 */
const CINEMA_NAME_RE = /影院|影城|巨幕|球幕|环幕/;

/**
 * Productions the chain runs at many parks under the same title, each a
 * theatre show wherever it runs: film theatres (生命之光, 海螺湾), dome and
 * rotating theatres (九州神韵, 牛郎织女, 孟姜女, 华夏五千年) and stage shows
 * (梨园游记, 巾帼, 东方欲晓). Their stable fields say nothing, so before this
 * rule each needed its own FANTAWILD_SHOW_ITEMS entry, and a park that started
 * running one published it as a ride until the table was updated.
 *
 * A title is here when FANTAWILD_SHOW_ITEMS lists it at two or more parks and
 * no item at any park whose name holds it is a ride (December 2026, 1,421
 * items). Left out: 大闹水晶宫, a show at two parks but a ride-through dark ride
 * where it has been checked; 熊湾影城, a cinema that CINEMA_NAME_RE covers.
 *
 * Matched as a whole part of the name, not as a substring
 * (fantawildNameParts): `生命之光-需提前入场`, `【牛郎织女】-爱情神话` and
 * `东方欲晓（生命之光）` match; a ride named `海螺湾过山车` would not.
 */
export const FANTAWILD_CHAIN_SHOW_TITLES: ReadonlySet<string> = new Set([
  '东方欲晓', '九州神韵', '华夏五千年', '孟姜女', '巾帼', '梨园游记', '海螺湾', '牛郎织女', '生命之光',
]);

/**
 * The parts of an item name between its brackets and dashes, in any of the
 * feed's bracket styles: `【牛郎织女】-爱情神话` gives 牛郎织女 and 爱情神话,
 * `生命之光（座满截止）` gives 生命之光 and 座满截止.
 */
export function fantawildNameParts(name: string): string[] {
  return name.split(/[（()）【】[\]\-—－]+/u).map(p => p.trim()).filter(p => p.length > 0);
}

/** True when a part of the name is a title in FANTAWILD_CHAIN_SHOW_TITLES. */
function isChainShowTitle(name: string): boolean {
  return fantawildNameParts(name).some(part => FANTAWILD_CHAIN_SHOW_TITLES.has(part));
}

/** Feature tag for a parade. */
const PARADE_TAG = '巡游';

/** Feature tag for a live performance (stunt show, theatre with actors). */
const LIVE_PERFORMANCE_TAG = '真人表演';

/**
 * A scare attraction: the 惊吓 ("fright") or 鬼屋 ("haunted house") tag, or
 * 鬼屋 / 尖叫屋 ("haunted house", "scream house") in the name, as the parks
 * label their Halloween mazes (`新倩女幽魂（鬼屋）`, `生化研究所（尖叫屋）`).
 * Beside the live-performance tag it marks a walk-through with live actors, a
 * scare maze such as 南洋诡校 or 蒲府, not a performance.
 */
function isScareAttraction(features: readonly string[], name: string): boolean {
  return features.includes('惊吓') || features.includes('鬼屋') || /鬼屋|尖叫屋/.test(name);
}

/** Feature tag for a boat ride or river float (漂流). No item with it is a show. */
const BOAT_RIDE_TAG = '漂流';

/**
 * A Fantawild water park, by its configured name ("Fantawild Water Park Wuhu",
 * "Fantawild Water World Ziyang").
 */
export function isFantawildWaterPark(parkId: number): boolean {
  return FANTAWILD_PARKS.some(p => p.parkId === parkId && /Water (?:Park|World)/.test(p.name));
}

export type FantawildType = 'SHOW' | 'ATTRACTION';

const SHOW_ITEM_KEYS: ReadonlySet<string> = new Set(FANTAWILD_SHOW_ITEMS.map(([p, i]) => `${p}:${i}`));

/**
 * SHOW or ATTRACTION for one item, from fields that do not change from day to
 * day: the park, the item id, the name, the feature tags and the height
 * wording. Nothing else is read. The name is the feed's own (star glyphs
 * removed), not the published one with its operating note stripped
 * (stripFantawildOperatingNote), so a seat note such as `座满截止` still counts;
 * the shows that depend on it are also in FANTAWILD_SHOW_ITEMS, so both names
 * give the same type. The showTimeList, the open flag and the
 * status note change through the season for the same item, and a type read
 * from them flipped back and forth: a theatre lists discrete performances one
 * day (`12:30`, `14:30`) and one operating window the next (`12:30-15:00`), and
 * a show closed for the season lists nothing at all. Rides list dispatch times
 * that look exactly like show times, and a water park lists wave-pool sessions
 * the same way.
 *
 * In order:
 *  - a parade tag, a fireworks name or a show word in the name: SHOW.
 *  - an item in a water park: ATTRACTION. Water parks run wave pools and
 *    floats on a timetable, and a wave pool with a stage carries the
 *    live-performance tag. A show there says so in its name (水秀表演,
 *    "water show").
 *  - listed in FANTAWILD_SHOW_ITEMS: SHOW (film theatres and the like, whose
 *    stable fields say nothing).
 *  - a cinema word in the name (CINEMA_NAME_RE) or a chain production's title
 *    as a part of it (FANTAWILD_CHAIN_SHOW_TITLES): SHOW. These cover most of
 *    the table, and a park that adds one of them gets the right type before
 *    anyone lists it.
 *  - a boat-ride tag: ATTRACTION.
 *  - a live-performance tag: SHOW, unless the item is a scare attraction (a
 *    scare maze with live actors), which is an ATTRACTION. A live show beside
 *    a splash zone can carry a height limit (`适合1.0米或以上`) and is still a
 *    show.
 *  - anything else: ATTRACTION. That takes in every ride with a height limit,
 *    whatever times it lists.
 */
export function fantawildEntityType(item: FantawildItem, parkId: number = item.parkId): FantawildType {
  const features = (item.featureList ?? []).map(f => f.trim());
  const name = stripFantawildStars(item.itemName ?? '');
  if (features.includes(PARADE_TAG) || FIREWORKS_NAME_RE.test(name) || SHOW_NAME_RE.test(name)) return 'SHOW';
  if (isFantawildWaterPark(parkId)) return 'ATTRACTION';
  if (SHOW_ITEM_KEYS.has(`${parkId}:${item.id}`)) return 'SHOW';
  if (CINEMA_NAME_RE.test(name) || isChainShowTitle(name)) return 'SHOW';
  if (features.includes(BOAT_RIDE_TAG)) return 'ATTRACTION';
  if (features.includes(LIVE_PERFORMANCE_TAG)) return isScareAttraction(features, name) ? 'ATTRACTION' : 'SHOW';
  return 'ATTRACTION';
}


/**
 * Parse "HH:MM" to minutes-from-midnight. Returns NaN if malformed.
 *
 * Strict hour range 0-23 — `24:30` would slip past a `>24` check, then
 * `constructDateTime` would emit NaN-of-Date and produce garbage. Use
 * `00:00` next-day instead if you need the end-of-day boundary.
 */
function hhmmToMinutes(t: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t);
  if (!m) return NaN;
  const h = Number(m[1]); const min = Number(m[2]);
  if (h > 23 || min > 59) return NaN;
  return h * 60 + min;
}

/** Time string is parseable as "HH:MM". Avoids feeding garbage to constructDateTime. */
function isValidHHMM(t: string): boolean {
  return Number.isFinite(hhmmToMinutes(t));
}

/**
 * If a window's closing time is at or before its opening time, the window
 * crosses midnight — return tomorrow's date for use as the close date. Else
 * return the same date. Times are wall-clock "HH:MM" in the park's timezone.
 *
 * Mirrors the post-midnight fix Europa-Park needed for Sommernächte (PR #224).
 * We don't trust the upstream `isMorrow` flag — its semantics aren't pinned
 * down by a real fixture — but wall-clock ordering is unambiguous.
 */
function closeDateAcrossMidnight(date: string, openTime: string, closeTime: string): string {
  const opens = hhmmToMinutes(openTime);
  const closes = hhmmToMinutes(closeTime);
  if (!Number.isFinite(opens) || !Number.isFinite(closes)) return date;
  // `closes > opens` would leave the equality case (e.g. 09:00-09:00) folded
  // into a zero-length same-day window. Equal times are read as a 24-hour
  // window instead, so they also roll to the next day.
  if (closes > opens) return date;
  // YYYY-MM-DD → next day. Date.UTC handles month/year rollover correctly.
  const [y, m, d] = date.split('-').map(Number);
  const next = new Date(Date.UTC(y, (m - 1), d + 1));
  // utc-date-ok: built from a parsed YYYY-MM-DD via Date.UTC, so this is
  // date-only arithmetic on a supplied calendar day, not on "today".
  return next.toISOString().slice(0, 10);
}

/**
 * Convert a Fantawild BusinessTime response to ScheduleEntry[].
 *
 * Pure module-level function so it can be unit-tested without the destination
 * harness. Skips entries that aren't `activated`, that have no `startTime`,
 * or whose date can't be parsed. Adds an EXTRA_HOURS entry when `isNight`
 * is true and night times are populated — the park's day session has its
 * own startTime/endTime, and the night session (e.g. fireworks/dark-ride
 * event) is layered on top. Closing times at or before opening (e.g.
 * 18:00–00:30 or 22:00–01:00) roll the close date to the next day.
 */
export function parseBusinessTime(
  json: FantawildBusinessTimeResponse | null | undefined,
  timezone: string,
): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  for (const ev of json?.value ?? []) {
    if (!ev.activated) continue;
    // Date arrives as "YYYY-MM-DD HH:MM:SS" — take the YYYY-MM-DD prefix.
    const date = ev.currentDate?.split(' ')[0];
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    // Validate time strings BEFORE handing them to constructDateTime — a single
    // malformed entry would otherwise throw and abort the whole sweep.
    if (ev.startTime && ev.endTime && isValidHHMM(ev.startTime) && isValidHHMM(ev.endTime)) {
      const closeDate = closeDateAcrossMidnight(date, ev.startTime, ev.endTime);
      out.push({
        date,
        type: 'OPERATING' as const,
        openingTime: constructDateTime(date, ev.startTime, timezone),
        closingTime: constructDateTime(closeDate, ev.endTime, timezone),
      });
    }
    if (ev.isNight && ev.nightStartTime && ev.nightEndTime
        && isValidHHMM(ev.nightStartTime) && isValidHHMM(ev.nightEndTime)) {
      const nightCloseDate = closeDateAcrossMidnight(date, ev.nightStartTime, ev.nightEndTime);
      out.push({
        date,
        type: 'EXTRA_HOURS' as const,
        openingTime: constructDateTime(date, ev.nightStartTime, timezone),
        closingTime: constructDateTime(nightCloseDate, ev.nightEndTime, timezone),
      });
    }
  }
  return out;
}

// ── Destination class ───────────────────────────────────────────────────────

@destinationController({category: 'Fantawild'})
export class Fantawild extends Destination {
  /** Static-asset CDN root, e.g. `https://image.fangte.com` (no trailing slash). */
  @config baseUrl: string = '';
  /** Authenticated API root, e.g. `https://leyou.fangte.com` (no trailing slash). */
  @config apiBaseUrl: string = '';

  /**
   * Route-prefix constant for the BusinessTime CDN path. Baked into the
   * app and only changes when Fantawild ships a new versioned route map.
   */
  protected businessTimeVersion: string = '50418';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('FANTAWILD');
  }

  /** All caches keyed methods take parkId as an argument, so the prefix is constant. */
  getCacheKeyPrefix(): string {
    return 'fantawild';
  }

  protected async _init(): Promise<void> {
    if (!this.baseUrl) {
      throw new Error(
        'Fantawild requires baseUrl to be configured ' +
        '(set FANTAWILD_BASEURL in .env, e.g. https://image.fangte.com)',
      );
    }
    if (!this.apiBaseUrl) {
      throw new Error(
        'Fantawild requires apiBaseUrl to be configured ' +
        '(set FANTAWILD_APIBASEURL in .env, e.g. https://leyou.fangte.com)',
      );
    }
  }

  // ── ID derivation (matches SixFlags pattern) ──────────────────────────────

  protected destinationIdFor(parkId: number): string  { return `fantawild_destination_${parkId}`; }
  protected parkIdFor(parkId: number): string         { return `fantawild_park_${parkId}`; }
  protected attractionIdFor(parkId: number, itemId: number): string {
    return `fantawild_attraction_${parkId}_${itemId}`;
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  /** Per-park daily opening hours. parkId in the argument keys the @http cache per park. */
  @http({cacheSeconds: 60 * 15, retries: 2})
  async fetchBusinessTime(parkId: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/UploadFiles/Launch/BusinessTime/${this.businessTimeVersion}/${parkId}.json`,
      options: {json: true},
    } as unknown as HTTPObj;
  }

  /**
   * Per-park ride + show list with live wait times. This endpoint is on the
   * separate API host `leyou.fangte.com` rather than the CDN; the
   * `selectedDate` query param is required by the server (controls which
   * day's show times are reported) but the auth headers we observed in the
   * mobile app are NOT enforced — anonymous GETs return the same payload.
   *
   * Not cached at the HTTP layer: the selectedDate in the URL changes every
   * minute, so each response would be stored under a key nothing reads again
   * (one row per park per minute). The `@cache` on `getItems()` (60s, keyed by
   * park) is the dedup.
   */
  @http({cacheSeconds: 0, retries: 2})
  async fetchItemBusinessList(parkId: number, timezone: string): Promise<HTTPObj> {
    // Wall-clock in the park's local timezone, formatted the way the app does:
    // `YYYY-MM-DD HH:MM:SS.ffffff`, rounded to the minute so calls within a
    // minute send the same URL (kinder to any upstream cache). Server reads
    // only the date portion in practice; rounding is safe.
    const minuteBoundary = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    const stamp = formatInTimezone(minuteBoundary, timezone, 'iso').slice(0, 19).replace('T', ' ');
    const selectedDate = `${stamp}.000000`;
    const params = new URLSearchParams({
      sortType: '1',
      SuitablePeopleTag: '',
      ItemCharacteristicTag: '',
      ItemProperties: '',
      PayProperties: '',
      FunctionType: '',
      height: '0.0',
      parkId: String(parkId),
      selectedDate,
    });
    return {
      method: 'GET',
      url: `${this.apiBaseUrl}/project/api/ParkItem/GetItemBusinessList?${params.toString()}`,
      options: {json: true},
    } as unknown as HTTPObj;
  }

  // ── Cached parsed data ────────────────────────────────────────────────────

  /**
   * Fetch + return the parsed item list for one park.
   *
   * Rejects when the request fails or the answer is not a good one. An empty
   * list must mean the park listed nothing (parks closed for the day do), since
   * every known ride missing from it is published CLOSED. The API reports its
   * own errors with HTTP 200 and no `data`, so the body is checked too. A
   * rejected @cache call is not stored, so the next run asks again. Callers
   * keep one park's failure from reaching the other parks.
   *
   * Cached 60s by `parkId` — `buildEntityList` and `buildLiveData` both
   * call this for every park on the same tick; this @cache is the only
   * cache on the item list (`fetchItemBusinessList` stores nothing).
   *
   * `cacheVersion: 1` is set explicitly so future shape changes (new fields
   * surfaced, status mapping rewrites) can bump it and silently invalidate
   * stale entries across deploys without manual flushes.
   */
  @cache({ttlSeconds: 60, cacheVersion: 1})
  async getItems(parkId: number, timezone: string): Promise<FantawildItem[]> {
    const resp = await this.fetchItemBusinessList(parkId, timezone);
    const json = await resp.json() as FantawildItemListResponse | null;
    if (!Array.isArray(json?.data) || (json.code !== undefined && json.code !== 0)) {
      throw new Error(`Fantawild: the item list answer for park ${parkId} is not a list (code ${json?.code})`);
    }
    return json.data;
  }

  /**
   * Stable per-park roster — the entity list that survives upstream roster
   * shrinkage. Merges fresh + cached by `id`; persists the merged result
   * for 7 days, but only when the merged size is at least as large as the
   * previously-cached size. The "never shrink within TTL" guarantee
   * defends against three real failure modes observed over a 25-hour
   * probe campaign:
   *
   *   1. Fantawild's overnight CMS prune (00:00-09:00 China time) where
   *      ~20 parks lose between 1 ride and their entire roster.
   *   2. Requests that fail or time out. The known roster is then returned as
   *      it stands and its life is not extended. With no known roster the
   *      failure is passed on: a park published with no rides reads
   *      downstream as every ride removed.
   *   3. Scheduled day-closures (`activated:false` in BusinessTime) where
   *      a park returns 0 items for the whole day.
   *
   * 7-day TTL chosen so multi-day weekly closures (Chinese parks
   * commonly close Mon-Wed during low season) stay protected — a 24h
   * TTL would expire and let the empty roster win on day 2.
   *
   * After 7 days of sustained shrinkage the cache entry expires and the
   * smaller roster becomes the new baseline — so legitimately deleted
   * rides eventually drop out of the entity list. New rides surface immediately
   * via the merge-on-id (no need to wait for cache expiry).
   *
   * The cache only ever takes the at-least-as-large roster, never the
   * shrunken one.
   */
  async getStableRoster(parkId: number, timezone: string): Promise<FantawildItem[]> {
    const cached = this.knownRoster(parkId);
    let fresh: FantawildItem[];
    try {
      fresh = await this.getItems(parkId, timezone);
    } catch (err) {
      if (cached.length === 0) throw err;
      return cached;
    }

    // Merge by id: new items in fresh are always added; cached items kept
    // even when fresh omits them. Fresh values overwrite cached on
    // matching id so name / coordinate updates surface immediately.
    const byId = new Map<number, FantawildItem>();
    for (const c of cached) byId.set(c.id, c);
    for (const f of fresh) byId.set(f.id, f);
    const merged = [...byId.values()];

    // "Never shrink": persist only when merged >= cached. A sustained
    // reduction past the 7-day TTL eventually lets the empty cache
    // expire and the next call establishes the smaller roster as the
    // new baseline.
    if (merged.length >= cached.length) {
      CacheLib.set(this.rosterKey(parkId), merged, 60 * 60 * 24 * 7);
    }
    return merged;
  }

  private rosterKey(parkId: number): string {
    return `${this.getCacheKeyPrefix()}:roster:v1:${parkId}`;
  }

  /** The roster getStableRoster last stored for a park, or none. Asks nobody. */
  private knownRoster(parkId: number): FantawildItem[] {
    return (CacheLib.get(this.rosterKey(parkId)) ?? []) as FantawildItem[];
  }

  /**
   * Fetch + parse the next ~7-10 days of opening hours for one park.
   *
   * Rejects when the request fails or the answer carries no day list, and
   * nothing is stored then: no hours means the park is shut, so a failure must
   * not be answered with an empty calendar.
   *
   * Dynamic cache TTL: 6h for a populated result (BusinessTime is a
   * forward-looking calendar that rarely changes intra-day, so a long TTL
   * cuts wasted parse work and CDN traffic across a 50-park sweep); 60s for a
   * calendar the park has left empty, so new hours are picked up quickly.
   */
  @cache({
    callback: (result: ScheduleEntry[]) => result.length === 0 ? 60 : 60 * 60 * 6,
    cacheVersion: 1,
  })
  async getSchedule(parkId: number, timezone: string): Promise<ScheduleEntry[]> {
    const resp = await this.fetchBusinessTime(parkId);
    const json = await resp.json() as FantawildBusinessTimeResponse | null;
    if (!Array.isArray(json?.value)) {
      throw new Error(`Fantawild: the opening hours answer for park ${parkId} has no day list`);
    }
    return parseBusinessTime(json, timezone);
  }

  /**
   * Run `build` for every park and join the results. A park that rejects is
   * left out, named in a warning and listed in `failed`, so its last published
   * values stand and the other parks are unaffected. When every park rejects, so
   * does this: an empty answer would look like a good one.
   */
  private async forEachPark<T>(
    what: string,
    build: (park: FantawildParkConfig) => Promise<T[]>,
  ): Promise<{rows: T[]; failed: FantawildParkConfig[]}> {
    const results = await Promise.allSettled(FANTAWILD_PARKS.map(build));
    const rows: T[] = [];
    const failed: FantawildParkConfig[] = [];
    const failures: string[] = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        rows.push(...result.value);
        return;
      }
      failed.push(FANTAWILD_PARKS[i]);
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      // An HTTP error's later lines repeat the request; the first says what failed.
      failures.push(`${FANTAWILD_PARKS[i].name}: ${reason.split('\n')[0]}`);
    });
    if (failures.length === FANTAWILD_PARKS.length) {
      throw new Error(`Fantawild: ${what} failed for all ${failures.length} parks. First: ${failures[0]}`);
    }
    if (failures.length > 0) {
      console.warn(`[Fantawild] no ${what} for ${failures.length} of ${FANTAWILD_PARKS.length} parks this run. ${failures.join('; ')}`);
    }
    return {rows, failed};
  }

  /** See {@link withheldIds}. Replaced whole when a live-data run finishes, never edited. */
  private withheldRides: ReadonlySet<string> = new Set();

  /**
   * The rides and shows left out of the last finished live-data run because
   * their park could not be read.
   *
   * A ride missing from live data can mean two things: the park no longer has
   * it, or nobody could ask. This names the second kind, so a caller can keep
   * those rides' last values, open or closed, instead of taking them as gone.
   * A park that answered is never in it, whatever it answered.
   *
   * Read it straight after `getLiveData()` resolves. A run in which every park
   * fails rejects, and leaves the list as it was.
   */
  withheldIds(): ReadonlySet<string> {
    return this.withheldRides;
  }

  /**
   * The ids `buildLiveData` would publish for a park, from its known roster
   * alone (no request). Empty for a park with no known roster: one that has
   * never been read, or not for as long as the roster is kept.
   */
  private knownLiveIds(parkId: number): string[] {
    return this.knownRoster(parkId)
      .filter(item => this.hasLiveRow(item))
      .map(item => this.attractionIdFor(parkId, item.id));
  }

  /** Whether a roster item gets a live row. A paid add-on is not an entity (see buildEntityList). */
  private hasLiveRow(item: FantawildItem): boolean {
    return !!item.id && !isValueAddedService(item.itemName);
  }

  /**
   * SHOW vs ATTRACTION for one item: fantawildEntityType(), which reads only
   * fields that do not change from day to day. Nothing is remembered between
   * runs, so every run, on any machine and with any cache, gives the same type.
   */
  protected classify(parkId: number, item: FantawildItem): FantawildType {
    return fantawildEntityType(item, parkId);
  }

  /**
   * Permissive write-once flag tracking whether a park has EVER returned a
   * `waitTime > 0` in production. Combined with the static `hasLiveWaitTimes`
   * config flag via OR: once we observe a real queue, we mark the park as
   * live-wait-broadcasting forever (or until the SQLite cache file is
   * deleted). New Fantawild parks that roll out live waits after this PR
   * ships will self-correct without manual flag flips.
   *
   * Only TRUE is ever written to this cache, never FALSE: a single quiet
   * observation must not lock the park into "no live waits" until cache
   * expiry.
   *
   * Returns true if any item has `waitTime > 0`, and persists that fact
   * for 90 days (the cache file outlives any individual deploy).
   */
  protected async recordLiveWaitObservation(parkId: number, items: FantawildItem[]): Promise<boolean> {
    const key = `${this.getCacheKeyPrefix()}:liveWaitsObserved:v1:${parkId}`;
    if (CacheLib.get(key) === true) return true;
    const observed = items.some(i => Number.isFinite(i.waitTime) && i.waitTime > 0);
    if (observed) {
      CacheLib.set(key, true, 60 * 60 * 24 * 90);
      return true;
    }
    return false;
  }

  /**
   * Is the park currently open per its BusinessTime schedule?
   *
   * The live API's `itemOpened` flag is set by the operator's data-ops
   * team and tracks "in-season ride availability," not "is the gate open
   * right now" — at 5 AM China time we observed every ride at Wuhu
   * Dreamland reporting `itemOpened: true` even though the park was
   * closed for the night. Cross-checking against BusinessTime turns that
   * into the correct CLOSED status.
   */
  protected parkIsOpenNow(schedule: readonly ScheduleEntry[], _timezone?: string): boolean {
    const nowMs = Date.now();
    // No date filter — the schedule entries' openingTime/closingTime are
    // absolute moments (full ISO with offset). Filtering by `entry.date`
    // would skip a window that opened yesterday and closes after midnight
    // (e.g. a 22:00 → 01:00 night event): `parseBusinessTime` tags those
    // with yesterday's `date` even though the close has rolled into today.
    // Comparing absolute ms covers every variation without bookkeeping.
    for (const entry of schedule) {
      if (entry.type !== 'OPERATING' && entry.type !== 'EXTRA_HOURS') continue;
      const open = Date.parse(entry.openingTime);
      const close = Date.parse(entry.closingTime);
      if (Number.isFinite(open) && Number.isFinite(close) && nowMs >= open && nowMs < close) {
        return true;
      }
    }
    return false;
  }

  // ── Public-API overrides (loop FANTAWILD_PARKS, mirror SixFlags shape) ────

  async getDestinations(): Promise<Entity[]> {
    // Force env-validation BEFORE returning destinations. Otherwise 49 ghost
    // destinations are returned and every subsequent live-data call fails with
    // the same misleading "request failed" error. The base
    // getEntities()/getLiveData()/getSchedules() already call init(); mirror
    // that here so getDestinations() fails the same way.
    await this.init();
    return FANTAWILD_PARKS.map(park => ({
      id: this.destinationIdFor(park.parkId),
      name: park.name,
      entityType: 'DESTINATION',
      timezone: park.timezone,
      location: park.location,
    } as Entity));
  }

  /**
   * Fan out: 49 parks × ~30 items each ≈ 1500 entities. Parallel fetch
   * works against the public API (observed comfortably with 50 concurrent
   * probes during discovery), but the shared @http queue throttles to
   * one request per 100ms anyway — so this is closer to staggered than
   * truly parallel. @reusable() coalesces in-flight calls so a burst of
   * callers doesn't multiply work.
   */
  @reusable()
  protected async buildEntityList(): Promise<Entity[]> {
    const perPark = await Promise.all(FANTAWILD_PARKS.map(async park => {
      const destinationId = this.destinationIdFor(park.parkId);
      const parkEntityId = this.parkIdFor(park.parkId);
      const entities: Entity[] = [];

      entities.push({
        id: destinationId,
        name: park.name,
        entityType: 'DESTINATION',
        timezone: park.timezone,
        location: park.location,
      } as Entity);

      entities.push({
        id: parkEntityId,
        name: park.name,
        entityType: 'PARK',
        parentId: destinationId,
        destinationId,
        timezone: park.timezone,
        location: park.location,
      } as Entity);

      // Use the stable roster, not the raw fresh items. This protects the
      // entity list from upstream roster shrinkage (overnight CMS prune,
      // slow-API timeouts, scheduled day-closures) — see getStableRoster.
      const items = await this.getStableRoster(park.parkId, park.timezone);
      for (const item of items) {
        if (!item.id) continue;
        if (isValueAddedService(item.itemName)) continue;
        const cleanName = stripFantawildOperatingNote(stripFantawildStars(item.itemName || ''));
        if (!cleanName) continue;
        const isShow = this.classify(park.parkId, item) === 'SHOW';
        const entity: Entity = {
          id: this.attractionIdFor(park.parkId, item.id),
          name: cleanName,
          entityType: isShow ? 'SHOW' : 'ATTRACTION',
          parentId: parkEntityId,
          parkId: parkEntityId,
          destinationId,
          timezone: park.timezone,
        } as Entity;
        // Subtype the ATTRACTION entities for consumers that distinguish
        // RIDE vs other attraction kinds (matches the SixFlags pattern).
        if (!isShow) {
          (entity as Entity & {attractionType?: string}).attractionType = 'RIDE';
        }
        if (Number.isFinite(item.latitude) && Number.isFinite(item.longitude)) {
          (entity as Entity & {location?: {latitude: number; longitude: number}}).location = {
            latitude: item.latitude!,
            longitude: item.longitude!,
          };
        }
        entities.push(entity);
      }
      return entities;
    }));
    return perPark.flat();
  }

  @reusable()
  protected async buildLiveData(): Promise<LiveData[]> {
    const {rows, failed} = await this.forEachPark('live data', async park => {
      // Fetch fresh items + stable roster + schedule in parallel.
      //   - fresh: drives status mapping for rides the API knows about
      //     right now (waitTime, itemOpened, statusStr).
      //   - stable roster: the entity list `buildEntityList` emits; rides
      //     in here but missing from `fresh` get CLOSED so the live data
      //     keeps a consistent ride count + statuses even during overnight
      //     pruning.
      // Any of the three failing leaves the park out of this run: without the
      // item list or the hours, every ride would read CLOSED. Its known rides
      // are then named by withheldIds().
      const [fresh, roster, schedule] = await Promise.all([
        this.getItems(park.parkId, park.timezone),
        this.getStableRoster(park.parkId, park.timezone),
        this.getSchedule(park.parkId, park.timezone),
      ]);
      const parkOpen = this.parkIsOpenNow(schedule, park.timezone);
      // Pick up runtime evidence that this park does broadcast live waits,
      // OR'd with the curated static flag. New parks light up automatically.
      const liveWaitsOn = park.hasLiveWaitTimes
        || await this.recordLiveWaitObservation(park.parkId, fresh);
      const freshById = new Map(fresh.filter(f => f.id).map(f => [f.id, f]));
      const out: LiveData[] = [];
      for (const rosterItem of roster) {
        if (!this.hasLiveRow(rosterItem)) continue;
        const item = freshById.get(rosterItem.id);
        // Ride is in the stable roster but missing from this tick's fresh
        // response → upstream is pruning it (overnight / closed-today). Emit
        // CLOSED so the entity stays in the live data and reflects that it is
        // not running right now.
        if (!item) {
          out.push({
            id: this.attractionIdFor(park.parkId, rosterItem.id),
            status: 'CLOSED',
          } as LiveData);
          continue;
        }
        const isOpen = item.itemOpened === true;
        // `项目维护` ("under maintenance") explicitly flags a planned closure
        // distinct from "closed because the park's closed" — surface as REFURBISHMENT.
        const isMaintenance = !!item.statusStr && /维护/.test(item.statusStr);
        // Park-closed wins: even if itemOpened is true, the gate isn't open
        // — emit CLOSED rather than report ghost-OPERATING status all night.
        const status = !parkOpen
          ? 'CLOSED'
          : (isMaintenance ? 'REFURBISHMENT' : (isOpen ? 'OPERATING' : 'CLOSED'));
        const ld: LiveData = {
          id: this.attractionIdFor(park.parkId, item.id),
          status,
        } as LiveData;
        // Only emit STANDBY queue for parks that broadcast live wait times
        // (per curated config OR runtime observation). Otherwise `waitTime: 0`
        // would lie — every ride at a non-live park would report a permanent
        // zero-minute queue.
        if (liveWaitsOn
            && status === 'OPERATING'
            && Number.isFinite(item.waitTime)
            && item.waitTime >= 0) {
          (ld as LiveData & {queue?: Record<string, {waitTime: number}>}).queue = {
            STANDBY: {waitTime: item.waitTime},
          };
        }
        out.push(ld);
      }
      return out;
    });
    this.withheldRides = new Set(failed.flatMap(park => this.knownLiveIds(park.parkId)));
    return rows;
  }

  @reusable()
  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const {rows} = await this.forEachPark('opening hours', async park => {
      const schedule = await this.getSchedule(park.parkId, park.timezone);
      return [{id: this.parkIdFor(park.parkId), schedule} as EntitySchedule];
    });
    return rows;
  }
}
