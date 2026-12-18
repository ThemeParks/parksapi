import {Destination, DestinationConstructor} from '../../destination.js';

import {cache, CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {bypassHttpCache} from '../../httpCacheBypass.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {
  Entity,
  LiveData,
  EntitySchedule,
} from '@themeparks/typelib';
import {constructDateTime, hostnameFromUrl, addDays, formatDate} from '../../datetime.js';
import crypto from 'node:crypto';

// ── Constants ───────────────────────────────────────────────────────────────

const DESTINATION_ID = 'futuroscopedestination';
const PARK_ID = 'futuroscope';
const TIMEZONE = 'Europe/Paris';
const FALLBACK_APP_VERSION = '4.1.10';

/** How long a POI list that passed the partial-list check is trusted. */
const POI_TTL_SECONDS = 60 * 60 * 12;
/**
 * How long an answer that did NOT pass the check is kept before the API is
 * asked again: a fallback to the last good list, or a first answer with
 * nothing to compare it against.
 */
const POI_RETRY_SECONDS = 60 * 5;
/**
 * The last POI list that passed the partial-list check. Registered as
 * persistent state in `cacheKeys.ts`, so a routine cache flush keeps it.
 */
export const POI_LAST_GOOD_KEY = 'futuroscope:poi:lastGood';
/**
 * How long the last good list outlives the last answer that replaced it.
 * A list the live feed vouches for replaces it at once, removals included.
 * While the live feed is unavailable, only the comparison guards it, so a
 * genuine removal of a whole space looks partial and the list stops being
 * rewritten; once it expires the next answer is accepted. That bounds how long
 * such a removal keeps showing the old attractions.
 */
const POI_LAST_GOOD_TTL_SECONDS = 60 * 60 * 24 * 7;
/**
 * An answer with fewer attractions than this share of the last good list is
 * treated as partial. Written as a fraction of 10 so the comparison stays in
 * integers: exactly 70% passes.
 */
const POI_MIN_ATTRACTION_TENTHS = 7;
/**
 * The share of the live feed's active ids (status other than 0) that a POI
 * list must contain to be trusted as complete. The realtime endpoint lists
 * every POI the park reports on, independently of the POI endpoint, so it is
 * a reference that needs no earlier POI answer. Set below 1 on purpose: a
 * full list has been seen to miss the odd live id.
 */
export const POI_MIN_LIVE_COVERAGE = 0.9;

// ── Types ────────────────────────────────────────────────────────────────────

export interface FuturoscopePOIItem {
  id: number;
  title: string;
  type: string;
  /** Not currently sent by the API, so the SHOW branch below does not fire. */
  theme?: string;
  /** Which part of the resort the POI belongs to (one value per area). */
  space?: string;
  latitude?: string | number | null;
  longitude?: string | number | null;
}

interface FuturoscopePOIResponse {
  poi: FuturoscopePOIItem[];
}

/** What `getPOIData` returns: the list, and whether it can be trusted for long. */
interface FuturoscopePOIResult extends FuturoscopePOIResponse {
  /**
   * True only when a fresh answer covered the live feed (see `liveCoverage`).
   * False for a fallback to the last good list, and for any answer accepted
   * while the live feed was unavailable. Sets the cache lifetime.
   */
  complete: boolean;
}

const isAttraction = (poi: FuturoscopePOIItem): boolean => poi?.type === 'attraction';

/**
 * Why a fresh POI list looks partial next to the last good one, or `null` when
 * it does not.
 *
 * The API sometimes answers with a short list: whole spaces (the `space`
 * field) missing, or only a handful of items. Two checks, on attractions only:
 * - every space that had an attraction in the last good list still has one;
 * - the attraction count is at least 70% of the last good count.
 *
 * The space check is skipped when no attraction in the fresh list carries a
 * `space` at all, so the API dropping the field cannot fail every answer; the
 * count check still applies.
 */
export function findPartialPOIReason(
  fresh: FuturoscopePOIItem[],
  lastGood: FuturoscopePOIItem[],
): string | null {
  const freshAttractions = fresh.filter(isAttraction);
  const lastAttractions = lastGood.filter(isAttraction);

  const spacesOf = (list: FuturoscopePOIItem[]) => new Set(
    list.map((p) => p.space).filter((s): s is string => typeof s === 'string' && s !== ''),
  );
  const freshSpaces = spacesOf(freshAttractions);
  if (freshSpaces.size > 0) {
    const missing = [...spacesOf(lastAttractions)].filter((s) => !freshSpaces.has(s));
    if (missing.length > 0) {
      return `no attractions in space(s) ${missing.sort().join(', ')}`;
    }
  }

  if (freshAttractions.length * 10 < lastAttractions.length * POI_MIN_ATTRACTION_TENTHS) {
    return `${freshAttractions.length} attractions, last good list had ${lastAttractions.length}`;
  }
  return null;
}

