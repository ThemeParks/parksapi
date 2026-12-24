import {Destination, DestinationConstructor} from '../../destination.js';
import crypto from 'crypto';

import {cache, CacheLib} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {
  Entity,
  LiveData,
  EntitySchedule,
  LanguageCode,
  TagData,
} from '@themeparks/typelib';
import {formatInTimezone, formatDate, constructDateTime, shiftDateString} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';

// ============================================================================
// Constants
// ============================================================================

/** Entities to ignore entirely */
const IGNORE_ENTITIES = new Set([
  '00000',
  'P1NA18',
  'test2',
  'P2AC00-REMOVED',
  'P2AC00',
  'armageddon',
  'P2EA02', // Entry to World of Frozen (land-entry pass, not a ride)
  // Buildings, not attractions. POI types each of these "Attraction" with the
  // same shape as every ride — empty subType, anyHeight, a Guest Entrance
  // coordinate — so nothing in the record separates them from Phantom Manor.
  // They are places you walk through: no schedules, never a wait, and the wait
  // feed reports only a bare OPERATING row. Same class as P2EA02 above.
  //
  // Horse-Drawn Streetcars (P1MA02) shares the shape and deliberately stays:
  // it is a vehicle you ride, not a building you are inside.
  'P2FD03', // World Premiere — Disney Adventure World's entrance building
  'P1MA00', // Discovery Arcade
  'P1MA03', // Liberty Arcade
  // The castle itself. What is inside it publishes separately, as
  // P1NA06 La Galerie de la Belle au Bois Dormant and P1NA12 La Tanière du
  // Dragon, so dropping the shell loses nothing.
  'P1NA04', // Sleeping Beauty Castle
]);

/** Entities that bypass visibility/hide rules */
const VISIBILITY_EXCEPTIONS = new Set([
  'P2EA00', // Frozen Ever After
  'P2DA00', // Tangled Spin
  'P1GS93', // Live Your Story – a Disney Princess Celebration (Castle Stage; Disney flags it "Hide from the Service")
  // Disney flags these "Hide from Web List + Mobile App", which it otherwise uses as a
  // retirement marker (every old-/-OLD record carries it). Each one is live even so:
  // the stations report wait times, the meet & greets hold performance times.
  'P1DA10', // Disneyland Railroad Discoveryland Station
  'P1NA16', // Disneyland Railroad Fantasyland Station
  'P2MG31', // Meet Goofy, the Movie Director
  'P1MG21', // An Encounter with Captain Hook
  'P1MG05', // Meet Donald Duck or his friends
  // Also flagged "Hide from the Service", but both run a live virtual queue:
  // enabled, with booking waves dated to the day being served.
  'P2MG33', // Spider-Man Heroic Encounter
  'P2MG43', // MARVEL Super Hero Heroic Encounter
]);

/**
 * DLP splits Mickey's PhilharMagic across two records: published
 * Entertainment record P1G103 carries the showtimes, while hidden Attraction
 * twin P1DA13 carries the standby wait and a schedule restating those
 * showtimes. Live and schedule rows for the twin fold onto the published id.
 */
const ID_ALIASES: Record<string, string> = {
  P1DA13: 'P1G103',
};

/** Entity types keyed by id, checked ahead of the category mapping. */
const ENTITY_TYPE_OVERRIDES: Record<string, Entity['entityType']> = {
  P1G103: 'ATTRACTION', // PhilharMagic is an attraction across Disney resorts
};

/**
 * Hide rules that exclude entities from the POI list.
 *
 * `Hide from the Mobile App` is deliberately not one of them. Every record
 * carrying it is an off-site or guest-information page, not a venue in
 * either park.
 */
const HIDE_RULES = new Set([
  'Hide from Web List + Mobile App',
  'Hide from the Service',
]);

const MEET_AND_GREET_SUBTYPE = 'Character Experience - Meet & Greet';

/** Entertainment subtypes that map to SHOW entity type */
const SHOW_SUBTYPES = new Set([
  'Stage Show',
  'Fireworks',
  'Atmosphere',
  'Parade',
  MEET_AND_GREET_SUBTYPE,
]);

/** Default for scheduleDays: how many days ahead buildSchedules publishes. */
const SCHEDULE_DAYS = 60;

/** Wall-clock time the schedule feed publishes, e.g. `21:30:00`.
 * `24:00` is a valid midnight close; out-of-range values would reach
 * constructDateTime and throw. */
const TIME_OF_DAY = /^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?|24:00(?::00)?)$/;

/** Plausible band for a rider height restriction; outside it is bad data
 * (a mixed-unit id like `1_20cm` would otherwise round down to 1cm). */
const MIN_HEIGHT_CM = 40;
const MAX_HEIGHT_CM = 200;

/** How long a wait-feed single-rider sighting keeps the queue's overnight
 * baseline alive while the 12h POI cache lags. */
const SINGLE_RIDER_RECENT_SECONDS = 48 * 60 * 60;

/**
 * The market Ultimate prices are requested for, and the product code Ultimate
 * has there. This is the international English market (en-int), which uses
 * country code NO and is priced in euros. Every market has its own product code:
 * change both together, as a code from another market reads as sold out.
 */
const ULTIMATE_MARKET = {language: 'en', salesChannel: 'DIRECT', countryCode: 'NO'};
const ULTIMATE_PACKAGE_CODE = 'EXAALL8L1';

/**
 * How long a Premier Access Ultimate price is cached. Each date takes its own
 * request, so only the coming ULTIMATE_NEAR_DAYS days, which are the likeliest
 * to sell out, are refreshed twice a day. Later dates wait two days.
 */
const ULTIMATE_NEAR_DAYS = 7;
const ULTIMATE_NEAR_CACHE_SECONDS = 12 * 60 * 60;
const ULTIMATE_FAR_CACHE_SECONDS = 48 * 60 * 60;

/**
 * How many Ultimate price requests run in parallel. The first batch is small:
 * during an outage it is the only one sent, and it is sent again every hour.
 */
const ULTIMATE_FIRST_BATCH_SIZE = 3;
const ULTIMATE_BATCH_SIZE = 10;

/** How long the last known Ultimate price stays published while requests fail. */
const ULTIMATE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

/** Upper bound for a show length; a slot longer than a day is bad data */
const MAX_SHOW_DURATION_MINUTES = 24 * 60;

// ============================================================================
// Types
// ============================================================================

type DLPCoordinate = {
  lat: number;
  lng: number;
  type?: string;
};

type DLPScheduleEntry = {
  language?: string;
  date: string;
  startTime: string;
  endTime: string;
  status: string;
  closed?: boolean;
};

type DLPPOIEntity = {
  id: string;
  name: string;
  type: string; // __typename: 'Attraction', 'Entertainment', etc.
  hideFunctionality?: string;
  location?: { id: string; value?: string };
  coordinates?: DLPCoordinate[];
  schedules?: DLPScheduleEntry[];
  subType?: string;
  duration?: { hours?: number; minutes?: number };
  // Attraction-only, from the inline fragment in fetchPOI
  height?: Array<{ id: string }>;
  physicalConsiderations?: Array<{ id: string }>;
  interests?: Array<{ id: string }>;
  singleRider?: boolean;
};

/**
 * Ids of a POI facet list. GraphQL lists may hold nulls, and the whole field
 * is absent on every type but Attraction, so anything unusable is dropped
 * rather than allowed to fail the entity build.
 */
function facetIds(list: Array<{id?: string}> | undefined): Set<string> {
  if (!Array.isArray(list)) return new Set();
  return new Set(
    list.map((facet) => facet?.id).filter((id): id is string => typeof id === 'string'),
  );
}

/**
 * Parse a height facet id into centimetres: `81cm` → 81, `1_20m` → 120.
 * Returns undefined for `anyHeight`, for ids in any other shape, and for
 * values outside a plausible rider height.
 *
 * The facet's companion `value` string is localised — the same restriction
 * reads `1.20 m` in en-gb and `1,20 m` in fr-fr — so the id is the only
 * market-independent source.
 */
function parseHeightCm(facetId: string): number | undefined {
  const match = /^(\d+(?:_\d+)?)(cm|m)$/.exec(facetId);
  if (!match) return undefined;
  const value = Number(match[1].replace('_', '.'));
  if (!Number.isFinite(value)) return undefined;
  const cm = Math.round(match[2] === 'm' ? value * 100 : value);
  return cm >= MIN_HEIGHT_CM && cm <= MAX_HEIGHT_CM ? cm : undefined;
}

