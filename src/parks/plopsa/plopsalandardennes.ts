/**
 * Plopsaland Ardennes (Plopsa Coo)
 *
 * The Plopsa middleware API serves De Panne and Deutschland only, so this
 * park is read from its own website instead:
 *
 *  - the park plan page embeds a list of every point of interest on the map,
 *    each with the park's own type ("Attraction", "Games", "Food and
 *    drinks", ...);
 *  - the shows page lists the shows as cards that link to their pages;
 *  - the opening-hours calendar is the one the other two parks read.
 *
 * The plan's types stop at "Attraction". Which of those are not rides is
 * stated below, per point of interest. None of them carries a coordinate a
 * map could use: the plan gives positions on an image.
 *
 * The park has no live wait feed, so none is published.
 */
import {Destination, DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {destinationController} from '../../destinationRegistry.js';
import {AttractionTypeEnum, type Entity, type EntitySchedule, type LiveData} from '@themeparks/typelib';
import {addDays, formatDate} from '../../datetime.js';
import {decodeHtmlEntities} from '../../htmlUtils.js';
import {plopsaCalendarSchedule, type PlopsaCalendarResponse} from './calendar.js';

// ── Constants ──────────────────────────────────────────────────

const DESTINATION_ID = 'plopsalandardennes';
const PARK_ID = 'plopsalandardennespark';
const TIMEZONE = 'Europe/Brussels';
const PARK_NAME = 'Plopsaland Ardennes';

const LAT = 50.393889;
const LNG = 5.874444;

/** What the park plan calls a point of interest, and what it is published as. */
const POI_ENTITY_TYPE: Record<string, 'ATTRACTION' | 'RESTAURANT'> = {
  'Attraction': 'ATTRACTION',
  'Games': 'ATTRACTION',
  'Food and drinks': 'RESTAURANT',
};

/**
 * Points of interest the plan types "Attraction" that are not rides, and
 * what they are instead. Every other one of that type is a ride. A "Games"
 * point (a stall game) is not a ride either.
 */
const ATTRACTION_TYPE: Record<string, AttractionTypeEnum> = {
  '1146': AttractionTypeEnum.TRANSPORT, // The Bel RTL Chair Lift
  '1158': AttractionTypeEnum.OTHER, // The Dancing Fountains: a fountain to run through
  '1164': AttractionTypeEnum.OTHER, // Heidi's Meadow: a walk-through animal meadow
  '1173': AttractionTypeEnum.OTHER, // The Watchtower: a tower to climb for the view
  '1203': AttractionTypeEnum.OTHER, // Minigolf
  '1212': AttractionTypeEnum.OTHER, // Playground
};

// ── Types ───────────────────────────────────────────────────────

/** One point of interest of the park plan. */
export type ArdennesPoi = {
  /** The key the plan lists it under. */
  id: string;
  name: string;
  /** The park's own type, as the plan spells it. */
  type: string;
};

/** One show of the shows page. */
export type ArdennesShow = {
  /** The last stretch of the show's page address. */
  id: string;
  name: string;
};

// ── Reading the pages ──────────────────────────────────────────

function isObject(x: unknown): x is Record<string, any> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** The settings a park page embeds for its scripts, or null when it has none. */
function drupalSettings(html: string): Record<string, any> | null {
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi)) {
    if (!/\btype="application\/json"/.test(match[1])) continue;
    if (!/\bdata-drupal-selector="drupal-settings-json"/.test(match[1])) continue;
    try {
      const settings = JSON.parse(match[2]);
      return isObject(settings) ? settings : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The points of interest of a park plan page, or null when the page has no
 * park plan: a block page, or markup that has moved. An empty list is not
 * believed either, so that a changed page cannot empty the park.
 */
export function ardennesParkPlan(html: string): ArdennesPoi[] | null {
  const data = drupalSettings(html)?.parkplan?.poiData;
  let pois: unknown = data;
  if (typeof data === 'string') {
    try {
      pois = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isObject(pois)) return null;

  const out: ArdennesPoi[] = [];
  for (const [id, poi] of Object.entries(pois)) {
    if (!isObject(poi) || typeof poi.label !== 'string' || !poi.label.trim()) continue;
    if (typeof poi.type !== 'string') continue;
    out.push({id, name: decodeHtmlEntities(poi.label).trim(), type: poi.type});
  }
  return out.length ? out : null;
}

const CARD_START = 'data-component-id="plopsa_theme:card"';
const CARD_TITLE = /<h3\b[^>]*class="app-card__title[^"]*"[^>]*>\s*<span>([^<]*)<\/span>/;
const CARD_LINK = /<a\b[^>]*href="([^"]+)"/;
const SHOW_PATH = '/shows-events/';

/**
 * The shows of a shows page, or null when the page has no show card: a
 * block page, or markup that has moved. A card counts only when it links to
 * a page under the shows.
 */
export function ardennesShows(html: string): ArdennesShow[] | null {
  const shows: ArdennesShow[] = [];
  const seen = new Set<string>();
  for (const card of html.split(CARD_START).slice(1)) {
    const title = CARD_TITLE.exec(card);
    const link = CARD_LINK.exec(card);
    if (!title || !link || !link[1].includes(SHOW_PATH)) continue;
    const id = link[1].split('/').filter(Boolean).pop() ?? '';
    const name = decodeHtmlEntities(title[1]).trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    shows.push({id, name});
  }
  return shows.length ? shows : null;
}

