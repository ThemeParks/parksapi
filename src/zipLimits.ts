// Size limits for the ZIP archives some destinations download.
//
// A ZIP entry states its uncompressed size in the archive, and a few
// kilobytes can state gigabytes. The limits here are checked against that
// stated size before an entry is inflated, and against the bytes that came
// out afterwards, so an archive cannot make the process allocate more than
// the limits allow.
import type AdmZip from 'adm-zip';

const MIB = 1024 * 1024;

const DEFAULT_DOWNLOAD_BYTES = 256 * MIB;
const DEFAULT_ENTRY_BYTES = 128 * MIB;
const DEFAULT_TOTAL_BYTES = 512 * MIB;

// Only a positive whole number counts, anything else falls back to the
// default so a typo in `.env` cannot switch a limit off.
function bytesFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const limit = Number(raw);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
}

/**
 * The largest ZIP archive to download, in bytes. An archive is the one kind
 * of response that is legitimately larger than the general response limit,
 * so its request passes this as `maxResponseBytes`. Default 256 MiB,
 * `ZIP_MAX_DOWNLOAD_BYTES` sets another.
 */
export function zipMaxDownloadBytes(): number {
  return bytesFromEnv('ZIP_MAX_DOWNLOAD_BYTES', DEFAULT_DOWNLOAD_BYTES);
}

/**
 * The largest single entry to inflate, in uncompressed bytes. Default
 * 128 MiB, `ZIP_MAX_ENTRY_BYTES` sets another.
 */
export function zipMaxEntryBytes(): number {
  return bytesFromEnv('ZIP_MAX_ENTRY_BYTES', DEFAULT_ENTRY_BYTES);
}

/**
 * The most to inflate from one archive, in uncompressed bytes over all the
 * entries read. Default 512 MiB, `ZIP_MAX_TOTAL_BYTES` sets another.
 */
export function zipMaxTotalBytes(): number {
  return bytesFromEnv('ZIP_MAX_TOTAL_BYTES', DEFAULT_TOTAL_BYTES);
}

/**
 * An archive entry, or the entries read from one archive together, went past
 * a size limit. `limitBytes` holds the limit that applied and `setting` the
 * environment variable that raises it.
 */
export class ZipTooLargeError extends Error {
  readonly limitBytes: number;
  readonly setting: 'ZIP_MAX_ENTRY_BYTES' | 'ZIP_MAX_TOTAL_BYTES';

  constructor(message: string, limitBytes: number, setting: ZipTooLargeError['setting']) {
    super(message);
    this.name = 'ZipTooLargeError';
    this.limitBytes = limitBytes;
    this.setting = setting;
  }
}

export type ZipLimits = {
  /** Largest single entry, in uncompressed bytes (default: `zipMaxEntryBytes()`) */
  maxEntryBytes?: number;
  /** Most to inflate over all the entries read (default: `zipMaxTotalBytes()`) */
  maxTotalBytes?: number;
};

/**
 * A reader for the entries of one archive that enforces the limits above.
 * Make one per archive: the total is counted over every entry the returned
 * function reads, and only over those, so the entries a destination never
 * opens cost nothing.
 *
 * The stated size is checked before anything is inflated, so an entry that
 * states more than the limit is refused without allocating for it. The
 * inflater stops at the stated size, so an entry cannot state little and
 * inflate to more; the length is checked again afterwards all the same.
 */
export function createZipEntryReader(limits: ZipLimits = {}): (entry: AdmZip.IZipEntry) => Buffer {
  const maxEntryBytes = limits.maxEntryBytes ?? zipMaxEntryBytes();
  const maxTotalBytes = limits.maxTotalBytes ?? zipMaxTotalBytes();
  let totalBytes = 0;

  const check = (entry: AdmZip.IZipEntry, size: number): void => {
    if (size > maxEntryBytes) {
      throw new ZipTooLargeError(
        `ZIP entry ${JSON.stringify(entry.entryName)} is ${size} bytes uncompressed, over the limit of ` +
        `${maxEntryBytes} bytes per entry. Raise the limit with ZIP_MAX_ENTRY_BYTES.`,
        maxEntryBytes,
        'ZIP_MAX_ENTRY_BYTES',
      );
    }
    if (totalBytes + size > maxTotalBytes) {
      throw new ZipTooLargeError(
        `ZIP entry ${JSON.stringify(entry.entryName)} takes the archive to ${totalBytes + size} bytes ` +
        `uncompressed, over the limit of ${maxTotalBytes} bytes per archive. Raise the limit with ` +
        `ZIP_MAX_TOTAL_BYTES.`,
        maxTotalBytes,
        'ZIP_MAX_TOTAL_BYTES',
      );
    }
  };

  return (entry) => {
    check(entry, entry.header.size);
    const data = entry.getData();
    check(entry, data.length);
    totalBytes += data.length;
    return data;
  };
}
