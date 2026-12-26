import type {DestinationConstructor} from '../../destination.js';

import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {
  Entity,
  LiveData,
  EntitySchedule,
  LanguageCode,
  LiveTimeSlot,
  LocalisedString,
  MultilangString,
} from '@themeparks/typelib';
import {addDays, constructDateTime, hostnameFromUrl, formatDate} from '../../datetime.js';
import {QsmartDestination, type QsmartRideIds} from '../../qsmart.js';
import {TagBuilder} from '../../tags/index.js';

import AdmZip from 'adm-zip';
import {createZipEntryReader, zipMaxDownloadBytes} from '../../zipLimits.js';
import {DatabaseSync} from 'node:sqlite';
import {writeFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// ── Types ──────────────────────────────────────────────────────

interface PaxLatency {
  drupalId: string;
  latency: number | string | null;
  isOpen: boolean;
  message: string | null;
  openingTime: string | null;
  closingTime: string | null;
}

interface PaxSchedule {
  drupalId: string;
  times: Array<{
    at: string | null;
    startAt: string | null;
    endAt: string | null;
  }>;
}

interface PaxConfiguration {
  parkOpen: boolean;
  parkTimeOpening: string;
  parkTimeClosing: string;
  parkMainText: string;
  parkMainTextOutPark: string;
  updatedAt: string;
  currentEventTag: string | null;
  minAppVersion: string;
  zenchefDrupalIds: string[];
}

interface OfflinePackageInfo {
  id: string;
  version: string;
  fileSize: number;
  md5Signature: string;
  builtAt: string;
  url: string;
  autoDownload: boolean;
  forcePush: boolean;
}

interface SqliteAttraction {
  drupal_id: number;
  title: string;
  title_fr?: string | null;
  experience: string | null;
  latitude: number | null;
  longitude: number | null;
  min_age: number | null;
  min_size: number | null;
  min_size_unaccompanied: number | null;
}

interface SqliteRestaurant {
  drupal_id: number;
  title: string;
  title_fr?: string | null;
  meal_types: string | null;
  latitude: number | null;
  longitude: number | null;
  menu_url: string | null;
  mobile_url: string | null;
}

interface SqliteShow {
  drupal_id: number;
  title: string;
  title_fr?: string | null;
  duration: string | null;
  latitude: number | null;
  longitude: number | null;
}

interface SqliteCalendarItem {
  day: string;
  type: string;
}

interface SqliteLabel {
  key: string;
  value: string;
}

export interface POIEntry {
  drupal_id: number;
  title: string;
  /** One entry per culture present in the offline package, e.g. {en, fr, es, nl}. */
  titles: Record<string, string>;
  latitude: number | null;
  longitude: number | null;
  _type: 'attraction' | 'restaurant' | 'show';
  min_size?: number | null;
  min_size_unaccompanied?: number | null;
}

interface ParsedHours {
  hour: number;
  minute: number;
}

interface TimeRange {
  start: ParsedHours;
  end: ParsedHours;
}

interface ScheduleEntry {
  date: string;
  type: EntitySchedule['schedule'][number]['type'];
  openingTime: string;
  closingTime: string;
}

// ── Name building ──────────────────────────────────────────────

/**
 * Build the entity name from every culture the offline package carries.
 * Falls back to a plain string when only one culture is available, so a
 * stripped-down package still produces a valid name.
 */
export function buildLocalisedName(item: POIEntry): LocalisedString {
  const entries = Object.entries(item.titles ?? {}).filter(
    ([, value]) => typeof value === 'string' && value.length > 0,
  );
  if (entries.length <= 1) return item.title;

  const name: MultilangString = {};
  for (const [code, value] of entries) {
    name[code as LanguageCode] = value;
  }
  return name;
}

/**
 * Share of the offline package's attraction list that `paxLatencies` has to
 * deliver before an absence from `paxSchedules` is read as a show being dark.
 * Healthy polls carry all of them; half is a wide margin that still refuses a
 * feed returning a handful.
 */
const MIN_ATTRACTION_BILL_FRACTION = 0.5;



/**
 * What today's calendar lets us say about a show that is missing from
 * `paxSchedules`.
 *
 * The bill is not rewritten for the new day at midnight. It goes on serving the
 * last open day's programme until the morning: on 2026-09-09 the bill served
 * from local midnight until 09:28 was still 2026-09-06's, two closed days
 * earlier, and gave itself away by carrying that day's 19:00 close inside a
 * show window that the 09:28 rewrite corrected to 18:00. Absence from that bill
 * means "was not on the last open day", which is not the thing we would be
 * publishing. Today's bill happened to be a subset of it; a day whose programme
 * is larger than the previous open day's would have closed shows that perform.
 *
 * So absence is only read as darkness once the park has opened and the bill has
 * had to become about today. Before that the calendar still settles the one
 * case it knows for certain — on a day the park does not operate, no show
 * performs — and that one matters, because a retained bill means the closed
 * days are exactly when the stale programme looks most like a live one.
 *
 * The ride feed gets no vote on this. It used to: a calendar claiming today is
 * closed while attractions reported themselves open was treated as a calendar
 * to distrust. That conflates "the park is busy" with "the bill is about
 * today", and the two come apart exactly where it matters. On 2026-09-10, a
 * closed day, eleven real rides came up between 17:42 and 18:03 for what looked
 * like a private evening event, while `paxConfiguration` still said
 * `parkOpen: false` and the bill was the same out-of-hours default it had been
 * serving for twenty-three hours. The rides were genuinely running and the vote
 * was truthful; it was simply an answer to a different question. Eleven rides
 * open for a corporate booking is no evidence that the show programme was
 * rewritten.
 *
 * So on a day with no public session the shows are dark, whatever the rides are
 * doing. A private event's rides still publish as OPERATING from
 * `paxLatencies`, which is true, while its shows stay CLOSED, which is also
 * true. Feed health is a separate question and `corroborated` still answers it.
 *
 * The four answers separate two things that look alike and are not. `stale`
 * means the bill is known to be about a day that has passed, so neither its
 * performances nor its silences may be published — republishing them re-dates
 * the last open day's programme onto today, which is how a wrong showtime comes
 * to look freshly confirmed. `unknown` means we cannot tell, and there the only
 * safe move is to change nothing about what the bill already says.
 */
export function showBillAuthority(
  now: Date,
  timezone: string,
  calendar: ScheduleEntry[],
  closedDates: ReadonlySet<string>,
): 'all-dark' | 'read-bill' | 'stale' | 'unknown' {
  if (calendar.length === 0) return 'unknown';

  const today = formatDate(now, timezone);

  // An event night runs past midnight — Halloween closes at 01:00 — so the
  // small hours can still belong to the day before, whose session is still
  // running and whose bill is therefore still the current one. Ask the
  // calendar which day we are in rather than guessing at an hour: a fixed
  // cutoff has to be late enough for the longest event night, and every hour
  // it buys for that is an hour of re-publishing yesterday's programme as
  // today's on all the ordinary days. The entry is dated by the day the
  // session opened, so it sorts before today while running past midnight.
  const midSession = calendar.some(
    (entry) =>
      entry.date < today && new Date(entry.closingTime).getTime() > now.getTime(),
  );
  if (midSession) return 'unknown';

  // Closed days carry no hours and so never reach the calendar at all.
  const todaysHours = calendar.filter((entry) => entry.date === today);
  // No hours today, and two very different reasons land here: the park's own
  // legend said there is no session, or we could not read what it said and
  // dropped the day. Only the first is evidence about the park.
  //
  // The difference matters because `all-dark` is not silence. It closes every
  // show id, including the ones today's bill names as performing. Asserting
  // that over a correct bill because a legend was reworded would be a worse
  // failure than the staleness this whole mechanism exists to prevent.
  if (todaysHours.length === 0) {
    return closedDates.has(today) ? 'all-dark' : 'unknown';
  }

  // The bill is only about today while today is happening. Outside the park's
  // own hours the feed serves a default programme instead — eight shows in the
  // shape of a longer day, one of them with a window running an hour past
  // today's close. Observed on 2026-09-09: today's real bill arrived at 09:28
  // for a 10:00 open, held all day, and reverted at 18:50, fifty minutes after
  // the 18:00 close. Read as authoritative, that reverted programme reopened
  // three shows that had not performed at all and republished their elapsed
  // times, on a shut park.
  //
  // So bound it at both ends. Before opening and after closing the answer is
  // the same as it has always been for the morning: say nothing about shows
  // and leave the day's own rows standing.
  const opensAt = Math.min(
    ...todaysHours.map((entry) => new Date(entry.openingTime).getTime()),
  );
  const closesAt = Math.max(
    ...todaysHours.map((entry) => new Date(entry.closingTime).getTime()),
  );
  if (!Number.isFinite(opensAt) || !Number.isFinite(closesAt)) return 'unknown';
  if (now.getTime() < opensAt || now.getTime() > closesAt) return 'stale';
  return 'read-bill';
}

/**
 * Rides sold with a fast lane: ride id in the web shop to entity id.
 *
 * They cannot be matched by name: the entities have English names ("Goudurix"
 * is "Justforkix") and the shop has the French ones.
 */
export const PARC_ASTERIX_QSMART_RIDES: QsmartRideIds = {
  '7a263c4a-e646-4329-bdaa-23e79a044b20': '31303', // Romus et Rapidus
  '4f2134ce-0128-413e-9e29-54768255cb9f': '31307', // Les Espions de César
  'f1dc653a-9224-413c-bffd-34bcb51a9504': '31308', // Epidemaïs Croisières
  '28f65ddb-3472-43c1-9c4c-fc42b35de286': '31311', // Le Vol d'Icare
  '081bb8d6-edfe-42c9-9277-ab56d486e493': '31312', // L'Hydre de Lerne
  '4d5e6e75-287c-479a-ac27-75b24f742da9': '31316', // Le Cheval de Troie
  'de660fb4-9acf-4ce6-ae68-54d477a6a655': '31317', // La Galère
  '62ec19f4-b3ac-4976-aa03-0dc61af7eb9c': '31356', // Tonnerre 2 Zeus
  '1fbeb7fc-e218-4c9b-9818-d1093c072e35': '31357', // Goudurix
  '2e1c7c38-77c0-401b-8424-897ff8828d87': '31358', // La Trace du Hourra
  'd6545906-ffa0-4553-8ea1-a0e2682f8174': '31360', // OzIris
  '4872a4c1-18d4-45ef-8c43-7d403f034c07': '31361', // La Revanche des Pirates
  'ed7caef3-4658-4f53-ac75-0b5c0fc63c84': '31363', // Menhir Express
  'b315d22c-ff37-4da4-b0b4-33b2c2699ad6': '31364', // Discobélix
  'a20c8df5-6fb6-449a-a4f6-5245e5ad3336': '31367', // Pégase Express
  'b095cb7e-2e50-4490-a82b-780491454c5c': '31372', // Attention Menhir !
  '619ce78a-ca1e-41c3-a7d2-510b7f08e15d': '31377', // Toutatis
  'f05a3a8f-3dc9-4dee-a2d5-3f2d0dd60c3c': '31383', // La tour de Numérobis
  '3df9907b-d0ea-4db0-93b9-7063ab3c4952': '31387', // Cétautomatix
  '50a48270-3de1-4c4b-b5b5-1b4511f5348e': '31389', // La Descente du Nil
};

/** Products in the web shop that are not a fast lane for a ride. */
const PARC_ASTERIX_QSMART_IGNORE = [
  // Variants of a ride above. Their price is not the price of the normal ride.
  '0853ad1f-bf55-4870-9d41-e9fc8c129d0e', // Cétautomatix - Accessibility
  'f13a85b8-54a7-48dd-9857-7c4fbff02c27', // Tonnerre 2 Zeus: Reverse!
  '34222922-23be-484f-b94f-f209b50e113a', // Toutatis accessibility
  // Haunted houses.
  '1dbe8b51-3e6b-486d-be4a-f792dce1cc2f', // MAISON HANTEE: LA COLERE D’ANUBIS
  '4c18a0c4-f5ff-4262-b12c-32756b30f180', // La Forêt Sans Retour
  '9f10f9bd-656b-4428-9d3e-38b3279dc7b4', // MAISON HANTEE: LE TOMBEAU DE DIEUX
  'aef3ad0b-41b4-4c49-bc66-0af7969e3fc2', // MAISON HANTEE: LA MAISON DE LA PEUR
  'c746bdf8-ed18-4b51-815c-a294ed095830', // MAISON HANTEE: Les Enfers de Pompéi
  'd618d6be-f88a-4886-b95f-9871f515329c', // MAISON HANTEE: NONLE TOMBEAU DE DIEUX - Nocturne
  'da28ccf4-57ec-4dac-b539-d44430df4d36', // MAISON HANTEE: MISSION PERDUE
  'ecb71274-6cc0-4ccc-af2b-345478e0afa4', // NOCTURNE: Les Enfers de Pompéi
  'f9765915-ba0b-4d0f-baa7-5effdfae9cd7', // MAISON HANTEE : LES CATACOMBES
  // Passes for the haunted houses only.
  '690542ae-238a-4c18-9c0b-e37b9c7ef873', // Peur
  '33c85f45-419b-4e11-ae9b-bc8ee9fef20f', // Peur Nocturne
  '8cf5473e-6565-47e5-bbfc-49325d0646b0', // RESERVED Peur
  '9e0f8739-c745-4df6-9bf6-c8deeb3aaeda', // RESERVED Peur Nocturne
];

// ── Implementation ─────────────────────────────────────────────

@destinationController({category: 'Parc Asterix'})
export class ParcAsterix extends QsmartDestination {
  @config apiBase: string = '';
  @config timezone: string = 'Europe/Paris';
  @config language: LanguageCode = 'en';
  @config packageVersion: string = '1.1.495';

  /**
   * A backstop for the one absence buildLiveData() cannot read: a show that
   * leaves the offline package as well as the bill, taking its POI row with
   * it. Nothing then names the id, so there is no row to close it against, and
   * because a downstream store only upserts, omitting it achieves nothing — four
   * retired shows read OPERATING on the wiki for 8 to 24 days that way. See
   * Destination.retireMissingLiveEntities for the mechanism.
   *
   * Everything else is settled the same poll, from `paxSchedules` directly, so
   * the gate is deliberately the slower and narrower of the two. It has to be:
   * it can only close ids it has watched go absent, which leaves a show whose
   * run ended before it was ever observed invisible to it for good. That is
   * not a hole worth widening — a gate that could close an id on no evidence
   * at all is a worse thing to own — so the bill does that work instead.
   */
  protected retireMissingLiveEntities = true;

  /**
   * Tightened from the 0.5 default because the dark-show closures changed what
   * the default measures. Every show now appears in every build, so the shows
   * inflate the gate's denominator while only the attractions can ever be
   * counted absent — which moved the point at which the gate stops trusting
   * the feed from 29 missing entities to 32, in the direction of trusting it
   * more. Silently widening a guard is not a thing to inherit from a change
   * that was about something else.
   *
   * 0.2 puts it back the other way: more than about a fifth of the tracked set
   * gone at once is distrusted, roughly thirteen attractions. Nothing is lost
   * by being strict here. An attraction leaving `paxLatencies` is usually
   * seasonal rather than a retirement — on 2026-09-10 eight went at once, five
   * Peur sur le Parc, two Noel Gaulois — and a seasonal departure wants a
   * CLOSED row anyway, which is what the gate produces. The absence the gate
   * genuinely exists for (a show losing its POI row) is one or two entities,
   * well under `liveEntityRetirementMinBulk`.
   */
  protected liveEntityRetirementMaxFraction = 0.2;

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PARCASTERIX');
    this.qsmartName = 'Filotomatix';
    this.qsmartRides = PARC_ASTERIX_QSMART_RIDES;
    this.qsmartIgnore = PARC_ASTERIX_QSMART_IGNORE;
  }

  // ── Header injection ─────────────────────────────────────────

  @inject({
    eventName: 'httpRequest',
    hostname: function (this: ParcAsterix) {
      return hostnameFromUrl(this.apiBase);
    },
  })
  async injectHeaders(req: HTTPObj): Promise<void> {
    req.headers = {
      ...req.headers,
      'accept-language': this.language,
      'x-package-version': this.packageVersion,
      'content-type': 'application/json',
    };
  }

  // ── GraphQL: paxPolling (POST, full query) ───────────────────

  @http({cacheSeconds: 60})
  async fetchPolling(): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiBase}graphql`,
      body: {
        operationName: 'paxPolling',
        query: `query paxPolling {
  paxLatencies {
    drupalId
    latency
    isOpen
    message
    openingTime
    closingTime
  }
  paxSchedules {
    drupalId
    times {
      at
      startAt
      endAt
    }
  }
}`,
        variables: {},
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * A GraphQL failure carries HTTP 200, so defaulting the two bills to `[]`
   * turned every server-side error into a well-formed park with nothing open
   * and no shows on. buildLiveData() reads an absent show as dark, so that
   * silent default is the difference between skipping a poll and publishing a
   * CLOSED across the whole park. Fail the poll and let the next one stand in.
   *
   * A populated `errors` array is rejected even when `data` came back with it.
   * Partial success is ordinary in GraphQL, and the shape that matters here is
   * a full `paxLatencies` beside an `errors`-truncated empty `paxSchedules`:
   * that passes every structural check and reads as a park with every show
   * dark. Both bills come from the one query, so a partial failure is never a
   * poll worth trusting.
   */
  @cache({ttlSeconds: 60})
  async getPolling(): Promise<{
    latencies: PaxLatency[];
    schedules: PaxSchedule[];
  }> {
    const resp = await this.fetchPolling();
    const data = (await resp.json()) as any;

    const errors = (Array.isArray(data?.errors) ? data.errors : [])
      .map((e: any) => e?.message)
      .filter(Boolean)
      .join('; ');
    const missing = ['paxLatencies', 'paxSchedules'].filter(
      (field) => !Array.isArray(data?.data?.[field]),
    );
    if (missing.length || errors) {
      const fault = missing.length
        ? `returned no ${missing.join(' or ')}`
        : 'reported an error';
      throw new Error(
        `ParcAsterix: paxPolling ${fault}` + (errors ? ` — ${errors}` : ''),
      );
    }

    return {
      latencies: data.data.paxLatencies as PaxLatency[],
      schedules: data.data.paxSchedules as PaxSchedule[],
    };
  }

  // ── GraphQL: paxConfiguration (POST, full query) ─────────────

  @http({cacheSeconds: 300})
  async fetchConfiguration(): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiBase}graphql`,
      body: {
        query: `query paxConfiguration {
  paxConfiguration {
    parkOpen
    parkTimeOpening
    parkTimeClosing
    parkMainText
    parkMainTextOutPark
    updatedAt
    currentEventTag
    minAppVersion
    zenchefDrupalIds
  }
}`,
        variables: {},
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  @cache({ttlSeconds: 300})
  async getConfiguration(): Promise<PaxConfiguration> {
    const resp = await this.fetchConfiguration();
    const data = (await resp.json()) as any;
    return data?.data?.paxConfiguration;
  }

  // ── GraphQL: offlinePackageLast (POST, full query) ───────────

  @http({cacheSeconds: 3600})
  async fetchPackageInfo(): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.apiBase}graphql`,
      body: {
        operationName: 'offlinePackageLast',
        query: `query offlinePackageLast {
  offlinePackageLast {
    id
    version
    fileSize
    md5Signature
    builtAt
    url
    autoDownload
    forcePush
  }
}`,
        variables: {},
      },
      options: {json: true},
    } as any as HTTPObj;
  }

  @cache({ttlSeconds: 3600})
  async getPackageInfo(): Promise<OfflinePackageInfo> {
    const resp = await this.fetchPackageInfo();
    const data = (await resp.json()) as any;
    return data?.data?.offlinePackageLast;
  }

  // ── Download offline package ZIP ─────────────────────────────

  @http({cacheSeconds: 0}) // No HTTP-level caching — binary ZIP corrupts text cache. Cached by @cache on getPOIData() instead.
  async fetchPackageZip(): Promise<HTTPObj> {
    const info = await this.getPackageInfo();
    if (!info?.url) {
      throw new Error('ParcAsterix: failed to get offline package URL from API');
    }
    return {
      method: 'GET',
      url: info.url,
      // An archive is larger than the general response limit allows for.
      options: {json: false, maxResponseBytes: zipMaxDownloadBytes()},
      tags: ['package'],
    } as any as HTTPObj;
  }

  // ── SQLite extraction ────────────────────────────────────────

  // cacheVersion 2: POI entries gained a per-culture `titles` map. Old entries
  // still sit in SQLite until their TTL expires but are no longer looked up,
  // so a deploy picks up localised names immediately instead of serving
  // half-a-day of stale single-language ones.
  @cache({ttlSeconds: 43200, cacheVersion: 2}) // 12h
  async getPOIData(): Promise<{poi: POIEntry[]; calendar: ScheduleEntry[]; closedDates: string[]}> {
    const resp = await this.fetchPackageZip();
    const buffer = await resp.arrayBuffer();

    const zip = new AdmZip(Buffer.from(buffer));
    const zipEntries = zip.getEntries();
    const readEntry = createZipEntryReader();

    // The package ships one database per culture. The first one drives the POI
    // list, coordinates and calendar; the rest contribute their translated
    // titles, so each entity carries every name the park publishes for it.
    // Those translations are not decoration: the wiki holds whichever name the
    // park was publishing when the entity was created, and Parc Asterix
    // switched its whole POI list from French to English in September 2026.
    // Keeping the French title is what lets an existing wiki entity still be
    // recognised after a rename.
    const cultures = [this.language, 'fr', 'en', 'es', 'nl'].filter(
      (c, i, arr) => arr.indexOf(c) === i,
    );
    const allPOI: POIEntry[] = [];
    const byId = new Map<number, POIEntry>();
    let calendar: ScheduleEntry[] = [];
    let closedDates: string[] = [];
    let primaryLoaded = false;

    for (const culture of cultures) {
      const entry = zipEntries.find(
        (e) => e.entryName.indexOf(`pax_${culture}.sqlite`) >= 0,
      );
      if (!entry) continue;

      const result = this.loadSqliteDatabase(readEntry(entry), culture);

      if (!primaryLoaded) {
        // First culture present: it owns the shape of the output.
        primaryLoaded = true;
        for (const item of result.poi) {
          allPOI.push(item);
          byId.set(item.drupal_id, item);
        }
        calendar = result.calendar;
        // @cache stores JSON, and a Set does not survive that round trip, so
        // this travels as an array and is rebuilt where it is used.
        closedDates = [...result.closedDates];
        continue;
      }

      for (const item of result.poi) {
        const existing = byId.get(item.drupal_id);
        if (!existing) {
          // Present in a secondary culture only — still worth publishing.
          allPOI.push(item);
          byId.set(item.drupal_id, item);
          continue;
        }
        // Only fill gaps. Every database carries the French title as well as
        // its own, so a later culture must not overwrite what an earlier one
        // already established — that keeps the result the same whichever
        // subset of databases the package happens to ship.
        for (const [code, value] of Object.entries(item.titles)) {
          existing.titles[code] ??= value;
        }
      }
    }

    return {poi: allPOI, calendar, closedDates};
  }

  /**
   * Extract POI + calendar data from a SQLite database buffer.
   * Writes to a temp file because node:sqlite requires a file path.
   */
  private loadSqliteDatabase(
    data: Buffer,
    culture: string,
  ): {poi: POIEntry[]; calendar: ScheduleEntry[]; closedDates: Set<string>} {
    const tmpFile = join(tmpdir(), `pax_${culture}_${Date.now()}.sqlite`);
    writeFileSync(tmpFile, data);

    try {
      const db = new DatabaseSync(tmpFile);

      // `title_fr` only appeared with the September 2026 package rebuild.
      // Select it where the table has it and leave it out where it doesn't,
      // rather than letting an older package fail the whole query.
      const hasColumn = (table: string, column: string): boolean =>
        (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
          name: string;
        }>).some((c) => c.name === column);
      const titleFr = (table: string): string =>
        hasColumn(table, 'title_fr') ? ', title_fr' : '';

      // Query entities
      const attractions = db
        .prepare(
          `SELECT drupal_id, title${titleFr('attractions')}, experience, latitude, longitude, min_age, min_size, min_size_unaccompanied FROM attractions`,
        )
        .all() as unknown as SqliteAttraction[];

      const restaurants = db
        .prepare(
          `SELECT drupal_id, title${titleFr('restaurants')}, meal_types, latitude, longitude, menu_url, mobile_url FROM restaurants`,
        )
        .all() as unknown as SqliteRestaurant[];

      const shows = db
        .prepare(
          `SELECT drupal_id, title${titleFr('shows')}, duration, latitude, longitude FROM shows`,
        )
        .all() as unknown as SqliteShow[];

      // Query calendar.
      //
      // From yesterday, not today: an event night that runs past midnight is
      // stored under the day it opened, so at 00:30 the session actually in
      // progress is on yesterday's row. Dropping it is what left the small
      // hours unable to tell a running event night from a finished day.
      // showBillAuthority reads the extra row; buildSchedules trims it back
      // off, so what gets published is unchanged.
      //
      // The date is the park's own: on a server running ahead of Paris,
      // formatDate(now) can already be tomorrow and take today's row with it.
      const now = new Date();
      const from = formatDate(addDays(now, -1), this.timezone);
      const calendarItems = db
        .prepare('SELECT day, type FROM calendar_items WHERE day >= ?')
        .all(from) as unknown as SqliteCalendarItem[];

      const labels = db
        .prepare(
          "SELECT key, value FROM labels WHERE key LIKE 'calendar.dateType.legend.%'",
        )
        .all() as unknown as SqliteLabel[];

      db.close();

      // Parse calendar labels into an hours map, plus the day types whose
      // legend positively states the park is shut.
      const {hoursMap, closedTypes} = this.parseCalendarLabels(labels);

      // Build calendar entries
      const {entries: calendar, closedDates} = this.buildCalendarEntries(
        calendarItems, hoursMap, closedTypes,
      );

      // Build POI list. Every localised database also carries a `title_fr`
      // column holding the original French name, so a single database is
      // enough to recover both names even if the other cultures are missing
      // from the package.
      const titlesFor = (row: {title: string; title_fr?: string | null}) => {
        const titles: Record<string, string> = {[culture]: row.title};
        if (row.title_fr) titles.fr ??= row.title_fr;
        return titles;
      };

      const poi: POIEntry[] = [
        ...attractions.map((a) => ({
          drupal_id: a.drupal_id,
          title: a.title,
          titles: titlesFor(a),
          latitude: a.latitude,
          longitude: a.longitude,
          min_size: a.min_size,
          min_size_unaccompanied: a.min_size_unaccompanied,
          _type: 'attraction' as const,
        })),
        ...restaurants.map((r) => ({
          drupal_id: r.drupal_id,
          title: r.title,
          titles: titlesFor(r),
          latitude: r.latitude,
          longitude: r.longitude,
          _type: 'restaurant' as const,
        })),
        ...shows.map((s) => ({
          drupal_id: s.drupal_id,
          title: s.title,
          titles: titlesFor(s),
          latitude: s.latitude,
          longitude: s.longitude,
          _type: 'show' as const,
        })),
      ];

      return {poi, calendar, closedDates};
    } finally {
      try {
        unlinkSync(tmpFile);
      } catch {
        // ignore cleanup errors
      }
    }
  }

  // ── Calendar parsing ─────────────────────────────────────────

  /**
   * Parse time strings like "9:30 p.m." or "10am" into hours/minutes.
   */
  private parseTimeString(str: string): ParsedHours | null {
    // Normalize a.m./p.m. → am/pm
    const normalized = str.replace(/([ap])\.m\.?/gi, '$1m');

    // Try HH:MM am/pm/h format
    let match = normalized.match(/(\d+):(\d+)\s*(?:am|pm|h|hr)/i);
    if (match) {
      let hour = parseInt(match[1], 10);
      const minute = parseInt(match[2], 10);
      if (/pm/i.test(normalized) && hour < 12) hour += 12;
      if (/am/i.test(normalized) && hour === 12) hour = 0;
      return {hour, minute};
    }

    // Try H am/pm/h format (no minutes)
    match = normalized.match(/(\d+)\s*(?:am|pm|h|hr)/i);
    if (match) {
      let hour = parseInt(match[1], 10);
      if (/pm/i.test(normalized) && hour < 12) hour += 12;
      if (/am/i.test(normalized) && hour === 12) hour = 0;
      return {hour, minute: 0};
    }

    return null;
  }

  /**
   * Read one legend text into the sessions it describes.
   *
   * Returns 'closed' when the text carries no clock time at all: that is the
   * park saying there is no session that day ("Theme Park closed", "Parc
   * fermé"). Returns an empty list when the text does carry a clock time but
   * we could not pair it into a range. That is a legend we failed to read,
   * which is a different thing and must never be published as a closure.
   *
   * Handles English ("10:00 a.m. to 6:00 p.m.", "7pm - 01am") and French
   * ("10h - 18h", "Parc ouvert de 10h à 19h") wordings.
   */
  private readLegend(text: string): TimeRange[] | 'closed' {
    const connector = '\\s*(?:-|–|to|à)\\s*';
    const postfix = '(?:am|pm|a\\.m|p\\.m|h|hr)\\.?';
    const withMinutes = `\\d+:\\d+\\s*${postfix}`;
    const withoutMinutes = `\\d+\\s*${postfix}`;

    // Built from the same tokens as the range patterns, so the two can never
    // disagree about what a time looks like.
    const anyTime = new RegExp(`(?:${withMinutes})|(?:${withoutMinutes})`, 'i');
    if (!anyTime.test(text)) return 'closed';

    const patterns = [
      new RegExp(`(${withMinutes})${connector}(${withMinutes})`, 'gi'),
      new RegExp(`(${withoutMinutes})${connector}(${withoutMinutes})`, 'gi'),
    ];

    for (const pattern of patterns) {
      const matches = [...text.matchAll(pattern)];
      if (matches.length === 0) continue;
      return matches
        .map((m) => ({
          start: this.parseTimeString(m[1].trim())!,
          end: this.parseTimeString(m[2].trim())!,
        }))
        .filter((r) => r.start && r.end);
    }

    return [];
  }

  /**
   * Parse calendar labels into a map of date type → time ranges.
   * Labels contain free-form text like:
   *   "10:00 a.m. to 6:00 p.m."
   *   "Daytime 9:00 a.m. - 6:00 p.m. and Evening 7:00 p.m. - 1:00 a.m."
   */
  private parseCalendarLabels(
    labels: SqliteLabel[],
  ): {hoursMap: Record<string, TimeRange[]>; closedTypes: Set<string>} {
    const hoursMap: Record<string, TimeRange[]> = {};
    const closedTypes = new Set<string>();

    for (const label of labels) {
      const key = label.key.replace('calendar.dateType.legend.', '');
      if (hoursMap[key]) continue;

      const read = this.readLegend(label.value);
      if (read === 'closed') {
        closedTypes.add(key);
      } else {
        hoursMap[key] = read;
      }
    }

    return {hoursMap, closedTypes};
  }

  /**
   * Resolve a calendar day type to its sessions.
   *
   * The package has carried two shapes in `calendar_items.type`. It used to be
   * a legend key ("H") looked up in the `calendar.dateType.legend.*` labels.
   * Since September 2026 it is a French sentence ("Parc ouvert de 10h à 19h",
   * "Parc fermé"), the same in every culture's database and matching no
   * legend label's key or value, so the sentence itself is the only source of
   * the day's hours.
   *
   * A legend key wins when one matches. Otherwise only text with a space in it
   * is read as a sentence: a bare code with no legend entry is the old shape
   * with a label missing, and it carries no clock time only because it carries
   * no words. Reading that as a closure would shut an open park.
   */
  private resolveDayType(
    type: string,
    hoursMap: Record<string, TimeRange[]>,
    closedTypes: Set<string>,
  ): TimeRange[] | 'closed' {
    if (Object.hasOwn(hoursMap, type)) return hoursMap[type];
    if (closedTypes.has(type)) return 'closed';
    if (!/\s/.test(type.trim())) return [];
    return this.readLegend(type);
  }

  /**
   * Build schedule entries from calendar items + parsed hours map.
   */
  private buildCalendarEntries(
    calendarItems: SqliteCalendarItem[],
    hoursMap: Record<string, TimeRange[]>,
    closedTypes: Set<string>,
  ): {entries: ScheduleEntry[]; closedDates: Set<string>} {
    const entries: ScheduleEntry[] = [];
    const closedDates = new Set<string>();
    const unreadable = new Map<string, number>();

    const resolved = new Map<string, TimeRange[] | 'closed'>();

    for (const item of calendarItems) {
      let dayType = resolved.get(item.type);
      if (dayType === undefined) {
        dayType = this.resolveDayType(item.type, hoursMap, closedTypes);
        resolved.set(item.type, dayType);
      }
      // SQLite day field may include time portion ("2026-04-04 00:00:00")
      const dateStr = item.day.split(' ')[0];

      // A day with no hours leaves the calendar either way, so its absence
      // cannot tell the caller whether the park said "closed" or whether we
      // failed to read what it said. Those two demand opposite behaviour — one
      // closes every show in the park, the other must publish nothing at all —
      // so the distinction is carried out rather than inferred from a gap.
      //
      // An empty range list is the same case by a quieter route: a legend that
      // matched a pattern but whose ranges all failed to parse leaves `[]`,
      // which is truthy and would otherwise sail past a `!hours` check.
      if (dayType === 'closed') {
        closedDates.add(dateStr);
        continue;
      }
      if (dayType.length === 0) {
        unreadable.set(item.type, (unreadable.get(item.type) ?? 0) + 1);
        continue;
      }

      for (const range of dayType) {
        if (!range.start || !range.end) continue;

        let openingType: ScheduleEntry['type'] = 'OPERATING';

        const openTime = `${String(range.start.hour).padStart(2, '0')}:${String(range.start.minute).padStart(2, '0')}`;
        const closeTime = `${String(range.end.hour).padStart(2, '0')}:${String(range.end.minute).padStart(2, '0')}`;

        let openingTime = constructDateTime(dateStr, openTime, this.timezone);
        let closingTime = constructDateTime(dateStr, closeTime, this.timezone);

        // If closing is before opening, it's past midnight — add a day
        if (closingTime <= openingTime) {
          const nextDay = new Date(
            new Date(dateStr + 'T12:00:00Z').getTime() + 86400000,
          );
          const nextDayStr = formatDate(nextDay);
          closingTime = constructDateTime(nextDayStr, closeTime, this.timezone);
          openingType = "TICKETED_EVENT"; // If park is open until next day, it's 99% probably a Halloween night
        }

        entries.push({
          date: dateStr,
          type: openingType,
          openingTime,
          closingTime,
        });
      }
    }

    // Loud on purpose. A day type we cannot read is how an operating day comes
    // to look exactly like a closed one, and the only thing worse than that
    // happening is it happening quietly.
    for (const [type, days] of unreadable) {
      console.warn(
        `[${this.constructor.name}] calendar day type '${type}' yielded no ` +
        `readable hours and does not read as closed — ${days} day(s) dropped. ` +
        `Shows on those days publish nothing rather than closing.`,
      );
    }

    return {entries, closedDates};
  }

  // ── Entity building ──────────────────────────────────────────

  async getDestinations(): Promise<Entity[]> {
    return [
      {
        id: 'parcasterix',
        name: 'Parc Asterix',
        entityType: 'DESTINATION',
        timezone: this.timezone,
        location: {latitude: 49.13675, longitude: 2.573816},
      } as Entity,
    ];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const {poi} = await this.getPOIData();

    const parkEntity: Entity = {
      id: 'parcasterixpark',
      name: 'Parc Asterix',
      entityType: 'PARK',
      parentId: 'parcasterix',
      destinationId: 'parcasterix',
      timezone: this.timezone,
      location: {latitude: 49.13675, longitude: 2.573816},
    } as Entity;

    const attractions = this.mapEntities(
      poi.filter((p) => p._type === 'attraction'),
      {
        idField: (item) => String(item.drupal_id),
        nameField: (item) => buildLocalisedName(item),
        entityType: 'ATTRACTION',
        parentIdField: () => 'parcasterixpark',
        destinationId: 'parcasterix',
        timezone: this.timezone,
        locationFields: {lat: 'latitude', lng: 'longitude'},
        filter: (item) => !!item.drupal_id,
        transform: (entity, item) => {
          const tags = [];
          if (item.min_size && item.min_size > 0) {
            tags.push(TagBuilder.minimumHeight(item.min_size, 'cm'));
          }
          if (
            item.min_size_unaccompanied &&
            item.min_size_unaccompanied > 0
          ) {
            // Unaccompanied minimum height stored as a second height tag
            tags.push(
              TagBuilder.minimumHeight(
                item.min_size_unaccompanied,
                'cm',
              ),
            );
          }
          if (tags.length > 0) {
            entity.tags = tags;
          }
          return entity;
        },
      },
    );

    const restaurants = this.mapEntities(
      poi.filter((p) => p._type === 'restaurant'),
      {
        idField: (item) => String(item.drupal_id),
        nameField: (item) => buildLocalisedName(item),
        entityType: 'RESTAURANT',
        parentIdField: () => 'parcasterixpark',
        destinationId: 'parcasterix',
        timezone: this.timezone,
        locationFields: {lat: 'latitude', lng: 'longitude'},
        filter: (item) => !!item.drupal_id,
      },
    );

    const shows = this.mapEntities(
      poi.filter((p) => p._type === "show"),
      {
        idField: (item) => String(item.drupal_id),
        nameField: (item) => buildLocalisedName(item),
        entityType: "SHOW",
        parentIdField: () => 'parcasterixpark',
        destinationId: 'parcasterix',
        timezone: this.timezone,
        locationFields: {lat: 'latitude', lng: 'longitude'},
        filter: (item) => !!item.drupal_id,
      },
    );

    return [parkEntity, ...attractions, ...restaurants, ...shows];
  }

  // ── Live data ────────────────────────────────────────────────

  protected async buildLiveData(): Promise<LiveData[]> {
    const {latencies, schedules} = await this.getPolling();

    // Only the dark-show pass below needs the POI list, and it is the one
    // thing here that is worth losing. The rest of this build wants nothing
    // from the offline package, and letting a 23MB ZIP download stand between
    // the bill and the wait times would put every attraction's live row behind
    // a fetch that can fail three separate ways. Degrade to publishing no
    // closures rather than publishing nothing.
    let poi: POIEntry[] = [];
    let calendar: ScheduleEntry[] = [];
    let closedDates: string[] = [];
    try {
      ({poi, calendar, closedDates} = await this.getPOIData());
    } catch (err) {
      console.warn(
        `[${this.constructor.name}] offline package unavailable, ` +
          `publishing live data without show closures: ${err}`,
      );
    }

    const liveWaitTimes = latencies.map((entry) => {
      const ld: LiveData = {
        id: String(entry.drupalId),
        status: 'OPERATING',
      } as LiveData;

      if (!entry.isOpen) {
        ld.status = 'CLOSED';
      } else {
        ld.queue = {
          STANDBY: {waitTime: undefined},
        };

        if (entry.latency !== null) {
          const latency =
            typeof entry.latency === 'number'
              ? entry.latency
              : typeof entry.latency === 'string' &&
                  /^\d+$/.test(entry.latency)
                ? parseInt(entry.latency, 10)
                : null;

          if (latency !== null) {
            ld.queue!.STANDBY = {waitTime: latency};
          } else {
            // Unknown latency format — treat as closed
            ld.status = 'CLOSED';
          }
        }
      }

      return ld;
    });
    await this.addQsmartPrices(liveWaitTimes);

    const liveShowtimes = schedules.map((entry) => {
      const ld: LiveData = {
        id: String(entry.drupalId),
        status: 'OPERATING',
      } as LiveData;
      const todayStr = formatDate(new Date(), this.timezone);
      const tomorrow = new Date(
        new Date(`${todayStr}T12:00:00Z`).getTime() + 86400000,
      );
      const tomorrowStr = formatDate(tomorrow, this.timezone);

      const showtimes: LiveTimeSlot[] = (entry.times ?? [])
        .map((time): LiveTimeSlot | null => {
          if (time.at) {
            let dayStr = todayStr;
            const hour = parseInt(time.at.split(':')[0], 10);
            // If showtime is before 06:00, it belongs to the next calendar day
            if (Number.isFinite(hour) && hour < 6) {
              dayStr = tomorrowStr;
            }

            const t = constructDateTime(dayStr, time.at, this.timezone);
            return {
              type: 'Performance Time',
              startTime: t,
              endTime: t,
            };
          }

          if (time.startAt && time.endAt) {
            const startHour = parseInt(time.startAt.split(':')[0], 10);
            const startDayStr =
              Number.isFinite(startHour) && startHour < 6 ? tomorrowStr : todayStr;
            const endDayStr =
              time.startAt.localeCompare(time.endAt) >= 0 ? tomorrowStr : startDayStr;

            return {
              type: 'Performance Time',
              startTime: constructDateTime(startDayStr, time.startAt, this.timezone),
              endTime: constructDateTime(endDayStr, time.endAt, this.timezone),
            };
          }

          return null;
        })
        .filter((slot): slot is LiveTimeSlot => slot !== null);

      if (showtimes.length === 0) {
        ld.status = 'CLOSED';
      } else {
        ld.showtimes = showtimes;
      }

      return ld;
    });

    // The two bills have never yet named the same id, and if they ever do the
    // build must still carry one row for it rather than two that contradict
    // each other and leave array order to decide. `paxLatencies` is a direct
    // observation of whether the thing is open, so its status wins; the
    // performances are additional information, so they are carried across
    // rather than dropped.
    const waitTimeById = new Map(liveWaitTimes.map((entry) => [entry.id, entry]));
    const showtimeRows = liveShowtimes.filter((entry) => {
      const observation = waitTimeById.get(entry.id);
      if (!observation) return true;
      if (entry.showtimes) observation.showtimes = entry.showtimes;
      return false;
    });

    // `paxSchedules` is a same-day bill: one entry per show performing today,
    // nothing at all for the rest. A show that is dark therefore produces no
    // row, and because a downstream store only upserts the wiki went on serving
    // the times of whichever day it last performed, still reading OPERATING —
    // three shows were 11 days stale when a user reported it.
    //
    // Absence needs no window to interpret. A bill that names every
    // performance today, and does not name this show, says it has none today,
    // which is what CLOSED says. What absence cannot do is speak for a bill
    // that failed to arrive, so it is only read as darkness when the feed is
    // corroborated and the day it describes is unambiguous — the two guards
    // below.
    const scheduled = new Set(schedules.map((entry) => String(entry.drupalId)));
    // A show has never yet appeared in both bills, but if one ever did, the
    // observation would have to win over the inference: without this the build
    // carries an OPERATING row and a CLOSED row for the one id, and which of
    // them lands is nothing better than array order.
    const observed = new Set(latencies.map((entry) => String(entry.drupalId)));
    const attractions = poi.filter((item) => item._type === 'attraction').length;

    // `paxLatencies` shrinks with the season rather than listing everything
    // year-round: on 2026-09-10 it went 50 -> 42 in one step as the Halloween
    // and Christmas attractions left, and a deep-off-season capture from
    // 2026-03-30, five days before opening, still carried 44 of them. So it
    // thins, it does not empty, and a *short* bill is still a broken poll
    // rather than a shut park.
    //
    // Counting it against the package's own attraction total is what makes
    // that safe, because both lists move together — the same day the bill went
    // to 42, the package went to 41. An absolute floor would have tripped on
    // an ordinary seasonal transition. The fraction also catches the partial
    // regeneration an emptiness check misses: a bill of one attraction out of
    // fifty would otherwise close every show in the park.
    const corroborated = attractions > 0
      && latencies.length >= attractions * MIN_ATTRACTION_BILL_FRACTION;

    // Whether the bill is about today at all, and what to publish when it is
    // not. See showBillAuthority.
    const authority = showBillAuthority(
      new Date(),
      this.timezone,
      calendar,
      new Set(closedDates),
    );

    const showIds = poi
      .filter((item) => item._type === 'show' && !!item.drupal_id)
      .map((item) => String(item.drupal_id));

    // Every show id this build knows of that the attraction bill does not
    // itself observe, closed. Used when the calendar, not the bill, settles
    // that nothing is performing.
    const closeEveryShow = (): LiveData[] =>
      [...new Set([...showIds, ...scheduled])]
        .filter((id) => !observed.has(id))
        .map((id) => ({id, status: 'CLOSED'}) as LiveData);

    // A few attractions report `isOpen: true` with no latency on every poll,
    // whether the park is open or not: the play areas (Getafix Play Area,
    // Little Oaks Play Area, The Golden Boar Playground, The Asterix
    // Adventure). On 2026-11-11, an attested closed day in the off-season, they
    // were the only four of 36 that said open. Published as they come, they
    // read OPERATING all winter and every night.
    //
    // A ride with a measured wait is a real observation and is left alone:
    // rides do run on closed days for private events, and that is published
    // truthfully. An open flag with no wait behind it carries no such evidence,
    // so once the calendar says nothing is in session it is CLOSED.
    const unmeasuredOpen = new Set(
      latencies
        .filter((entry) => entry.isOpen && entry.latency === null)
        .map((entry) => String(entry.drupalId)),
    );
    const closeUnmeasuredOpen = (rows: LiveData[]): LiveData[] =>
      rows.map((row) =>
        unmeasuredOpen.has(row.id) && row.status === 'OPERATING'
          ? ({id: row.id, status: 'CLOSED'} as LiveData)
          : row,
      );

    // Outside today's hours, before opening or after the last close. The bill
    // is not about now: before opening it is the last open day's, after
    // closing the feed serves a default programme. So neither its performances
    // nor its silences are published. What the calendar does settle is that
    // the park is shut, so no show is performing, and every show is CLOSED.
    //
    // Leaving the shows out instead, as this once did, made them vanish from
    // the build every evening from close to local midnight and every operating
    // morning until opening: 2026-11-08, 23 of 67 rows gone 19:01 to 23:58
    // local. A store that reads a missing row as a removal, or keeps serving
    // the last row it had, gets that stretch wrong either way.
    if (authority === 'stale') {
      return [...closeUnmeasuredOpen(liveWaitTimes), ...closeEveryShow()];
    }

    if (!corroborated || authority === 'unknown') {
      return [...liveWaitTimes, ...showtimeRows];
    }

    // The park is not operating today, so nothing on the bill is about today
    // either. Publishing its performances would re-date the last open day's
    // programme onto a day the park is shut, which is how a closed day ends up
    // looking busier than an open one. The bill's own ids are closed alongside
    // the package's, so an id the package has never carried is not left
    // advertising a performance that cannot happen.
    if (authority === 'all-dark') {
      return [...closeUnmeasuredOpen(liveWaitTimes), ...closeEveryShow()];
    }

    const darkShows: LiveData[] = showIds
      .filter((id) => !scheduled.has(id) && !observed.has(id))
      .map((id) => ({id, status: 'CLOSED'}) as LiveData);

    return [...liveWaitTimes, ...showtimeRows, ...darkShows];
  }

  // ── Schedules ────────────────────────────────────────────────

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const {calendar} = await this.getPOIData();

    if (!calendar || calendar.length === 0) {
      return [];
    }

    // getPOIData reaches back one day so showBillAuthority can see an event
    // night still running past midnight. That extra day is not ours to
    // publish: yesterday's hours are not a forecast.
    const today = formatDate(new Date(), this.timezone);
    const upcoming = calendar.filter((entry) => entry.date >= today);

    return [
      {
        id: 'parcasterixpark',
        schedule: await this.addQsmartPasses(upcoming.map((entry) => ({
          date: entry.date,
          type: entry.type,
          openingTime: entry.openingTime,
          closingTime: entry.closingTime,
        }))),
      } as EntitySchedule,
    ];
  }
}
