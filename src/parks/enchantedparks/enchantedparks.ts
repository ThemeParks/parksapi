import {Destination, type DestinationConstructor} from '../../destination.js';
import {http, type HTTPObj} from '../../http.js';
import {cache, CacheLib} from '../../cache.js';
import config from '../../config.js';
import type {Entity, LiveData, EntitySchedule, ScheduleEntry} from '@themeparks/typelib';
import {constructDateTime, formatDate} from '../../datetime.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';
import {createStatusMap} from '../../statusMap.js';

export type TribeEvent = {
  start_date: string;       // "YYYY-MM-DD HH:MM:SS"
  end_date: string;         // "YYYY-MM-DD HH:MM:SS"
  all_day: boolean;
  categories?: Array<{name: string}>;
};
export type TribeEventsResponse = {
  events: TribeEvent[];
  total_pages?: number;
  next_rest_url?: string;
};


/**
 * Filter Tribe events to those tagged with `categoryName` and convert to
 * operating-hours schedule entries. Skips all-day events (those are
 * marketing/group events, not operating hours).
 */

/** How long a failed water-park listing is skipped when a category can stand in. */
const LISTING_RETRY_MS = 60 * 60 * 1000;
/** How long a master listing re-read past its cache is preferred: the cache's own TTL. */
const MASTER_REFRESH_HOLD_MS = 24 * 60 * 60 * 1000;

export function parseTribeEvents(
  json: TribeEventsResponse,
  categoryName: string,
  timezone: string,
): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  for (const ev of json.events ?? []) {
    if (ev.all_day) continue;
    if (!ev.categories?.some(c => c.name === categoryName)) continue;
    // start_date / end_date are "YYYY-MM-DD HH:MM:SS" wall-clock in `timezone`.
    const [date, startTime] = ev.start_date.split(' ');
    if (!date || !startTime) continue;
    const [endDate, endTime] = ev.end_date.split(' ');
    if (!endDate || !endTime) continue;
    out.push({
      date,
      type: 'OPERATING' as const,
      openingTime: constructDateTime(date, startTime.slice(0, 5), timezone),
      // Use end_date's own date so a cross-midnight close (e.g. evening event
      // ending after 00:00 the next day) doesn't fold the closing time back
      // before opening.
      closingTime: constructDateTime(endDate, endTime.slice(0, 5), timezone),
    });
  }
  return out;
}

/**
 * Fallback parser for the iCal/.ics feed. Extracts VEVENT blocks whose
 * CATEGORIES line includes `categoryName` and converts to operating hours.
 */
export function parseICalFeed(
  text: string,
  categoryName: string,
  timezone: string,
): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  // Split into VEVENT blocks. The text uses CRLF or LF; normalise to LF first.
  const blocks = text.replace(/\r\n/g, '\n').split('BEGIN:VEVENT').slice(1);
  for (const block of blocks) {
    const body = block.split('END:VEVENT')[0];
    // Drop all-day events — they use VALUE=DATE: rather than a TZID:… form.
    if (/DTSTART;VALUE=DATE:/.test(body)) continue;
    const cats = body.match(/^CATEGORIES:(.+)$/m)?.[1] ?? '';
    if (!cats.split(',').map(s => s.trim()).includes(categoryName)) continue;
    const start = body.match(/DTSTART(?:;[^:]+)?:(\d{8})T(\d{6})/);
    const end   = body.match(/DTEND(?:;[^:]+)?:(\d{8})T(\d{6})/);
    if (!start) continue;
    const startDateStr = `${start[1].slice(0,4)}-${start[1].slice(4,6)}-${start[1].slice(6,8)}`;
    const startHm = `${start[2].slice(0,2)}:${start[2].slice(2,4)}`;
    // Use DTEND's own date for closingTime so cross-midnight events (DTEND
    // on the next day) don't fold the closing time back before opening.
    const endDateStr = end
      ? `${end[1].slice(0,4)}-${end[1].slice(4,6)}-${end[1].slice(6,8)}`
      : startDateStr;
    const endHm = end ? `${end[2].slice(0,2)}:${end[2].slice(2,4)}` : startHm;
    out.push({
      date: startDateStr,
      type: 'OPERATING' as const,
      openingTime: constructDateTime(startDateStr, startHm, timezone),
      closingTime: constructDateTime(endDateStr, endHm, timezone),
    });
  }
  return out;
}

export type AttractionStub = {slug: string; name: string};

/**
 * Extract attraction stubs from a `/rides-and-experiences/<path>/` page.
 * Each entry has a slug (URL fragment) and a name (h3 heading text).
 *
 * The pages embed each ride as a card with a link
 *   <a href="…/rides-and-experiences/{linkPathSegment}/{slug}/">…</a>
 * and a heading `<h3>{name}</h3>`. Both appear inside the same card markup,
 * so we collect distinct slug→name pairs by walking the HTML in order.
 *
 * `linkPathSegment` is the category segment the detail-page links use —
 * this is independent of whatever page is being scraped. Every attraction
 * (including water-park ones, listed on a separate page) links back to
 * `/rides-and-experiences/attractions/{slug}/`, so ride-listing scrapes
 * always pass `'attractions'` regardless of which page they fetched. Dining
 * cards link to `/rides-and-experiences/dining/{slug}/`, so dining scrapes
 * pass `'dining'`.
 */
