import * as h from './hosters.js';

// host (without www.) -> decoder; mirrors from GermanProviders' extractor registrations + CloudStream core
const HOSTS = [
    [h.voe, ['voe.sx', 'goofy-banana.com', 'urochsunloath.com', 'donaldlineelse.com', 'charlestoughrace.com', 'tubelessceliolymph.com', 'simpulumlamerop.com', 'nathanfromsubject.com', 'yip.su', 'metagnathtuggers.com']],
    [h.vidstack, ['moflix.upns.xyz', 'moflix.rpmplay.xyz']],
    [h.supervideo, ['supervideo', 'dropload', 'abstream.to', 'dr0pstream.com']],
    [h.vidhidepro, ['vidhide', 'filelions', 'ryderjet.com', 'moflix-stream.click', 'smoothpre.com', 'dhtpre.com', 'peytonepre.com']],
    [h.streamwish, ['streamwish', 'luluvdo.com', 'streamruby.com', 'savefiles.com', 'wishembed', 'swdyu.com', 'strwish']],
    [h.lulustream, ['lulustream.com', 'luluvdoo.com']],
    [h.mixdrop, ['mixdrop', 'mixdrp', 'mxdrop', 'mdy48tn97.com']],
    [h.filemoon, ['filemoon']],
    [h.vidoza, ['vidoza.net', 'videzz.net']],
    [h.streamtape, ['streamtape', 'watchadsontape.com', 'shavetape.cash']],
];

// Dood, Netu/HQQ, Byse and dead adblock wrappers answer non-browser clients with Cloudflare/CAPTCHA/PoW challenges
// or dead endpoints, so asking only costs a request/timeout. Unknown mirrors still go through sniff().
const BLOCKED = ['dood', 'd000d.com', 'vide0.net', 'dsvplay.com', 'dooodster.com', 'doods.pro', 'playmogo.com', 'd0000d.com', 'ds2play.com', 'ds2video.com', 'doodstream.com', 'do7go.com', 'myvidplay.com', 'netu.tv', 'hqq.tv', 'hqq.to', 'waaw.to', 'byse', 'goodstream.uno', 'streamtapeadblock.art', 'streamtapeadblockuser.xyz'];

const hostOf = url => (url.match(/^https?:\/\/(?:www\.)?([^/:?#]+)/i) || [])[1] || '';
const listed = (host, names) => names.some(n => host === n || (!n.includes('.') && host.includes(n)));

export function decoderFor(url) {
    const hit = HOSTS.find(([, names]) => listed(hostOf(url), names));
    return hit ? hit[0] : h.sniff;
}

// embed URL -> [{url, quality, headers, host}], never throws
export async function resolveEmbed(url, referer) {
    if (!url) return [];
    if (url.startsWith('//')) url = 'https:' + url;
    if (listed(hostOf(url), BLOCKED)) return [];
    try {
        const host = url.split('/')[2].replace(/^www\./, '');
        return (await decoderFor(url)(url, referer)).filter(s => s.url).map(s => Object.assign(s, { host }));
    } catch (e) {
        const c = e && e.cause;
        const detail = c ? (c.code || c.message || '') : '';
        console.error(`[extractor] ${url}: ${e.message}${detail && detail !== e.message ? ` (${detail})` : ''}`);
        return [];
    }
}

export const resolveAll = async (urls, referer) => [].concat(...await Promise.all(urls.map(u => resolveEmbed(u, referer))));
