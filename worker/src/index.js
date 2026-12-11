const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

import { handleAuth, handleUserLibrary } from './auth.js';
import {
  BASE,
  CDN_HOSTS,
  decodeHtmlEntities,
  isRateLimitedHtml,
  isPrivateIp,
  isAllowedStreamUrl,
  sanitizeStreamUrl,
  fetchCandidates,
  decryptEJLinks,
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {string} url */
async function fetchPage(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br',
    },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`Upstream error ${res.status}`);
  const html = await res.text();
  const cookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
      : res.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  return { html, cookies };
}

/** @param {string} watchUrl */
async function fetchWatchPageWithRetry(watchUrl) {
  const maxAttempts = 5;
  let lastError = 'Could not load movie page';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { html, cookies } = await fetchPage(watchUrl);
    if (!isRateLimitedHtml(html)) {
      return { html, cookies };
    }
    lastError = 'Einthusan rate limited. Retrying…';
    if (attempt < maxAttempts - 1) {
      await sleep(600 + attempt * 700);
    }
  }

  throw new Error(lastError);
}

/** @param {string} url */
async function fetchHtml(url) {
  const { html } = await fetchPage(url);
  return html;
}

/** @type {any} */
let lastLinks = null; // temporary, for /api/debug/probe

/** @param {string} html @param {string} id @param {string} lang @param {string} watchUrl @param {string} cookies @param {boolean} preferUhd */
async function resolveStreamFromPage(html, id, lang, watchUrl, cookies = '', preferUhd = true) {
  const pageIdMatch = html.match(/data-pageid="([^"]+)"/);
  const ejMatch =
    html.match(/id="UIVideoPlayer"[^>]*data-ejpingables="([^"]+)"/) ??
    html.match(/data-ejpingables="([^"]+)"/);
  if (!pageIdMatch || !ejMatch) {
    throw new Error('Could not resolve stream for this movie');
  }

  const pageId = decodeHtmlEntities(pageIdMatch[1]);
  const hasUhd =
    /data-uhd="true"/.test(html) ||
    /id="quality_uhd"/.test(html) ||
    /class="ultrahd"/.test(html);

  /** @type {string[]} */
  const qualities = preferUhd && hasUhd ? ['UHD', 'HD'] : ['HD'];
  /** @type {Record<string, string>} */
  const ajaxHeaders = {
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/x-www-form-urlencoded',
    Referer: watchUrl,
    Origin: BASE,
  };
  if (cookies) ajaxHeaders.Cookie = cookies;

  let lastError = 'Stream link unavailable';

  for (const quality of qualities) {
    const xJson =
      quality === 'UHD'
        ? JSON.stringify({ EJOutcomes: ejMatch[1], NativeHLS: false, Quality: 'UHD' })
        : JSON.stringify({ EJOutcomes: ejMatch[1], NativeHLS: false });

    const body = new URLSearchParams({
      xEvent: 'UIVideoPlayer.PingOutcome',
      xJson,
      arcVersion: '3',
      appVersion: '59',
      'gorilla.csrf.Token': pageId,
    });

    const ajaxRes = await fetch(`${BASE}/ajax/movie/watch/${id}/`, {
      method: 'POST',
      headers: ajaxHeaders,
      body,
    });

    if (!ajaxRes.ok) {
      lastError = `Stream API error ${ajaxRes.status}`;
      continue;
    }

    const text = await ajaxRes.text();
    if (text.includes('Rate Limited') || text.includes('ratelimited')) {
      lastError = 'Einthusan rate limited. Wait a moment and try again.';
      await sleep(800);
      continue;
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      continue;
    }

    const encrypted = json?.Data?.EJLinks;
    if (!encrypted) continue;

    const links = decryptEJLinks(encrypted);
    lastLinks = links;
    const hlsUrl = sanitizeStreamUrl(links.HLSLink || '');
    const mp4Url = sanitizeStreamUrl(links.MP4Link || '');

    if (!hlsUrl.includes('.einthusan.io/') && !mp4Url.includes('.einthusan.io/')) {
      continue;
    }

    return {
      hlsUrl,
      mp4Url,
      streamQuality: quality,
      hasUhd,
    };
  }

  throw new Error(lastError);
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

    const base = streamUrl.substring(0, streamUrl.lastIndexOf('/') + 1);
    const workerOrigin = new URL(request.url).origin;
    const rewritten = text
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return line;
        const absolute = sanitizeStreamUrl(
          trimmed.startsWith('http') ? trimmed : new URL(trimmed, base).toString(),
        );
        if (!isAllowedStreamUrl(absolute)) return line;
        return `${workerOrigin}/api/stream?url=${encodeURIComponent(absolute)}`;
      })
      .join('\n');

    headers.set('Content-Type', 'application/vnd.apple.mpegurl');
    return new Response(rewritten, { status: upstream.status, headers });
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

/**
 * Temporary diagnostic: mint a stream token and immediately try the manifest
 * from this same invocation with several header/host variants, to find why the
 * CDN answers 403. Remove once the cause is fixed.
 * @param {string} id @param {string} lang
 */
async function probeStream(id, lang) {
  const watchUrl = `${BASE}/movie/watch/${id}/?lang=${lang}`;
  const { html: rawHtml, cookies } = await fetchWatchPageWithRetry(watchUrl);
  const html = decodeHtmlEntities(rawHtml);
  const out = { cookieNames: cookies.split(';').map((c) => c.split('=')[0].trim()), runs: [] };
  for (const preferUhd of [true, false]) {
    const run = { preferUhd, results: [] };
    try {
      const stream = await resolveStreamFromPage(html, id, lang, watchUrl, cookies, preferUhd);
      run.quality = stream.streamQuality;
      run.links = lastLinks
        ? Object.fromEntries(Object.entries(lastLinks).map(([k, v]) => [k, String(v).slice(0, 160)]))
        : null;
      const targets = [stream.hlsUrl, stream.mp4Url].filter(Boolean);
      const base = { 'User-Agent': USER_AGENT, Referer: `${BASE}/`, Origin: BASE };
      const variants = {
        full: base,
        cookie: { ...base, Cookie: cookies },
        range: { ...base, Range: 'bytes=0-1023' },
      };
      for (const target of targets) {
        const cands = [target, target.replace(/^https:/, 'http:')];
        for (const candidate of cands) {
          for (const [name, headers] of Object.entries(variants)) {
            try {
              const res = await fetch(candidate, { headers, signal: AbortSignal.timeout(10000), redirect: 'manual' });
              const text = await res.text();
              run.results.push({
                url: candidate.slice(0, 48),
                variant: name,
                status: res.status,
                ct: res.headers.get('content-type'),
                loc: res.headers.get('location'),
                len: text.length,
                body: text.slice(0, 60),
              });
            } catch (e) {
              run.results.push({ url: candidate.slice(0, 48), variant: name, error: String(e) });
            }
          }
        }
      }
    } catch (e) {
      run.error = String(e);
    }
    out.runs.push(run);
  }
  return out;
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

      if (path === '/api/debug/probe') {
        const id = url.searchParams.get('id') ?? '';
        const lang = url.searchParams.get('lang') ?? 'tamil';
        if (!/^[A-Za-z0-9]{3,8}$/.test(id) || !VALID_LANGS.has(lang)) {
          return Response.json({ error: 'Bad id or lang' }, { status: 400, headers: corsHeaders });
        }
        return Response.json(await probeStream(id, lang), { headers: { ...corsHeaders, 'Cache-Control': 'no-store' } });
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
