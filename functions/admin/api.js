import { addArtistPhotoCrops, cropStore } from "../artist-photo-crops.js";
import { validateIdentity } from "../../shared/discovery-identity.js";

const DEFAULT_APPS_SCRIPT_URL =
  "https://script.google.com/macros/s/AKfycbxvCynlGyqJZqP-l6pG_vf2hFAwc-5sSHL9qftqrb5SCclR_8zeKRCHarKEe6XrPjKd/exec";

const ALLOWED_ACTIONS = new Set([
  "admin.bootstrap",
  "admin.series",
  "admin.events",
  "admin.status",
  "admin.save",
  "admin.savebatch",
  "admin.apifyimport",
  "admin.apifycorrection.stage",
  "admin.backfill.bootstrap",
  "admin.backfill.find",
  "admin.backfill.ingest",
  "admin.backfill.save",
  "admin.backfill.savebatch",
  "admin.backfill.media",
  "admin.backfill.apply",
  "admin.backfill.requests",
  "admin.backfill.draft",
  "admin.backfill.draftbatch",
  "admin.artists.list",
  "admin.artist.read",
  "admin.artist.save",
  "admin.profiles.list",
  "admin.profile.read",
  "admin.profile.save",
  "admin.profile.schema",
  "admin.profile.create",
  "admin.integrity",
  "admin.integrity.dismiss",
  "admin.integrity.links",
  "admin.archive.bootstrap",
  "admin.archive.scan",
  "admin.archive.step",
  "admin.archive.decide",
  "admin.archive.save",
  "admin.archive.event.read",
  "admin.archive.event.save",
  "admin.archive.apply",
  "admin.archive.publish",
  "admin.archive.retry",
  "admin.archive.rejects",
  "admin.archive.restore",
  "admin.pull",
  "admin.push"
]);

function jsonResponse(
  payload,
  status = 200
) {
  return new Response(
    JSON.stringify(payload),
    {
      status,
      headers: {
        "Content-Type":
          "application/json; charset=utf-8",
        "Cache-Control":
          "no-store, max-age=0",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'",
        "Referrer-Policy":
          "no-referrer",
        "X-Content-Type-Options":
          "nosniff",
        "X-Frame-Options":
          "DENY"
      }
    }
  );
}

function normalizeTeamDomain(value) {
  const raw = String(value || "")
    .trim()
    .replace(/\/+$/g, "");

  if (!raw) {
    throw new Error(
      "CF_ACCESS_TEAM_DOMAIN is not configured."
    );
  }

  return raw.startsWith("https://")
    ? raw
    : `https://${raw}`;
}

function base64UrlBytes(value) {
  const normalized =
    String(value || "")
      .replace(/-/g, "+")
      .replace(/_/g, "/");

  const padded =
    normalized.padEnd(
      Math.ceil(normalized.length / 4) * 4,
      "="
    );

  const binary = atob(padded);

  return Uint8Array.from(
    binary,
    character => character.charCodeAt(0)
  );
}

function decodeJwtPart(value) {
  return JSON.parse(
    new TextDecoder().decode(
      base64UrlBytes(value)
    )
  );
}

function commaSeparatedSet(
  value,
  { lowercase = true } = {}
) {
  return new Set(
    String(value || "")
      .split(",")
      .map(item => item.trim())
      .map(item => lowercase ? item.toLowerCase() : item)
      .filter(Boolean)
  );
}

async function accessKeys(
  issuer,
  context
) {
  const certsUrl =
    `${issuer}/cdn-cgi/access/certs`;

  const cacheKey =
    new Request(certsUrl, {
      method: "GET"
    });

  let response =
    await caches.default.match(cacheKey);

  if (!response) {
    response = await fetch(certsUrl, {
      headers: {
        Accept: "application/json"
      }
    });

    if (!response.ok) {
      throw new Error(
        "Cloudflare Access signing keys could not be loaded."
      );
    }

    const cacheableResponse =
      new Response(
        response.clone().body,
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        }
      );

    cacheableResponse.headers.set(
      "Cache-Control",
      "public, max-age=3600"
    );

    context.waitUntil(
      caches.default.put(
        cacheKey,
        cacheableResponse
      )
    );
  }

  const payload = await response.json();

  if (!Array.isArray(payload.keys)) {
    throw new Error(
      "Cloudflare Access returned invalid signing keys."
    );
  }

  return payload.keys;
}

