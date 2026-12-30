import {Destination, DestinationConstructor} from '../../destination.js';
import crypto from 'crypto';

import {cache} from '../../cache.js';
import {CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {
  Entity,
  LiveData,
  EntitySchedule,
} from '@themeparks/typelib';
import {constructDateTime, hostnameFromUrl, formatDate} from '../../datetime.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';
import {TagBuilder} from '../../tags/index.js';

/**
 * Normalise the Phantasialand API's name-ish fields. The API has at various
 * times returned either a bare string (in the default language) or an object
 * like {en, de, ...}. Accept both without losing data: when only a string is
 * given, use it as both locales so the framework's locale resolution still
 * works downstream.
 */
function pickLocalisedName(raw: unknown): {en: string; de: string} {
  if (!raw) return {en: '', de: ''};
  if (typeof raw === 'string') return {en: raw, de: raw};
  if (typeof raw === 'object') {
    const o = raw as Record<string, string | undefined>;
    const en = o.en || '';
    const de = o.de || en || '';
    return {en: en || de, de};
  }
  return {en: '', de: ''};
}

// Category to entity type mapping
const categoryToEntityType: Record<string, Entity['entityType'] | undefined> = {
  'ATTRACTIONS': 'ATTRACTION',
  'SHOWS': 'SHOW',
  'THE_SIX_DRAGONS': 'SHOW',
  'THEATER': 'SHOW',
  'RESTAURANTS_AND_SNACKS': 'RESTAURANT',
  'PHANTASIALAND_HOTELS_RESTAURANTS': 'RESTAURANT',
};

/**
 * How old a signage row may be and still count as an observation.
 *
 * The feed rewrites its whole snapshot every ~2 minutes under one shared
 * timestamp, so a row it is still reporting on is minutes old; there is no
 * per-venue cadence that could make a live row legitimately stale. Rows for
 * venues removed from the signage config are never pruned and never touched
 * again: the youngest observed is 54 days, the oldest 2.7 years.
 *
 * A week sits 8x clear of the nearest relic while tolerating a feed outage
 * far longer than any observed. It is deliberately not tighter — the cost of
 * being wrong in that direction is every row going stale at once.
 */
const MAX_SIGNAGE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Milliseconds since a signage row was last regenerated, or null when it
 * carries no readable timestamp.
 *
 * Null means "cannot tell", and the caller keeps the row: dropping on missing
 * evidence would silently empty the feed if the shape ever changes. All three
 * fields are consulted so a row is only considered stale when every timestamp
 * agrees it is.
 */
function signageRowAge(entry: any, nowMs: number): number | null {
  const stamps = [entry?.updatedAt, entry?.createdAt, entry?.updatedRow]
    .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
    .filter((ms) => Number.isFinite(ms));

  if (stamps.length === 0) return null;

  // The newest of the three is the row-write time. Measured ordering is
  // always `updatedAt < createdAt = updatedRow`: updatedAt is the upstream
  // data tick and lags the write by a minute or so. Relics keep their own
  // frozen updatedAt rather than picking up the current tick, so taking the
  // newest cannot resurrect one.
  return nowMs - Math.max(...stamps);
}

/**
 * Positions the signage endpoint will answer for, as a lat/lng box.
 *
 * `/signage-snapshots?loc=lat,lng` refuses a position outside the park's
 * outline with 403 FORBIDDEN (a bad or missing token gets 401). The previous
 * box reached outside the outline at its south-west corner. A retry re-sends
 * the request as built, so a refused position stays refused; the box has to
 * keep clear of the edge. Check any change with `npm run probe:phantasialand`.
 */
export const SIGNAGE_BOX = {
  latMin: 50.80020,
  latMax: 50.80060,
  lngMin: 6.87760,
  lngMax: 6.87830,
} as const;

/**
 * A random position inside SIGNAGE_BOX. Latitude is drawn first, then
 * longitude. `rng` is injectable so a test can pin the draw.
 */
export function signageLocation(rng: () => number = Math.random): {lat: number; lng: number} {
  const lat = SIGNAGE_BOX.latMin + rng() * (SIGNAGE_BOX.latMax - SIGNAGE_BOX.latMin);
  const lng = SIGNAGE_BOX.lngMin + rng() * (SIGNAGE_BOX.lngMax - SIGNAGE_BOX.lngMin);
  return {lat, lng};
}

/**
 * Rides sold with a Quick Pass: product code in the web shop to POI id.
 *
 * A code can continue with a dash: in winter Taron is sold as
 * `taron-daylight` and `taron-after-dark`. F.L.Y. is not listed, it is only
 * included in the Ultimate pass.
 */
export const QUICK_PASS_RIDES: Readonly<Record<string, string>> = {
  'taron': '16',
  'black-mamba': '52',
  'winjas-fear': '59',
  'winjas-force': '60',
  'colorado-adventure': '224',
  'maus-au-chocolat': '4',
  'mystery-castle': '18',
  'talocan': '26',
  'chiapas': '28',
  'die-3-mausketiere': '8',
};

/** Product code of the pass for all Quick Pass rides. */
const QUICK_PASS_ULTIMATE = 'ultimate';

export interface QuickPass {
  /** Product code in the web shop, e.g. "taron-daylight". */
  code: string;
  /** Name as sold, without the part after "|". */
  name: string;
  /** Whether the pass can be bought. */
  available: boolean;
  /** "Derzeit ausverkauft": sold out for now, not for the rest of the day. */
  soldOut: boolean;
  /** Price in cents, or null if unknown. */
  price: number | null;
  /** Start of the validity (HH:mm), or null if not given. */
  validFrom: string | null;
  /** End of the validity (HH:mm), or null if not given. */
  validUntil: string | null;
}

/** POI id of the ride a pass is for, or null if there is none. */
function quickPassRideId(code: string): string | null {
  const key = Object.keys(QUICK_PASS_RIDES).find((k) => code === k || code.startsWith(`${k}-`));
  return key ? QUICK_PASS_RIDES[key] : null;
}

/** Convert a price in euros ("12.00 ", 12) to cents. */
function eurosToCents(raw: unknown): number | null {
  const text = String(raw ?? '').trim();
  const cents = Math.round(Number(text) * 100);
  return text !== '' && Number.isFinite(cents) && cents > 0 ? cents : null;
}

/** Read the time from "bis 16:00 Uhr" or "ab 17 h" as HH:mm. */
function timeAfter(word: 'ab' | 'bis', text: string): string | null {
  const match = new RegExp(`\\b${word}\\s+(\\d{1,2})(?::(\\d{2}))?\\s*(?:Uhr|h)\\b`, 'i').exec(text);
  if (!match || Number(match[1]) > 23 || Number(match[2] ?? 0) > 59) return null;
  return `${match[1].padStart(2, '0')}:${match[2] ?? '00'}`;
}

/**
 * Prices per product code from the analytics data on the page. Unlike the
 * visible page, it also has the price of passes that are sold out.
 */
function parseQuickPassItemList(html: string): Map<string, number | null> {
  const prices = new Map<string, number | null>();
  const list = /window\.quickpassViewItemList\s*=\s*(\{.*\});/.exec(html);
  if (!list) return prices;
  try {
    for (const item of JSON.parse(list[1])?.ecommerce?.items ?? []) {
      const id = /^quickpass-(.+)-\d{8}$/.exec(String(item?.item_id ?? ''));
      if (id) prices.set(id[1], eurosToCents(item.price));
    }
  } catch {
    // Only affects the price of sold-out passes.
  }
  return prices;
}

/**
 * Parse the passes from the German Quick Pass page. Returns an empty list if
 * the shop is closed, or null if the page is not recognised.
 *
 * "Erhältlich bis 15:00 Uhr" is the end of the sale, not of the validity, so
 * the times are only read from the description and the name.
 */
export function parseQuickPasses(html: string): QuickPass[] | null {
  const items = [...html.matchAll(/<li\b[^>]*>/g)].filter((tag) => tag[0].includes('data-js-quickpass-item'));
  if (items.length === 0) return html.includes('quickpass-alert--closed') ? [] : null;

  const formEnd = html.indexOf('</form>', items[items.length - 1].index);
  const listPrices = parseQuickPassItemList(html);
  const textOf = (pattern: RegExp, block: string) =>
    decodeHtmlEntities(stripHtmlTags(pattern.exec(block)?.[1] ?? '')).replace(/\s+/g, ' ').trim();

  const passes: QuickPass[] = [];
  items.forEach((item, i) => {
    const code = /\bid="quickpass-([^"]+)"/.exec(item[0])?.[1];
    if (!code) return;

    const end = items[i + 1]?.index ?? (formEnd === -1 ? html.length : formEnd);
    const block = html.slice(item.index + item[0].length, end);
    const name = textOf(/class="article__name"[^>]*>([\s\S]*?)<\/h3>/, block);
    const validity = `${textOf(/class="article__infos"[^>]*>([\s\S]*?)<\/div>/, block)} ${name}`;
    const salePrice = eurosToCents(/data-js-price="([^"]*)"/.exec(block)?.[1]);
    const available = salePrice !== null && !item[0].includes('quickpass__item--unavailable');

    passes.push({
      code,
      name: name.split('|')[0].trim(),
      available,
      soldOut: !available && /ausverkauft/i.test(stripHtmlTags(block)),
      price: salePrice ?? listPrices.get(code) ?? null,
      validFrom: timeAfter('ab', validity),
      validUntil: timeAfter('bis', validity),
    });
  });
  return passes;
}

