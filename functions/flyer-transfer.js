// The existing Drive importer reads a direct image URL. Stage the image in
// the shared database so Google's fetch can arrive at a different edge.
// The URL goes only to the importer and is consumed by a single read.
const prefix = token => "image:admin:" + token + ":";
const expiresBefore = () => new Date(Date.now() - 120000).toISOString();
const PART = 384 * 1024;

export function imageType(bytes) {
  if (bytes.length < 12) return "";
  const tag = String.fromCharCode(...bytes.subarray(0, 12));
  if (tag.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (tag.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (/^GIF8[79]a/.test(tag)) return "image/gif";
  if (tag.startsWith("RIFF") && tag.slice(8) === "WEBP") return "image/webp";
  return "";
}

function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let text = "";
  for (let i = 0; i < bytes.length; i += 16384) {
    text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return btoa(text);
}

export async function stageFlyer(db, token, bytes) {
  const now = new Date().toISOString();
  const writes = [
    db.prepare("DELETE FROM discovery_meta WHERE key GLOB 'image:admin:*' AND updated_at <= ?")
      .bind(expiresBefore())
  ];
  for (let i = 0; i < bytes.length; i += PART) {
    writes.push(db.prepare("INSERT INTO discovery_meta(key,value,updated_at) VALUES(?,?,?)")
      .bind(prefix(token) + i, encode(bytes.subarray(i, i + PART)), now));
  }
  await db.batch(writes);
}

export function discardFlyer(db, token) {
  return db.prepare("DELETE FROM discovery_meta WHERE key GLOB ?").bind(prefix(token) + "*").run();
}

export async function takeFlyer(db, token) {
  if (!/^[a-f0-9]{32}$/.test(token || "")) return;
  const key = prefix(token);
  const { results } = await db.prepare(
    "DELETE FROM discovery_meta WHERE key GLOB ? AND updated_at > ? RETURNING key,value"
  ).bind(key + "*", expiresBefore()).all();
  if (!results.length) return;
  results.sort((a, b) => Number(a.key.slice(key.length)) - Number(b.key.slice(key.length)));
  const chunks = results.map(({ value }) => {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(value);
    const text = atob(value), part = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) part[i] = text.charCodeAt(i);
    return part;
  });
  const type = imageType(chunks[0]);
  if (type) return new Blob(chunks, { type });
}