export function parseAttractionsPage(html: string, linkPathSegment: string = 'attractions'): AttractionStub[] {
  const seen = new Set<string>();
  const out: AttractionStub[] = [];
  // Two-phase h3 search: first look for the next <h3> within ~2KB after the
  // link (the common case — h3 inside or immediately after the card's <a>).
  // If none is found, fall back to the most-recent <h3> in the 2KB before the
  // link (for cards that put the heading above the anchor).
  const escapedSegment = linkPathSegment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const linkRe = new RegExp(
    `href=["'][^"']*/rides-and-experiences/${escapedSegment}/([a-z0-9][a-z0-9-]*)/?["'][^>]*>`,
    'gi',
  );
  const h3Re = /<h3[^>]*>([\s\S]*?)<\/h3>/gi;
  for (const m of html.matchAll(linkRe)) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    const linkPos = m.index!;
    // Search a window of ~2KB after the link first, then before, for the nearest h3.
    const afterStart = linkPos;
    const afterEnd = Math.min(html.length, linkPos + 2000);
    const afterWindow = html.slice(afterStart, afterEnd);
    let h3: RegExpMatchArray | null = null;
    // Try after the link
    h3Re.lastIndex = 0;
    const afterMatch = h3Re.exec(afterWindow);
    if (afterMatch) {
      h3 = afterMatch;
    } else {
      // Try before the link
      const beforeStart = Math.max(0, linkPos - 2000);
      const beforeWindow = html.slice(beforeStart, linkPos);
      h3Re.lastIndex = 0;
      let candidate: RegExpMatchArray | null = null;
      let cur: RegExpMatchArray | null;
      while ((cur = h3Re.exec(beforeWindow)) !== null) {
        candidate = cur;
      }
      h3 = candidate;
    }
    if (!h3) continue;
    const name = decodeHtmlEntities(stripHtmlTags(h3[1]));
    if (!name) continue;
    seen.add(slug);
    out.push({slug, name});
  }
  return out;
}

/**
 * Slugify a name for use in an entity id. Shows have no detail-page URL to
 * take a slug from (see {@link parseShowsPage}), so we derive one from the
 * display name instead: strip trademark/ampersand glyphs, lowercase, and
 * collapse everything else to single hyphens.
 */
