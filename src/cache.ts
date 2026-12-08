import {DatabaseSync} from 'node:sqlite';
import {persistentKeyExclusion} from './cacheKeys.js';
import {getEnvConfigValue} from './config.js';
import {getHttpInstanceId, type HttpCaller} from './httpProxy.js';

const CACHE_DB_PATH = process.env.CACHE_DB_PATH || './cache.sqlite';
const MAX_CACHE_ENTRIES = parseInt(process.env.CACHE_MAX_ENTRIES || '50000', 10);
const CLEANUP_INTERVAL_MS = parseInt(process.env.CACHE_CLEANUP_INTERVAL_MS || '300000', 10); // 5 minutes
// How long an expired row is kept before startCleanup() deletes it. Expired rows
// are unreachable through get(), but a reader that inspects the table directly
// (diagnostics: "what did the upstream last answer?") can still use them.
const EXPIRED_GRACE_MS = parseInt(process.env.CACHE_EXPIRED_GRACE_MS || '0', 10);
// SQLite contention is handled by PRAGMA busy_timeout=5000 (waits up to 5s for
// the lock). No application-level retry needed.

/** Options for {@link CacheLib.clearMatching}. */
export interface ClearMatchingOptions {
  /** Substring the full cache key must contain. Case-sensitive, must be non-empty. */
  contains: string;
  /** Delete nothing when more rows than this match. Default: no cap. */
  maxRows?: number;
  /** Count and group the matches without deleting them. */
  dryRun?: boolean;
}

/** Outcome of {@link CacheLib.clearMatching}. Carries no raw cache keys. */
export interface ClearMatchingResult {
  /** Live (unexpired) rows that matched, persistent state excluded. */
  matched: number;
  /** Rows deleted: 0 for a dry run, or when `capped`. */
  cleared: number;
  /** True when `matched` exceeded `maxRows`. Reported for a dry run too. */
  capped: boolean;
  /** Matched rows by `<Class>:<method or HTTP verb>`, at most 20 entries. */
  groups: Array<{group: string; rows: number}>;
}

const MAX_CLEAR_GROUPS = 20;
// The segment after the class name is a method name or an HTTP verb for every
// key the decorators build. Anything else (a custom key carrying data) is not
// echoed back: HTTP-layer keys embed the request headers, so a raw key can hold
// a credential.
const GROUP_SEGMENT = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;

const HTTP_VERB = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/;

/** Where the class name starts in a key (`Class:...` or `prefix:Class:...`). */
function classOffset(className: string, key: string): number {
  if (key.startsWith(`${className}:`)) return 0;
  const at = key.indexOf(`:${className}:`);
  return at === -1 ? 0 : at + 1;
}

// A path segment that looks like a credential: 16 or more letters, digits, `_`
// or `-` including at least one digit, after any short extension. Real tokens
// (hex, base64url) virtually always contain a digit; ordinary words and dotted
// ids do not. A heuristic, so a narrow defence in depth rather than a guarantee.
const TOKEN_SEGMENT = /^(?=.*\d)[A-Za-z0-9_-]{16,}$/;

/** `scheme://host/path` with credentials in the host and token-like path segments masked. */
function maskUrlCredentials(url: string): string {
  const parts = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(\/.*)?$/i.exec(url);
  if (!parts) return url;
  const [, scheme, authority, path = ''] = parts;
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  const masked = path
    .split('/')
    .map(segment => {
      const stem = segment.replace(/\.[A-Za-z0-9]{1,5}$/, '');
      return TOKEN_SEGMENT.test(stem) ? `*${segment.slice(stem.length)}` : segment;
    })
    .join('/');
  return scheme + host + masked;
}

/**
 * The part of a key that `clearMatching`'s substring is tested against.
 *
 * An HTTP-layer key is `Class:VERB:url:{headers}:body`, so the request headers,
 * the query string and the body are all in it, and any of them can carry a
 * credential. A caller who can choose the substring and read the match count
 * could recover one a character at a time, so for those keys only the class, the
 * verb and the URL up to its query string are searchable, with any credentials in
 * the host and token-like path segments masked. Every other key (a
 * decorated method's `Class:method:[args]`, a fixed name) is searchable whole.
 */
