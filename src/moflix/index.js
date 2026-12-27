import { send, getJson, UA, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { pickBest } from '../../shared/match.js';
import { resolveEmbed } from '../../shared/extractors/index.js';

const BASE = 'https://moflix-stream.xyz';
const LANG = { de: 'Deutsch', en: 'Englisch', fr: 'Französisch', es: 'Spanisch', ja: 'Japanisch', jp: 'Japanisch' };

function createSession() {
    const jar = {};
    const cookieStr = () => Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    const harvest = res => {
        const list = typeof res.headers.getSetCookie === 'function'
            ? res.headers.getSetCookie()
            : (res.headers.get('set-cookie') || '').split(/,(?=\s*[\w-]+=)/).filter(Boolean);
        for (const c of list) {
            const kv = c.split(';')[0];
            const i = kv.indexOf('=');
            if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
        }
    };
    const apiHeaders = () => {
        const h = { 'User-Agent': UA, Accept: 'application/json', Referer: BASE + '/' };
        const cs = cookieStr();
        if (cs) h.Cookie = cs;
        if (jar['XSRF-TOKEN']) h['X-XSRF-TOKEN'] = decodeURIComponent(jar['XSRF-TOKEN']);
        return h;
    };
    return { jar, cookieStr, harvest, apiHeaders };
}

// Moflix is an MTDb/Laravel SPA. /api/v1/search is behind a Cloudflare challenge,
// while the normal public HTML page /search/<query> embeds exact search results
// (including tmdb_id and imdb_id) in window.bootstrapData and sets the Laravel
// session cookies needed for /api/v1/titles/<id>.
async function searchHtml(query, session) {
    const headers = { 'User-Agent': UA, Referer: BASE + '/' };
    const cs = session.cookieStr();
    if (cs) headers.Cookie = cs;
    const res = await send(`${BASE}/search/${encodeURIComponent(query)}`, { headers });
    session.harvest(res);
    if (!res.ok) return [];
    const html = await res.text();
    if (html.includes('challenges.cloudflare.com')) return [];
    const m = html.match(/window\.bootstrapData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
    if (!m) return [];
    try {
        const data = JSON.parse(m[1]);
        return ((data.loaders || {}).searchPage || {}).results || [];
    } catch (e) {
        return [];
    }
}

async function findTitle(meta, session) {
    const wantSeries = meta.type === 'tv';
    let fallback = null;
    for (const q of meta.titles) {
        const raw = await searchHtml(q, session).catch(() => []);
        const pool = raw.filter(r => r && r.id && Boolean(r.is_series) === wantSeries);
        const byTmdb = pool.find(r => r.tmdb_id != null && String(r.tmdb_id) === meta.tmdbId);
        if (byTmdb) return byTmdb;
        if (meta.imdbId) {
            const byImdb = pool.find(r => r.imdb_id && r.imdb_id === meta.imdbId);
            if (byImdb) return byImdb;
        }
        if (!fallback && pool.length) {
            const best = pickBest(pool.map(r => ({ title: r.name, year: r.year, id: r.id })), meta);
            if (best) fallback = best;
        }
    }
    return fallback;
}

function qualityFrom(streamQ, videoQ) {
    if (streamQ && /^\d{3,4}p$/.test(streamQ)) return streamQ;
    const m = String(videoQ || '').match(/(\d{3,4}p)/i);
    return m ? m[1] : (streamQ || 'auto');
}

async function getStreams(tmdbId, mediaType, season, episode) {
    try {
        if (mediaType === 'tv' && (season == null || episode == null)) return [];
        const meta = await getMeta(tmdbId, mediaType);
        const session = createSession();
        const hit = await findTitle(meta, session);
        if (!hit) return [];

        let videos = [];
        if (mediaType === 'tv') {
            const d = await getJson(
                `${BASE}/api/v1/titles/${hit.id}/seasons/${season}/episodes/${episode}?loader=episodePage`,
                { headers: session.apiHeaders() }
            );
            videos = ((d.episode || {}).videos) || [];
        } else {
            const d = await getJson(
                `${BASE}/api/v1/titles/${hit.id}?loader=titlePage`,
                { headers: session.apiHeaders() }
            );
            videos = ((d.title || {}).videos) || [];
        }

        // Only public embed mirrors (type === 'stream' / premium-player is behind a Cloudflare/HTML shell)
        const seen = new Set();
        const embeds = videos.filter(v => {
            if (!v || v.category !== 'full' || v.type !== 'embed' || !v.src) return false;
            if (!/^https?:\/\//i.test(v.src)) return false;
            if (seen.has(v.src)) return false;
            seen.add(v.src);
            return true;
        });

        // Sort German first
        embeds.sort((a, b) => ((a.language || 'de') === 'de' ? 0 : 1) - ((b.language || 'de') === 'de' ? 0 : 1));

        const out = await Promise.all(embeds.map(async v => {
            const lang = LANG[(v.language || 'de').toLowerCase()] || 'Deutsch';
            const resolved = await resolveEmbed(v.src, BASE + '/');
            return resolved.map(s => {
                const q = qualityFrom(s.quality, v.quality);
                return {
                    name: 'Moflix',
                    title: `${s.host} · ${lang}${q !== 'auto' ? ' · ' + q : ''}`,
                    url: s.url,
                    quality: q,
                    headers: s.headers,
                };
            });
        }));

        return [].concat(...out);
    } catch (e) {
        console.error(`[Moflix] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
