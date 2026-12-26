---
name: implementing-parks
description: Use when implementing a new theme park destination in TypeScript, given API documentation, HAR dumps, or cURL requests. Also use when modifying existing park implementations or debugging park data output issues.
---

# Implementing Theme Parks

Build a Destination class that fetches entities (rides, shows), live data (wait times, statuses, queues), and schedules (operating hours) from a park's API.

## Input

You'll typically receive one or more of:
- **cURL requests** intercepted from the park's mobile app (most common)
- **HAR dump** from browser/proxy capture
- **API documentation** (rare — most park APIs are undocumented)
- **Existing JS implementation** in `lib/parks/` to reference

### HAR Analysis Tool

`npm run har -- <harfile>` parses a HAR capture and prints all API hosts and endpoints in a clean summary. Useful flags:

```bash
npm run har -- session.har                     # Summary: all hosts + endpoints
npm run har -- session.har --host api.park.com # Detailed request/response for one host
npm run har -- session.har --dump ./responses  # Save response bodies to files
```

Use this before reading the JS implementation — it's faster for identifying the active endpoints. The `--host` flag is essential for inspecting request bodies, headers, and response shapes without manually grepping through raw JSON.

## Analysis Checklist

Before writing code, identify from the input:

1. **Endpoints** — what URLs, what HTTP methods
2. **Auth** — API keys, tokens, OAuth, app version headers, client certificates
3. **Entity source** — which endpoint returns the list of rides/shows (POI data)
4. **Live data source** — which endpoint returns wait times/statuses
5. **Schedule source** — which endpoint returns operating hours (often a different domain)
6. **Response shapes** — document the JSON structure, field names, nesting
7. **Language** — does the API support multiple languages? Via query param or header?
8. **Timezone** — what timezone does the park operate in?
9. **Entity ID format** — what format are IDs in? Must match JS for backwards compatibility
10. **Optional sources** — which data comes from another host than the wait times (prices, passes, a second ride state)? See "An optional source is not the live data" below

## File Structure

```
src/parks/<parkname>/<parkname>.ts    # Single file per destination
src/parks/<parkname>/__tests__/       # Tests if needed
```

**Framework pattern** (multiple parks sharing one API): single file with base class + subclasses:
```
src/parks/<framework>/<framework>.ts  # Base class + subclasses in one file
```

## Implementation Order

### 1. Scaffold

```typescript
import {Destination, DestinationConstructor} from '../../destination.js';
import {cache} from '../../cache.js';
import {http, HTTPObj} from '../../http.js';
import {inject} from '../../injector.js';
import config from '../../config.js';
import {destinationController} from '../../destinationRegistry.js';
import {Entity, LiveData, EntitySchedule} from '@themeparks/typelib';
import {constructDateTime, formatInTimezone, addDays} from '../../datetime.js';
import {TagBuilder} from '../../tags/index.js';
import {decodeHtmlEntities, stripHtmlTags} from '../../htmlUtils.js';

// @destinationController automatically applies @config to the class.
// Use @config on individual properties for env var resolution.
@destinationController({ category: 'ParkName' })
export class ParkName extends Destination {
  @config apiKey: string = '';
  @config timezone: string = 'America/New_York';

  constructor(options?: DestinationConstructor) {
    super(options);
    this.addConfigPrefix('PARKNAME');
  }
```

Config properties become env vars: `PARKNAME_APIKEY`, `PARKNAME_TIMEZONE`, etc.

### 2. Header Injection

One `@inject` per hostname. Preserve existing headers with spread. Use dynamic hostname from config:

```typescript
@inject({
  eventName: 'httpRequest',
  hostname: function() { return hostnameFromUrl(this.apiBase); },
})
async injectHeaders(req: HTTPObj): Promise<void> {
  req.headers = {
    ...req.headers,
    'x-api-key': this.apiKey,
    'user-agent': 'okhttp/5.1.0',
  };
}
```

**Priority and parallel execution:** Injectors with the same `priority` value run in **parallel**. If two injectors both do `req.headers = { ...req.headers, ... }`, the second spread wins and drops the first injector's additions. Give them different priorities so they run sequentially:

```typescript
// priority 1 runs first — sets signing headers
@inject({ eventName: 'httpRequest', hostname: ..., priority: 1 })
async injectSigning(req: HTTPObj): Promise<void> { ... }

// priority 2 runs second — sees signing headers already in req.headers
@inject({ eventName: 'httpRequest', hostname: ..., priority: 2 })
async injectAuth(req: HTTPObj): Promise<void> { ... }
```

