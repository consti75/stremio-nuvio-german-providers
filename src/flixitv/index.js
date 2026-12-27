import { getText, postForm, provider, absolute } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { pickBest } from '../../shared/match.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';

const BASE = 'https://flixitv-stream.eu';
const AD_HOST_RE = /adnade\.net|doubleclick|googlesyndication|exoclick|juicyads|popads/i;

function randomSessionCookie() {
    const s = () => Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
    return `PHPSESSID=${s()}${s()}${s()}${s()}`;
}

function parseTitle(raw) {
    const t = String(raw || '').trim();
    const ym = t.match(/\((\d{4})(?:\s*[-–]\s*\d{0,4})?\)\s*$/);
    const year = ym ? Number(ym[1]) : null;
    const clean = t.replace(/\s*\(\d{4}(?:\s*[-–]\s*\d{0,4})?\)\s*$/, '').trim();
    return { title: clean, year };
}

function qualityFromUrl(url) {
    const m = String(url || '').match(/(\d{3,4}p)/i);
    return m ? m[1] : 'auto';
}

// hubu.cloud embeds expose a direct <source src="https://ww3.hubu.cloud/...mp4?download_token=...">
async function resolveHubu(url) {
    const html = await getText(url, { headers: { Referer: BASE + '/' } });
    const sources = [];
    const seen = new Set();
    const re = /<source[^>]+src="([^"]+)"/gi;
    let m;
    while ((m = re.exec(html))) {
        const src = m[1].replace(/&amp;/g, '&').trim();
        if (!/^https?:\/\//i.test(src) || seen.has(src)) continue;
        seen.add(src);
        sources.push({
            url: src,
            quality: qualityFromUrl(src) !== 'auto' ? qualityFromUrl(src) : qualityFromUrl(url),
            headers: { Referer: 'https://hubu.cloud/' },
            host: 'hubu.cloud',
        });
    }
    return sources;
}

async function resolveWatchPage(watchUrl) {
    const html = await getText(watchUrl, { headers: { Referer: BASE + '/' } });
    const $ = load(html);
    const iframes = all($, 'iframe[src]')
        .map(f => absolute(f.attr('src') || '', watchUrl))
        .filter(u => /^https?:\/\//i.test(u) && !AD_HOST_RE.test(u));

    const out = [];
    for (const ifr of iframes) {
        try {
            if (/^https?:\/\/(?:[^/]+\.)?hubu\.cloud\//i.test(ifr)) {
                out.push(...await resolveHubu(ifr));
            } else {
                out.push(...await resolveEmbed(ifr, watchUrl));
            }
        } catch (e) {
            console.error(`[FlixiTV] ${ifr}: ${e.message}`);
        }
    }
    return out;
}

async function search(query) {
    const html = await postForm(`${BASE}/search/`, { srh: query }, {
        headers: { Referer: BASE + '/', Cookie: randomSessionCookie() },
    });
    if (html.includes('challenges.cloudflare.com')) return [];
    const $ = load(html);
    return all($, 'a.card-link').map(a => {
        const href = a.attr('href') || '';
        const parsed = parseTitle(a.find('h5').text());
        const isWatch = /^\/?watch\b/i.test(href);
        const isSeries = /^\/?serie\b/i.test(href);
        return { href, title: parsed.title, year: parsed.year, isWatch, isSeries };
    }).filter(i => i.href && i.title);
}

async function getStreams(tmdbId, mediaType, season, episode) {
    try {
        if (mediaType === 'tv' && (season == null || episode == null)) return [];
        const meta = await getMeta(tmdbId, mediaType);
        const wantTv = mediaType === 'tv';

        let hit = null;
        for (const q of meta.titles) {
            if (!q || q.length < 3) continue;
            const allItems = await search(q);
            const pool = wantTv
                ? allItems.filter(i => i.isSeries).map(i => ({ href: i.href, title: i.title }))
                : allItems.filter(i => i.isWatch);
            hit = pickBest(pool, meta);
            if (!hit && !wantTv) {
                // Some movies are wrapped as a 1-episode /serie?v=... page on FlixiTV
                hit = pickBest(allItems.filter(i => i.isSeries), meta);
                if (hit) hit._wrappedMovie = true;
            }
            if (hit) break;
        }
        if (!hit) return [];

        let watchUrl = null;
        if (!wantTv && !hit._wrappedMovie) {
            watchUrl = absolute(hit.href, BASE + '/');
        } else {
            const sNum = wantTv ? Number(season) : 1;
            const eNum = wantTv ? Number(episode) : 1;
            const seriesUrl = absolute(hit.href, BASE + '/');
            const sep = seriesUrl.includes('?') ? '&' : '?';
            const seasonHtml = await getText(`${seriesUrl.replace('/serie?', '/serie/?')}${sep}s=${sNum}`, {
                headers: { Referer: seriesUrl },
            });
            const $ = load(seasonHtml);
            for (const tr of all($, 'tbody tr')) {
                const tds = all($, 'td', tr);
                if (tds.length < 2) continue;
                const epText = tds[1].text().trim();
                if (Number(epText) === eNum) {
                    const epHref = tr.find('a[href]').first().attr('href');
                    if (epHref) {
                        watchUrl = absolute(epHref, BASE + '/');
                        break;
                    }
                }
            }
        }
        if (!watchUrl) return [];

        const resolved = await resolveWatchPage(watchUrl);
        return resolved.map(s => ({
            name: 'FlixiTV',
            title: `${s.host} · Deutsch${s.quality && s.quality !== 'auto' ? ' · ' + s.quality : ''}`,
            url: s.url,
            quality: s.quality || 'auto',
            headers: s.headers,
        }));
    } catch (e) {
        console.error(`[FlixiTV] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
