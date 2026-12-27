import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { GentingSkyworlds } from '../gentingskyworlds.js';
import { CacheLib, MethodCacheHit, setMethodCacheObserver } from '../../../cache.js';
import { setHttpTransport, HttpCaller, HttpRequestOptions } from '../../../httpProxy.js';

/**
 * The VQ bearer is fetched from an external token service through
 * `makeHttpRequest()`, so the HTTP transport sees the request and can answer
 * it, which is also how these tests keep off the network. Some services
 * expect the credential in a header other than `Authorization`, so
 * `tokenAuthHeader` makes the header name configurable (default
 * `Authorization`, backward-compat).
 */
describe('GentingSkyworlds.getAccessToken — the token-service request', () => {
    const ENV_KEYS = [
        'GENTINGSKYWORLDS_TOKENURL',
        'GENTINGSKYWORLDS_TOKENAUTH',
        'GENTINGSKYWORLDS_TOKENAUTHHEADER',
    ];
    let seen: Array<{ request: HttpRequestOptions; caller: HttpCaller }>;

    function tokenService(status = 200) {
        return async (request: HttpRequestOptions, caller: HttpCaller) => {
            seen.push({ request, caller });
            return new Response(JSON.stringify({ accessToken: 'TOK123', exp: 4102444800000 }), {
                status,
                headers: { 'content-type': 'application/json' },
            });
        };
    }

    beforeEach(() => {
        CacheLib.clear();
        for (const k of ENV_KEYS) delete process.env[k];
        seen = [];
        setHttpTransport(tokenService());
    });

    afterEach(() => {
        setHttpTransport(null);
        for (const k of ENV_KEYS) delete process.env[k];
        CacheLib.clear();
    });

    test('sends tokenAuth under a custom tokenAuthHeader when configured', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/a';
        process.env.GENTINGSKYWORLDS_TOKENAUTH = 'secret-abc';
        process.env.GENTINGSKYWORLDS_TOKENAUTHHEADER = 'x-custom-key';

        const token = await new GentingSkyworlds().getAccessToken();

        expect(token).toBe('TOK123');
        expect(seen).toHaveLength(1);
        const [{ request }] = seen;
        expect(request.method).toBe('GET');
        expect(request.url).toBe('https://token.example/a');
        expect(request.headers!['x-custom-key']).toBe('secret-abc');
        expect(request.headers).not.toHaveProperty('Authorization');
    });

    test('defaults to the Authorization header when tokenAuthHeader is unset (backward compatible)', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/b';
        process.env.GENTINGSKYWORLDS_TOKENAUTH = 'secret-def';

        await new GentingSkyworlds().getAccessToken();

        expect(seen[0].request.headers!['Authorization']).toBe('secret-def');
    });

    test('sends no credential header when tokenAuth is empty', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/c';

        await new GentingSkyworlds().getAccessToken();

        const { headers } = seen[0].request;
        expect(headers).not.toHaveProperty('Authorization');
        expect(Object.keys(headers!).sort()).toEqual(['Accept', 'accept-encoding', 'user-agent']);
    });

    test('reaches the HTTP transport with its caller, and caches the token', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/d';
        const park = new GentingSkyworlds();

        expect(await park.getAccessToken()).toBe('TOK123');
        expect(await park.getAccessToken()).toBe('TOK123');

        expect(seen).toHaveLength(1);
        expect(seen[0].caller).toMatchObject({ className: 'GentingSkyworlds', methodName: 'getAccessToken' });
    });

    test('reports the cached token to the method cache observer with its caller, not the token or the URL', async () => {
        // tokenUrl is configuration and can carry a credential, so neither the
        // key nor the caller an observer is handed may carry it.
        const tokenUrl = 'https://token.example/url-path-secret/f?api_key=url-secret';
        process.env.GENTINGSKYWORLDS_TOKENURL = tokenUrl;
        const hits: MethodCacheHit[] = [];
        setMethodCacheObserver((hit) => { hits.push(hit); });
        try {
            const park = new GentingSkyworlds();
            await park.getAccessToken();
            await park.getAccessToken();

            expect(seen).toHaveLength(1);
            expect(hits).toHaveLength(1);
            expect(hits[0].key).toMatch(/^GentingSkyworlds:accessToken:[0-9a-f]{16}$/);
            expect(hits[0].caller).toEqual({ className: 'GentingSkyworlds', methodName: 'getAccessToken', instanceId: seen[0].caller.instanceId });

            const reported = JSON.stringify(hits[0]);
            for (const secret of ['TOK123', 'url-secret', 'url-path-secret', 'token.example', tokenUrl]) {
                expect(reported).not.toContain(secret);
            }
        } finally {
            setMethodCacheObserver(null);
        }
    });

    test('keeps the token service URL out of the stored cache key', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/g?api_key=url-secret';

        await new GentingSkyworlds().getAccessToken();

        const keys = CacheLib.keys().filter((key) => key.includes('accessToken'));
        expect(keys).toHaveLength(1);
        expect(keys[0]).toMatch(/^GentingSkyworlds:accessToken:[0-9a-f]{16}$/);
    });

    test('asks again when the token service URL changes, and not when it comes back', async () => {
        const park = () => new GentingSkyworlds();

        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/one';
        await park().getAccessToken();
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/two';
        await park().getAccessToken();

        // A new URL must not be served the old URL's token.
        expect(seen.map((s) => s.request.url)).toEqual(['https://token.example/one', 'https://token.example/two']);

        // Each URL keeps its own entry, so going back to the first is a hit.
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/one';
        await park().getAccessToken();
        expect(seen).toHaveLength(2);
    });

    test('still resolves a token when the configured tokenUrl is not a plain string', async () => {
        // Instance config is typed string | string[] and is not coerced, so a
        // caller can hand over a URL object or a one-element list. The key used
        // to be a template string, which accepted both.
        const href = 'https://token.example/h';
        for (const tokenUrl of [new URL(href), [href]]) {
            CacheLib.clear();
            seen = [];
            const park = new GentingSkyworlds({ config: { tokenUrl: tokenUrl as any } });

            await expect(park.getAccessToken()).resolves.toBe('TOK123');
            await expect(park.getAccessToken()).resolves.toBe('TOK123');

            expect(seen).toHaveLength(1);
        }
    });

    test('returns an empty string when the token service fails, and asks again next time', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://token.example/e';
        setHttpTransport(tokenService(503));
        const park = new GentingSkyworlds();

        expect(await park.getAccessToken()).toBe('');
        expect(await park.getAccessToken()).toBe('');

        expect(seen).toHaveLength(2);
    });

    test('makes no request without a tokenUrl', async () => {
        expect(await new GentingSkyworlds().getAccessToken()).toBe('');
        expect(seen).toHaveLength(0);
    });
});

