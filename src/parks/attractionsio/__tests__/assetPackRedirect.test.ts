/**
 * Where the asset pack may be downloaded from.
 *
 * The /data endpoint answers 303 with the Location of a ZIP, and the sync
 * follows it by hand, so it checks where the Location points first. The API
 * is a loopback server, and so is the "elsewhere" a Location may point at,
 * which records every request so that "not followed" is seen from the far
 * side.
 */
import {describe, test, expect, beforeAll, afterAll, beforeEach} from 'vitest';
import {createServer, Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import AdmZip from 'adm-zip';
import {AttractionsIOV1} from '../attractionsiov1.js';
import {CacheLib, database} from '../../../cache.js';
import {setHttpTransport} from '../../../httpProxy.js';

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

describe('asset pack redirect target', () => {
  let api: Server;
  let elsewhere: Server;
  let baseURL: string;
  let elsewherePort: number;
  /** Where /data redirects to, and what /pack.zip serves, per test. */
  let location: string;
  let pack: Buffer;
  const elsewhereRequests: string[] = [];

  beforeAll(async () => {
    api = createServer((req, res) => {
      if (req.url === '/data') {
        res.writeHead(303, {'Location': location});
        res.end();
      } else if (req.url === '/pack.zip') {
        res.writeHead(200, {'Content-Type': 'application/zip', 'Content-Length': pack.length});
        res.end(pack);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    elsewhere = createServer((req, res) => {
      elsewhereRequests.push(req.url || '');
      const zip = buildZip(RECORDS);
      res.writeHead(200, {'Content-Type': 'application/zip', 'Content-Length': zip.length});
      res.end(zip);
    });
    baseURL = `http://127.0.0.1:${await listen(api)}/`;
    elsewherePort = await listen(elsewhere);
  });

  afterAll(async () => {
    await close(api);
    await close(elsewhere);
  });

  beforeEach(() => {
    CacheLib.clearAll();
    database.exec('DELETE FROM attractionsio_entities');
    database.exec('DELETE FROM attractionsio_versions');
    elsewhereRequests.length = 0;
    pack = buildZip(RECORDS);
    location = `${baseURL}pack.zip`;
  });

  test('a target on the API origin is followed, absolute or relative', async () => {
    const absolute = await new Probe(baseURL).getPOIData();
    expect(absolute.Item.map(item => item._id)).toEqual([100]);

    CacheLib.clearAll();
    database.exec('DELETE FROM attractionsio_entities');
    database.exec('DELETE FROM attractionsio_versions');
    location = '/pack.zip';
    const relative = await new Probe(baseURL).getPOIData();
    expect(relative.Item.map(item => item._id)).toEqual([100]);
  });

  test.each([
    ['another origin over http', () => `http://127.0.0.1:${elsewherePort}/pack.zip`, 'the target is not https'],
    ['http on a host name', () => `http://assets.example.com/pack.zip`, 'the target is not https'],
    ['a loopback address over https', () => `https://127.0.0.1:${elsewherePort}/pack.zip`, 'the host is an IP address'],
    ['a loopback address in another notation', () => `https://2130706433:${elsewherePort}/pack.zip`, 'the host is an IP address'],
    ['a link-local address', () => 'https://169.254.169.254/latest/meta-data/', 'the host is an IP address'],
    ['a private address', () => 'https://10.0.0.1/pack.zip', 'the host is an IP address'],
    ['an IPv6 address', () => `https://[::1]:${elsewherePort}/pack.zip`, 'the host is an IP address'],
    ['localhost', () => `https://localhost:${elsewherePort}/pack.zip`, 'the host is not a public host name'],
    ['a name without a dot', () => 'https://intranet/status', 'the host is not a public host name'],
    ['another scheme', () => 'file:///etc/hostname', 'the target is not https'],
  ])('%s is not followed', async (_name, target, reason) => {
    location = target();
    const requested: string[] = [];
    setHttpTransport(async (request, _caller, send) => {
      requested.push(request.url);
      // Only the loopback API is ever sent to. Should the check under test
      // stop refusing, the target is recorded here and answered locally,
      // never dialled.
      if (!request.url.startsWith(baseURL)) return new Response(null, {status: 599});
      return send(request);
    });
    try {
      await expect(new Probe(baseURL).getPOIData()).rejects.toThrow(
        new RegExp(`asset pack redirect refused for probe-resort: ${reason}`),
      );
    } finally {
      setHttpTransport(null);
    }
    // Only /data was requested: the Location never left the process.
    expect(requested).toEqual([`${baseURL}data`]);
    expect(elsewhereRequests).toEqual([]);
  });

  test('a public https host is followed', async () => {
    location = 'https://assets.example.com/packs/pack.zip';
    const requested: string[] = [];
    setHttpTransport(async (request, _caller, send) => {
      requested.push(request.url);
      if (request.url === location) {
        return new Response(new Uint8Array(buildZip(RECORDS)), {status: 200});
      }
      if (!request.url.startsWith(baseURL)) return new Response(null, {status: 599});
      return send(request);
    });
    try {
      const result = await new Probe(baseURL).getPOIData();
      expect(result.Item.map(item => item._id)).toEqual([100]);
    } finally {
      setHttpTransport(null);
    }
    expect(requested).toEqual([`${baseURL}data`, location]);
  });

  test('with assetPackHosts set, only those hosts are followed', async () => {
    const requested: string[] = [];
    setHttpTransport(async (request, _caller, send) => {
      requested.push(request.url);
      if (new URL(request.url).hostname === 'assets.example.com') {
        return new Response(new Uint8Array(buildZip(RECORDS)), {status: 200});
      }
      if (!request.url.startsWith(baseURL)) return new Response(null, {status: 599});
      return send(request);
    });
    try {
      location = 'https://other.example.com/pack.zip';
      await expect(new Probe(baseURL, {assetPackHosts: 'assets.example.com, cdn.example.com'}).getPOIData())
        .rejects.toThrow(/the host is not in assetPackHosts \(ATTRACTIONSIO_ASSETPACKHOSTS\)/);
      expect(requested).toEqual([`${baseURL}data`]);

      location = 'https://Assets.Example.com/pack.zip';
      const result = await new Probe(baseURL, {assetPackHosts: 'assets.example.com, cdn.example.com'}).getPOIData();
      expect(result.Item.map(item => item._id)).toEqual([100]);
    } finally {
      setHttpTransport(null);
    }
  });
});
