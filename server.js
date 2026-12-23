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
const PORT = (() => { const p = Number(process.env.PORT || 7000);
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : 7000; })();
const TTL = 12 * 60 * 60 * 1000;
const PAGE = 100; // itens por pedido de catalogo (skip avanca de 100 em 100)
const MAX_SKIP = 10000; // teto do discover TMDB: 500 paginas x 20 itens
const FAIL_BACKOFF = 30 * 1000; // apos falha TMDB, nao martelar o upstream
const MAX_CACHE = 20000; // teto byId/imdbCache (evita crescimento sem fim)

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
  const p = (async () => {
    const pending = SERVICES.filter(sv => !sv.providers && sv.match);
    if (!pending.length) return 0;
    for (const kind of ['movie', 'tv']) {
      const d = await tmdb(`/watch/providers/${kind}`, { watch_region: 'PT' });
      if (!d) throw new Error('providers unavailable');
      for (const pr of Array.isArray(d.results) ? d.results : [])
        for (const sv of pending)
          if (!sv.providers && typeof pr.provider_name === 'string' && sv.match.test(pr.provider_name)
              && Number.isInteger(pr.provider_id)) sv.providers = String(pr.provider_id);
      if (pending.every(sv => sv.providers)) break;
    }
    console.log('providers PT resolvidos:', pending.map(sv => sv.slug + '=' + (sv.providers || '?')).join(' '));
    if (pending.some(sv => !sv.providers)) throw new Error('providers unresolved');
    return pending.length;
  })().catch(e => {
    // Falha (incl. excecao) entra sempre em backoff de 5 min: sem isto, cada
    // pedido repetia as chamadas ao TMDB sem limite.
    console.log('providers', e.message);
    providersFailAt = Date.now();
    if (providersLoaded === p) providersLoaded = null;
    return 0;
  });
  providersLoaded = p;
  return p;
}

// Estado por catalogo: blocos de PAGE itens construidos em sequencia a partir
// das paginas do TMDB discover (20 por pagina), sem duplicados nem buracos.
// buffer = candidatos de uma pagina ainda nao usados (antes eram deitados
// fora ao fechar um bloco a meio da pagina); pending = metas ja mapeadas
// para o bloco seguinte (blocos tem sempre PAGE itens, excepto o ultimo,
// para o skip nao repetir nem saltar itens).
const states = new Map(); // def.id -> {at, chunks, nextPage, totalPages, seen, lock, buffer, pending, exhausted, failAt}
const byId = new Map();
const imdbCache = new Map(); // "movie:123" -> "tt..." | null (so respostas definitivas)
const seriesCache = new Map(); // tmdbId -> {at, videos}

function cacheSet(map, k, v, cap = MAX_CACHE) {
  if (map.has(k)) map.delete(k);
  map.set(k, v);
  while (map.size > cap) map.delete(map.keys().next().value); // FIFO
}

function stateFor(def) {
  let st = states.get(def.id);
  // Nao substituir um estado expirado enquanto um bloco esta a ser construido:
  // dois construtores em paralelo duplicavam chamadas e itens.
  if (!st || (Date.now() - st.at > TTL && !st.lock)) {
    st = { at: Date.now(), chunks: [], nextPage: 1, totalPages: Infinity,
      seen: new Set(), lock: null, buffer: [], pending: [], exhausted: false, failAt: 0 };
    states.set(def.id, st);
  }
  return st;
}

// Limite global de chamadas TMDB em simultaneo: 26 catalogos x 10 mapeamentos
// IMDb podiam disparar centenas de pedidos de uma vez (429 / ban temporario).
let tmdbActive = 0;
const tmdbQueue = [];
function tmdbAcquire() {
  if (tmdbActive < 20) { tmdbActive++; return Promise.resolve(true); }
  if (tmdbQueue.length >= 200) return Promise.resolve(false);
  return new Promise(resolve => {
    const waiter = { settled: false, wake: ok => {
      if (waiter.settled) return;
      waiter.settled = true; clearTimeout(waiter.timer); resolve(ok);
    } };
    waiter.timer = setTimeout(() => {
      const i = tmdbQueue.indexOf(waiter);
      if (i >= 0) tmdbQueue.splice(i, 1);
      waiter.wake(false);
    }, 15000);
    tmdbQueue.push(waiter);
  });
}
function tmdbRelease() {
  const next = tmdbQueue.shift();
  if (next) next.wake(true); // o lugar passa directamente para quem espera
  else tmdbActive--;
}

