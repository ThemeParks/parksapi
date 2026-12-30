import {Destination, DestinationConstructor} from '../../destination.js';
import {cache, CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {constructDateTime, hostnameFromUrl} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';

const TOKEN_CACHE_KEY = 'blackpoolpleasurebeach:accessToken';

interface BpbQueueRide {
  id: number;
  rideId: number;
  ride: string;
  message?: string;
  category?: string;
  active: boolean;
  holding: boolean;
  closed: boolean;
  enabled: boolean;
  queueTime: number;
  ones?: boolean;
  easyPass?: boolean;
  is_flex_pass?: number;
  flex_pass_price?: number;
  ridePhotograpy?: boolean;
  restrictions?: string;
  latest_ride_time?: {
    date?: string;
    open_time?: string;
    close_time?: string;
  } | null;
}

interface BpbMarker {
  id: number;
  type: string;
  title: string;
  description?: string;
  lat?: string | number;
  lon?: string | number;
  linkable_type?: string | null;
  linkable_id?: number | null;
}

/** One open day, as the calendar feed writes it. The rest of a row is ticket prices and adverts. */
export interface BpbOpenDay {
  date: string;
  opens: string;
  closes: string;
}

/** "11:00 am", "5:00pm", "11:00" or "11:00:00" as HH:mm:ss, or null when it is not a time of day. */
export function parseBpbTime(value: unknown): string | null {
  const m = String(value ?? '').trim().toLowerCase().match(/^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?\s*(am|pm)?$/);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  if (hour > 23 || (m[4] && (hour < 1 || hour > 12))) return null;
  if (m[4]) hour = (hour % 12) + (m[4] === 'pm' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}:${m[2]}:${m[3] ?? '00'}`;
}

/**
 * The open days in the calendar feed. The park lists only the days it opens, so
 * a day that is missing, or listed with no hours, is a closed day.
 *
 * An empty calendar reads as "shut all year", so an answer that is not a list of
 * days, or in which no day can be read, is an error. An empty list is one too:
 * the feed held all of 2027 while the park was shut for the winter. A few
 * unreadable days among good ones are left out with a warning.
 */
export function parseBpbCalendar(body: unknown): BpbOpenDay[] {
  const days = (body as {days?: unknown} | null)?.days;
  if (!Array.isArray(days)) throw new Error('Blackpool Pleasure Beach: the calendar feed has no list of days');

  const open: BpbOpenDay[] = [];
  const unreadable: string[] = [];
  for (const day of days) {
    const {date, opens, closes} = (day ?? {}) as Partial<Record<keyof BpbOpenDay, unknown>>;
    const isDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date));
    if (isDate && opens === '' && closes === '') continue;
    const from = parseBpbTime(opens);
    const to = parseBpbTime(closes);
    if (!isDate || !from || !to || from === to) {
      unreadable.push(JSON.stringify({date, opens, closes}));
      continue;
    }
    open.push({date, opens: from, closes: to});
  }

  if (open.length === 0) {
    throw new Error(`Blackpool Pleasure Beach: no opening hours in the calendar feed's ${days.length} days (first unreadable: ${unreadable[0] ?? 'none'})`);
  }
  if (unreadable.length) {
    console.warn(`[BlackpoolPleasureBeach] left out ${unreadable.length} of ${days.length} calendar days, first: ${unreadable[0]}`);
  }
  return open;
}

const DESTINATION_ID = 'blackpoolpleasurebeach';
const PARK_ID = 'blackpoolpleasurebeach-park';