export async function verifyAccess(
  context
) {
  const token =
    context.request.headers.get(
      "Cf-Access-Jwt-Assertion"
    );

  if (!token) {
    throw new Error(
      "Cloudflare Access authentication is required."
    );
  }

  const parts = token.split(".");

  if (parts.length !== 3) {
    throw new Error(
      "Cloudflare Access supplied an invalid token."
    );
  }

  const header = decodeJwtPart(parts[0]);
  const payload = decodeJwtPart(parts[1]);

  if (
    header.alg !== "RS256" ||
    !header.kid
  ) {
    throw new Error(
      "Cloudflare Access supplied an unsupported token."
    );
  }

  const issuer = normalizeTeamDomain(
    context.env.CF_ACCESS_TEAM_DOMAIN
  );

  if (
    String(payload.iss || "")
      .replace(/\/+$/g, "") !== issuer
  ) {
    throw new Error(
      "Cloudflare Access token issuer did not match."
    );
  }

  const allowedAudiences =
    commaSeparatedSet(
      context.env.CF_ACCESS_AUD,
      { lowercase: false }
    );

  if (!allowedAudiences.size) {
    throw new Error(
      "CF_ACCESS_AUD is not configured."
    );
  }

  const tokenAudiences =
    Array.isArray(payload.aud)
      ? payload.aud
      : [payload.aud];

  const audienceMatches =
    tokenAudiences.some(value =>
      allowedAudiences.has(
        String(value || "").trim()
      )
    );

  if (!audienceMatches) {
    throw new Error(
      "Cloudflare Access token audience did not match."
    );
  }

  const now = Math.floor(Date.now() / 1000);

  if (
    !Number.isFinite(payload.exp) ||
    payload.exp <= now
  ) {
    throw new Error(
      "Cloudflare Access session has expired."
    );
  }

  if (
    Number.isFinite(payload.nbf) &&
    payload.nbf > now + 30
  ) {
    throw new Error(
      "Cloudflare Access session is not active yet."
    );
  }

  const allowedEmails =
    commaSeparatedSet(
      context.env.QDP_ADMIN_EMAILS
    );

  const email =
    String(payload.email || "")
      .trim()
      .toLowerCase();

  if (
    !allowedEmails.size ||
    !allowedEmails.has(email)
  ) {
    throw new Error(
      "This email address is not authorized for QDP Admin."
    );
  }

  const keys = await accessKeys(
    issuer,
    context
  );

  const signingKey =
    keys.find(key => key.kid === header.kid);

  if (!signingKey) {
    throw new Error(
      "Cloudflare Access signing key was not found."
    );
  }

  const cryptoKey =
    await crypto.subtle.importKey(
      "jwk",
      signingKey,
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256"
      },
      false,
      ["verify"]
    );

  const verified =
    await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      base64UrlBytes(parts[2]),
      new TextEncoder().encode(
        `${parts[0]}.${parts[1]}`
      )
    );

  if (!verified) {
    throw new Error(
      "Cloudflare Access token signature was invalid."
    );
  }

  return { email };
}

function appsScriptUrl(env) {
  return String(
    env.QDP_APPS_SCRIPT_URL ||
    DEFAULT_APPS_SCRIPT_URL
  ).trim();
}

export async function requestAppsScriptAdmin(env, body) {
  const sharedSecret = String(env.QDP_ADMIN_SHARED_SECRET || "").trim();
  if (!sharedSecret) throw new Error("QDP_ADMIN_SHARED_SECRET is not configured.");

  const response = await fetch(appsScriptUrl(env), {
    method: "POST",
    redirect: "follow",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, adminToken: sharedSecret })
  });
  if (response.status === 404) {
    throw new Error("The Apps Script deployment URL returned 404. Verify QDP_APPS_SCRIPT_URL and redeploy the existing Apps Script Web app as a new version.");
  }
  if (!response.ok) throw new Error(`Apps Script returned ${response.status}.`);
  return response.json();
}

function publicProfileLink(value) {
  if (typeof value !== "string" || value.length > 3000) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password ||
        !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host) ||
        /(?:^|\.)(localhost|local|internal|lan|test|invalid|example|onion)$/.test(host)) return null;
    return url;
  } catch {
    return null;
  }
}

async function checkProfileLink(value) {
  let url = publicProfileLink(value);
  if (!url) return "unverified";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await fetch(url.toString(), {
        method: "HEAD", redirect: "manual", signal: controller.signal
      });
      if (response.status === 404 || response.status === 410) return "broken";
      if (response.ok) return "reachable";
      const location = response.headers.get("Location");
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      url = publicProfileLink(new URL(location, url).toString());
      if (!url) break;
    }
    return "unverified";
  } catch {
    return "unverified";
  } finally {
    clearTimeout(timer);
  }
}