async function readJson(r, capBytes) {
  const len = Number(r.headers && r.headers.get && r.headers.get('content-length'));
  if (len > capBytes) return null;
  if (r.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > capBytes) { try { await reader.cancel(); } catch {} return null; }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const text = await r.text();
  if (text.length > capBytes) return null;
  return JSON.parse(text);
}

async function tmdb(pathname, params) {
  const key = process.env.TMDB_API_KEY;
  if (!key) return null;
  if (!await tmdbAcquire()) { console.log('TMDB queue full', pathname); return null; }
  try {
    const qs = new URLSearchParams({ api_key: key, language: 'pt-PT', ...params });
    // redirect:'error' - a chave vai na query; um redirect nao a pode levar
    // para outro host. Nunca registar a URL completa (contem a chave).
    const r = await fetch(`https://api.themoviedb.org/3${pathname}?${qs}`,
      { signal: AbortSignal.timeout(10000), redirect: 'error' }).catch(() => null);
    if (!r) { console.log('TMDB timeout', pathname); return null; }
    if (!r.ok) { console.log('TMDB', pathname, r.status); return null; }
    return await readJson(r, 5 * 1024 * 1024).catch(() => null);
  } finally { tmdbRelease(); }
}

async function imdbId(type, tmdbId) {
  const k = `${type}:${tmdbId}`;
  if (imdbCache.has(k)) return imdbCache.get(k);
  const d = await tmdb(`/${type === 'movie' ? 'movie' : 'tv'}/${tmdbId}/external_ids`, {});
  if (!d) return undefined; // falha transitoria: nem cache nem descarte do item
  // TMDB junk entries carry placeholder imdb_id tt0000000 (audit: meta
  // returned a real unrelated title for it, round-trip check passed).
  const imdb = typeof d.imdb_id === 'string' && /^tt\d+$/.test(d.imdb_id)
    && !/^tt0+$/.test(d.imdb_id) ? d.imdb_id : null;
  cacheSet(imdbCache, k, imdb);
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
  const date = typeof (it.release_date || it.first_air_date) === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(it.release_date || it.first_air_date)
    ? (it.release_date || it.first_air_date) : '';
  return {
    id: imdb || `tmdb:${it.id}`, tmdbId: it.id, type: def.type,
    name: typeof (it.title || it.name || it.original_title || it.original_name) === 'string'
      ? (it.title || it.name || it.original_title || it.original_name) : '',
    poster: typeof it.poster_path === 'string' && /^\/[\w.\-]+$/.test(it.poster_path)
      ? 'https://image.tmdb.org/t/p/w500' + it.poster_path : undefined,
    posterShape: 'poster',
    background: typeof it.backdrop_path === 'string' && /^\/[\w.\-]+$/.test(it.backdrop_path)
      ? 'https://image.tmdb.org/t/p/w1280' + it.backdrop_path : undefined,
    description: typeof it.overview === 'string' && it.overview ? it.overview : undefined,
    releaseInfo: date ? date.slice(0, 4) : undefined,
    released: date ? date + 'T00:00:00.000Z' : undefined,
    imdbRating: typeof it.vote_average === 'number' && it.vote_average
      ? it.vote_average.toFixed(1) : undefined,
    genres: (Array.isArray(it.genre_ids) ? it.genre_ids : []).map(g => GENRES[g]).filter(Boolean),
  };
}

