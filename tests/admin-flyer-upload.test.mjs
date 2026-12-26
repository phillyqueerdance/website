import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { sqliteD1 } from "./helpers/d1-sqlite.mjs";
import * as transfer from "../functions/flyer-transfer.js";
import { onRequestGet } from "../functions/api/flyer-transfer.js";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const upload = read("functions/admin/flyer-upload.js").replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const origin = "https://queerdancephilly.com";
const drive = "https://drive.google.com/uc?export=view&id=saved-123&resourcekey=key_1";
const png = readFileSync(new URL("../newlogoqdp.png", import.meta.url));

function setup({ denied = false, failure = false } = {}) {
  const db = sqliteD1(), env = { QDP_DISCOVERY: db };
  const requests = [], downloads = [];
  const get = url => onRequestGet({ request: new Request(url), env });
  const inbox = vm.createContext({
    qdpScanFolder_: () => "configured folder",
    qdpScanSaveImage_: (folder, url, name) => {
      downloads.push({ folder, url, name });
      return { url: drive };
    }
  });
  vm.runInContext(read("apps-script/DiscoveryInbox.gs"), inbox);
  const ctx = vm.createContext({
    ...transfer, URL, Response, Uint8Array, Blob, crypto,
    verifyAccess: async () => { if (denied) throw Error("Access denied"); },
    requestAppsScriptAdmin: async (_, body) => {
      requests.push(body);
      if (failure) throw Error("Fixture offline");
      const saved = inbox.qdpInboxAdmin_(body);
      const file = await get(downloads.at(-1).url);
      downloads.at(-1).response = file;
      return { ok: "yes", ...saved };
    }
  });
  vm.runInContext(upload, ctx);
  async function post(body, headers = {}) {
    const waits = [];
    const request = new Request(origin + "/admin/flyer-upload", {
      method: "POST", body,
      headers: { Origin: origin, "X-QDP-Flyer-Title": encodeURIComponent("Dance ✨"), ...headers }
    });
    const result = await ctx.onRequestPost({ env, request, waitUntil: promise => waits.push(promise) });
    await Promise.all(waits);
    return result;
  }
  const rows = () => db._sql.prepare("SELECT count(*) AS n FROM discovery_meta").get().n;
  return { requests, downloads, db, rows, post, get };
}

test("a multi-part image reaches the existing folder action once, with no event or review writes", async () => {
  const h = setup();
  const result = await h.post(png);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok:"yes", flyerUrl:drive });
  assert.deepEqual(h.requests.map(r => r.action), ["admin.discovery.flyers"]);
  assert.equal(h.downloads.length, 1);
  const { folder, name, response, url } = h.downloads[0];
  assert.equal(folder, "configured folder");
  assert.match(name, /Dance ✨/);
  assert.equal(response.headers.get("Content-Type"), "image/png");
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  assert.equal((await h.get(url)).status, 404);
  assert.equal(h.rows(), 0);
});

test("unauthenticated, cross-origin, oversized and invalid uploads do not reach storage or Drive", async () => {
  const h = setup(), denied = setup({ denied:true });
  assert.equal((await denied.post(png)).status, 403);
  assert.equal((await h.post(png, { Origin:"https://elsewhere.example" })).status, 403);
  assert.equal((await h.post(png, { "Content-Length":"9000000" })).status, 413);
  assert.equal((await h.post(new Uint8Array(6 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await h.post("<svg>invalid</svg>", { "Content-Type":"image/png" })).status, 415);
  assert.equal(denied.requests.length + h.requests.length, 0);
  assert.equal(denied.rows() + h.rows(), 0);
});

test("only one fetch can consume a transfer and expired or malformed tokens cannot read data", async () => {
  const h = setup(), token = "a".repeat(32);
  const get = key => h.get(origin + "/api/flyer-transfer?token=" + key);
  await transfer.stageFlyer(h.db, token, png);
  assert.equal((await get("*")).status, 404);
  assert.equal((await get("b".repeat(32))).status, 404);
  const results = await Promise.all([get(token), get(token)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 404]);
  await transfer.stageFlyer(h.db, token, png);
  h.db._sql.exec("UPDATE discovery_meta SET updated_at='2000-01-01'");
  assert.equal((await get(token)).status, 404);
});

test("Drive errors discard unclaimed bytes and return no draft URL", async () => {
  const h = setup({ failure:true });
  const result = await h.post(png);
  assert.equal(result.status, 502);
  assert.equal((await result.json()).flyerUrl, undefined);
  assert.equal(h.rows(), 0);
});
