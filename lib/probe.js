'use strict';
// Lightweight parallel metadata prober for resolved stream URLs.
//
// Extracts real technical details so Nuvio/Stremio stream cards can display:
//   - Resolution (1080p, 720p, 480p, 360p, 4K) from HLS #EXT-X-STREAM-INF
//   - Bitrate (e.g. "1,4 Mbit/s" / "885 kbit/s") from HLS AVERAGE-BANDWIDTH /
//     BANDWIDTH or MP4 Content-Length / TMDB runtime
//   - File size (exact for MP4 via HEAD / Range 0-0; estimated "≈ ..." for HLS
//     via bitrate * TMDB runtime)
//
// Results are cached by URL (default 30 min) and bounded by strict per-request
// and overall timeouts so scraping stays snappy.

const { TtlCache } = require('./cache');
const { sanitizeHeaders, fetchWithSafeRedirects } = require('./proxy');

function envInt(name, fallback, min) {
    const n = parseInt(process.env[name] || '', 10);
    return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

const PROBE_ENABLED = !/^(0|false|no|off)$/i.test(process.env.PROBE_METADATA || 'true');
const PROBE_CACHE_TTL_MS = envInt('PROBE_CACHE_TTL_SECONDS', 1800, 60) * 1000;
const PROBE_PER_URL_TIMEOUT_MS = envInt('PROBE_PER_URL_TIMEOUT_MS', 2500, 800);
const PROBE_OVERALL_TIMEOUT_MS = envInt('PROBE_OVERALL_TIMEOUT_MS', 4500, 1500);
const PROBE_CONCURRENCY = envInt('PROBE_CONCURRENCY', 10, 2);
const MAX_PROBE_PLAYLIST_BYTES = 2 * 1024 * 1024;
const RUNTIME_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const probeCache = new TtlCache(PROBE_CACHE_TTL_MS, 4000);
const runtimeCache = new TtlCache(RUNTIME_CACHE_TTL_MS, 10000);

// Width-aware label so cinemascope BluRays like 1920x800 show 1080p (not 800p)
function formatResolution(width, height) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    if (!w && !h) return null;
    if (w >= 3600 || h >= 2000) return '4K';
    if (w >= 2400 || h >= 1350) return '1440p';
    if (w >= 1800 || h >= 1000) return '1080p';
    if (w >= 1260 || h >= 680) return '720p';
    if (h >= 540 && h <= 600 && w < 1000) return '576p';
    if (w >= 800 || h >= 460) return '480p';
    if (h >= 340) return '360p';
    return h ? h + 'p' : null;
}

function formatSize(bytes) {
    const b = Number(bytes);
    if (!Number.isFinite(b) || b <= 0) return null;
    if (b >= 1024 * 1024 * 1024) {
        return (b / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',') + ' GB';
    }
    const mb = b / (1024 * 1024);
    return (mb >= 100 ? Math.round(mb).toString() : mb.toFixed(1).replace('.', ',')) + ' MB';
}

function formatBitrate(bps) {
    const v = Number(bps);
    if (!Number.isFinite(v) || v <= 0) return null;
    if (v >= 1000000) {
        return (v / 1000000).toFixed(1).replace('.', ',') + ' Mbit/s';
    }
    return Math.round(v / 1000) + ' kbit/s';
}

// Parse highest-quality variant from an HLS master playlist
function parseHlsMaster(text) {
    let best = null;
    const lines = String(text || '').split(/\r?\n/);
    for (const line of lines) {
        if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
        const avgM = line.match(/AVERAGE-BANDWIDTH=(\d+)/i);
        const bwM = line.match(/(?:^|,)BANDWIDTH=(\d+)/i);
        const resM = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const avgBw = avgM ? Number(avgM[1]) : 0;
        const peakBw = bwM ? Number(bwM[1]) : 0;
        const effectiveBw = avgBw || peakBw;
        const width = resM ? Number(resM[1]) : 0;
        const height = resM ? Number(resM[2]) : 0;
        const score = (width * height) * 1000 + effectiveBw;
        if (!best || score > best.score) {
            best = {
                width,
                height,
                resolution: formatResolution(width, height),
                bitrateBps: effectiveBw || null,
                isAvgBitrate: !!avgBw,
                score,
            };
        }
    }
    return best ? {
        resolution: best.resolution,
        width: best.width,
        height: best.height,
        bitrateBps: best.bitrateBps,
        isAvgBitrate: best.isAvgBitrate,
    } : null;
}

