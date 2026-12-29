// Stremio addon for iptv-org. Needs Node 18+, no npm packages.
// Run:  node stremio-iptv.js
// Env:  COUNTRY=US   home country, shown first
//       ONLY=US,IL   keep only these countries (optional)
//       PIN=US,IL,IR   countries at the top of the country list, in this order
//       PORT=7000
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 7000;
const HOME = (process.env.COUNTRY || 'US').toUpperCase();
const ONLY = (process.env.ONLY || '').toUpperCase().split(',').map(s => s.trim()).filter(Boolean);
const PIN = (process.env.PIN || 'US,IL,IR').toUpperCase().split(',').map(s => s.trim()).filter(Boolean);
const API = process.env.API_BASE || 'https://iptv-org.github.io/api';
const PREFIX = 'iptvorg:';
const PAGE = 100;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const UNSORTED = 'Unsorted';

let db = null;

async function getJson(name) {
  const res = await fetch(`${API}/${name}.json`, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`${name}.json returned HTTP ${res.status}`);
  return res.json();
}

const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

async function load() {
  const [streams, channels, logos, categories, countries, blocklist] = await Promise.all(
    ['streams', 'channels', 'logos', 'categories', 'countries', 'blocklist'].map(getJson)
  );
  const info = new Map(channels.map(c => [c.id, c]));
  const countryName = new Map(countries.map(c => [c.code, c.name]));
  const categoryName = new Map(categories.map(c => [c.id, c.name]));
  const blocked = new Set(blocklist.map(b => b.channel));

  // One logo per channel: prefer current ones, and formats every Stremio app can draw.
  const logoScore = l => (l.in_use ? 2 : 0) + (['PNG', 'JPEG'].includes(l.format) ? 4 : 0) + (l.feed ? 0 : 1);
  const logoFor = new Map();
  for (const l of logos) {
    const best = logoFor.get(l.channel);
    if (!best || logoScore(l) > logoScore(best)) logoFor.set(l.channel, l);
  }

  // Stremio crops posters to a square, so logos that aren't square get padded by wsrv.nl.
  // default=1 makes it fall back to the original image if it can't load it.
  const posterFor = l => {
    if (!l) return undefined;
    const ratio = l.width / l.height;
    if (ratio > 0.87 && ratio < 1.15) return l.url;
    return `https://wsrv.nl/?url=${encodeURIComponent(l.url)}&w=300&h=300&fit=contain&cbg=00000000&output=png&default=1`;
  };

  const items = new Map();
  for (const s of streams) {
    if (!/^https?:/i.test(s.url)) continue; // drops the few rtmp/rtsp/srt links
    const c = info.get(s.channel);
    if (c && (c.is_nsfw || blocked.has(c.id))) continue;
    if (ONLY.length && !(c && ONLY.includes(c.country))) continue;

    // Links not matched to a known channel are grouped by title instead.
    const id = PREFIX + (c ? c.id : 'x-' + crypto.createHash('sha1').update(s.title).digest('hex').slice(0, 12));
    let item = items.get(id);
    if (!item) {
      const cats = c ? c.categories.map(x => categoryName.get(x) || x) : [];
      item = {
        id,
        name: c ? c.name : s.title,
        code: c ? c.country : '',
        country: c ? countryName.get(c.country) || c.country : UNSORTED,
        categories: cats.length ? cats : [UNSORTED],
        logo: logoFor.get(s.channel)?.url,
        poster: posterFor(logoFor.get(s.channel)),
        website: c?.website || undefined,
        text: fold([c ? c.name : s.title, ...(c?.alt_names || []), c?.network || ''].join(' | ')),
        streams: [],
      };
      items.set(id, item);
    }
    if (!item.streams.some(x => x.url === s.url)) item.streams.push(s);
  }
  if (!items.size) throw new Error('no channels matched (check ONLY)');

  const list = [...items.values()].sort(
    (a, b) => (b.code === HOME) - (a.code === HOME) || a.name.localeCompare(b.name)
  );
  const names = values => [...new Set(values)].filter(n => n !== UNSORTED).sort((a, b) => a.localeCompare(b));
  const withUnsorted = (n, has) => (has ? [...n, UNSORTED] : n);
  const allCountries = names(list.map(i => i.country));
  const pinned = PIN.map(code => countryName.get(code)).filter(n => allCountries.includes(n));
  const countryOrder = [...new Set([...pinned, ...allCountries])];
  db = {
    items,
    list,
    homeName: list.some(i => i.code === HOME) ? countryName.get(HOME) : null,
    countries: withUnsorted(countryOrder, list.some(i => !i.code)),
    categories: withUnsorted(names(list.flatMap(i => i.categories)), list.some(i => i.categories.includes(UNSORTED))),
  };
  console.log(`${new Date().toISOString()} loaded ${items.size} channels`);
}

