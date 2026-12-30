/**
 * Parcs Reunidos (StayApp) Theme Park Framework
 *
 * Provides support for 6 Parcs Reunidos parks using the Stay-App API.
 * Supports real-time wait times, entity data, and calendar schedules
 * parsed from HTML pages.
 *
 * @module parcsreunidos
 */

import type {DestinationConstructor} from '../../destination.js';
import config from '../../config.js';
import {http, type HTTPObj} from '../../http.js';
import {cache, CacheLib} from '../../cache.js';
import {inject} from '../../injector.js';
import {destinationController} from '../../destinationRegistry.js';
import type {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {constructDateTime, formatInTimezone, shiftDateString} from '../../datetime.js';
import {QsmartDestination, type QsmartRideIds} from '../../qsmart.js';
import {decodeHtmlEntities} from '../../htmlUtils.js';

// ============================================================================
// API Response Types
// ============================================================================

/** Park establishment info from the API */
type StayAppEstablishment = {
  data: {
    name: string;
    coordinates?: {
      latitude: number;
      longitude: number;
    };
  };
};

/** Single attraction from the attractions API */
type StayAppAttraction = {
  id: number;
  translatableName?: Record<string, string>;
  place?: {
    point?: {
      latitude: number;
      longitude: number;
    };
  };
  waitingTime?: number;
  /**
   * Set by park staff in the Stay-App back office. When true the app shows the
   * attraction as "temporarily closed" and hides any wait time, whatever
   * `waitingTime` says.
   */
  temporaryClosed?: boolean;
};

/** Attractions API response */
type StayAppAttractionsResponse = {
  data: StayAppAttraction[];
};

/**
 * One attraction in Mirabilandia's own `attrazioni.json` wait-time feed.
 *
 * `wait_time` and the `note_*` pair are mutually exclusive: a ride that isn't
 * currently taking guests carries a note and NO `wait_time` key at all — it is
 * absent, not zero. `wait_time: 0` therefore means a genuine walk-on.
 */
type CodeattrAttraction = {
  closed?: number;
  wait_time?: number;
  note_it?: string;
  note_en?: string;
};

/** Mirabilandia `attrazioni.json` response */
type CodeattrAttractionsResponse = {
  /** Feed generation time, `YYYY-MM-DD HH:mm:ss` in Europe/Rome local time */
  timestamp?: string;
  attrazioni?: Record<string, CodeattrAttraction>;
};

/** Mirabilandia `info.json` response */
type CodeattrInfo = {
  isopen?: boolean;
  manual_override?: boolean;
  override_value?: unknown;
  halloween_open?: boolean;
};

// ============================================================================
// Live status mapping
// ============================================================================

/**
 * Coerce a Stay-App `waitingTime` to a finite number, or null when absent or
 * unparseable.
 *
 * `waitingTime` is only typed `number` at the TS level (an assertion over an
 * unvalidated JSON response), so coerce via Number() before Number.isFinite:
 * Number.isFinite doesn't coerce, and a numeric-string wait time would
 * otherwise misclassify an operating ride. null and '' are rejected before
 * coercion because Number(null) and Number('') are both 0.
 */
export function parseStayAppWaitingTime(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Map one Stay-App attraction to a live status, mirroring what the parks'
 * shared app shows for it. Returns null when there is nothing to publish.
 *
 * The app's display rules, in order:
 *   - `temporaryClosed: true`: "temporarily closed", no wait shown, whatever
 *     `waitingTime` holds. Published as DOWN while the park is operating
 *     (the repo's convention for a ride that should be running and isn't),
 *     CLOSED otherwise: outside operating hours nothing is wrong with the ride,
 *     the whole park is shut, and the flag stays set overnight and across
 *     multi-day closures.
 *   - `waitingTime >= 0`: "<n> min". OPERATING with that standby wait.
 *   - `waitingTime -2`: "closed". CLOSED.
 *   - `waitingTime -1` / `-3`: "waiting time not available". CLOSED with no
 *     wait. The feed has no other status for these rows, and -1 is also what
 *     long-idle and removed attractions carry, so OPERATING would be a guess.
 *     Any other negative value is treated the same way.
 *   - no `waitingTime` at all (and not flagged): nothing is published.
 */
export function mapStayAppAttractionStatus(
  attraction: Pick<StayAppAttraction, 'waitingTime' | 'temporaryClosed'>,
  parkOperating: boolean,
): {status: 'OPERATING' | 'DOWN' | 'CLOSED'; waitTime?: number} | null {
  if (attraction.temporaryClosed === true) {
    return {status: parkOperating ? 'DOWN' : 'CLOSED'};
  }

  const waitingTime = parseStayAppWaitingTime(attraction.waitingTime);
  if (waitingTime === null) return null;

  if (waitingTime >= 0) return {status: 'OPERATING', waitTime: waitingTime};
  return {status: 'CLOSED'};
}

// ============================================================================
// Base Class
// ============================================================================

/**
 * Base class for Parcs Reunidos parks using the Stay-App API.
 *
 * NOT registered as a destination. Subclasses use @destinationController
 * to register individual parks.
 */
@config
class ParcsReunidosDestination extends QsmartDestination {
  /** Per-park app ID for establishment endpoint */
  @config
  appId: string = '';

  /**
   * URL of the Stay-App Weex JS bundle that carries the shared PWA bearer
   * as a build-time config constant (`i.bearerPWA={bearer:"..."}`) — a
   * static, long-lived service-account token, not something obtained via
   * login. Identical across every Parcs Reunidos / Stay-App-powered park
   * (confirmed by comparing live captures from two different park apps);
   * it only changes when Stay-App next rebuilds this shared bundle.
   * Requires the `isBundleRequest: true` header — without it the server
   * serves a different bundle variant that doesn't carry this constant.
   */
  @config
  bearerBundleUrl: string = '';

  /** Per-park establishment identifier for API header */
  @config
  stayEstablishment: string = '';

  /** Per-park calendar URL for schedule scraping */
  @config
  calendarUrl: string = '';

  /** Shared base URL for the Stay-App API */
  @config
  baseUrl: string = '';

  /** Park timezone */
  @config
  timezone: string = 'Europe/Berlin';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('STAYAPP');
  }

  /**
   * Generate cache key prefix to prevent cache collisions between parks.
   * Each park has a unique appId.
   */
  getCacheKeyPrefix(): string {
    return `parcsreunidos:${this.appId}`;
  }

  // ============================================================================
  // Header Injection
  // ============================================================================

  /**
   * Inject Authorization and Stay-Establishment headers for API requests.
   * Uses dynamic hostname matching based on configured baseUrl.
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function () {
      if (!this.baseUrl) return undefined;
      try {
        return new URL(this.baseUrl).hostname;
      } catch {
        return undefined;
      }
    },
  })
  async injectHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'Stay-Establishment': this.stayEstablishment,
    };
    // Every Stay-App endpoint requires this header, but the API rejects a
    // malformed `Bearer ` (empty token) with AUTHORIZATION_HEADER_BAD_FORMED
    // — worse than simply omitting the header and letting the request 401
    // normally — so only set it when a real token was obtained.
    try {
      const token = await this.getAccessToken();
      if (token) requestObj.headers['Authorization'] = `Bearer ${token}`;
    } catch (err: any) {
      console.warn(`[${this.constructor.name}] Stay-App bearer unavailable: ${err?.message ?? err}`);
    }
  }

  // ============================================================================
  // HTTP Fetch Methods
  // ============================================================================

  /**
   * Fetch park establishment info (name, coordinates).
   * Cached for 12 hours at HTTP level.
   */
  @http({cacheSeconds: 43200})
  async fetchEstablishment(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/api/v1/establishment/${this.appId}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch attractions list (entity data + live wait times).
   * Cached for 1 minute at HTTP level.
   */
  @http({cacheSeconds: 60})
  async fetchAttractions(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseUrl}/api/v1/service/attraction`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch calendar HTML page for schedule scraping.
   * Cached for 24 hours at HTTP level.
   */
  @http({cacheSeconds: 86400})
  async fetchCalendarHTML(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.calendarUrl,
    } as any as HTTPObj;
  }

  /**
   * Fetch the Weex JS bundle carrying the shared PWA bearer. The
   * `isBundleRequest` header and app-shaped user-agent are required —
   * without them the server serves a different bundle variant that
   * doesn't carry the `bearerPWA` config constant.
   * Cached for 24 hours at HTTP level.
   */
  @http({cacheSeconds: 86400, retries: 2})
  async fetchBearerBundle(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.bearerBundleUrl,
      headers: {
        'isBundleRequest': 'true',
        'user-agent': 'WeexStayApp(WeexStay/1.5.0) Weex/0.28.0.1',
      },
    } as any as HTTPObj;
  }

  // ============================================================================
  // Cached Getter Methods
  // ============================================================================

  /**
   * Extract the shared PWA bearer from the Weex bundle's build-time config
   * (`i.bearerPWA={bearer:"..."}`). Cached for 24 hours — this is a static,
   * long-lived token that only changes when Stay-App rebuilds the bundle,
   * not something needing frequent refresh. Throws on failure (missing
   * bearerBundleUrl, fetch failure, or the constant not being found) rather
   * than swallowing the error here — @cache/CacheLib.wrap doesn't cache a
   * thrown error, so a transient failure costs one retry, not the full
   * 24h TTL. injectHeaders() is responsible for tolerating the throw.
   *
   * Extraction is two-stage and order-independent: first isolate the
   * `bearerPWA={...}` (or `bearerPWA:{...}`) sub-object, then find `bearer`
   * within it regardless of key position — a single anchored regex on
   * `bearerPWA={bearer:"..."` would silently stop matching the moment
   * Stay-App's bundler reorders that object's keys or emits it as an
   * object-literal property instead of an assignment.
   *
   * A short-lived failure backoff (separate from the 24h success cache,
   * since CacheLib.wrap never caches a thrown error) prevents hammering
   * the bundle with a fresh ~1MB fetch on every poll cycle across all 5
   * parks if it becomes unreachable or changes shape.
   */
  @cache({ttlSeconds: 86400})
  async getAccessToken(): Promise<string> {
    if (!this.bearerBundleUrl) throw new Error('bearerBundleUrl not configured');

    const failureCacheKey = `${this.constructor.name}:bearerBundleFetchFailed:${this.bearerBundleUrl}`;
    if (CacheLib.get(failureCacheKey)) {
      throw new Error('bearer bundle fetch recently failed, backing off');
    }

    try {
      const resp = await this.fetchBearerBundle();
      const bundle = await resp.text();
      const objMatch = /bearerPWA\s*[:=]\s*\{([^}]*)\}/.exec(bundle);
      const bearerMatch = objMatch ? /bearer\s*:\s*"([^"]+)"/.exec(objMatch[1]) : null;
      if (!bearerMatch) throw new Error('bearerPWA constant not found in Weex bundle');
      return bearerMatch[1];
    } catch (err) {
      // Back off 5 minutes before retrying a failing bundle fetch, rather
      // than re-fetching ~1MB on every poll cycle during an outage.
      CacheLib.set(failureCacheKey, true, 300);
      throw err;
    }
  }

  /**
   * Get park establishment info (cached 12 hours).
   */
  @cache({ttlSeconds: 43200})
  async getEstablishment(): Promise<StayAppEstablishment['data']> {
    const resp = await this.fetchEstablishment();
    const data: StayAppEstablishment = await resp.json();
    return data?.data || {name: ''};
  }

  /**
   * Get attractions data (cached 1 minute).
   */
  @cache({ttlSeconds: 60})
  async getAttractions(): Promise<StayAppAttraction[]> {
    const resp = await this.fetchAttractions();
    const data: StayAppAttractionsResponse = await resp.json();
    return Array.isArray(data?.data) ? data.data : [];
  }

  // ============================================================================
  // Entity Building
  // ============================================================================

  async getDestinations(): Promise<Entity[]> {
    const establishment = await this.getEstablishment();
    const destinationId = `parquesreunidos_${this.appId}`;

    return [{
      id: destinationId,
      name: establishment.name || destinationId,
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: establishment.coordinates
        ? {latitude: establishment.coordinates.latitude, longitude: establishment.coordinates.longitude}
        : undefined,
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const establishment = await this.getEstablishment();
    const attractions = await this.getAttractions();

    const destinationId = `parquesreunidos_${this.appId}`;
    const parkId = `parquesreunidos_${this.appId}_park`;

    const parkEntity: Entity = {
      id: parkId,
      name: establishment.name || parkId,
      entityType: 'PARK',
      parentId: destinationId,
      destinationId,
      timezone: this.timezone,
      location: establishment.coordinates
        ? {latitude: establishment.coordinates.latitude, longitude: establishment.coordinates.longitude}
        : undefined,
    } as Entity;

    const attractionEntities = this.mapEntities(attractions, {
      idField: (item) => String(item.id),
      nameField: (item) => this.resolveAttractionName(item),
      entityType: 'ATTRACTION',
      parentIdField: () => parkId,
      destinationId,
      timezone: this.timezone,
      locationFields: {
        lat: (item: StayAppAttraction) => item.place?.point?.latitude,
        lng: (item: StayAppAttraction) => item.place?.point?.longitude,
      },
    });

    return [parkEntity, ...attractionEntities];
  }

  /**
   * Resolve attraction name from translatableName.
   * Tries 'en' first, then falls back through common languages.
   */
  private resolveAttractionName(item: StayAppAttraction): string {
    const names = item.translatableName;
    if (!names || typeof names !== 'object') return `Attraction ${item.id}`;

    const fallbackOrder = ['en', 'nl', 'de', 'fr', 'es', 'it'];
    for (const lang of fallbackOrder) {
      if (names[lang]) return names[lang];
    }

    // Return any available name
    const values = Object.values(names);
    return values.length > 0 ? values[0] : `Attraction ${item.id}`;
  }

  // ============================================================================
  // Live Data
  // ============================================================================

  protected async buildLiveData(): Promise<LiveData[]> {
    const attractions = await this.getAttractions();

    // The feed carries no park-level open flag, and the parks' own sentinel
    // values reset overnight. A posted wait on any attraction that is not
    // flagged closed is the only live evidence the park is operating right
    // now, which is what separates a temporarily closed ride (DOWN) from one
    // that is simply shut along with the rest of the park (CLOSED).
    const parkOperating = attractions.some(
      (a) => a.temporaryClosed !== true && (parseStayAppWaitingTime(a.waitingTime) ?? -1) >= 0,
    );

    const liveData: LiveData[] = [];
    for (const attraction of attractions) {
      const mapped = mapStayAppAttractionStatus(attraction, parkOperating);
      if (!mapped) continue;

      const ld = {id: String(attraction.id), status: mapped.status} as LiveData;
      if (mapped.waitTime !== undefined) {
        ld.queue = {STANDBY: {waitTime: mapped.waitTime}};
      }
      liveData.push(ld);
    }

    await this.addQsmartPrices(liveData);
    return liveData;
  }

  // ============================================================================
  // Schedules (HTML Calendar Parsing)
  // ============================================================================

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    // If no calendar URL is configured, return empty schedules
    if (!this.calendarUrl) {
      return [];
    }

    const scheduleEntries = await this.parseCalendar();
    const parkId = `parquesreunidos_${this.appId}_park`;

    return [{
      id: parkId,
      schedule: await this.addQsmartPasses(scheduleEntries),
    } as EntitySchedule];
  }

  /**
   * Parse calendar HTML to extract schedule entries.
   * Cached for 24 hours.
   */
  // cacheVersion 2: the closing time of any window running past midnight
  // changed meaning. It used to be stamped onto the opening day, which made
  // the entry close before it opened; it is now stamped onto the following
  // day. The shape is identical, so nothing detects the difference — an entry
  // cached by the old code is silently still wrong, and at a 24h TTL that is
  // a full day of an already-deployed fix doing nothing. Observed exactly
  // that on the first deploy: the corrected build kept serving the same
  // inverted rows straight out of this cache.
  @cache({ttlSeconds: 86400, cacheVersion: 2})
  async parseCalendar(): Promise<EntitySchedule['schedule']> {
    const resp = await this.fetchCalendarHTML();
    const html = await resp.text();

    // Extract labels JSON from hidden input
    // Handle both value='...' (single quotes) and value="..." (double quotes)
    const labelsMatch = html.match(/id="data-hour-labels"\s+value=["']([^"']*)["']/);
    if (!labelsMatch) return [];

    let labels: Array<Record<string, string>>;
    try {
      // Decode HTML entities (&#34; → ", &amp; → &, etc.) before JSON parsing
      labels = JSON.parse(decodeHtmlEntities(labelsMatch[1]));
    } catch {
      console.warn(`[ParcsReunidos:${this.appId}] Failed to parse calendar labels JSON`);
      return [];
    }

    // Build label lookup: single letter key -> time range string
    const labelMap = new Map<string, string>();
    for (const labelObj of labels) {
      for (const [key, value] of Object.entries(labelObj)) {
        labelMap.set(key, value);
      }
    }

    // Extract year data from hidden inputs (handle both quote styles + HTML entities)
    const yearRegex = /id="data-hour-(\d{4})"\s+value=["']([^"']*)["']/g;
    const scheduleEntries: EntitySchedule['schedule'] = [];
    let yearMatch;

    while ((yearMatch = yearRegex.exec(html)) !== null) {
      const year = parseInt(yearMatch[1], 10);
      let monthsData: Array<Record<string, string>>;
      try {
        monthsData = JSON.parse(decodeHtmlEntities(yearMatch[2]));
      } catch {
        console.warn(`[ParcsReunidos:${this.appId}] Failed to parse calendar year ${year} JSON`);
        continue;
      }

      // Process each month (0-indexed in the array)
      for (let monthIdx = 0; monthIdx < monthsData.length; monthIdx++) {
        const monthData = monthsData[monthIdx];
        if (!monthData || typeof monthData !== 'object') continue;

        const month = monthIdx + 1; // 1-indexed

        for (const [dayStr, labelKey] of Object.entries(monthData)) {
          const day = parseInt(dayStr, 10);
          if (isNaN(day) || day < 1 || day > 31) continue;

          // Some sites encode multiple sessions per day as a comma-separated
          // list of label keys. Single-key days stay a one-element array.
          const keys = String(labelKey).split(',').map(k => k.trim()).filter(Boolean);
          const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

          const emitted: Array<{openingTime: string; closingTime: string; description?: string}> = [];
          for (const k of keys) {
            const timeLabel = labelMap.get(k);
            if (!timeLabel) continue;
            if (timeLabel.toLowerCase().includes('closed')) continue;

            const hours = this.parseTimeRange(timeLabel);
            if (!hours) continue;

            emitted.push({
              openingTime: constructDateTime(dateStr, hours.open, this.timezone),
              // A window running past midnight closes on the NEXT calendar
              // day. Without this both ends were stamped onto the same date
              // and the entry came out inverted — a close before its own open.
              closingTime: constructDateTime(
                hours.closesNextDay ? shiftDateString(dateStr, 1) : dateStr,
                hours.close,
                this.timezone,
              ),
              description: this.extractLabelDescription(timeLabel),
            });
          }

          // Legacy rule: if only one session, always mark OPERATING (drop any
          // description from an event-prefix). With multiple sessions, the
          // first is OPERATING and the rest are INFO rows so downstream
          // consumers see the extra windows (parallel venues, evening
          // extensions, after-hours events).
          if (emitted.length === 1) {
            scheduleEntries.push({
              date: dateStr,
              type: 'OPERATING',
              openingTime: emitted[0].openingTime,
              closingTime: emitted[0].closingTime,
            });
          } else {
            for (let i = 0; i < emitted.length; i++) {
              const entry: EntitySchedule['schedule'][number] = {
                date: dateStr,
                type: i === 0 ? 'OPERATING' : 'INFO',
                openingTime: emitted[i].openingTime,
                closingTime: emitted[i].closingTime,
              };
              if (i > 0 && emitted[i].description) {
                entry.description = emitted[i].description;
              }
              scheduleEntries.push(entry);
            }
          }
        }
      }
    }

    return scheduleEntries;
  }

  /**
   * Parse a time range string into open/close times.
   *
   * Supported formats:
   * 1. "10am - 5pm" (AM/PM)
   * 2. "10:30 - 17:00" (24h)
   * 3. "10 tot 5u" (Dutch)
   * 4. "11 a.m. – 7 p.m." (with dots and en-dash)
   */
  private parseTimeRange(
    label: string,
  ): {open: string; close: string; closesNextDay: boolean} | null {
    const range = this.parseTimeRangeParts(label);
    if (range === null) return null;
    // ONE rule for every format, rather than a roll per branch. A close
    // strictly before its own open cannot be on the same day, whichever
    // notation produced it:
    //
    //   "12:00 - 00:00"        a midnight close, 91 of the 98 live cases
    //   "10:30 - 01:00"        into the small hours
    //   "22:00 - 03:00"        a Halloween event night
    //   "24:00 - 05:00"        constructDateTime already rolls a 24:00 OPEN,
    //                          so the close has to follow it or the entry
    //                          lands 19 hours backwards
    //
    // Equal times are deliberately NOT rolled. No live label produces one,
    // and a zero-length window is a visible oddity where a fabricated
    // 24-hour one would not be.
    const minutes = (time: string): number => {
      const [h, m] = time.split(':');
      return Number(h) * 60 + Number(m ?? 0);
    };
    return {...range, closesNextDay: minutes(range.close) < minutes(range.open)};
  }

  /**
   * The format branches. Returns wall-clock times only; whether the close
   * belongs to the next day is decided once, by parseTimeRange above.
   */
  private parseTimeRangeParts(label: string): {open: string; close: string} | null {
    // Format 4: "11 a.m. – 7 p.m." (dots in am/pm, en-dash or hyphen)
    const dotAmPmMatch = label.match(/(\d{1,2}(?::\d{2})?)\s*a\.m\.\s*[–\-]\s*(\d{1,2}(?::\d{2})?)\s*p\.m\./i);
    if (dotAmPmMatch) {
      const open = this.parseAmPmHour(dotAmPmMatch[1], 'am');
      const close = this.parseAmPmHour(dotAmPmMatch[2], 'pm');
      return {open, close};
    }

    // Format 1: "10am - 5pm" or "10:30am - 5:30pm"
    const amPmMatch = label.match(/(\d{1,2}(?::\d{2})?)\s*(am|pm)\s*[–\-]\s*(\d{1,2}(?::\d{2})?)\s*(am|pm)/i);
    if (amPmMatch) {
      const open = this.parseAmPmHour(amPmMatch[1], amPmMatch[2]);
      const close = this.parseAmPmHour(amPmMatch[3], amPmMatch[4]);
      return {open, close};
    }

    // Format 3: "10 tot 5u" (Dutch format)
    const dutchMatch = label.match(/(\d{1,2}(?::\d{2})?)\s*(?:tot|t\/m)\s*(\d{1,2}(?::\d{2})?)u?/i);
    if (dutchMatch) {
      const open = this.normalize24hTime(dutchMatch[1]);
      const close = this.normalize24hTime(dutchMatch[2]);
      return {open, close};
    }

    // Format 2: "10:30 - 17:00" (24h format)
    const h24Match = label.match(/(\d{1,2}(?::\d{2})?)\s*[–\-]\s*(\d{1,2}(?::\d{2})?)/);
    if (h24Match) {
      const open = this.normalize24hTime(h24Match[1]);
      const close = this.normalize24hTime(h24Match[2]);
      return {open, close};
    }

    return null;
  }

  /**
   * Parse an AM/PM hour string to 24h HH:mm format.
   */
  private parseAmPmHour(timeStr: string, meridiem: string): string {
    const parts = timeStr.split(':');
    let hour = parseInt(parts[0], 10);
    const minutes = parts.length > 1 ? parts[1] : '00';

    const isPm = meridiem.toLowerCase().startsWith('p');
    if (isPm && hour !== 12) hour += 12;
    if (!isPm && hour === 12) hour = 0;

    return `${String(hour).padStart(2, '0')}:${minutes}`;
  }

  /**
   * Strip the parseable time range out of a label and return what remains —
   * the human-readable session name, e.g. "Halloween Horror Festival" from
   * "Halloween Horror Festival - 22:00-03:00". Returns undefined when the
   * label is just a bare time range.
   */
  private extractLabelDescription(label: string): string | undefined {
    // Remove any am/pm time range, 24h time range, or Dutch "tot" range.
    const stripped = label
      .replace(/\d{1,2}(?::\d{2})?\s*a\.m\.\s*[–\-]\s*\d{1,2}(?::\d{2})?\s*p\.m\./i, '')
      .replace(/\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*[–\-]\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)/i, '')
      .replace(/\d{1,2}(?::\d{2})?\s*(?:tot|t\/m)\s*\d{1,2}(?::\d{2})?u?/i, '')
      .replace(/\d{1,2}(?::\d{2})?\s*(?:a|al)\s*\d{1,2}(?::\d{2})?/i, '')  // ES "12:00 a 20:00"
      .replace(/\d{1,2}(?::\d{2})?\s*[–\-]\s*\d{1,2}(?::\d{2})?/, '');
    // Clean up separators/whitespace left behind.
    const desc = stripped.replace(/^[\s\-–—:]+|[\s\-–—:]+$/g, '').trim();
    return desc.length > 0 ? desc : undefined;
  }

  /**
   * Normalize a time string (possibly without minutes) to HH:mm format.
   */
  private normalize24hTime(timeStr: string): string {
    if (timeStr.includes(':')) {
      const parts = timeStr.split(':');
      return `${parts[0].padStart(2, '0')}:${parts[1]}`;
    }
    return `${timeStr.padStart(2, '0')}:00`;
  }

}

// ============================================================================
// Park Subclasses
// ============================================================================

/** Rides sold with a fast lane: ride id in the web shop to entity id. */
const MOVIE_PARK_QSMART_RIDES: QsmartRideIds = {
  '613bf39d-370b-4f1b-a175-e5636ff149f4': '127167', // Adventure Tour
  'd92b74a5-8678-4bdd-a2f0-a5a2b6f9b5f6': '127170', // Zuma's Zoomers
  '85a46c4a-2359-43c1-a622-9ae2ae423e57': '127171', // Skye's High Flyer
  '66f19b82-f2d1-44a2-9f73-c518196c3cd2': '127172', // SpongeBob Splash Bash
  '8524bcfa-ac83-42eb-b026-349085065b26': '127173', // Sea Swing
  '5e03b14c-0e20-476e-bbe3-88f984f1544d': '127175', // Rescue 112
  'db99f653-c899-4c0b-b7df-96d0cf43992b': '127176', // Pier Side Carousel
  '296f40b0-2a57-4b52-ad44-270bf301f402': '127177', // Santa Monica Wheel
  '007dcb36-a711-4780-af0e-520648280e3d': '127181', // Backyardigans Mission to Mars
  '4e102974-6255-4791-a6c9-c2b0b69ecff8': '127182', // Avatar Air Glider
  '9d37f2f6-c419-41f6-9cf5-a04cea990388': '127183', // Splat-O-Sphere
  '8aa09f17-16d3-44b1-b4ce-bb7f7b22256c': '127184', // Stormy Cruise
  'e4311e84-232d-445b-bdd6-6f078b13f3d8': '127187', // Area 51 - Top Secret
  '88af5c65-f1aa-48cd-a960-283de15e8c10': '127188', // Star Trek™: Operation Enterprise
  'ea00406a-800e-43e7-840b-a60c68d4bedc': '127189', // The High Fall
  '511868ff-6c8b-42c4-912b-3f4b024046f4': '127190', // The Bandit
  'aaa39470-4e31-40ba-bf47-55383ff59e32': '127191', // Van Helsing's Factory
  '9edaaca0-f5af-4a73-a660-183802ec1f94': '127192', // Side Kick
  '28332bc9-ae72-4148-b431-eff35fd5a402': '127193', // Crazy Surfer
  'ba4bf806-7600-4700-8436-03ff91250548': '127194', // Excalibur - Secrets of the Dark Forest
  'a8f9fc15-0530-4353-b856-6ad89f1f9fcd': '127195', // Dora’s Big River Adventure
  'c268616e-0715-4899-b7ef-dcf0942496c1': '127196', // Ghost Chasers
  'af539fe1-50c5-44f8-b7dd-471e6cce1471': '127197', // NYC Transformer
  '4ebfc62b-24a4-4c09-8c0b-fca7d48f0344': '127198', // Time Riders
  '5d6012a3-1f14-4494-a033-334c1b61ce77': '127199', // Jimmy Neutron’s Atomic Flyer
  'a8511478-3d27-4ed5-b137-74b2caadeef2': '127200', // Fairy World Spin
  '403020ec-7f3a-4cf1-af3f-463ddb96272e': '313427', // Movie Park Studio Tour
  '907dc410-e875-4e91-9109-b67c684bc2a3': '360931', // Iron Claw
  '1431e8e6-b347-465e-870e-cd383de9dc8d': '638523', // Teenage Mutant Ninja Turtles: License to Drive
  '90197659-d902-4f3b-9b36-a45e73c83090': '942572', // Journey to the Forbidden Chamber
};

/** Products in the web shop that are not a fast lane for a ride. */
const MOVIE_PARK_QSMART_IGNORE = [
  // Haunted houses and shows.
  '01730205-1f1d-4664-a3f1-c77cb6e40251', // Hell House
  '112ace80-56d2-4b40-933a-2f4e65b38f99', // PHOBIA – The Live Horror Game Show
  '1357550d-2fca-42e2-953e-1ea01eb87321', // The Slaughterhouse
  '20f39a01-438e-4119-8075-af5d787e8ecb', // Murder Museum
  '29483c09-b09d-4bd1-95c7-285bd9cd7969', // A Quiet Place
  '76414b8f-ec5a-4684-9e43-870b47f96442', // Blood Moon Trailer Park
  '8a2bb30a-e4fa-497f-9db3-3c2f02d4c7cd', // Unhallowed 2 Show
  '91873225-47b6-4014-995a-6f7cc39aabfc', // Jason Universe
  'ccbdb821-2479-4f91-b87b-76c602e9f929', // Final Stop
  'e2006c5a-dab0-479b-81c8-54546ffce96f', // Circus of Freaks - Welkom bij de nieuwe show
  'e2d33be1-6b62-468e-bae7-e01ad0741f39', // Hostel
  'e46048a9-002c-41a0-8a54-95ed28117c78', // Ahoj-Brause Horror Lab
];

/**
 * Movie Park Germany - Bottrop, Germany
 */
@destinationController({category: ['Parcs Reunidos', 'Movie Park Germany']})
export class MovieParkGermany extends ParcsReunidosDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.timezone = 'Europe/Berlin';
    this.addConfigPrefix('MOVIEPARKGERMANY');
    this.qsmartName = 'Speedy Pass';
    this.qsmartRides = MOVIE_PARK_QSMART_RIDES;
    this.qsmartIgnore = MOVIE_PARK_QSMART_IGNORE;
  }
}

/** Rides sold with a fast lane: ride id in the web shop to entity id. */
const BOBBEJAANLAND_QSMART_RIDES: QsmartRideIds = {
  '221b6d73-59f3-4caa-9af0-e7c1f1b98b12': '177832', // El Paso
  'a8446aec-8e62-4588-b619-ae4b17cd4ba5': '177839', // Reuzenrad
  '53744f09-5168-4786-8b5e-2bc33ba42b2f': '177841', // King Kong
  '35d54144-4f5c-484e-bd1e-2999c73a50ef': '177846', // Wild Water Slide
  '200fc50c-073e-4a08-81e7-85caf5fceee0': '177847', // Oki Doki
  '334cc6ae-3e8a-4e77-a824-cc73157a47c1': '177849', // Kettingmolen
  '0c7b2ba6-9b80-4e3b-84a8-9933af537fc0': '177850', // Terra Magma
  'a4b6cace-d31e-4de3-9c21-8ab29dc4144c': '177851', // Bob Express
  'd232696f-56a4-48cf-82a9-98bd4264f8cd': '177854', // Dreamcatcher
  'ff4573c0-2e8f-40e7-a4d8-8fa6d63b153c': '177855', // Fury
  '39a17bc3-ac3b-45ef-9070-3e9727ebbf81': '177857', // Revolution
  'c640eb03-f0d6-463c-90b4-4ef00007df20': '177858', // Typhoon
  '89db572b-9c0f-47ad-9507-f4a7bc8fefea': '177859', // Sledge Hammer
  '73d82281-af11-491b-afba-8470c203b5c3': '177860', // Speedy Bob
  '67f95748-1b92-42b5-8668-3a0029a6d491': '177861', // Naga Bay
  '5e63478d-b16d-4a53-9931-eadd9928f360': '177862', // El Rio
};

/** Products in the web shop that are not a fast lane for a ride. */
const BOBBEJAANLAND_QSMART_IGNORE = [
  // Haunted houses.
  '3e7de4fc-c205-4386-8090-e8e7acbb64d0', // Next of Kin
  '43a28424-6e08-4358-81a2-f2d36832565d', // Yummy | Met versnelde toegang
  '4f0f1ad5-259a-41ec-8079-78f985277c77', // Texas Butcher | Met versnelde toegang
  '8fb86ae3-4c93-41a9-9b37-529da2b391fa', // Monastery | Met versnelde toegang
  'aed8b9e2-929b-4778-85fb-7168baf817b0', // Wrecked
  'baec7d99-7d35-4782-95c3-296e80d45b0a', // Bazaar Bizarre | Met versnelde toegang
  'c77d8d58-b681-4d16-8319-75b20f75c7a1', // Alice In Horrorland
  // Passes for the haunted houses only.
  '4e1655ca-7eef-4f18-ad61-1ae9462d09c7', // Horror Speedy Pass: 2 Spookhuizen
  'daac1333-8643-4871-8541-4a34bb7f3097', // Horror Speedy Pass: 3 Spookhuizen
  '9f1ac037-8d0a-49c4-97ae-dbfb37092356', // Horror Speedy Pass: 6 Spookhuizen
];

/**
 * Bobbejaanland - Lichtaart, Belgium
 */
@destinationController({category: ['Parcs Reunidos', 'Bobbejaanland']})
export class Bobbejaanland extends ParcsReunidosDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.timezone = 'Europe/Brussels';
    this.addConfigPrefix('BOBBEJAANLAND');
    this.qsmartName = 'Speedy Pass';
    this.qsmartRides = BOBBEJAANLAND_QSMART_RIDES;
    this.qsmartIgnore = BOBBEJAANLAND_QSMART_IGNORE;
  }
}

/**
 * Maps Mirabilandia's own wait-time feed keys to Stay-App attraction IDs
 * (which are the entity IDs this destination publishes).
 *
 * The two systems are unrelated, so this table is the join between them. It was
 * built by matching the feed's per-area display names against the Stay-App
 * `translatableName` values; 32 of the 33 non-seasonal keys matched 1:1.
 *
 * Deliberate non-1:1 entries:
 *  - `oil_tower` — the feed publishes ONE queue for what Stay-App models as two
 *    entities (Oil Tower 1 + 2). The towers share a single queue line, so the
 *    same wait applies to both.
 *
 * Keys intentionally absent:
 *  - The Halloween Horror Festival mazes (llorona, acid_rain, hypnotic_circus,
 *    apartment, camera_meraviglie, mini_zombie, paranormal) exist only in the
 *    feed — Stay-App has no entity for them, so there is nothing to attach live
 *    data to. They sit behind `halloween_open` and are `closed: 1` off-season.
 *
 * Stay-App entities with no feed key (Dino Games, Motion Sphere, Splish Splat,
 * Giochi a premio, PAW Patrol Adventure Bay, Campo Sioux, Fort Alamo) are play
 * areas and arcades with no queue, and correctly receive no live data.
 */
const MIRABILANDIA_WAIT_TIME_ENTITY_IDS: Record<string, readonly string[]> = {
  aquila: ['126252'],
  autosplash: ['126257'],
  balloons: ['584653'],
  bicisauro: ['126032'],
  bikini: ['584644'],
  blu_river: ['126248'],
  buffalo_bill: ['126251'],
  carousel: ['584646'],
  cowabunga: ['584642'],
  desmo_race: ['126292'],
  diavel_ring: ['125994'],
  divertical: ['126291'],
  dora_train: ['584655'],
  el_dorado_falls: ['126250'],
  eurowheel: ['126026'],
  gold_digger: ['126254'],
  i_speed: ['126284'],
  jellyfish: ['584645'],
  katun: ['126283'],
  kiddy_monster: ['125992'],
  master_thai: ['126249'],
  monosauro: ['126001'],
  oil_tower: ['126289', '126287'],
  patrol: ['584650'],
  raptotana: ['126150'],
  raratonga: ['126255'],
  reptilium: ['125997'],
  reset: ['126256'],
  rexplorer: ['126149'],
  rio_bravo: ['126253'],
  rubble: ['584648'],
  simulatori: ['126282'],
  torri_geronimo: ['126047'],
  twd: ['303683'],
};

/**
 * Classify a feed note into a live status.
 *
 * Notes replace `wait_time` entirely, so their only job is to distinguish a
 * ride that is out of service from one that simply hasn't opened yet. The park
 * writes three shapes, seen live: a delayed opening ("dalle 11.30" /
 * "opening at 11.30", punctuation varies between `.` and `:`), an explicit
 * "Attualmente chiuso" / "Currently closed", and "Non disponibile" /
 * "Not available".
 *
 * Only the last maps to DOWN — it is the park's own wording for a ride that
 * should be running and isn't. A delayed opening is a ride that is scheduled to
 * open later today, which is CLOSED, not broken. Anything unrecognised falls
 * back to CLOSED rather than DOWN: an unknown note is not evidence of a
 * breakdown, and inventing one would be worse than reporting a closure.
 */
function classifyMirabilandiaNote(note: string): 'CLOSED' | 'DOWN' {
  return /\b(non disponibile|not available)\b/i.test(note) ? 'DOWN' : 'CLOSED';
}

/**
 * The ride's note, or null when it has none.
 *
 * Either language may be present. A non-string or blank note is no note, so
 * malformed JSON can never throw from `.trim()` or pass as an announcement.
 */
function codeattrNote(item: CodeattrAttraction): string | null {
  for (const raw of [item.note_en, item.note_it] as unknown[]) {
    if (typeof raw === 'string' && raw.trim()) return raw;
  }
  return null;
}

/**
 * The ride's wait in minutes, or null when it carries none.
 *
 * `wait_time` is unvalidated JSON: only a number or a numeric string counts,
 * and only when finite and non-negative. `''`, `' '`, `null`, booleans and
 * arrays are rejected before `Number()`, which would turn them into 0 or 1.
 */
function codeattrWaitMinutes(item: CodeattrAttraction): number | null {
  const raw = item.wait_time as unknown;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * How recent `attrazioni.json`'s own `timestamp` must be for its contents to
 * count as a live observation when the park's hours are unknown. The feed
 * usually rebuilds about every 10 minutes, so this allows one missed rebuild.
 */
const CODEATTR_LIVE_MAX_AGE_MS = 20 * 60 * 1000;

/**
 * The same limit inside the park's scheduled hours. Rebuilds have been seen
 * more than 20 minutes apart during an evening, and each such gap flipped the
 * whole park to CLOSED until the next rebuild. Within published hours a feed
 * up to an hour old still overrules the flag; a feed older than that is a stale
 * feed, not evidence the park shut.
 */
const CODEATTR_IN_HOURS_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Whether `nowMs` falls inside a published window of the park's own schedule.
 *
 * Any entry with both times counts: the first window of a day is OPERATING and
 * later sessions (an evening event) are INFO rows. `unknown` when the schedule
 * is empty or none of its entries has usable times, so a calendar that failed
 * to parse is never read as "closed all day".
 */
export function scheduledStateAt(
  schedule: EntitySchedule['schedule'] | undefined,
  nowMs: number,
): 'open' | 'closed' | 'unknown' {
  let usable = 0;
  for (const entry of schedule ?? []) {
    const open = Date.parse(entry?.openingTime ?? '');
    const close = Date.parse(entry?.closingTime ?? '');
    if (!Number.isFinite(open) || !Number.isFinite(close) || close <= open) continue;
    usable++;
    if (nowMs >= open && nowMs < close) return 'open';
  }
  return usable ? 'closed' : 'unknown';
}

/** How far ahead of our clock a feed `timestamp` may be: clock skew, no more. */
const CODEATTR_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Whether the attraction feed shows the park trading, which overrules a stale
 * `info.json`.
 *
 * `isopen` is a separate flag in `info.json` that is not regenerated with the
 * ride feed, and the microsite treats it as "the wait-time service is
 * unavailable" rather than as park hours. It has been seen left at `false` for
 * a whole open day while `attrazioni.json` kept rebuilding with real waits and
 * "opening at 16" notes. Believing the flag then reports a trading park as
 * entirely closed.
 *
 * Both conditions are required, so a genuinely shut park still reads as shut:
 *  - the feed's own `timestamp` is recent. A feed that stopped rebuilding
 *    holds whatever waits it last had, which are not evidence of anything;
 *  - at least one ride we publish is taking guests: not `closed: 1`, no note,
 *    and a valid `wait_time`. Feed-only keys (the seasonal mazes) do not count,
 *    and a note-only feed ("Currently closed") agrees with the flag.
 *
 * `timestamp` is `YYYY-MM-DD HH:mm:ss` in the park's local time. A missing,
 * malformed or impossible one never overrules the flag.
 */
export function codeattrFeedShowsTrading(
  payload: CodeattrAttractionsResponse | undefined,
  nowMs: number,
  timezone: string,
  maxAgeMs: number = CODEATTR_LIVE_MAX_AGE_MS,
): boolean {
  const ts = payload?.timestamp;
  const m = typeof ts === 'string'
    ? /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(ts)
    : null;
  if (!m) return false;
  // constructDateTime throws on an out-of-range minute or second. It rolls an
  // hour of 24-47 onto the next day, and an impossible date like 31 Sep onto a
  // real one, so the date must also survive the round trip.
  let generatedMs: number;
  try {
    generatedMs = Date.parse(constructDateTime(m[1], m[2], timezone));
  } catch {
    return false;
  }
  if (!Number.isFinite(generatedMs)) return false;
  if (formatInTimezone(new Date(generatedMs), timezone, 'iso').slice(0, 10) !== m[1]) return false;
  const ageMs = nowMs - generatedMs;
  if (ageMs > maxAgeMs || ageMs < -CODEATTR_MAX_FUTURE_SKEW_MS) return false;

  const attrazioni = payload?.attrazioni ?? {};
  return Object.keys(MIRABILANDIA_WAIT_TIME_ENTITY_IDS).some((key) => {
    const item = attrazioni[key];
    if (!item || typeof item !== 'object' || item.closed === 1) return false;
    return codeattrNote(item) === null && codeattrWaitMinutes(item) !== null;
  });
}

/**
 * Mirabilandia - Ravenna, Italy
 *
 * Wait times do NOT come from Stay-App. Mirabilandia's Stay-App establishment
 * publishes no `waitingTime` field at all — confirmed over a full operating day
 * against a sibling park on the same credential — so the inherited
 * `buildLiveData()` emits nothing for this park.
 *
 * The park runs its own wait-time microsite instead, which the official app
 * opens in a webview via Stay-App's generic `WAITING_TIME_BUTTON_LINK`
 * establishment string. This class overrides `buildLiveData()` to read that
 * feed and join it back onto the Stay-App entity IDs.
 */
@destinationController({category: ['Parcs Reunidos', 'Mirabilandia']})
export class Mirabilandia extends ParcsReunidosDestination {
  /**
   * Base URL of the park's wait-time microsite (the directory containing
   * `attrazioni.json` and `info.json`). No live data is emitted when unset.
   */
  @config
  waitTimesUrl: string = '';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.timezone = 'Europe/Rome';
    this.addConfigPrefix('MIRABILANDIA');
  }

  /**
   * Fetch the park's per-attraction wait-time feed.
   *
   * Cached 30s, matching the microsite's own `REFRESH_INTERVAL`. The feed
   * itself regenerates roughly every 60s (measured), so this over-polls
   * about 2x — deliberately: aligning to 60s risks landing just before a
   * regeneration and carrying an almost-120s-old wait time.
   *
   * The origin sends no `Cache-Control` and sits behind no CDN, so unlike the
   * app — which appends a `?_=<epoch>` cache-buster to defeat webview
   * caching — the bare URL is safe here. Verified: bare and cache-busted
   * requests return identical `timestamp` values across successive polls.
   */
  @http({cacheSeconds: 30})
  async fetchWaitTimes(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.waitTimesUrl.replace(/\/+$/, '')}/attrazioni.json`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch the microsite's park-level open/closed flag.
   *
   * Separate from the attraction feed because the park publishes it separately.
   * When `isopen` is false the microsite hides every wait time regardless of
   * what `attrazioni.json` still contains, but the flag is not regenerated with
   * the ride feed, so a fresh ride feed overrules it: see
   * `codeattrFeedShowsTrading`.
   */
  @http({cacheSeconds: 30})
  async fetchWaitTimesInfo(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.waitTimesUrl.replace(/\/+$/, '')}/info.json`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Whether a fresh ride feed overrules `isopen: false`, judged against the
   * park's own published hours:
   *  - inside a scheduled window, a feed up to an hour old overrules it;
   *  - outside every window, nothing does. The park is shut on its own
   *    schedule, whatever waits the feed is still holding after close;
   *  - with no usable schedule (no calendar configured, or it failed), the
   *    stricter 20-minute rule applies on its own.
   */
  private async rideFeedOverrulesShutFlag(
    payload: CodeattrAttractionsResponse,
    nowMs: number,
  ): Promise<boolean> {
    let state: 'open' | 'closed' | 'unknown' = 'unknown';
    if (this.calendarUrl) {
      try {
        state = scheduledStateAt(await this.parseCalendar(), nowMs);
      } catch {
        // A calendar failure must not cost the live data; judge on the feed.
      }
    }
    if (state === 'closed') return false;
    const maxAgeMs = state === 'open' ? CODEATTR_IN_HOURS_MAX_AGE_MS : CODEATTR_LIVE_MAX_AGE_MS;
    return codeattrFeedShowsTrading(payload, nowMs, this.timezone, maxAgeMs);
  }

  protected async buildLiveData(): Promise<LiveData[]> {
    // Without the feed there is no wait-time source at all for this park —
    // Stay-App carries none — so emit nothing rather than a page of guesses.
    if (!this.waitTimesUrl) return [];

    let info: CodeattrInfo;
    let payload: CodeattrAttractionsResponse;
    let attractions: Record<string, CodeattrAttraction>;
    try {
      const [infoResp, waitResp] = await Promise.all([
        this.fetchWaitTimesInfo(),
        this.fetchWaitTimes(),
      ]);
      info = (await infoResp.json()) as CodeattrInfo;
      payload = (await waitResp.json()) as CodeattrAttractionsResponse;
      attractions = payload?.attrazioni ?? {};
    } catch (err: any) {
      // Emitting nothing lets the previous values age out honestly. Emitting a
      // fabricated status here would overwrite good data from a healthy poll.
      console.warn(`[${this.constructor.name}] wait-time feed unavailable: ${err?.message ?? err}`);
      return [];
    }

    // `isopen: false` closes every ride, unless a fresh ride feed shows the
    // park trading: the flag is not regenerated with the feed and can be stale.
    const parkShut = info?.isopen === false
      && !(await this.rideFeedOverrulesShutFlag(payload, Date.now()));

    const liveData: LiveData[] = [];
    const push = (entityIds: readonly string[], build: (id: string) => LiveData) => {
      for (const id of entityIds) liveData.push(build(id));
    };

    for (const [key, entityIds] of Object.entries(MIRABILANDIA_WAIT_TIME_ENTITY_IDS)) {
      const item = attractions[key];
      if (!item) continue;

      // The park is shut: every ride it lists is closed, which is a current
      // observation and not a stale one, so say so rather than going quiet and
      // letting the entities rot on the dashboard.
      if (parkShut) {
        push(entityIds, (id) => ({id, status: 'CLOSED'}) as LiveData);
        continue;
      }

      // `closed: 1` removes the attraction from the microsite's UI entirely —
      // it is not part of today's line-up (off-season mazes, rides not opening
      // at all today). Still CLOSED rather than skipped: we know its current
      // state, and skipping would strand its last live value.
      if (item.closed === 1) {
        push(entityIds, (id) => ({id, status: 'CLOSED'}) as LiveData);
        continue;
      }

      // A note replaces the wait time; check it before `wait_time` so a ride
      // that is out of service is never reported as a zero-minute walk-on.
      const note = codeattrNote(item);
      if (note) {
        const status = classifyMirabilandiaNote(note);
        push(entityIds, (id) => ({id, status}) as LiveData);
        continue;
      }

      // The same parse the trading check uses, so a wait that counts as
      // evidence is always one that gets published.
      const waitTime = codeattrWaitMinutes(item);
      if (waitTime === null) continue;

      push(entityIds, (id) => ({
        id,
        status: 'OPERATING',
        queue: {STANDBY: {waitTime}},
      }) as LiveData);
    }

    return liveData;
  }
}

/** Rides sold with a fast lane: ride id in the web shop to entity id. */
const PARQUE_DE_ATRACCIONES_QSMART_RIDES: QsmartRideIds = {
  'a9b0d370-c326-42d6-a902-0eda17a647ba': '117260', // Los Rápidos
  'd05c3384-6128-49dc-a8fb-c129cec1725c': '117464', // La Jungla
  'f257b335-fc41-480e-9eb7-f2ecde4270fb': '117465', // Tiovivo
  'a7696fd9-425b-486e-92a9-7307c9fd1bee': '117467', // Zeppelin
  '9dff97c9-1bcb-4cbb-8eb1-18cf5e54b663': '117469', // Tifón
  'ae246720-3d8a-4dff-b3df-1063cdf0a4ab': '117471', // Vértigo
  '0d73f7b0-6ce3-4a33-9c8e-ddb296483bea': '117472', // TNT - Tren de la Mina
  '86bcbc9c-b556-4f09-93f4-e30b5035e4e4': '117473', // Aserradero
  '84ab1f5e-5874-4f5d-a3ad-867395fdf730': '117474', // Los Fiordos
  '4cb69408-f0b3-457b-a369-b8a51040b8a7': '117475', // Rotor
  '3552a237-4cff-47d6-a143-cef8ba581fc0': '117476', // Sillas Voladoras
  '68afc3d2-97c9-468a-abfb-6d04bddbb284': '117478', // Abismo
  '64555f9a-cc64-4d5d-bf31-5035f1471e95': '117479', // Lanzadera
  '9123f2bd-fd93-468f-9991-18191178d9e0': '117480', // Tornado
  'ae6e88d4-88ff-490d-ab26-a2aae6f75b83': '117481', // Star Flyer
  'd4075c12-3b0d-43e1-b28f-aa3b1f88e8ac': '117482', // Top Spin
  '56031f0e-94bf-4d73-be0f-6c92f538d88e': '117483', // La Máquina
  '11ddbad5-3534-48f2-ad13-0841a1eca62a': '117484', // Tarántula
  '81d5c40d-c414-471a-9e33-2a0ece8142b3': '117485', // Patrulla Canina
  '8dfef6d6-8f54-4098-b919-206988a8e529': '117486', // Splash Bash
  'ea68fe8e-5684-4e94-b08a-91472448eeb7': '117487', // Hero Spin
  '1bc155ad-a973-4032-97a2-00c65ad70a39': '117488', // Nickelodeon Express
  'e3de6c81-ae75-4775-af85-f385cab63744': '117493', // Padrinos Voladores
  '5bab3025-5f95-48a2-81f2-74dbdaa72a15': '117494', // La Aventura de Dora
  '9b638613-c3e1-4772-bef8-116391b1ec72': '117495', // Magneto de Jimmy Neutron
  '5f5853ed-bf0b-46fb-8783-1b0f9bc73eee': '117496', // Cazamedusas de Patricio
};

/** Products in the web shop that are not a fast lane for a ride. */
const PARQUE_DE_ATRACCIONES_QSMART_IGNORE = [
  // Haunted houses.
  '018ab8f0-d626-4d33-90c4-07486723e461', // El Templo de Shanarkay
  '3e49057a-b0d8-4978-bdef-fb5270d63d62', // La Piramide Maldita
  '9749d2de-a71a-4f13-8110-c926be5f7422', // El viejo caserón
  'de021fb4-fb58-437b-b8e7-a9d7e0e07488', // El Castillo Misterioso
  'e13ef85c-4d32-41a4-9220-db5be500471d', // Nosferatu
  'ec05a6ff-dd7e-4522-99c1-0f706c4eb9ef', // Un Laboratorio Muy Loco
  // Passes for the haunted houses only.
  '32b71615-9f7b-4da9-8e0f-752b460a57f2', // Pack 3 Pasajes del Terror
];

/**
 * Parque de Atracciones Madrid - Madrid, Spain
 */
@destinationController({category: ['Parcs Reunidos', 'Parque de Atracciones Madrid']})
export class ParqueDeAtraccionesMadrid extends ParcsReunidosDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.timezone = 'Europe/Madrid';
    this.addConfigPrefix('PARQUEDEATRACCIONESMADRID');
    this.qsmartName = 'Speedy Pass';
    this.qsmartRides = PARQUE_DE_ATRACCIONES_QSMART_RIDES;
    this.qsmartIgnore = PARQUE_DE_ATRACCIONES_QSMART_IGNORE;
  }
}

/** Rides sold with a fast lane: ride id in the web shop to entity id. */
const PARQUE_WARNER_QSMART_RIDES: QsmartRideIds = {
  'aa82aab8-59c0-4415-9e02-4b4554891f17': '106996', // Academia de pilotos Baby Looney Tunes
  '6dd2db10-f59c-4bf3-80d2-a87b90a0832e': '107000', // Cine Tour
  '771190e2-e5c9-40ea-9bd7-79109446fb48': '107001', // La Aventura de Scooby-Doo
  '56f3db08-26f7-4677-b59b-31e77073545d': '107003', // ¡A Toda Máquina!
  'a5ce515c-366e-45cf-a3da-6cb3f50024f5': '107004', // Looney Tunes Correo Aéreo
  '797e4fb6-615c-4a1f-9082-6c5b22eb4c84': '107006', // La Captura de Gossamer
  'f8f2aa7c-2168-4c7a-918a-412067f8fbd3': '107010', // Cartoon Carrousel
  '75b9070a-beda-4c0e-89f7-cbd83e9f6adb': '107014', // Correcaminos Bip Bip
  'b988f5e7-4c8c-4fa6-a715-b1558c1f5e79': '107015', // Hotel Embrujado
  '2c291a26-410c-49f1-9960-bfd67327abbe': '107016', // Tom & Jerry Picnic en el Parque
  '3fd7f562-2db8-4d89-aa25-e25b69703b92': '107017', // OSO YOGUI
  '598131ad-e132-4c08-b2fc-927cce6fb33b': '107018', // Los Carros de la Mina
  'dc04a2aa-dd03-46a4-9f1e-2b1214d4cf9b': '107020', // The Joker Coches de Choque
  'a991fd27-4b7c-4081-b848-3d8c4deb66b0': '107043', // Cataratas Salvajes
  '8ba2ab71-1417-4d78-a20e-31570bb5f10c': '107044', // Río Bravo
  'b35f5840-c937-43c5-a87d-827407110bec': '107045', // Mr. Freeze Fábrica de Hielo
  'f44c8857-b3be-4de8-9933-7e44b704ab31': '107046', // Rápidos ACME
  'bd4b401e-9895-423a-a2e6-4b1c90bbc690': '107048', // Superman™: Atracción de Acero
  '9a030b31-37b0-456c-90d0-48ce56182aab': '107049', // Coaster Express
  'ff4d405c-e919-4219-9b4d-377ac0c023dd': '107050', // Shadows of Arkham
  '0be0d53c-b7cf-44fb-bb1f-be40bfbe9194': '107051', // La Venganza del Enigma
  '488c1ade-7a26-435a-a2f8-e2c18b11f744': '107052', // Lex Luthor Invertraton
  '912effc6-6520-4679-a7c4-2e560185ab8e': '375413', // Batman Gotham City Escape
  'ecd647af-8d6d-4d48-9e66-9ed7dd16c0a0': '423415', // Stunt Fall
};

/** Products in the web shop that are not a fast lane for a ride. */
const PARQUE_WARNER_QSMART_IGNORE = [
  // Haunted houses, Christmas activities and shows.
  '318b8035-1006-4cec-ab92-45580f255856', // [HSN] LA MALDICIÓN DE RÍO BRAVO
  '3f2b0512-6ca9-4e8b-81e8-2dd250f7112e', // CRIME ALLEY: NIGHT OF CHAOS
  '6104eab7-b99e-4ea7-ac50-08644c11fa7f', // [HSN] CRIME ALLEY: NIGHT OF CHAOS
  '781dca88-ba71-4ae1-bb9d-e33b5b55aefb', // [HSN] EXPEDIENTES WARREN
  '7dc72db5-816a-4a8b-ba3f-a5197a421f6f', // [HSN] THE HUNT CLUB
  '9adb5f7c-8377-4178-9afa-c5e92a003fc8', // IT EXPERIENCE
  '9e6facbe-787a-45fa-b257-563544cb1fd8', // [HSN] LA MONJA
  '9effdd73-9cde-4df5-92c5-754b178b3bbc', // LA MONJA
  'a64f63df-9782-46f5-a0a3-c365ce3c3d31', // [HSN] LA LLORONA
  'baa9e00b-c64b-44a3-a55d-44f5c14ec951', // EXPEDIENTES WARREN
  'dfe7eaf3-1a49-40b4-9097-1cf1b687cee6', // [HSN] ARKHAM
  'f8977044-e94a-4ac1-9b5f-f780523b7307', // [HSN] IT EXPERIENCE
  '3e0b25bc-4d81-4195-8f4e-fc35b67e457f', // El taller de Papá Noel
  'bf6a242c-cce0-4b30-ad6f-e86e7e4d4871', // ACME Factory: Christmas Candies
  'f1f5e9b1-5326-4e83-8a68-dabb6960d3b5', // Los Reyes Magos
  'be6966f8-ad38-451b-88af-9b054db9e678', // Looney Tunes: Dance Festival
  '5bfe08b4-d20c-43e5-8a46-c404562f1ddb', // Justice League: Rise of the Penguin
  '2f141a09-94be-48db-b8a2-9b143c1aa287', // The Santa's Magical Bell
  'eb50506f-527e-42e2-80d5-8cb5535367c2', // El Reino de Cristal
  '8a216b87-2fd2-488e-87b3-9161e7eb44b4', // DC Super-Villains Stunt Show
  // Passes for the haunted houses only.
  '1ae0a966-3b08-4eb9-ab81-073b12305d85', // PACK HSN - TODOS LOS PASAJES
];

/**
 * Parque Warner Madrid - Madrid, Spain
 */
@destinationController({category: ['Parcs Reunidos', 'Parque Warner Madrid']})
export class ParqueWarnerMadrid extends ParcsReunidosDestination {
  constructor(options?: DestinationConstructor) {
    super(options);
    this.timezone = 'Europe/Madrid';
    this.addConfigPrefix('PARQUEWARNERMADRID');
    this.qsmartName = 'Pase Correcaminos';
    this.qsmartRides = PARQUE_WARNER_QSMART_RIDES;
    this.qsmartIgnore = PARQUE_WARNER_QSMART_IGNORE;
  }
}

export {ParcsReunidosDestination};
