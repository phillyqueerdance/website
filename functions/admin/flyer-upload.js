import { verifyAccess, requestAppsScriptAdmin } from "./api.js";
import { imageType, stageFlyer, discardFlyer } from "../flyer-transfer.js";

const MAX_BYTES = 6 * 1024 * 1024;
const reply = (data, status = 200) => Response.json(data, {
  status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }
});

export async function onRequestPost(context) {
  const { request, env } = context;
  const headers = request.headers;
  if (headers.get("Origin") !== new URL(request.url).origin) {
    return reply({ error: "Cross-origin uploads are not allowed." }, 403);
  }
  try {
    await verifyAccess(context);
  } catch {
    return reply({ error: "Sign in to Admin again before uploading." }, 403);
  }
  if (!env.QDP_DISCOVERY) return reply({ error: "Flyer storage is unavailable." }, 503);
  const tooLarge = () => reply({ error: "Choose a flyer under 6 MB." }, 413);
  if (Number(headers.get("Content-Length")) > MAX_BYTES) return tooLarge();
  if (!request.body) return reply({ error: "Choose an image." }, 400);

  const token = crypto.randomUUID().replaceAll("-", "");
  const db = env.QDP_DISCOVERY;
  let staged = false;
  try {
    const reader = request.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        return tooLarge();
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    if (!imageType(bytes)) return reply({ error: "Choose a JPEG, PNG, GIF or WebP image." }, 415);
    const title = Array.from(decodeURIComponent(headers.get("X-QDP-Flyer-Title") || "").trim()).slice(0, 120).join("");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    await stageFlyer(db, token, bytes);
    staged = true;
    // Only the file-preservation action runs here. No review, import, event
    // save, Calendar sync or publication is initiated by choosing a photo.
    const result = await requestAppsScriptAdmin(env, {
      action: "admin.discovery.flyers",
      items: [{ id, fields: {
        "Title (internal)": title || "Admin flyer",
        RawFlyerURL: "https://queerdancephilly.com/api/flyer-transfer?token=" + token
      } }]
    });
    const saved = result.flyers?.[0];
    if (result.ok !== "yes" || saved?.id !== id || !/^https:\/\/drive\.google\.com\/uc\?export=view&id=[\w-]+(?:&resourcekey=[\w%-]+)?$/.test(saved.url)) {
      return reply({ error: "Drive did not confirm the upload. Your previous flyer is unchanged." }, 502);
    }
    return reply({ ok: "yes", flyerUrl: saved.url });
  } catch {
    return reply({ error: "Could not upload the flyer. Please try again." }, 502);
  } finally {
    // Clean up even if the importer never fetched the file.
    if (staged) context.waitUntil(discardFlyer(db, token).catch(() => {}));
  }
}
