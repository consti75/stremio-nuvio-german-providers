'use strict';
// ID handling for the Stremio addon protocol.
//
// Nuvio sends two kinds of ids to stream addons:
//   - IMDb ids:      "tt0111161", and for episodes "tt0944946:1:5"
//   - TMDB ids:      "tmdb:550",  and for episodes "tmdb:1399:1:5"
// (bare numeric ids are treated as TMDB too)
//
// The ported provider scrapers all work off a TMDB id, so IMDb ids have to be
// resolved first via TMDB's /find endpoint. Mappings are stable, so they are
// cached for a long time.

const { TtlCache } = require('./cache');

const _idTtlDays = parseInt(process.env.ID_CACHE_TTL_DAYS || '', 10);
const ID_CACHE_TTL_DAYS = Number.isFinite(_idTtlDays) ? Math.max(1, _idTtlDays) : 90;
const idCache = new TtlCache(ID_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000, 20000);

function toInt(v) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
}

// Split a video id into its parts. Returns { prefix, id, season, episode }.
//   "tt0111161"        -> { prefix: null,   id: "tt0111161", season: null, episode: null }
//   "tmdb:550"         -> { prefix: "tmdb", id: "550",       season: null, episode: null }
//   "tt0944946:1:5"    -> { prefix: null,   id: "tt0944946", season: 1,    episode: 5 }
//   "tmdb:1399:1:5"    -> { prefix: "tmdb", id: "1399",      season: 1,    episode: 5 }
//   "550"              -> { prefix: "tmdb", id: "550",       season: null, episode: null }
function parseVideoId(raw) {
    const parts = String(raw == null ? '' : raw).trim().split(':');
    const head = parts[0];
    let prefix = null;
    let id = head;
    let rest = parts.slice(1);

    if (head === 'tmdb') {
        prefix = 'tmdb';
        id = parts[1] || '';
        rest = parts.slice(2);
    } else if (/^\d+$/.test(head)) {
        prefix = 'tmdb'; // bare numeric id -> TMDB
        id = head;
        rest = parts.slice(1);
    }

    let season = null;
    let episode = null;
    if (rest.length >= 2) {
        season = toInt(rest[0]);
        episode = toInt(rest[1]);
    } else if (rest.length === 1) {
        episode = toInt(rest[0]);
    }
    return { prefix, id, season, episode };
}

// Resolve an id to a TMDB id (string), or null when it cannot be resolved.
// type is "movie" or "series" (prefers the matching result kind for IMDb lookups).
async function resolveTmdbId(prefix, id, type) {
    if (!id) return null;
    if (prefix === 'tmdb' || /^\d+$/.test(id)) return String(id); // already TMDB
    if (!/^tt/i.test(id)) return null; // other id families (kitsu/mal/…): give up quietly

    const cacheKey = 'imdb:' + id;
    const cached = idCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const apiKey = process.env.TMDB_API_KEY || '';
    const url = 'https://api.themoviedb.org/3/find/' + encodeURIComponent(id) +
        '?api_key=' + apiKey + '&external_source=imdb_id&language=de-DE';

    let resolved = null;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
            const data = await res.json();
            const movies = data.movie_results || [];
            const tvs = data.tv_results || [];
            // handleStreams passes mediaType 'tv' for series (not 'series'); accept both.
            const isSeries = type === 'series' || type === 'tv';
            const prefer = isSeries ? tvs : movies;
            const fallback = isSeries ? movies : tvs;
            const hit = prefer[0] || fallback[0];
            if (hit && hit.id != null) resolved = String(hit.id);
        }
    } catch (e) {
        console.error('[ids] TMDB find failed for ' + id + ': ' + e.message);
    }

    if (resolved !== null) {
        idCache.set(cacheKey, resolved); // stable mapping: keep the long TTL
    } else {
        // A miss can be transient (TMDB briefly unreachable, or an invalid key) —
        // retry soon instead of sticking the failure for the full 90-day TTL.
        idCache.set(cacheKey, null, 10 * 60 * 1000);
    }
    return resolved;
}

module.exports = { parseVideoId, resolveTmdbId };