type DLPWaitTimeEntry = {
  entityId: string;
  type: string;
  status: string | null;
  // API returns numeric strings ("5", "40"); coerce via parseDLPWait before use.
  postedWaitMinutes: string | number | null;
  singleRider?: {
    isAvailable: boolean;
    singleRiderWaitMinutes?: string | number;
  };
};

function parseDLPWait(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Total length of a show in whole minutes, or 0 when the API omits the
 * duration or reports something unusable. Callers fall back to the schedule
 * feed's own end time on 0.
 */
function showDurationMinutes(duration: DLPPOIEntity['duration']): number {
  if (!duration) return 0;
  const hours = Number(duration.hours ?? 0);
  const minutes = Number(duration.minutes ?? 0);
  const total = Math.round(hours * 60 + minutes);
  return total > 0 && total <= MAX_SHOW_DURATION_MINUTES ? total : 0;
}

/**
 * Parse a DLP API timestamp like `2026-04-25T21:35:00.000+0200` into a Date.
 * Returns null for empty/invalid input. The non-canonical offset format
 * (`+0200` without a colon) is accepted by V8 but is not RFC 3339 — guard
 * against runtimes that reject it by falling back to null rather than
 * emitting an Invalid Date through the queue helpers.
 */
function parseDLPDate(v: string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

type DLPPremierAccessEntry = {
  attractionId: string;
  available: boolean;
  nextTimeSlotStartDateTime?: string;
  nextTimeSlotEndDateTime?: string;
  price?: number;
};

type DLPVQueueWave = {
  waveId: string;
  name?: string;
  openAt?: string | null;
  closedAt?: string | null;
  status?: string;
};

type DLPVQueueEntry = {
  queueId: string;
  enabled: boolean;
  queueContentId: string;
  activityId: string;
  nextWaveId?: string;
  waves?: DLPVQueueWave[];
};

type DLPVQueueResponse = {
  queues?: DLPVQueueEntry[];
};

/** The Ultimate price of one date. The price is null if the date never had one. */
type DLPUltimatePrice = {
  /** In cents */
  price: number | null;
  available: boolean;
  /** When this date was last fetched, in epoch milliseconds */
  checkedAt: number;
};

type DLPUltimatePriceResponse = {
  context?: {marketCurrency?: string};
  inventory?: Array<{
    startDate?: string;
    prices?: Array<{guestCategory?: string; grossAmount?: number}>;
  }>;
};

/**
 * A wave's status, upper-cased: `OPEN`, `CLOSED`, `FULL` or `FINISHED`.
 * Anything the feed reports in another shape becomes the empty string, which
 * no caller treats as bookable.
 */
function waveStatus(wave: DLPVQueueWave | null | undefined): string {
  return typeof wave?.status === 'string' ? wave.status.toUpperCase() : '';
}

type DLPScheduleActivityEntry = {
  id: string;
  name?: string;
  subType?: string;
  schedules?: DLPScheduleEntry[];
  location?: { id: string; value?: string };
};

// ============================================================================
// Destination Implementation
// ============================================================================

@destinationController({category: 'Disney'})
export class DisneylandParis extends Destination {
  @config
  apiBase: string = '';

  @config
  apiKey: string = '';

  @config
  apiBaseWaitTimes: string = '';

  @config
  premierAccessUrl: string = '';

  @config
  premierAccessApiKey: string = '';

  /**
   * Premier Access Ultimate price endpoint (`DLP_ULTIMATEPRICEURL`) and its key
   * (`DLP_ULTIMATEPRICEAPIKEY`). Unless both are set, schedules are published
   * without Ultimate prices.
   */
  @config
  ultimatePriceUrl: string = '';

  @config
  ultimatePriceApiKey: string = '';

  /**
   * Free standby virtual-queue endpoint base.
   *
   * The API is scoped per "activity" — a meta-grouping of VQ-enabled
   * attractions (e.g. meet & greets share one activity). The activity
   * names are stable but not discoverable programmatically; configure
   * via DLP_VQUEUEACTIVITIES (comma-separated). When empty, VQ fetching
   * is a no-op.
   */
  @config
  vqueueApiBase: string = '';

  @config
  vqueueApiKey: string = '';

  @config
  vqueueActivities: string = '';

  @config
  language: LanguageCode = 'en-gb' as LanguageCode;

  @config
  timezone: string = 'Europe/Paris';

  /**
   * How many days of schedules to fetch and publish, counting today
   * (`DLP_SCHEDULEDAYS`). The meet & greet gate looks at the same days, so a
   * meet & greet with no performance in them and no virtual queue switched on
   * is left out of the entity list. Each day is one request to the schedule
   * feed. Anything but a positive whole number falls back to 60.
   */
  @config
  scheduleDays: number = SCHEDULE_DAYS;

  /**
   * A seasonal show's POI and schedule entries disappear entirely once its
   * run ends — buildLiveData() has nothing to key off, so the row would
   * otherwise freeze at its last live value forever (parksapi #74). See
   * Destination.retireMissingLiveEntities for the mechanism.
   */
  protected retireMissingLiveEntities = true;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('DLP');
  }

  /**
   * All cache entries are namespaced under the class name so
   * `CacheLib.clearByClassName('DisneylandParis')` (used by the test
   * harness `--clear-cache`) sweeps this destination's cached upstream data,
   * including methods that opt into a stable named cache key like the
   * `dlp:get*` keys below.
   *
   * Not quite everything: keys listed in cacheKeys.ts hold what we have
   * OBSERVED rather than what we fetched, and a flush steps over them. For
   * this destination that is the live-entity retirement record and the
   * queue-bearing / single-rider history below.
   */
  getCacheKeyPrefix(): string {
    return 'DisneylandParis';
  }

  private get scheduleDayCount(): number {
    const days = this.scheduleDays;
    return Number.isInteger(days) && days > 0 ? days : SCHEDULE_DAYS;
  }

  // ===== Header Injection =====

  /**
   * Inject headers into GraphQL API requests
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function () {
      if (!this.apiBase) return '__noop__';
      return new URL(this.apiBase).hostname;
    },
  })
  async injectGraphQLHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'x-application-id': 'mobile-app',
      'x-request-id': crypto.randomUUID(),
    };
  }

  /**
   * Inject headers into wait time API requests
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function () {
      if (!this.apiBaseWaitTimes) return '__noop__';
      return new URL(this.apiBaseWaitTimes).hostname;
    },
  })
  async injectWaitTimeHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'x-api-key': this.apiKey,
      'accept': 'application/json',
    };
  }

  /**
   * Inject headers into premier access API requests
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function () {
      if (!this.premierAccessUrl) return '__noop__';
      return new URL(this.premierAccessUrl).hostname;
    },
    tags: {$in: ['premierAccess']},
  })
  async injectPremierAccessHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'x-api-key': this.premierAccessApiKey,
      'accept': 'application/json',
    };
  }

  /**
   * Inject headers into Ultimate price API requests. The correlation and
   * conversation ids are required, but can be any UUID.
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function () {
      if (!this.ultimatePriceUrl) return '__noop__';
      return new URL(this.ultimatePriceUrl).hostname;
    },
    tags: {$in: ['ultimatePrice']},
  })
  async injectUltimatePriceHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'x-api-key': this.ultimatePriceApiKey,
      'x-requester-id': 'TICKET',
      'x-correlation-id': crypto.randomUUID(),
      'x-conversation-id': crypto.randomUUID(),
      'accept': 'application/json',
    };
  }

  /**
   * Inject headers into virtual-queue API requests
   */
  @inject({
    eventName: 'httpRequest',
    hostname: function () {
      if (!this.vqueueApiBase) return '__noop__';
      return new URL(this.vqueueApiBase).hostname;
    },
    tags: {$in: ['vqueue']},
  })
  async injectVQueueHeaders(requestObj: HTTPObj): Promise<void> {
    requestObj.headers = {
      ...requestObj.headers,
      'x-api-key': this.vqueueApiKey,
      'accept': 'application/json, text/plain, */*',
    };
  }

  // ===== HTTP Fetch Methods =====

  /**
   * GraphQL query fields shared across entity queries
   */
  private get entityFields(): string {
    return `id
    name
    type: __typename
    hideFunctionality
    location {
      id
      value
    }
    coordinates {
      lat
      lng
      type
    }
    schedules {
      language
      date
      startTime
      endTime
      status
      closed
    }
    subType`;
  }

  /**
   * Fetch all POI data via GraphQL
   */
  @http({cacheSeconds: 43200})
  async fetchPOI(): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiBase}/query`,
      body: {
        query: `query activities($market: String!) {
          Attraction: activities(market: $market, types: "Attraction") {
            ${this.entityFields}
            ... on Attraction {
              height {
                id
              }
              physicalConsiderations {
                id
              }
              interests {
                id
              }
              singleRider
            }
          }
          DiningEvent: activities(market: $market, types: "DiningEvent") {
            ${this.entityFields}
          }
          DinnerShow: activities(market: $market, types: "DinnerShow") {
            ${this.entityFields}
          }
          Entertainment: activities(market: $market, types: "Entertainment") {
            ${this.entityFields}
            ... on Entertainment {
              duration {
                hours
                minutes
              }
            }
          }
          Event: activities(market: $market, types: "Event") {
            ${this.entityFields}
          }
          GuestService: activities(market: $market, types: "GuestService") {
            ${this.entityFields}
          }
          Recreation: activities(market: $market, types: "Recreation") {
            ${this.entityFields}
          }
          Resort: activities(market: $market, types: "Resort") {
            ${this.entityFields}
          }
          Restaurant: activities(market: $market, types: "Restaurant") {
            ${this.entityFields}
          }
          Shop: activities(market: $market, types: "Shop") {
            ${this.entityFields}
          }
          Spa: activities(market: $market, types: "Spa") {
            ${this.entityFields}
          }
          Tour: activities(market: $market, types: "Tour") {
            ${this.entityFields}
          }
          ThemePark: activities(market: $market, types: "ThemePark") {
            ${this.entityFields}
          }
        }`,
        variables: {
          market: this.language,
        },
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Get POI data (cached 12h)
   */
  @cache({ttlSeconds: 43200, cacheVersion: 5})
  async getPOIData(): Promise<Record<string, DLPPOIEntity[]>> {
    const resp = await this.fetchPOI();
    const data = await resp.json();
    return data?.data || {};
  }

  /**
   * Fetch schedule data for a specific date via GraphQL
   */
  @http({cacheSeconds: 86400, healthCheckArgs: ['{today}']})
  async fetchScheduleForDate(date: string): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiBase}/query`,
      body: {
        query: `query activitySchedules($market: String!, $types: [ActivityScheduleStatusInput]!, $date: String!) {
          activitySchedules(market: $market, date: $date, types: $types) {
            __typename
            id
            name
            subType
            hideFunctionality
            location {
              id
              value
            }
            schedules(date: $date, types: $types) {
              startTime
              endTime
              date
              status
              closed
              language
            }
          }
        }`,
        variables: {
          market: 'en-gb',
          types: [
            {type: 'ThemePark', status: ['OPERATING', 'EXTRA_MAGIC_HOURS']},
            {type: 'Attraction', status: ['OPERATING', 'REFURBISHMENT', 'CLOSED']},
            {type: 'Entertainment', status: ['PERFORMANCE_TIME']},
            {type: 'Resort', status: ['OPERATING', 'REFURBISHMENT', 'CLOSED']},
            {type: 'Shop', status: ['REFURBISHMENT', 'CLOSED']},
            {type: 'Restaurant', status: ['REFURBISHMENT', 'CLOSED', 'OPERATING']},
            {type: 'DiningEvent', status: ['REFURBISHMENT', 'CLOSED']},
            {type: 'DinnerShow', status: ['REFURBISHMENT', 'CLOSED']},
          ],
          date,
        },
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Get schedule data for a date (cached 24h per date)
   */
  @cache({ttlSeconds: 86400})
  async getScheduleForDate(date: string): Promise<DLPScheduleActivityEntry[]> {
    const resp = await this.fetchScheduleForDate(date);
    const data = await resp.json();
    return data?.data?.activitySchedules || [];
  }

  // ── Live-data cache keys ─────────────────────────────────────────────
  //
  // Each parsed live-data getter below has a stable named cache key so a
  // caller can invalidate it deterministically with `CacheLib.delete(key)`
  // to force a fresh fetch outside the normal 60s TTL. This is useful for
  // time-sensitive moments like a Virtual Queue or Premier Access slot
  // release where the consumer needs sub-TTL latency.
  //
  //   dlp:getWaitTimes          — parsed waittimes
  //   dlp:getPremierAccess      — parsed Premier Access slots
  //   dlp:getVirtualQueueData   — aggregated VQ data across all activities
  //
  // The lower fetch* methods are NOT cached at the HTTP layer; the @cache
  // wrapper above them is the single source of truth, so invalidating the
  // key above guarantees the next call hits the network.

  /**
   * Fetch wait time data from REST API
   */
  @http()
  async fetchWaitTimes(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.apiBaseWaitTimes}waitTimes`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Get wait times (cached 1min)
   */
  @cache({ttlSeconds: 60, key: 'dlp:getWaitTimes'})
  async getWaitTimes(): Promise<DLPWaitTimeEntry[]> {
    const resp = await this.fetchWaitTimes();
    const data = await resp.json();
    return Array.isArray(data) ? data : [];
  }

  /**
   * Fetch premier access data
   */
  @http()
  async fetchPremierAccess(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.premierAccessUrl,
      options: {json: true},
      tags: ['premierAccess'],
    } as any as HTTPObj;
  }

  /**
   * Get premier access data (cached 1min)
   * Returns empty array if premierAccessApiKey is not configured
   */
  @cache({ttlSeconds: 60, key: 'dlp:getPremierAccess'})
  async getPremierAccess(): Promise<DLPPremierAccessEntry[]> {
    if (!this.premierAccessApiKey) {
      return [];
    }
    try {
      const resp = await this.fetchPremierAccess();
      const data = await resp.json();
      return Array.isArray(data) ? data : [];
    } catch (e) {
      console.error(`[DLP] Error fetching premier access data: ${e}`);
      return [];
    }
  }

  /**
   * Fetch the Ultimate price for one date. The API has no way to request more:
   * with a longer `duration` it still returns only the first day.
   */
  @http({healthCheckArgs: ['{date+30}']})
  async fetchUltimatePrice(date: string): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: this.ultimatePriceUrl,
      body: {
        context: ULTIMATE_MARKET,
        selection: {
          numberOfAdults: 1,
          numberOfChildren: 0,
          packageCode: ULTIMATE_PACKAGE_CODE,
          startDate: date,
          duration: 1,
        },
      },
      options: {json: true},
      tags: ['ultimatePrice'],
    } as any as HTTPObj;
  }

  /**
   * Read the Ultimate price for one date, in cents. Returns null if Ultimate is
   * not on sale for that date, and throws if the response has no valid price.
   */
  private async readUltimatePrice(date: string): Promise<number | null> {
    let data: DLPUltimatePriceResponse;
    try {
      const resp = await this.fetchUltimatePrice(date);
      data = await resp.json();
    } catch (e) {
      // The API answers 424 with this code when Ultimate is not on sale.
      if (String(e).includes('NoTicketsAvailable')) return null;
      throw e;
    }
    const day = data?.inventory?.find((item) => item?.startDate === date);
    const amount = day?.prices?.find((price) => price?.guestCategory === 'ADULT')?.grossAmount;
    if (data?.context?.marketCurrency !== 'EUR' || typeof amount !== 'number'
      || !Number.isFinite(amount) || amount <= 0) {
      throw new Error(`no usable price for ${date}`);
    }
    return Math.round(amount);
  }

  /**
   * Get Ultimate prices by date, fetching only the `dates` that have no price
   * yet or one that is due for a refresh (see ULTIMATE_NEAR_DAYS).
   *
   * All prices are stored together instead of in a `@cache` per date. That way
   * a date that sells out, or whose request fails, keeps its last known price.
   *
   * The requests go out in parallel batches, and the prices are stored after
   * each one, so a restart halfway does not fetch them again. One failed date
   * does not hold up the others. When a whole batch fails the remaining dates
   * are skipped, because an outage or a rejected key would fail them too. The
   * one hour cache on this method makes sure they are not tried again before
   * then.
   */
  @cache({
    ttlSeconds: 3600,
    key: ([today, dates]: any[]) => `dlp:getUltimatePrices:${today}:${dates.length}:${dates.at(-1)}`,
  })
  async getUltimatePrices(today: string, dates: string[]): Promise<Record<string, DLPUltimatePrice>> {
    const recordKey = `${this.getCacheKeyPrefix()}:dlp:ultimatePrices`;
    const stored = CacheLib.get(recordKey) as Record<string, DLPUltimatePrice> | null;
    const oldest = Date.now() - ULTIMATE_MAX_AGE_SECONDS * 1000;
    const prices = Object.fromEntries(
      Object.entries(stored ?? {}).filter(([date, known]) => date >= today && known.checkedAt > oldest),
    );

    const lastNearDate = shiftDateString(today, ULTIMATE_NEAR_DAYS);
    const due = dates.filter((date) => {
      const known = prices[date];
      const cacheSeconds = date <= lastNearDate ? ULTIMATE_NEAR_CACHE_SECONDS : ULTIMATE_FAR_CACHE_SECONDS;
      return !known || Date.now() - known.checkedAt >= cacheSeconds * 1000;
    });

    let batchSize = ULTIMATE_FIRST_BATCH_SIZE;
    while (due.length > 0) {
      const batch = due.splice(0, batchSize);
      batchSize = ULTIMATE_BATCH_SIZE;

      const succeeded = await Promise.all(batch.map(async (date) => {
        try {
          const price = await this.readUltimatePrice(date);
          prices[date] = {
            price: price ?? prices[date]?.price ?? null,
            available: price !== null,
            checkedAt: Date.now(),
          };
          return true;
        } catch (e) {
          console.error(`[DLP] Error fetching Ultimate price for ${date}: ${e}`);
          return false;
        }
      }));

      CacheLib.set(recordKey, prices, ULTIMATE_MAX_AGE_SECONDS);
      if (!succeeded.includes(true)) break;
    }

    return prices;
  }

  /** Fetch a single activity's virtual-queue state. */
  @http()
  async fetchVQueueActivity(activityId: string): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.vqueueApiBase}/activities/${activityId}/queues`,
      options: {json: true},
      tags: ['vqueue'],
    } as any as HTTPObj;
  }

  /**
   * Aggregate VQ data across every configured activity into a flat list.
   * Activities are listed via `vqueueActivities` (comma-separated). Returns
   * an empty array if the feature is unconfigured, so callers can always
   * dereference.
   */
  @cache({ttlSeconds: 60, key: 'dlp:getVirtualQueueData'})
  async getVirtualQueueData(): Promise<DLPVQueueEntry[]> {
    if (!this.vqueueApiBase || !this.vqueueApiKey || !this.vqueueActivities) {
      return [];
    }
    const activities = this.vqueueActivities
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (activities.length === 0) return [];

    const results: DLPVQueueEntry[] = [];
    await Promise.all(
      activities.map(async (activity) => {
        try {
          const resp = await this.fetchVQueueActivity(activity);
          const data = (await resp.json()) as DLPVQueueResponse;
          if (Array.isArray(data?.queues)) {
            results.push(...data.queues);
          }
        } catch (e) {
          console.error(`[DLP] Error fetching vqueue activity ${activity}: ${e}`);
        }
      }),
    );
    return results;
  }

  // ===== Helper Methods =====

  /**
   * Flatten all POI categories into a single array with category tag
   */
  private flattenPOI(poiData: Record<string, DLPPOIEntity[]>): Array<DLPPOIEntity & {category: string}> {
    const result: Array<DLPPOIEntity & {category: string}> = [];
    for (const [category, entities] of Object.entries(poiData)) {
      if (!Array.isArray(entities)) continue;
      for (const entity of entities) {
        result.push({...entity, category});
      }
    }
    return result;
  }

  /**
   * Filter POI entities to only include those in P1 or P2 parks,
   * excluding hidden and ignored entities.
   */
  private filterPOIEntities(entities: Array<DLPPOIEntity & {category: string}>): Array<DLPPOIEntity & {category: string}> {
    return entities.filter((entity) => {
      // Must be in a park (P1 or P2)
      const parkId = entity.location?.id;
      if (parkId !== 'P1' && parkId !== 'P2') return false;

      // Skip ignored entities
      if (IGNORE_ENTITIES.has(entity.id)) return false;

      // Visibility exceptions bypass hide rules
      if (VISIBILITY_EXCEPTIONS.has(entity.id)) return true;

      // Filter hidden entities
      if (entity.hideFunctionality && HIDE_RULES.has(entity.hideFunctionality)) return false;

      return true;
    });
  }

  /**
   * Get preferred coordinates from entity data.
   * Prefers "Guest Entrance" type if available.
   */
  private getCoordinates(entity: DLPPOIEntity): {lat: number; lng: number} | undefined {
    if (!entity.coordinates || entity.coordinates.length === 0) return undefined;

    const entrance = entity.coordinates.find((c) => c.type === 'Guest Entrance');
    if (entrance) return {lat: entrance.lat, lng: entrance.lng};

    // Fall back to first coordinate
    return {lat: entity.coordinates[0].lat, lng: entity.coordinates[0].lng};
  }

  /**
   * Build the tags for an attraction. The caller guards on entity type, so
   * a record of another type carrying these fields can never grow tags.
   */
  private buildTags(poi: DLPPOIEntity): TagData[] {
    const tags: TagData[] = [];

    const heightCm = [...facetIds(poi.height)]
      .map((id) => parseHeightCm(id))
      .find((cm) => cm !== undefined);
    if (heightCm !== undefined) {
      tags.push(TagBuilder.minimumHeight(heightCm, 'cm'));
    }

    if (facetIds(poi.physicalConsiderations).has('expectantMothersMayNotRide')) {
      tags.push(TagBuilder.unsuitableForPregnantPeople());
    }

    if (poi.singleRider === true) {
      tags.push(TagBuilder.singleRider());
    }

    const interests = facetIds(poi.interests);
    if (interests.has('disney-premier-access-one')) tags.push(TagBuilder.paidReturnTime());
    if (interests.has('guestMayGetSplashed')) tags.push(TagBuilder.mayGetWet());
    if (interests.has('PhotoPass')) tags.push(TagBuilder.onRidePhoto());

    return tags;
  }

  /**
   * Map DLP entity type to our entity type
   */
  private mapEntityType(entity: DLPPOIEntity & {category: string}): Entity['entityType'] | undefined {
    const override = ENTITY_TYPE_OVERRIDES[entity.id];
    if (override) return override;
    if (entity.category === 'Attraction') return 'ATTRACTION';
    if (entity.category === 'Restaurant') return 'RESTAURANT';
    if (entity.category === 'Entertainment') {
      if (entity.subType && SHOW_SUBTYPES.has(entity.subType)) return 'SHOW';
      return undefined; // Non-show entertainment filtered out
    }
    return undefined;
  }

  /**
   * Resolve POI down to the entities we actually emit. Shared by
   * buildEntityList and buildLiveData so the wait-times / premier-access /
   * vqueue / showtimes paths can't surface IDs that fall outside the
   * published POI set.
   */
  private async getEmittablePOIEntities(): Promise<Array<DLPPOIEntity & {category: string}>> {
    const poiData = await this.getPOIData();
    const allEntities = this.flattenPOI(poiData);
    const emittable = this.filterPOIEntities(allEntities)
      .filter((poi) => this.mapEntityType(poi) !== undefined);

    const withData = await this.getMeetAndGreetIdsWithData();
    if (withData === null) return emittable;
    return emittable.filter(
      (poi) => poi.subType !== MEET_AND_GREET_SUBTYPE || withData.has(poi.id),
    );
  }

  /**
   * Meet & greets that have something to publish: a performance somewhere in
   * the window buildSchedules covers, or a virtual queue Disney has switched
   * on. Null means "publish all of them" — see getScheduledActivityIds.
   *
   * Disney lists 22, and 8 of those carry neither. Publishing them puts bare
   * records on the wiki with no live data and no schedule day, and because the
   * entity gate and the schedule window are the same, an entity we publish is
   * one we can also attach hours to.
   *
   * The queue clause is what lets the six virtual-queue meet & greets appear
   * on their own: they hold no schedule rows at all, so while every queue
   * reads `enabled: false` they stay out, and the day Disney turns one back on
   * it returns without a code change.
   */
  private async getMeetAndGreetIdsWithData(): Promise<Set<string> | null> {
    const scheduled = await this.getScheduledActivityIds();
    if (!scheduled.answered) return null;

    const ids = new Set(scheduled.ids);
    try {
      for (const queue of await this.getVirtualQueueData()) {
        if (queue?.queueContentId && queue.enabled !== false) ids.add(queue.queueContentId);
      }
    } catch {
      // The queue feed is optional; a failure only narrows what we publish.
    }
    return ids;
  }

  /**
   * Ids the schedule feed carries rows for, across the same window
   * buildSchedules publishes.
   *
   * `answered` is false when no day in that window came back with a single
   * row. DLP always publishes park hours, so that is an outage rather than a
   * quiet estate — and a cached empty answer must not be allowed to unpublish
   * entities, the same trap #296 closed for schedules.
   *
   * The outage carries a flag rather than a null return because CacheLib reads
   * a cached null as a miss: a null here would re-run the sweep on every
   * call, from all three public entry points, for as long as the feed is down.
   *
   * The key names the window by its first day and its length, so an answer is
   * never served for another window: not after scheduleDays changes, and not
   * after midnight, when a short window has moved on.
   */
  @cache({
    ttlSeconds: 43200,
    key: function (this: DisneylandParis) {
      return `dlp:getScheduledActivityIds:${formatDate(new Date(), this.timezone)}:${this.scheduleDayCount}`;
    },
  })
  private async getScheduledActivityIds(): Promise<{answered: boolean; ids: string[]}> {
    const now = new Date();
    const ids = new Set<string>();
    let answered = false;

    const days = this.scheduleDayCount;
    const today = formatDate(now, this.timezone);
    for (let i = 0; i < days; i++) {
      let rows: DLPScheduleActivityEntry[];
      try {
        // Step the Paris date, not the instant: on a UTC host a 24 hour step
        // lands on the same Paris date twice, or skips one, across a clock change.
        rows = await this.getScheduleForDate(shiftDateString(today, i));
      } catch {
        continue;
      }
      if (!Array.isArray(rows) || rows.length === 0) continue;
      answered = true;
      for (const row of rows) {
        if (row?.id && Array.isArray(row.schedules) && row.schedules.length > 0) ids.add(row.id);
      }
    }

    return {answered, ids: [...ids]};
  }

  /**
   * Ids the entity list publishes, or null when POI is unavailable — a
   * GraphQL 200-with-errors body reaches getPOIData as an empty object with
   * no exception, and 12h of cache would pin it. Callers filtering on the
   * result must treat null as "do not filter", not "filter everything out".
   */
  private async getPublishedEntityIds(): Promise<Set<string> | null> {
    try {
      const pois = await this.getEmittablePOIEntities();
      if (pois.length === 0) return null;
      const ids = new Set<string>(pois.map((poi) => poi.id));
      // The parks and the destination are published but are not POI records.
      ids.add('P1');
      ids.add('P2');
      ids.add('dlp');
      return ids;
    } catch {
      return null;
    }
  }

  /**
   * Map DLP wait time status to our status
   */
  private mapStatus(status: string | null): string {
    if (!status) return 'CLOSED';
    switch (status) {
      case 'DOWN': return 'DOWN';
      case 'REFURBISHMENT': return 'CLOSED'; // DLP treats refurb as closed
      case 'CLOSED': return 'CLOSED';
      default: return 'OPERATING'; // Includes 'OPERATING' and any other active status
    }
  }

  // ===== Data Builder Methods =====

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: 'dlp',
      name: 'Disneyland Paris',
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: 48.868720, longitude: 2.781826},
    } as Entity];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const poiData = await this.getPOIData();
    const allEntities = this.flattenPOI(poiData);
    // The same gate the live and schedule paths use, so the three cannot drift.
    const filteredEntities = await this.getEmittablePOIEntities();

    const destinationId = 'dlp';

    // Build park entities from ThemePark type
    const parks = allEntities.filter((e) => e.category === 'ThemePark');

    // Inject P2 manually if missing (DLP API sometimes drops it)
    if (!parks.find((p) => p.id === 'P2')) {
      parks.push({
        id: 'P2',
        name: 'Walt Disney Studios Park',
        type: 'ThemePark',
        category: 'ThemePark',
        coordinates: [{lat: 48.868391, lng: 2.780802, type: 'Guest Entrance'}],
      } as DLPPOIEntity & {category: string});
    }

    const parkEntities = this.mapEntities(parks, {
      idField: 'id',
      nameField: 'name',
      entityType: 'PARK',
      parentIdField: () => destinationId,
      destinationId,
      timezone: this.timezone,
      locationFields: {
        lat: (item) => this.getCoordinates(item)?.lat,
        lng: (item) => this.getCoordinates(item)?.lng,
      },
    });

    // Build attraction, show, and restaurant entities
    const entityEntries: Entity[] = [];
    for (const poi of filteredEntities) {
      const entityType = this.mapEntityType(poi);
      if (!entityType) continue;

      const coords = this.getCoordinates(poi);

      const entity: Entity = {
        id: poi.id,
        name: poi.name,
        entityType,
        parentId: poi.location?.id || 'P1',
        destinationId,
        timezone: this.timezone,
      } as Entity;

      if (coords) {
        entity.location = {latitude: coords.lat, longitude: coords.lng};
      }

      if (poi.id === 'P1G103') {
        // 4D cinema — destination.ts otherwise defaults ATTRACTION to RIDE.
        (entity as Entity & {attractionType?: string}).attractionType = 'SHOW';
      }

      entity.tags = entityType === 'ATTRACTION' ? this.buildTags(poi) : [];

      entityEntries.push(entity);
    }

    return [
      ...await this.getDestinations(),
      ...parkEntities,
      ...entityEntries,
    ];
  }

  protected async buildLiveData(): Promise<LiveData[]> {
    const liveData: LiveData[] = [];
    const liveDataMap = new Map<string, LiveData>();

    // Today (YYYY-MM-DD) in the park's timezone. Used by the show-time
    // path and by the walkthrough status derivation at the bottom of this
    // method.
    const [tMM, tDD, tYYYY] = formatInTimezone(new Date(), this.timezone, 'date').split('/');
    const todayStr = `${tYYYY}-${tMM}-${tDD}`;

    // Build the set of entity IDs we actually emit, so live data stays in
    // lockstep with buildEntityList. Without this, the wait-times feed
    // (and premier-access / virtual-queue / showtimes) leaks IDs for
    // characters, hidden POI entries, and codes Disney returns that aren't
    // in the public POI dataset at all.
    const emittablePois = await this.getEmittablePOIEntities();
    const validEntityIds = new Set<string>(emittablePois.map((poi) => poi.id));

    const getOrCreate = (id: string): LiveData | undefined => {
      if (!validEntityIds.has(id)) return undefined;
      let entry = liveDataMap.get(id);
      if (!entry) {
        entry = {id, status: 'CLOSED'} as LiveData;
        liveDataMap.set(id, entry);
        liveData.push(entry);
      }
      return entry;
    };

    // === Wait Times ===
    const waitTimes = await this.getWaitTimes();

    for (const wt of waitTimes) {
      if (!wt.entityId || wt.type !== 'Attraction') continue;
      if (IGNORE_ENTITIES.has(wt.entityId)) continue;

      const ld = getOrCreate(ID_ALIASES[wt.entityId] ?? wt.entityId);
      if (!ld) continue;
      ld.status = this.mapStatus(wt.status) as any;

      // Standby queue
      if (!ld.queue) ld.queue = {};
      ld.queue.STANDBY = {
        waitTime: ld.status === 'OPERATING' ? (parseDLPWait(wt.postedWaitMinutes) ?? null) : null,
      };

      // Single rider
      if (wt.singleRider?.isAvailable === true) {
        ld.queue.SINGLE_RIDER = {
          waitTime: ld.status === 'OPERATING'
            ? (parseDLPWait(wt.singleRider.singleRiderWaitMinutes) ?? null)
            : null,
        };
      }
    }

    // === Premier Access (paid return time) ===
    const premierAccess = await this.getPremierAccess();

    for (const pa of premierAccess) {
      if (!pa.attractionId) continue;

      const ld = getOrCreate(pa.attractionId);
      if (!ld) continue;
      if (!ld.queue) ld.queue = {};

      // DLP emits `2026-04-25T21:35:00.000+0200` (millis, no offset colon).
      // Wrap in Date so the framework re-emits the canonical
      // `2026-04-25T21:35:00+02:00` form rather than passing through verbatim.
      ld.queue.PAID_RETURN_TIME = this.buildPaidReturnTimeQueue(
        pa.available ? 'AVAILABLE' : 'FINISHED',
        parseDLPDate(pa.nextTimeSlotStartDateTime),
        parseDLPDate(pa.nextTimeSlotEndDateTime),
        'EUR',
        pa.price != null ? Math.round(pa.price * 100) : null,
      );
    }

    // === Virtual Queue (free return time) ===
    // Waves are the day's booking windows, ordered chronologically, with
    // `nextWaveId` marking the one in play. Only an OPEN wave takes
    // bookings: CLOSED is scheduled to open later, FULL is that wave's
    // allocation gone, FINISHED is done with. A return window is therefore
    // published only for an OPEN wave, and the queue counts as temporarily
    // full for as long as a CLOSED wave is still to come.
    const vqueueData = await this.getVirtualQueueData();
    const openedToday = (v: string | null | undefined): boolean => {
      const d = parseDLPDate(v);
      if (!d) return false;
      const [wMM, wDD, wYYYY] = formatInTimezone(d, this.timezone, 'date').split('/');
      return `${wYYYY}-${wMM}-${wDD}` === todayStr;
    };
    for (const q of vqueueData) {
      if (!q?.queueContentId || q.enabled === false) continue;
      const waves = Array.isArray(q.waves) ? q.waves : [];
      if (waves.length === 0) continue;

      // A live OPEN wave wins over `nextWaveId`, which can lag a transition.
      const pending = waves.filter((w) => waveStatus(w) !== 'FINISHED');
      const activeWave =
        waves.find((w) => waveStatus(w) === 'OPEN') ||
        (q.nextWaveId && waves.find((w) => w?.waveId === q.nextWaveId)) ||
        pending[0];

      const ld = getOrCreate(q.queueContentId);
      if (!ld) continue;

      // Overnight every wave that matters reads CLOSED; publishing TEMP_FULL
      // there would be wrong, so no RETURN_TIME until a wave has actually
      // been in play.
      //
      // A FINISHED wave only counts as evidence of that while it still holds
      // an openAt falling on the current park date. The list is not today's
      // waves: Disney keeps dormant rows in it, FINISHED with openAt and
      // closedAt nulled, and retires the day's real waves into that same
      // shape once they have passed. Reading a dateless one as history is
      // enough to publish "temporarily full, come back later" through a night
      // when nothing has opened, and a stale dated one would do the same if
      // the feed ever held yesterday's waves past midnight.
      const dayStarted = waves.some((w) => {
        const status = waveStatus(w);
        if (status === 'OPEN' || status === 'FULL') return true;
        return status === 'FINISHED' && openedToday(w?.openAt ?? null);
      });
      if (!dayStarted) continue;

      const open = waveStatus(activeWave) === 'OPEN';
      const from = open ? parseDLPDate(activeWave?.openAt ?? null) : null;
      const until = open ? parseDLPDate(activeWave?.closedAt ?? null) : null;

      if (!ld.queue) ld.queue = {};

      // AVAILABLE has to carry a window, so a wave that reads open without a
      // usable one falls back with the rest.
      if (from && until) {
        // A bookable window means the experience is running.
        ld.status = 'OPERATING';
        ld.queue.RETURN_TIME = this.buildReturnTimeQueue('AVAILABLE', from, until);
      } else if (waves.some((w) => waveStatus(w) === 'CLOSED')) {
        // "Full, come back later" says the experience is running too — a
        // later wave is still scheduled to open.
        ld.status = 'OPERATING';
        ld.queue.RETURN_TIME = this.buildReturnTimeQueue('TEMP_FULL', null, null);
      } else {
        // Nothing left to open today, so the seeded CLOSED is the truth.
        ld.queue.RETURN_TIME = this.buildReturnTimeQueue('FINISHED', null, null);
      }
    }

    // === Show Times (from today's schedule) ===
    // `todayStr` (YYYY-MM-DD in park tz) is computed at the top of this method.
    // The payload is shared with the dining block below.
    let todaySchedules: DLPScheduleActivityEntry[] = [];

    // Same map buildSchedules uses, so the live and schedule views of a
    // performance cannot disagree about how long it runs. The POI list is
    // already in scope here, so hand it over rather than re-deriving it.
    const showDurations = await this.getShowDurations(emittablePois);

    try {
      todaySchedules = await this.getScheduleForDate(todayStr);
    } catch (e) {
      console.error(`[DLP] Error fetching today's schedule: ${e}`);
    }
    try {
      for (const sched of todaySchedules) {
        if (!sched.schedules) continue;

        const performances = sched.schedules.filter((s) => s.status === 'PERFORMANCE_TIME');
        if (performances.length === 0) continue;

        // Alias before every lookup, exactly as buildSchedules does. The
        // ID_ALIASES docblock promises live rows fold onto the published id,
        // and the wait-time path above honours that, but this block did not:
        // it read the duration under the raw feed id (finding nothing) and
        // then handed the raw id to getOrCreate, which drops it for failing
        // the published-entity gate. Not reachable today — the schedule feed
        // only requests PERFORMANCE_TIME for Entertainment records and the
        // aliased twin is an Attraction — but it made the live and schedule
        // paths disagree by the duration for any alias that ever does carry
        // showtimes.
        const liveId = ID_ALIASES[sched.id] ?? sched.id;
        const showDuration = showDurations.get(liveId) || 0;

        const showtimes = performances.map((p) => {
          const startTime = constructDateTime(todayStr, p.startTime, this.timezone);
          const endTimeStr = showDuration === 0 ? p.endTime : p.startTime;
          const endTimeIso = constructDateTime(todayStr, endTimeStr, this.timezone);
          let endDate = new Date(endTimeIso);
          if (showDuration > 0) {
            endDate = new Date(endDate.getTime() + showDuration * 60 * 1000);
          }
          const endTime = formatInTimezone(endDate, this.timezone, 'iso');

          return {
            startTime,
            endTime,
            type: 'Performance Time',
          };
        });

        const existing = liveDataMap.get(liveId);
        if (existing) {
          existing.showtimes = showtimes;
          if (showtimes.length > 0) {
            existing.status = 'OPERATING' as any;
          }
        } else {
          const ld = getOrCreate(liveId);
          if (!ld) continue;
          ld.status = 'OPERATING' as any;
          ld.showtimes = showtimes;
        }
      }
    } catch (e) {
      console.error(`[DLP] Error fetching today's schedule for show times: ${e}`);
    }

    // === Baseline live-data for attractions ===
    // The wait-times feed goes silent shortly after park close. Without a
    // baseline emission, queue-bearing attractions that only have premier-
    // access data (next-morning slots) would lose their STANDBY/SINGLE_RIDER
    // fields until the API wakes back up. Consumers expect these queues to
    // stay present so they can render `wait: null` rather than disappearing.
    //
    // Walkthrough/non-queue attractions (Discovery Arcade, Liberty Arcade,
    // La Galerie de la Belle au Bois, Horse-Drawn Streetcars, Sleeping
    // Beauty Castle, World Premiere, …) are POI entries Disney never
    // publishes in the wait feed. They'd otherwise inherit a misleading
    // synthetic CLOSED + STANDBY:null all day. Instead we emit
    // OPERATING/CLOSED derived from today's POI schedule (or park-hours
    // fallback) and no queue.

    // Wait-feed history: which attractions are queue-bearing? Walkthroughs
    // never appear here. 30-day TTL covers normal refurb cycles.
    const queueHistoryKey = `${this.getCacheKeyPrefix()}:dlp:queueBearingHistory`;
    const previousHistory = CacheLib.get(queueHistoryKey) as string[] | null;
    const queueBearingIds = new Set<string>(
      Array.isArray(previousHistory) ? previousHistory : [],
    );
    for (const wt of waitTimes) {
      if (wt.entityId) queueBearingIds.add(ID_ALIASES[wt.entityId] ?? wt.entityId);
    }
    CacheLib.set(queueHistoryKey, [...queueBearingIds], 30 * 24 * 60 * 60); // 30 days

    // Recently-seen single-rider ids, OR'd with the POI facet below. Entries
    // carry their own timestamp rather than being re-seeded, so retirements
    // actually lapse.
    const srRecentKey = `${this.getCacheKeyPrefix()}:dlp:singleRiderRecent`;
    const previousSR = CacheLib.get(srRecentKey) as Record<string, number> | null;
    const srCutoff = Date.now() - SINGLE_RIDER_RECENT_SECONDS * 1000;
    const singleRiderRecent: Record<string, number> = {};
    if (previousSR && typeof previousSR === 'object') {
      for (const [id, seenAt] of Object.entries(previousSR)) {
        if (typeof seenAt === 'number' && seenAt > srCutoff) singleRiderRecent[id] = seenAt;
      }
    }
    for (const wt of waitTimes) {
      if (wt.entityId && wt.singleRider?.isAvailable === true) {
        singleRiderRecent[wt.entityId] = Date.now();
      }
    }
    CacheLib.set(srRecentKey, singleRiderRecent, SINGLE_RIDER_RECENT_SECONDS);

    const attractionPois = emittablePois.filter(
      (poi) => this.mapEntityType(poi) === 'ATTRACTION',
    );

    // Today's guests-on-site window, per park — the fallback for walkthroughs
    // whose POI entry doesn't carry its own schedule (Discovery Arcade etc.).
    //
    // Read from each park's own row in the schedule feed rather than derived
    // from the attraction estate. The old min-start/max-end across
    // queue-bearing rides let one early ride move the window: measured, it
    // opened the parks at 08:19 against a published 09:30. It also read POI
    // schedules, which only carry the date they were fetched, so after
    // park-local midnight there was nothing left to derive from.
    //
    // EXTRA_MAGIC_HOURS counts. It is hotel-guest-only, but guests are in the
    // park and the rides publish windows covering it, so excluding it would
    // report Big Thunder Mountain operating at 08:45 while Sleeping Beauty
    // Castle, fifty metres away, reads closed.
    //
    // Both this and the per-entity lookup below read `todaySchedules`, the
    // payload the showtimes block already fetched. The POI blob is not a
    // usable source for either: its `schedules` array only ever carries the
    // date it was fetched, and it is cached 12h, so past park-local midnight
    // it holds nothing for the current date.
    const todayRowsById = new Map<string, DLPScheduleEntry[]>();
    for (const sched of todaySchedules) {
      if (sched?.id && Array.isArray(sched.schedules)) todayRowsById.set(sched.id, sched.schedules);
    }

    const parkHours = new Map<string, {open: string; close: string}>();
    {
      for (const sched of todaySchedules) {
        if (sched.id !== 'P1' && sched.id !== 'P2') continue;

        // Union of every window the feed publishes for the day. A day split
        // by a private event would otherwise lose whichever half `.find()`
        // happened to miss.
        const windows = (sched.schedules || []).filter(
          (s) => (s.status === 'OPERATING' || s.status === 'EXTRA_MAGIC_HOURS')
            && s.closed !== true && s.startTime && s.endTime,
        );
        if (windows.length === 0) continue;

        parkHours.set(sched.id, {
          open: windows.map((s) => s.startTime).sort()[0],
          close: windows.map((s) => s.endTime).sort().reverse()[0],
        });
      }
    }

    const nowMs = Date.now();
    const isWithinWindow = (open: string, close: string): boolean => {
      // The feed types these as plain strings, so a malformed one would reach
      // constructDateTime and throw out of the whole build.
      if (!TIME_OF_DAY.test(open) || !TIME_OF_DAY.test(close)) return false;
      const o = new Date(constructDateTime(todayStr, open.slice(0, 5), this.timezone)).getTime();

      // A window closing after midnight ends tomorrow. Without this a
      // 09:30-01:00 day reads as closing before it opened, so nothing is ever
      // inside it.
      //
      // shiftDateString anchors at noon UTC; stepping via `new Date(dateStr)`
      // parses in the host's zone and silently fails to advance on any host
      // east of Paris.
      const closeDateStr = close < open ? shiftDateString(todayStr, 1) : todayStr;
      const c = new Date(constructDateTime(closeDateStr, close.slice(0, 5), this.timezone)).getTime();

      return nowMs >= o && nowMs <= c;
    };

    /**
     * OPERATING or CLOSED for a walkthrough.
     *
     * With no hours in hand this answers CLOSED rather than staying silent.
     * Silence is not the neutral option: the wiki keeps a live-data row until
     * something replaces it, so emitting nothing leaves a walkthrough last
     * seen OPERATING reading OPERATING indefinitely. And the query only asks
     * for OPERATING and EXTRA_MAGIC_HOURS rows, so a park closed all day
     * cannot produce a row at all — absence is exactly what a genuine closure
     * looks like, which is the case where CLOSED is most likely right.
     */
    const deriveWalkthroughStatus = (
      poi: DLPPOIEntity & {category: string},
    ): 'OPERATING' | 'CLOSED' => {
      const own = (todayRowsById.get(poi.id) || []).find((s) => s.date === todayStr);
      if (own?.closed === true) return 'CLOSED';
      if (own?.status === 'OPERATING' && own.startTime && own.endTime) {
        return isWithinWindow(own.startTime, own.endTime) ? 'OPERATING' : 'CLOSED';
      }
      const hours = parkHours.get(poi.location?.id ?? '');
      if (hours) {
        return isWithinWindow(hours.open, hours.close) ? 'OPERATING' : 'CLOSED';
      }
      return 'CLOSED';
    };

    for (const poi of attractionPois) {
      const id = poi.id;
      let ld = liveDataMap.get(id);

      if (queueBearingIds.has(id)) {
        // Queue-bearing ride — STANDBY:null baseline so consumers can
        // render `wait: null` while the feed is silent.
        if (!ld) {
          ld = {id, status: 'CLOSED'} as LiveData;
          liveDataMap.set(id, ld);
          liveData.push(ld);
        }
        if (!ld.queue) ld.queue = {};
        if (!ld.queue.STANDBY) ld.queue.STANDBY = {waitTime: null};
        if (!ld.queue.SINGLE_RIDER &&
          (poi.singleRider === true || singleRiderRecent[id] !== undefined)) {
          ld.queue.SINGLE_RIDER = {waitTime: null};
        }
      } else if (!ld) {
        // Walkthrough — status from schedule, no queue.
        const walkthrough = {id, status: deriveWalkthroughStatus(poi)} as LiveData;
        liveDataMap.set(id, walkthrough);
        liveData.push(walkthrough);
      }
      // If a walkthrough already has a row from upstream feeds (PA / VQ /
      // showtimes), leave it — those feeds are authoritative.
    }

    // === Dining (from today's schedule) ===
    // Sourced from the activity-schedule payload above rather than the POI
    // blob, whose `schedules` only ever carry the day it was fetched — after
    // midnight the 12h POI cache would have no row for the new date.
    // Without published hours a restaurant is skipped, not reported closed.
    // This feed is authoritative for a restaurant's status, so unlike the
    // walkthrough block above it overwrites what other feeds set.
    for (const poi of emittablePois) {
      if (this.mapEntityType(poi) !== 'RESTAURANT') continue;

      const hours = (todayRowsById.get(poi.id) || []).find((s) => s.date === todayStr);
      if (!hours || !hours.startTime || !hours.endTime) continue;

      const ld = getOrCreate(poi.id);
      if (!ld) continue;

      // Unlike the wait feed's, this REFURBISHMENT is a real closure, and the
      // only signal for it — buildSchedules skips those days entirely.
      if (hours.status === 'REFURBISHMENT') {
        ld.status = 'REFURBISHMENT';
        continue;
      }
      if (!TIME_OF_DAY.test(hours.startTime) || !TIME_OF_DAY.test(hours.endTime)) {
        ld.status = 'CLOSED';
        continue;
      }

      const startTime = constructDateTime(todayStr, hours.startTime.slice(0, 5), this.timezone);
      let endTime = constructDateTime(todayStr, hours.endTime.slice(0, 5), this.timezone);
      // Midnight crossing, mirroring buildSchedules. shiftDateString anchors
      // at noon UTC; stepping via `new Date(dateStr)` parses in the host's
      // zone and silently fails to advance on any host east of Paris.
      if (hours.endTime.slice(0, 5) < hours.startTime.slice(0, 5)) {
        endTime = constructDateTime(shiftDateString(todayStr, 1), hours.endTime.slice(0, 5), this.timezone);
      }

      // Only an explicit OPERATING opens the row; any new status token reads
      // CLOSED rather than borrowing the wait feed's OPERATING default.
      const open = hours.closed !== true
        && hours.status === 'OPERATING'
        && nowMs >= new Date(startTime).getTime()
        && nowMs < new Date(endTime).getTime();
      ld.status = open ? 'OPERATING' : 'CLOSED';
      ld.operatingHours = [{type: 'OPERATING', startTime, endTime}];
    }

    return liveData;
  }

  /**
   * Published show id to advertised running time in minutes, for the shows that
   * carry one. 16 of 144 emittable POIs do; the rest return 0 and are left with
   * whatever end time the feed gave.
   *
   * Shared by buildLiveData and buildSchedules so the two cannot drift. They did:
   * the live path applied the duration and the schedule path did not, so
   * /entity/<id>/live served The Lion King as 12:30-13:00 while
   * /entity/<id>/schedule served the same performance as 12:30-12:30.
   */
  private async getShowDurations(
    pois?: Array<DLPPOIEntity & {category: string}>,
  ): Promise<Map<string, number>> {
    const durations = new Map<string, number>();

    // A caller that already holds the list passes it in. getEmittablePOIEntities
    // is undecorated, so calling it again re-parses the cached POI blob and
    // re-runs flatten+filter — no extra HTTP, but wasted work on every live
    // cycle, where the list is already in scope.
    //
    // Fetching it here is guarded for buildSchedules, which is built to publish
    // unfiltered when POI is unavailable rather than publish nothing: an
    // unguarded call would turn a degraded day into 60 days of missing
    // schedules. The guard does nothing for buildLiveData, which already calls
    // getEmittablePOIEntities unguarded and would have thrown first. Durations
    // are an enhancement; without them a performance keeps the feed's end time.
    let source = pois;
    if (!source) {
      try {
        source = await this.getEmittablePOIEntities();
      } catch (e) {
        console.error(`[DLP] show durations unavailable, performances keep the feed's end time: ${e}`);
        return durations;
      }
    }

    for (const poi of source) {
      const minutes = showDurationMinutes(poi.duration);
      if (minutes > 0) durations.set(poi.id, minutes);
    }
    return durations;
  }

  /**
   * Add the Premier Access Ultimate price to the parks' opening hours. One
   * pass is valid in both parks, so both get the same price.
   *
   * Ultimate is sold at least one day ahead, so today is not fetched but keeps
   * the last price from before today. `available` is left out for today, unless
   * it was already sold out, because the API does not tell if it is still sold.
   */
  private async addUltimatePrices(
    scheduleMap: Map<string, EntitySchedule['schedule']>,
    today: string,
  ): Promise<void> {
    // Checked here and not in getUltimatePrices, which would cache the empty
    // result and keep returning it for an hour after the config is set.
    if (!this.ultimatePriceUrl || !this.ultimatePriceApiKey) return;

    // A day can have several OPERATING entries. Only the first gets the price.
    const openDays = ['P1', 'P2'].flatMap((parkId) => {
      const seen = new Set<string>();
      return (scheduleMap.get(parkId) ?? []).filter((entry) => {
        if (entry.type !== 'OPERATING' || entry.date < today || seen.has(entry.date)) return false;
        seen.add(entry.date);
        return true;
      });
    });
    if (openDays.length === 0) return;

    const dates = [...new Set(openDays.map((entry) => entry.date))].filter((date) => date > today).sort();
    const prices = await this.getUltimatePrices(today, dates);
    for (const entry of openDays) {
      const known = prices[entry.date];
      if (!known || known.price === null) continue;
      entry.purchases = [{
        type: 'PACKAGE',
        id: 'premier-access-ultimate',
        name: 'Disney Premier Access Ultimate',
        price: {amount: known.price, currency: 'EUR'},
        ...((entry.date > today || !known.available) && {available: known.available}),
      }];
    }
  }

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const now = new Date();
    const scheduleMap = new Map<string, EntitySchedule['schedule']>();

    // Keyed by published id, which is what scheduleId already is — the alias is
    // applied before the lookup below, so the folded PhilharMagic twin resolves
    // to the same entry the POI list carries.
    const showDurations = await this.getShowDurations();

    // The schedule feed reaches well past the POI set we publish — hotel and
    // Disney Village restaurants, character meets, records the visibility
    // filter drops. Hours for an entity we never emit can't be attached to
    // anything, so the published list is the authority on what to keep.
    // When POI is unavailable, schedules publish unfiltered rather than empty.
    const publishedIds = await this.getPublishedEntityIds();

    // Fetch scheduleDays of schedule data
    const days = this.scheduleDayCount;
    const today = formatDate(now, this.timezone);
    for (let i = 0; i < days; i++) {
      // Step the Paris date, not the instant: see getScheduledActivityIds.
      const dateString = shiftDateString(today, i);

      let dateData: DLPScheduleActivityEntry[];
      try {
        dateData = await this.getScheduleForDate(dateString);
      } catch {
        continue;
      }
      if (!dateData) continue;

      for (const entity of dateData) {
        if (!Array.isArray(entity?.schedules)) continue;
        // Alias before filtering, not after. The hidden PhilharMagic twin's
        // rows fold onto a published id, so testing the raw id against the
        // published set would drop them before the alias could move them.
        const scheduleId = ID_ALIASES[entity.id] ?? entity.id;
        if (publishedIds && !publishedIds.has(scheduleId)) continue;

        for (const hours of entity.schedules) {
          if (hours?.status === 'REFURBISHMENT' || hours?.status === 'CLOSED') continue;

          // These arrive as plain GraphQL strings, and constructDateTime throws
          // on anything it can't parse — which costs every entity all 60 days,
          // not just this row.
          if (!TIME_OF_DAY.test(hours?.startTime) || !TIME_OF_DAY.test(hours?.endTime)) continue;

          const openTime = constructDateTime(dateString, hours.startTime, this.timezone);
          let closeTime = constructDateTime(dateString, hours.endTime, this.timezone);

          // Handle midnight crossing: if close < open, add 1 day to close.
          // Compared on HH:MM so a mixed HH:MM / HH:MM:SS pair can't
          // fabricate a rollover. shiftDateString anchors at noon UTC;
          // stepping via `new Date(dateStr)` parses in the host's zone and
          // silently fails to advance on any host east of Paris.
          if (hours.endTime.slice(0, 5) < hours.startTime.slice(0, 5)) {
            closeTime = constructDateTime(shiftDateString(dateString, 1), hours.endTime, this.timezone);
          }

          let type: EntitySchedule['schedule'][number]['type'] = 'OPERATING';
          let description: string | undefined;

          if (hours.status === 'EXTRA_MAGIC_HOURS') {
            type = 'EXTRA_HOURS';
            description = 'Extra Magic Hours';
          } else if (hours.status === 'PERFORMANCE_TIME') {
            type = 'INFO';
            description = 'Performance Time';

            // The feed sends endTime === startTime for every performance, so a
            // schedule entry built straight from it is zero-length and tells a
            // consumer nothing about how long the show runs. Where the POI
            // advertises a running time, use it — the same value and the same
            // arithmetic the live path already applies.
            //
            // Note this DISCARDS the feed's own endTime rather than preferring
            // it, which is only safe because that value is always equal to
            // startTime: 2765 of 2765 PERFORMANCE_TIME rows over 14 days and 33
            // ids, zero counterexamples. If the feed ever starts publishing a
            // real window, this would silently override it, and the tests below
            // pin the no-duration side of that behaviour rather than this one.
            // The live path is structurally immune because it only substitutes
            // startTime when a duration exists; this path has no such fallback.
            const showDuration = showDurations.get(scheduleId) ?? 0;
            if (showDuration > 0) {
              closeTime = formatInTimezone(
                new Date(new Date(openTime).getTime() + showDuration * 60 * 1000),
                this.timezone,
                'iso',
              );
            }
          }

          if (!scheduleMap.has(scheduleId)) {
            scheduleMap.set(scheduleId, []);
          }
          scheduleMap.get(scheduleId)!.push({
            date: dateString,
            openingTime: openTime,
            closingTime: closeTime,
            type,
            description,
          });
        }
      }
    }

    await this.addUltimatePrices(scheduleMap, today);

    // Convert map to EntitySchedule array
    const schedules: EntitySchedule[] = [];
    for (const [id, schedule] of scheduleMap) {
      schedules.push({id, schedule} as EntitySchedule);
    }

    return schedules;
  }
}
