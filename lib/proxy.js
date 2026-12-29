'use strict';
// Proxy-first hybrid routing & HMAC-signed streaming proxy (HLS + MP4/Range).
//
// Routing policy in `hybrid` mode (STRICT ALLOWLIST):
//   - DEFAULT = 'proxy'! Unknown hosters, anything requiring custom headers
//     (Referer/Origin/User-Agent), and all IP/ASN-bound hosters ALWAYS go
//     through the server proxy so Nuvio/Stremio clients never stall on
//     "Starting Stream" when proxyHeaders are ignored.
//   - ONLY explicitly verified cross-IP, HEADER-FREE open CDNs go 'direct-open'
//     (0 server video traffic, no behaviorHints.proxyHeaders, no notWebReady).
//     Optional proxy fallback ("↻ Proxy") is still added for them too.
//
// Security:
//   - No open proxy! Every proxied URL is either registered server-side (/p/<id>.<ext>)
//     or HMAC-SHA256-signed (/ps/<payload>.<sig>.<ext>) with PROXY_SECRET.
//   - SSRF guard blocks loopback, RFC1918, link-local, and metadata hosts.

const crypto = require('crypto');
const net = require('net');
const { Readable } = require('stream');
const { lookupWithFallback } = require('./dnsFallback');

function envInt(name, fallback, min) {
    const n = parseInt(process.env[name] || '', 10);
    return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

const DEFAULT_SECRET = process.env.PROXY_SECRET || crypto.randomBytes(32).toString('hex');
const PROXY_TTL_MS = envInt('PROXY_TTL_SECONDS', 21600, 60) * 1000;
const UPSTREAM_TIMEOUT_MS = envInt('PROXY_UPSTREAM_TIMEOUT_MS', 25000, 5000);
const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;
const MAX_REGISTRY_SIZE = 50000;
const MAX_REDIRECTS = 5;

// STRICT ALLOWLIST: empirically verified cross-IP open CDNs that work with NO custom headers.
//   - zfs-bucket.online (Vidsonic):       200 OK cross-IP without headers
//   - 97bf1.com (Vidara):                 200 OK cross-IP without headers
//   - streamtape.* / tapecontent.net:     206 video/mp4 cross-IP without headers (datacenter IPs often get 403)
//   - pmd.netzkino-seite.netzkino.de:     206 video/mp4 official Netzkino CDN (DE/AT/CH, no headers)
const OPEN_NO_HEADER_HOST_PATTERNS = [
    /(^|\.)zfs-bucket\.online$/i,
    /(^|\.)97bf1\.com$/i,
    /(^|\.)streamtape\./i,
    /(^|\.)tapecontent\.net$/i,
    /(^|\.)hubu\.cloud$/i,
    /(^|\.)pmd\.netzkino-seite\.netzkino\.de$/i,
];

const ALLOWED_REQ_HEADERS = new Set([
    'referer', 'origin', 'user-agent', 'accept-language', 'cookie',
]);

function extraPatterns(envName) {
    return (process.env[envName] || '')
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);
}
const EXTRA_FORCE_PROXY = extraPatterns('FORCE_PROXY_HOSTS');
const EXTRA_FORCE_DIRECT = extraPatterns('FORCE_DIRECT_HOSTS');

function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

function isHostMatched(host, list) {
    return list.some(p => host === p || host.endsWith('.' + p) || host.includes(p));
}

/**
 * Proxy-first classification in hybrid mode:
 *   - 'proxy'       : default for everything (IP-bound, header-required, or unknown)
 *   - 'direct-open' : ONLY verified header-free cross-IP open CDNs
 */
function classifyStream(url) {
    const host = hostOf(url);
    if (!host) return 'proxy';

    if (EXTRA_FORCE_PROXY.length && isHostMatched(host, EXTRA_FORCE_PROXY)) return 'proxy';
    if (EXTRA_FORCE_DIRECT.length && isHostMatched(host, EXTRA_FORCE_DIRECT)) return 'direct-open';

    if (OPEN_NO_HEADER_HOST_PATTERNS.some(re => re.test(host))) return 'direct-open';

    // Default: ALWAYS proxy when unsure or when headers/IP binding may be required.
    return 'proxy';
}

