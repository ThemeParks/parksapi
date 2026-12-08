/**
 * The Fantawild item list must not be cached at the HTTP layer.
 *
 * Its URL carries a minute-rounded `selectedDate`, so an HTTP-level cache row
 * is written under a new key every minute for every park and never read again.
 * Across ~50 parks that filled a long-running cache to its size cap with dead
 * rows. `getItems()`'s own `@cache` (keyed by park) is the dedup.
 */
import {afterAll, afterEach, beforeAll, describe, expect, test} from 'vitest';
import {CacheLib, database} from '../../../cache.js';
import {stopHttpQueue} from '../../../http.js';
import {setHttpTransport, type HttpRequestOptions} from '../../../httpProxy.js';

describe('Fantawild item list caching', () => {
  let dest: any;
  const urls: string[] = [];

  beforeAll(async () => {
    const {Fantawild} = await import('../fantawild.js');
    dest = new Fantawild({config: {
      baseUrl: 'https://image.fangte.com',
      apiBaseUrl: 'https://leyou.fangte.com',
    }});
  });

  afterEach(() => {
    setHttpTransport(null);
    CacheLib.clearAll();
    urls.length = 0;
  });

  afterAll(() => stopHttpQueue());

  const rows = (fragment: string) =>
    (database.prepare('SELECT key FROM cache WHERE instr(key, ?) > 0').all(fragment) as Array<{key: string}>).length;

  test('stores no HTTP row for the item list, and getItems still dedupes by park', async () => {
    setHttpTransport(async (request: HttpRequestOptions) => {
      urls.push(String(request.url));
      return Response.json({data: [{id: 7, itemName: 'Ride', itemOpened: true, showTimeList: []}]});
    });

    const first = await dest.getItems(69, 'Asia/Shanghai');
    const second = await dest.getItems(69, 'Asia/Shanghai');

    expect(first).toEqual(second);
    expect(first[0].itemName).toBe('Ride');
    expect(urls.filter(u => u.includes('GetItemBusinessList'))).toHaveLength(1);
    expect(rows('GetItemBusinessList')).toBe(0);
    expect(rows(':getItems:')).toBe(1);
  });
});