Lower number = higher priority (runs first). Default is 0.

### 3. HTTP Methods

Pattern: `@http` fetch method returns HTTPObj, `@cache` wrapper calls it and parses response. Add `healthCheckArgs` for endpoints with parameters so `npm run health` can test them:

```typescript
@http({ cacheSeconds: 43200 })  // 12h for entity data
async fetchPOI(): Promise<HTTPObj> {
  return { method: 'GET', url: `${this.apiBase}/poi`, options: { json: true } } as any as HTTPObj;
}

@http({ cacheSeconds: 43200, healthCheckArgs: ['{year}', '{month}'] })  // Test with current date
async fetchCalendar(year: number, month: number): Promise<HTTPObj> {
  return { method: 'GET', url: `${this.apiBase}/calendar/${year}/${month}`, options: { json: true } } as any as HTTPObj;
}

@cache({ ttlSeconds: 43200 })
async getPOI(): Promise<any[]> {
  const resp = await this.fetchPOI();
  const data = await resp.json();
  return data?.results || [];
}
```

**healthCheckArgs template variables:** `{year}`, `{month}`, `{today}` (YYYY-MM-DD), `{yyyymmdd}`, `{yyyymm}`, `{date+N}` (N days from now).

**Cache TTL guidelines:**
- Entity/POI data: 12h (`43200`)
- Live wait times: 1min (`60`)
- Schedules/calendar: 12h (`43200`)
- Auth tokens: dynamic via callback
- Any fixed lifetime can be replaced at runtime by `{CLASSNAME}_{METHODNAME}_CACHESECONDS`, e.g. `MYPARK_FETCHCALENDAR_CACHESECONDS=600`; do not lower a TTL in code for one consumer

**Estimate the requests per day, and put the number in the PR.** For each endpoint, per park:

`calls per refresh × (86400 / cache lifetime in seconds) × (1 + retries)`

Count a call per date, page or sub-park separately. The last factor is the worst case, when every attempt fails. The formula only holds if failures are cached too: a method that throws stores nothing, so it runs again on every refresh.

Example: a price list and a ride list, each cached for 5 minutes, are 2 × 288 = 576 requests a day, and 1,152 if every one fails and is retried once. Asked only while a ride is open, a 10-hour day takes 240.

So skip optional data while nothing would be published from it: return early unless an entry in the live data is `OPERATING`. Decide that from the live data, not from the calendar, and keep polling the wait times themselves, because parks open outside their published hours.

**Cache serialization:** Only JSON-safe types survive caching. Do NOT cache `Set`, `Map`, or `Date` objects — use arrays, `Record<string, true>`, or ISO strings instead.

### 4. Entity Building

Override `buildEntityList()` and `getDestinations()`:

```typescript
async getDestinations(): Promise<Entity[]> {
  return [{ id: 'parkresort', name: 'Park Resort', entityType: 'DESTINATION',
    timezone: this.timezone, location: { latitude: 0, longitude: 0 } } as Entity];
}

protected async buildEntityList(): Promise<Entity[]> {
  const poi = await this.getPOI();
  const parkEntity: Entity = { id: 'park', name: 'Park', entityType: 'PARK',
    parentId: 'parkresort', destinationId: 'parkresort', timezone: this.timezone } as Entity;

  const attractions = this.mapEntities(poi.filter(p => p.type === 'ride'), {
    idField: 'id',
    nameField: 'name',
    entityType: 'ATTRACTION',
    parentIdField: () => 'park',
    destinationId: 'parkresort',
    timezone: this.timezone,
    locationFields: { lat: 'latitude', lng: 'longitude' },
    transform: (entity, item) => {
      entity.tags = [/* TagBuilder calls */];
      return entity;
    },
  });

  return [parkEntity, ...attractions];
}
```

**Do not emit a `TagBuilder.location(...)` that duplicates the entity's primary coordinate.** `locationFields` already puts that lat/lng on `entity.location`. LOCATION tags are only for *additional* named sub-points (e.g. a separate single-rider entrance or exit with distinct coordinates). If the source API only gives you one point, stop at `locationFields` — no tag needed. See `src/tags/TAG_DEVELOPMENT_GUIDE.md` §"When to Emit a LOCATION Tag".

### 5. Live Data