// Lookup movie or episode runtime (seconds) via TMDB, heavily cached
async function getRuntimeSeconds(tmdbId, mediaType, season, episode) {
    if (!tmdbId) return null;
    const isTv = mediaType === 'tv' || mediaType === 'series';
    const key = isTv ? `tv:${tmdbId}:${season || 1}:${episode || 1}` : `movie:${tmdbId}`;
    const cached = runtimeCache.get(key);
    if (cached !== undefined) return cached;

    const apiKey = process.env.TMDB_API_KEY || '';
    if (!apiKey) return null;

    let sec = null;
    try {
        if (isTv) {
            if (season != null && episode != null) {
                const epUrl = `https://api.themoviedb.org/3/tv/${encodeURIComponent(tmdbId)}/season/${encodeURIComponent(season)}/episode/${encodeURIComponent(episode)}?api_key=${apiKey}&language=de-DE`;
                const r = await fetch(epUrl, { signal: AbortSignal.timeout(3000) });
                if (r.ok) {
                    const d = await r.json();
                    if (d && Number(d.runtime) > 0) sec = Number(d.runtime) * 60;
                }
            }
            if (!sec) {
                const showUrl = `https://api.themoviedb.org/3/tv/${encodeURIComponent(tmdbId)}?api_key=${apiKey}&language=de-DE`;
                const r = await fetch(showUrl, { signal: AbortSignal.timeout(3000) });
                if (r.ok) {
                    const d = await r.json();
                    const rt = (Array.isArray(d.episode_run_time) && d.episode_run_time[0]) || (d.last_episode_to_air && d.last_episode_to_air.runtime);
                    if (Number(rt) > 0) sec = Number(rt) * 60;
                }
            }
        } else {
            const mUrl = `https://api.themoviedb.org/3/movie/${encodeURIComponent(tmdbId)}?api_key=${apiKey}&language=de-DE`;
            const r = await fetch(mUrl, { signal: AbortSignal.timeout(3000) });
            if (r.ok) {
                const d = await r.json();
                if (d && Number(d.runtime) > 0) sec = Number(d.runtime) * 60;
            }
        }
    } catch { /* ignore */ }

    runtimeCache.set(key, sec, sec ? RUNTIME_CACHE_TTL_MS : 10 * 60 * 1000);
    return sec;
}

function isHlsUrl(url) {
    return /\.m3u8(\?|$)|\/hls/i.test(url);
}

function isMp4Url(url) {
    return /\.mp4(\?|\/|$)|\/download\/|\/get_file\//i.test(url);
}

function makeHeaders(raw) {
    const h = sanitizeHeaders(raw);
    if (!Object.keys(h).some(k => k.toLowerCase() === 'user-agent')) {
        h['User-Agent'] = UA;
    }
    return h;
}

function cancelBody(res) {
    if (res && res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
    }
}