// ── Implementation ─────────────────────────────────────────────

@destinationController({category: 'Plopsa'})
export class PlopsalandArdennes extends Destination {
  /** Base URL of the park's pages on the Plopsa website, no trailing slash. */
  @config siteUrl: string = '';
  @config timezone: string = TIMEZONE;
  /** Days of opening hours to request, from today. */
  @config scheduleDays: number = 90;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PLOPSALANDARDENNES');
    this.addConfigPrefix('PLOPSA');
  }

  getCacheKeyPrefix(): string {
    return 'plopsa:plopsaland-ardennes';
  }

  // ── HTTP Methods ─────────────────────────────────────────────

  /**
   * A page is held at the HTTP layer for minutes, not for the half day the
   * parsed result is: a block page can arrive with HTTP 200, and one that is
   * held for hours would keep the park's entities out for as long.
   */
  @http({cacheSeconds: 300, retries: 3})
  async fetchParkMap(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.siteUrl}/park-map`,
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 300, retries: 3})
  async fetchShows(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.siteUrl}/shows-events`,
      options: {json: false},
    } as any as HTTPObj;
  }

  /**
   * Held at the HTTP layer for minutes, like the pages: a block page can
   * arrive with HTTP 200 and would otherwise be kept for the half day the
   * parsed calendar is. See getCalendar.
   */
  @http({cacheSeconds: 300, retries: 3, healthCheckArgs: ['{today}', '{date+90}']})
  async fetchCalendar(startDate: string, endDate: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.siteUrl}/api/opening-hours-calendar`,
      queryParams: {start: startDate, end: endDate},
      options: {json: true},
    } as any as HTTPObj;
  }

  // ── Cached Data ──────────────────────────────────────────────

  /** The park plan's points of interest. Only a page that has them is cached. */
  @cache({ttlSeconds: 43200})
  async getParkPlan(): Promise<ArdennesPoi[]> {
    const html = await (await this.fetchParkMap()).text();
    const pois = ardennesParkPlan(html);
    if (!pois) throw new Error('PlopsalandArdennes: the park plan page has no park plan');
    return pois;
  }

  /** The shows. Only a page that has them is cached. */
  @cache({ttlSeconds: 43200})
  async getShows(): Promise<ArdennesShow[]> {
    const html = await (await this.fetchShows()).text();
    const shows = ardennesShows(html);
    if (!shows) throw new Error('PlopsalandArdennes: the shows page has no show cards');
    return shows;
  }

  /** The opening-hours calendar. Only a body that has a calendar is cached. */
  @cache({ttlSeconds: 43200})
  async getCalendar(startDate: string, endDate: string): Promise<PlopsaCalendarResponse> {
    const resp = await this.fetchCalendar(startDate, endDate);
    const calendar = (await resp.json()) as PlopsaCalendarResponse;
    if (!calendar || typeof calendar.schedule !== 'object' || calendar.schedule === null) {
      throw new Error('PlopsalandArdennes: the calendar response has no schedule');
    }
    return calendar;
  }

  // ── Entity Building ──────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: PARK_NAME,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: LAT, longitude: LNG},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const [pois, shows] = await Promise.all([this.getParkPlan(), this.getShows()]);
    const entities: Entity[] = [{
      id: PARK_ID,
      name: PARK_NAME,
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: {latitude: LAT, longitude: LNG},
    } as Entity];

    for (const poi of pois) {
      const entityType = POI_ENTITY_TYPE[poi.type];
      if (!entityType) continue;
      const entity: Entity = {
        id: poi.id,
        name: poi.name,
        entityType,
        parentId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity;
      if (entityType === 'ATTRACTION') {
        entity.attractionType = poi.type === 'Games'
          ? AttractionTypeEnum.OTHER
          : (ATTRACTION_TYPE[poi.id] ?? AttractionTypeEnum.RIDE);
      }
      entities.push(entity);
    }

    for (const show of shows) {
      entities.push({
        id: show.id,
        name: show.name,
        entityType: 'SHOW',
        parentId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity);
    }

    return entities;
  }

  // ── Live Data ────────────────────────────────────────────────

  /**
   * Deliberately empty. No live source has been found for this park: the
   * middleware API does not serve it, and its website publishes no waits.
   * The base class throws when this is not implemented, so the empty result
   * is stated here rather than left out.
   */
  protected async buildLiveData(): Promise<LiveData[]> {
    return [];
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const now = new Date();
    const startDate = formatDate(now, this.timezone);
    const endDate = formatDate(addDays(now, Number(this.scheduleDays) || 90), this.timezone);

    let calendarData: PlopsaCalendarResponse;
    try {
      calendarData = await this.getCalendar(startDate, endDate);
    } catch {
      return [];
    }

    const schedule = plopsaCalendarSchedule(calendarData);
    return schedule.length ? [{id: PARK_ID, schedule} as EntitySchedule] : [];
  }
}
