/**
 * The size limits on ZIP entries.
 *
 * An entry states its uncompressed size in the archive, and a few kilobytes
 * of zeros state megabytes. `createZipEntryReader()` refuses an entry over
 * the per-entry limit, and stops when the entries read from one archive add
 * up to more than the total, in both cases before inflating the entry.
 */
import AdmZip from 'adm-zip';
import {ZipTooLargeError, createZipEntryReader, zipMaxDownloadBytes, zipMaxEntryBytes, zipMaxTotalBytes} from '../zipLimits.js';

const KIB = 1024;
const MIB = 1024 * KIB;

const SETTINGS = ['ZIP_MAX_DOWNLOAD_BYTES', 'ZIP_MAX_ENTRY_BYTES', 'ZIP_MAX_TOTAL_BYTES'] as const;

function buildZip(entries: Record<string, Buffer>): AdmZip {
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(entries)) zip.addFile(name, data);
  // Through bytes and back, as a downloaded archive arrives.
  return new AdmZip(zip.toBuffer());
}

describe('the ZIP limits from the environment', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of SETTINGS) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of SETTINGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('default to 256 MiB per download, 128 MiB per entry and 512 MiB per archive', () => {
    expect(zipMaxDownloadBytes()).toBe(256 * MIB);
    expect(zipMaxEntryBytes()).toBe(128 * MIB);
    expect(zipMaxTotalBytes()).toBe(512 * MIB);
  });

  it('read a positive whole number of bytes', () => {
    process.env.ZIP_MAX_DOWNLOAD_BYTES = '1000';
    process.env.ZIP_MAX_ENTRY_BYTES = '2000';
    process.env.ZIP_MAX_TOTAL_BYTES = '3000';
    expect(zipMaxDownloadBytes()).toBe(1000);
    expect(zipMaxEntryBytes()).toBe(2000);
    expect(zipMaxTotalBytes()).toBe(3000);
  });

  it('fall back to the default on anything else', () => {
    for (const value of ['', '0', '-1', 'abc', '1.5', 'Infinity']) {
      process.env.ZIP_MAX_ENTRY_BYTES = value;
      expect(zipMaxEntryBytes(), `value "${value}"`).toBe(128 * MIB);
    }
  });

  it('apply to a reader made without limits of its own', () => {
    process.env.ZIP_MAX_ENTRY_BYTES = '100';
    const zip = buildZip({'a.txt': Buffer.alloc(101, 0x61)});
    expect(() => createZipEntryReader()(zip.getEntry('a.txt')!)).toThrow(ZipTooLargeError);
  });
});

describe('createZipEntryReader', () => {
  it('reads an entry under the limits', () => {
    const zip = buildZip({'records.json': Buffer.from('{"ok":true}')});
    const read = createZipEntryReader({maxEntryBytes: KIB, maxTotalBytes: KIB});
    expect(read(zip.getEntry('records.json')!).toString('utf8')).toBe('{"ok":true}');
  });

  it('refuses a small archive whose entry inflates past the entry limit', () => {
    // 4 MiB of zeros: a few kilobytes of archive.
    const zip = buildZip({'records.json': Buffer.alloc(4 * MIB)});
    expect(zip.toBuffer().length).toBeLessThan(64 * KIB);

    const entry = zip.getEntry('records.json')!;
    let inflated = false;
    const getData = entry.getData.bind(entry);
    entry.getData = (...args: Parameters<typeof getData>) => {
      inflated = true;
      return getData(...args);
    };

    const read = createZipEntryReader({maxEntryBytes: MIB, maxTotalBytes: 64 * MIB});
    let error: any;
    try {
      read(entry);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ZipTooLargeError);
    expect(error.name).toBe('ZipTooLargeError');
    expect(error.limitBytes).toBe(MIB);
    expect(error.setting).toBe('ZIP_MAX_ENTRY_BYTES');
    expect(error.message).toContain('"records.json"');
    expect(error.message).toContain(`${4 * MIB} bytes uncompressed`);
    expect(error.message).toContain(`limit of ${MIB} bytes per entry`);
    expect(error.message).toContain('Raise the limit with ZIP_MAX_ENTRY_BYTES');
    // Refused on the stated size: nothing was inflated to find out.
    expect(inflated).toBe(false);
  });

  it('accepts an entry of exactly the entry limit', () => {
    const zip = buildZip({'a.bin': Buffer.alloc(MIB)});
    const read = createZipEntryReader({maxEntryBytes: MIB, maxTotalBytes: MIB});
    expect(read(zip.getEntry('a.bin')!).length).toBe(MIB);
  });

  it('stops when the entries read add up to more than the total', () => {
    const zip = buildZip({
      'a.bin': Buffer.alloc(MIB),
      'b.bin': Buffer.alloc(MIB),
      'c.bin': Buffer.alloc(MIB),
    });
    const read = createZipEntryReader({maxEntryBytes: MIB, maxTotalBytes: 2 * MIB});

    expect(read(zip.getEntry('a.bin')!).length).toBe(MIB);
    expect(read(zip.getEntry('b.bin')!).length).toBe(MIB);

    let error: any;
    try {
      read(zip.getEntry('c.bin')!);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ZipTooLargeError);
    expect(error.limitBytes).toBe(2 * MIB);
    expect(error.setting).toBe('ZIP_MAX_TOTAL_BYTES');
    expect(error.message).toContain('Raise the limit with ZIP_MAX_TOTAL_BYTES');
  });

  it('counts only the entries it reads, and each archive on its own', () => {
    const zip = buildZip({
      'unread.bin': Buffer.alloc(4 * MIB),
      'a.bin': Buffer.alloc(MIB),
    });
    // The 4 MiB entry is never opened, so it does not count.
    expect(createZipEntryReader({maxEntryBytes: MIB, maxTotalBytes: MIB})(zip.getEntry('a.bin')!).length).toBe(MIB);
    // A second reader starts from zero.
    expect(createZipEntryReader({maxEntryBytes: MIB, maxTotalBytes: MIB})(zip.getEntry('a.bin')!).length).toBe(MIB);
  });

  /**
   * An archive whose one entry holds `actual` bytes but states `stated`. The
   * uncompressed size sits 24 bytes into the central directory header and 22
   * bytes into the local file header, both little-endian uint32.
   */
  function understatedEntry(actual: number, stated: number): AdmZip.IZipEntry {
    const honest = new AdmZip();
    honest.addFile('a.bin', Buffer.alloc(actual));
    const bytes = honest.toBuffer();
    const central = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(bytes.readUInt32LE(central + 24)).toBe(actual);
    bytes.writeUInt32LE(stated, central + 24);
    expect(bytes.readUInt32LE(22)).toBe(actual);
    bytes.writeUInt32LE(stated, 22);

    const entry = new AdmZip(bytes).getEntry('a.bin')!;
    expect(entry.header.size).toBe(stated);
    return entry;
  }

  // The stated size passes the check, so what stops these two is the
  // inflater, which must refuse to produce more than the entry states. The
  // error is zlib's own, raised while inflating: were the inflater unbounded,
  // the megabyte would be allocated and only then caught, as a
  // ZipTooLargeError.
  it.each([
    ['a few bytes', 16],
    ['nothing at all', 0],
  ])('does not inflate past the size an entry states, when it states %s', (_name, stated) => {
    const entry = understatedEntry(MIB, stated);
    const read = createZipEntryReader({maxEntryBytes: KIB, maxTotalBytes: KIB});

    let error: any;
    try {
      read(entry);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ZipTooLargeError);
    expect(error.code).toBe('ERR_BUFFER_TOO_LARGE');
  });
});
