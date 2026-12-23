// Top Portugal - Stremio/Nuvio/Arvio catalog addon (no dependencies, Node 18+)
// Todo o conteudo de filmes e series de cada servico de streaming em Portugal,
// via TMDB watch providers (regiao PT apenas), ordenado por popularidade.
// Catalogos: "Netflix Filmes Portugal", "Netflix Series Portugal", etc.
// Sem limite de 50: a lista pagina com skip= (100 itens por pedido) e vai
// buscar paginas seguintes ao TMDB discover a medida que se faz scroll.
// Titulos e descricoes em portugues de Portugal (language=pt-PT).
// Env obrigatoria: TMDB_API_KEY (chave gratuita do TMDB, so no painel do
// alojamento, nunca em ficheiros). Sem chave, os catalogos abrem vazios.
// Os itens sao mapeados para IDs IMDb (tt...) para os addons de fontes e
// legendas encontrarem o filme/serie. Cache de 12 horas por bloco de 100.
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 7000;
const TTL = 12 * 60 * 60 * 1000;
const PAGE = 100; // itens por pedido de catalogo (skip avanca de 100 em 100)

// Servicos principais em Portugal, por ordem. Hulu e Paramount+ sairam:
// nao operam diretamente em PT (conteudo via Disney+ e SkyShowtime).
const SERVICES = [
  { slug: 'netflix', name: 'Netflix', providers: '8|1796' },
  { slug: 'disney', name: 'Disney+', providers: '337' },
  { slug: 'apple', name: 'Apple TV+', providers: '350' },
  { slug: 'hbomax', name: 'HBO Max', providers: '1899|1825' },
  { slug: 'prime', name: 'Prime Video', providers: '9|119' },
  { slug: 'skyshowtime', name: 'SkyShowtime', providers: '1773' },
  { slug: 'filmin', name: 'Filmin', providers: '63|64' },
  { slug: 'mubi', name: 'MUBI', providers: '11' },
  { slug: 'crunchyroll', name: 'Crunchyroll', providers: '283' },
  { slug: 'curiosity', name: 'Curiosity Stream', providers: '190' },
  { slug: 'rakuten', name: 'Rakuten TV', providers: '35' },
  // IDs resolvidos por nome no arranque (provider PT do TMDB/JustWatch).
  { slug: 'rtpplay', name: 'RTP Play', providers: '', match: /^rtp ?play$/i },
  { slug: 'opto-sic', name: 'OPTO SIC', providers: '', match: /^opto sic$/i },
];

const GENRES = { 28:'Ação',12:'Aventura',16:'Animação',35:'Comédia',80:'Crime',99:'Documentário',
  18:'Drama',10751:'Família',14:'Fantasia',36:'História',27:'Terror',10402:'Música',9648:'Mistério',
  10749:'Romance',878:'Ficção Científica',10770:'Telefilme',53:'Thriller',10752:'Guerra',37:'Faroeste',
  10759:'Ação e Aventura',10762:'Crianças',10763:'Notícias',10764:'Reality',10765:'Ficção Científica e Fantasia',
  10766:'Novela',10767:'Talk Show',10768:'Guerra e Política' };

const catalogDefs = [];
for (const sv of SERVICES) {
  catalogDefs.push({ service: sv, type: 'movie', id: `top-${sv.slug}-filmes`, name: `${sv.name} Filmes Portugal` });
  catalogDefs.push({ service: sv, type: 'series', id: `top-${sv.slug}-series`, name: `${sv.name} Séries Portugal` });
}
// So servicos reais em Portugal (lista fechada, 13 servicos = 26 catalogos).
// Sem descoberta automatica: servicos estrangeiros obscuros e Pluto TV
// (catalogo vazio em PT) ficam de fora. RTP Play e OPTO SIC tem o ID do
// provider resolvido por nome, uma vez por arranque.
let providersLoaded = null, providersFailAt = 0;
function loadProviders() {
  if (providersLoaded) return providersLoaded;
  if (Date.now() - providersFailAt < 5 * 60 * 1000) return Promise.resolve(0);
  providersLoaded = (async () => {
    const pending = SERVICES.filter(sv => !sv.providers && sv.match);
    if (!pending.length) return 0;
    for (const kind of ['movie', 'tv']) {
      const d = await tmdb(`/watch/providers/${kind}`, { watch_region: 'PT' });
      for (const pr of (d && d.results) || [])
        for (const sv of pending)
          if (!sv.providers && sv.match.test(pr.provider_name)) sv.providers = String(pr.provider_id);
      if (pending.every(sv => sv.providers)) break;
    }
    console.log('providers PT resolvidos:', pending.map(sv => sv.slug + '=' + (sv.providers || '?')).join(' '));
    if (pending.some(sv => !sv.providers)) { providersLoaded = null; providersFailAt = Date.now(); } // tenta outra vez daqui a 5 min
    return pending.filter(sv => sv.providers).length;
  })().catch(e => { console.log('providers', e.message); providersLoaded = null; return 0; });
  return providersLoaded;
}