// Constroi um bloco. Falha do TMDB lanca erro SEM avancar paginas nem fechar
// bloco: antes, um 429/timeout marcava totalPages=0 e o catalogo ficava
// truncado/vazio durante as 12h da cache.
async function buildChunk(def, st) {
  const kind = def.type === 'movie' ? 'movie' : 'tv';
  while (st.pending.length < PAGE && !st.exhausted) {
    if (!st.buffer.length) {
      if (st.nextPage > st.totalPages) { st.exhausted = true; break; }
      const d = await tmdb(`/discover/${kind}`, {
        watch_region: 'PT',
        with_watch_providers: def.service.providers,
        watch_monetization_types: 'flatrate|free|ads',
        sort_by: 'popularity.desc',
        include_adult: 'false',
        page: String(st.nextPage),
      });
      if (!d || !Array.isArray(d.results) || typeof d.total_pages !== 'number')
        throw new Error('TMDB discover unavailable');
      st.totalPages = Math.min(Math.max(d.total_pages, 0), 500);
      st.nextPage++;
      if (!d.results.length) { st.exhausted = true; break; }
      for (const it of d.results) {
        if (!it || !Number.isInteger(it.id) || typeof it.poster_path !== 'string'
            || !it.poster_path || st.seen.has(it.id)) continue;
        st.seen.add(it.id); st.buffer.push(it);
      }
      continue;
    }
    // Mapear um pouco mais do que falta: itens sem ID IMDb sao descartados
    // (addons de fontes/legendas so conhecem tt...), o excedente fica em
    // pending para o bloco seguinte em vez de encolher este bloco.
    const batch = st.buffer.splice(0, (PAGE - st.pending.length) + 15);
    const mapped = await mapLimit(batch, 20,
      async it => ({ it, imdb: await imdbId(def.type, it.id) }));
    const metas = mapped.filter(x => x.imdb)
      .map(x => toMeta(def, x.it, x.imdb));
    for (const m of metas) cacheSet(byId, m.id, m);
    st.pending.push(...metas);
    const failed = mapped.filter(x => x.imdb === undefined).map(x => x.it);
    if (failed.length) { // TMDB falhou a meio: repor e tentar depois do backoff
      st.buffer.unshift(...failed);
      throw new Error('TMDB external_ids unavailable');
    }
  }
  if (st.pending.length >= PAGE || (st.exhausted && st.pending.length)) {
    st.chunks.push(st.pending.splice(0, PAGE));
    console.log(def.id, 'bloco', st.chunks.length - 1,
      st.chunks[st.chunks.length - 1].length, 'totalPages', st.totalPages);
  }
  st.failAt = 0;
}

// Constroi blocos ate ao indice pedido (inclusive) ou ate o TMDB acabar.
async function ensureChunk(def, idx) {
  if (!Number.isInteger(idx) || idx < 0 || idx > MAX_SKIP / PAGE) return [];
  if (!def.service.providers) { await loadProviders(); if (!def.service.providers) return []; }
  const st = stateFor(def);
  // Audit: skip=1000 on a cold catalog took 43.8s (11 chunks x ~115
  // external_ids calls built sequentially inside one request). Cap the
  // wait: building continues in background under the same lock, the
  // next scroll request picks up further chunks instead of hanging.
  const deadline = Date.now() + 9000;
  while (st.chunks.length <= idx && !st.exhausted) {
    // Audit 2026-12-23: the deadline was only checked while WAITING on
    // another request's lock. The request that owned the building looped
    // chunk after chunk itself (skip=10000 built 28+ chunks inside one
    // request, past requestTimeout). Check it before building each chunk;
    // continue in background (capped) and answer with what exists.
    if (Date.now() >= deadline) { kickBackground(def, st, idx); return st.chunks[idx] || []; }
    if (st.lock) {
      const left = deadline - Date.now();
      if (left <= 0) return st.chunks[idx] || [];
      await Promise.race([st.lock.catch(() => {}),
        new Promise(r => setTimeout(r, left))]);
      if (st.chunks.length <= idx && Date.now() >= deadline) return st.chunks[idx] || [];
      continue;
    }
    if (Date.now() - st.failAt < FAIL_BACKOFF) return st.chunks[idx] || [];
    const lock = buildChunk(def, st);
    st.lock = lock;
    try { await lock; }
    catch (e) {
      st.failAt = Date.now();
      console.log(def.id, 'build failed:', e.message);
      return st.chunks[idx] || [];
    } finally { if (st.lock === lock) st.lock = null; }
  }
  return st.chunks[idx] || [];
}

// Build further chunks without holding a client request open. Capped at
// 20 chunks per run so one deep skip cannot hammer TMDB unboundedly;
// the next scroll request kicks it again.
function kickBackground(def, st, idx) {
  if (st.bg || st.exhausted) return;
  st.bg = (async () => {
    for (let built = 0; built < 20 && st.chunks.length <= idx && !st.exhausted; built++) {
      if (st.lock) { await st.lock.catch(() => {}); continue; }
      if (Date.now() - st.failAt < FAIL_BACKOFF) break;
      const lock = buildChunk(def, st);
      st.lock = lock;
      try { await lock; } catch (e) { st.failAt = Date.now(); console.log(def.id, 'bg build failed:', e.message); break; }
      finally { if (st.lock === lock) st.lock = null; }
    }
  })().catch(() => {}).finally(() => { st.bg = null; });
}

const preview = m => { const { tmdbId, released, ...rest } = m; return rest; };