function sanitizeHeaders(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [k, v] of Object.entries(raw)) {
        if (v == null || v === '') continue;
        if (ALLOWED_REQ_HEADERS.has(k.toLowerCase())) {
            out[k] = String(v);
        }
    }
    return out;
}

function guessExt(url) {
    try {
        const p = new URL(url).pathname.toLowerCase().replace(/\/+$/, '');
        if (p.endsWith('.m3u8') || p.includes('/hls') || p.includes('master')) return 'm3u8';
        if (p.endsWith('.mp4') || p.includes('/download/') || p.includes('/get_file/')) return 'mp4';
        if (p.endsWith('.mkv')) return 'mkv';
        if (p.endsWith('.ts')) return 'ts';
        if (p.endsWith('.m4s')) return 'm4s';
        if (p.endsWith('.aac')) return 'aac';
        if (p.endsWith('.vtt')) return 'vtt';
        if (p.endsWith('.key')) return 'key';
    } catch { /* ignore */ }
    return 'm3u8';
}

// ---------------------------------------------------------------------------
// Token Registry (/p/<id>.<ext>) + Stateless HMAC (/ps/<payload>.<sig>.<ext>)
// ---------------------------------------------------------------------------
const tokenMap = new Map();

function pruneRegistry() {
    const now = Date.now();
    if (tokenMap.size > MAX_REGISTRY_SIZE) {
        const excess = tokenMap.size - Math.floor(MAX_REGISTRY_SIZE * 0.8);
        let removed = 0;
        for (const [k, v] of tokenMap) {
            if (v.exp <= now || removed < excess) {
                tokenMap.delete(k);
                removed++;
            }
            if (removed >= excess && tokenMap.size <= MAX_REGISTRY_SIZE) break;
        }
    }
}

