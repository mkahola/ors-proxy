// Reference Cloudflare Worker for RIDEFLOW (UNTESTED: review before deploying).
//
// The app calls three endpoints on this Worker:
//   POST /v2/directions/driving-car/geojson
//   GET  /geocode/autocomplete
//   GET  /geocode/search
//   GET  /tiles/{z}/{x}/{y}.png   (National Land Survey of Finland map tiles)
//
// What it adds over a plain pass-through:
//   - Only the configured origins may call it (ALLOWED_ORIGINS, comma separated).
//   - Only those three paths and only whitelisted query parameters are forwarded.
//   - Directions bodies are size- and waypoint-limited.
//   - Optional rate limiting through a Workers Rate Limiting binding named
//     RATE_LIMITER (see Cloudflare's docs for the wrangler configuration).
//
// Secrets / vars:  ORS_API_KEY (secret), ALLOWED_ORIGINS (var),
//   NLS_API_KEY (secret, for the tile route), NLS_LAYER (var, optional)
//   e.g. ALLOWED_ORIGINS = "https://route.example.org,http://localhost:8080"
//   NLS_LAYER defaults to "maastokartta"; "taustakartta" and "selkokartta" also
//   exist in the open NLS WMTS service.
//
// The NLS key is added here, server side, so it never reaches the browser.
// Tile requests must come from <img crossorigin> or fetch() so that the browser
// sends an Origin header (the app does this). The rate limiter is skipped for
// tiles on purpose: a map view or an offline download needs hundreds of them.
//
// Note: the Origin header is set by browsers and can be forged by other
// clients, so this stops casual reuse of your key from other websites, not a
// determined abuser. Pair it with the rate limit and ORS quota alerts.

// api.openrouteservice.org was shut down in Nov 2026 (it answers 410 Gone).
// HeiGIT moved the services: directions to .../openrouteservice, geocoding
// (Pelias) to .../pelias/v1. Our /geocode/* paths map onto /pelias/v1/*.
const ORS = "https://api.heigit.org/openrouteservice";
const PELIAS = "https://api.heigit.org/pelias/v1";
const NLS_WMTS =
  "https://avoin-karttakuva.maanmittauslaitos.fi/avoin/wmts/1.0.0";
const NLS_MAX_ZOOM = 16; // open WMTS, WGS84 Pseudo-Mercator
const TILE_PATH = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/;
const LAYER_NAME = /^[a-z_]{3,40}$/;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_WAYPOINTS = 50;
const GEOCODE_PARAMS = [
  "text",
  "size",
  "focus.point.lat",
  "focus.point.lon",
  "boundary.country",
  "lang",
];

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(status, body, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

function tileError(status, message, origin) {
  const res = json(status, { error: { message } }, origin);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

async function nlsTile(match, env, origin) {
  const [z, x, y] = match.slice(1).map(Number);
  const layer = env.NLS_LAYER || "maastokartta";
  if (!LAYER_NAME.test(layer))
    return tileError(
      500,
      `NLS_LAYER "${layer}" is not valid: use only lowercase letters and _, with no quotes or spaces.`,
      origin,
    );
  if (!env.NLS_API_KEY)
    return json(
      503,
      { error: { message: "Tile service not configured." } },
      origin,
    );
  if (z > NLS_MAX_ZOOM || x >= 2 ** z || y >= 2 ** z)
    return json(404, { error: { message: "No such tile." } }, origin);
  // WMTS REST order is {z}/{row=y}/{col=x}.
  const target = new URL(
    `${NLS_WMTS}/${layer}/default/WGS84_Pseudo-Mercator/${z}/${y}/${x}.png`,
  );
  target.searchParams.set("api-key", env.NLS_API_KEY);
  let upstream;
  try {
    upstream = await fetch(target, {
      headers: { Accept: "image/png" },
      // Cloudflare edge cache: fewer requests to the (rate-limited) open service.
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
  } catch (err) {
    return tileError(
      502,
      `Could not reach the NLS tile service: ${err.message}`,
      origin,
    );
  }
  if (!upstream.ok) {
    // Say what NLS answered, so a wrong key or layer is visible in the browser's
    // Network tab. The key is never part of the message.
    const text = (await upstream.text().catch(() => "")).slice(0, 200);
    return tileError(
      upstream.status === 404 ? 404 : 502,
      `NLS answered ${upstream.status} for layer "${layer}": ${text.replace(/api-key=[^&\s"]+/gi, "api-key=***")}`,
      origin,
    );
  }
  // Only whitelisted headers go back: never the upstream's, and never the key.
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "image/png",
      "Cache-Control": "public, max-age=86400",
      ...corsHeaders(origin),
    },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!allowed.includes(origin))
      return new Response("Forbidden", { status: 403 });

    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders(origin) });

    const url = new URL(request.url);

    const tile = request.method === "GET" && TILE_PATH.exec(url.pathname);
    if (tile) return nlsTile(tile, env, origin);

    if (env.RATE_LIMITER) {
      const key = request.headers.get("CF-Connecting-IP") || "anon";
      const { success } = await env.RATE_LIMITER.limit({ key });
      if (!success)
        return json(429, { error: { message: "Too many requests." } }, origin);
    }

    if (
      request.method === "POST" &&
      url.pathname === "/v2/directions/driving-car/geojson"
    ) {
      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES)
        return json(413, { error: { message: "Request too large." } }, origin);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(400, { error: { message: "Invalid JSON." } }, origin);
      }
      const n = Array.isArray(body.coordinates) ? body.coordinates.length : 0;
      if (n < 2 || n > MAX_WAYPOINTS)
        return json(
          400,
          { error: { message: `Need 2 to ${MAX_WAYPOINTS} coordinates.` } },
          origin,
        );
      const upstream = await fetch(`${ORS}${url.pathname}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/geo+json, application/json",
          Authorization: env.ORS_API_KEY,
        },
        body: JSON.stringify(body),
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "Content-Type":
            upstream.headers.get("Content-Type") || "application/json",
          ...corsHeaders(origin),
        },
      });
    }

    if (
      request.method === "GET" &&
      (url.pathname === "/geocode/autocomplete" ||
        url.pathname === "/geocode/search")
    ) {
      const target = new URL(
        `${PELIAS}${url.pathname.replace(/^\/geocode/, "")}`,
      );
      for (const name of GEOCODE_PARAMS)
        if (url.searchParams.has(name))
          target.searchParams.set(name, url.searchParams.get(name));
      target.searchParams.set("api_key", env.ORS_API_KEY);
      const upstream = await fetch(target, {
        headers: { Accept: "application/geo+json, application/json" },
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "Content-Type":
            upstream.headers.get("Content-Type") || "application/json",
          ...corsHeaders(origin),
        },
      });
    }

    return json(404, { error: { message: "Not found." } }, origin);
  },
};