async function seriesVideos(m) {
  const hit = seriesCache.get(m.tmdbId);
  if (hit && Date.now() - hit.at < TTL) return hit.videos;
  const d = await tmdb(`/tv/${m.tmdbId}`, {});
  if (!d || !Array.isArray(d.seasons)) return undefined; // falha nao fica em cache
  const videos = [];
  for (const s of d.seasons) {
    if (!s || !Number.isInteger(s.season_number) || s.season_number < 1 || s.season_number > 100
        || !Number.isInteger(s.episode_count) || s.episode_count < 1) continue;
    for (let ep = 1; ep <= s.episode_count && videos.length < 2500 /* was 600: truncated Conan/Doraemon/SVU */; ep++)
      videos.push({ id: `${m.id}:${s.season_number}:${ep}`, title: `Episódio ${ep}`,
        season: s.season_number, episode: ep,
        released: typeof s.air_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.air_date)
          ? s.air_date + 'T00:00:00.000Z' : m.released });
  }
  const out = videos.length ? videos : undefined;
  cacheSet(seriesCache, m.tmdbId, { at: Date.now(), videos: out }, 1000);
  return out;
}

// So anunciar icones que existem mesmo em disco: rtpplay/opto-sic nao tem
// ficheiro e o manifest apontava para um 404; caem para o icone geral.
const ICONS = new Set([...SERVICES.map(s => s.slug), 'top-portugal', 'top-portugal-bg']
  .filter(slug => fs.existsSync(path.join(__dirname, 'icons', slug + '.png'))));
const iconCache = new Map();

function manifest(base) {
  return {
    id: 'org.top.portugal', version: '0.4.5', name: 'Top Portugal',
    description: 'Filmes e séries de cada serviço de streaming em Portugal, atualizado automaticamente',
    logo: `${base}/icon/top-portugal.png`,
    background: `${base}/icon/top-portugal-bg.png`,
    resources: ['catalog', 'meta'], types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:'],
    catalogs: catalogDefs.map(def => ({
      type: def.type, id: def.id, name: def.name,
      icon: `${base}/icon/${ICONS.has(def.service.slug) ? def.service.slug : 'top-portugal'}.png`,
      logo: `${base}/icon/${ICONS.has(def.service.slug) ? def.service.slug : 'top-portugal'}.png`,
      // Sem 'genre': era anunciado mas ignorado, o filtro nao fazia nada.
      extra: [{ name: 'skip', isRequired: false }],
    })),
    behaviorHints: { configurable: false },
  };
}

// Meta must survive restarts: byId only holds catalogs built since boot,
// so resolve tt/tmdb ids straight from TMDB on a miss.
async function metaFallback(type, id) {
  const kind = type === 'movie' ? 'movie' : 'tv';
  let tmdbId = null;
  const tm = /^tmdb:(\d{1,10})$/.exec(id);
  if (tm) tmdbId = Number(tm[1]) || null;
  else if (/^tt\d{7,10}$/.test(id) && !/^tt0+$/.test(id)) {
    const d = await tmdb(`/find/${id}`, { external_source: 'imdb_id' });
    const results = d && (kind === 'movie' ? d.movie_results : d.tv_results);
    const hit = Array.isArray(results) ? results[0] : null;
    if (hit && Number.isInteger(hit.id)) tmdbId = hit.id;
  }
  if (!tmdbId) return null;
  const d = await tmdb(`/${kind}/${tmdbId}`, { append_to_response: 'external_ids' });
  if (!d || !Number.isInteger(d.id)) return null;
  // Audit: meta/movie/tt0000000 returned a real unrelated TMDB title.
  // A tt id must round-trip to the same imdb_id, else it does not exist.
  if (id.startsWith('tt') && (!d.external_ids || d.external_ids.imdb_id !== id)) return null;
  // pt-PT overview is empty for many niche titles (audit 2026-12-23:
  // 51/54 Curiosity filmes, 48/94 Crunchyroll filmes). Meta at least
  // should not open blank: fall back to the English overview.
  if (!d.overview) {
    const en = await tmdb(`/${kind}/${tmdbId}`, { language: 'en-US' });
    if (en && typeof en.overview === 'string' && en.overview) d.overview = en.overview;
  }
  const item = toMeta({ type },
    { ...d, genre_ids: (Array.isArray(d.genres) ? d.genres : []).map(g => g && g.id) },
    (d.external_ids && typeof d.external_ids.imdb_id === 'string'
      && /^tt\d+$/.test(d.external_ids.imdb_id) && !/^tt0+$/.test(d.external_ids.imdb_id)
      && d.external_ids.imdb_id)
      || (id.startsWith('tt') ? id : null));
  cacheSet(byId, item.id, item);
  return item;
}