@destinationController({category: 'Blackpool'})
export class BlackpoolPleasureBeach extends Destination {
  @config apiBase: string = '';
  @config websiteBase: string = '';
  @config timezone: string = 'Europe/London';
  @config email: string = '';
  @config password: string = '';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('BLACKPOOLPLEASUREBEACH');
  }

  // ===== Authentication =====

  @cache({ttlSeconds: 60 * 60 * 24 * 30, key: TOKEN_CACHE_KEY})
  async getAccessToken(): Promise<string> {
    if (!this.email || !this.password) {
      throw new Error(
        'Blackpool Pleasure Beach requires BLACKPOOLPLEASUREBEACH_EMAIL and BLACKPOOLPLEASUREBEACH_PASSWORD to be set',
      );
    }
    const resp = await this.fetchLogin(this.email, this.password);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.token) {
      throw new Error(`BPB login failed: ${resp.status} ${JSON.stringify(data)}`);
    }
    return String(data.token);
  }

  @http({retries: 1})
  async fetchLogin(email: string, password: string): Promise<HTTPObj> {
    const body = new URLSearchParams({email, password});
    return {
      method: 'POST',
      url: `${this.apiBase}/login`,
      body: body.toString(),
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      options: {json: false},
      tags: ['auth'],
    } as any as HTTPObj;
  }

  // ===== Injectors =====

  @inject({
    eventName: 'httpRequest',
    hostname: function () { return hostnameFromUrl(this.apiBase); },
  })
  async injectHeaders(req: HTTPObj): Promise<void> {
    req.headers = {
      ...req.headers,
      'user-agent': 'Dart/3.11 (dart:io)',
      'accept': 'application/json',
    };
  }

  @inject({
    eventName: 'httpRequest',
    hostname: function () { return hostnameFromUrl(this.apiBase); },
    tags: {$nin: ['auth']},
    priority: 1,
  } as any)
  async injectAuthToken(req: HTTPObj): Promise<void> {
    const token = await this.getAccessToken();
    req.headers = {
      ...req.headers,
      'authorization': `Bearer ${token}`,
    };
  }

  @inject({
    eventName: 'httpError',
    hostname: function () { return hostnameFromUrl(this.apiBase); },
    tags: {$nin: ['auth']},
  } as any)
  async handleUnauthorized(req: HTTPObj): Promise<void> {
    const status = req.response?.status;
    if (status !== 401) return;
    // Token revoked — clear cache and re-login on retry.
    CacheLib.delete(TOKEN_CACHE_KEY);
    req.response = undefined as any;
  }

  // ===== HTTP Fetches =====

  @http({cacheSeconds: 60, retries: 1})
  async fetchQueueTimes(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/queue-times`,
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 43200, retries: 1})
  async fetchMarkers(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/map/get-markers`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * The feed behind the calendar on the park's opening times page. Not kept in
   * the HTTP cache: getCalendar() keeps the hours, and an answer it refuses must
   * be asked for again rather than read back for hours.
   */
  @http({retries: 1})
  async fetchCalendar(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.websiteBase}/wp-json/pleasure-beach-calendar/v2/dates`,
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      options: {json: true},
      tags: ['website'],
    } as any as HTTPObj;
  }

  @cache({ttlSeconds: 60})
  async getQueueTimes(): Promise<BpbQueueRide[]> {
    const resp = await this.fetchQueueTimes();
    const data = await resp.json();
    return Array.isArray(data) ? data : [];
  }

  @cache({ttlSeconds: 43200})
  async getMarkers(): Promise<BpbMarker[]> {
    const resp = await this.fetchMarkers();
    const data = await resp.json();
    return Array.isArray(data) ? data : [];
  }

  // Versioned: the empty list stored while the old page was read must not outlive it.
  @cache({ttlSeconds: 21600, cacheVersion: 2})
  async getCalendar(): Promise<BpbOpenDay[]> {
    const resp = await this.fetchCalendar();
    return parseBpbCalendar(await resp.json());
  }

  // ===== Helpers =====

  private parseRestrictions(raw: string | undefined | null): {
    height?: number;
    aheight?: number;
    unaccompanied?: boolean;
  } {
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  // ===== Entities =====

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: 'Blackpool Pleasure Beach',
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: 53.7935, longitude: -3.0559},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const [queue, markers] = await Promise.all([this.getQueueTimes(), this.getMarkers()]);

    const parkEntity: Entity = {
      id: PARK_ID,
      name: 'Blackpool Pleasure Beach',
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: {latitude: 53.7935, longitude: -3.0559},
    } as Entity;

    // Index markers by linkable_id (linkable_type === 'App\\Rides') and by id for restaurants.
    const rideMarkers = new Map<number, BpbMarker>();
    for (const m of markers) {
      if (m.linkable_type === 'App\\Rides' && typeof m.linkable_id === 'number') {
        rideMarkers.set(m.linkable_id, m);
      }
    }

    const attractions: Entity[] = [];
    for (const r of queue) {
      // Keep entries even when the app hides them from its live list (enabled:false)
      // as long as the map still renders a marker — rides closed for the season
      // or refurbishment still exist at the park and should show CLOSED.
      const marker = rideMarkers.get(r.id);
      if (r.enabled === false && !marker) continue;

      const entity: Entity = {
        id: String(r.id),
        name: r.ride,
        entityType: 'ATTRACTION',
        parentId: PARK_ID,
        parkId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity;

      if (marker) {
        const lat = Number(marker.lat);
        const lng = Number(marker.lon);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          entity.location = {latitude: lat, longitude: lng};
        }
      }

      const tags: ReturnType<typeof TagBuilder.minimumHeight>[] = [];
      const restrictions = this.parseRestrictions(r.restrictions);
      const aheight = Number(restrictions.aheight);
      const height = Number(restrictions.height);
      if (Number.isFinite(aheight) && aheight > 0) {
        tags.push(TagBuilder.minimumHeight(aheight, 'cm'));
      }
      if (
        restrictions.unaccompanied === true &&
        Number.isFinite(height) &&
        height > 0 &&
        height !== aheight
      ) {
        tags.push(TagBuilder.minimumHeightUnaccompanied(height, 'cm'));
      }
      if (r.ridePhotograpy) tags.push(TagBuilder.onRidePhoto());
      if (r.is_flex_pass === 1 || r.easyPass) tags.push(TagBuilder.paidReturnTime());
      if (r.ones) tags.push(TagBuilder.singleRider());
      if (tags.length > 0) entity.tags = tags as any;

      attractions.push(entity);
    }

    // Restaurants from markers with linkable_type === 'App\\CateringUnit'.
    const restaurants: Entity[] = [];
    for (const m of markers) {
      if (m.linkable_type !== 'App\\CateringUnit') continue;
      const lat = Number(m.lat);
      const lng = Number(m.lon);
      const entity: Entity = {
        id: `restaurant-${m.id}`,
        name: m.title,
        entityType: 'RESTAURANT',
        parentId: PARK_ID,
        parkId: PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
      } as Entity;
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        entity.location = {latitude: lat, longitude: lng};
      }
      restaurants.push(entity);
    }

    return [parkEntity, ...attractions, ...restaurants];
  }

  // ===== Live Data =====

  protected async buildLiveData(): Promise<LiveData[]> {
    const [queue, markers] = await Promise.all([this.getQueueTimes(), this.getMarkers()]);
    const rideMarkerIds = new Set<number>();
    for (const m of markers) {
      if (m.linkable_type === 'App\\Rides' && typeof m.linkable_id === 'number') {
        rideMarkerIds.add(m.linkable_id);
      }
    }
    const out: LiveData[] = [];

    for (const r of queue) {
      // Match the entity filter in buildEntityList so we don't emit live data
      // for entries that have no corresponding entity.
      if (r.enabled === false && !rideMarkerIds.has(r.id)) continue;

      let status: LiveData['status'] = 'CLOSED';
      if (r.enabled === false) status = 'CLOSED';
      else if (r.closed) status = 'CLOSED';
      else if (r.holding) status = 'DOWN';
      else if (r.active) status = 'OPERATING';

      const ld: LiveData = {id: String(r.id), status} as LiveData;

      if (status === 'OPERATING') {
        const wt = Number(r.queueTime);
        if (Number.isFinite(wt)) {
          ld.queue = {STANDBY: {waitTime: wt}};
        }
      }

      out.push(ld);
    }

    return out;
  }

  // ===== Schedules =====

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    // A close past midnight is moved to the next day by getSchedules().
    const schedule: EntitySchedule['schedule'] = (await this.getCalendar()).map((day) => ({
      date: day.date,
      type: 'OPERATING',
      openingTime: constructDateTime(day.date, day.opens, this.timezone),
      closingTime: constructDateTime(day.date, day.closes, this.timezone),
    }));

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}