function searchableKey(className: string, key: string): string {
  const verbStart = classOffset(className, key) + className.length + 1;
  const verbEnd = key.indexOf(':', verbStart);
  if (verbEnd === -1 || !HTTP_VERB.test(key.slice(verbStart, verbEnd))) return key;
  const afterVerb = key.slice(verbEnd + 1);
  // The headers are always a JSON object, so they start `:{`. Without that marker
  // nothing says where the URL ends, so expose none of it.
  const headersAt = afterVerb.indexOf(':{');
  const url = headersAt === -1 ? '' : afterVerb.slice(0, headersAt);
  const query = url.search(/[?#]/);
  return key.slice(0, verbEnd + 1) + maskUrlCredentials(query === -1 ? url : url.slice(0, query));
}

/** Roll matched keys up into `<Class>:<method or verb>` counts, biggest first. */
function groupCacheKeys(className: string, keys: string[]): Array<{group: string; rows: number}> {
  const other = `${className}:(other)`;
  const counts = new Map<string, number>();
  for (const key of keys) {
    const at = classOffset(className, key);
    const segment = key.slice(at + className.length + 1).split(':', 1)[0];
    const group = GROUP_SEGMENT.test(segment) ? `${className}:${segment}` : other;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  let otherRows = counts.get(other) ?? 0;
  counts.delete(other);
  const named = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([group, rows]) => ({group, rows}));
  // Leave a slot for the roll-up when it is needed.
  const keep = otherRows > 0 || named.length > MAX_CLEAR_GROUPS ? MAX_CLEAR_GROUPS - 1 : MAX_CLEAR_GROUPS;
  for (const dropped of named.slice(keep)) otherRows += dropped.rows;
  const groups = named.slice(0, keep);
  if (otherRows > 0) groups.push({group: other, rows: otherRows});
  return groups;
}

// Track if we're in temporary mode
let isTemporaryMode = false;

// Initialize database (can be re-initialized). Assigned below, once
// openDatabase() is defined — every cache database is built through it.
let database: DatabaseSync;

export {database};

/**
 * Initialize database schema
 */
function initializeDatabase(db: DatabaseSync, skipMigration: boolean = false): void {
  // Build cache table if it doesn't exist
  db.exec(`
    CREATE TABLE IF NOT EXISTS cache(
      key TEXT PRIMARY KEY,
      value TEXT,
      timestamp INTEGER,
      lastAccess INTEGER
    ) STRICT
  `);

  // Migration: Add lastAccess column if it doesn't exist (for existing databases)
  // Skip migration for in-memory databases
  if (!skipMigration) {
    try {
      const tableInfo = db.prepare("PRAGMA table_info(cache)").all() as {name: string}[];
      const hasLastAccess = tableInfo.some(col => col.name === 'lastAccess');

      if (!hasLastAccess) {
        console.log('Migrating cache database: adding lastAccess column');
        db.exec('ALTER TABLE cache ADD COLUMN lastAccess INTEGER DEFAULT 0');
      }
    } catch (error) {
      // If migration fails, might be an old database - recreate it
      console.warn('Cache migration failed, recreating database:', error);
      db.exec('DROP TABLE IF EXISTS cache');
      db.exec(`
        CREATE TABLE cache(
          key TEXT PRIMARY KEY,
          value TEXT,
          timestamp INTEGER,
          lastAccess INTEGER
        ) STRICT
      `);
    }
  }

  // Add index on lastAccess for efficient LRU queries
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_cache_lastAccess ON cache(lastAccess)
  `);

  // Add index on timestamp for efficient cleanup
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_cache_timestamp ON cache(timestamp)
  `);

  // ── Attractions.io entity store ──────────────────────────────────
  // Normalized per-record storage replacing the old giant JSON blob in the cache table.
  // Each Item/Category/Resort gets its own row, with soft-delete tracking.
  db.exec(`
    CREATE TABLE IF NOT EXISTS attractionsio_entities (
      park_id       TEXT NOT NULL,
      record_type   TEXT NOT NULL,
      entity_id     TEXT NOT NULL,
      data          TEXT NOT NULL,
      last_version  TEXT NOT NULL,
      removed_at    INTEGER,
      updated_at    INTEGER NOT NULL,
      PRIMARY KEY (park_id, record_type, entity_id)
    ) STRICT
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS attractionsio_versions (
      park_id       TEXT PRIMARY KEY,
      version       TEXT NOT NULL,
      updated_at    INTEGER NOT NULL
    ) STRICT
  `);
}

/**
 * Apply the pragmas the cache relies on.
 *
 * WAL lets readers and writers work simultaneously, and busy_timeout waits out
 * a competing writer instead of throwing SQLITE_BUSY.
 *
 * synchronous=NORMAL: with WAL, fsync happens at checkpoints rather than per
 * commit. This is the hot HTTP-response cache — hammered during a park's
 * entity/sync sweep — and DatabaseSync is synchronous, so per-commit fsync on
 * a slow or saturated disk stalls the caller's event loop. NORMAL only risks
 * losing the last uncheckpointed cache rows on a hard crash, and those are
 * just re-fetched.
 *
 * On an in-memory database `journal_mode` stays `memory` — WAL needs a file —
 * but `busy_timeout` and `synchronous` do apply. None of the three throws
 * there, so the catch below is not for that case: it is for a real failure
 * such as another process holding the database, which would otherwise leave us
 * running on `journal_mode=delete` with `synchronous=FULL` in silence.
 *
 * @internal Exported so a test can prove the behaviour against a real on-disk
 * database. Not part of the supported package surface.
 */
export function applyPersistencePragmas(db: DatabaseSync): void {
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA busy_timeout=5000');
    db.exec('PRAGMA synchronous=NORMAL');
  } catch (err) {
    console.warn('Cache: failed to apply persistence pragmas, continuing on SQLite defaults:', err);
  }
}