async function probeOne(url, rawHeaders) {
    const cached = probeCache.get(url);
    if (cached !== undefined) return cached;

    const headers = makeHeaders(rawHeaders);
    let result = null;

    try {
        if (isHlsUrl(url)) {
            const { upstream: r, finalUrl } = await fetchWithSafeRedirects(
                url,
                'GET',
                Object.assign({}, headers, { 'Accept-Encoding': 'identity' }),
                AbortSignal.timeout(PROBE_PER_URL_TIMEOUT_MS)
            );
            const cl = parseInt(r.headers.get('content-length') || '0', 10);
            const ct = (r.headers.get('content-type') || '').toLowerCase();
            if (r.ok && (!Number.isFinite(cl) || cl <= MAX_PROBE_PLAYLIST_BYTES) && (/mpegurl|text\/|octet-stream/i.test(ct) || isHlsUrl(finalUrl || url))) {
                const txt = await r.text();
                if (txt.trimStart().startsWith('#EXTM3U')) {
                    const info = parseHlsMaster(txt);
                    if (info) {
                        result = {
                            kind: 'hls',
                            resolution: info.resolution,
                            bitrateBps: info.bitrateBps,
                            isAvgBitrate: info.isAvgBitrate,
                            sizeBytes: null,
                        };
                    }
                }
            } else {
                cancelBody(r);
            }
        } else if (isMp4Url(url)) {
            let size = null;
            try {
                const { upstream: r } = await fetchWithSafeRedirects(
                    url,
                    'HEAD',
                    headers,
                    AbortSignal.timeout(PROBE_PER_URL_TIMEOUT_MS)
                );
                if (r.ok) {
                    const cl = parseInt(r.headers.get('content-length') || '0', 10);
                    if (cl > 1024 * 1024) size = cl; // ignore tiny error bodies
                }
                cancelBody(r);
            } catch { /* fall through to Range 0-0 */ }
            if (!size) {
                const { upstream: r } = await fetchWithSafeRedirects(
                    url,
                    'GET',
                    Object.assign({}, headers, { Range: 'bytes=0-0' }),
                    AbortSignal.timeout(PROBE_PER_URL_TIMEOUT_MS)
                );
                try {
                    if (r.status === 206 || r.ok) {
                        const cr = r.headers.get('content-range') || '';
                        const m = cr.match(/\/(\d+)\s*$/);
                        if (m && Number(m[1]) > 1024 * 1024) size = Number(m[1]);
                        else {
                            const cl = parseInt(r.headers.get('content-length') || '0', 10);
                            if (cl > 1024 * 1024) size = cl;
                        }
                    }
                } finally {
                    cancelBody(r);
                }
            }
            if (size) {
                result = {
                    kind: 'mp4',
                    resolution: null,
                    bitrateBps: null,
                    isAvgBitrate: false,
                    sizeBytes: size,
                };
            }
        }
    } catch { /* silent: probing is best-effort */ }

    probeCache.set(url, result, result ? PROBE_CACHE_TTL_MS : 5 * 60 * 1000);
    return result;
}

// Probe a list of raw stream objects in parallel with bounded concurrency & overall timeout.
// Returns a Map(url -> { resolution, sizeBytes, sizeEstimated, bitrateBps, bitrateEstimated })
async function probeStreams(rawStreams, runtimeSec) {
    const out = new Map();
    if (!PROBE_ENABLED || !Array.isArray(rawStreams) || !rawStreams.length) return out;

    const unique = [];
    const seen = new Set();
    for (const s of rawStreams) {
        if (!s || !s.url || !/^https?:\/\//i.test(s.url) || seen.has(s.url)) continue;
        seen.add(s.url);
        unique.push(s);
    }

    let idx = 0;
    const deadline = Date.now() + PROBE_OVERALL_TIMEOUT_MS;
    const worker = async () => {
        while (idx < unique.length && Date.now() < deadline) {
            const s = unique[idx++];
            const info = await probeOne(s.url, s.headers);
            if (!info) continue;
            let sizeBytes = info.sizeBytes;
            let sizeEstimated = false;
            let bitrateBps = info.bitrateBps;
            let bitrateEstimated = false;

            if (info.kind === 'hls') {
                if (bitrateBps && runtimeSec > 0) {
                    sizeBytes = Math.round((bitrateBps * runtimeSec) / 8);
                    sizeEstimated = true;
                }
                if (bitrateBps && !info.isAvgBitrate) bitrateEstimated = true;
            } else if (info.kind === 'mp4') {
                if (sizeBytes && runtimeSec > 0) {
                    bitrateBps = Math.round((sizeBytes * 8) / runtimeSec);
                    bitrateEstimated = true;
                }
            }

            out.set(s.url, {
                resolution: info.resolution,
                sizeBytes,
                sizeEstimated,
                bitrateBps,
                bitrateEstimated,
            });
        }
    };

    const workers = [];
    const count = Math.min(PROBE_CONCURRENCY, unique.length);
    for (let i = 0; i < count; i++) workers.push(worker());
    await Promise.race([
        Promise.allSettled(workers),
        new Promise(resolve => setTimeout(resolve, PROBE_OVERALL_TIMEOUT_MS + 200)),
    ]);
    return out;
}

module.exports = {
    PROBE_ENABLED,
    probeStreams,
    getRuntimeSeconds,
    formatSize,
    formatBitrate,
    formatResolution,
    parseHlsMaster,
};
