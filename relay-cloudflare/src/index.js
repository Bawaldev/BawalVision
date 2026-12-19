export { RelayRoom } from './relay-room.js';

const DEVICE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const encoder = new TextEncoder();

function defaultDevice(env) {
    return String(env.RELAY_DEFAULT_DEVICE || 'default').trim() || 'default';
}

function normalizeDevice(value, env) {
    const raw = String(value || defaultDevice(env)).trim();
    return DEVICE_RE.test(raw) ? raw : '';
}

function tokenMatches(expected, supplied) {
    if (!expected) return true;
    if (typeof supplied !== 'string') return false;
    const a = encoder.encode(expected);
    const b = encoder.encode(supplied);
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a[i] ^ b[i];
    }
    return diff === 0;
}

function json(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
        }
    });
}

function clientIp(request) {
    // CF-Connecting-IP is authoritative on Workers. The fallback lets local
    // `wrangler dev` / tests exercise the same-network check.
    return String(
        request.headers.get('CF-Connecting-IP') ||
        request.headers.get('x-relay-client-ip') ||
        ''
    ).trim();
}

function viewKeyAuthorized(request, env) {
    const expected = env.RELAY_VIEW_KEY || '';
    if (!expected) return false;
    return tokenMatches(expected, new URL(request.url).searchParams.get('key'));
}

function withRelayContext(request, ip, viewAuthorized) {
    const headers = new Headers(request.headers);
    if (ip) headers.set('x-relay-client-ip', ip);
    else headers.delete('x-relay-client-ip');
    if (viewAuthorized) headers.set('x-relay-view-authorized', '1');
    else headers.delete('x-relay-view-authorized');
    return new Request(request, { headers });
}

function upgradeError(status, message) {
    return json({ error: message }, status);
}

const rateBuckets = new Map();

function allowRequest(request, env) {
    const rps = Number(env.RELAY_RATE_LIMIT_RPS ?? 30);
    const burst = Number(env.RELAY_RATE_LIMIT_BURST ?? 60);
    if (!(rps > 0)) return true;
    const ip = clientIp(request) || 'unknown';
    const now = Date.now();
    let bucket = rateBuckets.get(ip);
    if (!bucket) {
        bucket = { tokens: burst, last: now };
        rateBuckets.set(ip, bucket);
    }
    const elapsed = Math.max(0, (now - bucket.last) / 1000);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed * rps);
    bucket.last = now;
    if (rateBuckets.size > 8192) {
        for (const [k, b] of rateBuckets) {
            if (now - b.last > 60000) rateBuckets.delete(k);
        }
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
}

function corsPreflight() {
    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Max-Age': '86400'
        }
    });
}

export default {
    async fetch(request, env) {
        if (!allowRequest(request, env)) {
            return json({ error: 'rate limit exceeded' }, 429);
        }
        const url = new URL(request.url);

        if (request.method === 'OPTIONS') {
            return corsPreflight();
        }

        if (url.pathname === '/' && request.method === 'GET') {
            return new Response(
                'BawalVision camera relay (Cloudflare)\n' +
                'GET /health?device=<id>\n' +
                'WS /ingest?device=<id>&key=<ingest-key>\n' +
                'WS /watch?device=<id>[&key=<view-key>]\n',
                {
                    headers: {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'Access-Control-Allow-Origin': '*'
                    }
                }
            );
        }

        if ((url.pathname === '/health' || url.pathname === '/stats') && request.method === 'GET') {
            const device = normalizeDevice(url.searchParams.get('device'), env);
            if (!device) {
                return json({ error: 'invalid device id' }, 400);
            }
            try {
                const id = env.RELAY.idFromName(device);
                const statsRequest = withRelayContext(
                    new Request('https://relay.internal/stats'),
                    clientIp(request),
                    viewKeyAuthorized(request, env)
                );
                const statsRes = await env.RELAY.get(id).fetch(statsRequest);
                const stats = await statsRes.json();
                return json({
                    status: 'ok',
                    service: 'bawal-camera-relay-cf',
                    device,
                    ...stats
                });
            } catch {
                return json({ status: 'error', error: 'relay unavailable' }, 503);
            }
        }

        if (request.method !== 'GET' ||
            (url.pathname !== '/ingest' && url.pathname !== '/watch')) {
            return json({ error: 'not found' }, 404);
        }

        const upgrade = String(request.headers.get('Upgrade') || '').toLowerCase();
        if (upgrade !== 'websocket') {
            return upgradeError(426, 'expected websocket');
        }

        const device = normalizeDevice(url.searchParams.get('device'), env);
        if (!device) {
            return upgradeError(400, 'invalid device id');
        }

        let viewAuthorized = false;
        if (url.pathname === '/ingest') {
            if (!tokenMatches(env.RELAY_INGEST_KEY || '', url.searchParams.get('key'))) {
                return upgradeError(401, 'invalid ingest key');
            }
        } else if (env.RELAY_VIEW_KEY) {
            // A configured view key is the reliable access gate. Same-public-IP
            // is only a best-effort fallback and fails behind carrier NAT.
            viewAuthorized = viewKeyAuthorized(request, env);
            if (!viewAuthorized) {
                return upgradeError(401, 'invalid view key');
            }
        }

        const id = env.RELAY.idFromName(device);
        return env.RELAY.get(id).fetch(
            withRelayContext(request, clientIp(request), viewAuthorized)
        );
    }
};