/**
 * The share of the live feed's active ids found in a POI list, from 0 to 1.
 *
 * A row with `status` 0 carries no data and is never in the POI list, so it is
 * ignored. Every POI type counts, not only attractions: the live feed reports
 * shops and restaurants too. Returns `null` when there is nothing to measure
 * against (no live feed, not an array, or no active row).
 */
export function liveCoverage(
  poi: FuturoscopePOIItem[],
  live: Array<{id?: unknown; status?: unknown}> | null | undefined,
): number | null {
  if (!Array.isArray(live)) return null;
  const active = new Set(
    live
      .filter((row) => row && row.id !== undefined && row.id !== null && row.status !== 0)
      .map((row) => String(row.id)),
  );
  if (active.size === 0) return null;
  const poiIds = new Set(poi.map((p) => String(p?.id)));
  let found = 0;
  for (const id of active) if (poiIds.has(id)) found++;
  return found / active.size;
}

interface FuturoscopeLiveDataItem {
  id: number;
  status?: number;
  minutes_left?: number | null;
  infos?: {
    texts?: string[] | null;
    textCard?: string | null;
  } | null;
}

interface SchedulePeriod {
  from: string;
  to: string;
}

interface ScheduleItem {
  type: string;
  periods: SchedulePeriod[];
  detailsSchedule?: {
    space?: string;
    hours?: {
      from?: string;
      to?: string;
    } | null;
  } | null;
  open?: number[];
  close?: number[];
}

interface ScheduleJSONData {
  items: ScheduleItem[];
}

// ── Implementation ───────────────────────────────────────────────────────────

@destinationController({category: 'Futuroscope'})
export class Futuroscope extends Destination {
  @config
  baseURL: string = '';

