import { handleAuth, handleUserLibrary } from './auth.js';
import {
  USER_AGENT,
  fetchPage,
  fetchWatchPageWithRetry,
  resolveStreamFromPage,
} from './einthusan.js';
import {
  BASE,
  CDN_HOSTS,
  decodeHtmlEntities,
  isPrivateIp,
  isAllowedStreamUrl,
  sanitizeStreamUrl,
  rewriteManifest,
  fetchCandidates,
  parseBrowseMovies,
  parseCarouselMovies,
  parseFeaturedSections,
  parseSearchResults,
  parseMovieExtras,
} from './utils.js';

const VALID_LANGS = new Set(['tamil', 'hindi', 'malayalam']);

function makeCorsHeaders(env, request) {
  const allowed = env?.APP_URL || 'https://einthusan.mainframe.website';
  const origin = request?.headers?.get('Origin') ?? '';
  const extra = (env?.EXTRA_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const allowedOrigins = [allowed, ...extra, 'https://karlogin.github.io'];
  const resolvedOrigin = allowedOrigins.includes(origin) ? origin : allowed;
  return {
    'Access-Control-Allow-Origin': resolvedOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
  };
}

// Keep a backwards-compat alias for stream proxy where wildcard is still needed
const streamCorsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

/** @type {Map<string, { data: object, expires: number }>} */
const movieCache = new Map();
/** @type {Map<string, Promise<object>>} */
const movieInflight = new Map();

const MOVIE_CACHE_TTL_MS = 5 * 60 * 1000;

/** @param {string} url */
async function fetchHtml(url) {
  const { html } = await fetchPage(url);
  return html;
}

/** @param {string} id @param {string} lang */
async function refreshMovieStream(id, lang) {
  movieCache.delete(`${id}:${lang}`);
  movieInflight.delete(`${id}:${lang}`);
  const watchUrl = `${BASE}/movie/watch/${id}/?lang=${lang}`;
  const { html: rawHtml, cookies } = await fetchWatchPageWithRetry(watchUrl);
  const html = decodeHtmlEntities(rawHtml);
  const stream = await resolveStreamFromPage(html, id, lang, watchUrl, cookies, true);
  return stream;
}

/** @param {string} id @param {string} lang */
async function getMovieDetailsImpl(id, lang) {
  const watchUrl = `${BASE}/movie/watch/${id}/?lang=${lang}`;
  const { html: rawHtml, cookies } = await fetchWatchPageWithRetry(watchUrl);
  const html = decodeHtmlEntities(rawHtml);

  const titleMatch = html.match(/<h3>([^<]+)<\/h3>/);
  const descMatch = html.match(/class="synopsis"[^>]*>([^<]+)</);
  const posterMatch = html.match(/moviecovers\/[^"]+\.jpg/);
  const uhd = /data-uhd="true"/.test(html);

  let title = titleMatch?.[1]?.trim() ?? 'Unknown';
  if (title === 'SELECT QUALITY') {
    const h2 = html.match(/<h2>([^<]+)<\/h2>/);
    title = h2?.[1]?.trim() ?? title;
  }

  const contentTitle = html.match(/data-content-title="([^"]+)"/);
  if (contentTitle) title = contentTitle[1];

  const { hlsUrl, mp4Url, streamQuality, hasUhd } = await resolveStreamFromPage(
    html,
    id,
    lang,
    watchUrl,
    cookies,
    true,
  );
  const extras = parseMovieExtras(html);
  const year = html.match(/class="info"[^>]*><p>(\d{4})/)?.[1] ?? null;

  return {
    id,
    title,
    lang,
    poster: posterMatch ? `https://cdn2.einthusan.io/etv/s3/${posterMatch[0]}` : '',
    description: descMatch?.[1]?.trim() ?? '',
    uhd,
    hlsUrl,
    mp4Url,
    streamQuality,
    hasUhd,
    year,
    ...extras,
    imdbSearchUrl: `https://www.imdb.com/find/?q=${encodeURIComponent(title + (year ? ` ${year}` : ''))}`,
  };
}

/** @param {string} id @param {string} lang */
async function getMovieDetails(id, lang) {
  const cacheKey = `${id}:${lang}`;
  const cached = movieCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    return cached.data;
  }

  if (movieInflight.has(cacheKey)) {
    return movieInflight.get(cacheKey);
  }

  const promise = getMovieDetailsImpl(id, lang)
    .then((data) => {
      movieCache.set(cacheKey, { data, expires: Date.now() + MOVIE_CACHE_TTL_MS });
      movieInflight.delete(cacheKey);
      return data;
    })
    .catch((err) => {
      movieInflight.delete(cacheKey);
      throw err;
    });

  movieInflight.set(cacheKey, promise);
  return promise;
}

/** @param {string} lang @param {ExecutionContext} ctx */
async function getHomeData(lang, ctx) {
  const cacheKey = new Request(`https://internal-cache.vadai/home/${lang}`);
  const cache = caches.default;
  try {
    const cached = await cache.match(cacheKey);
    if (cached) return cached.json();
  } catch { /* ignore cache miss errors */ }

  const html = await fetchHtml(`${BASE}/movie/browse/?lang=${lang}`);
  const data = {
    browse: parseBrowseMovies(html, lang),
    featured: parseFeaturedSections(html, lang),
  };

  const toCache = Response.json(data, { headers: { 'Cache-Control': 'public, max-age=300' } });
  ctx.waitUntil(cache.put(cacheKey, toCache));
  return data;
}

const IMAGE_CACHE_TTL_SECONDS = 24 * 60 * 60;

/** @param {string} url */
function isPosterImageUrl(url) {
  return /\/moviecovers\//.test(url) || /\.(jpe?g|png|webp)(\?|$)/i.test(url);
}

/** @param {Request} request @param {ExecutionContext} ctx */
async function proxyStream(request, ctx) {
  const url = new URL(request.url);
  const target = url.searchParams.get('url');
  if (!target) {
    return new Response('Missing url parameter', { status: 400, headers: streamCorsHeaders });
  }

  const streamUrl = sanitizeStreamUrl(target);

  if (!isAllowedStreamUrl(streamUrl)) {
    return new Response('Host not allowed', { status: 403, headers: streamCorsHeaders });
  }

  const range = request.headers.get('Range');
  const isPoster = !range && isPosterImageUrl(streamUrl);

  // Movie cover art is static and reused across every visitor's home/browse/search
  // view, but proxying it through /api/stream previously sent no cache headers at
  // all -- Lighthouse flagged this as ~550 KiB re-downloaded uncached on every
  // single page load. Cache posters at the edge and tell the browser to keep them.
  const cacheKey = isPoster ? new Request(url.toString()) : null;
  const cache = isPoster ? caches.default : null;
  if (cacheKey && cache) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const upstreamInit = {
    headers: {
      'User-Agent': USER_AGENT,
      Referer: `${BASE}/`,
      Origin: BASE,
      ...(range ? { Range: range } : {}),
    },
    signal: AbortSignal.timeout(25000),
  };

  // Try the original CDN host, then the sibling CDN hosts, until one answers OK.
  let upstream;
  let lastError;
  for (const candidate of fetchCandidates(streamUrl)) {
    try {
      const res = await fetch(candidate, upstreamInit);
      upstream = res;
      if (res.ok) break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!upstream) throw lastError ?? new Error('Upstream fetch failed');

  const headers = new Headers(upstream.headers);
  Object.entries(streamCorsHeaders).forEach(([k, v]) => headers.set(k, v));

  const contentType = upstream.headers.get('content-type') ?? '';
  const isManifest =
    streamUrl.includes('.m3u8') ||
    contentType.includes('mpegurl') ||
    contentType.includes('m3u8');

  if (isPoster && upstream.ok) {
    headers.set('Cache-Control', `public, max-age=${IMAGE_CACHE_TTL_SECONDS}, immutable`);
    const response = new Response(upstream.body, { status: upstream.status, headers });
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  }

  if (isManifest) {
    const text = await upstream.text();
    if (!text.trim().startsWith('#EXTM3U')) {
      return new Response(`Stream unavailable or expired (upstream ${upstream.status}). Go back and try again.`, {
        status: 502,
        headers: streamCorsHeaders,
      });
    }

    const workerOrigin = new URL(request.url).origin;
    const rewritten = rewriteManifest(text, streamUrl, `${workerOrigin}/api/stream`);

    headers.set('Content-Type', 'application/vnd.apple.mpegurl');
    return new Response(rewritten, { status: upstream.status, headers });
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  /** @param {Request} request @param {object} env @param {ExecutionContext} ctx */
  async fetch(request, env, ctx) {
    const corsHeaders = makeCorsHeaders(env, request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, '') || '/';

    try {
      const authResponse = await handleAuth(request, env, corsHeaders);
      if (authResponse) return authResponse;

      const libraryResponse = await handleUserLibrary(request, env, corsHeaders);
      if (libraryResponse) return libraryResponse;

      if (path === '/api/home' || path === '/home') {
        const lang = url.searchParams.get('lang') ?? 'tamil';
        if (!VALID_LANGS.has(lang)) {
          return Response.json({ error: 'Invalid language' }, { status: 400, headers: corsHeaders });
        }
        const data = await getHomeData(lang, ctx);
        return Response.json(data, { headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=300' } });
      }

      if (path === '/api/browse-more' || path === '/browse-more') {
        const lang = url.searchParams.get('lang') ?? 'tamil';
        const year = url.searchParams.get('year');
        const page = url.searchParams.get('page') ?? '0';
        if (!VALID_LANGS.has(lang)) {
          return Response.json({ error: 'Invalid language' }, { status: 400, headers: corsHeaders });
        }
        if (!year || !/^\d{4}$/.test(year)) {
          return Response.json({ error: 'Invalid year' }, { status: 400, headers: corsHeaders });
        }
        if (!/^\d+$/.test(page)) {
          return Response.json({ error: 'Invalid page' }, { status: 400, headers: corsHeaders });
        }
        const resultsUrl = `${BASE}/movie/results/?find=Year&lang=${lang}&year=${year}&page=${page}`;
        const html = await fetchHtml(resultsUrl);
        const results = parseSearchResults(html, lang);
        return Response.json(results, { headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=600' } });
      }

      if (path === '/api/search' || path === '/search') {
        const lang = url.searchParams.get('lang') ?? 'tamil';
        const q = url.searchParams.get('q')?.trim();
        if (!q) return Response.json([], { headers: corsHeaders });
        if (!VALID_LANGS.has(lang)) {
          return Response.json({ error: 'Invalid language' }, { status: 400, headers: corsHeaders });
        }
        const searchUrl = `${BASE}/movie/results/?lang=${lang}&query=${encodeURIComponent(q)}`;
        const html = await fetchHtml(searchUrl);
        const results = parseSearchResults(html, lang);
        return Response.json(results, { headers: { ...corsHeaders, 'Cache-Control': 'public, max-age=120' } });
      }

      const streamMatch = path.match(/^\/(?:api\/)?movie\/([^/]+)\/stream$/);
      if (streamMatch) {
        const id = streamMatch[1];
        const lang = url.searchParams.get('lang') ?? 'tamil';
        if (!VALID_LANGS.has(lang)) {
          return Response.json({ error: 'Invalid language' }, { status: 400, headers: corsHeaders });
        }
        const stream = await refreshMovieStream(id, lang);
        return Response.json(stream, { headers: { ...corsHeaders, 'Cache-Control': 'no-store' } });
      }

      const movieMatch = path.match(/^\/(?:api\/)?movie\/([^/]+)$/);
      if (movieMatch) {
        const id = movieMatch[1];
        const lang = url.searchParams.get('lang') ?? 'tamil';
        if (!VALID_LANGS.has(lang)) {
          return Response.json({ error: 'Invalid language' }, { status: 400, headers: corsHeaders });
        }
        const details = await getMovieDetails(id, lang);
        return Response.json(details, { headers: { ...corsHeaders, 'Cache-Control': 'no-store' } });
      }

      if (path === '/api/stream' || path === '/stream') {
        try {
          return await proxyStream(request, ctx);
        } catch (err) {
          const message =
            err instanceof Error && err.name === 'TimeoutError'
              ? 'Stream timed out. Try playing again.'
              : err instanceof Error
                ? err.message
                : 'Stream proxy failed';
          return Response.json({ error: message }, { status: 502, headers: corsHeaders });
        }
      }

      if (path === '/' || path === '/api') {
        return Response.json({
          name: 'Einthusan TV API',
          endpoints: ['/api/home?lang=tamil', '/api/search?q=&lang=tamil', '/api/movie/:id?lang=tamil', '/api/stream?url='],
        }, { headers: corsHeaders });
      }

      return new Response('Not found', { status: 404, headers: corsHeaders });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      return Response.json({ error: message }, { status: 500, headers: corsHeaders });
    }
  },
};