async function addIndexVenueChoices(env, payload) {
  if (!payload.references) return;
  const catalog = await requestAppsScriptAdmin(env, {
    action: "admin.profiles.list",
    kind: "venue"
  });
  if (catalog.ok !== "yes" || !Array.isArray(catalog.profiles)) {
    throw new Error(catalog.error || "The full venue list could not be loaded.");
  }
  const references = new Map((payload.references.venues || []).map(venue => [venue.id, venue]));
  for (const venue of catalog.profiles) {
    if (!venue.id) continue;
    references.set(venue.id, { ...references.get(venue.id), id: venue.id, name: venue.name || venue.id });
  }
  payload.references.venues = [...references.values()]
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

const philly = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit"
});

function localDay(value) {
  const date = new Date(value);
  if (!Number.isFinite(+date)) return "";
  const parts = Object.fromEntries(philly.formatToParts(date).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// The Apps Script bootstrap is a single read. Keep deferred records in a
// short-lived, named Workers cache, separate from the public response cache.
// Every page is authenticated, including cache hits. A miss only costs a read.
function snapshotKey(context, id) {
  return new Request(new URL("/admin/api?snapshot=" + id, context.request.url));
}

function rememberEvents(context, email, events) {
  const id = crypto.randomUUID();
  if (events.length && globalThis.caches?.open) {
    context.waitUntil(caches.open("qdp-admin-events-v1").then(cache =>
      cache.put(snapshotKey(context, id), Response.json({ email, events }, {
        headers: { "Cache-Control": "max-age=600" }
      }))
    ).catch(() => {}));
  }
  return id;
}

function firstWeek(context, email, payload, now = new Date()) {
  const today = localDay(now);
  const end = new Date(today + "T00:00:00Z");
  end.setUTCDate(end.getUTCDate() + 7);
  const before = end.toISOString().slice(0, 10);
  const events = [], deferred = [];
  for (const event of payload.events) {
    const start = localDay(event.start);
    const upcoming = event.end ? Date.parse(event.end) > +now : start >= today;
    if (start && start < before && upcoming) events.push(event);
    else deferred.push(event);
  }
  // Keep the counts, integrity checks, filters and sort order calendar-wide.
  // Only complete rows are editable. Never include revisions or media here.
  const eventIndex = deferred.map(event => ({
    deferred: true, eventId: event.eventId, publicTitle: event.publicTitle,
    start: event.start, end: event.end, calendarUpdatedAt: event.calendarUpdatedAt,
    publishToWeb: event.publishToWeb, needsPush: event.needsPush, inSyncWindow: event.inSyncWindow,
    venueId: event.venueId, venueName: event.venueName, location: event.location,
    artistIds: event.artistIds || [], hasDescription: !!event.description?.trim(),
    hasFlyer: Object.hasOwn(event, "flyerUrl") ? /^https?:\/\//i.test(event.flyerUrl) : undefined
  }));
  return { ...payload, events, eventIndex, snapshot: rememberEvents(context, email, deferred), before };
}

async function eventPage(context, email, body) {
  const { ids, search } = body;
  const validSearch = typeof search === "string" && search.trim() && search.length <= 20000 && ids === undefined;
  const validBatch = search === undefined && Array.isArray(ids) && ids.length > 0 && ids.length <= 15 &&
    ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 1000);
  if (!/^[a-f0-9-]{36}$/.test(body.snapshot) || !(validSearch || validBatch)) {
    return jsonResponse({ error: "Invalid event page." }, 400);
  }
  let snapshot = body.snapshot, events;
  try {
    const cache = await caches.open("qdp-admin-events-v1");
    const hit = await cache.match(snapshotKey(context, snapshot));
    const stored = await hit?.json();
    if (stored?.email === email) events = stored.events;
  } catch { /* Cache unavailable. Read the current rows below. */ }
  if (!events) {
    const fresh = await requestAppsScriptAdmin(context.env, {
      action: "admin.bootstrap", referencesVersion: body.referencesVersion
    });
    if (fresh.ok !== "yes" || !Array.isArray(fresh.events)) {
      throw new Error(fresh.error || "Could not load more events.");
    }
    events = fresh.events;
    snapshot = rememberEvents(context, email, events);
  }
  if (search) {
    const query = search.trim().toLowerCase();
    const matches = events.filter(event => [event.description, event.address, event.neighborhood]
      .some(value => value?.toLowerCase().includes(query)));
    return jsonResponse({ ok: "yes", snapshot, matches: matches.map(event => event.eventId) });
  }
  const wanted = new Set(ids);
  return jsonResponse({ ok: "yes", snapshot, events: events.filter(event => wanted.has(event.eventId)) });
}

export async function onRequestPost(
  context
) {
  try {
    const requestUrl =
      new URL(context.request.url);

    const origin =
      context.request.headers.get("Origin");

    if (
      origin &&
      origin !== requestUrl.origin
    ) {
      return jsonResponse(
        { error: "Cross-origin requests are not allowed." },
        403
      );
    }

    const { email } = await verifyAccess(context);

    // A verified original may be up to 6 MB before base64 encoding. Keep
    // the larger body allowance reserved for the authenticated backfill save.
    const backfillSave = requestUrl.searchParams.get("backfill") === "save";
    const maxBytes = (backfillSave ? 10 : 2) * 1024 * 1024;
    const contentLength = Number(
      context.request.headers.get(
        "Content-Length"
      ) || 0
    );

    if (contentLength > maxBytes) {
      return jsonResponse(
        { error: "The request is too large." },
        413
      );
    }

    const body = await context.request.json();

    const bodyBytes = new TextEncoder().encode(JSON.stringify(body)).length;
    if (bodyBytes > maxBytes) {
      return jsonResponse(
        { error: "The request is too large." },
        413
      );
    }

    const action =
      String(body.action || "")
        .trim()
        .toLowerCase();

    if (backfillSave && action !== "admin.backfill.savebatch") {
      return jsonResponse({ error: "Use Archive Backfill to save source images." }, 400);
    }
    if (!ALLOWED_ACTIONS.has(action)) {
      return jsonResponse(
        { error: "Unknown admin action." },
        400
      );
    }

    if (action === "admin.events") return await eventPage(context, email, body);

    if (action === "admin.integrity.links") {
      if (!Array.isArray(body.links) || body.links.length > 8) {
        return jsonResponse({ error: "Check up to eight links at a time." }, 400);
      }
      return jsonResponse({ ok: "yes", statuses: await Promise.all(body.links.map(checkProfileLink)) });
    }

    if (action === "admin.apifyimport" && body.rows?.some(row => row.discovery)) {
      if (body.rows.length > 5) return jsonResponse({error: "Save up to five discovery events per request."}, 400);
      for (const row of body.rows) if (row.discovery) validateIdentity(row.discovery);
    }
    if (action === "admin.apifycorrection.stage" && body.discovery) validateIdentity(body.discovery);
    const { firstWeekOnly, ...upstream } = body;
    const upstreamPayload = await requestAppsScriptAdmin(context.env, { ...upstream, action });
    if (upstreamPayload.ok !== "yes") {
      return jsonResponse(
        {
          error:
            upstreamPayload.error ||
            "The admin operation failed."
        },
        400
      );
    }

    if (((action === "admin.apifyimport" && body.rows?.some(row => row.discovery))
      || (action === "admin.apifycorrection.stage" && body.discovery)) && upstreamPayload.feedbackVersion !== 1) {
      return jsonResponse({error: "Discovery feedback needs Core.gs v7.4.29 and an updated Apps Script deployment. Retry the same selection after updating; existing intake keys prevent duplicates."}, 400);
    }


    if ((action === "admin.artist.read" || action === "admin.artist.save") && upstreamPayload.artist) {
      await addArtistPhotoCrops(context, cropStore(context.env), { artists: [upstreamPayload.artist] });
    }

    if (action === "admin.bootstrap" && !upstreamPayload.capabilities?.fullVenueReferences) {
      await addIndexVenueChoices(context.env, upstreamPayload);
    }
    if (action === "admin.bootstrap" && firstWeekOnly && Array.isArray(upstreamPayload.events)) {
      return jsonResponse(firstWeek(context, email, upstreamPayload));
    }

    return jsonResponse(upstreamPayload);
  } catch (error) {
    console.error(
      "QDP Admin proxy failed:",
      error
    );

    const message =
      error && error.message
        ? error.message
        : "QDP Admin is temporarily unavailable.";

    const authenticationError =
      /Cloudflare Access|authorized/i.test(message);

    return jsonResponse(
      { error: message },
      authenticationError ? 403 : 500
    );
  }
}

export function onRequestGet() {
  return jsonResponse(
    { error: "Use the QDP Admin page." },
    405
  );
}