```typescript
protected async buildLiveData(): Promise<LiveData[]> {
  const waitTimes = await this.getWaitTimes();
  return waitTimes.map(entry => {
    const status = this.mapStatus(entry.state);
    const ld: LiveData = { id: String(entry.id), status } as LiveData;
    if (status === 'OPERATING' && entry.waitTime != null) {
      const wt = Number(entry.waitTime);
      if (Number.isFinite(wt)) {
        ld.queue = { STANDBY: { waitTime: wt } };
      }
    }
    return ld;
  });
}
```

**waitTime must be a finite number or null/undefined — never a string.** The base class `getLiveData()` sanitises output and replaces any non-numeric waitTime with `null`, but always validate at the source too. The base class guard is a safety net, not an excuse to skip validation.

#### A present value is not a current value

The most expensive class of bug in this library is reading a field that means
*"scheduled today"* or *"last known"* as if it meant *"true right now"*. It has
been shipped three times in one park family (parksapi #313, #316, #317), each
time looking obviously correct in review.

Before mapping any field to a status, ask three questions of the real payload —
sampled **overnight and during opening hours**, because the daytime shape alone
will not show you the bug:

1. **Does the feed distinguish "no data" from "closed"?** Many do, in a field
   you are not reading. SeaWorld publishes `Minutes: -1` for both, and the
   difference lives in a separate `Status` string that is empty for one and
   populated for the other. Mapping the sentinel straight to `CLOSED` mislabelled
   45% of rides and, worse, meant a ride already showing `CLOSED` produced **no
   visible change at the moment it actually closed** — the event never reached
   consumers at all.

2. **Does the feed clear values at close, or keep serving them?** Check after
   closing time. SeaWorld does neither cleanly: it drops rides to `0` and keeps
   *refreshing* that `0` all night, and separately freezes older values in place
   for hours. A staleness check cannot see the first; a value check cannot see
   the second.

3. **Does a list mean "today" or "now"?** A showtimes array is usually the whole
   day's schedule, served from midnight. Length > 0 means the show runs today,
   not that it is on stage.

When a value is ambiguous in isolation, resolve it against whether the park is
operating rather than trying to judge the value alone. **But never let a
schedule suppress live data.** Parks open early, run private hires and sell
extra ticketed hours, none of which reach the published calendar — and
publishing `CLOSED` for a ride that is visibly reporting a queue is worse than
the stale value you were trying to remove. Let a live reading override the
calendar, and use the calendar only where you have no reading at all.

Two practical notes if you build something like this:

- **Timestamps may not be in the park's timezone.** SeaWorld stamps every park
  in US Eastern regardless of where the park is, which reads as a three-hour
  error at a Pacific park and looks like corrupt data until you check all of
  them together.
- **Test the whole freshness band.** If every fixture is the same age, inverting
  the comparison passes the entire suite. Include one comfortably inside the
  window, one outside, and one slightly in the future.

#### An optional source is not the live data

Prices, passes or a second ride state often come from another host. When that
host is slow or down, the wait times must still go out, on time and correct.

1. **Bound the wait.** `buildLiveData()` returns only when everything it awaits
   has. A request times out after 30 seconds by default, so one retry makes that
   about a minute. Leave `retries` at its default of 0 for an optional source and
   give up after about 10 seconds: set a timeout on the request if `HTTPOptions`
   (`src/http.ts`) has one, else race the read in `buildLiveData()`.
   `HTTP_TIMEOUT_MS` is no substitute, it changes every request in the process.

   ```typescript
   const {prices} = await Promise.race([
     this.loadPrices(),  // never rejects, see 2
     new Promise<{prices: null}>((resolve) => setTimeout(() => resolve({prices: null}), 10_000)),
   ]);
   ```

2. **Catch the failure where the source is read, and keep it apart from "nothing
   there".** Return `null` for "could not be read" and `[]` for "nothing on
   sale". A `catch` that returns `[]` inside a `@cache` method stores the failure
   as a good answer for the whole TTL.

3. **Cache the failure as a failure.** If it is not cached, every refresh waits
   for the broken host again. Wrap the result in an object, because the cache
   does not serve a stored `null`, and choose the TTL with `callback`:
   `@cache({callback: ({prices}) => (prices === null ? 300 : 60)})`.

4. **Unknown is not available.** Leave the value out when a request it depends on
   failed. If the price list loads but the ride states do not, a full ride cannot
   be told from one on sale, so publish no `PAID_RETURN_TIME` for it, not
   `AVAILABLE`. Watch for a default that turns a missing state into a good one
   (`state !== 'full'` is true for `undefined`).

`loadQuickPasses()` in `src/parks/phantasialand/phantasialand.ts` does 2 and 3.
Test each source failing on its own: the wait times are still there, and the
value that depended on it is not.

### 6. Schedules

Use `constructDateTime()` for building timezone-aware ISO strings from date + time:

```typescript
protected async buildSchedules(): Promise<EntitySchedule[]> {
  const calendar = await this.getCalendar();
  const schedule = calendar.map(day => ({
    date: day.date,
    type: 'OPERATING',
    openingTime: constructDateTime(day.date, day.open, this.timezone),
    closingTime: constructDateTime(day.date, day.close, this.timezone),
  }));
  return [{ id: 'park', schedule } as EntitySchedule];
}
```

**An entry's `type` is one of the five the schedule definition has:** `OPERATING`,
`TICKETED_EVENT`, `PRIVATE_EVENT`, `EXTRA_HOURS`, `INFO`. `OPERATING` is the park's
open hours, and it is the one open/closed logic counts, so a day the park is open
needs one. An event on that day is normally its own `INFO` or `TICKETED_EVENT`
entry beside it. The exception is a feed that gives only the event's window: Parc
Asterix publishes a session that crosses midnight as a `TICKETED_EVENT` with no
`OPERATING`, so look at what the park's own page shows for that day before adding
one. A type outside the five (`PARK_OPEN` was one) has no defined meaning to
whatever reads the schedule; `getSchedules()` keeps the entry and logs a warning,
so it is on the park to get it right.

What keeps it right is the compiler, so give it something to check. Type the array
that feeds `schedule` as `EntitySchedule['schedule']`, never `any[]` or entries
with `type: string`, and build the type from a string literal or a
`ScheduleTypeEnum` member (`type: ScheduleTypeEnum.OPERATING` is the safest
spelling, and a member that does not exist fails to compile).
`src/__tests__/scheduleTypeLiterals.test.ts` then fails the build on: an entry
literal whose type is not one of the five or cannot be read from source; a
`{id, schedule}` whose entries are typed `string` or `any`; and a late
`x.type = ...` that sets something else. It cannot see an entry built where none
of those apply, or a cast such as `x as ScheduleType` that hides a wider value.
An assignment to a property called `type` that is not a schedule entry takes a
`schedule-type-ok: <reason>` comment.

**Never derive "today" from `toISOString()`.** That gives the UTC day, which is
not the park's day for several hours of every evening — 4-7h behind for US
parks, ahead for Asia-Pacific. A request keyed on it silently asks for the wrong
date, and only during opening hours, so it looks fine whenever you check it.

```typescript
// WRONG — UTC day. After 20:00 Eastern this is already tomorrow.
const today = new Date().toISOString().slice(0, 10);

// RIGHT — the park's own calendar day.
const today = formatDate(new Date(), this.timezone);
```

This has been shipped twice (`enchantedparks`, and SeaWorld in #314, where every
show published the next day's showtimes through the evening event window).
`src/__tests__/utcDateTrap.test.ts` now fails the build on it. Deliberate UTC
arithmetic on a date that is *already* a calendar day is fine — anchor at
`T00:00:00Z`, add days, read it back — and opts out with a `utc-date-ok:`
comment giving the reason.

## Validation

### Health Check
```bash
npm run health                          # All parks — tests every @http endpoint
npm run health -- parkname              # Single park
npm run health -- --category Disney     # Category
```

### Comparison Harness
```bash
npm run harness -- capture parkname     # Capture JS snapshot (if JS exists)
npm run harness -- compare parkname     # Compare TS vs snapshot
```

**Before capturing, add the JS class name to `src/harness/parkMapping.ts`** — the harness won't find the park otherwise.

**Legacy JS may be broken at capture time.** Many older JS implementations scrape HTML pages that have since changed, rely on `cheerio`/`moment` patterns, or hit APIs that have moved. A failed capture (`jsRunner error`) is common and expected — it means the JS output is unavailable for diff, not that your TS implementation is wrong. Continue without a snapshot and verify manually with `npm run dev`.

### Manual Test
```bash
npm run dev -- parkname -v              # Full test
npm run dev -- parkname --skip-live-data --skip-schedules -v  # Entities only
npm run dev -- parkname --clear-cache   # Clear SQLite cache for this park, then test
npm run dev -- parkname --dump-http     # Dump all HTTP responses to ./http-dump.jsonl
npm run dev -- parkname --dump-http -   # Dump to stdout (pipe to jq for inspection)
```

**`--dump-http`** is the fastest way to inspect raw API responses during development — one JSONL line per request with url, status, className, methodName, and full response body. Auth headers are stripped.

## Shared Utilities

### `constructDateTime(dateStr, timeStr, timezone)`
Builds ISO 8601 from "YYYY-MM-DD" + "HH:mm" (or "HH:mm:ss") + timezone. **Always use this instead of manual offset construction.** Handles DST correctly.

```typescript
constructDateTime('2024-07-15', '10:00', 'Europe/Amsterdam')
// → "2024-07-15T10:00:00+02:00"
```

### `decodeHtmlEntities(str)` / `stripHtmlTags(str)`
Clean HTML from API responses. Import from `../../htmlUtils.js`.

```typescript
const name = decodeHtmlEntities(stripHtmlTags('<p>Tom &amp; Jerry&#x27;s</p>'));
// → "Tom & Jerry's"
```

### `formatDate(date, timezone?)`
Format a Date as `YYYY-MM-DD`. Use instead of verbose `getFullYear() + padStart(getMonth()+1) + padStart(getDate())`.

```typescript
formatDate(new Date())                              // → "2026-04-01"
formatDate(new Date('2026-03-31T23:00:00Z'), 'Europe/Amsterdam') // → "2026-04-01" (next day in Amsterdam)
```

### `localFromFakeUtc(fakeUtcStr, timezone)`
Convert "fake UTC" timestamps (local time encoded as UTC) to correctly-offset ISO strings. Many park APIs (SeaWorld, etc.) return timestamps ending in `Z` that actually represent local time.

```typescript
localFromFakeUtc('2026-04-01T09:00:00Z', 'America/New_York')
// → "2026-04-01T09:00:00-04:00"
```

### `hostnameFromUrl(url)`
Extract hostname from a URL string for `@inject` filters. Replaces the `getApiHostname()` private method that was duplicated in every park.

```typescript
import {hostnameFromUrl} from '../../datetime.js';

@inject({
  eventName: 'httpRequest',
  hostname: function() { return hostnameFromUrl(this.apiBase); },
})
```

### `createStatusMap(config, options)`
Declarative status mapping with unknown-state logging. Import from `../../statusMap.js`.

```typescript
import {createStatusMap} from '../../statusMap.js';
const mapStatus = createStatusMap({
  OPERATING: ['open', 'opened'],
  DOWN: ['temp closed', 'temp closed due weather'],
  CLOSED: ['closed', 'not scheduled', ''],
  REFURBISHMENT: ['maintenance'],
}, { parkName: 'MyPark' });
```

**If the park is closed during HAR capture**, status codes in the live-data response are typically null or empty strings — the real values (e.g. Korean/Japanese status text) only appear when the park is open. In this case, include any status strings you can identify from the API docs or JS source, keep `defaultStatus: 'CLOSED'`, and rely on the built-in unknown-status logging to surface new values at runtime. Include an empty string `''` as a known CLOSED value so the null/empty case doesn't trigger a spurious warning.

## Tips & Tricks

### No Hardcoded URLs or Secrets
All API URLs, keys, tokens, and credentials go in `@config` properties with **empty defaults**. Values come from env vars at runtime. This includes API base URLs, calendar URLs, client IDs/secrets, auth tokens — even if "publicly available" (e.g., from a website JS bundle).

This rule also applies to **comments** — do not document specific API URLs or keys in the source file. The `.env` file is the right place for these values; the source code should only describe what the park does, not where its API lives.

**App version strings** are the exception — these can have sensible defaults since they're not secrets:
```typescript
@config apiBase: string = '';           // URL → empty, value in .env
@config clientId: string = '';          // credential → empty, value in .env  
@config appVersion: string = '4.1.10'; // version → default OK, overridable via env
```

### Entity IDs — Backwards Compatibility
Entity IDs must match the JS implementation exactly — ThemeParks.wiki references entities by ID. Always verify with `npm run harness -- compare parkname`.

### Entity IDs Must Be Strings
Even if the API returns numbers: `id: String(apiId)`.

### AttractionType Import
`AttractionType` is exported from `@themeparks/typelib` as `AttractionTypeEnum` (not from `parkTypes.js`):

```typescript
import {AttractionTypeEnum} from '@themeparks/typelib';
// ...
attractionType: AttractionTypeEnum.RIDE,
```

There is no `AttractionType` export in `../../parkTypes.js` — that file re-exports from `@themeparks/typelib` and only adds project-specific enums like `QueueType`. Always import `AttractionTypeEnum` directly from `@themeparks/typelib`.

### Numeric Values from External APIs

**Never use `isNaN()` to validate numbers from API responses.** JS coercion makes `isNaN("")` return `false` (because `Number("")` is `0`), allowing empty strings through as zero. This caused a production outage.

Use instead:
- **`Number.isFinite(x)`** — rejects `NaN`, `Infinity`, non-numbers, and empty strings. Use after `Number(x)` coercion.
- **`parseInt()`/`parseFloat()`** — safe for string→number conversion since they return `NaN` for empty strings. Can then check with `isNaN()` or `Number.isFinite()`.

```typescript
// WRONG — isNaN("") returns false, waitTime becomes 0
const wt = Number(apiValue);
if (!isNaN(wt)) { /* "" passes as 0 */ }

// RIGHT
const wt = Number(apiValue);
if (Number.isFinite(wt)) { /* "" correctly rejected */ }

// ALSO RIGHT — parseInt("") returns NaN
const wt = parseInt(apiValue, 10);
if (!isNaN(wt)) { /* safe because parseInt("") → NaN */ }
```

### Coordinates as Strings
Some APIs return lat/lng as strings. Always `Number()` before passing to location fields, and verify with `Number.isFinite()` to avoid 0,0 coordinates from empty strings.

### @config Inheritance (Framework Pattern)
For framework parks (base class + subclasses): the base class has `@config` for shared properties, subclasses use `@destinationController` (which auto-applies `@config`). Each subclass adds its own config prefix:

```typescript
@config
class FrameworkBase extends Destination {
  @config sharedToken: string = '';
  constructor(options?) { super(options); this.addConfigPrefix('SHARED'); }
}

@destinationController({ category: 'MyPark' })
export class ParkA extends FrameworkBase {
  constructor(options?) { super(options); this.addConfigPrefix('PARKA'); }
}
```

### Cache Key Collisions
Framework parks sharing a base class MUST implement `getCacheKeyPrefix()`:

```typescript
getCacheKeyPrefix(): string {
  return `framework:${this.parkId}`;
}
```

### Virtual Queues / Return Times
Use base class helpers. Three patterns:

```typescript
// Calculated window (Efteling pattern)
const window = this.calculateReturnWindow(waitMinutes, { windowMinutes: 15 });
liveData.queue.RETURN_TIME = this.buildReturnTimeQueue('AVAILABLE', window.start, window.end);

// Explicit time slots (DLP pattern)
liveData.queue.RETURN_TIME = this.buildReturnTimeQueue('AVAILABLE', slotStart, slotEnd);

// State-only, no windows (TDR pattern — Priority Pass / Premier Access)
liveData.queue.RETURN_TIME = { state: 'AVAILABLE', returnStart: null, returnEnd: null };
```

### Paid Return Time with Pricing (DLP pattern)
```typescript
liveData.queue.PAID_RETURN_TIME = {
  state: available ? 'AVAILABLE' : 'FINISHED',
  returnStart: startTime, returnEnd: endTime,
  price: { currency: 'EUR', amount: priceInCents },
};
```

### Single Rider Queues
Some APIs return separate entries. Two-pass pattern: first pass collects alternates, second pass merges into parent.

### Express / Paid Standby
```typescript
ld.queue.PAID_STANDBY = { waitTime: null };
```
Watch for sentinel values (Universal uses `995` for "unavailable").

### Standby Pass Pattern (Shanghai Disney)
Entities with "(Standby Pass Required)" in name aren't separate entities — fold into parent's RETURN_TIME queue.

### Token Invalidation Recovery (USS pattern)
Some APIs allow only one active session per device — obtaining a new token invalidates all prior tokens for the same device ID. A cached token then triggers 401s on every request until the cache expires.

Fix: register an `httpError` inject that clears the cached token and nullifies the response on 401. Setting `req.response = undefined` makes the framework treat the failure as a retryable network error rather than a terminal 4xx:

```typescript
@inject({
  eventName: 'httpError',
  hostname: function() { return hostnameFromUrl(this.apiBase); },
  tags: {$nin: ['auth']},  // don't loop on the auth endpoint itself
} as any)
async injectTokenRefresh(req: HTTPObj): Promise<void> {
  if (req.response && req.status === 401) {
    CacheLib.delete(`${this.constructor.name}:getToken:[]`);
    req.response = undefined as any; // treat as network error → framework retries
  }
}
```

Also add `retries: 1` to the fetch methods so the retry actually happens:
```typescript
@http({retries: 1} as any)
async fetchData(): Promise<HTTPObj> { ... }
```

The guard `req.response &&` is important — on the retry itself, `req.response` may already be undefined, and calling `req.status` on a missing response throws.

### HTML Scraping Gotchas
- Match both `value='...'` and `value="..."` in regex
- Decode HTML entities before JSON.parse: use `decodeHtmlEntities()`
- Calendar URLs change — make them configurable via env vars

### Schedule Batching
Some APIs time out on large day ranges. Batch in 7-day chunks (HFE pattern):

```typescript
for (let i = 0; i < 9; i++) {
  const startDate = addDays(now, i * 7);
  const resp = await this.fetchSchedule(formatDate(startDate));
  allDays.push(...resp);
}
```

### GraphQL APIs (DLP pattern)
POST to query endpoint with `x-application-id` and `x-request-id` headers. Fetch entities and per-date schedules separately.

### Dynamic Park Discovery (Six Flags pattern)
Firebase Remote Config → park list. Single class serves all parks. Entity IDs include park code prefix.

### Device Registration (TDR pattern)
Bootstrap device ID via POST, cache for weeks. Send as header on subsequent requests. Handle 400 (version enforcement) by refreshing app version.

## Quick Reference

| What | Decorator | TTL | Notes |
|------|-----------|-----|-------|
| Entity data (POI) | `@http` + `@cache` | 12h | Rarely changes |
| Wait times | `@http` + `@cache` | 1min | Real-time |
| Calendar/schedules | `@http` + `@cache` | 12h | Per month/date |
| Auth tokens | `@cache` with callback | Dynamic | Refresh before expiry |
| Header injection | `@inject` | N/A | Per hostname, dynamic |
| Entity mapping | `mapEntities()` | N/A | Declarative config |
| Virtual queues | `buildReturnTimeQueue()` | N/A | Base class helper |
| DateTime construction | `constructDateTime()` | N/A | Timezone-aware ISO |
| Date formatting | `formatDate()` | N/A | YYYY-MM-DD from Date |
| Fake UTC conversion | `localFromFakeUtc()` | N/A | UTC-encoded local → ISO |
| Hostname extraction | `hostnameFromUrl()` | N/A | For @inject filters |
| HTML decoding | `decodeHtmlEntities()` | N/A | From htmlUtils.js |
| Status mapping | `createStatusMap()` | N/A | From statusMap.js |
| Tags | `TagBuilder.*()` | N/A | Static factory methods |

### User-Agent Headers
A default User-Agent (`parksapi/2.0`, configurable via `DEFAULT_USER_AGENT` env var) is sent on all HTTP requests. A park whose endpoint expects a different User-Agent sets it via `@inject` headers.

### Form-Encoded vs JSON POST Bodies
Check whether the API expects `application/json` or `application/x-www-form-urlencoded`. The JS library used `needle` which defaults to form-encoding for object bodies. Use `URLSearchParams` for form-encoded:
```typescript
const params = new URLSearchParams({key: 'value', num: String(123)});
return {
  method: 'POST', url: '...', body: params.toString(),
  headers: {'Content-Type': 'application/x-www-form-urlencoded'},
  options: {json: false},
} as any as HTTPObj;
```

**JSON POST bodies: pass an object, not a string.** When `options.json = true`, the framework calls `JSON.stringify(body)` internally. If you pre-stringify (e.g. `body: JSON.stringify({...})`), the body gets double-serialised into a JSON-encoded string and the server returns 400. Always pass a plain object:
```typescript
// ✅ Correct
return { method: 'POST', url: '...', body: { key: 'value' }, options: {json: true} } as any as HTTPObj;

// ❌ Wrong — double-serialised, causes 400
return { method: 'POST', url: '...', body: JSON.stringify({ key: 'value' }), options: {json: true} } as any as HTTPObj;
```

### Binary Downloads (ZIP files)
For endpoints returning binary data (ZIP, images), set `options: {json: false}` and `'accept-encoding': 'identity'` to prevent double-decompression. Use `resp.arrayBuffer()` then `Buffer.from(ab)` for adm-zip. Do NOT use `@http` caching for binary responses — the HTTP cache stores text, which corrupts binary data.

### 303 Redirect Handling
`makeHttpRequest` does NOT follow redirects. For APIs that return 303 with a `Location` header (e.g., Attractions.io `/data`), read the header and make a second request manually.

### SQLite Entity Store (Attractions.io pattern)
For parks that download ZIP/database entity packs, use the `attractionsio_entities` SQLite table pattern instead of caching giant JSON blobs. See `src/parks/attractionsio/attractionsiov1.ts` for the diff/upsert approach with soft-delete tracking.

### OAuth Client Credentials
For parks using OAuth2 (e.g., Europa-Park), POST to the token endpoint with `grant_type=client_credentials` as form-encoded body. Cache the token with dynamic TTL from `expires_in`. Use `tags: ['auth']` to exclude the token endpoint from Bearer injection.

## Reference Implementations

- **Universal** (`src/parks/universal/universal.ts`) — Complex: multi-park resort, auth tokens, VQ, Express Pass
- **Efteling** (`src/parks/efteling/efteling.ts`) — Moderate: multi-language, virtual queue, calendar schedules, restaurants
- **DLP** (`src/parks/dlp/disneylandparis.ts`) — GraphQL API, paid return times with pricing, single rider
- **TDR** (`src/parks/tdr/tokyodisneyresort.ts`) — Device registration, app version tracking, Priority Pass
- **Shanghai** (`src/parks/shdr/shanghaidisneyresort.ts`) — Version compare API, standby pass pattern
- **Six Flags** (`src/parks/sixflags/sixflags.ts`) — Firebase config, dynamic park discovery, 25+ parks
- **Parcs Reunidos** (`src/parks/parcsreunidos/parcsreunidos.ts`) — Framework: base class + 5 subclasses, HTML calendar scraping
- **HFE** (`src/parks/hfe/hfe.ts`) — Framework: 4 parks, configurable categories, name-based wait time matching
- **Cedar Fair** (`src/parks/cedarfair/attractionsio.ts`) — Framework: API-discovery, 12 parks
- **Attractions.io v1** (`src/parks/attractionsio/attractionsiov1.ts`) — Framework: 16 parks, SQLite entity store, ZIP data packs, form-encoded auth
- **TE2** (`src/parks/te2/te2.ts`) — Dual ride status endpoints, Basic Auth, category-based POI discovery
- **Phantasialand** (`src/parks/phantasialand/phantasialand.ts`) — Guest-session auth, position parameter on the signage endpoint, HTML calendar
- **PortAventura** (`src/parks/portaventura/portaventura.ts`) — Mutual TLS, Strapi CMS, FTPName join
- **Parc Asterix** (`src/parks/parcasterix/parcasterix.ts`) — GraphQL persisted queries, offline ZIP/SQLite package
- **Europa-Park** (`src/parks/europapark/europapark.ts`) — OAuth2, 3 sub-parks, showlocation recursion, virtual queues
- **Toverland** (`src/parks/toverland/toverland.ts`) — Simple REST API with bearer token, monthly calendar
- **Paultons Park** (`src/parks/paultons/paultonspark.ts`) — Directus CMS, dual auth (x-token + Bearer), orms_id mapping
- **SeaWorld** (`src/parks/seaworld/seaworld.ts`) — Framework: 5 parks, public API, UTC-as-local times
- **Walibi** (`src/parks/walibi/walibi.ts`) — Framework: 4 parks, UUID entity IDs from waitingTimeName, path-slug restaurants
- **Plopsa** (`src/parks/plopsa/plopsa.ts`) — Framework: 2 parks, nested POI contains[], affine map transform (Deutschland)
- **Futuroscope** (`src/parks/futuroscope/futuroscope.ts`) — Session auth, Next.js calendar scraping
- **Universal Beijing** (`src/parks/universalbeijing/universalbeijing.ts`) — Chinese backend, gems_status codes, month+daily schedule
- **USJ** (`src/parks/usj/universalstudiosjapan.ts`) — UDX platform, OAuth2 + public CDN, fake-UTC show times, web API schedule
- **USS** (`src/parks/uss/universalsingapore.ts`) — AES-256-CBC + HMAC-SHA256 request signing, single-active-token-per-device with 401 recovery, `[Temporarily unavailable]` title prefix → DOWN status
