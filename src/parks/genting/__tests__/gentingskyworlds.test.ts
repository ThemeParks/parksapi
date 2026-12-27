import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { GentingSkyworlds } from '../gentingskyworlds.js';
import { CacheLib, MethodCacheHit, setMethodCacheObserver } from '../../../cache.js';
import { setHttpTransport, HttpCaller, HttpRequestOptions } from '../../../httpProxy.js';

describe('GentingSkyworlds configuration', () => {
    const ENV_KEYS = [
        'GENTINGSKYWORLDS_TOKENURL',
        'GENTINGSKYWORLDS_TOKENAUTH',
        'GENTINGSKYWORLDS_TOKENAUTHHEADER',
    ];
    let seen: Array<{ request: HttpRequestOptions; caller: HttpCaller }>;

    function respond(status = 200) {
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
        setHttpTransport(respond());
    });

    afterEach(() => {
        setHttpTransport(null);
        for (const k of ENV_KEYS) delete process.env[k];
        CacheLib.clear();
    });

    test('uses the configured header', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/a';
        process.env.GENTINGSKYWORLDS_TOKENAUTH = 'secret-abc';
        process.env.GENTINGSKYWORLDS_TOKENAUTHHEADER = 'x-custom-key';

        const token = await new GentingSkyworlds().getAccessToken();

        expect(token).toBe('TOK123');
        expect(seen).toHaveLength(1);
        const [{ request }] = seen;
        expect(request.method).toBe('GET');
        expect(request.url).toBe('https://config.example/a');
        expect(request.headers!['x-custom-key']).toBe('secret-abc');
        expect(request.headers).not.toHaveProperty('Authorization');
    });

    test('uses the default header', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/b';
        process.env.GENTINGSKYWORLDS_TOKENAUTH = 'secret-def';

        await new GentingSkyworlds().getAccessToken();

        expect(seen[0].request.headers!['Authorization']).toBe('secret-def');
    });

    test('omits an empty value', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/c';

        await new GentingSkyworlds().getAccessToken();

        const { headers } = seen[0].request;
        expect(headers).not.toHaveProperty('Authorization');
        expect(Object.keys(headers!).sort()).toEqual(['Accept', 'accept-encoding', 'user-agent']);
    });

    test('reaches the HTTP transport with its caller', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/d';
        const park = new GentingSkyworlds();

        expect(await park.getAccessToken()).toBe('TOK123');
        expect(await park.getAccessToken()).toBe('TOK123');

        expect(seen).toHaveLength(1);
        expect(seen[0].caller).toMatchObject({ className: 'GentingSkyworlds', methodName: 'getAccessToken' });
    });

    test('reports to the method cache observer without configured values', async () => {
        const tokenUrl = 'https://config.example/url-path-secret/f?api_key=url-secret';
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
            for (const secret of ['TOK123', 'url-secret', 'url-path-secret', 'config.example', tokenUrl]) {
                expect(reported).not.toContain(secret);
            }
        } finally {
            setMethodCacheObserver(null);
        }
    });

    test('keeps configured values out of the key', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/g?api_key=url-secret';

        await new GentingSkyworlds().getAccessToken();

        const keys = CacheLib.keys().filter((key) => key.includes('accessToken'));
        expect(keys).toHaveLength(1);
        expect(keys[0]).toMatch(/^GentingSkyworlds:accessToken:[0-9a-f]{16}$/);
    });

    test('follows a configuration change', async () => {
        const park = () => new GentingSkyworlds();

        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/one';
        await park().getAccessToken();
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/two';
        await park().getAccessToken();

        expect(seen.map((s) => s.request.url)).toEqual(['https://config.example/one', 'https://config.example/two']);

        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/one';
        await park().getAccessToken();
        expect(seen).toHaveLength(2);
    });

    test('accepts a value that is not a plain string', async () => {
        const href = 'https://config.example/h';
        for (const tokenUrl of [new URL(href), [href]]) {
            CacheLib.clear();
            seen = [];
            const park = new GentingSkyworlds({ config: { tokenUrl: tokenUrl as any } });

            await expect(park.getAccessToken()).resolves.toBe('TOK123');
            await expect(park.getAccessToken()).resolves.toBe('TOK123');

            expect(seen).toHaveLength(1);
        }
    });

    test('returns an empty string on failure', async () => {
        process.env.GENTINGSKYWORLDS_TOKENURL = 'https://config.example/e';
        setHttpTransport(respond(503));
        const park = new GentingSkyworlds();

        expect(await park.getAccessToken()).toBe('');
        expect(await park.getAccessToken()).toBe('');

        expect(seen).toHaveLength(2);
    });

    test('makes no request when not configured', async () => {
        expect(await new GentingSkyworlds().getAccessToken()).toBe('');
        expect(seen).toHaveLength(0);
    });
});
