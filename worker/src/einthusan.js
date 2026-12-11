/**
 * Einthusan page fetching and stream-token minting, shared by the Cloudflare
 * Worker and the stream relay (relay/server.mjs). Uses only fetch, so it runs
 * on both Workers and Node 18+.
 */
import { BASE, decodeHtmlEntities, decryptEJLinks, isRateLimitedHtml, sanitizeStreamUrl } from './utils.js';

export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {string} url */
export async function fetchPage(url) {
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
export async function fetchWatchPageWithRetry(watchUrl) {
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

/** @param {string} html @param {string} id @param {string} lang @param {string} watchUrl @param {string} cookies @param {boolean} preferUhd */
export async function resolveStreamFromPage(html, id, lang, watchUrl, cookies = '', preferUhd = true) {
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