const manifest = () => ({
  id: 'community.iptvorg.live',
  version: '1.0.2',
  name: 'IPTV-org Live TV',
  description: 'Publicly available live TV channels indexed by the iptv-org project.',
  resources: ['catalog', { name: 'meta', types: ['tv'], idPrefixes: [PREFIX] }, { name: 'stream', types: ['tv'], idPrefixes: [PREFIX] }],
  types: ['tv'],
  idPrefixes: [PREFIX],
  catalogs: [
    { type: 'tv', id: 'country', name: 'Live TV by country', extra: [{ name: 'genre', options: db.countries }, { name: 'search' }, { name: 'skip' }] },
    // isRequired keeps this one in Discover only, so the home screen doesn't show the same row twice.
    { type: 'tv', id: 'category', name: 'Live TV by category', extra: [{ name: 'genre', options: db.categories, isRequired: true }, { name: 'skip' }] },
  ],
});

const preview = i => ({
  id: i.id,
  type: 'tv',
  name: i.name,
  poster: i.poster,
  posterShape: 'square',
  genres: i.categories,
});

function catalog(id, extra) {
  const genre = extra.get('genre');
  const search = fold(extra.get('search') || '').trim();
  const skip = Math.max(0, parseInt(extra.get('skip'), 10) || 0);
  let list = db.list;
  if (id === 'country') {
    if (search) {
      const words = search.split(/\s+/);
      list = list.filter(i => words.every(w => i.text.includes(w)));
    } else {
      const country = genre || db.homeName;
      if (country) list = list.filter(i => i.country === country);
    }
  } else if (id === 'category') {
    if (genre) list = list.filter(i => i.categories.includes(genre));
  } else return null;
  return { metas: list.slice(skip, skip + PAGE).map(preview) };
}

const meta = i => ({
  meta: {
    ...preview(i),
    logo: i.logo,
    country: i.country,
    website: i.website,
    description: `${i.country} | ${i.categories.join(', ')} | ${i.streams.length} source${i.streams.length === 1 ? '' : 's'}`,
    behaviorHints: { defaultVideoId: i.id },
  },
});

function streamList(i) {
  // Unlabelled links first, then highest resolution.
  const ranked = [...i.streams].sort(
    (a, b) => a.labels.length - b.labels.length || (parseInt(b.quality) || 0) - (parseInt(a.quality) || 0)
  );
  return {
    streams: ranked.map(s => {
      const request = {};
      if (s.user_agent) request['User-Agent'] = s.user_agent;
      if (s.referrer) request.Referer = s.referrer;
      const needsHeaders = Object.keys(request).length > 0;
      const behaviorHints = {};
      if (needsHeaders || !/^https:.*\.m3u8/i.test(s.url)) behaviorHints.notWebReady = true;
      if (needsHeaders) behaviorHints.proxyHeaders = { request };
      return {
        name: `IPTV\n${s.quality || 'Live'}`,
        description: [s.title, ...s.labels, new URL(s.url).hostname].join('\n'),
        url: s.url,
        behaviorHints,
      };
    }),
  };
}

const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>IPTV-org Live TV</title><body style="font:16px system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">
<h1>IPTV-org Live TV</h1><p><a id="i">Install in Stremio</a></p><p>Or paste this into the addon search box:</p><code id="u"></code>
<script>u.textContent=location.origin+'/manifest.json';i.href='stremio://'+location.host+'/manifest.json'</script>`;

function route(path) {
  const [resource, type, ...rest] = path.replace(/\.json$/, '').split('/').slice(1);
  if (resource === 'manifest' && !type) return manifest();
  if (type !== 'tv' || !rest[0]) return null;
  const id = decodeURIComponent(rest[0]);
  if (resource === 'catalog') return catalog(id, new URLSearchParams(rest[1] || ''));
  const item = db.items.get(id);
  if (resource === 'meta') return item ? meta(item) : null;
  if (resource === 'stream') return item ? streamList(item) : { streams: [] };
  return null;
}

const server = http.createServer((req, res) => {
  const send = (code, type, body, cache = 'no-store') => {
    res.writeHead(code, {
      'Content-Type': `${type}; charset=utf-8`,
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Cache-Control': cache,
    });
    res.end(body);
  };
  const path = req.url.split('?')[0];
  if (req.method === 'OPTIONS') return send(204, 'text/plain', '');
  if (path === '/' || path === '/configure') return send(200, 'text/html', page);
  let data = null;
  try {
    data = route(path);
  } catch (e) {
    if (!(e instanceof URIError)) console.error(e);
    return send(e instanceof URIError ? 400 : 500, 'application/json', '{"err":"bad request"}');
  }
  if (!data) return send(404, 'application/json', '{"err":"not found"}');
  send(200, 'application/json', JSON.stringify(data), 'public, max-age=3600');
});

load().then(() => {
  // A failed refresh keeps the previous channel list.
  setInterval(() => load().catch(e => console.error('Refresh failed:', e.message)), REFRESH_MS);
  server.listen(PORT, () => console.log(`Add this to Stremio: http://127.0.0.1:${PORT}/manifest.json`));
}).catch(e => {
  console.error('Could not load iptv-org data:', e.message);
  process.exit(1);
});
