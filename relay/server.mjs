/**
 * Stream relay for Vadai.
 *
 * Einthusan's CDN rejects requests from Cloudflare Workers, and its stream
 * tokens only work from the IP that requested them. This relay runs outside
 * Cloudflare and does the whole flow from its own IP: load the watch page,
 * mint the token, then proxy the HLS playlist and every segment.
 *
 * Endpoints:
 *   GET /health
 *   GET /api/movie/:id/stream?lang=tamil   -> { hlsUrl, mp4Url, streamQuality, hasUhd }
 *   GET /api/stream?url=<cdn url>           -> proxied playlist / segment / mp4
 *
 * No dependencies: Node 20+ (global fetch). Configure with env:
 *   PORT             listen port (default 8080)
 *   ALLOWED_ORIGINS  comma-separated extra CORS origins
 */
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { BASE, fetchCandidates, isAllowedStreamUrl, rewriteManifest, sanitizeStreamUrl, decodeHtmlEntities } from '../worker/src/utils.js';
import { USER_AGENT, fetchWatchPageWithRetry, resolveStreamFromPage } from '../worker/src/einthusan.js';

const PORT = Number(process.env.PORT || 8080);
const VALID_LANGS = new Set(['tamil', 'hindi', 'malayalam']);
const ALLOWED_ORIGINS = new Set([
  'https://einthusan.mainframe.website',
  'https://vadai.mainframe.website',
  'https://karlogin.github.io',
  'http://localhost:5173',
  ...(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
]);

/** Response headers copied from the CDN for media requests. */
const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

/** @param {import('node:http').IncomingMessage} req */
function corsHeaders(req) {
  const origin = req.headers.origin || '';
  return {
    // Media elements and hls.js need CORS on the playlist and segments.
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin) ? origin : '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    Vary: 'Origin',
  };
}

/** @param {import('node:http').IncomingMessage} req */
function publicOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(res, status, headers, data) {
  send(res, status, { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(data));
}

/** @param {string} id @param {string} lang */
export async function mintStream(id, lang) {
  const watchUrl = `${BASE}/movie/watch/${id}/?lang=${lang}`;
  const { html: rawHtml, cookies } = await fetchWatchPageWithRetry(watchUrl);
  const html = decodeHtmlEntities(rawHtml);
  return resolveStreamFromPage(html, id, lang, watchUrl, cookies, true);
}

async function handleStream(req, res, cors) {
  const target = new URL(req.url, 'http://x').searchParams.get('url');
  if (!target) return send(res, 400, cors, 'Missing url parameter');
  const streamUrl = sanitizeStreamUrl(target);
  if (!isAllowedStreamUrl(streamUrl)) return send(res, 403, cors, 'Host not allowed');

  const range = req.headers.range;
  const init = {
    headers: {
      'User-Agent': USER_AGENT,
      Referer: `${BASE}/`,
      Origin: BASE,
      ...(range ? { Range: range } : {}),
    },
    signal: AbortSignal.timeout(25000),
  };

  let upstream;
  let lastError;
  for (const candidate of fetchCandidates(streamUrl)) {
    try {
      upstream = await fetch(candidate, init);
      if (upstream.ok) break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!upstream) throw lastError ?? new Error('Upstream fetch failed');

  const contentType = upstream.headers.get('content-type') ?? '';
  const isManifest = streamUrl.includes('.m3u8') || /mpegurl|m3u8/i.test(contentType);

  if (isManifest) {
    const text = await upstream.text();
    if (!text.trim().startsWith('#EXTM3U')) {
      return send(res, 502, cors, `Stream unavailable or expired (upstream ${upstream.status}). Go back and try again.`);
    }
    const body = rewriteManifest(text, streamUrl, `${publicOrigin(req)}/api/stream`);
    return send(res, 200, { ...cors, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }, body);
  }

  const headers = { ...cors };
  for (const name of PASS_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  const body = Readable.fromWeb(upstream.body);
  req.on('close', () => body.destroy());
  body.on('error', () => res.destroy());
  body.pipe(res);
}

export const server = createServer(async (req, res) => {
  const cors = corsHeaders(req);
  if (req.method === 'OPTIONS') return send(res, 204, cors);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, cors, 'Method not allowed');

  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/$/, '') || '/';

  try {
    if (path === '/health') return sendJson(res, 200, cors, { ok: true });

    const streamMatch = path.match(/^\/(?:api\/)?movie\/([A-Za-z0-9]{1,16})\/stream$/);
    if (streamMatch) {
      const lang = url.searchParams.get('lang') ?? 'tamil';
      if (!VALID_LANGS.has(lang)) return sendJson(res, 400, cors, { error: 'Invalid language' });
      return sendJson(res, 200, cors, await mintStream(streamMatch[1], lang));
    }

    if (path === '/api/stream' || path === '/stream') return await handleStream(req, res, cors);

    return sendJson(res, 404, cors, { error: 'Not found' });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Relay error';
    if (!res.headersSent) return sendJson(res, 502, cors, { error: message });
    res.destroy();
  }
});

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  server.listen(PORT, () => console.log(`stream relay listening on :${PORT}`));
}
