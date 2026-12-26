import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = path => fs.readFileSync(new URL("../" + path, import.meta.url), "utf8");
const api = source("functions/admin/api.js").replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
const client = source("admin/admin.js");
const now = "2026-03-06T14:00:00Z";
class Clock extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return Date.parse(now); }
}
const event = (eventId, start, fields = {}) => ({
  eventId, start, publicTitle: eventId, description: "Saved description",
  venueId: "V1", artistIds: [], flyerUrl: "", publishToWeb: true, revision: "v1", ...fields
});
const future = Array.from({length: 34}, (_, i) => event("N" + String(i).padStart(2,"0"),
  new Date(Date.parse("2026-03-13T04:00:00Z") + 86400000 * i).toISOString(),
  i === 30 ? {description: "Waltz", needsPush: true, venueId: "", publishToWeb: false} : {}));
const week = [
  event("Ongoing", "2026-03-05T23:30:00-05:00", {end: "2026-03-06T09:01:00-05:00"}),
  event("First", "2026-03-06T00:00:00-05:00"),
  event("Last", "2026-03-13T03:59:59Z")
];

function proxy(events) {
  let email = "first@example.org", denied = false;
  const waits = [], reads = [], store = new Map();
  const cache = {
    async match(request) { return store.get(request.url)?.clone(); },
    async put(request, response) { store.set(request.url, response); }
  };
  const ctx = vm.createContext({
    URL, Request, Response, TextEncoder, crypto, Date: Clock, console: {error() {}},
    caches: {open: async () => cache},
    fetch: async (_, options) => {
      reads.push(JSON.parse(options.body));
      return Response.json({ok: "yes", events, referencesVersion: "v", capabilities: {fullVenueReferences:true}});
    }
  });
  vm.runInContext(api, ctx);
  ctx.verifyAccess = async () => {
    if (denied) throw new Error("Cloudflare Access authentication is required.");
    return {email};
  };
  async function call(action, body) {
    const response = await ctx.onRequestPost({
      request: new Request("https://qdp.example/admin/api", {method:"POST", body: JSON.stringify({action, ...body})}),
      env: {QDP_ADMIN_SHARED_SECRET:"fixture"}, waitUntil: promise => waits.push(promise)
    });
    await Promise.all(waits.splice(0));
    assert.match(response.headers.get("cache-control"), /no-store/);
    return {code: response.status, ...await response.json()};
  }
  return {call, reads, store, deny: () => { denied = true; }, switchUser: () => { email = "second@example.org"; }};
}

test("the initial window uses Philadelphia dates across DST and keeps full rows off the wire until requested", async () => {
  const h = proxy([event("Past","2026-03-05T21:00:00-05:00"), ...week, ...future]);
  const result = await h.call("admin.bootstrap", {firstWeekOnly:true});
  assert.equal(result.before,"2026-03-13");
  assert.deepEqual(result.events, week);
  assert.equal(result.eventIndex.length, future.length + 1);
  assert.ok(result.eventIndex.every(e => e.deferred && !e.revision && !("description" in e) && !("flyerUrl" in e)));
  assert.equal(h.reads[0].firstWeekOnly, undefined);
  const page = body => h.call("admin.events", {snapshot:result.snapshot, ...body});
  const ids = future.slice(0,15).map(e => e.eventId);
  assert.equal((await page({ids:[...ids,"N16"]})).code, 400);
  assert.deepEqual((await page({ids})).events, future.slice(0,15));
  assert.deepEqual((await page({search:"waltz"})).matches, ["N30"]);
  assert.equal(h.reads.length,1);
  h.switchUser();
  assert.notEqual((await page({ids})).snapshot, result.snapshot);
  assert.equal(h.reads.length,2);
  h.store.clear();
  assert.deepEqual((await page({ids})).events, future.slice(0,15));
  assert.equal(h.reads.length,3);
  h.deny();
  assert.equal((await page({ids})).code,403);
  assert.equal(h.reads.length,3);
});

