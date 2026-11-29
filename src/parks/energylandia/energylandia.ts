/**
 * Energylandia — Zator, Poland
 *
 * Three unrelated backends, one park:
 *
 *  - Entities and schedules live in the park's Firebase project (Firestore),
 *    read over the REST API. The app authenticates anonymously, so we do the
 *    same: there are no credentials to hold, just the public web API key.
 *  - Wait times come from a separate, standalone host that is not part of
 *    Firebase at all. It serves a flat JSON array with Polish field names and
 *    is joined back onto Firestore attractions by `queueTimeId`.
 *  - Showtimes come from a `shows` collection of their own, keyed by weekday
 *    rather than by date, so they are a recurring pattern that has to be read
 *    against the operating calendar rather than published as-is.
 *  - Geo coordinates come from Proximiio, the mapping vendor behind the app's
 *    park map. Firestore carries no lat/lng at all — only a `proximiioId`
 *    pointing into Proximiio's feature set.
 *
 * @module energylandia
 */

import {Destination, type DestinationConstructor} from '../../destination.js';
import {cache, CacheLib} from '../../cache.js';
import {http, type HTTPObj} from '../../http.js';
import {bypassHttpCache} from '../../httpCacheBypass.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import type {Entity, LiveData, EntitySchedule, LocalisedString, LiveTimeSlot} from '@themeparks/typelib';
import {constructDateTime, addMinutes, formatInTimezone} from '../../datetime.js';

const TOKEN_CACHE_KEY = 'energylandia:idToken';
/**
 * Where the long-lived Firebase refresh token lives. Kept apart from the id
 * token so a 401 can drop the short-lived credential without discarding the
 * identity and forcing a brand new anonymous account to be minted.
 */
const REFRESH_TOKEN_CACHE_KEY = 'energylandia:refreshToken';
/** Firebase refresh tokens do not expire on a schedule; renew monthly. */
const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
/**
 * When each Christmas-market stall feature id was last seen in a successful
 * read, as `{featureId: epochMs}`. Kept so a Proximiio outage, or a read that
 * comes back short, does not republish stalls as attractions and then delete
 * them again. Registered as persistent state in `cacheKeys.ts`, so a routine
 * cache flush does not discard it.
 */
export const MARKET_STALLS_LAST_GOOD_KEY = 'energylandia:marketStalls:lastGood';
/** How long a stall id stays recognised after it was last seen. */
const MARKET_STALLS_LAST_GOOD_TTL_SECONDS = 60 * 60 * 24 * 30;
/** Set briefly after a failed stall read, so the live poll does not retry every call. */
const MARKET_STALLS_FAILED_KEY = 'energylandia:marketStalls:failed';
const MARKET_STALLS_RETRY_SECONDS = 60 * 5;
/**
 * Set when an empty stall answer re-reads the feature pages past the HTTP
 * cache, so a first run without a market does not do it on every five-minute
 * recompute. Ordinary cache state, deliberately not persistent.
 */
export const MARKET_STALLS_BYPASS_KEY = 'energylandia:marketStalls:bypassedAt';
const MARKET_STALLS_BYPASS_SECONDS = 60 * 60;
/** How long a stall list is trusted once read. */
const MARKET_STALLS_TTL_SECONDS = 60 * 60 * 12;
/** The CMS's placeholder `number` on documents nobody has numbered yet. */
const PLACEHOLDER_NUMBER = '1000';
const DESTINATION_ID = 'energylandia';
const PARK_ID = 'energylandia-park';

/**
 * Upper bound for a believable wait time, matching the existing bound in
 * `gentingskyworlds.ts`. This is a sanity guard against a garbage value, NOT a
 * plausibility filter: the feed genuinely publishes odd-but-real numbers (one
 * ride has been observed reporting 310, which the official app displays
 * verbatim as "310 min"), and silently suppressing those would misreport the
 * park while also hiding a real multi-hour queue on a busy day.
 */
const MAX_PLAUSIBLE_WAIT_MINUTES = 600;

/**
 * Coordinates for attractions whose `proximiioId` in Firestore points at a
 * feature that no longer exists.
 *
 * These three rides ARE mapped in Proximiio — the features were recreated with
 * new ids and the CMS was never repointed, so the stored id resolves to
 * nothing. The values below are the real published positions, read from those
 * live Proximiio features by title, not estimated or interpolated.
 *
 * Keyed by Firestore document id, which is stable and opaque, rather than by
 * name (which carries a catalogue number the park re-sequences) or by the
 * stale proximiioId (which is the broken thing).
 *
 * This is a fallback, consulted only when the Proximiio lookup misses, so it
 * disappears on its own the moment the park repoints the CMS. Revisit if it
 * ever grows past a handful of entries — a long list would mean the CMS
 * references have rotted generally and the join needs rethinking, not more
 * hardcoding.
 */
export const FALLBACK_LOCATIONS: Record<string, LatLng> = {
  // 220. Mini Track’ Tour Ride
  JqDuKAgRzSP54oRShbuv: {latitude: 49.999318, longitude: 19.402042},
  // 219. Candy Critters
  Z3eRroYWJQBqbiiyWwW7: {latitude: 49.999518, longitude: 19.402044},
  // 217. Candy Carousel
  rg9yNdn5nN3ziBBEWiIt: {latitude: 49.999481, longitude: 19.402669},
};

// ============================================================================
// Firestore REST value types
// ============================================================================

type FsValue = {
  stringValue?: string;
  integerValue?: string;
  doubleValue?: number;
  booleanValue?: boolean;
  nullValue?: null;
  arrayValue?: {values?: FsValue[]};
  mapValue?: {fields?: Record<string, FsValue>};
  timestampValue?: string;
};

type FsDoc = {
  name: string;
  fields?: Record<string, FsValue>;
};

/** One row of the standalone wait-time feed. Field names are Polish. */
type EnergylandiaWaitRow = {
  /** Queue counter id — joins to a Firestore attraction's `queueTimeId`. */
  ID_ATRAKCJI?: number | string;
  /** Operator-facing label, e.g. "141 PEPSI HYPERION". Not guest-facing. */
  ATRAKCJA?: string;
  /** Wait in whole minutes. */
  CZAS_OCZEKIWANIA?: number | string;
};

/** One entry of the `calendar/periods` document. */
type CalendarPeriod = {
  openFrom?: string;
  openTo?: string;
  days: string[];
};

/**
 * One performance in a show's weekly timetable.
 *
 * `venueId` is the Firestore id of the attraction the show plays at, and is
 * genuinely optional: 63 of 259 published slots omit the field entirely. Those
 * are not broken references — each still names its venue in a `place` string —
 * so a missing `venueId` means "not linked", never "no venue". `place` itself is
 * deliberately NOT carried here: nothing can be done with a venue's name that is
 * not already done with its id, and parsing it on every slot of every poll to
 * leave it unread is dead weight.
 */
type ShowSlot = {
  /** `HH:mm`, park-local. */
  time: string;
  venueId?: string;
  /**
   * `HH:mm`, park-local, when the slot states its own end. Only agenda slots
   * carry it; the weekday timetable keeps using the show's `duration`.
   */
  timeEnd?: string;
};

/**
 * `LiveTimeSlot.type` for a performance.
 *
 * `LiveTimeSlot.type` is a free-form string in typelib and reaches the public
 * API verbatim, so the spelling is an interop detail rather than cosmetics: a
 * consumer filtering on one form silently skips parks using the other. This is
 * the form eight of the ten parks in this repo already emit.
 */
const SHOWTIME_TYPE = 'Performance Time';

/** Weekday keys exactly as the CMS spells them in a `timetable` map. */
export const WEEKDAYS = [
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
] as const;

export type Weekday = typeof WEEKDAYS[number];

/** A GeoJSON feature from Proximiio's `/geo/features` collection. */
type ProximiioFeature = {
  /** `"<organizationId>:<featureId>"` — matches Firestore's `proximiioId` verbatim. */
  id?: string;
  geometry?: {type?: string; coordinates?: unknown};
  /** Free-form per-feature data; `metadata` is filled by the park's imports. */
  properties?: {metadata?: Record<string, unknown>};
};

export type LatLng = {latitude: number; longitude: number};

// ============================================================================
// Pure helpers (exported so they are testable without a live backend)
// ============================================================================

export function fsString(v?: FsValue): string | undefined {
  return v?.stringValue;
}

export function fsBool(v?: FsValue): boolean | undefined {
  return v?.booleanValue;
}

/**
 * Read an identifier that Firestore may hold as either a string or an integer.
 *
 * `queueTimeId` is genuinely both in this collection — 39 attractions store it
 * as `integerValue` and 50 as `stringValue`, of which 47 are the empty string.
 * Reading only `stringValue` silently drops every numeric one, which are
 * precisely the attractions that carry a live queue counter, and the result
 * looks like a working park with almost no wait times rather than like a bug.
 *
 * The empty string is treated as absent, never coerced: `Number('')` is 0 and
 * would collide with the real counter id 0.
 */
