# ors-proxy

Cloudflare Worker for RIDEFLOW: OpenRouteService routing/geocoding and
Maastokartta (NLS Finland) tiles. Entry point: `ors-proxy.js`, configured in
`wrangler.jsonc`.

Secrets (Cloudflare dashboard > Worker > Settings > Variables and Secrets):
`ORS_API_KEY`, `NLS_API_KEY`. Variable `ALLOWED_ORIGINS` lives in
`wrangler.jsonc`.