async function dashboard(events) {
  const h = proxy(events), dom = {}, requests = [];
  const ctx = vm.createContext({
    URL, Date: Clock, clearTimeout, document: {
      getElementById: key => dom[key] ||= {value:""}, querySelectorAll: () => []
    }
  });
  vm.runInContext("globalThis.window = globalThis", ctx);
  vm.runInContext(source("event-metadata.js"), ctx);
  vm.runInContext(source("live-calendar.js"), ctx);
  vm.runInContext(client.slice(0,client.indexOf("\nelements.refreshButton.addEventListener(")),ctx);
  const state = vm.runInContext("state",ctx);
  dom.filterSelect.value = "upcoming";
  dom.sortSelect.value = "start";
  ctx.paintEvents = rows => { dom.cards = Array.from(rows, row => row.eventId); };
  ctx.adminRequest = (action, body) => { requests.push(body); return h.call(action,body); };
  const initial = await h.call("admin.bootstrap", {firstWeekOnly:true});
  state.events = [...initial.events, ...initial.eventIndex];
  state.snapshot = initial.snapshot;
  state.weekEnd = initial.before;
  ctx.renderDashboard();
  await ctx.renderEvents();
  return {ctx, dom, state, requests};
}

test("Upcoming excludes earlier and just-ended events but keeps overnight events until their exact end", async () => {
  const expired = [
    event("Over", "2026-03-05T23:30:00-05:00", {end:"2026-03-06T02:00:00-05:00", publishToWeb:false}),
    event("Just ended", "2026-03-06T06:00:00-05:00", {end:now, venueId:""})
  ];
  const {ctx, dom, state, requests} = await dashboard([...expired, ...week, ...future]);
  assert.deepEqual(dom.cards, ["Ongoing","First","Last"]);
  assert.equal(requests.length, 0);
  assert.ok(state.events.filter(e => expired.some(x => x.eventId === e.eventId)).every(e => e.deferred));
  assert.equal(state.dashboardViews.get("hidden-upcoming").length, 1);
  assert.equal(state.dashboardViews.get("missing-venue").length, 1);
  dom.filterSelect.value = "all";
  await ctx.renderEvents();
  assert.ok(expired.every(e => dom.cards.includes(e.eventId)));
});

test("scrolling loads 15 at a time, ignores duplicate triggers, retains drafts and stops after the partial page", async () => {
  const {ctx, dom, state, requests} = await dashboard([...week,...future]);
  assert.deepEqual(dom.cards, ["Ongoing","First","Last"]);
  assert.equal(requests.length,0);
  assert.equal(state.dashboardViews.get("needs-push")[0].eventId,"N30");
  assert.equal(state.dashboardViews.get("missing-venue").length,1);
  const draft = {...ctx.baseDraft(week[1]), publicTitle:"Keep this edit"};
  state.drafts.set("First", draft);
  for (const count of [18,33,37]) {
    const request = ctx.loadNextEvents();
    ctx.loadNextEvents();
    await request;
    assert.equal(dom.cards.length,count);
    assert.equal(new Set(dom.cards).size,count);
    assert.equal(state.drafts.get("First"),draft);
  }
  assert.equal(dom.loadMoreEvents.hidden,true);
  await ctx.loadNextEvents();
  assert.deepEqual(requests.map(r=>r.ids.length),[15,15,4]);
});

test("an empty week waits for scrolling and a failed page retries the same IDs", async () => {
  const {ctx, dom, requests} = await dashboard(future);
  assert.equal(dom.cards.length,0);
  assert.equal(dom.loadMoreEvents.hidden,false);
  const request = ctx.adminRequest;
  ctx.adminRequest = async () => { throw new Error("Interrupted"); };
  await ctx.loadNextEvents();
  assert.equal(dom.pageStatus.textContent,"Interrupted");
  ctx.adminRequest = request;
  await ctx.loadNextEvents();
  assert.equal(dom.cards.length,15);
  assert.equal(requests.length,1);
});

test("a late scroll response cannot replace a filtered view of a previously unloaded description", async () => {
  const {ctx, dom} = await dashboard([...week,...future]);
  let release;
  const request = ctx.adminRequest;
  ctx.adminRequest = (...args) => new Promise(resolve => { release = () => resolve(request(...args)); });
  const pending = ctx.loadNextEvents();
  ctx.adminRequest = request;
  dom.searchInput.value = "waltz";
  await ctx.renderEvents();
  assert.deepEqual(dom.cards,["N30"]);
  release(); await pending;
  assert.deepEqual(dom.cards,["N30"]);
});