export function fsId(v?: FsValue): string | undefined {
  if (v?.stringValue !== undefined) {
    const s = v.stringValue.trim();
    return s === '' ? undefined : s;
  }
  if (v?.integerValue !== undefined) {
    const s = String(v.integerValue).trim();
    return s === '' ? undefined : s;
  }
  if (v?.doubleValue !== undefined && Number.isFinite(v.doubleValue)) {
    return String(v.doubleValue);
  }
  return undefined;
}

/**
 * Decode a Firestore string map (`{PL: {stringValue}, EN: {…}}`) into a
 * LocalisedString.
 *
 * Energylandia keys languages in uppercase (PL, EN, DE, …) but
 * `getLocalizedString()` matches lowercase ISO codes, so keys are lowered here
 * — without this every lookup misses and falls through to whichever entry
 * happens to be first.
 */
export function fsLocalised(v?: FsValue): LocalisedString | undefined {
  const fields = v?.mapValue?.fields;
  if (!fields) return undefined;
  const out: Record<string, string> = {};
  for (const [lang, val] of Object.entries(fields)) {
    const s = val?.stringValue;
    if (typeof s === 'string' && s.trim()) out[lang.toLowerCase()] = s;
  }
  return Object.keys(out).length ? (out as LocalisedString) : undefined;
}

/**
 * Strip the park's leading catalogue number from a display name
 * ("35. Formuła Autodrom" → "Formuła Autodrom").
 *
 * The number is an internal ordering artifact that is already carried
 * separately in the document's `number` field, so keeping it in the name would
 * duplicate data and read badly downstream. Only a leading `<digits>.` is
 * removed, so a name that legitimately starts with a number and no dot (for
 * example a themed ride name) is left untouched.
 */
export function stripCatalogueNumber(name: string): string {
  return name.replace(/^\s*\d+\.\s*/, '').trim();
}

/**
 * Normalise a raw wait value into minutes, or undefined when it cannot be
 * trusted.
 *
 * `Number('')` is 0, so an empty string must be rejected before coercion or an
 * unreported wait becomes a fake walk-on — the coercion trap this repo bans
 * `isNaN()` over.
 */
export function parseWaitMinutes(raw: unknown): number | undefined {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    // Trim before the emptiness test: the feed pads values, and Number(' ')
    // is 0 just as Number('') is, so an unpadded check lets whitespace become
    // a fabricated zero-minute walk-on.
    const t = raw.trim();
    if (t === '') return undefined;
    n = Number(t);
  } else {
    // Booleans, arrays and objects all coerce through Number() to something
    // finite (Number(false) and Number([]) are both 0), so reject by type
    // rather than letting them reach the range check.
    return undefined;
  }
  if (!Number.isFinite(n)) return undefined;
  // Wait times are whole minutes; a fraction means the feed changed shape.
  if (!Number.isInteger(n)) return undefined;
  if (n < 0 || n >= MAX_PLAUSIBLE_WAIT_MINUTES) return undefined;
  return n;
}

/**
 * Flatten `calendar/periods` into a date → hours map.
 *
 * Verified against the live document: across 242 dated days no date appears in
 * more than one period, so no precedence rule is needed and a later period
 * overwriting an earlier one is not a real case. Periods carrying no days are
 * unused CMS placeholders and are skipped, as are `00:00`–`00:00` entries,
 * which mark a closed period rather than a midnight-to-midnight opening.
 */
export function buildScheduleIndex(periods: CalendarPeriod[]): Map<string, {open: string; close: string}> {
  const index = new Map<string, {open: string; close: string}>();
  for (const period of periods) {
    const open = period.openFrom;
    const close = period.openTo;
    if (!open || !close) continue;
    if (open === '00:00' && close === '00:00') continue;
    for (const day of period.days || []) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) index.set(day, {open, close});
    }
  }
  return index;
}

/**
 * Index Proximiio features by id, keeping only those that resolve to a single
 * point.
 *
 * The collection is mostly not attractions: of 1036 features, 625 are
 * LineStrings (the walking-path network used for wayfinding) and 3 are
 * Polygons. Only Point features carry a usable position, and a LineString's
 * `coordinates` is an array of pairs — reading `coordinates[0]`/`[1]` off one
 * would yield an array where a number is expected and silently produce a
 * garbage location rather than an error.
 *
 * GeoJSON orders coordinates `[longitude, latitude]`, which is the reverse of
 * how they are consumed downstream. Getting this backwards puts the park in
 * the Indian Ocean, so the mapping is explicit here rather than positional at
 * the call site.
 */
export function buildLocationIndex(features: ProximiioFeature[]): Map<string, LatLng> {
  const index = new Map<string, LatLng>();
  for (const feature of features) {
    if (!feature?.id) continue;
    if (feature.geometry?.type !== 'Point') continue;
    const coords = feature.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const [longitude, latitude] = coords;
    if (typeof latitude !== 'number' || typeof longitude !== 'number') continue;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
    // Reject the null-island placeholder and out-of-range values outright;
    // an exactly-zero pair is far more likely to be missing data than a real
    // position, and this park is nowhere near it.
    if (latitude === 0 && longitude === 0) continue;
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) continue;
    index.set(feature.id, {latitude, longitude});
  }
  return index;
}

/**
 * Park-local `YYYY-MM-DD` and `HH:mm` for an instant, used to decide whether
 * the park is currently within its published operating window.
 */
export function parkLocalDateTime(now: Date, timezone: string): {date: string; time: string} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  // Intl renders midnight as "24" in some ICU versions; normalise so string
  // comparison against an "HH:mm" window stays correct.
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
  };
}

/**
 * The park-local weekday for an instant, as the CMS spells it.
 *
 * Separate from `parkLocalDateTime` rather than folded into it: that function's
 * exact `{date, time}` shape is asserted by its tests, and a show timetable is
 * keyed by weekday alone. Derived from the same timezone rather than from
 * `Date.getDay()`, which would read the host's day and put the park on
 * the wrong timetable for the hours either side of local midnight.
 */
export function parkLocalWeekday(now: Date, timezone: string): Weekday {
  const name = new Intl.DateTimeFormat('en-US', {timeZone: timezone, weekday: 'long'})
    .format(now)
    .toLowerCase();
  // en-US 'long' weekdays are exactly the CMS's keys; assert rather than assume,
  // so an ICU change surfaces here instead of silently emptying every timetable.
  if (!(WEEKDAYS as readonly string[]).includes(name)) {
    throw new Error(`Unrecognised weekday '${name}' for timezone ${timezone}`);
  }
  return name as Weekday;
}

/**
 * Read one weekday's performances out of a show's `timetable` map.
 *
 * Slots are sorted by time, because the CMS stores them in entry order and that
 * is not chronological: two live shows have unsorted day-lists, one running
 * `16:30, 13:30` and another `17:00, 18:00, 19:00, 11:30`. This is presentation
 * only — `showStatusFromShowtimes` scans every slot, so status does not depend
 * on the order — but the published `showtimes` array is read in the order it is
 * given and a jumbled day reads as broken.
 *
 * A slot's own `active` flag is honoured, not just the show document's. The two
 * fields share a name at different levels, and today no slot sets it to false —
 * 186 omit it and 73 set it true — so this changes nothing yet. It means the
 * first performance the park switches off is not published anyway.
 *
 * A slot with no usable `HH:mm` is dropped rather than repaired: every one of
 * the 259 published slots parses today, so a malformed time means the shape
 * changed and guessing at it would publish a performance that does not happen.
 *
 * The time is range-checked, not merely shape-checked. `\d{2}:\d{2}` accepts
 * "25:99", which `constructDateTime` would then resolve by rolling over into
 * the following day — publishing a performance at an hour the park never
 * stated, on a date it was never scheduled.
 */
export function parseShowSlots(timetable: FsValue | undefined, weekday: Weekday): ShowSlot[] {
  const values = timetable?.mapValue?.fields?.[weekday]?.arrayValue?.values || [];
  const slots: ShowSlot[] = [];
  for (const entry of values) {
    const f = entry?.mapValue?.fields || {};
    // Absent means published; only an explicit false suppresses a performance.
    if (fsBool(f.active) === false) continue;
    const time = fsString(f.time)?.trim();
    if (!time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) continue;
    slots.push({
      time,
      // fsId, not fsString: this CMS stores the same identifier as both
      // integerValue and stringValue, and reading only one shape is exactly how
      // wait times once published for 3 rides instead of 42.
      venueId: fsId(f.attractionId),
    });
  }
  return slots.sort((a, b) => a.time.localeCompare(b.time));
}

const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * The key a show's `agenda` uses for a park-local `YYYY-MM-DD` date.
 *
 * Winter shows carry their performances in a date-keyed `agenda` map rather
 * than the weekday `timetable`. Its keys are `DDMMYYYY`, zero-padded
 * ("28112026" is 28 November 2026), and the 28 keys published for the 2026/27
 * winter are exactly the 28 winter days in the operating calendar. Built by slicing the park-local
 * date string, never from a `Date`, so the server's own timezone cannot shift
 * the key onto the wrong day.
 */