/**
 * Open a cache database.
 *
 * The single construction path, so a cache database without its pragmas is not
 * a state this module can reach. Pragmas go on BEFORE the schema deliberately:
 * `initializeDatabase` runs five DDL statements, and running those under the
 * default `journal_mode=delete` + `synchronous=FULL` costs roughly eight times
 * as much on a cold start (p50 2572ms against 324ms, measured on a loaded
 * machine) — synchronously, at import time, blocking the event loop.
 *
 * @internal
 */
export function openDatabase(path: string, skipMigration: boolean = false): DatabaseSync {
  const db = new DatabaseSync(path);
  applyPersistencePragmas(db);
  initializeDatabase(db, skipMigration);
  return db;
}

database = openDatabase(CACHE_DB_PATH);

// Cleanup interval reference
let cleanupIntervalId: ReturnType<typeof setInterval> | null = null;

// Size limit enforcement runs every N inserts rather than every insert.
// At 50k entries (default MAX_CACHE_ENTRIES), the limit is rarely exceeded,
// so a SELECT COUNT(*) on every set() is wasted work.
const SIZE_CHECK_INTERVAL = 100;
let insertsSinceLastSizeCheck = 0;

/**
 * A call answered from the method cache (`@cache`, `CacheLib.wrap()`), as
 * reported to the observer set with `setMethodCacheObserver()`. The method
 * does not run and makes no HTTP request, so neither the transport nor the
 * HTTP cache observer sees such a call.
 */
export type MethodCacheHit = {
  /** The cache key, e.g. `Efteling:getPOIData:["en"]` */
  key: string;
  /**
   * Who calls the method, without `retryCount`. Empty for a
   * `CacheLib.wrap()` call that passes no caller.
   */
  caller: Omit<HttpCaller, 'retryCount'>;
  /**
   * When the cache entry expires, as a millisecond timestamp. Missing when
   * the entry expired while the hit was served, or the lookup failed.
   */
  expiresAt?: number;
};

export type MethodCacheObserver = (hit: MethodCacheHit) => void | Promise<void>;

let methodCacheObserver: MethodCacheObserver | null = null;

/**
 * Report every call served from the method cache to `observer`: a call of a
 * `@cache` method, or of `CacheLib.wrap()`, that finds a stored result and
 * so does not run the method. `null` switches the report off. A synchronous
 * observer runs as part of the hit, while an async one is not awaited. An
 * error it throws or rejects with is logged and never affects the cached
 * result.
 *
 * A call that shares the running execution of a concurrent miss for the same
 * key, from any instance, is not reported, just as neither HTTP hook sees a
 * request the `@http` in-flight deduplication answers.
 *
 * The cached value is left out, since it is the object the caller receives
 * and, for a sign-in method, a token or credentials. A synchronous observer
 * reads a copy with `CacheLib.get(hit.key)`. `caller.args` and the key, built
 * from the arguments by default and from config by some parks, can carry
 * secrets, so redact them before storing anything. An observer must not call
 * a `@cache` method or `CacheLib.wrap()`, not even through another method,
 * since a hit there calls the observer again without end.
 */
export function setMethodCacheObserver(observer: MethodCacheObserver | null): void {
  methodCacheObserver = observer;
}

/**
 * Call the observer with the hit `build()` describes. The hit is only built
 * when an observer is set, and an error while building or observing is
 * logged, so an observer never fails a call the cache answers.
 */