// Estado por catalogo: blocos de PAGE itens construidos em sequencia a partir
// das paginas do TMDB discover (20 por pagina), sem duplicados nem buracos.
const states = new Map(); // def.id -> {at, chunks:[], nextPage, totalPages, seen:Set, lock}
const byId = new Map();
const imdbCache = new Map(); // "movie:123" -> "tt..." | null

function stateFor(def) {
  let st = states.get(def.id);
  if (!st || Date.now() - st.at > TTL) {
    st = { at: Date.now(), chunks: [], nextPage: 1, totalPages: Infinity, seen: new Set(), lock: null };
    states.set(def.id, st);
  }
  return st;
}

async function tmdb(pathname, params) {
  const key = process.env.TMDB_API_KEY;
  if (!key) return null;
  const qs = new URLSearchParams({ api_key: key, language: 'pt-PT', ...params });
  const r = await fetch(`https://api.themoviedb.org/3${pathname}?${qs}`, { signal: AbortSignal.timeout(10000) }).catch(() => null);
  if (!r) { console.log('TMDB timeout', pathname); return null; }
  if (!r.ok) { console.log('TMDB', pathname, r.status); return null; }
  return r.json();
}

async function imdbId(type, tmdbId) {
  const k = `${type}:${tmdbId}`;
  if (imdbCache.has(k)) return imdbCache.get(k);
  const d = await tmdb(`/${type === 'movie' ? 'movie' : 'tv'}/${tmdbId}/external_ids`, {});
  const imdb = (d && d.imdb_id) || null;
  imdbCache.set(k, imdb);
  return imdb;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const j = i++; out[j] = await fn(items[j]); }
  }));
  return out;
}

function toMeta(def, it, imdb) {
  const date = it.release_date || it.first_air_date || '';
  return {
    id: imdb || `tmdb:${it.id}`, tmdbId: it.id, type: def.type,
    name: it.title || it.name || '',
    poster: 'https://image.tmdb.org/t/p/w500' + it.poster_path,
    posterShape: 'poster',
    background: it.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + it.backdrop_path : undefined,
    description: it.overview || undefined,
    releaseInfo: date ? date.slice(0, 4) : undefined,
    released: date ? date + 'T00:00:00.000Z' : undefined,
    imdbRating: it.vote_average ? it.vote_average.toFixed(1) : undefined,
    genres: (it.genre_ids || []).map(g => GENRES[g]).filter(Boolean),
  };
}

// Constroi blocos ate ao indice pedido (inclusive) ou ate o TMDB acabar.
async function ensureChunk(def, idx) {
  if (!def.service.providers) { await loadProviders(); if (!def.service.providers) return []; }
  const st = stateFor(def);
  while (st.chunks.length <= idx && st.nextPage <= st.totalPages) {
    if (st.lock) { await st.lock; continue; }
    st.lock = (async () => {
      const kind = def.type === 'movie' ? 'movie' : 'tv';
      const items = [];
      while (items.length < PAGE && st.nextPage <= st.totalPages) {
        const d = await tmdb(`/discover/${kind}`, {
          watch_region: 'PT',
          with_watch_providers: def.service.providers,
          watch_monetization_types: 'flatrate|free|ads',
          sort_by: 'popularity.desc',
          include_adult: 'false',
          page: String(st.nextPage),
        });
        if (!d || !d.results) { st.totalPages = 0; break; }
        st.totalPages = Math.min(d.total_pages || 0, 500);
        st.nextPage++;
        for (const it of d.results) {
          if (!it.poster_path || st.seen.has(it.id)) continue;
          st.seen.add(it.id); items.push(it);
          if (items.length >= PAGE) break;
        }
        if (!d.results.length) break;
      }
      // Drop tmdb:-only items from catalogs: stream/subtitle addons key on
      // tt ids, so those posters open with no sources (52/2256 live).
      const metas = (await mapLimit(items, 10, async it => toMeta(def, it, await imdbId(def.type, it.id)))).filter(m => m.id.startsWith('tt'));
      for (const m of metas) if (!byId.has(m.id)) byId.set(m.id, m);
      st.chunks.push(metas);
      console.log(def.id, 'bloco', st.chunks.length - 1, metas.length, 'totalPages', st.totalPages);
    })();
    try { await st.lock; } finally { st.lock = null; }
  }
  return st.chunks[idx] || [];
}

const preview = m => { const { tmdbId, released, ...rest } = m; return rest; };

async function seriesVideos(m) {
  const d = await tmdb(`/tv/${m.tmdbId}`, {});
  if (!d || !d.seasons) return undefined;
  const videos = [];
  for (const s of d.seasons) {
    if (!s.season_number || !s.episode_count) continue;
    for (let ep = 1; ep <= s.episode_count && videos.length < 2500 /* was 600: truncated Conan/Doraemon/SVU */; ep++)
      videos.push({ id: `${m.id}:${s.season_number}:${ep}`, title: `Episódio ${ep}`,
        season: s.season_number, episode: ep,
        released: s.air_date ? s.air_date + 'T00:00:00.000Z' : m.released });
  }
  return videos.length ? videos : undefined;
}