function b64uEncode(buf) {
    return Buffer.from(buf).toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
    const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
    return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function signPayload(payloadB64) {
    return b64uEncode(
        crypto.createHmac('sha256', DEFAULT_SECRET).update(payloadB64).digest().subarray(0, 16)
    );
}

function safeEqual(a, b) {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function registerStreamUrl(baseUrl, targetUrl, headers, forceExt) {
    const cleanHeaders = sanitizeHeaders(headers);
    const exp = Date.now() + PROXY_TTL_MS;
    const ext = forceExt || guessExt(targetUrl);

    const id = b64uEncode(
        crypto.createHmac('sha256', DEFAULT_SECRET)
            .update(targetUrl + '\n' + JSON.stringify(cleanHeaders))
            .digest()
            .subarray(0, 12)
    );
    pruneRegistry();
    tokenMap.set(id, { url: targetUrl, headers: cleanHeaders, exp });
    return `${baseUrl}/p/${id}.${ext}`;
}

function signedSegmentUrl(baseUrl, targetUrl, headers, extHint) {
    const cleanHeaders = sanitizeHeaders(headers);
    const exp = Date.now() + PROXY_TTL_MS;
    const payloadB64 = b64uEncode(JSON.stringify({ u: targetUrl, h: cleanHeaders, e: exp }));
    const sig = signPayload(payloadB64);
    const ext = extHint || guessExt(targetUrl);
    return `${baseUrl}/ps/${payloadB64}.${sig}.${ext}`;
}

function resolveProxyToken(kind, rawToken) {
    const stripped = rawToken.replace(/\.(m3u8|mp4|mkv|ts|m4s|aac|vtt|key|bin)$/i, '');
    if (kind === 'p') {
        const entry = tokenMap.get(stripped);
        if (!entry || entry.exp <= Date.now()) {
            if (entry) tokenMap.delete(stripped);
            return null;
        }
        return { url: entry.url, headers: entry.headers };
    }
    if (kind === 'ps') {
        const dot = stripped.lastIndexOf('.');
        if (dot <= 0) return null;
        const payloadB64 = stripped.slice(0, dot);
        const sig = stripped.slice(dot + 1);
        if (!safeEqual(sig, signPayload(payloadB64))) return null;
        try {
            const data = JSON.parse(b64uDecode(payloadB64).toString('utf8'));
            if (!data || !data.u || !data.e || data.e <= Date.now()) return null;
            return { url: String(data.u), headers: sanitizeHeaders(data.h) };
        } catch {
            return null;
        }
    }
    return null;
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------
function ssrfError(msg) {
    const err = new Error(msg);
    err.code = 'SSRF_BLOCKED';
    return err;
}

function parseIpv4Parts(ip) {
    if (!net.isIPv4(ip)) return null;
    return ip.split('.').map(Number);
}

function isPrivateIpv4Parts([a, b]) {
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true; // multicast (224.0.0.0/4) & reserved (240.0.0.0/4)
    return false;
}

function expandIpv6(ip) {
    let s = ip.toLowerCase().split('%')[0];
    const lastColon = s.lastIndexOf(':');
    if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
        const v4 = parseIpv4Parts(s.slice(lastColon + 1));
        if (!v4) return null;
        const hi = ((v4[0] << 8) | v4[1]).toString(16);
        const lo = ((v4[2] << 8) | v4[3]).toString(16);
        s = s.slice(0, lastColon + 1) + hi + ':' + lo;
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (halves.length === 1 && missing !== 0) return null;
    if (missing < 0) return null;
    const groups = left.concat(new Array(missing).fill('0'), right).map(g => parseInt(g, 16));
    if (groups.length !== 8 || groups.some(n => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
    return groups;
}

function isPrivateIp(rawIp) {
    const ip = String(rawIp || '').replace(/^\[|\]$/g, '');
    const v4 = parseIpv4Parts(ip);
    if (v4) return isPrivateIpv4Parts(v4);
    if (net.isIPv6(ip.split('%')[0])) {
        const g = expandIpv6(ip);
        if (!g) return true;
        const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
        if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: / ::1
        if (allZeroPrefix && (g[5] === 0xffff || g[5] === 0)) { // ::ffff:0:0/96 & ::/96
            if (isPrivateIpv4Parts([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])) return true;
        }
        if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
        if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
        if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
        if (g[0] === 0x2002 && isPrivateIpv4Parts([g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff])) return true; // 6to4
        if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
            if (isPrivateIpv4Parts([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff])) return true; // NAT64
        }
        return false;
    }
    return false;
}

async function assertSafeUrl(rawUrl) {
    let u;
    try { u = new URL(rawUrl); } catch { throw ssrfError('Invalid target URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw ssrfError('Disallowed protocol');
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
        throw ssrfError('Disallowed host');
    }
    if (net.isIP(host)) {
        if (isPrivateIp(host)) throw ssrfError('Disallowed private IP');
        return u.toString();
    }
    const addrs = await lookupWithFallback(host);
    if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) {
        throw ssrfError('Disallowed resolved IP');
    }
    return u.toString();
}

async function fetchWithSafeRedirects(initialUrl, method, headers, signal) {
    let currentUrl = await assertSafeUrl(initialUrl);
    const reqHeaders = Object.assign({}, headers);
    let currentMethod = method;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await fetch(currentUrl, {
            method: currentMethod,
            headers: reqHeaders,
            redirect: 'manual',
            signal,
        });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers.get('location');
            if (!loc) return { upstream: res, finalUrl: currentUrl };
            if (res.body && typeof res.body.cancel === 'function') {
                res.body.cancel().catch(() => {});
            }
            if (hop === MAX_REDIRECTS) throw new Error('Too many redirects');
            const prevOrigin = new URL(currentUrl).origin;
            const nextUrl = new URL(loc, currentUrl).toString();
            currentUrl = await assertSafeUrl(nextUrl);
            if (new URL(currentUrl).origin !== prevOrigin) {
                for (const k of Object.keys(reqHeaders)) {
                    if (k.toLowerCase() === 'cookie') delete reqHeaders[k];
                }
            }
            if (res.status === 303 && currentMethod !== 'HEAD') currentMethod = 'GET';
            continue;
        }
        return { upstream: res, finalUrl: currentUrl };
    }
    throw new Error('Too many redirects');
}

// ---------------------------------------------------------------------------
// HLS (.m3u8) Rewriting
// ---------------------------------------------------------------------------
function absolutize(ref, baseUrl) {
    try { return new URL(ref, baseUrl).toString(); } catch { return ref; }
}

function rewritePlaylist(text, playlistUrl, baseUrl, headers) {
    const rewriteUri = (rawRef) => {
        if (!rawRef || rawRef.startsWith('data:')) return rawRef;
        const abs = absolutize(rawRef, playlistUrl);
        if (!/^https?:\/\//i.test(abs)) return rawRef;
        const ext = guessExt(abs);
        const safeExt = ['m3u8', 'mp4', 'mkv', 'm4s', 'aac', 'vtt', 'key'].includes(ext) ? ext : 'ts';
        return signedSegmentUrl(baseUrl, abs, headers, safeExt);
    };

    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('#')) {
            if (trimmed.includes('URI="')) {
                lines[i] = line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewriteUri(uri)}"`);
            }
            continue;
        }
        lines[i] = rewriteUri(trimmed);
    }
    return lines.join('\n');
}

