# Stream relay

Einthusan's CDN (`cdn*.einthusan.io`) answers 403 to requests from Cloudflare
Workers, and a stream token only works from the IP that requested it. The
Worker can therefore no longer proxy video. This relay runs outside Cloudflare
and does the whole flow from its own IP: it loads the watch page, mints the
token, and proxies the HLS playlist and every segment.

The Worker still serves everything else (home, search, movie details, posters,
accounts). Only `/movie/:id/stream` and `/stream` move to the relay, and only
when the frontend is built with `VITE_STREAM_API_BASE`.

## Endpoints

- `GET /health`
- `GET /api/movie/:id/stream?lang=tamil` returns `{ hlsUrl, mp4Url, streamQuality, hasUhd }`
- `GET /api/stream?url=<cdn url>` proxies a playlist, segment or MP4 (Range supported)

## One-time setup on Fly.io

1. Create an account at https://fly.io (a card is required) and install
   `flyctl`: https://fly.io/docs/flyctl/install/
2. `fly auth login`
3. `fly apps create vadai-stream-relay` (if the name is taken, pick another
   and change `app` in `relay/fly.toml`)
4. `fly tokens create deploy -a vadai-stream-relay` and add the output as the
   repository secret `FLY_API_TOKEN`
   (GitHub: Settings > Secrets and variables > Actions > New repository secret)
5. Run the "Deploy stream relay" workflow (Actions tab, Run workflow)
6. Add the repository variable `VITE_STREAM_API_BASE` =
   `https://vadai-stream-relay.fly.dev/api`
   (Settings > Secrets and variables > Actions > Variables), then re-run
   "Deploy to GitHub Pages"

Cost: one small machine that stops when idle, plus outbound bandwidth
(about $0.02/GB in North America). A full-length HD movie is a few GB.

## Running it on your own computer instead

Node 20+, from the repository root:

    node relay/server.mjs            # listens on :8080

Expose it with a tunnel (for example `cloudflared tunnel --url http://localhost:8080`;
the tunnel only carries traffic to your computer, the CDN still sees your
home IP), then set `VITE_STREAM_API_BASE` to `<tunnel url>/api`.