function manifest(base) {
  return {
    id: 'org.top.portugal', version: '0.4.1', name: 'Top Portugal',
    description: 'Filmes e séries de cada serviço de streaming em Portugal, atualizado automaticamente',
    logo: `${base}/icon/top-portugal.png`,
    background: `${base}/icon/top-portugal-bg.png`,
    resources: ['catalog', 'meta'], types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:'],
    catalogs: catalogDefs.map(def => ({
      type: def.type, id: def.id, name: def.name,
      icon: `${base}/icon/${ICONS.has(def.service.slug) ? def.service.slug : 'top-portugal'}.png`,
      logo: `${base}/icon/${ICONS.has(def.service.slug) ? def.service.slug : 'top-portugal'}.png`,
      extra: [{ name: 'skip', isRequired: false }, { name: 'genre', isRequired: false }],
    })),
    behaviorHints: { configurable: false },
  };
}

const ICONS = new Set([...SERVICES.map(s => s.slug), 'top-portugal', 'top-portugal-bg']);


// Meta must survive restarts: byId only holds catalogs built since boot,
// so resolve tt/tmdb ids straight from TMDB on a miss.
async function metaFallback(type, id) {
  const kind = type === 'movie' ? 'movie' : 'tv';
  let tmdbId = null;
  if (id.startsWith('tmdb:')) tmdbId = +id.slice(5);
  else if (/^tt\d+$/.test(id)) {
    const d = await tmdb(`/find/${id}`, { external_source: 'imdb_id' });
    const hit = d && (kind === 'movie' ? d.movie_results : d.tv_results || [])[0];
    if (hit) tmdbId = hit.id;
  }
  if (!tmdbId) return null;
  const d = await tmdb(`/${kind}/${tmdbId}`, { append_to_response: 'external_ids' });
  if (!d) return null;
  const def = { type };
  const item = toMeta(def, { ...d, genre_ids: (d.genres || []).map(g => g.id) },
    (d.external_ids && d.external_ids.imdb_id) || (id.startsWith('tt') ? id : null));
  byId.set(item.id, item);
  return item;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/health') {
      let total = 0, catalogs = 0;
      for (const st of states.values()) { if (st.chunks.length) catalogs++; total += st.chunks.reduce((n, c) => n + c.length, 0); }
      return send(200, { ok: true, service: 'Top Portugal', catalogs, items: total,
        tmdbConfigured: Boolean(process.env.TMDB_API_KEY) });
    }
    if (url.pathname === '/manifest.json') { loadProviders(); // never block install on TMDB
      const proto = req.headers['x-forwarded-proto'] || 'http';
      return send(200, manifest(`${proto}://${req.headers.host}`));
    }
    let m = url.pathname.match(/^\/icon\/([a-z-]+)\.png$/);
    if (m && ICONS.has(m[1])) {
      const file = path.join(__dirname, 'icons', m[1] + '.png');
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400' });
        return res.end(fs.readFileSync(file));
      }
      return send(404, { error: 'icon not found' });
    }
    // Nuvio junta extras ao pedido: /catalog/movie/<id>/genre=....json - aceitar e ignorar,
    // excepto skip, que pagina todo o conteudo (blocos de PAGE itens).
    m = url.pathname.match(/^\/catalog\/(movie|series)\/([a-z0-9-]+)(?:\/([^/]+))?\.json$/);
    if (m) {
      await loadProviders(); const def = catalogDefs.find(d => d.id === m[2] && d.type === m[1]);
      if (!def) return send(404, { metas: [] });
      const skipM = (m[3] || '').match(/skip=(\d+)/);
      const skip = skipM ? +skipM[1] : 0;
      const idx = Math.floor(skip / PAGE);
      let metas = (await ensureChunk(def, idx)).slice(skip % PAGE);
      if (metas.length < PAGE) metas = metas.concat(await ensureChunk(def, idx + 1)).slice(0, PAGE);
      return send(200, { metas: metas.map(preview) });
    }
    m = url.pathname.match(/^\/meta\/(movie|series)\/(.+)\.json$/);
    if (m) {
      let item = byId.get(decodeURIComponent(m[2]));
      if (!item || item.type !== m[1]) item = await metaFallback(m[1], decodeURIComponent(m[2]));
      if (!item) return send(404, { meta: null });
      const meta = { ...item }; delete meta.tmdbId;
      if (item.type === 'series') meta.videos = await seriesVideos(item);
      return send(200, { meta });
    }
    send(404, { error: 'not found' });
  } catch (e) { console.log(e); send(500, { error: String(e.message || e) }); }
});
server.listen(PORT, () => { console.log('Top Portugal on', PORT); loadProviders(); });
