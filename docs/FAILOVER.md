# Veyra failover and backup runbook

Veyra should not depend on one Render instance. The browser already probes a list
of explicitly configured VeyraServer origins before boot and switches to a
healthy backup after a network or proxy-style HTML failure. This repository now
also contains portable server deployments and a stable gateway.

## 1. What is already automatic

- `VeyraBrowser/web/config/boot.json` is authoritative. `apiBase` is tried first,
  then every URL in `apiFallbacks` in order.
- A candidate is accepted only when `/health` returns JSON with `ok: true` and
  either no `api` field or `api: "veyra"`. Render's suspended HTML page, a
  Cloudflare error page, malformed JSON, and HTTP 5xx responses are rejected.
- The browser stores the selected origin and retries other configured origins
  after a network error or an HTML 502/503/504 response.
- The server health response now identifies itself as `VeyraServer` and reports
  its version and persistence mode.

Add a backup only after it passes the health check. Do not put arbitrary URLs in
`localStorage`; the browser intentionally trusts only `boot.json`.

## 2. The one requirement that makes replicas interchangeable

Use a shared MongoDB database for every replica:

```text
MONGODB_URI=mongodb+srv://...
MONGODB_DB=veyra
```

Without MongoDB, accounts, gate state, search caches, and other durable data are
stored in local JSON files. Those files do not follow a user to another replica.
For a serious backup, use MongoDB Atlas or a self-hosted MongoDB with a volume.

Keep these values identical on every replica:

- `VEYRA_AUTH_SECRET`
- `VEYRA_SIGNUP_KEY`
- `VEYRA_ADMIN_TOKEN`
- `GATE_OWNER_TOKENS`
- `MONGODB_URI` and `MONGODB_DB`
- `FRONTEND_ORIGIN`
- `VEYRA_FRONTEND_URL`
- search/provider keys and `VEYRA_ENV`

Set `PUBLIC_API_ORIGIN` to the public URL users actually call. If a gateway is in
front, set it to the gateway URL on every replica so rewritten proxied pages do
not send requests directly to one host.

## 3. Deployment options

### Docker Compose (home server, VPS, or a spare machine)

```bash
cp .env.example .env
# Edit .env; at minimum set VEYRA_AUTH_SECRET.
docker compose up -d --build
curl http://localhost:10000/health
```

This starts VeyraServer and a local MongoDB with named volumes. It is the
simplest self-hosted backup, but it is only reachable from the internet if the
host has a public HTTPS reverse proxy or tunnel.

### Fly.io

```bash
fly launch --no-deploy          # change the app name when prompted
fly volumes create veyra_data --region iad --size 1
fly secrets set VEYRA_AUTH_SECRET="$(openssl rand -hex 32)"
fly secrets set MONGODB_URI="mongodb+srv://..."
fly deploy
curl https://YOUR-APP.fly.dev/health
```

`fly.toml` uses a 512 MB shared machine and auto-stops when idle. The volume
keeps local data if MongoDB is not configured. Add the resulting `fly.dev` URL
to `apiFallbacks`.

### Railway

1. Create a project from this repository.
2. Railway reads `railway.json` and builds the Dockerfile.
3. Add a MongoDB service or an external `MONGODB_URI`.
4. Set the shared secrets from section 2.
5. Attach a volume at `/data` if you are not using MongoDB.
6. Generate a public domain and test `/health`.

### Any Docker host

```bash
docker build -t veyra-server .
docker run -d --name veyra -p 10000:10000 \
  -v veyra-data:/data \
  -e VEYRA_AUTH_SECRET=... \
  -e MONGODB_URI=... \
  -e PUBLIC_API_ORIGIN=https://api.example.com \
  veyra-server
```

### Caddy active/passive gateway

`deploy/Caddyfile` gives you one stable HTTPS origin. Caddy keeps traffic on the
primary while `/health` is healthy and moves new traffic to the backup when it
is not:

```bash
export VEYRA_DOMAIN=api.example.com
export VEYRA_PRIMARY=https://veyraserver-xscy.onrender.com
export VEYRA_BACKUP=https://veyra-backup.fly.dev
export ACME_EMAIL=you@example.com
caddy run --config deploy/Caddyfile
```

