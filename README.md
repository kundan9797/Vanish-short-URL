# Vanish — self-destructing short links

Short links that expire after a time or a number of clicks. No accounts, no cookies, no visitor tracking.
Zero runtime dependencies (Node ≥ 20.12).

## What makes it different
| Feature | Detail |
|---|---|
| Self-destruct | Expire after 1h/24h/7d/30d and/or burn after N clicks → HTTP 410 page |
| Peek | `/<code>/peek` shows the real destination, status and red flags (raw IP, look-alike domains) |
| Privacy-first | Aggregate counters only; no IPs/cookies/UAs stored; no third-party scripts |
| Account-less ownership | Per-link management key (stored hashed server-side, saved in your browser) |
| Honest stats | Link-preview bots and HEAD requests never count or burn a link |
| Non-enumerable codes | Base62 over a bijectively scrambled counter: 3.5T codes, no collisions, no sequence |

## Run locally
```bash
npm start            # http://localhost:3000
npm test             # 14 tests: data structures + full HTTP API
```

## Configure (`.env`, see `.env.example`)
`BASE_URL` (your public https URL), `BRAND`, `CONTACT_EMAIL`, `TRUST_PROXY` (1 behind Caddy/nginx/Cloudflare), `DATA_FILE`, `CACHE_SIZE`, rate limits.

## Going live on your own domain
1. **Pick and register a short domain** (a registrar such as Cloudflare Registrar, Namecheap or Porkbun). Short TLDs that suit a shortener: `.link`, `.to`, `.sh`, `.app`, `.page`. Check availability — e.g. `vnsh.link`, `vanish.to` are only ideas.
2. **Get a server** (any small VPS, 1 vCPU / 512 MB is plenty). Open ports 80 and 443.
3. **DNS:** add an `A` record for `@` (and `www`) → your server's IP (and `AAAA` for IPv6).
4. **Configure:** `cp .env.example .env`, set `BASE_URL=https://yourdomain`, `CONTACT_EMAIL=abuse@yourdomain`; edit the domain in `deploy/Caddyfile`.
5. **Start:** `docker compose up -d --build`. Caddy fetches a free HTTPS certificate automatically.
6. **Email:** create `abuse@yourdomain` (the abuse/terms/privacy pages point to it); set SPF/DMARC.
7. **Backups:** snapshot the `vanish-data` volume (`/app/data/db.json`).
8. **Reputation:** submit the domain to Google Search Console, and act quickly on abuse reports — shorteners get blocklisted fast if they host phishing.

## Production notes
- Storage is an atomic JSON snapshot: fine for a single instance and tens of thousands of links. For more, or multiple instances, implement the `Store` interface on PostgreSQL using `db/schema.sql`.
- Terms and Privacy pages are sensible templates, not legal advice — have them reviewed for your jurisdiction.
- Monitoring: `GET /health`; metrics at `/api/metrics`; JSON request logs on stdout (no IPs).

## Layout
```
server.js        process entry, graceful shutdown
src/dsa.js       Base62+scramble, LRU cache, sliding-window limiter
src/store.js     persistence, click accounting, expiry sweep
src/app.js       routing, validation, security headers, templating
public/          pages, CSS, JS (CSP-safe: no inline scripts or styles)
test/            node:test suites
```