  @config
  timezone: string = TIMEZONE;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('FUTUROSCOPE');
  }

  // ── Authentication ─────────────────────────────────────────────────────────

  /**
   * Inject the session token into all API requests (excluding the auth request itself).
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function (this: Futuroscope) {
      return hostnameFromUrl(this.baseURL);
    },
    tags: {$nin: ['auth']},
  })
  async injectToken(req: HTTPObj): Promise<void> {
    const token = await this.getAPIToken();
    req.headers = {
      ...req.headers,
      token,
    };
  }

  /**
   * Fetch a session token from the Futuroscope API.
   * TTL is derived from the JWT exp claim (minus a 60-second safety buffer)
   * so the token is always refreshed before it expires.
   */
  @cache({
    callback: (token: string) => {
      try {
        const payload = JSON.parse(
          Buffer.from(token.split('.')[1], 'base64url').toString(),
        );
        const remainingSecs =
          payload.exp - Math.floor(Date.now() / 1000) - 60;
        return Math.max(60, remainingSecs);
      } catch {
        return 60 * 55; // fallback: 55 minutes
      }
    },
    cacheVersion: 2,
  })
  async getAPIToken(): Promise<string> {
    const resp = await this.fetchAPIToken();
    const data: any = await resp.json();
    return String(data.token);
  }

  /**
   * POST to the sessions/create endpoint to obtain a fresh token.
   * Tagged 'auth' so the token injector skips this request.
   */
  @http()
  async fetchAPIToken(): Promise<HTTPObj> {
    const randomToken = Math.random().toString(16).slice(2, 15);
    const randomUUID = crypto.randomUUID();

    return {
      method: 'POST',
      url: `${this.baseURL}/api/sessions/create/${randomToken}`,
      body: {
        session: {
          language: 'en',
          device_name: 'web',
          device_version: 'REL',
          os_name: 'Android',
          app_version: FALLBACK_APP_VERSION,
          uid: randomUUID,
          push_token: 'none',
        },
      },
      options: {json: true},
      tags: ['auth'],
    } as any as HTTPObj;
  }

  // ── POI data ───────────────────────────────────────────────────────────────

  /**
   * Fetch the POI list from the API.
   *
   * Never HTTP-cached: the API sometimes returns a partial list, and a cached
   * partial body would be served again for every retry. `getPOIData` holds
   * the only long cache, and only for a list it trusts. It also calls this
   * inside `bypassHttpCache`, so a response row written under this request's
   * key by an earlier build (which did cache it) is never read.
   */
  @http()
  async fetchPOIData(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseURL}/api/poi`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * The POI list, guarded against the API's partial answers.
   *
   * A fresh list is first measured against the live feed (`liveCoverage`),
   * which needs no earlier answer, so a partial first answer cannot become the
   * baseline:
   * - coverage at least `POI_MIN_LIVE_COVERAGE`: stored as the last good list
   *   and cached for 12 hours. This beats the comparison with the last good
   *   list, so an attraction upstream really removed drops out at once.
   * - coverage below it: the last good list is returned and cached for 5
   *   minutes; with no last good list, this throws rather than publish a list
   *   known to be partial. The fresh answer is not stored.
   *
   * When the live feed is unavailable, the fresh list is compared with the
   * last good one (`findPartialPOIReason`). If it passes, or there is no last
   * good list, it is stored, but cached for 5 minutes only: just a list the
   * live feed vouched for earns the 12-hour cache.
   *
   * An empty, unparseable or failed answer returns the last good list for 5
   * minutes, or throws when there is none.
   */
  @cache({
    callback: (result: FuturoscopePOIResult) => (result?.complete ? POI_TTL_SECONDS : POI_RETRY_SECONDS),
    cacheVersion: 3,
  })
  async getPOIData(): Promise<FuturoscopePOIResult> {
    const lastGood = this.readLastGoodPOI();

    let fresh: FuturoscopePOIItem[] | null = null;
    let failure: unknown = null;
    try {
      const resp = await bypassHttpCache(() => this.fetchPOIData());
      const data: any = await resp.json();
      if (Array.isArray(data?.poi) && data.poi.some(isAttraction)) {
        fresh = data.poi as FuturoscopePOIItem[];
      } else {
        failure = new Error('Futuroscope: POI response held no attractions');
      }
    } catch (err) {
      failure = err;
    }

    if (!fresh) {
      if (!lastGood) throw failure;
      console.warn(`[${this.constructor.name}] POI request failed (${String((failure as any)?.message ?? failure)}), using the last good list`);
      return {poi: lastGood, complete: false};
    }

    let live: FuturoscopeLiveDataItem[] | null = null;
    try {
      live = await this.getRawLiveData();
    } catch (err) {
      console.warn(`[${this.constructor.name}] live feed unavailable for the POI completeness check (${String((err as any)?.message ?? err)})`);
    }
    const coverage = liveCoverage(fresh, live);

    if (coverage !== null) {
      if (coverage >= POI_MIN_LIVE_COVERAGE) {
        this.storeLastGoodPOI(fresh);
        return {poi: fresh, complete: true};
      }
      const pct = Math.round(coverage * 100);
      if (!lastGood) {
        throw new Error(`Futuroscope: POI list holds only ${pct}% of the live feed's ids and no full list is on record`);
      }
      console.warn(`[${this.constructor.name}] POI list looks partial (holds ${pct}% of the live feed's ids), using the last good list`);
      return {poi: lastGood, complete: false};
    }

    // No live feed to measure against: fall back to the comparison, but never
    // trust the result for long.
    if (!lastGood) {
      this.storeLastGoodPOI(fresh);
      return {poi: fresh, complete: false};
    }
    const reason = findPartialPOIReason(fresh, lastGood);
    if (reason === null) {
      this.storeLastGoodPOI(fresh);
      return {poi: fresh, complete: false};
    }
    console.warn(`[${this.constructor.name}] POI list looks partial (${reason}), using the last good list`);
    return {poi: lastGood, complete: false};
  }

  /** The last good POI list, or `null` when none is stored. */
  private readLastGoodPOI(): FuturoscopePOIItem[] | null {
    const raw = CacheLib.get(POI_LAST_GOOD_KEY);
    if (!Array.isArray(raw) || !raw.some(isAttraction)) return null;
    return raw as FuturoscopePOIItem[];
  }

  private storeLastGoodPOI(poi: FuturoscopePOIItem[]): void {
    CacheLib.set(POI_LAST_GOOD_KEY, poi, POI_LAST_GOOD_TTL_SECONDS);
  }

  // ── Live data ──────────────────────────────────────────────────────────────

  /**
   * Fetch real-time wait times. Cached for 1 minute.
   */
  @http({cacheSeconds: 60})
  async fetchLiveData(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.baseURL}/api/poi/get-realtime-datas`,
      options: {json: true},
    } as any as HTTPObj;
  }

  @cache({ttlSeconds: 60})
  async getRawLiveData(): Promise<FuturoscopeLiveDataItem[]> {
    const resp = await this.fetchLiveData();
    return await resp.json();
  }

  // ── Calendar / schedules ───────────────────────────────────────────────────

  /**
   * Fetch the HTML page containing the calendar. Cached for 1 day.
   */
  @http({cacheSeconds: 60 * 60 * 24})
  async fetchCalendarHTML(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: 'https://www.futuroscope.com/en/practical-info/park-opening-hours-and-calendar',
      options: {json: false},
      tags: ['calendar'],
    } as any as HTTPObj;
  }

  @cache({ttlSeconds: 60 * 60 * 24})
  async getCalendarHTML(): Promise<string> {
    const resp = await this.fetchCalendarHTML();
    return await resp.text();
  }

  // ── Destination / entity building ──────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [
      {
        id: DESTINATION_ID,
        name: 'Futuroscope',
        entityType: 'DESTINATION',
        timezone: this.timezone,
        location: {latitude: 46.667013, longitude: 0.367956},
      } as Entity,
    ];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const poiData = await this.getPOIData();

    const parkEntity: Entity = {
      id: PARK_ID,
      name: 'Futuroscope',
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: {latitude: 46.667013, longitude: 0.367956},
    } as Entity;

    // Attractions (type === 'attraction' and theme !== 'Shows'). The API does
    // not currently send `theme`, so every attraction lands here for now.
    const attractions = this.mapEntities(
      poiData.poi.filter(
        (poi) => poi.type === 'attraction' && poi.theme !== 'Shows',
      ),
      {
        idField: (item) => String(item.id),
        nameField: 'title',
        entityType: 'ATTRACTION',
        parentIdField: () => PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
        locationFields: {
          lat: (item) => {
            const v = Number(item.latitude);
            return isNaN(v) ? undefined : v;
          },
          lng: (item) => {
            const v = Number(item.longitude);
            return isNaN(v) ? undefined : v;
          },
        },
        filter: (item) => !!item.id && !!item.title,
      },
    );

    // Shows (type === 'attraction' and theme === 'Shows')
    const shows = this.mapEntities(
      poiData.poi.filter(
        (poi) => poi.type === 'attraction' && poi.theme === 'Shows',
      ),
      {
        idField: (item) => String(item.id),
        nameField: 'title',
        entityType: 'SHOW',
        parentIdField: () => PARK_ID,
        destinationId: DESTINATION_ID,
        timezone: this.timezone,
        locationFields: {
          lat: (item) => {
            const v = Number(item.latitude);
            return isNaN(v) ? undefined : v;
          },
          lng: (item) => {
            const v = Number(item.longitude);
            return isNaN(v) ? undefined : v;
          },
        },
        filter: (item) => !!item.id && !!item.title,
      },
    );

    return [
      ...await this.getDestinations(),
      parkEntity,
      ...attractions,
      ...shows,
    ];
  }

  // ── Live data building ─────────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const [rawLiveData, poiData] = await Promise.all([
      this.getRawLiveData(),
      this.getPOIData(),
    ]);

    // Build a set of known entity IDs for filtering
    const knownIds = new Set(
      poiData.poi
        .filter((p) => p.type === 'attraction')
        .map((p) => String(p.id)),
    );

    const results: LiveData[] = [];

    for (const data of rawLiveData) {
      const entityId = String(data.id);

      // Only emit live data for entities we know about
      if (!knownIds.has(entityId)) continue;

      const liveDataObj: LiveData = {
        id: entityId,
        status: 'OPERATING',
      } as LiveData;

      // Determine status from numeric status field
      //  0 = no data, 1 = open facility, 2 = opening later,
      //  3 = open with wait time, 4 = show, 6 = closed
      switch (data.status) {
        case 3:
          liveDataObj.status = 'OPERATING';
          // Parse wait time from textCard (e.g. "15 minutes wait")
          if (data.infos?.textCard) {
            const match = data.infos.textCard.match(/(\d+)\s*min/i);
            if (match) {
              liveDataObj.queue = {
                STANDBY: {waitTime: parseInt(match[1], 10)},
              };
            }
          }
          break;
        case 4: // show with next session
        case 1: // open facility (shops, WCs)
          liveDataObj.status = 'OPERATING';
          break;
        case 2: // not yet open today
        case 6: // closed
        default: // 0 or unknown
          liveDataObj.status = 'CLOSED';
          break;
      }

      // Refine CLOSED → DOWN when the status texts flag a temporary closure.
      // Legacy parity: the API exposes this nuance only via free-text hints
      // ("temporairement fermé" / "temporarily closed"), not a dedicated
      // numeric code. No-op when `texts` is empty or missing.
      if (liveDataObj.status === 'CLOSED' && Array.isArray(data.infos?.texts)) {
        const tempClosed = data.infos.texts.some((t) =>
          typeof t === 'string' && /temp/i.test(t),
        );
        if (tempClosed) {
          liveDataObj.status = 'DOWN';
        }
      }

      results.push(liveDataObj);
    }

    return results;
  }

  // ── Schedule building ──────────────────────────────────────────────────────

  /**
   * Parse the Next.js serialized JSON data from the calendar page.
   *
   * The page embeds schedule data as escaped JSON inside:
   *   <script>self.__next_f.push([1,"...{\"items\"...\"schedule\"...}..."])</script>
   *
   * We use regex to find and extract this data (no cheerio dependency).
   */
  private parseCalendarData(html: string): ScheduleJSONData | null {
    // Find all script tag contents that contain self.__next_f.push
    // and have both "items" and "schedule" present
    const scriptPattern = /<script[^>]*>(.*?)<\/script>/gs;
    let match: RegExpExecArray | null;

    while ((match = scriptPattern.exec(html)) !== null) {
      const scriptContent = match[1];

      if (
        !scriptContent.includes('self.__next_f.push') ||
        !scriptContent.includes('\\"items\\"') ||
        !scriptContent.includes('\\"schedule\\"')
      ) {
        continue;
      }

      // Extract the escaped JSON object starting at {"items":...}
      const jsonMatch = scriptContent.match(/({\\"items\\".*)\]\\n"\]/s);
      if (!jsonMatch) continue;

      try {
        // Unescape backslash-quoted JSON and strip newlines
        const cleanedJSON = jsonMatch[1]
          .replace(/\\/g, '')
          .replace(/\n/g, '');
        return JSON.parse(cleanedJSON) as ScheduleJSONData;
      } catch {
        // Try next script tag if parsing fails
        continue;
      }
    }

    return null;
  }

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const html = await this.getCalendarHTML();
    const jsonData = this.parseCalendarData(html);

    if (!jsonData) {
      throw new Error('Futuroscope: failed to find calendar JSON data in page');
    }

    // Filter to only Futuroscope schedule items and extract hour ranges
    const scheduleItems: ScheduleItem[] = jsonData.items
      .filter(
        (x) =>
          x.type === 'schedule' &&
          x.detailsSchedule?.space === 'Futuroscope' &&
          x.detailsSchedule?.hours?.from &&
          x.detailsSchedule?.hours?.to,
      )
      .map((x) => {
        const openParts = x.detailsSchedule!.hours!.from!.split(':').map(Number);
        const closeParts = x.detailsSchedule!.hours!.to!.split(':').map(Number);
        return {
          ...x,
          open: openParts,
          close: closeParts,
        };
      });

    /**
     * Find the schedule item whose periods contain the given date.
     * Each period has `from` (inclusive) and `to` (exclusive) boundaries.
     */
    const findMatchingPeriod = (dateStr: string): ScheduleItem | undefined => {
      const dateMidnight = new Date(`${dateStr}T00:00:00`);

      return scheduleItems.find((item) =>
        item.periods?.some((period) => {
          // Parse period boundaries — treat as midnight local (park) time
          const periodFrom = new Date(period.from.replace(/T.*$/, 'T00:00:00'));
          // Subtract 1 day from 'to' to make it inclusive
          const periodTo = new Date(
            new Date(period.to.replace(/T.*$/, 'T00:00:00')).getTime() -
              24 * 60 * 60 * 1000,
          );
          return dateMidnight >= periodFrom && dateMidnight <= periodTo;
        }),
      );
    };

    const schedule: EntitySchedule['schedule'] = [];

    // Walk over 120 days from today
    const now = new Date();
    for (let i = 0; i < 120; i++) {
      const day = addDays(now, i);
      const dateStr = formatDate(day, this.timezone);

      const scheduleItem = findMatchingPeriod(dateStr);
      if (!scheduleItem || !scheduleItem.open || !scheduleItem.close) continue;

      const openHour = String(scheduleItem.open[0]).padStart(2, '0');
      const openMin = String(scheduleItem.open[1] ?? 0).padStart(2, '0');
      const closeHour = String(scheduleItem.close[0]).padStart(2, '0');
      const closeMin = String(scheduleItem.close[1] ?? 0).padStart(2, '0');

      schedule.push({
        date: dateStr,
        openingTime: constructDateTime(dateStr, `${openHour}:${openMin}`, this.timezone),
        closingTime: constructDateTime(dateStr, `${closeHour}:${closeMin}`, this.timezone),
        type: 'OPERATING',
      });
    }

    return [
      {
        id: PARK_ID,
        schedule,
      } as EntitySchedule,
    ];
  }
}