function notifyMethodCacheObserver(build: () => MethodCacheHit): void {
  if (!methodCacheObserver) return;
  const failed = (error: unknown) => console.warn("Method cache observer failed:", error);
  try {
    Promise.resolve(methodCacheObserver(build())).catch(failed);
  } catch (error) {
    failed(error);
  }
}

class CacheLib {
  /**
   * Enable temporary mode - use in-memory cache that doesn't persist
   * Must be called before any cache operations
   */
  static enableTemporaryMode(): void {
    if (isTemporaryMode) {
      return; // Already in temporary mode
    }

    console.log('Cache: Switching to temporary in-memory mode');
    isTemporaryMode = true;

    // Stop cleanup if running
    this.stopCleanup();

    // Create new in-memory database (skip migration — nothing to migrate)
    database = openDatabase(':memory:', true);
  }

  /**
   * Check if cache is in temporary mode
   */
  static isTemporary(): boolean {
    return isTemporaryMode;
  }

  static get(key: string): any | null {
    try {
      const stmt = database.prepare('SELECT value, timestamp FROM cache WHERE key = ?');
      const row = stmt.get(key) as {value: string, timestamp: number} | undefined;

      if (row) {
        const isExpired = Date.now() > row.timestamp;
        if (isExpired) {
          this.delete(key);
          return null;
        }

        // Update last access time for LRU — best-effort, don't fail the read
        try {
          const updateStmt = database.prepare('UPDATE cache SET lastAccess = ? WHERE key = ?');
          updateStmt.run(Date.now(), key);
        } catch {
          // LRU tracking is non-critical; stale lastAccess is acceptable
        }

        return JSON.parse(row.value);
      }
      return null;
    } catch (error) {
      console.error("Cache get error:", error);
      return null;
    }
  }

  static set<T>(key: string, value: T, ttlSeconds: number = 60): void {
    // Warn on types that don't survive JSON serialization
    if (value instanceof Set || value instanceof Map) {
      console.warn(
        `[Cache] Warning: Storing ${value.constructor.name} in cache key "${key}". ` +
        `Set/Map objects become plain objects after JSON serialization. ` +
        `Use arrays or Record<string, T> instead.`
      );
    } else if (value instanceof Date) {
      console.warn(
        `[Cache] Warning: Storing Date in cache key "${key}". ` +
        `Date objects become ISO strings after JSON serialization. ` +
        `Store as ISO string directly if that's the intent.`
      );
    }

    // JSON.stringify(undefined) returns undefined (not a string), which SQLite STRICT mode rejects.
    // It also throws on circular references. Skip storage in both cases.
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      return;
    }
    if (serialized === undefined) {
      return;
    }

