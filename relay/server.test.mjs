// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { server } from './server.mjs';

const MANIFEST = 'https://cdn1.einthusan.io/h/tok/1/n/etv/content/D7ztU.mp4/index.m3u8';
let base;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  server.close();
});

function mockUpstream(handler) {
  globalThis.fetch = vi.fn(async (url, init) => {
    if (String(url).startsWith(base)) return realFetch(url, init);
    return handler(String(url), init);
  });
}

describe('relay /api/stream', () => {
  it('rewrites playlist lines to go through the relay', async () => {
    mockUpstream(async () =>
      new Response('#EXTM3U\n#EXTINF:5,\nseg-1-v1-a1.ts\n', {
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      }),
    );
    const res = await realFetch(`${base}/api/stream?url=${encodeURIComponent(MANIFEST)}`, {
      headers: { Origin: 'https://einthusan.mainframe.website' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://einthusan.mainframe.website');
    const body = await res.text();
    const seg = 'https://cdn1.einthusan.io/h/tok/1/n/etv/content/D7ztU.mp4/seg-1-v1-a1.ts';
    expect(body).toContain(`${base}/api/stream?url=${encodeURIComponent(seg)}`);
  });

  it('passes Range through and streams segment bytes', async () => {
    let seenRange;
    mockUpstream(async (_url, init) => {
      seenRange = init.headers.Range;
      return new Response('abcd', {
        status: 206,
        headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/10' },
      });
    });
    const seg = 'https://cdn1.einthusan.io/h/tok/1/n/etv/content/D7ztU.mp4/seg-1-v1-a1.ts';
    const res = await realFetch(`${base}/api/stream?url=${encodeURIComponent(seg)}`, {
      headers: { Range: 'bytes=0-3' },
    });
    expect(res.status).toBe(206);
    expect(seenRange).toBe('bytes=0-3');
    expect(res.headers.get('content-range')).toBe('bytes 0-3/10');
    expect(await res.text()).toBe('abcd');
  });

  it('reports the upstream status when the CDN refuses the playlist', async () => {
    mockUpstream(async () => new Response('<html>403</html>', { status: 403, headers: { 'content-type': 'text/html' } }));
    const res = await realFetch(`${base}/api/stream?url=${encodeURIComponent(MANIFEST)}`);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('upstream 403');
  });

  it('refuses hosts outside the einthusan CDN', async () => {
    const res = await realFetch(`${base}/api/stream?url=${encodeURIComponent('https://evil.com/etv/x.m3u8')}`);
    expect(res.status).toBe(403);
  });

  it('answers health checks and CORS preflights', async () => {
    expect((await realFetch(`${base}/health`)).status).toBe(200);
    expect((await realFetch(`${base}/api/stream`, { method: 'OPTIONS' })).status).toBe(204);
  });
});
