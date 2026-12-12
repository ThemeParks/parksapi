import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';
import {CacheLib, database} from '../../../cache.js';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';
import {ShanghaiDisneylandResort} from '../shanghaidisneyresort.js';

const API_BASE = 'https://shdr.example.invalid/';
const PARK_ID = 'desShanghaiDisneyland;entityType=theme-park;destination=shdr';
const RIDE_ID = 'attTronLightcyclePowerRun;entityType=Attraction;destination=shdr';

const EMPTY_COMPARE_RESPONSE = {
  request_id: 'req-empty',
  server_time: 1797030165556,
  result_code: 'success',
  data: {
    facility: {
      clientVersionId: 0,
      currentVersionId: 0,
      added: [],
      updated: [],
      removed: [],
    },
  },
};

const POPULATED_COMPARE_RESPONSE = {
  request_id: 'req-full',
  server_time: 1797065632224,
  result_code: 'success',
  data: {
    facility: {
      clientVersionId: 0,
      currentVersionId: 1797065632224,
      added: [
        {id: PARK_ID, name: 'Shanghai Disneyland', type: 'theme-park'},
        {
          id: RIDE_ID,
          name: 'TRON Lightcycle Power Run',
          type: 'Attraction',
          ancestors: [{id: PARK_ID, type: 'theme-park'}],
        },
      ],
      updated: [],
      removed: [],
    },
  },
};

const WAIT_TIMES_RESPONSE = {
  entries: [
    {
      id: RIDE_ID,
      waitTime: {status: 'Operating', postedWaitMinutes: 45, singleRider: false},
    },
  ],
};

function makePark(): ShanghaiDisneylandResort {
  const park = new ShanghaiDisneylandResort({
    config: {
      apiBase: API_BASE,
      appVersion: '14.1',
    },
  });
  vi.spyOn(park as any, 'getAppwatchVersion').mockResolvedValue('14.1');
  return park;
}

const cacheRowsMatching = (fragment: string) =>
  (database.prepare('SELECT key FROM cache WHERE instr(key, ?) > 0').all(fragment) as Array<{key: string}>).length;

describe('ShanghaiDisneylandResort empty version/compare handling', () => {
  afterEach(() => {
    setHttpTransport(null);
    vi.restoreAllMocks();
    CacheLib.clearAll({includePersistent: true});
  });

  afterAll(() => stopHttpQueue());

  test('rejects an empty HTTP 200 version/compare response and caches nothing at either layer', async () => {
    const compareCalls: string[] = [];
    let reply: unknown = EMPTY_COMPARE_RESPONSE;

    setHttpTransport(async (request: HttpRequestOptions) => {
      const url = String(request.url);
      if (url.includes('version/compare')) {
        compareCalls.push(url);
        return Response.json(reply);
      }
      return Response.json(WAIT_TIMES_RESPONSE);
    });

    const park = makePark();

    await expect(park.getFacilities()).rejects.toThrow(/version\/compare/i);
    expect(cacheRowsMatching('version/compare')).toBe(0);
    expect(cacheRowsMatching(':getFacilities:')).toBe(0);

    reply = POPULATED_COMPARE_RESPONSE;
    const recovered = await park.getFacilities();
    expect(recovered).toHaveLength(2);
    expect(compareCalls).toHaveLength(2);
    expect(cacheRowsMatching('version/compare')).toBe(0);
    expect(cacheRowsMatching(':getFacilities:')).toBe(1);

    // Subsequent call uses the 12h method cache without hitting the network again.
    const cached = await park.getFacilities();
    expect(cached).toHaveLength(2);
    expect(compareCalls).toHaveLength(2);
  });

  test('rejects malformed or missing facility arrays and does not cache them', async () => {
    let calls = 0;
    setHttpTransport(async () => {
      calls++;
      return Response.json({result_code: 'error', data: {}});
    });

    const park = makePark();
    await expect(park.getFacilities()).rejects.toThrow(/version\/compare/i);
    await expect(park.getFacilities()).rejects.toThrow(/version\/compare/i);
    expect(calls).toBe(2);
    expect(cacheRowsMatching(':getFacilities:')).toBe(0);
  });

  test('ignores pre-existing poisoned unversioned method and HTTP cache rows', async () => {
    const park = makePark();
    const compareUrl = `${API_BASE}resource-assembler-platform/v1/version/compare`;
    const body = JSON.stringify({facility: {versionId: 0}, version: '10.3'});
    const headers = JSON.stringify({
      'Accept-Language': 'en',
      'Accept': 'application/json',
      'App-Version': '14.1',
      'Content-Type': 'application/json',
      'User-Agent': 'Dalvik/2.1.0 (Linux; U; Android 16; FP4 Build/BP4A.251205.006)',
    });

    // Seed both legacy cache rows that an earlier build wrote on an empty 200.
    CacheLib.set('ShanghaiDisneylandResort:getFacilities:[]', [], 43200);
    CacheLib.set(
      `ShanghaiDisneylandResort:POST:${compareUrl}:${headers}:${body}`,
      JSON.stringify(EMPTY_COMPARE_RESPONSE),
      43200,
    );

    let networkCalls = 0;
    setHttpTransport(async () => {
      networkCalls++;
      return Response.json(POPULATED_COMPARE_RESPONSE);
    });

    const facilities = await park.getFacilities();
    expect(facilities).toHaveLength(2);
    expect(networkCalls).toBe(1);
  });

  test('fails getEntities() and getLiveData() instead of publishing empty live data or advancing retirement misses', async () => {
    let compareReply: unknown = POPULATED_COMPARE_RESPONSE;

    setHttpTransport(async (request: HttpRequestOptions) => {
      const url = String(request.url);
      if (url.includes('version/compare')) {
        return Response.json(compareReply);
      }
      if (url.includes('wait-times')) {
        return Response.json(WAIT_TIMES_RESPONSE);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const park = makePark();

    // First healthy poll records the ride in the retirement tracker.
    const initialLive = await park.getLiveData();
    expect(initialLive).toHaveLength(1);
    expect(initialLive[0].id).toBe(RIDE_ID);

    // Expire only the facility cache and simulate an upstream empty compare response.
    CacheLib.clearMatching('ShanghaiDisneylandResort', {contains: 'getFacilities'});
    compareReply = EMPTY_COMPARE_RESPONSE;

    await expect(park.getEntities()).rejects.toThrow(/version\/compare/i);
    await expect(park.getLiveData()).rejects.toThrow(/version\/compare/i);

    // Retirement tracker must still show 0 misses for the ride.
    const ledger = CacheLib.get('ShanghaiDisneylandResort:liveEntityRetirement') as Record<string, {misses: number}>;
    expect(ledger?.[RIDE_ID]?.misses).toBe(0);
  });
});