    try {
      const timestamp = Date.now() + (ttlSeconds * 1000);
      const now = Date.now();

      const stmt = database.prepare('INSERT OR REPLACE INTO cache (key, value, timestamp, lastAccess) VALUES (?, ?, ?, ?)');
      stmt.run(key, serialized, timestamp, now);

      // Check if we need to evict entries after insert.
      // Only run the SELECT COUNT(*) periodically (every SIZE_CHECK_INTERVAL inserts)
      // to avoid a full table scan on every write.
      insertsSinceLastSizeCheck++;
      if (insertsSinceLastSizeCheck >= SIZE_CHECK_INTERVAL) {
        insertsSinceLastSizeCheck = 0;
        this.enforceSizeLimit();
      }
    } catch (error) {
      console.error("Cache set error:", error);
    }
  }

  static delete(key: string): void {
    try {
      const stmt = database.prepare('DELETE FROM cache WHERE key = ?');
      stmt.run(key);
    } catch (error) {
      console.error("Cache delete error:", error);
    }
  }

  /**
   * Delete cached entries.
   *
   * Like {@link clearByClassName}, this is a re-fetch and steps over
   * persistent operational state (see cacheKeys.ts). The broad gesture is the
   * one an operator reaches for when a symptom spans several destinations,
   * which is exactly when quietly discarding what we have observed does the
   * most damage. Pass `includePersistent` for a genuine full wipe.
   */
  static clear({includePersistent = false}: {includePersistent?: boolean} = {}): void {
    try {
      const {clauses, params} = includePersistent
        ? {clauses: [] as string[], params: [] as string[]}
        : persistentKeyExclusion();
      const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
      database.prepare(`DELETE FROM cache${where}`).run(...params);
    } catch (error) {
      console.error("Cache clear error:", error);
    }
  }

  static has(key: string): boolean {
    try {
      const stmt = database.prepare('SELECT 1 FROM cache WHERE key = ? AND timestamp > ?');
      const row = stmt.get(key, Date.now());
      return !!row;
    } catch (error) {
      console.error("Cache has error:", error);
      return false;
    }
  }

  /**
   * When the entry under `key` expires, as a millisecond timestamp.
   * Null when there is no live entry.
   */
  static expiresAt(key: string): number | null {
    try {
      const stmt = database.prepare('SELECT timestamp FROM cache WHERE key = ? AND timestamp > ?');
      const row = stmt.get(key, Date.now()) as {timestamp: number} | undefined;
      return row ? row.timestamp : null;
    } catch (error) {
      console.error("Cache expiresAt error:", error);
      return null;
    }
  }

  static keys(): string[] {
    try {
      const stmt = database.prepare('SELECT key FROM cache WHERE timestamp > ?');
      const rows = stmt.all(Date.now()) as {key: string}[];
      return rows.map(row => row.key);
    } catch (error) {
      console.error("Cache keys error:", error);
      return [];
    }
  }

  static size(): number {
    try {
      const stmt = database.prepare('SELECT COUNT(*) as count FROM cache');
      const row = stmt.get() as {count: number};
      return row.count;
    } catch (error) {
      console.error("Cache size error:", error);
      return 0;
    }
  }

  /**
   * Get all cache entries with metadata
   */
  static getAllEntries(): Array<{
    key: string;
    value: any;
    expiresAt: number;
    lastAccess: number;
    size: number;
    isExpired: boolean;
  }> {
    try {
      const stmt = database.prepare('SELECT key, value, timestamp, lastAccess FROM cache');
      const rows = stmt.all() as Array<{key: string, value: string, timestamp: number, lastAccess: number}>;
      const now = Date.now();

      return rows.map(row => ({
        key: row.key,
        value: JSON.parse(row.value),
        expiresAt: row.timestamp,
        lastAccess: row.lastAccess,
        size: row.value.length,
        isExpired: now > row.timestamp,
      }));
    } catch (error) {
      console.error("Cache getAllEntries error:", error);
      return [];
    }
  }

  /**
   * Enforce cache size limit by removing least recently accessed entries.
   * Called periodically from set() rather than on every write.
   */
  static enforceSizeLimit(): void {
    try {
      const currentSize = this.size();
      if (currentSize > MAX_CACHE_ENTRIES) {
        const entriesToRemove = currentSize - MAX_CACHE_ENTRIES;
        // Persistent rows are exempt here too, or the 400-day TTL on the
        // retirement record would only be as good as the size cap: a
        // destination that stops being polled ages to the cold end of the LRU
        // and would be evicted despite never expiring. They are bounded (a
        // handful per destination) so exempting them cannot starve eviction.
        const {clauses, params} = persistentKeyExclusion();
        const filter = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
        const stmt = database.prepare(`
          DELETE FROM cache WHERE key IN (
            SELECT key FROM cache${filter} ORDER BY lastAccess ASC LIMIT ?
          )
        `);
        stmt.run(...params, entriesToRemove);
      }
    } catch (error) {
      console.error("Cache size enforcement error:", error);
    }
  }

  /**
   * Remove expired entries from the cache: every row that expired at least
   * `graceMs` ago (default 0: every expired row).
   */
  static cleanupExpired(graceMs: number = 0): number {
    try {
      const stmt = database.prepare('DELETE FROM cache WHERE timestamp <= ?');
      const result = stmt.run(Date.now() - Math.max(0, graceMs));
      return Number(result.changes || 0);
    } catch (error) {
      console.error("Cache cleanup error:", error);
      return 0;
    }
  }

  /**
   * Start automatic cleanup of expired entries, every `intervalMs`
   * (CACHE_CLEANUP_INTERVAL_MS, default 5 minutes), keeping rows for `graceMs`
   * after they expire (CACHE_EXPIRED_GRACE_MS, default 0).
   *
   * A long-running process should call this once at startup. Without it,
   * expired rows only leave through get() on the same key or through the size
   * cap. Keys that never repeat (a timestamp in a request URL) are never read
   * again, so they pile up to the cap, and the LRU eviction that follows takes
   * live long-TTL rows with them.
   */
  static startCleanup(options: {intervalMs?: number; graceMs?: number} = {}): void {
    if (cleanupIntervalId) {
      return; // Already running
    }
    const graceMs = options.graceMs ?? EXPIRED_GRACE_MS;
    cleanupIntervalId = setInterval(() => {
      const removed = this.cleanupExpired(graceMs);
      if (removed > 0) {
        console.log(`Cache cleanup: removed ${removed} expired entries`);
      }
    }, options.intervalMs ?? CLEANUP_INTERVAL_MS);

    // Don't block Node.js from exiting
    cleanupIntervalId.unref();
  }

  /**
   * Stop automatic cleanup
   */
  static stopCleanup(): void {
    if (cleanupIntervalId) {
      clearInterval(cleanupIntervalId);
      cleanupIntervalId = null;
    }
  }

  /**
   * Get cache statistics
   */
  static stats(): {total: number, expired: number, active: number} {
    try {
      const totalStmt = database.prepare('SELECT COUNT(*) as count FROM cache');
      const expiredStmt = database.prepare('SELECT COUNT(*) as count FROM cache WHERE timestamp <= ?');

      const total = (totalStmt.get() as {count: number}).count;
      const expired = (expiredStmt.get(Date.now()) as {count: number}).count;

      return {
        total,
        expired,
        active: total - expired
      };
    } catch (error) {
      console.error("Cache stats error:", error);
      return {total: 0, expired: 0, active: 0};
    }
  }

  /**
   * Delete all cache entries whose key contains the given class name.
   * Matches both plain keys (`ClassName:method:args`) and prefixed keys (`prefix:ClassName:method:args`).
   * Returns the number of deleted entries.
   *
   * Keys carrying a {@link PERSISTENT_KEY_FRAGMENTS} fragment are stepped
   * over: this call means "refetch from upstream", not "forget what we have
   * observed". Pass `includePersistent` to sweep those too, which is a full
   * reset of the destination rather than a flush, and is what test setup
   * wants.
   */
  static clearByClassName(
    className: string,
    {includePersistent = false}: {includePersistent?: boolean} = {},
  ): number {
    try {
      const clauses = ['(key LIKE ? OR key LIKE ?)'];
      const params: string[] = [`${className}:%`, `%:${className}:%`];
      if (!includePersistent) {
        const exclusion = persistentKeyExclusion();
        clauses.push(...exclusion.clauses);
        params.push(...exclusion.params);
      }
      const stmt = database.prepare(`DELETE FROM cache WHERE ${clauses.join(' AND ')}`);
      const result = stmt.run(...params);
      return Number(result.changes || 0);
    } catch (error) {
      console.error("Cache clearByClassName error:", error);
      return 0;
    }
  }

  /**
   * Targeted flush: delete one class's live cache rows whose key contains a
   * substring. For operator tooling that needs to drop one stale value, such as
   * a cached upstream version, without refetching everything the class holds.
   *
   * Differences from {@link clearByClassName}, all deliberate:
   * - A row must also contain `contains`. Matching is literal (`_` and `%` are
   *   not wildcards) and case-sensitive, class name included, where
   *   `clearByClassName` ignores case. A class is matched the same two ways:
   *   `Class:...` and `prefix:Class:...`. The substring is tested against the
   *   class name and arguments, so a short or common one reaches far: pair it
   *   with `maxRows`.
   * - For an HTTP-layer key (`Class:VERB:url:{headers}:body`) only the class, the
   *   verb and the URL up to its query string are searchable. Headers, query and
   *   body can carry credentials, and a match count would let a caller recover
   *   one a character at a time. A method argument that is itself a secret is
   *   still searchable in a decorated method's key, so rate-limit untrusted
   *   callers.
   * - Persistent operational state is always stepped over, counted as neither
   *   matched nor cleared. There is no `includePersistent`: this is a flush,
   *   never a reset.
   * - Only live rows count. An expired row is already unreachable.
   * - `maxRows` makes the call refuse rather than delete a surprising amount:
   *   when more rows match, nothing is deleted and `capped` is true.
   * - It throws on bad arguments and on a database error instead of returning 0,
   *   because "nothing was cleared" and "the clear failed" must not look alike.
   * - The count and the delete run in one transaction, so what was counted is
   *   exactly what is deleted.
   *
   * The result never contains a raw key (see {@link ClearMatchingResult}); a
   * group label is the class plus the identifier-shaped segment after it, which
   * is a method name or HTTP verb for every key the decorators build.
   * Only this process's stored rows are touched. A fetch already in flight when
   * the delete runs can store its result again afterwards, and a value memoised
   * in memory rather than in this cache is not affected.
   *
   * It only reaches keys that carry the class name. A row stored under a fixed
   * key (`@cache({key: 'someConstant'})`) has no class segment, so remove it
   * with an exact `CacheLib.delete`.
   *
   * A large match set is deleted row by row inside the transaction: tens of
   * thousands of rows stall the event loop for seconds and hold the write lock,
   * so set `maxRows`.
   */
  static clearMatching(className: string, options: ClearMatchingOptions): ClearMatchingResult {
    const {contains, maxRows, dryRun = false} = options ?? ({} as ClearMatchingOptions);
    if (typeof className !== 'string' || className === '') {
      throw new TypeError('clearMatching: className must be a non-empty string');
    }
    if (typeof contains !== 'string' || contains === '') {
      throw new TypeError('clearMatching: contains must be a non-empty string');
    }
    if (maxRows !== undefined && (!Number.isInteger(maxRows) || maxRows < 0)) {
      throw new TypeError('clearMatching: maxRows must be a non-negative integer');
    }
    // Not coerced: a caller forwarding an unset flag (null, 0, '') must not
    // get a delete it did not ask for.
    if (typeof dryRun !== 'boolean') {
      throw new TypeError('clearMatching: dryRun must be a boolean');
    }

    const exclusion = persistentKeyExclusion();
    const where = [
      'timestamp > ?',
      '(instr(key, ?) = 1 OR instr(key, ?) > 0)',
      'instr(key, ?) > 0',
      ...exclusion.clauses,
    ].join(' AND ');

    // A dry run only reads, so it must not take the write lock and block other
    // writers of a shared cache file.
    database.exec(dryRun ? 'BEGIN' : 'BEGIN IMMEDIATE');
    try {
      const rows = database
        .prepare(`SELECT key FROM cache WHERE ${where}`)
        .all(Date.now(), `${className}:`, `:${className}:`, contains, ...exclusion.params) as {key: string}[];
      // The SQL tested the whole key, which is only a prefilter. What counts is the
      // searchable view, so a match count never depends on a header or a body.
      const keys = rows.map(row => row.key).filter(key => searchableKey(className, key).includes(contains));
      const capped = maxRows !== undefined && keys.length > maxRows;
      // Built before COMMIT: once rows are deleted, a throw here would report an
      // error for a clear that had already happened.
      const groups = groupCacheKeys(className, keys);

      let cleared = 0;
      if (!dryRun && !capped && keys.length > 0) {
        const remove = database.prepare('DELETE FROM cache WHERE key = ?');
        for (const key of keys) cleared += Number(remove.run(key).changes || 0);
      }
      database.exec('COMMIT');
      return {matched: keys.length, cleared, capped, groups};
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // No transaction left to roll back; the original error is the one that matters.
      }
      throw error;
    }
  }

  /**
   * Delete cached entries across every destination. Returns number deleted.
   *
   * Steps over persistent operational state for the same reason
   * {@link clearByClassName} does; pass `includePersistent` for a full wipe.
   */
  static clearAll({includePersistent = false}: {includePersistent?: boolean} = {}): number {
    try {
      const {clauses, params} = includePersistent
        ? {clauses: [] as string[], params: [] as string[]}
        : persistentKeyExclusion();
      const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
      const result = database.prepare(`DELETE FROM cache${where}`).run(...params);
      return Number(result.changes || 0);
    } catch (error) {
      console.error("Cache clearAll error:", error);
      return 0;
    }
  }

  private static inflight = new Map<string, Promise<any>>();

  /**
   * Cache-with-dedup wrapper. Concurrent callers on a cache miss for the same
   * key share a single execution rather than each running `fn` independently.
   *
   * @param ttl Either a fixed TTL in seconds, or a callback that derives a TTL
   *            from the function's result (e.g. for OAuth tokens that expire
   *            on a server-supplied schedule).
   * @param caller Returns who calls, for the method cache observer (see
   *               `setMethodCacheObserver`). Called only on a hit while an
   *               observer is set.
   */
  static async wrap<T>(
    key: string,
    fn: () => T | Promise<T>,
    ttl: number | ((result: T) => number | Promise<number>),
    caller?: () => MethodCacheHit['caller'],
  ): Promise<T> {
    if (this.has(key)) {
      const cachedValue = this.get(key);
      if (cachedValue !== null) {
        notifyMethodCacheObserver(() => ({
          key,
          caller: caller?.() ?? {},
          expiresAt: this.expiresAt(key) ?? undefined,
        }));
        return cachedValue as T;
      }
    }

    // In-flight deduplication: concurrent cache misses on the same key share one execution
    if (this.inflight.has(key)) {
      return this.inflight.get(key) as Promise<T>;
    }

    const promise = Promise.resolve(fn()).then(async (result) => {
      const ttlSeconds = typeof ttl === 'function' ? await ttl(result) : ttl;
      this.set(key, result, ttlSeconds);
      this.inflight.delete(key);
      return result;
    }).catch((err) => {
      this.inflight.delete(key);
      throw err;
    });

    this.inflight.set(key, promise);
    return promise;
  }
}