function slugify(name: string): string {
  return name
    .replace(/[™®©]/g, '')
    .replace(/&/g, ' and ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Extract show stubs from a `/rides-and-experiences/<path>/` page (e.g.
 * `live-entertainment`). Unlike rides and dining, show cards have no
 * individual detail-page link to take a slug from — they're inline content
 * blocks:
 *   <article class="… category-{categorySlug} …">
 *     <figure>…</figure>
 *     <div class="container"><h4>{name}</h4> … </div>
 *   </article>
 *
 * `categorySlug` is the WordPress category class suffix (e.g.
 * `live-entertainment`) that marks a card as a show rather than one of the
 * other card types (footer CTAs, upsells, …) mixed into the same page.
 */
export function parseShowsPage(html: string, categorySlug: string): AttractionStub[] {
  const seen = new Set<string>();
  const out: AttractionStub[] = [];
  const escapedCategory = categorySlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cardRe = new RegExp(`<article\\b[^>]*\\bcategory-${escapedCategory}\\b[^>]*>`, 'gi');
  const h4Re = /<h4[^>]*>([\s\S]*?)<\/h4>/i;
  for (const m of html.matchAll(cardRe)) {
    const cardStart = m.index! + m[0].length;
    const cardEnd = Math.min(html.length, cardStart + 3000);
    const window = html.slice(cardStart, cardEnd);
    const h4 = h4Re.exec(window);
    if (!h4) continue;
    const name = decodeHtmlEntities(stripHtmlTags(h4[1]));
    if (!name) continue;
    const slug = slugify(name);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push({slug, name});
  }
  return out;
}

/** One page record from the WP REST `pages` endpoint (`_fields=slug,link`). */
export type WpPage = {slug: string; link: string};

/**
 * Ride slugs from WP REST page records. The slug is taken from the page's
 * `link` (`…/rides-and-experiences/attractions/{slug}/`), the same URL the
 * listing cards link to, so it keys exactly like {@link parseAttractionsPage}.
 * Pages that are not attraction detail pages (dining, landing pages) are
 * skipped, since a category can tag more than rides.
 */
export function parseCategoryRideSlugs(pages: WpPage[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const p of pages ?? []) {
    const m = typeof p?.link === 'string'
      ? p.link.match(/\/rides-and-experiences\/attractions\/([a-z0-9][a-z0-9-]*)\/?(?:[?#].*)?$/i)
      : null;
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push(m[1]);
  }
  return out;
}

/**
 * Where a water park's ride membership came from on this build.
 *
 * - `listing`: the park's own listing page.
 * - `category`: the WP category, with the listing down.
 * - `roster`: the configured {@link ParkConfig.knownRides}, with the listing
 *   down and the category present but tagging no pages.
 * - `off-season`: as `roster`, but none of the known rides is on the master
 *   listing either, so the water park has no published rides.
 */
export type WaterParkSource = 'listing' | 'category' | 'roster' | 'off-season';

/**
 * The WP category exists and tags no pages at all. This is the operator's
 * own answer (the category is there, it is empty), unlike a failed request
 * or a missing category, which say nothing about the park.
 */
export class EmptyCategoryError extends Error {
  constructor(message: string, options?: {cause?: unknown}) {
    super(message, options);
    this.name = 'EmptyCategoryError';
  }
}

// ===== Live ride status (operator guest-experience API) =====
//
// The operator runs a guest-experience platform whose live feed publishes a
// per-attraction `operationalStatus`. It's the only real-time source for these
// parks (there are no published wait times). The status distinguishes an
// all-day CLOSED ride from a temporarily-DOWN one — a distinction the operator
// app itself collapses. Endpoint + key are config (kept in `.env`), never
// hardcoded here.

/** One attraction record from the operator's live feed. */
export type LiveFeature = {
  /** Display name, prefixed with a park code, e.g. "WOF - RipCord". */
  name: string;
  /**
   * Stable UUID of the site the feature belongs to (the feed's
   * `parentAssignmentId`, which equals the site's `id`). Preferred over the
   * display name for site selection — it survives renames.
   */
  siteId: string;
  /** Free-text operational status, e.g. "Open", "Temporarily Closed". */
  operationalStatus: string;
};

/**
 * Map the feed's free-text status to a framework status. The feed uses
 * inconsistent casing (Open/OPEN) and both spaced and underscored temporary-
 * closure strings; `createStatusMap` lowercases before lookup so one entry per
 * spelling covers every casing. Unknown/empty defaults to CLOSED and logs once.
 */
export const mapFeatureStatus = createStatusMap(
  {
    OPERATING: ['open', 'opened'],
    DOWN: ['temporarily closed', 'temporarily_closed', 'temp closed', 'temp closed due weather'],
    CLOSED: ['closed', 'not scheduled', ''],
  },
  {parkName: 'EnchantedParks', defaultStatus: 'CLOSED'},
);

/**
 * Normalize a scraped ride name for cross-source matching: fold curly
 * apostrophes and trademark glyphs, lowercase, and collapse any run of
 * non-alphanumerics to a single space. Does NOT strip leading words.
 */
export function normalizeRideName(name: string): string {
  return name
    .replace(/[‘’]/g, "'")
    .replace(/[™®©]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Normalize a live-feed feature name. Same as {@link normalizeRideName} but
 * first strips the uppercase park-code prefix ("WOF - ", "OOF - ", "SSA - ")
 * that the feed carries and the scraped ride names don't. The prefix strip is
 * uppercase-only so it can't eat a leading word from a scraped name. Some
 * sites add a zone code after it; see {@link normalizeFeatureNameWithoutZone}.
 */
export function normalizeFeatureName(name: string): string {
  return normalizeRideName(stripParkCode(name));
}

/** The uppercase park-code prefix ("WOF - ", "SL - "), case-sensitive. */
function stripParkCode(name: string): string {
  return name.replace(/^[A-Z]{2,5}\s*-\s*/, '');
}

/**
 * A zone code after the park code, separated by a space, not a dash:
 * "SL - A4 Colossus", "SL - BBS Taz Twisters", "SL - HH Tornado". One to
 * three uppercase letters plus an optional digit. Pure numbers ("1904", a
 * restaurant) and tokens with punctuation ("F&B", "MR.") never match.
 */
const ZONE_CODE = /^[A-Z]{1,3}\d?\s+(?=\S)/;

/**
 * Normalized feature name with a leading zone code removed, or `undefined`
 * when there is no zone-code-shaped token to remove.
 *
 * This is only a second-choice key (see {@link matchFeaturesToLiveData}): a
 * real ride name can start with a short capitalised word ("THE JOKER…"), so
 * the zone-less form is used only when the full name matches nothing.
 */
export function normalizeFeatureNameWithoutZone(name: string): string | undefined {
  const rest = stripParkCode(name);
  if (!ZONE_CODE.test(rest)) return undefined;
  const key = normalizeRideName(rest.replace(ZONE_CODE, ''));
  return key || undefined;
}

/**
 * Join live-feed features to scraped ride entities by normalized name and
 * emit LiveData. Only features whose `siteId` is in `siteIds` are used, so a
 * same-named ride at a sibling park can't bleed across. Features with no
 * matching ride entity (POS registers, gates, retail carts, points offers) are
 * dropped — the ride roster is the scraped entity list, not the feed.
 */
export function matchFeaturesToLiveData(
  features: LiveFeature[],
  siteIds: string[],
  rides: Array<{id: string; name: string}>,
): LiveData[] {
  if (!siteIds.length) return [];
  const siteSet = new Set(siteIds);
  const rideKeys = new Set(rides.map(r => normalizeRideName(r.name)));
  const statusByName = new Map<string, string>();
  // Keyed with the zone code removed; consulted only when the full name
  // matches nothing, so a ride whose own name starts with a short capitalised
  // word still joins on its full name first. A feature whose full name
  // already names a ride is spoken for and offers no zone-less key.
  const statusByZonelessName = new Map<string, string>();
  // Two features in different zones can reduce to the same zone-less key. If
  // they disagree on status, feed order would decide which one a ride gets,
  // so an ambiguous key is dropped instead: better no reading than a guess.
  const ambiguousZoneless = new Set<string>();
  for (const f of features) {
    if (!siteSet.has(f.siteId)) continue;
    const status = mapFeatureStatus(f.operationalStatus);
    const key = normalizeFeatureName(f.name);
    if (key) statusByName.set(key, status);
    if (key && rideKeys.has(key)) continue;
    const zoneless = normalizeFeatureNameWithoutZone(f.name);
    if (!zoneless) continue;
    const seen = statusByZonelessName.get(zoneless);
    if (seen !== undefined && seen !== status) ambiguousZoneless.add(zoneless);
    statusByZonelessName.set(zoneless, status);
  }
  for (const k of ambiguousZoneless) statusByZonelessName.delete(k);

  const out: LiveData[] = [];
  const emitted = new Set<string>();
  for (const r of rides) {
    if (emitted.has(r.id)) continue;
    const key = normalizeRideName(r.name);
    const status = statusByName.get(key) ?? statusByZonelessName.get(key);
    if (!status) continue;
    emitted.add(r.id);
    out.push({id: r.id, status} as LiveData);
  }
  return out;
}

export type ParkConfig = {
  /** Entity id, e.g. `enchantedparks_park_VF` */
  id: string;
  /** Short code used in attraction ids (e.g. `VF`, `VFW`). Must be unique across parks in this destination. */
  code: string;
  /** Display name */
  name: string;
  /** Path under `/rides-and-experiences/` whose page lists this park's attractions */
  ridesPath: string;
  /**
   * WordPress category slug that tags this park's ride pages (e.g.
   * `hurricane-harbor`). Water parks only: when the {@link ridesPath} listing
   * fails or parses empty, membership falls back to this category. Omit when
   * the site's category is unused (empty).
   */
  ridesCategory?: string;
  /**
   * Slugs of this water park's rides, for the off-season. Some operators
   * unpublish a water park's listing page and every one of its ride pages
   * when it closes for the year, and untag the {@link ridesCategory}. With
   * the listing failing and the category present but empty, membership is
   * the master listing's rides that appear here. If none of them appear,
   * the water park has no published rides and the theme park builds on its
   * own. Without this list that case rejects the build, as before.
   *
   * Consulted only on that positive answer from the category. A failed
   * category request, or a category that is gone, still rejects. A ride
   * that is not listed here and is on the master listing while both
   * sources are down lands under the theme park, so keep it current.
   */
  knownRides?: string[];
  /** Path under `/rides-and-experiences/` whose page lists this park's dining locations. Omit if not scraped. */
  diningPath?: string;
  /** Path/category under `/rides-and-experiences/` whose page lists this park's shows. Omit if not scraped. */
  showsPath?: string;
  /** Tribe Events category name that flags this park's operating-hours events (e.g. `Park Hours`, `Waterpark Hours`) */
  scheduleCategory: string;
  /** Park-level geographic location (lat/lng). Required for the harness's anchor-entity check. */
  location?: {latitude: number; longitude: number};
};

/** WP REST page size for category lookups (the API's maximum). */
const WP_PER_PAGE = 100;

/** Paginated list of live attraction statuses across every site. */
const LIST_FEATURES_QUERY =
  'query($nextToken:String){ listFeatures(limit:300, nextToken:$nextToken){ nextToken items{ name parentAssignmentId operationalStatus } } }';

/** Refusals in a row from the live feed before a park starts to wait between requests. */
const LIVE_REFUSALS_BEFORE_WAIT = 3;
/** How long a refused park then waits before it asks the live feed again. */
const LIVE_REFUSAL_WAIT_MS = 30 * 60 * 1000;
/** Refusals further apart than this are not "in a row". Longer than the wait, so the count survives it. */
const LIVE_REFUSAL_MEMORY_SECONDS = 2 * 60 * 60;

type LiveRefusals = {count: number; waitUntil: number};

/**
 * Whether a failed request was turned away by the server (401, 403, 429), as
 * opposed to a timeout, a server fault or an unreadable answer.
 */
export function isRefusal(error: unknown): boolean {
  const status = error instanceof Error ? /HTTP request not OK: (\d{3})/.exec(error.message)?.[1] : undefined;
  return status === '401' || status === '403' || status === '429';
}

/**
 * How long an empty scrape is worth remembering.
 *
 * Long enough to spare a genuinely empty page a refetch on every build, short
 * enough that recovering from a broken one is a coffee break rather than a
 * day.
 */
const EMPTY_SCRAPE_TTL_SECONDS = 60 * 15;

/**
 * TTL for a scraped result: the caller's own TTL for a real answer, fifteen
 * minutes for an empty one.
 *
 * The schedule scrape swallows a failure and returns `[]`, and dining/shows
 * listings can legitimately be empty. Cached at full length, one bad answer
 * becomes a day of pretending the page is empty. The cache key is built from
 * the method arguments, so re-pointing the host does not change the key and a
 * poisoned entry sits there until it expires.
 *
 * Empty is not always a failure: a park out of season really does publish no
 * calendar, and a waterpark really does have no shows. So an empty answer is
 * kept, briefly, and treated as provisional rather than as the day's truth.
 *
 * Listing scrapes that feed the entity list do not return `[]` on failure at
 * all: they throw, and a rejected call is never cached (see
 * {@link EnchantedParks.scrapeAttractions}).
 */
export const scrapeTtl = (fullTtlSeconds: number) =>
  (rows: unknown[]) => (rows.length ? fullTtlSeconds : EMPTY_SCRAPE_TTL_SECONDS);

class EnchantedParks extends Destination {
  /** Subdomain root, e.g. `https://valleyfair.enchantedparks.com` (no trailing slash) */
  @config subdomain: string = '';
  /** Top-level destination id, e.g. `enchantedparks_valleyfair` */
  @config destinationId: string = '';
  /** Display name for the DESTINATION entity */
  @config destinationName: string = '';
  /** Optional theme-park child PARK */
  themePark?: ParkConfig;
  /** Optional water-park child PARK */
  waterPark?: ParkConfig;
  /** Destination-level geographic location (lat/lng) */
  destinationLocation?: {latitude: number; longitude: number};

  /**
   * Optional snapshot of per-attraction coordinates, keyed by attraction
   * name. The EP WordPress source does not expose ride-level lat/lng, so
   * without this every sync proposes deleting the existing
   * location data on each attraction. Subclasses load a static JSON
   * snapshot from `locations/<slug>.json` taken when the park was migrated.
   * Attractions added by EP later will land without coordinates until theirs
   * are added by hand.
   */
  protected attractionLocations?: Record<string, {latitude: number; longitude: number}>;

  /**
   * Lookup table for attractionLocations, keyed by normalized name. Lazily
   * built on first use so subclasses can assign `attractionLocations` in
   * the constructor without ordering concerns.
   */
  private normalizedLocations?: Map<string, {latitude: number; longitude: number}>;

  /**
   * Normalize ride names for cross-source matching. The WP source uses
   * curly apostrophes (’ U+2019) while the wiki snapshot stores straight
   * ones — without folding both to the same form we lose ~20% of matches.
   */
  private normalizeName(name: string): string {
    return name.replace(/[‘’]/g, "'").toLowerCase();
  }

  protected lookupAttractionLocation(
    rideName: string,
  ): {latitude: number; longitude: number} | undefined {
    if (!this.attractionLocations) return undefined;
    if (!this.normalizedLocations) {
      this.normalizedLocations = new Map(
        Object.entries(this.attractionLocations).map(
          ([k, v]) => [this.normalizeName(k), v] as const,
        ),
      );
    }
    return this.normalizedLocations.get(this.normalizeName(rideName));
  }
  /** IANA timezone for the destination */
  @config timezone: string = 'America/Chicago';

  /**
   * Operator live guest-experience API — GraphQL endpoint and public key.
   * Empty by default; real values come from `.env` (never hardcoded per the
   * no-secrets rule). When either is empty, live data is skipped.
   */
  @config liveStatusEndpoint: string = '';
  @config liveStatusApiKey: string = '';

  /**
   * Stable site UUID(s) in the operator's live feed that belong to this
   * destination (matched against a feature's `parentAssignmentId`). Set per
   * subclass. When unset, live data is skipped.
   */
  liveStatusSiteIds?: string[];

  /**
   * How many days ahead {@link scrapeSchedule} asks the events API for.
   *
   * A window that ends before opening day gets no events back, and the iCal
   * fallback then answers with only the first day of each recurring run, so a
   * park whose next season is further off than this publishes a calendar with
   * most of its days missing.
   */
  protected scheduleDaysAhead = 90;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('ENCHANTEDPARKS');
    // Apply themePark/waterPark/destinationLocation from options.config since they aren't @config primitives.
    const cfg = (options?.config ?? {}) as Partial<EnchantedParks>;
    if (cfg.themePark) this.themePark = cfg.themePark;
    if (cfg.waterPark) this.waterPark = cfg.waterPark;
    if (cfg.destinationLocation) this.destinationLocation = cfg.destinationLocation;
    if (cfg.liveStatusSiteIds) this.liveStatusSiteIds = cfg.liveStatusSiteIds;
  }

  /** Cache-key prefix so multiple Enchanted Parks don't collide on shared cache keys. */
  getCacheKeyPrefix(): string {
    return `enchantedparks:${this.destinationId}`;
  }

  protected async _init(): Promise<void> {
    if (!this.subdomain) {
      throw new Error(
        `${this.constructor.name} requires a subdomain to be configured ` +
        `(set ${this.constructor.name.toUpperCase()}_SUBDOMAIN or ENCHANTEDPARKS_SUBDOMAIN in .env)`,
      );
    }
  }

  // ===== HTTP =====

  /**
   * Fetch one page of Tribe Events for a date range. The WP plugin silently
   * caps page size at 50 regardless of `per_page`, so callers must paginate
   * (`page=1, 2, …`) using the `total_pages` field in the response. We
   * request `per_page=50` to make the cap explicit at the call site.
   */
  @http({cacheSeconds: 60 * 60, retries: 2})
  async fetchTribeEvents(startDate: string, endDate: string, page: number = 1): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.subdomain}/wp-json/tribe/events/v1/events?per_page=50&page=${page}&start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 60 * 60, retries: 2})
  async fetchICalFeed(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.subdomain}/?post_type=tribe_events&ical=1&eventDisplay=list`,
      options: {json: false},
    } as any as HTTPObj;
  }

  @http({cacheSeconds: 60 * 60 * 24, retries: 2})
  async fetchAttractionsPage(ridesPath: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.subdomain}/rides-and-experiences/${ridesPath}/`,
      options: {json: false},
    } as any as HTTPObj;
  }

  /**
   * WP REST category lookup by slug. Not HTTP-cached: the membership built
   * from it is cached one level up ({@link scrapeCategoryRides}), and only
   * when it succeeds.
   */
  @http({cacheSeconds: 0, retries: 2})
  async fetchWpCategory(slug: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.subdomain}/wp-json/wp/v2/categories?slug=${encodeURIComponent(slug)}&_fields=id,slug`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * One page of WP REST pages tagged with a category. Not HTTP-cached, so
   * the live `X-WP-TotalPages` header is always available for pagination
   * (a cached response is rebuilt without its headers).
   */
  @http({cacheSeconds: 0, retries: 2})
  async fetchWpCategoryPages(categoryId: number, page: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.subdomain}/wp-json/wp/v2/pages?categories=${categoryId}&per_page=${WP_PER_PAGE}&page=${page}&_fields=slug,link`,
      options: {json: true},
    } as any as HTTPObj;
  }

  // ===== Schedule scraping =====

  /**
   * Schedule for the next {@link scheduleDaysAhead} days for one specific category. Tries the
   * Tribe REST endpoint first (paginating through all pages, since the
   * server caps each at 50 events); on any failure or empty result, falls
   * back to the iCal feed. Returns [] when both sources fail.
   *
   * Cached 1h.
   */
  @cache({callback: scrapeTtl(60 * 60 * 12)})
  async scrapeSchedule(category: string): Promise<ScheduleEntry[]> {
    const today = new Date();
    const end = new Date(today.getTime() + this.scheduleDaysAhead * 24 * 60 * 60 * 1000);
    // Anchor the date-range window on the destination's local calendar day
    // rather than UTC. `toISOString().slice(0,10)` was off by ±1 day across
    // the local-midnight boundary, which could drop a day from the query
    // range (e.g. at 11pm UTC for an America/Chicago park, the local date
    // is already the next day but UTC is still on the current day).
    const startStr = formatDate(today, this.timezone);
    const endStr = formatDate(end, this.timezone);

    try {
      const all: ScheduleEntry[] = [];
      let page = 1;
      // Safety cap so a malformed response (total_pages: huge) can't loop
      // indefinitely. 30 pages × 50 events = 1500 events — well above any
      // realistic season.
      const MAX_PAGES = 30;
      while (page <= MAX_PAGES) {
        const resp = await this.fetchTribeEvents(startStr, endStr, page);
        const json = await resp.json() as TribeEventsResponse;
        const pageEntries = parseTribeEvents(json, category, this.timezone);
        all.push(...pageEntries);
        const totalPages = json.total_pages ?? 1;
        if (page >= totalPages) break;
        page += 1;
      }
      if (all.length > 0) return all;
      // Fall through to iCal if Tribe returned no matches — possible if WP
      // changes the REST contract or temporarily strips categories.
    } catch {
      // Fall through to iCal on any Tribe REST failure.
    }

    try {
      const resp = await this.fetchICalFeed();
      const text = await resp.text();
      return parseICalFeed(text, category, this.timezone);
    } catch {
      return [];
    }
  }

  // ===== Attraction scraping =====
  //
  // Every listing scrape below feeds buildEntityList, so none of them may
  // turn a failed fetch into an empty answer. An empty answer is a valid
  // entity list with rows missing, and a consumer diffing entity lists reads
  // missing rows as deletions. Worse, the water park's listing decides which
  // rides on the master attractions list belong to it: an empty water-park
  // answer re-homes every one of its rides under the theme park, with new ids.
  //
  // So a failed fetch throws. getEntities() rejects, the consumer's entity
  // sync aborts, and nothing changes. A rejected @cache call is not stored,
  // so the next build fetches again rather than replaying the failure.

  /**
   * Fetch and parse the rides listing for one PARK.
   *
   * Throws if the page cannot be fetched, and also if it parses to no rides
   * at all: a rides listing is never legitimately empty (the pages stay up
   * out of season), so an empty parse means the page moved or its markup
   * changed, and treating it as "no rides" would drop or re-home them all.
   */
  @cache({callback: scrapeTtl(60 * 60 * 24)})
  async scrapeAttractions(ridesPath: string): Promise<AttractionStub[]> {
    const html = await this.fetchListingHtml(ridesPath);
    const rides = parseAttractionsPage(html);
    if (!rides.length) {
      throw new Error(
        `${this.constructor.name}: rides listing "${ridesPath}" parsed to 0 rides; ` +
        'refusing to publish a partial entity list',
      );
    }
    return rides;
  }

  /**
   * Fetch and parse the dining listing for one PARK. Same page shape as
   * {@link scrapeAttractions} (the WP theme reuses its card markup for every
   * `/rides-and-experiences/<category>/` listing), just pointed at the
   * dining category and linking back to `/rides-and-experiences/dining/…`
   * detail pages instead of `/attractions/…`.
   *
   * Throws if the page cannot be fetched, for the same reason as
   * {@link scrapeAttractions}. An empty parse is allowed through.
   */
  @cache({callback: scrapeTtl(60 * 60 * 24)})
  async scrapeDining(diningPath: string): Promise<AttractionStub[]> {
    const html = await this.fetchListingHtml(diningPath);
    return parseAttractionsPage(html, 'dining');
  }

  /**
   * Fetch and parse the shows listing for one PARK. See
   * {@link parseShowsPage} for why this needs its own parser rather than
   * reusing {@link parseAttractionsPage}.
   *
   * Throws if the page cannot be fetched, for the same reason as
   * {@link scrapeAttractions}. An empty parse is allowed through: a park can
   * genuinely have no shows scheduled.
   */
  @cache({callback: scrapeTtl(60 * 60 * 24)})
  async scrapeShows(showsPath: string): Promise<AttractionStub[]> {
    const html = await this.fetchListingHtml(showsPath);
    return parseShowsPage(html, showsPath);
  }

  /**
   * Fetch one `/rides-and-experiences/<path>/` page as text. Wraps the HTTP
   * error with the path that failed, minus the origin, so a rejected entity
   * build names the page to re-point.
   */
  private async fetchListingHtml(path: string): Promise<string> {
    try {
      const resp = await this.fetchAttractionsPage(path);
      return await resp.text();
    } catch (err) {
      // The HTTP layer's message leads with the full URL; keep the status
      // and drop the origin, since the subdomain is deployment config.
      const reason = (err instanceof Error ? err.message.split('\n')[0] : String(err))
        .replace(/https?:\/\/[^\s/]+/gi, '');
      throw new Error(
        `${this.constructor.name}: listing page "${path}" could not be fetched (${reason}); ` +
        'refusing to publish a partial entity list',
        {cause: err},
      );
    }
  }

  /**
   * Ride slugs tagged with a WP category, via the REST API. Follows
   * `X-WP-TotalPages`; without the header it stops on a short page.
   *
   * Throws if the category is unknown, a page fails, or no ride pages are
   * tagged: every one of those would otherwise re-home the rides it was
   * meant to place. A category that exists and tags no pages at all throws
   * {@link EmptyCategoryError}, which the off-season roster may answer. A
   * rejected call is not cached, so the season's first tagged page is seen
   * on the next build.
   */
  @cache({ttlSeconds: 60 * 60 * 24})
  async scrapeCategoryRides(categorySlug: string): Promise<string[]> {
    try {
      const catResp = await this.fetchWpCategory(categorySlug);
      const cats = await catResp.json() as Array<{id?: number; slug?: string}>;
      const cat = Array.isArray(cats) ? cats.find(c => c?.slug === categorySlug) : undefined;
      if (!cat || typeof cat.id !== 'number') throw new Error('category not found');

      const pages: WpPage[] = [];
      const MAX_PAGES = 20;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const resp = await this.fetchWpCategoryPages(cat.id, page);
        const batch = await resp.json() as WpPage[];
        if (!Array.isArray(batch)) throw new Error('unexpected pages response');
        pages.push(...batch);
        const totalPages = Number(resp.response?.headers?.get('x-wp-totalpages'));
        if (Number.isFinite(totalPages) && totalPages > 0) {
          if (page >= totalPages) break;
        } else if (batch.length < WP_PER_PAGE) {
          break;
        }
      }
      // Zero tagged pages is the category's own answer. Pages that carry no
      // ride link are a format change, which proves nothing about the park.
      if (!pages.length) throw new EmptyCategoryError('no ride pages tagged');
      const slugs = parseCategoryRideSlugs(pages);
      if (!slugs.length) throw new Error('no ride pages tagged');
      return slugs;
    } catch (err) {
      const reason = (err instanceof Error ? err.message.split('\n')[0] : String(err))
        .replace(/https?:\/\/[^\s/]+/gi, '');
      const message = `category "${categorySlug}" could not be resolved (${reason})`;
      if (err instanceof EmptyCategoryError) throw new EmptyCategoryError(message, {cause: err});
      throw new Error(message, {cause: err});
    }
  }

  /**
   * Ride rosters for both parks, with water-park membership resolved.
   *
   * The master `attractions` listing carries every ride, water-park ones
   * included; the water park's own listing says which are its. If that
   * listing fails (or parses empty) and the park has a {@link
   * ParkConfig.ridesCategory}, membership comes from the WP category instead,
   * with names still taken from the master list. If the category exists but
   * tags nothing and the park has {@link ParkConfig.knownRides}, membership is
   * the master list's rides on that roster, which is empty in the off-season.
   * Otherwise, if both fail this throws: reading the master list alone would
   * re-home every water-park ride under the theme park.
   */
  /** Water-park listings seen failing, by path: when, and why (instance memory, never cached). */
  private listingDownAt = new Map<string, number>();
  private listingDownReason = new Map<string, string>();
  /**
   * A master listing re-read past its cache because the category named rides
   * the cached copy lacked (instance memory). The cached copy can be a day old,
   * and at the season's start that day is the water park's first.
   */
  private freshMaster?: {at: number; rides: AttractionStub[]};

  protected async resolveParkRides(): Promise<{
    water: AttractionStub[];
    theme: AttractionStub[];
    waterSource?: WaterParkSource;
  }> {
    let water: AttractionStub[] = [];
    let waterSource: WaterParkSource | undefined;
    let master: AttractionStub[] | undefined;
    const holdingFresh = () =>
      !!this.freshMaster && Date.now() - this.freshMaster.at < MASTER_REFRESH_HOLD_MS;
    const getMaster = async () => {
      if (!this.themePark) return [];
      if (holdingFresh()) master ??= this.freshMaster!.rides;
      master ??= await this.scrapeAttractions(this.themePark.ridesPath);
      return master;
    };

    if (this.waterPark) {
      const category = this.waterPark.ridesCategory;
      // A listing known to be down is not re-requested for an hour when a
      // category can stand in: failures are never cached (so a recovery is seen
      // on the next try), and a permanently unpublished page would otherwise be
      // fetched, and logged, on every entity build and every live tick. Without
      // a category the listing is always tried, so its error still surfaces.
      const downSince = this.listingDownAt.get(this.waterPark.ridesPath);
      const skipListing = !!category && !!this.themePark && downSince !== undefined &&
        Date.now() - downSince < LISTING_RETRY_MS;
      try {
        if (skipListing) throw new Error(this.listingDownReason.get(this.waterPark.ridesPath) ?? 'listing unavailable');
        water = await this.scrapeAttractions(this.waterPark.ridesPath);
        waterSource = 'listing';
        this.listingDownAt.delete(this.waterPark.ridesPath);
      } catch (listingErr) {
        if (!category || !this.themePark) throw listingErr;
        const listingReason = listingErr instanceof Error ? listingErr.message : String(listingErr);
        const firstFailure = !skipListing;
        let members: string[];
        let fromRoster = false;
        try {
          members = await this.scrapeCategoryRides(category);
        } catch (catErr) {
          const roster = this.waterPark.knownRides;
          if (!(catErr instanceof EmptyCategoryError) || !roster?.length) {
            throw new Error(
              `${listingReason}; fallback ${catErr instanceof Error ? catErr.message : catErr}`,
              {cause: catErr},
            );
          }
          // The operator has untagged the category as well as pulling the
          // listing: the off-season. The roster still claims any of its rides
          // the master listing carries, so none is re-homed.
          members = roster;
          fromRoster = true;
        }
        const memberSet = new Set(members);
        water = (await getMaster()).filter(r => memberSet.has(r.slug));
        if (!water.length && !fromRoster && !holdingFresh()) {
          // Tagged rides missing from the cached master listing: re-read it
          // once, uncached. Rides republished for a new season appear on the
          // site before the cached copy expires.
          const rides = parseAttractionsPage(await this.fetchListingHtml(this.themePark.ridesPath));
          if (rides.some(r => memberSet.has(r.slug))) {
            this.freshMaster = {at: Date.now(), rides};
            master = rides;
            water = rides.filter(r => memberSet.has(r.slug));
          }
        }
        if (!water.length && !fromRoster) {
          throw new Error(
            `${listingReason}; fallback category "${category}" matched no rides on the ` +
            `"${this.themePark.ridesPath}" listing`,
          );
        }
        waterSource = !fromRoster ? 'category' : water.length ? 'roster' : 'off-season';
        // Only a listing whose stand-in actually worked is skipped next time: if
        // the category failed too, keep trying the listing so a recovery is seen.
        if (firstFailure) {
          this.listingDownAt.set(this.waterPark.ridesPath, Date.now());
          this.listingDownReason.set(this.waterPark.ridesPath, listingReason);
        }
        if (firstFailure) console.warn(
          `${this.constructor.name}: water-park listing "${this.waterPark.ridesPath}" unavailable; ` +
          (fromRoster
            ? `category "${category}" tags no pages; membership taken from the known-rides roster ` +
              `(${water.length} of ${members.length} on the "${this.themePark.ridesPath}" listing` +
              `${water.length ? '' : ', water park off-season'})`
            : `membership taken from category "${category}" (${water.length} rides)`),
        );
      }
    }

    const claimed = new Set(water.map(r => r.slug));
    // The master attractions page lists every ride including the waterpark
    // ones. Skip slugs already claimed by the waterpark so they don't
    // double-emit.
    const theme = (await getMaster()).filter(r => !claimed.has(r.slug));
    return {water, theme, waterSource};
  }

  // ===== Public-API overrides =====

  async getDestinations(): Promise<Entity[]> {
    if (!this.destinationId) return [];
    const dest: Entity = {
      id: this.destinationId,
      name: this.destinationName,
      entityType: 'DESTINATION',
      timezone: this.timezone,
    } as Entity;
    if (this.destinationLocation) {
      (dest as any).location = this.destinationLocation;
    }
    return [dest];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const parks: Entity[] = [];
    const attractions: Entity[] = [];

    // Resolve water-park membership first so the theme park only gets the rest.
    const {water: wpRides, theme: tpRides} = await this.resolveParkRides();

    if (this.waterPark) {
      const wpEntity: Entity = {
        id: this.waterPark.id,
        name: this.waterPark.name,
        entityType: 'PARK',
        parentId: this.destinationId,
        destinationId: this.destinationId,
        timezone: this.timezone,
      } as Entity;
      if (this.waterPark.location) {
        (wpEntity as any).location = this.waterPark.location;
      }
      parks.push(wpEntity);
      for (const r of wpRides) {
        const entity: Entity = {
          id: `enchantedparks_attraction_${this.waterPark.code}_${r.slug}`,
          name: r.name,
          entityType: 'ATTRACTION',
          parentId: this.waterPark.id,
          parkId: this.waterPark.id,
          destinationId: this.destinationId,
          timezone: this.timezone,
        } as Entity;
        const loc = this.lookupAttractionLocation(r.name);
        if (loc) (entity as any).location = loc;
        attractions.push(entity);
      }
    }

    if (this.themePark) {
      const tpEntity: Entity = {
        id: this.themePark.id,
        name: this.themePark.name,
        entityType: 'PARK',
        parentId: this.destinationId,
        destinationId: this.destinationId,
        timezone: this.timezone,
      } as Entity;
      if (this.themePark.location) {
        (tpEntity as any).location = this.themePark.location;
      }
      parks.push(tpEntity);
      for (const r of tpRides) {
        const entity: Entity = {
          id: `enchantedparks_attraction_${this.themePark.code}_${r.slug}`,
          name: r.name,
          entityType: 'ATTRACTION',
          parentId: this.themePark.id,
          parkId: this.themePark.id,
          destinationId: this.destinationId,
          timezone: this.timezone,
        } as Entity;
        const loc = this.lookupAttractionLocation(r.name);
        if (loc) (entity as any).location = loc;
        attractions.push(entity);
      }

      if (this.themePark.diningPath) {
        const dining = await this.scrapeDining(this.themePark.diningPath);
        for (const d of dining) {
          const entity: Entity = {
            id: `enchantedparks_restaurant_${this.themePark.code}_${d.slug}`,
            name: d.name,
            entityType: 'RESTAURANT',
            parentId: this.themePark.id,
            parkId: this.themePark.id,
            destinationId: this.destinationId,
            timezone: this.timezone,
          } as Entity;
          const loc = this.lookupAttractionLocation(d.name);
          if (loc) (entity as any).location = loc;
          attractions.push(entity);
        }
      }

      if (this.themePark.showsPath) {
        const shows = await this.scrapeShows(this.themePark.showsPath);
        for (const s of shows) {
          const entity: Entity = {
            id: `enchantedparks_show_${this.themePark.code}_${s.slug}`,
            name: s.name,
            entityType: 'SHOW',
            parentId: this.themePark.id,
            parkId: this.themePark.id,
            destinationId: this.destinationId,
            timezone: this.timezone,
          } as Entity;
          const loc = this.lookupAttractionLocation(s.name);
          if (loc) (entity as any).location = loc;
          attractions.push(entity);
        }
      }
    }

    return [...parks, ...attractions];
  }

  // ===== Live ride status =====

  /**
   * Fetch one page of the operator's live attraction feed. Cached 1min at the
   * HTTP layer — every subclass POSTs the same query/body, so the shared HTTP
   * cache serves all six parks from a single network round-trip per page.
   * `retries: 0` — a transient miss just yields no live update this tick.
   */
  @http({cacheSeconds: 120, retries: 0, healthCheckArgs: ['']})
  async fetchFeatures(nextToken: string | null): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: this.liveStatusEndpoint,
      headers: {
        'x-api-key': this.liveStatusApiKey,
        'content-type': 'application/json',
      },
      // Coerce an empty token (e.g. from the health check's args) to null so
      // the feed returns the first page rather than erroring on an empty string.
      body: {query: LIST_FEATURES_QUERY, variables: {nextToken: nextToken || null}},
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * All live attraction records across every site, following pagination.
   * Cached 2min so the feed is fetched once and reused by every park for the
   * window. Returns [] on any failure so live-data build degrades to "no
   * update" rather than throwing.
   *
   * After {@link LIVE_REFUSALS_BEFORE_WAIT} refusals in a row the feed is asked
   * only once per {@link LIVE_REFUSAL_WAIT_MS}. A skipped request returns the
   * same [] as a refused one, so it publishes nothing and closes nothing. Any
   * other outcome, a good answer or a different failure, clears the count.
   */
  @cache({ttlSeconds: 120})
  async getFeatures(): Promise<LiveFeature[]> {
    if (!this.liveStatusEndpoint || !this.liveStatusApiKey) return [];
    const refusalsKey = `${this.constructor.name}:liveFeedRefusals`;
    const refusals = CacheLib.get(refusalsKey) as LiveRefusals | null;
    if (refusals && Date.now() < refusals.waitUntil) return [];
    const out: LiveFeature[] = [];
    let nextToken: string | null = null;
    let guard = 0;
    try {
      do {
        const resp = await this.fetchFeatures(nextToken);
        const data = await resp.json();
        const box = data?.data?.listFeatures;
        if (!box) break;
        for (const it of box.items ?? []) {
          if (!it?.name) continue;
          out.push({
            name: it.name,
            siteId: it.parentAssignmentId ?? '',
            operationalStatus: it.operationalStatus ?? '',
          });
        }
        nextToken = box.nextToken ?? null;
      } while (nextToken && ++guard < 20);
    } catch (error) {
      if (isRefusal(error)) {
        const count = (refusals?.count ?? 0) + 1;
        const waitUntil = count >= LIVE_REFUSALS_BEFORE_WAIT ? Date.now() + LIVE_REFUSAL_WAIT_MS : 0;
        CacheLib.set(refusalsKey, {count, waitUntil} satisfies LiveRefusals, LIVE_REFUSAL_MEMORY_SECONDS);
      } else if (refusals) {
        CacheLib.delete(refusalsKey);
      }
      return [];
    }
    if (refusals) CacheLib.delete(refusalsKey);
    return out;
  }

  /**
   * Rebuild the (entity id, name) pairs for this destination's attractions,
   * using the same id formula as {@link buildEntityList} so live data attaches
   * to the entities already emitted. Restaurants and shows are excluded — the
   * live feed only carries attractions.
   */
  private async getAttractionStubs(): Promise<Array<{id: string; name: string}>> {
    const stubs: Array<{id: string; name: string}> = [];

    const {water, theme} = await this.resolveParkRides();
    if (this.waterPark) {
      for (const r of water) {
        stubs.push({id: `enchantedparks_attraction_${this.waterPark.code}_${r.slug}`, name: r.name});
      }
    }

    if (this.themePark) {
      for (const r of theme) {
        stubs.push({id: `enchantedparks_attraction_${this.themePark.code}_${r.slug}`, name: r.name});
      }
    }

    return stubs;
  }

  protected async buildLiveData(): Promise<LiveData[]> {
    // Live per-attraction status from the operator's guest-experience feed.
    // Requires the endpoint/key (from .env) and the site-name mapping.
    if (!this.liveStatusEndpoint || !this.liveStatusApiKey) return [];
    if (!this.liveStatusSiteIds?.length) return [];

    const features = await this.getFeatures();
    if (!features.length) return [];

    // The ride roster comes from the same resolution as the entity list
    // (listing, then category fallback), which throws only when both fail.
    // Live data is the opposite case from entities: an empty answer here just
    // means "no update this tick", so that failure is contained rather than
    // propagated. No roster is guessed at, since without water-park
    // membership the theme-park ids for its rides would be wrong.
    let rides: Array<{id: string; name: string}>;
    try {
      rides = await this.getAttractionStubs();
    } catch (err) {
      console.warn(`${this.constructor.name}: skipping live data, ${err instanceof Error ? err.message : err}`);
      return [];
    }
    return matchFeaturesToLiveData(features, this.liveStatusSiteIds, rides);
  }

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const out: EntitySchedule[] = [];
    if (this.themePark) {
      const schedule = await this.scrapeSchedule(this.themePark.scheduleCategory);
      out.push({id: this.themePark.id, schedule} as EntitySchedule);
    }
    if (this.waterPark) {
      const schedule = await this.scrapeSchedule(this.waterPark.scheduleCategory);
      out.push({id: this.waterPark.id, schedule} as EntitySchedule);
    }
    return out;
  }
}

export {EnchantedParks};