/**
 * Upstream can stop accepting a bearer long before the bearer's own `exp`:
 * it answers 403 `access_token_expired` / "unable to find user device" about
 * 24 hours after the login. The token service then publishes a new one, and a
 * destination that keeps its cached copy ships no virtual queue data until
 * that copy leaves the cache, up to 3 hours later.
 */
describe('GentingSkyworlds.getDesireItinerary: a refused token', () => {
    const TOKEN_URL = 'https://token.example/refused';
    const API_BASE = 'https://api.genting.example';
    const REFUSAL = {error: {code: 'access_token_expired', debug: 'unable to find user device'}};
    const RIDES = [{id: 'ride-1', fullVqReservation: false}];

    /** What the token service publishes, and which bearer upstream accepts. */
    let published: string;
    let accepted: string;
    let refusalStatus: number;
    let tokenRequests: number;
    let bearers: string[];

    const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});

    /** A new destination object, as the 60 s result cache would otherwise answer. */
    async function poll() {
        CacheLib.clearMatching('GentingSkyworlds', {contains: 'getDesireItinerary'});
        CacheLib.clearMatching('GentingSkyworlds', {contains: 'desire-itinerary'});
        return new GentingSkyworlds({config: {tokenUrl: TOKEN_URL, apiBase: API_BASE, apiKey: 'k'}}).getDesireItinerary();
    }

    beforeEach(() => {
        CacheLib.clear();
        published = accepted = 'TOKEN-A';
        refusalStatus = 403;
        tokenRequests = 0;
        bearers = [];
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        setHttpTransport(async (request: HttpRequestOptions) => {
            if (request.url === TOKEN_URL) {
                tokenRequests++;
                return json({accessToken: published, exp: 4102444800000});
            }
            const bearer = String(request.headers!['Authorization']).replace('Bearer ', '');
            bearers.push(bearer);
            return bearer === accepted ? json({result: RIDES}) : json(REFUSAL, refusalStatus);
        });
    });

    afterEach(() => {
        setHttpTransport(null);
        vi.restoreAllMocks();
        CacheLib.clear();
    });

    test('is replaced by the newly published one within the same poll', async () => {
        expect(await poll()).toEqual(RIDES);
        published = accepted = 'TOKEN-B';

        expect(await poll()).toEqual(RIDES);

        expect(bearers).toEqual(['TOKEN-A', 'TOKEN-A', 'TOKEN-B']);
        expect(tokenRequests).toBe(2);
    });

    test('is not sent twice in a poll while nothing newer is published, and recovers once it is', async () => {
        expect(await poll()).toEqual(RIDES);
        accepted = 'TOKEN-B';

        expect(await poll()).toEqual([]);
        expect(await poll()).toEqual([]);
        expect(bearers).toEqual(['TOKEN-A', 'TOKEN-A', 'TOKEN-A']);

        published = 'TOKEN-B';
        expect(await poll()).toEqual(RIDES);
    });

    test('gives up after one retry when the new token is refused as well', async () => {
        accepted = 'none';
        expect(await poll()).toEqual([]);
        published = 'TOKEN-B';
        bearers = [];

        expect(await poll()).toEqual([]);

        expect(bearers).toEqual(['TOKEN-A', 'TOKEN-B']);
    });

    test('keeps the cached token on an error that is not a refusal', async () => {
        expect(await poll()).toEqual(RIDES);
        accepted = 'none';
        refusalStatus = 404;

        expect(await poll()).toEqual([]);

        expect(tokenRequests).toBe(1);
    });
});