export function agendaDateKey(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day}${month}${year}`;
}

/**
 * Does this show have an `agenda`? True when any date in it lists at least
 * one slot.
 *
 * When it does, the agenda is the show's whole schedule and replaces the
 * weekday `timetable`: a date missing from the agenda has no performances even
 * if the timetable has slots for that weekday. One winter show carries both
 * today, with the same 12:30 slot in each. `agendaSchedule` adds the two
 * guards that decide whether the agenda is actually used.
 */
export function hasAgendaEntries(agenda: FsValue | undefined): boolean {
  const days = agenda?.mapValue?.fields;
  if (!days) return false;
  return Object.values(days).some((day) => (day?.arrayValue?.values?.length ?? 0) > 0);
}

/**
 * The agenda slots for one park-local date, sorted by start.
 *
 * A slot is `{time, active, place, timeEnd?}`: `time` and `timeEnd` are
 * park-local `HH:mm`, `place` is a localised free-text venue name and there is
 * no venue id. Slots follow the timetable rules: an explicit `active: false`
 * is dropped and an unusable `time` is skipped, not repaired. A `timeEnd` is
 * kept only when it is a valid time later than the start. No published slot
 * ends at or before its start and the park closes at 18:30, so such a value is
 * far likelier a typo than a performance past midnight, and the show's
 * `duration` is used instead.
 */
export function parseAgendaSlots(agenda: FsValue | undefined, date: string): ShowSlot[] {
  const values = agenda?.mapValue?.fields?.[agendaDateKey(date)]?.arrayValue?.values || [];
  const slots: ShowSlot[] = [];
  for (const entry of values) {
    const f = entry?.mapValue?.fields || {};
    if (fsBool(f.active) === false) continue;
    const time = fsString(f.time)?.trim();
    if (!time || !CLOCK_TIME.test(time)) continue;
    const end = fsString(f.timeEnd)?.trim();
    slots.push({time, timeEnd: end && CLOCK_TIME.test(end) && end > time ? end : undefined});
  }
  return slots.sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * The park-local `YYYY-MM-DD` an agenda key names, or undefined when the key is
 * not a real date in the `DDMMYYYY` form.
 */
export function agendaKeyToDate(key: string): string | undefined {
  const m = /^(\d{2})(\d{2})(\d{4})$/.exec(key);
  if (!m) return undefined;
  const [, day, month, year] = m;
  const t = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const back = new Date(t);
  if (back.getUTCDate() !== Number(day) || back.getUTCMonth() !== Number(month) - 1) return undefined;
  return `${year}-${month}-${day}`;
}

/** How far a show's agenda may lie from a date and still be its schedule. */
const AGENDA_HORIZON_DAYS = 60;

/**
 * Which field schedules a show on one park-local date.
 *
 * - `'timetable'`: the show has no agenda entries, or none of its dated
 *   entries lies within 60 days of the date. Without the horizon, last
 *   winter's agenda, left in place, would override a summer timetable and
 *   publish every summer day as having no performances. Inside it, a date past
 *   the last agenda entry still reads the agenda and has no performances, so a
 *   winter show lingering into February goes CLOSED rather than falling back.
 * - `'unreadable'`: the agenda has entries but no key is a `DDMMYYYY` date,
 *   so the key format has changed. The timetable is used, and the caller
 *   reports it, rather than publishing every agenda show as having no
 *   performances without a word.
 * - `'agenda'`: otherwise.
 */
export function agendaSchedule(agenda: FsValue | undefined, date: string): 'agenda' | 'timetable' | 'unreadable' {
  if (!hasAgendaEntries(agenda)) return 'timetable';
  const target = Date.parse(`${date}T00:00:00Z`);
  let readable = false;
  for (const [key, day] of Object.entries(agenda?.mapValue?.fields || {})) {
    if ((day?.arrayValue?.values?.length ?? 0) === 0) continue;
    const keyDate = agendaKeyToDate(key);
    if (!keyDate) continue;
    readable = true;
    const days = Math.abs(Date.parse(`${keyDate}T00:00:00Z`) - target) / 86_400_000;
    if (days <= AGENDA_HORIZON_DAYS) return 'agenda';
  }
  return readable ? 'timetable' : 'unreadable';
}

/**
 * A show's performances on one park-local date: the agenda entry for the date
 * when the show schedules by agenda, otherwise the timetable entry for the
 * weekday. See `agendaSchedule` for when the agenda applies.
 */
export function showSlotsForDate(
  doc: FsDoc,
  date: string,
  weekday: Weekday,
  onUnreadableAgenda?: () => void,
): ShowSlot[] {
  const agenda = doc.fields?.agenda;
  const source = agendaSchedule(agenda, date);
  if (source === 'unreadable') onUnreadableAgenda?.();
  return source === 'agenda'
    ? parseAgendaSlots(agenda, date)
    : parseShowSlots(doc.fields?.timetable, weekday);
}

/** The Polish text of a localised CMS string map, trimmed, or ''. */
function polishText(v: FsValue | undefined): string {
  const localised = fsLocalised(v) as Record<string, string> | undefined;
  return localised?.pl?.trim() ?? '';
}

/**
 * The attraction document an agenda show plays at, or undefined.
 *
 * Agenda slots name their venue only in free text, such as "168. Ice
 * Factory". The leading number is the venue's catalogue `number`, and the
 * whole string is its Polish name. In the 2026/27 winter agenda, each of the
 * five numbered places matches exactly one active attraction document on both.
 * `number` alone is not unique (1000 is a placeholder on 50 documents, and 1, 2
 * and 239 are shared), so both must match, in the Polish name, which is the
 * locale that keeps the number on every place. A place with no number
 * ("Formula Zone", "Courtyard") links to nothing.
 *
 * Every slot across the agenda must resolve to the same document. A show
 * that also plays at an unlinked place gets no venue, rather than being pinned
 * to whichever of its places happens to be numbered.
 */
export function resolveAgendaVenueId(agenda: FsValue | undefined, attractions: FsDoc[]): string | undefined {
  const places = new Set<string>();
  for (const day of Object.values(agenda?.mapValue?.fields || {})) {
    for (const entry of day?.arrayValue?.values || []) {
      const f = entry?.mapValue?.fields || {};
      if (fsBool(f.active) === false) continue;
      places.add(polishText(f.place));
    }
  }
  if (places.size !== 1) return undefined;
  const place = [...places][0];
  const number = /^(\d+)\.\s/.exec(place)?.[1];
  if (!number || number === PLACEHOLDER_NUMBER) return undefined;
  const matches = attractions.filter((d) =>
    fsBool(d.fields?.active) === true
    && fsId(d.fields?.number) === number
    && polishText(d.fields?.name) === place);
  return matches.length === 1 ? firestoreDocId(matches[0]) : undefined;
}

/**
 * A show's stated running time in minutes, or undefined when it is unusable.
 *
 * The CMS holds this as a string ("15", "20", "120"). Rejected outright rather
 * than coerced when empty, because `Number('')` is 0 and a zero-length
 * performance would collapse every end time onto its start.
 */
export function parseDurationMinutes(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (t === '') return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return undefined;
  // A show running over 12 hours is a data error, not a show.
  if (n <= 0 || n > 12 * 60) return undefined;
  return n;
}

/**
 * Turn one weekday's slots into showtimes for a specific date.
 *
 * A slot's end is its own `timeEnd` when it carries one. Only agenda slots do:
 * `parseAgendaSlots` keeps a valid `timeEnd`, while `parseShowSlots`
 * deliberately ignores the field, so weekday-timetable ends are unchanged.
 * Otherwise the end is derived from the show's own stated `duration`. That is
 * the park's own number, not an assumption about how long a show runs; when it
 * is missing or unusable the end time is left null rather than invented.
 *
 * The end is formatted straight from the shifted instant with
 * `formatInTimezone`, which yields the same `YYYY-MM-DDTHH:mm:ss±HH:mm` shape as
 * `constructDateTime` without going back through a wall clock. Two earlier
 * approaches were wrong:
 *
 *  - `.toISOString()` is correct to the instant but writes it as UTC, so one
 *    showtime carried `…T12:45:00+02:00` alongside `…T11:00:00.000Z`.
 *  - Round-tripping the end through park-local `YYYY-MM-DD` + `HH:mm` and
 *    re-resolving it discards the offset, and on the autumn DST fold that wall
 *    clock is ambiguous: `constructDateTime` picks the post-transition
 *    occurrence, turning a 20 minute show starting 01:50 into an 80 minute one.
 *
 * Formatting the instant directly cannot re-resolve anything, and still puts a
 * performance running past midnight on the next date.
 */
export function buildShowtimes(
  slots: ShowSlot[],
  date: string,
  timezone: string,
  durationMinutes?: number,
): LiveTimeSlot[] {
  return slots.map((slot) => {
    const startTime = constructDateTime(date, slot.time, timezone);
    const endTime = slot.timeEnd
      ? constructDateTime(date, slot.timeEnd, timezone)
      : durationMinutes === undefined
        ? null
        : formatInTimezone(addMinutes(new Date(startTime), durationMinutes), timezone, 'iso');
    return {type: SHOWTIME_TYPE, startTime, endTime};
  });
}

/**
 * A show is OPERATING while it still has a performance to come or one running,
 * and CLOSED once the day's last has finished.
 *
 * Reporting a show OPERATING all day would keep the evening's final parade
 * listed as running at closing time. A slot with no end time falls back to its
 * start, so a show without a stated duration goes CLOSED the moment its last
 * performance begins rather than lingering for ever.
 */
export function showStatusFromShowtimes(
  showtimes: LiveTimeSlot[],
  nowMs: number,
): 'OPERATING' | 'CLOSED' {
  return showtimes.some((slot) => {
    const start = slot.startTime ? new Date(slot.startTime).getTime() : NaN;
    if (!Number.isFinite(start)) return false;
    const end = slot.endTime ? new Date(slot.endTime).getTime() : start;
    return (Number.isFinite(end) ? end : start) >= nowMs;
  }) ? 'OPERATING' : 'CLOSED';
}

/**
 * The single venue a show plays at across its whole week, or undefined when it
 * moves between venues.
 *
 * Twelve of the thirteen published shows sit at exactly one venue all week; the
 * exception ("Meeting with Mascots") rotates between three. Pinning a location
 * on a show that moves would put it at whichever venue happened to be listed
 * first, so a roaming show is left without one.
 *
 * Slots that omit `venueId` are ignored rather than treated as disagreement:
 * the field is simply absent on 63 slots whose `place` still names the same
 * venue as their siblings, so counting them as "different" would strip the
 * location from shows that never move.
 */
export function resolveShowVenueId(slots: ShowSlot[]): string | undefined {
  const venues = new Set<string>();
  for (const slot of slots) {
    if (slot.venueId) venues.add(slot.venueId);
  }
  return venues.size === 1 ? [...venues][0] : undefined;
}

/**
 * Is this document an Energy Pass entrance marker rather than a real ride?
 *
 * "Energy Pass" is the park's paid skip-the-line product: a one-time
 * fast-track entry per ride, sold separately from admission and valid on 14
 * named rides. In August 2026 the CMS grew 14 `type: 'attraction'` documents
 * named "Wejście Energy Pass - <ride>" ("Wejście" = entrance) — map pins
 * marking the paid-queue entrances, tagged `filterTags: ['energyPass']` for
 * the app map's Energy Pass filter. They are not rides: descriptions are
 * empty, `queueTimeId` is the empty string on all 14, and `number` is a
 * shared 1000 placeholder. Left in, each published as an ATTRACTION entity
 * reporting OPERATING all day.
 *
 * Matched on the NAME, not the filter tag. The tag means "related to Energy
 * Pass", and the day the park tags the rides the pass covers — a plausible
 * CMS edit — a tag-based filter would silently drop 14 real coasters from
 * the entity list, which downstream is a deletion. No real ride will ever
 * carry the product's own name, so a name match can only catch the pins.
 * Every locale is checked because `displayNameFor` picks one locale, and the
 * pin must be recognised regardless of which it picks.
 */
export function isEnergyPassEntrance(doc: FsDoc): boolean {
  const names = fsLocalised(doc.fields?.name);
  if (!names) return false;
  return Object.values(names).some((n) => /energy\s*pass/i.test(n));
}

/**
 * Proximiio feature ids imported from the park's Christmas-market dataset.
 *
 * The winter season's market stalls (food huts, mulled wine bars and gift
 * stands) are published in Firestore as `type: 'attraction'`, indistinguishable
 * there from real winter attractions: `number` is the 1000 placeholder, the
 * description is blank, `queueTimeId` is empty and `subtype` is null — the same
 * placeholders the igloo park and the skate rental carry. The map features they
 * point at are what tell them apart: every stall's feature was imported with
 * `metadata: {zrodlo: 'jarmarki-2026', nr: '<stall number>'}` ("source:
 * Christmas markets 2026"), and in the November 2026 feature set (1072
 * features) only those 26 carry a `zrodlo` key at all.
 *
 * Matched on a `jarmark` prefix rather than the exact value, so next season's
 * `jarmarki-2027` import is caught without a code change.
 *
 * The title is never consulted. The Christmas Fair itself is an ordinary
 * feature titled "Jarmark Bożonarodzeniowy" with empty metadata, and it is a
 * real attraction, not a stall.
 *
 * Returned as an array, not a Set, because the result is `@cache`d and must
 * survive a JSON round-trip.
 */
export function buildMarketStallIndex(features: ProximiioFeature[]): string[] {
  const ids: string[] = [];
  for (const feature of features) {
    if (!feature?.id) continue;
    const source = feature.properties?.metadata?.zrodlo;
    if (typeof source === 'string' && /^jarmark/i.test(source.trim())) ids.push(feature.id);
  }
  return ids;
}

/**
 * Is this `attractions` document a Christmas-market stall rather than a ride?
 *
 * Neither the CMS nor the map says which stalls sell food and which sell goods.
 * Food outlets are typed `type: 'restaurant'` with a `subtype`, and the stalls
 * have neither, so stalls are not re-typed as RESTAURANT: a guess would
 * publish gift stands as dining. They are left out, as shops are.
 *
 * Dropping an entity is a deletion downstream, so the map marker alone is not
 * enough. The Firestore document must also still be an unfilled placeholder
 * (see `isStallPlaceholder`): no queue counter, `number` 1000 or absent, a
 * blank description in every locale and a null `subtype`. All 26 stalls
 * published in November 2026 meet that.
 *
 * What this protects: a ride that has a queue counter, a catalogue number or a
 * description is never dropped, even if the park re-imports its map pin from
 * the market dataset. What it does not protect: a real attraction that is
 * still an unfilled placeholder AND whose map feature carries the market
 * marker would be dropped. Today that exposes exactly two documents, the
 * skate rental and Iglopark, the only non-stall placeholders. Unlike
 * `isEnergyPassEntrance`, which matches the product's own name, this rule
 * depends on a vendor metadata field the park could reuse.
 *
 * The guard errs towards publishing: a stall the park later numbers or
 * describes stops matching and publishes as an ATTRACTION, which is an
 * addition downstream, not a deletion.
 */
export function isMarketStall(doc: FsDoc, stallFeatureIds: ReadonlySet<string>): boolean {
  if (!isStallPlaceholder(doc)) return false;
  const proximiioId = fsId(doc.fields?.proximiioId);
  return proximiioId !== undefined && stallFeatureIds.has(proximiioId);
}

/**
 * Does this document still have the shape of an unfilled CMS placeholder, the
 * shape every market stall has: no queue counter, `number` 1000 or absent, no
 * description text in any locale, and `subtype` null or absent?
 *
 * Real winter attractions such as the igloo park share this shape, so it is a
 * precondition for `isMarketStall`, never a test on its own.
 */
export function isStallPlaceholder(doc: FsDoc): boolean {
  const f = doc.fields || {};
  if (fsId(f.queueTimeId) !== undefined) return false;
  const number = fsId(f.number);
  if (number !== undefined && number !== PLACEHOLDER_NUMBER) return false;
  if (f.subtype !== undefined && !('nullValue' in f.subtype)) return false;
  const description = f.description;
  if (description !== undefined) {
    const locales = description.mapValue?.fields;
    if (!locales) return false;
    for (const v of Object.values(locales)) {
      if (v?.stringValue === undefined || v.stringValue.trim() !== '') return false;
    }
  }
  return true;
}

/**
 * Is the park inside its published operating window right now?
 *
 * Returns undefined when the date is absent from the calendar, which is
 * different from "closed": an unpublished date is unknown, and the caller
 * should not manufacture a status from it.
 *
 * Windows that end before they start (a past-midnight close) are treated as
 * running into the next day. No such window exists in the current calendar —
 * the latest close is 23:00 — but a plain `open <= now <= close` comparison
 * would silently invert if the park ever added one.
 */
export function isWithinOperatingWindow(
  index: Map<string, {open: string; close: string}>,
  date: string,
  time: string,
): boolean | undefined {
  const today = index.get(date);
  if (!today) return undefined;
  if (today.close < today.open) return time >= today.open || time <= today.close;
  return time >= today.open && time <= today.close;
}

// ============================================================================
// Destination
// ============================================================================

@destinationController({category: 'Energylandia'})
export class Energylandia extends Destination {
  /** Firebase web API key (public by design — it identifies, it does not authorise). */
  @config apiKey: string = '';
  /** Firebase project id backing the park's CMS. */
  @config projectId: string = '';
  /**
   * Base URL of the standalone wait-time feed. Config-only and intentionally
   * absent from this repo: it is a bare host with no vendor branding, and
   * publishing it here would put it on the public record. With it unset the
   * park still emits entities and schedules, just no wait times.
   */
  @config waitTimesUrl: string = '';
  /** Base URL of the Proximiio API that backs the app's park map. */
  @config proximiioBaseUrl: string = '';
  /**
   * Proximiio application token. A static JWT with no `exp` claim — it
   * identifies the park's Proximiio application rather than a user, so there is
   * no refresh flow to implement. With it unset, entities are emitted without
   * coordinates rather than not at all.
   */
  @config proximiioToken: string = '';
  @config timezone: string = 'Europe/Warsaw';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('ENERGYLANDIA');
  }

  private get firestoreBase(): string {
    return `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents`;
  }

  private get identityBase(): string {
    return 'https://identitytoolkit.googleapis.com/v1/accounts';
  }

  private get secureTokenBase(): string {
    return 'https://securetoken.googleapis.com/v1';
  }

  // ==========================================================================
  // Authentication
  // ==========================================================================

  /**
   * A Firebase id token for the park's project, valid ~1 hour.
   *
   * The app signs in anonymously, so there is no credential to configure and
   * nothing secret to hold. But anonymous sign-up mints a permanent account in
   * the park's Firebase project, so it must not be the renewal mechanism. An
   * app install signs up once and then *refreshes* that account; this does the
   * same.
   *
   * The refresh token is long-lived and is cached separately for 30 days, so
   * steady state is one account that renews itself. A fresh account is
   * minted only when there is no usable refresh token — first run, or after the
   * park revokes it.
   *
   * Throws rather than returning empty on failure — a thrown error is not
   * cached, so a transient outage costs one retry instead of locking the park
   * out for the full TTL.
   */
  @cache({ttlSeconds: 60 * 50, key: TOKEN_CACHE_KEY})
  async getIdToken(): Promise<string> {
    if (!this.apiKey) throw new Error('Energylandia requires an API key to be configured');

    // Renew the existing identity when we can.
    const refreshToken = CacheLib.get(REFRESH_TOKEN_CACHE_KEY) as string | undefined;
    if (refreshToken) {
      try {
        const resp = await this.fetchTokenRefresh(String(refreshToken));
        const data = await resp.json().catch(() => ({}));
        const idToken = data?.id_token;
        if (idToken) {
          // Firebase may hand back a rotated refresh token; keep whichever is
          // current or the next renewal falls back to minting an account.
          if (data.refresh_token) {
            CacheLib.set(REFRESH_TOKEN_CACHE_KEY, String(data.refresh_token), REFRESH_TOKEN_TTL_SECONDS);
          }
          return String(idToken);
        }
      } catch (err: any) {
        // A revoked or expired refresh token is expected eventually; fall
        // through and mint once rather than failing the whole poll.
        console.warn(`[${this.constructor.name}] token refresh failed, signing up again: ${err?.message ?? err}`);
      }
      CacheLib.delete(REFRESH_TOKEN_CACHE_KEY);
    }

    const data = await this.signUpAnonymously();
    if (data.refreshToken) {
      CacheLib.set(REFRESH_TOKEN_CACHE_KEY, String(data.refreshToken), REFRESH_TOKEN_TTL_SECONDS);
    }
    return String(data.idToken);
  }

  /**
   * Mint a new anonymous account. Deliberately separate from `getIdToken` so
   * the one call that creates state is easy to find and to count.
   */
  private async signUpAnonymously(): Promise<{idToken: string; refreshToken?: string}> {
    let data: any;
    try {
      const resp = await this.fetchAnonymousSignUp();
      data = await resp.json().catch(() => ({}));
    } catch (err: any) {
      // makeRequest rejects on a non-2xx, so the Identity Toolkit error code
      // (ADMIN_ONLY_OPERATION, OPERATION_NOT_ALLOWED, TOO_MANY_ATTEMPTS…) only
      // reaches us via the rejection. Surface it — it is the difference
      // between "retry later" and "anonymous auth has been switched off".
      throw new Error(`Energylandia anonymous sign-up failed: ${err?.message ?? err}`);
    }
    if (!data?.idToken) {
      throw new Error(`Energylandia anonymous sign-up returned no idToken: ${JSON.stringify(data)}`);
    }
    return data;
  }

  @http({retries: 1})
  async fetchAnonymousSignUp(): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.identityBase}:signUp?key=${this.apiKey}`,
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({returnSecureToken: true}),
      options: {json: false},
      tags: ['auth'],
    } as any as HTTPObj;
  }

  /** Exchange a refresh token for a fresh id token, creating no new account. */
  @http({retries: 1})
  async fetchTokenRefresh(refreshToken: string): Promise<HTTPObj> {
    return {
      method: 'POST',
      url: `${this.secureTokenBase}/token?key=${this.apiKey}`,
      headers: {'content-type': 'application/x-www-form-urlencoded'},
      body: new URLSearchParams({grant_type: 'refresh_token', refresh_token: refreshToken}).toString(),
      options: {json: false},
      tags: ['auth'],
    } as any as HTTPObj;
  }

  // ==========================================================================
  // Injectors
  // ==========================================================================

  @inject({
    eventName: 'httpRequest',
    hostname: 'firestore.googleapis.com',
    tags: {$nin: ['auth']},
    priority: 1,
  } as any)
  async injectAuthToken(req: HTTPObj): Promise<void> {
    const token = await this.getIdToken();
    req.headers = {...req.headers, 'authorization': `Bearer ${token}`};
  }

  /**
   * Drop a cached id token the moment Firestore says it is stale, so the next
   * attempt renews instead of replaying a dead token for the rest of the TTL.
   *
   * ONLY 401. A 403 is a permission verdict — a security rule denying the read,
   * or anonymous auth switched off — and no amount of re-authenticating fixes
   * it. Treating it as staleness was actively harmful: clearing `req.response`
   * makes http.ts compute the request as retryable, so every retry re-entered
   * injectAuthToken on a now-empty cache and, before this park kept a refresh
   * token, minted a fresh anonymous account each time. A permanent 403 turned
   * into thousands of sign-ups a day against the park's Firebase project.
   *
   * The refresh token is deliberately left in place: the identity is fine, it
   * is the one-hour credential that expired.
   */
  @inject({
    eventName: 'httpError',
    hostname: 'firestore.googleapis.com',
    tags: {$nin: ['auth']},
  } as any)
  async handleUnauthorized(req: HTTPObj): Promise<void> {
    if (req.response?.status !== 401) return;
    CacheLib.delete(TOKEN_CACHE_KEY);
    req.response = undefined as any;
  }

  // ==========================================================================
  // HTTP fetches
  // ==========================================================================

  @http({cacheSeconds: 300, retries: 2})
  async fetchCollectionPage(collection: string, pageToken: string | null): Promise<HTTPObj> {
    const params = new URLSearchParams({pageSize: '300'});
    if (pageToken) params.set('pageToken', pageToken);
    return {
      method: 'GET',
      url: `${this.firestoreBase}/${collection}?${params.toString()}`,
      options: {json: true},
    } as any as HTTPObj;
  }

  /**
   * Fetch the standalone wait-time feed.
   *
   * Cached 60s to match the app's own poll interval. The origin declares
   * `Content-Type: text/html` while serving JSON, so the body is read as text
   * and parsed explicitly rather than relying on content-type sniffing.
   */
  @http({cacheSeconds: 60, retries: 1})
  async fetchWaitTimes(): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: this.waitTimesUrl,
      options: {json: false},
    } as any as HTTPObj;
  }

  // ==========================================================================
  // Cached readers
  // ==========================================================================

  /**
   * Read an entire Firestore collection, following `nextPageToken`.
   *
   * Pagination is not optional here: `attractions` exceeds the 300-document
   * page size, so a single-page read silently returns a truncated catalogue
   * that looks perfectly valid.
   */
  private async readCollection(collection: string): Promise<FsDoc[]> {
    const out: FsDoc[] = [];
    let pageToken: string | null = null;
    // Bounded rather than `while (true)`: a server that echoed a token back
    // unchanged would otherwise spin forever.
    for (let i = 0; i < 25; i++) {
      const resp: HTTPObj = await this.fetchCollectionPage(collection, pageToken);
      const data: any = await resp.json();
      if (Array.isArray(data?.documents)) out.push(...(data.documents as FsDoc[]));
      const next = data?.nextPageToken;
      if (!next || next === pageToken) break;
      pageToken = next;
    }

    // Firestore answers 200 with `{}` both for a genuinely empty collection and
    // for one that does not exist, so zero documents is indistinguishable from
    // a renamed collection, a wrong project id, or a security rule that now
    // denies the read. None of those are survivable states for a park whose
    // entire catalogue and calendar live here, and the failure is silent: the
    // result caches, `buildEntityList` emits only DESTINATION and PARK, and
    // `buildSchedules` wipes the published operating hours — all from a
    // perfectly healthy-looking 200.
    //
    // Throwing means the poll emits nothing and the previous data ages
    // honestly, which is the correct trade when the alternative is deleting a
    // live park from a public API. A thrown error is never cached, so recovery
    // is automatic on the next poll.
    if (out.length === 0) {
      throw new Error(
        `Energylandia Firestore collection '${collection}' returned no documents — ` +
        `refusing to publish an empty catalogue (renamed collection, wrong project, or denied read?)`,
      );
    }

    return out;
  }

  @cache({ttlSeconds: 60 * 30})
  async getAttractionDocs(): Promise<FsDoc[]> {
    return this.readCollection('attractions');
  }

  /**
   * The `shows` collection, which is where performances live — NOT the handful
   * of `type: 'show'` documents in `attractions`, which are the theatres and
   * amphitheatres the performances play in.
   */
  @cache({ttlSeconds: 60 * 30})
  async getShowDocs(): Promise<FsDoc[]> {
    return this.readCollection('shows');
  }

  /**
   * Fetch one page of Proximiio map features.
   *
   * Cached 12 hours: this is the park's physical layout, which changes when a
   * ride is built, not on any operational timescale.
   */
  @http({cacheSeconds: 60 * 60 * 12, retries: 2})
  async fetchProximiioFeatures(from: number, size: number): Promise<HTTPObj> {
    return {
      method: 'GET',
      url: `${this.proximiioBaseUrl.replace(/\/+$/, '')}/v7/geo/features?from=${from}&size=${size}`,
      headers: {
        'authorization': `Bearer ${this.proximiioToken}`,
        'accept': 'application/json',
      },
      options: {json: true},
      tags: ['proximiio'],
    } as any as HTTPObj;
  }

  /**
   * Attraction coordinates, keyed by the same `"<org>:<feature>"` id Firestore
   * stores in `proximiioId`.
   *
   * THROWS on failure, deliberately. This method is `@cache`d, and a cache
   * stores whatever the function *resolves* to — so catching in here and
   * returning `{}` would write an empty index under a 12 hour TTL, stripping
   * coordinates from every attraction for half a day, even across process
   * restarts, because of one transient Proximiio blip.
   * A thrown error is never cached, so the next poll simply retries. The
   * caller is responsible for tolerating the throw — see `getLocationIndexSafe`
   * and the same split in `flamingoland.ts`, where the `.catch` lives at the
   * call site for exactly this reason.
   */
  @cache({ttlSeconds: 60 * 60 * 12})
  async getLocationIndex(): Promise<Record<string, LatLng>> {
    // Returned as a plain object, not a Map: @cache round-trips through JSON
    // and a Map would deserialise as an empty object (see CLAUDE.md — cache
    // only JSON-safe types).
    return Object.fromEntries(buildLocationIndex(await this.readProximiioFeatures()));
  }

  /**
   * Every Proximiio feature, read page by page. Not cached itself: the pages
   * are cached at the HTTP layer, and each caller caches the index it derives.
   */
  private async readProximiioFeatures(): Promise<ProximiioFeature[]> {
    const size = 250;
    const features: ProximiioFeature[] = [];
    // Over a thousand features. Loop until a short page rather than trusting the
    // `record-total` header, so a change in total between pages cannot cause
    // a partial read that still looks complete.
    for (let page = 0; page < 20; page++) {
      const resp = await this.fetchProximiioFeatures(page * size, size);
      const data: any = await resp.json();
      // A 200 whose body has no `features` array is a shape change or an error
      // page, not an empty page. Breaking on it would cache a truncated index
      // as though it were the whole park, so fail loudly instead.
      if (!Array.isArray(data?.features)) {
        throw new Error(`Proximiio page ${page} returned no features array`);
      }
      features.push(...data.features);
      if (data.features.length < size) break;
    }
    return features;
  }

  /**
   * Feature ids of the Christmas-market stalls; see `buildMarketStallIndex`.
   *
   * Throws on failure for the same reason `getLocationIndex` does: a caught
   * error inside a `@cache`d method would persist an empty answer for 12 hours.
   *
   * It is only called while Firestore holds placeholder documents that could
   * be stalls, so an empty answer is suspect: the feature pages are HTTP-cached
   * for 12 hours, and one bad page would otherwise hide every stall for that
   * long. An empty answer is therefore cached for only five minutes, and when
   * there is no last-good record (the first run, or 30 days without a good
   * read) it also re-reads the pages past the HTTP cache, at most once an hour.
   * On a first run that bounds how long the stalls publish as attractions after
   * Proximiio starts serving them to about an hour, not 12 hours. With a
   * record, an empty answer does not re-read: the record already covers the
   * stalls, and placeholders with no market (the igloo park and the skate
   * rental, all winter outside the market) would otherwise cost a full
   * feature read every five minutes.
   *
   * A non-empty answer stamps each id it contains in the last-seen record that
   * `getMarketStallFeatureIdsSafe` merges in, and ids not seen for 30 days age
   * out of it.
   *
   * Worst-case staleness: a stall the park adds mid-season can publish as an
   * attraction for up to about 24 hours (12 hours of cached feature pages plus
   * 12 hours of this index) before it is recognised and removed.
   */
  @cache({callback: (ids: string[]) => (ids.length > 0 ? MARKET_STALLS_TTL_SECONDS : MARKET_STALLS_RETRY_SECONDS)})
  async getMarketStallFeatureIds(): Promise<string[]> {
    let ids = buildMarketStallIndex(await this.readProximiioFeatures());
    if (
      ids.length === 0
      && Object.keys(this.readMarketStallsLastSeen()).length === 0
      && !CacheLib.get(MARKET_STALLS_BYPASS_KEY)
    ) {
      // Stamped before the read, so a failing one also waits an hour.
      CacheLib.set(MARKET_STALLS_BYPASS_KEY, true, MARKET_STALLS_BYPASS_SECONDS);
      ids = buildMarketStallIndex(await bypassHttpCache(() => this.readProximiioFeatures()));
    }
    if (ids.length > 0) {
      const now = Date.now();
      const seen = this.readMarketStallsLastSeen();
      for (const id of ids) seen[id] = now;
      CacheLib.set(MARKET_STALLS_LAST_GOOD_KEY, seen, MARKET_STALLS_LAST_GOOD_TTL_SECONDS);
    }
    return ids;
  }

  /** The last-seen record, with entries older than 30 days dropped. */
  private readMarketStallsLastSeen(): Record<string, number> {
    const raw = CacheLib.get(MARKET_STALLS_LAST_GOOD_KEY);
    const out: Record<string, number> = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const cutoff = Date.now() - MARKET_STALLS_LAST_GOOD_TTL_SECONDS * 1000;
    for (const [id, at] of Object.entries(raw)) {
      if (typeof at === 'number' && Number.isFinite(at) && at >= cutoff) out[id] = at;
    }
    return out;
  }

  /**
   * `getMarketStallFeatureIds` with the failure absorbed.
   *
   * Returns the fresh ids merged with every id seen in the last 30 days. A
   * read can therefore only ADD stalls. A failed read, an empty one, or one
   * cut short by a truncated page leaves the published entity list exactly as
   * it was, rather than adding the missing stalls back and deleting them again
   * later. A stale id costs little, because `isMarketStall` also requires the
   * Firestore placeholder shape. The cost it does have: if the park reuses a
   * stall's feature for a real attraction that is still a placeholder, that
   * attraction stays filtered for up to 30 days after the feature was last
   * seen with the market marker. A failure is
   * remembered for five minutes, so the live poll does not retry Proximiio on
   * every call during an outage.
   *
   * It fails OPEN only when no last-good copy exists (first run, or 30 days
   * without a good read): no document is recognised as a stall and the stalls
   * publish as attractions. The alternative, failing the entity list, would
   * stop the whole park publishing over a map-vendor blip.
   */
  async getMarketStallFeatureIdsSafe(): Promise<string[]> {
    if (!this.proximiioBaseUrl || !this.proximiioToken) return [];
    const lastGood = (): string[] => Object.keys(this.readMarketStallsLastSeen());
    if (CacheLib.get(MARKET_STALLS_FAILED_KEY)) return lastGood();
    try {
      const ids = await this.getMarketStallFeatureIds();
      return [...new Set([...ids, ...lastGood()])];
    } catch (err: any) {
      CacheLib.set(MARKET_STALLS_FAILED_KEY, true, MARKET_STALLS_RETRY_SECONDS);
      console.warn(`[${this.constructor.name}] Proximiio unavailable, using last known market stalls: ${err?.message ?? err}`);
      return lastGood();
    }
  }

  /**
   * `getLocationIndex` with the failure absorbed, for callers that would rather
   * publish an attraction without a location than not publish it at all.
   *
   * The catch lives here rather than inside the cached method so the empty
   * result is never persisted — see the note on `getLocationIndex`.
   */
  async getLocationIndexSafe(): Promise<Record<string, LatLng>> {
    if (!this.proximiioBaseUrl || !this.proximiioToken) return {};
    try {
      return await this.getLocationIndex();
    } catch (err: any) {
      console.warn(`[${this.constructor.name}] Proximiio unavailable: ${err?.message ?? err}`);
      return {};
    }
  }

  @cache({ttlSeconds: 60 * 60 * 6})
  async getCalendarPeriods(): Promise<CalendarPeriod[]> {
    const docs = await this.readCollection('calendar');
    // The collection holds unrelated documents (a birthday-promotion map among
    // them); only `periods` carries operating hours.
    const doc = docs.find((d) => d.name.endsWith('/periods'));
    const values = doc?.fields?.periods?.arrayValue?.values || [];
    return values.map((entry) => {
      const f = entry?.mapValue?.fields || {};
      return {
        openFrom: fsString(f.openFrom),
        openTo: fsString(f.openTo),
        days: (f.days?.arrayValue?.values || [])
          .map((d) => d?.stringValue)
          .filter((d): d is string => typeof d === 'string'),
      };
    });
  }

  /**
   * Current wait times keyed by `queueTimeId`.
   *
   * Returns an empty map rather than throwing when the feed is unreachable, so
   * a wait-time outage degrades to status-only live data instead of taking the
   * whole park's emission down.
   */
  async getWaitTimes(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!this.waitTimesUrl) return out;

    let rows: EnergylandiaWaitRow[];
    try {
      const resp = await this.fetchWaitTimes();
      const body = await resp.text();
      const parsed = JSON.parse(body);
      if (!Array.isArray(parsed)) return out;
      rows = parsed as EnergylandiaWaitRow[];
    } catch (err: any) {
      console.warn(`[${this.constructor.name}] wait-time feed unavailable: ${err?.message ?? err}`);
      return out;
    }

    for (const row of rows) {
      // Normalise identically to fsId(), which trims the Firestore side —
      // otherwise a padded feed id never matches its attraction and the wait
      // is silently dropped.
      const id = row?.ID_ATRAKCJI === undefined || row?.ID_ATRAKCJI === null
        ? undefined
        : String(row.ID_ATRAKCJI).trim();
      if (!id) continue;
      const minutes = parseWaitMinutes(row.CZAS_OCZEKIWANIA);
      if (minutes === undefined) continue;
      out.set(id, minutes);
    }
    return out;
  }

  // ==========================================================================
  // Entities
  // ==========================================================================

  /**
   * Attractions the park currently publishes.
   *
   * `active` is the CMS's own visibility flag — the app queries
   * `where('active','==',true)` — and covers retired and unbuilt rides that are
   * still in the collection. `type` separates rides from the restaurants,
   * shops, games and shows sharing the collection; only rides are in scope.
   *
   * Christmas-market stalls are typed 'attraction' too and are removed here,
   * so the entity list and live data agree on them; see `isMarketStall`.
   */
  private async getActiveAttractions(): Promise<FsDoc[]> {
    const docs = await this.getActiveDocsOfType('attraction');
    // Out of season no document can be a stall, so Proximiio is not asked.
    if (!docs.some(isStallPlaceholder)) return docs;
    const stallIds = await this.getMarketStallFeatureIdsSafe();
    if (stallIds.length === 0) return docs;
    const stalls = new Set(stallIds);
    return docs.filter((d) => !isMarketStall(d, stalls));
  }

  /**
   * Documents in `attractions` the park currently publishes, of one `type`.
   *
   * The collection mixes rides, restaurants, shops, games, show venues and
   * unlabelled service points (park entrances, the map pin), so `type` is what
   * separates them. 316 documents today, of which 89 are rides and 72 are
   * restaurants.
   */
  private async getActiveDocsOfType(type: string): Promise<FsDoc[]> {
    const docs = await this.getAttractionDocs();
    return docs.filter((d) => {
      const f = d.fields || {};
      return fsBool(f.active) === true
        && fsString(f.type) === type
        // Energy Pass entrance pins are typed 'attraction' but are map
        // markers for the paid queue, not rides — see isEnergyPassEntrance.
        // Filtered here so the entity list and live data agree automatically.
        && !isEnergyPassEntrance(d);
    });
  }

  /**
   * Shows the park currently publishes: 13 of the 157 documents in the
   * collection. The other 144 are retired or unbuilt and carry `active: false`,
   * exactly as with attractions.
   */
  private async getActiveShows(): Promise<FsDoc[]> {
    const docs = await this.getShowDocs();
    return docs.filter((d) => fsBool(d.fields?.active) === true);
  }

  /**
   * `getActiveShows` with the failure absorbed, for LIVE DATA only.
   *
   * The two callers need opposite things from the same failure, so they get
   * different methods:
   *
   * `buildEntityList` must throw. An entity missing from the list is a deletion
   * downstream, so publishing the park with its shows silently removed is worse
   * than publishing nothing and letting the previous data age honestly.
   *
   * `buildLiveData` must NOT. There is no deletion hazard in live data — a
   * missing show row just goes stale — so letting the shows read reject would
   * apply the harsher response to the milder failure: `readCollection` throws on
   * an empty collection by design, so the park renaming `shows`, tightening a
   * rule on it, or emptying it out of season would stop all 89 attractions
   * publishing status and wait times, for as long as it lasted. That is the
   * trade `plopsa.ts` documents for its own shows feed, and the same split this
   * file already makes for Proximiio (`getLocationIndexSafe`) and the wait feed.
   *
   * The catch lives here rather than inside the `@cache`d read, so an empty
   * result is never persisted under the TTL.
   */
  private async getActiveShowsSafe(): Promise<FsDoc[]> {
    try {
      return await this.getActiveShows();
    } catch (err: any) {
      console.warn(`[${this.constructor.name}] shows unavailable, publishing live data without them: ${err?.message ?? err}`);
      return [];
    }
  }

  async getDestinations(): Promise<Entity[]> {
    return [{
      id: DESTINATION_ID,
      name: 'Energylandia',
      entityType: 'DESTINATION',
      timezone: this.timezone,
      location: {latitude: 49.9906, longitude: 19.4136},
    } as Entity];
  }

  /**
   * The display name a document should carry, or undefined if it has none.
   *
   * Shared by `buildEntityList` and `buildLiveData` rather than duplicated,
   * because the two MUST agree on which documents are publishable. When only the
   * entity path filtered on a name, a document with a blank one produced a live
   * row for an entity that was never published — an orphan the base class does
   * not drop, shipped on every poll.
   */
  private displayNameFor(doc: FsDoc): string | undefined {
    const localised = fsLocalised(doc.fields?.name);
    if (!localised) return undefined;
    return stripCatalogueNumber(this.getLocalizedString(localised)) || undefined;
  }

  /**
   * Where a document sits, preferring the live Proximiio position and falling
   * back to a pinned coordinate only when the stored `proximiioId` resolves to
   * nothing, so a repointed CMS silently takes over again.
   */
  private locationForDoc(
    doc: FsDoc,
    locations: Record<string, LatLng>,
  ): LatLng | undefined {
    const proximiioId = fsId(doc.fields?.proximiioId);
    return (proximiioId ? locations[proximiioId] : undefined)
      ?? FALLBACK_LOCATIONS[firestoreDocId(doc)];
  }

  protected async buildEntityList(): Promise<Entity[]> {
    const [attractions, restaurants, shows, locations] = await Promise.all([
      this.getActiveAttractions(),
      this.getActiveDocsOfType('restaurant'),
      this.getActiveShows(),
      this.getLocationIndexSafe(),
    ]);

    const parkEntity: Entity = {
      id: PARK_ID,
      name: 'Energylandia',
      entityType: 'PARK',
      parentId: DESTINATION_ID,
      destinationId: DESTINATION_ID,
      timezone: this.timezone,
      location: {latitude: 49.9906, longitude: 19.4136},
    } as Entity;

    const nameFor = (doc: FsDoc) => this.displayNameFor(doc);

    const rides: Entity[] = [];
    for (const doc of attractions) {
      const name = nameFor(doc);
      if (!name) continue;

      // A ride with no location is still emitted — it is real and still reports
      // wait times, it just has no coordinates.
      rides.push({
        id: entityIdFromDoc(doc),
        name,
        entityType: 'ATTRACTION',
        parentId: PARK_ID,
        destinationId: DESTINATION_ID,
        parkId: PARK_ID,
        timezone: this.timezone,
        location: this.locationForDoc(doc, locations),
      } as Entity);
    }

    const dining: Entity[] = [];
    for (const doc of restaurants) {
      const name = nameFor(doc);
      if (!name) continue;
      dining.push({
        id: entityIdFromDoc(doc),
        name,
        entityType: 'RESTAURANT',
        parentId: PARK_ID,
        destinationId: DESTINATION_ID,
        parkId: PARK_ID,
        timezone: this.timezone,
        location: this.locationForDoc(doc, locations),
      } as Entity);
    }

    // Shows are located via the venue they play at, since a show document has no
    // proximiioId of its own — only the theatre it runs in does. A show that
    // moves between venues during the week gets no location rather than an
    // arbitrary one; see resolveShowVenueId.
    const attractionsById = new Map(
      (await this.getAttractionDocs()).map((doc) => [firestoreDocId(doc), doc]),
    );
    const today = parkLocalDateTime(new Date(), this.timezone).date;
    const performances: Entity[] = [];
    for (const doc of shows) {
      const name = nameFor(doc);
      if (!name) continue;

      const venueId = agendaSchedule(doc.fields?.agenda, today) === 'agenda'
        ? resolveAgendaVenueId(doc.fields?.agenda, [...attractionsById.values()])
        : resolveShowVenueId(WEEKDAYS.flatMap((day) => parseShowSlots(doc.fields?.timetable, day)));
      const venueDoc = venueId ? attractionsById.get(venueId) : undefined;

      performances.push({
        id: showEntityIdFromDoc(doc),
        name,
        entityType: 'SHOW',
        parentId: PARK_ID,
        destinationId: DESTINATION_ID,
        parkId: PARK_ID,
        timezone: this.timezone,
        location: venueDoc ? this.locationForDoc(venueDoc, locations) : undefined,
      } as Entity);
    }

    return [parkEntity, ...rides, ...dining, ...performances];
  }

  // ==========================================================================
  // Live data
  // ==========================================================================

  /**
   * Live status and wait times.
   *
   * Two independent signals are combined. `open` comes from Firestore and is
   * the park's own per-ride switch; the wait feed is a separate host keyed by
   * `queueTimeId`. A ride flagged closed is reported CLOSED with no queue even
   * if a stale number is still sitting in the feed, because the CMS flag is the
   * park's deliberate statement and the counter is just whatever the hardware
   * last reported.
   *
   * Attractions with no matching feed row are still emitted with a status —
   * that is how the ~26 operator-only counter rows in the feed (queue counters,
   * FAST-PASS lanes, spares) are excluded without needing a blocklist: they
   * have no Firestore attraction to attach to, and drop out of the join.
   *
   * The FAST-PASS counter rows are NOT a paid-queue signal, so nothing here
   * publishes PAID_STANDBY. Verified 2026-08-26 by sampling the feed every 10
   * minutes from before opening through peak midday: every FAST-PASS counter
   * read exactly 0 for the whole window while the standby counters beside them
   * climbed to 30-50 minutes, so the counters exist in the operator system but
   * are not wired to anything. Publishing them would report a permanent
   * zero-minute paid queue that the park never measured. Revisit only if one
   * of those rows is ever observed non-zero.
   */
  protected async buildLiveData(): Promise<LiveData[]> {
    const [attractions, shows, waits, periods] = await Promise.all([
      this.getActiveAttractions(),
      this.getActiveShowsSafe(),
      this.getWaitTimes(),
      this.getCalendarPeriods(),
    ]);

    const now = new Date();
    const {date, time} = parkLocalDateTime(now, this.timezone);
    const schedule = buildScheduleIndex(periods);
    const parkOpen = isWithinOperatingWindow(schedule, date, time);

    // The park's published hours are the only live open/closed signal it has.
    // Firestore's per-attraction `open` flag looks like one but is not: it
    // tracks `active` almost exactly (every active attraction is flagged open,
    // every inactive one closed), so it never changes over a day and trusting
    // it would report all 89 rides OPERATING at 3am and through the closed
    // season.
    //
    // An unpublished date means CLOSED, not unknown. The calendar is sparse on
    // purpose: it lists only the days the park operates, so of the 242 dated
    // days spanning 2026-01-02..2027-01-31 there are 153 gaps, and those gaps
    // ARE the closed season and the midweek closures. Reading a gap as "open"
    // published all 89 rides as OPERATING at 3am on Christmas Day.
    //
    // The one case that must not be read as closed is an EMPTY calendar, which
    // is a source failure (renamed collection, wrong project, a 200 with no
    // documents) rather than a statement about any particular day. Blacking out
    // a running park on a Firestore glitch is worse than briefly over-reporting
    // it as open, so that degrades to open and is logged.
    let outsideOperatingHours: boolean;
    /**
     * Does the park operate at all on today's date? Distinct from
     * `outsideOperatingHours`, which is about this INSTANT. Shows need the
     * day-level answer: today's performances are worth publishing at 09:00 and
     * at 22:00, but a weekday timetable must never be projected onto a date the
     * park is shut.
     */
    let operatesToday: boolean;
    if (schedule.size === 0) {
      console.warn(
        `[${this.constructor.name}] operating calendar is empty — treating the park as open ` +
        `rather than closing every attraction on what is probably a source failure`,
      );
      outsideOperatingHours = false;
      operatesToday = true;
    } else {
      outsideOperatingHours = parkOpen !== true;
      operatesToday = schedule.has(date);
    }

    // A wait-feed outage is otherwise invisible: every ride still gets an
    // OPERATING row, the write still lands, and `lastUpdated` still moves, so
    // a staleness dashboard sees a perfectly healthy park publishing no queue
    // times at all. The host is genuinely slow — an 11-second response was
    // observed in normal operation — so this is a real state, not a
    // hypothetical. Say so once per build rather than failing the emission.
    if (!outsideOperatingHours && this.waitTimesUrl && waits.size === 0) {
      console.warn(
        `[${this.constructor.name}] park is within operating hours but the wait-time feed ` +
        `returned no usable rows — publishing status without queue times`,
      );
    }

    const out: LiveData[] = [];
    for (const doc of attractions) {
      const f = doc.fields || {};
      const id = entityIdFromDoc(doc);

      if (outsideOperatingHours || fsBool(f.open) !== true) {
        out.push({id, status: 'CLOSED'} as LiveData);
        continue;
      }

      const queueTimeId = fsId(f.queueTimeId);
      const minutes = queueTimeId !== undefined ? waits.get(queueTimeId) : undefined;

      if (minutes === undefined) {
        // Open per the CMS but no usable counter reading: report OPERATING
        // without a queue rather than inventing a zero-minute wait.
        out.push({id, status: 'OPERATING'} as LiveData);
        continue;
      }

      out.push({
        id,
        status: 'OPERATING',
        queue: {STANDBY: {waitTime: minutes}},
      } as LiveData);
    }

    out.push(...this.buildShowLiveData(shows, date, now, operatesToday, outsideOperatingHours));

    return out;
  }

  /**
   * Today's performances for each published show.
   *
   * The timetable is keyed by WEEKDAY, not by date — a recurring pattern with no
   * notion of the calendar — so on its own it would describe Saturday's parade
   * on a Saturday in the closed season. It is therefore gated on the DATE: a day
   * the park does not operate publishes no performances at all.
   *
   * The gate is deliberately NOT the instant-level `outsideOperatingHours` used
   * for rides. Times are reference information about the day, useful at 09:00
   * before the gates open and at 22:00 after they shut; gating them on the
   * moment meant this park carried no showtimes for roughly fourteen hours out
   * of every twenty-four, with all thirteen shows appearing at once at 10:00.
   * `status` still reflects the instant, so a show outside operating hours reads
   * CLOSED while its day's times stay published.
   *
   * Performances outside the day's published hours are published as stated. The
   * timetable and the calendar are separate documents that genuinely disagree —
   * a Tuesday parade sits at 20:15 against a 20:00 close, and the 19:00 shows
   * sit an hour past the 18:00 close most of the autumn calendar uses — and the
   * park's own timetable is the authority on its own showtimes. A closing parade
   * running after the stated close is normal; the calendar's close is not a
   * fence to censor the timetable with. The only question this code asks of the
   * calendar is whether the park operated at all today.
   *
   * A show with no performances today is CLOSED and carries no `showtimes` key
   * (an empty array is not the house convention), so a weekend-only show still
   * reports honestly on a Tuesday instead of vanishing from the feed.
   *
   * Shows with no usable name are skipped, matching `buildEntityList`. The two
   * must agree: a live row whose entity was never published is an orphan the
   * base class does not filter, and it would ship on every poll.
   */
  private buildShowLiveData(
    shows: FsDoc[],
    date: string,
    now: Date,
    operatesToday: boolean,
    outsideOperatingHours: boolean,
  ): LiveData[] {
    const weekday = parkLocalWeekday(now, this.timezone);
    const nowMs = now.getTime();
    const out: LiveData[] = [];
    let unreadableAgendas = 0;
    const onUnreadableAgenda = () => { unreadableAgendas++; };

    for (const doc of shows) {
      if (!this.displayNameFor(doc)) continue;
      const id = showEntityIdFromDoc(doc);

      const slots = operatesToday ? showSlotsForDate(doc, date, weekday, onUnreadableAgenda) : [];
      if (slots.length === 0) {
        out.push({id, status: 'CLOSED'} as LiveData);
        continue;
      }

      // fsId, not fsString: `duration` is a string on every document today, but
      // the same field elsewhere in this CMS appears as integerValue too, and
      // reading only one shape would silently null every end time.
      const duration = parseDurationMinutes(fsId(doc.fields?.duration));
      const showtimes = buildShowtimes(slots, date, this.timezone, duration);

      out.push({
        id,
        status: outsideOperatingHours ? 'CLOSED' : showStatusFromShowtimes(showtimes, nowMs),
        showtimes,
      } as LiveData);
    }

    if (unreadableAgendas > 0) {
      console.warn(
        `[${this.constructor.name}] ${unreadableAgendas} show agenda(s) have entries but no DDMMYYYY date key — ` +
        `publishing their weekday timetable instead`,
      );
    }

    return out;
  }

  // ==========================================================================
  // Schedules
  // ==========================================================================

  protected async buildSchedules(): Promise<EntitySchedule[]> {
    const periods = await this.getCalendarPeriods();
    const index = buildScheduleIndex(periods);

    const schedule: EntitySchedule['schedule'] = [...index.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, hours]) => ({
        date,
        type: 'OPERATING',
        openingTime: constructDateTime(date, hours.open, this.timezone),
        closingTime: constructDateTime(date, hours.close, this.timezone),
      }));

    return [{id: PARK_ID, schedule} as EntitySchedule];
  }
}

/** The document id portion of a Firestore document path. */
function firestoreDocId(doc: FsDoc): string {
  return doc.name.split('/').pop() || doc.name;
}

/** Stable entity id derived from the Firestore document path. */
function entityIdFromDoc(doc: FsDoc): string {
  return `${DESTINATION_ID}-${firestoreDocId(doc)}`;
}

/**
 * Stable entity id for a show.
 *
 * Namespaced by collection because a Firestore document id is only unique
 * *within* its collection: `shows/abc` and `attractions/abc` are different
 * documents, and an unprefixed id would let a show silently overwrite a ride.
 * Attractions keep their existing unprefixed ids, which are already published.
 */
function showEntityIdFromDoc(doc: FsDoc): string {
  return `${DESTINATION_ID}-show-${firestoreDocId(doc)}`;
}