@destinationController({category: 'Phantasialand'})
export class Phantasialand extends Destination {
  @config
  apiBase: string = '';

  @config
  timezone: string = 'Europe/Berlin';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PHANTASIALAND');
  }

  // ===== Authentication =====

  /**
   * Create an anonymous user for API access.
   * Returns email and password credentials, cached for 11 months.
   */
  @cache({ttlSeconds: 28908060})
  async createUser(): Promise<{email: string; password: string}> {
    const email = `${crypto.randomUUID()}@android.com`;
    const password = crypto.randomUUID();

    const resp = await this.fetchCreateUser(email, password);
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(`Failed to create Phantasialand user: ${resp.status} ${JSON.stringify(data)}`);
    }

    return {email, password};
  }

  @http({})
  async fetchCreateUser(email: string, password: string): Promise<HTTPObj> {

    return {
      method: 'POST',
      url: `${this.apiBase}/app-users`,
      body: {
        email,
        password,
        language: 'en',
        platform: 'android',
      },
      options: {json: true},
      tags: ['auth'],
    } as any as HTTPObj;
  }

  /**
   * Login with credentials to get an access token.
   * Cached for 24 hours. The server returns `ttl: 31556926` (~365 days)
   * but empirically prunes anonymous accounts well before then, with no
   * advance signal — so we re-auth daily rather than trust the nominal TTL.
   */
  @cache({
    ttlSeconds: 86400,
    key: 'phantasialand:accessToken',
  })
  async getAccessToken(): Promise<string> {
    const {email, password} = await this.createUser();

    const resp = await this.fetchLogin(email, password);
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(`Failed to login to Phantasialand: ${resp.status} ${JSON.stringify(data)}`);
    }

    return data.id;
  }

  @http({})
  async fetchLogin(email: string, password: string): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiBase}/app-users/login`,
      body: {
        email,
        password,
        ttl: 31556926,
      },
      options: {json: true},
      tags: ['auth'],
    } as any as HTTPObj;
  }

  /**
   * Handle 401/403 responses. Both nullify the response so the HTTP framework
   * retries the request (4xx is otherwise non-retryable). Skipped for auth
   * requests themselves to avoid infinite loops.
   *
   * 401 — unambiguous: token is invalid. Invalidate immediately.
   *
   * 403 — not a token verdict by itself. A bad or missing token gets 401;
   * 403 FORBIDDEN is what the signage endpoint answers for a position
   * outside the park (see SIGNAGE_BOX). Eager re-login on every 403 would
   * double our request rate for no gain, so we only invalidate on the
   * *final* retry, after the full ~31s exponential-backoff window. That
   * stays as a hedge for a token that stops working in a way that shows up
   * as 403; none has been reproduced, so a 403 that survives every retry
   * with the location inside SIGNAGE_BOX is worth a look.
   */
  @inject({
    eventName: 'httpError',
    hostname: function() { return hostnameFromUrl(this.apiBase); },
    tags: {$nin: ['auth']},
  } as any)
  async handleUnauthorized(requestObj: HTTPObj): Promise<void> {
    const status = requestObj.response?.status;
    if (status !== 401 && status !== 403) return;

    if (status === 401) {
      // Invalid token — clear both token AND user. If the anonymous account
      // was pruned server-side, re-login succeeds but the issued token still
      // 401s; forcing a new createUser on retry is the only recovery path.
      CacheLib.delete('phantasialand:accessToken');
      CacheLib.delete(`${this.constructor.name}:createUser:[]`);
    } else if (status === 403 && (requestObj as any).retries === 0) {
      // Last retry exhausted with 403 — likely a stale token. Internal
      // `retries` counter on HTTPRequestImpl isn't exposed on HTTPObj, so
      // we read it via an `any` cast.
      CacheLib.delete('phantasialand:accessToken');
    }

    // Nullify the response so the HTTP queue treats it as retryable.
    requestObj.response = undefined as any;
  }

  // ===== Header & Token Injection =====

  /**
   * Inject user-agent into all API requests
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function() { return hostnameFromUrl(this.apiBase); },
  })
  async injectHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'user-agent': 'okhttp/3.12.1',
      // The POI endpoint with compact=true used to default to English-or-
      // structured titles; in 2026 it switched to localising on
      // Accept-Language alone, defaulting to German. Force English so we
      // get e.g. "Dragon Drago" instead of "Drache Drago".
      'accept-language': 'en',
    };
  }

  /**
   * Inject access_token query parameter into GET requests.
   * Excludes auth-related requests (those with app-users in URL).
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function() { return hostnameFromUrl(this.apiBase); },
    tags: {$nin: ['auth']},
  })
  async injectAccessToken(requestObj: HTTPObj): Promise<void> {
    // Only inject for GET requests that are not auth-related
    if (requestObj.method !== 'GET') return;
    if (requestObj.url.includes('app-users')) return;

    const token = await this.getAccessToken();

    // Append access_token as query parameter
    const url = new URL(requestObj.url);
    url.searchParams.set('access_token', token);
    requestObj.url = url.toString();
  }

  // ===== HTTP Fetch Methods =====

  /**
   * Fetch POI data (entity list).
   *
   * No cacheSeconds: getPOI's @cache layer is the authoritative cache.
   * The @http cache key is hashed before request injectors run, so
   * accept-language wouldn't participate — keeping it would mean a stale
   * German-titled response could outlive a cacheVersion bump on getPOI.
   */
  @http({retries: 2})
  async fetchPOI(): Promise<HTTPObj> {

    return {
      method: 'GET',
      url: `${this.apiBase}/pois?filter[where][seasons][like]=%&compact=true`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Get POI data (cached 6 hours)
   */
  @cache({ttlSeconds: 21600, cacheVersion: 2})
  async getPOI(): Promise<any[]> {

    const resp = await this.fetchPOI();
    const data = await resp.json();
    return Array.isArray(data) ? data : [];
  }

  /**
   * Fetch signage/wait time data.
   * The endpoint wants the caller's position, drawn here from SIGNAGE_BOX.
   *
   * `retries: 5` gives an exponential-backoff window of ~31s
   * (1+2+4+8+16). That can ride out a transient failure, but it cannot
   * rescue a refused position: every retry re-sends the request as built,
   * so the same `loc` goes out again. Keeping the position inside
   * SIGNAGE_BOX is what keeps the refusals away.
   */
  @http({cacheSeconds: 60, retries: 5}) // 1 minute
  async fetchSignage(): Promise<HTTPObj> {
    const {lat, lng} = signageLocation();
    return {
      method: 'GET',
      url: `${this.apiBase}/signage-snapshots?loc=${lat},${lng}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Get signage data (cached 1 minute).
   */
  @cache({ttlSeconds: 60})
  async getSignage(): Promise<any[]> {
    const resp = await this.fetchSignage();
    const data = await resp.json();
    return Array.isArray(data) ? data : [];
  }

  /**
   * Fetch live park info (isOpen, closing time) from API
   */
  @http({cacheSeconds: 300, retries: 2}) // 5 min
  async fetchParkInfos(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBase}/park-infos`,
      options: {json: true},
    } as any as HTTPObj;
  }

  @cache({ttlSeconds: 300})
  async getParkInfos(): Promise<any> {
    try {
      const resp = await this.fetchParkInfos();
      const data = await resp.json();
      return Array.isArray(data) ? data[0] : data;
    } catch {
      return null;
    }
  }

  /**
   * Fetch schedule HTML page
   */
  @http({cacheSeconds: 21600}) // 6 hours
  async fetchScheduleHTML(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: 'https://www.phantasialand.de/en/theme-park/opening-hours/',
    } as any as HTTPObj;
  }

  /**
   * Opening-hours calendar from the schedule HTML page (cached 6 hours), as a
   * list of `{title, days_selected}` events.
   */
  @cache({ttlSeconds: 21600})
  async getCalendarJSON(): Promise<any[]> {
    const resp = await this.fetchScheduleHTML();
    const html = await resp.text();
    return this.parseCalendar(html);
  }

  /**
   * Read the calendar out of the page's Next.js data stream.
   *
   * The page hands its data to the browser in `self.__next_f.push([1,"<text>"])`
   * calls. The texts of all calls joined together are lines of the form
   * `<id>:<json>`. One line holds the block with `"blockType":"calendar-block"`
   * and the calendar object: `calendarData` assigns date ranges to a legend
   * label (`labelId`), `colorLegendLabels` names each label ("Park opened: 09
   * a.m. until 06 p.m.", "Theme park closed"). Each label becomes one event
   * with all the days of its ranges.
   *
   * Returns an empty list if the calendar is missing or unreadable.
   */
  parseCalendar(html: string): {title: string; days_selected: string[]}[] {
    let stream = '';
    for (const call of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
      try {
        stream += JSON.parse(call[1]);
      } catch {
        // A piece with an invalid escape is left out.
      }
    }

    const marker = stream.indexOf('"blockType":"calendar-block"');
    if (marker === -1) {
      console.warn('[Phantasialand] No calendar block in the schedule page');
      return [];
    }
    const lineStart = stream.lastIndexOf('\n', marker) + 1;
    const lineEnd = stream.indexOf('\n', marker);
    const line = stream.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);

    let calendar: any;
    try {
      calendar = this.findCalendarBlock(JSON.parse(line.slice(line.indexOf(':') + 1)))?.calendar;
    } catch {
      console.warn('[Phantasialand] Failed to parse calendar JSON');
      return [];
    }
    if (!Array.isArray(calendar?.calendarData) || !Array.isArray(calendar?.colorLegendLabels)) {
      console.warn('[Phantasialand] Unexpected calendar structure');
      return [];
    }

    const events = new Map<string, {title: string; days_selected: string[]}>();
    for (const label of calendar.colorLegendLabels) {
      events.set(label.id, {title: label.labelName ?? '', days_selected: []});
    }
    for (const entry of calendar.calendarData) {
      const event = events.get(entry.labelId);
      if (!event) continue;
      for (const range of entry.ranges ?? []) {
        // Walk the days in UTC so a daylight-saving change cannot skip or repeat one.
        const last = Date.parse(`${range.endDay}T00:00:00Z`);
        for (let day = Date.parse(`${range.startDay}T00:00:00Z`); day <= last; day += 86_400_000) {
          event.days_selected.push(formatDate(new Date(day)));
        }
      }
    }
    return [...events.values()];
  }

  /** The object with `blockType` "calendar-block", wherever it sits in the parsed line. */
  private findCalendarBlock(value: any): any {
    if (value && typeof value === 'object') {
      if (value.blockType === 'calendar-block') return value;
      for (const child of Object.values(value)) {
        const block = this.findCalendarBlock(child);
        if (block) return block;
      }
    }
    return null;
  }

  // ===== Quick Pass =====

  /**
   * Fetch the Quick Pass page of the web shop (German, for 24-hour times)
   */
  @http({retries: 1})
  async fetchQuickPassPage(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: 'https://shop.phantasialand.de/de/quick-pass',
      options: {json: false},
    } as any as HTTPObj;
  }

  /**
   * Get the Quick Passes. Empty if the shop is closed, null if they could not
   * be read.
   */
  async getQuickPasses(): Promise<QuickPass[] | null> {
    return (await this.loadQuickPasses()).passes;
  }

  /**
   * Cached for 1 minute, 10 minutes if the shop is closed, or 5 minutes if the
   * passes could not be read. The live data waits for this page, so without
   * the last one a shop that does not answer would delay every wait time
   * update until the request times out. The passes are wrapped in an object
   * because the cache does not serve a stored null.
   */
  @cache({
    callback: ({passes}: {passes: QuickPass[] | null}) => (passes === null ? 300 : passes.length === 0 ? 600 : 60),
  })
  async loadQuickPasses(): Promise<{passes: QuickPass[] | null}> {
    let passes: QuickPass[] | null;
    try {
      const resp = await this.fetchQuickPassPage();
      passes = parseQuickPasses(await resp.text());
      if (!passes) throw new Error('no passes and no closed notice on the Quick Pass page');
    } catch (err) {
      console.warn('[Phantasialand] Quick Passes unavailable:', err);
      return {passes: null};
    }

    const unknown = passes.filter((p) => p.code !== QUICK_PASS_ULTIMATE && !quickPassRideId(p.code));
    if (unknown.length > 0) {
      console.warn(`[Phantasialand] Quick Pass for an unknown ride: ${unknown.map((p) => p.code).join(', ')}`);
    }
    return {passes};
  }

  /** Whether the calendar lists the park as closed today */
  private async isParkClosedToday(): Promise<boolean> {
    const today = formatDate(new Date(), this.timezone);
    const calendar = await this.getCalendarJSON().catch(() => []);
    return calendar.some((event) =>
      String(event.title ?? '').toLowerCase().includes('closed') && event.days_selected?.includes(today));
  }

  /**
   * Add the Quick Passes to the live data. If a ride has more than one, the
   * first one on sale is used: Taron Daylight, then Taron After Dark.
   *
   * A ride gets no PAID_RETURN_TIME if the shop does not list a pass for it.
   * That includes a closed shop: its notice is the same before the sale starts,
   * during a pause and after the sale, so it does not mean FINISHED.
   */
  private async addQuickPasses(liveData: LiveData[]): Promise<void> {
    const passes = await this.getQuickPasses();
    if (!passes?.length) return;

    // The shop can sell passes on days the park is closed. They are only valid
    // today, so nobody can use them.
    if (await this.isParkClosedToday()) return;

    const today = formatDate(new Date(), this.timezone);
    const at = (time: string | null | undefined) =>
      time ? constructDateTime(today, time, this.timezone) : null;

    for (const rideId of Object.values(QUICK_PASS_RIDES)) {
      const ld = liveData.find((entry) => entry.id === rideId);
      if (!ld) continue;

      const ridePasses = passes
        .filter((pass) => quickPassRideId(pass.code) === rideId)
        .sort((a, b) => (a.validFrom ?? '').localeCompare(b.validFrom ?? ''));
      if (ridePasses.length === 0) continue;

      const onSale = ridePasses.find((pass) => pass.available);
      // The shop also shows closed rides as sold out for now.
      const soldOutForNow = ld.status === 'OPERATING' && ridePasses.some((pass) => pass.soldOut);
      const price = (onSale ?? ridePasses.find((pass) => pass.price !== null))?.price ?? null;

      ld.queue = {
        ...ld.queue,
        PAID_RETURN_TIME: this.buildPaidReturnTimeQueue(
          onSale ? 'AVAILABLE' : soldOutForNow ? 'TEMP_FULL' : 'FINISHED',
          at(onSale?.validFrom),
          at(onSale?.validUntil),
          'EUR',
          price,
        ),
      };
    }
  }

  // ===== Data Builder Methods =====

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: 'phantasialanddest',
      name: {en: 'Phantasialand', de: 'Phantasialand'},
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: 50.798995255201866, longitude: 6.879291227409914},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const pois = await this.getPOI();

    const destinationId = 'phantasialanddest';
    const parkId = 'phantasialand';

    const parkEntity: Entity = {
      id: parkId,
      name: {en: 'Phantasialand', de: 'Phantasialand'},
      entityType: 'PARK',
      parentId: destinationId,
      destinationId,
      timezone: this.timezone,
      location: {latitude: 50.798995255201866, longitude: 6.879291227409914},
    } as Entity;

    // Filter and map POIs
    const poiEntries: Array<{
      id: string;
      enName: string;
      deName: string;
      entityType: Entity['entityType'];
      lat?: number;
      lng?: number;
      apiTags: string[];
      minSize?: number;
      maxSize?: number;
    }> = [];

    for (const poi of pois) {
      // Skip admin-only entries
      if (poi.adminOnly) continue;

      // Skip entries without seasons
      if (!poi.seasons || !Array.isArray(poi.seasons) || poi.seasons.length === 0) continue;

      const category = poi.category;
      let entityType = categoryToEntityType[category];

      // For hotel restaurant category, only include if tagged as RESTAURANT
      if (category === 'PHANTASIALAND_HOTELS_RESTAURANTS') {
        if (!Array.isArray(poi.tags) || !poi.tags.includes('RESTAURANT')) continue;
      }

      if (!entityType) continue;

      // Build multi-language name. The API ships two shapes:
      //   - Legacy / full:   title = {en, de}
      //   - compact=true:    title is a bare string in the API's default
      //                      language (German) with a separate tagline
      // Accept either; fall back to the tagline/name fields if title's empty.
      const {en: enName, de: deName} = pickLocalisedName(
        poi.title ?? poi._title ?? poi.name,
      );
      if (!enName && !deName) continue;

      // Parse location
      let lat: number | undefined;
      let lng: number | undefined;
      const entrance = poi.entrance || poi._entrance;
      if (entrance?.world?.lat && entrance?.world?.lng) {
        lat = Number(entrance.world.lat);
        lng = Number(entrance.world.lng);
      }

      poiEntries.push({
        id: String(poi.id),
        enName: enName || deName,
        deName: deName || enName,
        entityType,
        lat,
        lng,
        apiTags: Array.isArray(poi.tags) ? poi.tags : [],
        minSize: poi.minSize,
        maxSize: poi.maxSize,
      });
    }

    const entities = this.mapEntities(poiEntries, {
      idField: 'id',
      nameField: (item) => ({en: item.enName, de: item.deName}),
      entityType: 'ATTRACTION', // overridden by transform
      parentIdField: () => parkId,
      destinationId,
      timezone: this.timezone,
      locationFields: {lat: 'lat', lng: 'lng'},
      transform: (entity, item) => {
        entity.entityType = item.entityType;
        const tags = [];
        // API tags
        if (item.apiTags.includes('ATTRACTION_TYPE_WATER')) tags.push(TagBuilder.mayGetWet());
        if (item.apiTags.includes('ATTRACTION_TYPE_SINGLE_RIDER_LINE')) tags.push(TagBuilder.singleRider());
        if (item.apiTags.includes('ATTRACTION_TYPE_PICTURES')) tags.push(TagBuilder.onRidePhoto());
        if (item.apiTags.includes('ATTRACTION_TYPE_QUICK_PASS') || item.apiTags.includes('ATTRACTION_TYPE_QUICK_PASS_PLUS')) {
          tags.push(TagBuilder.paidReturnTime());
        }
        // Height restrictions
        if (item.minSize) tags.push(TagBuilder.minimumHeight(item.minSize, 'cm'));
        if (item.maxSize) tags.push(TagBuilder.maximumHeight(item.maxSize, 'cm'));
        if (tags.length > 0) entity.tags = tags;
        return entity;
      },
    });

    return [parkEntity, ...entities];
  }

  protected async buildLiveData(): Promise<LiveData[]> {
    const signage = await this.getSignage();
    const liveData: LiveData[] = [];
    const nowMs = Date.now();
    let staleRows = 0;

    for (const entry of signage) {
      if (!entry.poiId) continue;

      const entityId = String(entry.poiId);

      // The signage feed regenerates a row for every venue it is still
      // reporting on, and never deletes the ones it has stopped reporting.
      // Retired rows keep their original timestamp and their last observed
      // state forever — Mystic Winter Castle was published OPERATING with
      // nine showtimes dated February, all summer.
      //
      // Such a row is emitted as a bare CLOSED rather than skipped. Skipping
      // writes nothing, and the wiki keeps rows until something replaces
      // them, so the stale showtimes would simply sit there for good. One
      // CLOSED clears them; after that the value stops changing and stops
      // being rewritten, so nothing fakes a heartbeat either. Same treatment
      // as a retired Nigloland ride.
      const age = signageRowAge(entry, nowMs);
      if (age !== null && age > MAX_SIGNAGE_AGE_MS) {
        staleRows++;
        liveData.push({id: entityId, status: 'CLOSED'} as LiveData);
        continue;
      }
      const ld: LiveData = {id: entityId, status: 'CLOSED'} as LiveData;

      if (entry.showTimes !== null && entry.showTimes !== undefined) {
        // Show entity
        if (Array.isArray(entry.showTimes) && entry.showTimes.length > 0) {
          ld.status = 'OPERATING' as any;
          ld.showtimes = entry.showTimes.map((time: string) => {
            // Show times are in "YYYY-MM-DD HH:mm:ss" format in Europe/Berlin
            return {
              startTime: this.formatShowTime(time),
              endTime: null,
              type: 'Showtime',
            };
          });
        } else {
          ld.status = 'CLOSED' as any;
        }
      } else if (entry.waitTime !== null && entry.waitTime !== undefined) {
        // Attraction with wait time
        ld.status = (entry.open ? 'OPERATING' : 'CLOSED') as any;
        if (entry.open) {
          ld.queue = {
            STANDBY: {waitTime: typeof entry.waitTime === 'number' ? entry.waitTime : null},
          };
        }
      } else if (entry.open !== null && entry.open !== undefined) {
        // Entity with just open/closed status
        ld.status = (entry.open ? 'OPERATING' : 'CLOSED') as any;
      }

      liveData.push(ld);
    }

    // Every row going stale at once means the feed stopped, not that the
    // estate retired overnight. The output is still safe — everything reads
    // CLOSED — but it is worth saying out loud rather than inferring from a
    // park that has quietly gone dark.
    if (staleRows > 0 && staleRows === liveData.length) {
      console.error(
        `[Phantasialand] every signage row (${staleRows}) is older than ${MAX_SIGNAGE_AGE_MS / 86400000}d — the feed has probably stopped updating`,
      );
    }

    await this.addQuickPasses(liveData);

    return liveData;
  }

  /**
   * Format a show time string ("YYYY-MM-DD HH:mm:ss") from Europe/Berlin
   * into an ISO 8601 string with correct timezone offset.
   */
  private formatShowTime(timeStr: string): string {
    // timeStr is "YYYY-MM-DD HH:mm:ss" in Europe/Berlin local time
    const dateStr = timeStr.substring(0, 10); // "YYYY-MM-DD"
    const timePart = timeStr.substring(11);   // "HH:mm:ss"
    return constructDateTime(dateStr, timePart, this.timezone);
  }

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const [calendar, parkInfos] = await Promise.all([
      this.getCalendarJSON(),
      this.getParkInfos(),
    ]);
    const scheduleEntries: EntitySchedule['schedule'] = [];

    for (const event of calendar) {
      const title = event.title || '';

      // Skip "closed" entries
      if (title.toLowerCase().includes('closed')) continue;

      // Parse hours from title
      const hours = this.parseHours(title);
      if (!hours) continue;

      // Calendar may have days_selected array or a single date field
      const dates: string[] = [];
      if (event.days_selected && Array.isArray(event.days_selected)) {
        dates.push(...event.days_selected.filter(Boolean));
      } else if (event.date) {
        dates.push(event.date);
      }

      for (const dateStr of dates) {
        const openingTime = constructDateTime(dateStr, hours.open, this.timezone);
        const closingTime = constructDateTime(dateStr, hours.close, this.timezone);

        scheduleEntries.push({
          date: dateStr,
          type: 'OPERATING',
          openingTime,
          closingTime,
        });
      }
    }

    const today = formatDate(new Date(), this.timezone);
    const todayIdx = scheduleEntries.findIndex((e: any) => e.date === today);

    // Apply live override for today's closing time from park-infos API
    if (parkInfos?.close) {
      if (todayIdx >= 0) {
        // parkInfos.close is "YYYY-MM-DD HH:mm:ss" in local time
        const closeParts = parkInfos.close.split(' ');
        if (closeParts.length === 2 && closeParts[0] === today) {
          const liveClose = constructDateTime(today, closeParts[1], this.timezone);
          // Only override if live closing is after the calendar opening
          if (liveClose > scheduleEntries[todayIdx].openingTime) {
            scheduleEntries[todayIdx].closingTime = liveClose;
          }
        }
      }
    }

    // The Ultimate pass is only sold for today.
    if (todayIdx >= 0) {
      const ultimate = (await this.getQuickPasses())?.find((pass) => pass.code === QUICK_PASS_ULTIMATE);
      if (ultimate && ultimate.price !== null) {
        scheduleEntries[todayIdx].purchases = [{
          type: 'PACKAGE',
          id: `quickpass-${ultimate.code}`,
          name: ultimate.name,
          price: {amount: ultimate.price, currency: 'EUR'},
          available: ultimate.available,
        }];
      }
    }

    return [{
      id: 'phantasialand',
      schedule: scheduleEntries,
    } as EntitySchedule];
  }

  /**
   * Parse opening hours from a title string.
   * Supports two formats:
   * - AM/PM: "09 a.m. until 06 p.m.", "11 a.m. – 08 p.m."
   * - 24h: "11:00 – 20:00" (or with regular dash)
   */
  private parseHours(title: string): {open: string; close: string} | null {
    // 12h format: "09 a.m. until 06 p.m.", "09 a.m. until 11 a.m.", "12 p.m. until 08 p.m."
    // or with a dash: "11 a.m. – 08 p.m."
    const h12Match = title.match(/(\d{1,2})\s*([ap])\.m\.\s*(?:until|[–\-])\s*(\d{1,2})\s*([ap])\.m\./i);
    if (h12Match) {
      const to24 = (hour: string, meridiem: string) =>
        (parseInt(hour, 10) % 12) + (meridiem.toLowerCase() === 'p' ? 12 : 0);
      return {
        open: String(to24(h12Match[1], h12Match[2])).padStart(2, '0') + ':00',
        close: String(to24(h12Match[3], h12Match[4])).padStart(2, '0') + ':00',
      };
    }

    // Try 24h format: "11:00 – 20:00" (en-dash or regular dash)
    const h24Match = title.match(/(\d{1,2}:\d{2})\s*[–\-]\s*(\d{1,2}:\d{2})/);
    if (h24Match) {
      const openTime = h24Match[1].padStart(5, '0');
      const closeTime = h24Match[2].padStart(5, '0');
      return {open: openTime, close: closeTime};
    }

    return null;
  }
}