function isLikelyPlaylist(contentType, url, firstBytes) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('mpegurl') || ct.includes('x-mpegurl')) return true;
    const head = firstBytes ? firstBytes.toString('utf8', 0, Math.min(firstBytes.length, 64)).trimStart() : '';
    if (head.startsWith('#EXTM3U')) return true;
    if (/\.m3u8(\?|$)/i.test(url) && !ct.startsWith('video/')) return true;
    return false;
}

// ---------------------------------------------------------------------------
// HTTP Proxy Handler
// ---------------------------------------------------------------------------
function getPublicBaseUrl(req) {
    const configured = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (configured) return configured;
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = xfProto || (req.socket && req.socket.encrypted ? 'https' : 'http');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
    return `${proto}://${host}`;
}

async function handleProxyRequest(req, res, kind, rawToken) {
    const target = resolveProxyToken(kind, rawToken);
    if (!target) {
        res.writeHead(404, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify({ error: 'Proxy token invalid or expired' }));
        return;
    }

    const upstreamHeaders = Object.assign({}, target.headers);
    if (!Object.keys(upstreamHeaders).some(k => k.toLowerCase() === 'user-agent')) {
        upstreamHeaders['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    }
    if (req.headers.range) upstreamHeaders['Range'] = req.headers.range;
    if (req.headers['if-range']) upstreamHeaders['If-Range'] = req.headers['if-range'];
    upstreamHeaders['Accept-Encoding'] = 'identity';

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS);
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.once('close', onClose);

    let upstream;
    let finalUrl;
    try {
        const fetched = await fetchWithSafeRedirects(
            target.url,
            req.method === 'HEAD' ? 'HEAD' : 'GET',
            upstreamHeaders,
            ac.signal
        );
        upstream = fetched.upstream;
        finalUrl = fetched.finalUrl;
    } catch (e) {
        clearTimeout(timer);
        if (!res.headersSent && !res.writableEnded) {
            const isSsrf = e && e.code === 'SSRF_BLOCKED';
            res.writeHead(isSsrf ? 403 : 502, {
                'Content-Type': 'application/json; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
            });
            res.end(JSON.stringify({
                error: isSsrf
                    ? 'Target blocked: ' + e.message
                    : 'Upstream fetch failed: ' + (e.name === 'AbortError' ? 'timeout' : e.message),
            }));
        }
        return;
    }
    clearTimeout(timer);

    const ct = upstream.headers.get('content-type') || 'application/octet-stream';
    const isHlsByMeta = /mpegurl/i.test(ct) || (/\.m3u8(\?|$)/i.test(finalUrl) && !/video\//i.test(ct));

    if (req.method === 'HEAD') {
        if (upstream.body && typeof upstream.body.cancel === 'function') {
            upstream.body.cancel().catch(() => {});
        }
        const outH = {
            'Content-Type': isHlsByMeta ? 'application/vnd.apple.mpegurl; charset=utf-8' : ct,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
            'Cache-Control': 'no-store',
        };
        const cl = upstream.headers.get('content-length');
        const ar = upstream.headers.get('accept-ranges');
        const cr = upstream.headers.get('content-range');
        if (cl && !isHlsByMeta) outH['Content-Length'] = cl;
        if (ar) outH['Accept-Ranges'] = ar;
        if (cr) outH['Content-Range'] = cr;
        res.writeHead(upstream.status, outH);
        res.end();
        return;
    }

    if (upstream.status >= 400) {
        const body = await upstream.text().catch(() => '');
        if (!res.headersSent) {
            res.writeHead(upstream.status, {
                'Content-Type': 'text/plain; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
            });
            res.end(body.slice(0, 512) || `Upstream HTTP ${upstream.status}`);
        }
        return;
    }

    if (isHlsByMeta) {
        const cl = parseInt(upstream.headers.get('content-length') || '0', 10);
        if (cl > MAX_PLAYLIST_BYTES) {
            if (upstream.body && typeof upstream.body.cancel === 'function') {
                upstream.body.cancel().catch(() => {});
            }
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Playlist too large');
            return;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > MAX_PLAYLIST_BYTES) {
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            res.end('Playlist too large');
            return;
        }
        const text = buf.toString('utf8');
        if (text.trimStart().startsWith('#EXTM3U')) {
            const rewritten = rewritePlaylist(text, finalUrl, getPublicBaseUrl(req), target.headers);
            const outBuf = Buffer.from(rewritten, 'utf8');
            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                'Content-Length': String(outBuf.length),
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
            });
            res.end(outBuf);
            return;
        }
        res.writeHead(upstream.status, {
            'Content-Type': ct,
            'Content-Length': String(buf.length),
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
    }

    const canPeek = !req.headers.range && upstream.body && /text\/|octet-stream|application\/x-/i.test(ct);
    if (canPeek) {
        const reader = upstream.body.getReader();
        const { value: first, done } = await reader.read();
        if (done || !first) {
            res.writeHead(upstream.status, { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*' });
            res.end();
            return;
        }
        const firstBuf = Buffer.from(first);
        if (isLikelyPlaylist(ct, finalUrl, firstBuf)) {
            const chunks = [firstBuf];
            let total = firstBuf.length;
            let tooLarge = total > MAX_PLAYLIST_BYTES;
            while (!tooLarge) {
                const { value, done: d } = await reader.read();
                if (d) break;
                const b = Buffer.from(value);
                total += b.length;
                if (total > MAX_PLAYLIST_BYTES) {
                    tooLarge = true;
                    reader.cancel().catch(() => {});
                    break;
                }
                chunks.push(b);
            }
            if (tooLarge) {
                res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
                res.end('Playlist too large');
                return;
            }
            const fullText = Buffer.concat(chunks).toString('utf8');
            const rewritten = rewritePlaylist(fullText, finalUrl, getPublicBaseUrl(req), target.headers);
            const outBuf = Buffer.from(rewritten, 'utf8');
            res.writeHead(200, {
                'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
                'Content-Length': String(outBuf.length),
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store',
            });
            res.end(outBuf);
            return;
        }
        const outH = {
            'Content-Type': ct,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
            'Cache-Control': 'no-store',
        };
        for (const h of ['content-length', 'accept-ranges', 'content-range']) {
            const v = upstream.headers.get(h);
            if (v) outH[h] = v;
        }
        res.writeHead(upstream.status, outH);
        res.write(firstBuf);
        try {
            while (!res.writableEnded && !res.destroyed) {
                const { value, done: d } = await reader.read();
                if (d) break;
                if (!res.write(value)) {
                    await new Promise(resolve => {
                        const finish = () => {
                            res.removeListener('drain', finish);
                            res.removeListener('close', finish);
                            res.removeListener('error', finish);
                            resolve();
                        };
                        res.once('drain', finish);
                        res.once('close', finish);
                        res.once('error', finish);
                    });
                }
            }
        } catch { /* client disconnected */ } finally {
            reader.cancel().catch(() => {});
        }
        if (!res.writableEnded) res.end();
        return;
    }

    const outH = {
        'Content-Type': ct,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
        'Cache-Control': 'no-store',
    };
    for (const h of ['content-length', 'accept-ranges', 'content-range']) {
        const v = upstream.headers.get(h);
        if (v) outH[h] = v;
    }
    res.writeHead(upstream.status, outH);
    if (!upstream.body) {
        res.end();
        return;
    }
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
    res.once('close', () => { stream.destroy(); });
    res.once('error', () => { stream.destroy(); });
    stream.pipe(res);
}

module.exports = {
    classifyStream,
    sanitizeHeaders,
    registerStreamUrl,
    handleProxyRequest,
    getPublicBaseUrl,
    guessExt,
    isPrivateIp,
    assertSafeUrl,
    fetchWithSafeRedirects,
    PROXY_TTL_MS,
};
