/**
 * The size limits on the asset pack.
 *
 * The pack is a ZIP whose manifest and records are inflated in memory, so
 * the sync refuses a pack that is too large to download and an entry that is
 * too large once inflated. The API is a loopback server serving a real ZIP.
 */
import {describe, test, expect, beforeAll, afterAll, beforeEach, afterEach} from 'vitest';
import {createServer, Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import AdmZip from 'adm-zip';
import {AttractionsIOV1} from '../attractionsiov1.js';
import {CacheLib, database} from '../../../cache.js';
import {ZipTooLargeError} from '../../../zipLimits.js';

const MIB = 1024 * 1024;

const RECORDS = {
  Resort: [{_id: 1, Name: 'Probe Resort'}],
  Category: [{_id: 10, Name: 'Rides'}],
  Item: [{_id: 100, Name: 'Big Coaster', Category: 10}],
};

function buildZip(records: unknown): Buffer {
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({version: 'probe-v1'})));
  zip.addFile('records.json', Buffer.from(JSON.stringify(records)));
  return zip.toBuffer();
}

class Probe extends AttractionsIOV1 {
  constructor(baseURL: string, extra: Record<string, unknown> = {}) {
    super({config: {destinationId: 'probe-resort', parkId: 'probe-park', timezone: 'Europe/London', baseURL, apiKey: 'probe-key', ...extra}});
  }

  override async getInstallationToken(): Promise<string> {
    return 'probe-token';
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

const close = (server: Server) =>
  new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));

describe('asset pack size limits', () => {
  let api: Server;
  let baseURL: string;
  /** What /pack.zip serves, per test. */
  let pack: Buffer;

  beforeAll(async () => {
    api = createServer((req, res) => {
      if (req.url === '/data') {
        res.writeHead(303, {'Location': `${baseURL}pack.zip`});
        res.end();
      } else if (req.url === '/pack.zip') {
        res.writeHead(200, {'Content-Type': 'application/zip', 'Content-Length': pack.length});
        res.end(pack);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    baseURL = `http://127.0.0.1:${await listen(api)}/`;
  });

  afterAll(async () => {
    await close(api);
  });

  beforeEach(() => {
    CacheLib.clearAll();
    database.exec('DELETE FROM attractionsio_entities');
    database.exec('DELETE FROM attractionsio_versions');
    pack = buildZip(RECORDS);
  });

  const saved: Record<string, string | undefined> = {};
  const SETTINGS = ['ZIP_MAX_ENTRY_BYTES', 'ZIP_MAX_DOWNLOAD_BYTES'];

  beforeEach(() => {
    for (const name of SETTINGS) saved[name] = process.env[name];
  });

  afterEach(() => {
    for (const name of SETTINGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  test('a small pack whose records inflate past the entry limit is refused', async () => {
    // 4 MiB of padding that compresses to a few kilobytes.
    pack = buildZip({...RECORDS, Padding: ' '.repeat(4 * MIB)});
    expect(pack.length).toBeLessThan(MIB / 10);
    process.env.ZIP_MAX_ENTRY_BYTES = String(MIB);

    const error = await new Probe(baseURL).getPOIData().then(() => null, e => e);
    expect(error).toBeInstanceOf(ZipTooLargeError);
    expect(error.limitBytes).toBe(MIB);
    expect(error.message).toContain('"records.json"');
    expect(error.message).toContain('ZIP_MAX_ENTRY_BYTES');
    // Nothing of it reached the entity store.
    const stored = database.prepare('SELECT COUNT(*) AS n FROM attractionsio_entities').get() as {n: number};
    expect(stored.n).toBe(0);
  });

  test('the same pack is read under the default limits', async () => {
    pack = buildZip({...RECORDS, Padding: ' '.repeat(4 * MIB)});
    delete process.env.ZIP_MAX_ENTRY_BYTES;
    const result = await new Probe(baseURL).getPOIData();
    expect(result.Item.map(item => item._id)).toEqual([100]);
  });

  test('a pack larger than ZIP_MAX_DOWNLOAD_BYTES is not downloaded', async () => {
    process.env.ZIP_MAX_DOWNLOAD_BYTES = String(pack.length - 1);
    await expect(new Probe(baseURL).getPOIData()).rejects.toThrow(
      new RegExp(`HTTP response larger than the limit of ${pack.length - 1} bytes`),
    );
  });
});