const safeDecode = s => { try { return decodeURIComponent(s); } catch { return null; } };

const server = http.createServer(async (req, res) => {
  const send = (code, body, cache = 'no-store') => {
    if (res.headersSent) return;
    const payload = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': cache });
    res.end(req.method === 'HEAD' ? undefined : payload);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
        'Access-Control-Allow-Headers': '*' });
      return res.end();
    }
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return send(405, { error: 'method not allowed' });
    if (url.pathname === '/' || url.pathname === '/health') {
      let total = 0, catalogs = 0;
      for (const st of states.values()) { if (st.chunks.length) catalogs++; total += st.chunks.reduce((n, c) => n + c.length, 0); }
      return send(200, { ok: true, service: 'Top Portugal', catalogs, items: total,
        tmdbConfigured: Boolean(process.env.TMDB_API_KEY) });
    }
    if (url.pathname === '/manifest.json') { loadProviders(); // never block install on TMDB
      const proto = ['http', 'https'].includes(req.headers['x-forwarded-proto'])
        ? req.headers['x-forwarded-proto'] : 'http';
      const host = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(req.headers.host || '')
        || /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(req.headers.host || '')
        ? req.headers.host : 'localhost';
      return send(200, manifest(`${proto}://${host}`), 'public, max-age=300');
    }
    let m = url.pathname.match(/^\/icon\/([a-z-]+)\.png$/);
    if (m && ICONS.has(m[1])) {
      if (!iconCache.has(m[1])) {
        try { iconCache.set(m[1], fs.readFileSync(path.join(__dirname, 'icons', m[1] + '.png'))); }
        catch { return send(404, { error: 'icon not found' }); }
      }
      const buf = iconCache.get(m[1]);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length,
        'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=86400' });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    // Nuvio junta extras ao pedido: /catalog/movie/<id>/skip=100.json
    m = url.pathname.match(/^\/catalog\/(movie|series)\/([a-z0-9-]+)(?:\/([^/]+))?\.json$/);
    if (m) {
      const def = catalogDefs.find(d => d.id === m[2] && d.type === m[1]);
      if (!def) return send(404, { metas: [] });
      const rawSkip = m[3] ? new URLSearchParams(m[3]).get('skip') : null;
      // Any digit count: 8+ digits used to fail the regex and wrap to page 1.
      const skip = rawSkip && /^\d+$/.test(rawSkip) ? Number(rawSkip) : 0;
      if (skip > MAX_SKIP) return send(200, { metas: [] });
      const idx = Math.floor(skip / PAGE);
      let metas = (await ensureChunk(def, idx)).slice(skip % PAGE);
      if (metas.length < PAGE && (skip % PAGE) !== 0)
        metas = metas.concat(await ensureChunk(def, idx + 1)).slice(0, PAGE);
      return send(200, { metas: metas.map(preview) }, 'public, max-age=300');
    }
    m = url.pathname.match(/^\/meta\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const id = safeDecode(m[2]);
      if (!id || id.length > 64 || /^tt0+$/.test(id)) return send(404, { meta: null });
      let item = byId.get(id);
      if (!item || item.type !== m[1]) item = await metaFallback(m[1], id);
      else if (!item.description && !item.descTried) {
        item.descTried = true; // one TMDB round-trip, not one per open
        const filled = await metaFallback(m[1], id).catch(() => null);
        if (filled && filled.description) item = filled;
      }
      if (!item) return send(404, { meta: null });
      const meta = { ...item }; delete meta.tmdbId;
      if (item.type === 'series') meta.videos = await seriesVideos(item);
      return send(200, { meta }, 'public, max-age=300');
    }
    send(404, { error: 'not found' });
  } catch (e) {
    console.log('error', e && e.message);
    send(500, { error: 'internal error' }); // nunca devolver detalhe interno
  }
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
// Libertar estados expirados mesmo sem pedidos novos a esse catalogo.
setInterval(() => {
  for (const [id, st] of states)
    if (Date.now() - st.at > TTL && !st.lock) states.delete(id);
}, 30 * 60 * 1000).unref();

if (require.main === module)
  server.listen(PORT, () => { console.log('Top Portugal on', PORT); loadProviders(); });
module.exports = { server, catalogDefs, ensureChunk, metaFallback, states, byId, imdbCache };
