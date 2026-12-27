import {describe, test, expect, beforeEach, afterEach, vi} from 'vitest';
import {GentingSkyworlds} from '../gentingskyworlds.js';
import {CacheLib} from '../../../cache.js';
import {setHttpTransport, HttpRequestOptions} from '../../../httpProxy.js';

describe('GentingSkyworlds queue request retry', () => {
    const CONFIG_URL = 'https://config.example/a';
    const RIDES = [{id: 'ride-1', fullVqReservation: false}];
    let current: string;
    let good: string;
    let sent: string[];

    const json = (body: unknown, code = 200) =>
        new Response(JSON.stringify(body), {status: code, headers: {'content-type': 'application/json'}});

    async function poll() {
        CacheLib.clearMatching('GentingSkyworlds', {contains: 'getDesireItinerary'});
        CacheLib.clearMatching('GentingSkyworlds', {contains: 'desire-itinerary'});
        return new GentingSkyworlds({config: {tokenUrl: CONFIG_URL, apiBase: 'https://api.example', apiKey: 'k'}}).getDesireItinerary();
    }

    beforeEach(() => {
        CacheLib.clear();
        current = good = 'A';
        sent = [];
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        setHttpTransport(async (request: HttpRequestOptions) => {
            if (request.url === CONFIG_URL) {
                return json({accessToken: current});
            }
            const value = String(request.headers!['Authorization']).split(' ')[1];
            sent.push(value);
            return value === good ? json({result: RIDES}) : json({}, 404);
        });
    });

    afterEach(() => {
        setHttpTransport(null);
        vi.restoreAllMocks();
        CacheLib.clear();
    });

    test('a failed request is retried once and succeeds', async () => {
        expect(await poll()).toEqual(RIDES);
        current = good = 'B';
        expect(await poll()).toEqual(RIDES);
        expect(sent).toEqual(['A', 'A', 'B']);
    });

    test('nothing is retried when nothing changed, and a later poll recovers', async () => {
        expect(await poll()).toEqual(RIDES);
        good = 'B';
        expect(await poll()).toEqual([]);
        expect(await poll()).toEqual([]);
        expect(sent).toEqual(['A', 'A', 'A']);
        current = 'B';
        expect(await poll()).toEqual(RIDES);
    });

    test('it gives up after one retry', async () => {
        expect(await poll()).toEqual(RIDES);
        current = 'B';
        good = 'none';
        expect(await poll()).toEqual([]);
        expect(sent).toEqual(['A', 'A', 'B']);
    });
});