This is useful when the browser must keep one origin for cookies and proxied
pages. Caddy's health checks are server-side, so they are not affected by browser
CORS.

### Cloudflare Worker gateway

`deploy/cloudflare-gateway` is a dependency-free Worker that does the same job
without a VPS. It probes all configured backends, prefers the first healthy one,
retries proxy-style HTML failures, forwards request bodies, and supports
WebSocket upgrades.

```bash
cd deploy/cloudflare-gateway
npm install
# Edit VEYRA_BACKENDS in wrangler.toml.
npx wrangler deploy
```

Then use the Worker URL as the browser's `apiBase` (or as a final entry in
`apiFallbacks`) and add it to the CSP if it is a new domain. Test it with:

```bash
curl https://YOUR-WORKER.workers.dev/__veyra/gateway/health
```

### GitHub Container Registry

`.github/workflows/container.yml` builds the Docker image on pushes to the main
branch and publishes it to GHCR. That gives you a prebuilt image you can run on
any container host without rebuilding:

```bash
docker pull ghcr.io/homekidchud/veyraserver:latest
```

## 4. Add the backup to the browser

Edit `VeyraBrowser/web/config/boot.json`:

```json
{
  "apiBase": "https://veyraserver-xscy.onrender.com",
  "apiFallbacks": ["https://veyra-backup.fly.dev"],
  "apiFailover": { "enabled": true, "probeTimeoutMs": 2500, "cooldownMs": 30000 }
}
```

If the new host is not one of the domains already allowed in the CSP, add its
exact origin to `web/index.html`, `web/browse/index.html`,
`web/dev/platform/index.html`, and `web/_headers`, then bump the module and
service-worker cache versions. Deploy the browser after the backup passes
`/health`.

Check the whole pool before committing:

```bash
node scripts/check-backends.js \
  https://veyraserver-xscy.onrender.com \
  https://veyra-backup.fly.dev
```

The script exits non-zero only when no backend is healthy.

## 5. Limits you should know

- **Active proxy sessions are process-local.** A live tab connected to one
  replica cannot transparently resume on another replica. The browser's reload
  failover starts a new session; in-flight uploads/downloads and open WebSockets
  may be interrupted. Sticky routing at the gateway minimizes this while a host
  is healthy, but it cannot move a live socket after a host dies.
- **Cookies and OAuth handoffs** are tied to the origin the browser is using.
  A gateway origin is the most seamless option because the browser keeps one
  origin while the gateway changes backends.
- **Gate state and accounts** require shared MongoDB for true replica parity.
  Without it, a backup may show the waitlist or lose a recently created account.
- **Render suspension is not a crash.** A suspended Render service returns
  `503 Service Suspended` with `x-render-routing: suspend-by-user`. The health
  probes correctly treat that as down.
- **Do not put secrets in `boot.json`.** It is public browser configuration.

## 6. Suggested order of operations

1. Create MongoDB Atlas (or run the Compose MongoDB).
2. Deploy the Docker image to Fly.io or Railway with the shared secrets.
3. Verify `https://backup/health` reports `api: "veyra"` and
   `persistence.mode: "mongodb"`.
4. Add the backup URL to `boot.json` and redeploy the browser.
5. Optionally put Caddy or the Cloudflare Worker in front and make that stable
   origin the primary.
6. Run `scripts/check-backends.js` and test the browser with the Render host
   blocked in DevTools to confirm it switches.

## 6. Server rotation from the admin panel

Admin > Servers lets you add any number of VeyraServer origins (Render, Fly.io,
Railway, Koyeb, a VPS, a Cloudflare gateway), enable or disable them, set their
priority, and choose a mode:

- Auto rotation: priority failover, or spread load across healthy servers.
- Pin one server: that server goes first, the rest stay as backups.
- Local server: this browser uses `http://localhost:10000` first (run `npm start`
  in VeyraServer). Only loopback addresses are accepted.

Save applies to the current browser. Publish stores the list through
`PUT /api/admin/servers` (MongoDB when configured, otherwise
`VEYRA_DATA_DIR/server-registry.json`). Every browser then caches
`GET /api/servers` from whichever healthy origin it reaches and adds those
servers to its fallbacks. The maintenance screen also has a Use local server
button. For a list that survives every server being down, copy the generated
snippet into `VeyraBrowser/web/config/boot.json`.
