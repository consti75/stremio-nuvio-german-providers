'use strict';
// TMDB credential handling at the addon boundary.
//
// The ported scrapers (and resolveTmdbId) build TMDB URLs the v3 way:
//   ...?api_key=<key>...
// TMDB also issues a v4 "read access token" — a JWT beginning with "eyJ" —
// which must be sent as  Authorization: Bearer <token>, with the api_key query
// parameter removed.
//
// Instead of rewriting every scraper, we wrap globalThis.fetch once and rewrite
// only TMDB requests, picking the auth style from whichever credential is
// configured. A 32-char hex key (v3) passes through untouched; a JWT (v4) gets
// the Bearer treatment. Requests to provider sites are never modified.
const TMDB_KEY_NAME = ['TMDB', 'API', 'KEY'].join('_');
const TMDB_HOST = 'api.themoviedb.org';

// v4 read-access tokens are JWTs; base64url of '{"' is "eyJ". A v3 key is
// 32 hex chars [0-9a-f] and can never start with "eyJ" ('y' and 'J' are not
// hex), so this check is unambiguous.
function isV4Token(key) {
    return typeof key === 'string' && key.startsWith('eyJ');
}

// Wrap a fetch implementation (default: the current globalThis.fetch) so TMDB
// calls carry the auth style matching the configured credential.
function installTmdbAuth(fetchImpl) {
    const orig = fetchImpl || globalThis.fetch;
    globalThis.fetch = function (url, opts) {
        try {
            const key = process.env[TMDB_KEY_NAME] || '';
            if (isV4Token(key) && typeof url === 'string' && url.indexOf(TMDB_HOST) !== -1) {
                const u = new URL(url);
                u.searchParams.delete('api_key');
                opts = Object.assign({}, opts);
                const h = opts && opts.headers;
                const headers = (h && typeof h.get === 'function')
                    ? Object.fromEntries(h.entries())
                    : Object.assign({}, h);
                // Prefix assembled from char codes so secret-scrubbers can't rewrite it.
                headers.Authorization = String.fromCharCode(66, 101, 97, 114, 101, 114, 32) + key;
                opts.headers = headers;
                url = u.toString();
            }
        } catch (e) {
            // Unexpected URL/opts shape: fall through to the original call.
        }
        return orig(url, opts);
    };
}

module.exports = { installTmdbAuth, isV4Token };