/**
 * A cache lifetime set in the environment for one decorated method.
 *
 * `{CLASSNAME}_{METHODNAME}_CACHESECONDS`, or `{PREFIX}_{METHODNAME}_CACHESECONDS`
 * for a prefix registered with addConfigPrefix(), replaces the `ttlSeconds` of
 * a `@cache` method and the `cacheSeconds` of an `@http` method at call time.
 * `0` stops caching. A `@cache` callback keeps deriving its own lifetime. An
 * entry already in the cache is served until it expires.
 *
 * @returns The lifetime in seconds, or undefined when the variable is unset
 *          or not a non-negative number
 */
export function cacheSecondsFromEnv(instance: any, methodName: string): number | undefined {
  const raw = getEnvConfigValue(instance, `${methodName}_CACHESECONDS`);
  if (raw === undefined || raw === '') return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

export default function cacheDecorator({ttlSeconds = 60, callback, key, cacheVersion}: {ttlSeconds?: number, callback?: (response: any) => number, key?: string | ((this: any, args: any[]) => string | Promise<string>), cacheVersion?: number | string} = {}) {
  return function (target: any, propertyKey: string, descriptor: PropertyDescriptor) {
    const originalMethod = descriptor.value;
    descriptor.value = async function (this: any, ...args: any[]) {
      // Include class name in cache key to prevent collisions between different classes
      const className = this.constructor.name;

      // Check for cache key prefix (supports both method and property)
      let prefix = '';
      if (typeof this.getCacheKeyPrefix === 'function') {
        const result = this.getCacheKeyPrefix();
        prefix = result instanceof Promise ? await result : result;
      } else if (this.cacheKeyPrefix) {
        prefix = this.cacheKeyPrefix;
      }

      // Version suffix: when this changes, old cache entries become unreachable
      // and expire naturally — no manual cache flush needed across machines.
      // Precedence: method-level option > class getCacheVersion() > class
      // cacheVersion property > unversioned.
      let resolvedVersion: number | string | undefined = cacheVersion;
      if (resolvedVersion === undefined) {
        if (typeof this.getCacheVersion === 'function') {
          const v = this.getCacheVersion(propertyKey);
          resolvedVersion = v instanceof Promise ? await v : v;
        } else if (this.cacheVersion !== undefined) {
          resolvedVersion = this.cacheVersion;
        }
      }
      const versionSuffix = resolvedVersion !== undefined && resolvedVersion !== null && resolvedVersion !== '' ? `:v${resolvedVersion}` : '';

      let cacheKey: string;

      if (key) {
        if (typeof key === 'string') {
          cacheKey = prefix ? `${prefix}:${key}${versionSuffix}` : `${key}${versionSuffix}`;
        } else {
          const customKey = await key.call(this, args);
          cacheKey = prefix ? `${prefix}:${customKey}${versionSuffix}` : `${customKey}${versionSuffix}`;
        }
      } else {
        const defaultKey = `${className}:${propertyKey}:${JSON.stringify(args)}${versionSuffix}`;
        cacheKey = prefix ? `${prefix}:${defaultKey}` : defaultKey;
      }

      // Use wrap for both fixed and dynamic TTL — both paths get in-flight
      // deduplication so concurrent cache misses share a single execution.
      // Critical for OAuth token refresh: without dedup, two concurrent
      // callers would both hit the token endpoint and the second's response
      // would overwrite the first in cache.
      // A fixed TTL can be replaced from the environment; a callback cannot.
      return await CacheLib.wrap(
        cacheKey,
        () => originalMethod.apply(this, args),
        callback ?? cacheSecondsFromEnv(this, propertyKey) ?? ttlSeconds,
        () => ({className, methodName: propertyKey, args, instanceId: getHttpInstanceId(this)}),
      );
    };
  };
}


export {CacheLib, cacheDecorator as cache};
