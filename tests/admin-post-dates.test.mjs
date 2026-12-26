import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL("../admin/" + path, import.meta.url), "utf8");
const html = read("index.html"), script = read("post-dates.js");

function picker(start = "2026-12-30") {
  const ids = {};
  function element() {
    return {
      dataset: {}, style: {}, children: [], classList: new Set(),
      setAttribute(key, value) { this[key] = value; },
      addEventListener(name, fn) { this[name] = fn; },
      append(value) { this.children.push(value); },
      replaceChildren(fragment) { this.children = fragment.children; },
      querySelector() { return this.children.find(button => button.tabIndex === 0); },
      focus() {}, showModal() { this.open = true; }, close() { this.open = false; }
    };
  }
  for (const [, id] of html.matchAll(/id="([^"]+)"/g)) ids[id] = element();
  ids.postStart.value = ids.postEnd.value = start;
  vm.runInNewContext(script, { document: {
    getElementById: key => ids[key], createElement: element, createDocumentFragment: element
  } });
  const pick = key => {
    const target = ids.postDays.children.find(item => item.dataset.date === key);
    assert.ok(target, key);
    ids.postDays.click({ target });
  };
  return { ...ids, pick, range:() => [ids.postStart.value, ids.postEnd.value] };
}

test("one Choose Dates calendar stays open from the first click through a year boundary", () => {
  assert.doesNotMatch(html.match(/<form id="postForm"[^]*?<\/form>/)[0], /type="date"/);
  const p = picker();
  p.chooseDates.click();
  p.pick("2026-12-31");
  assert.equal(p.postCalendar.open, true);
  assert.deepEqual(p.range(), ["2026-12-30","2026-12-30"]);
  p.postNextMonth.click();
  assert.equal(p.postMonth.textContent, "January 2027");
  p.pick("2027-01-02");
  assert.equal(p.postCalendar.open, false);
  assert.deepEqual(p.range(), ["2026-12-31","2027-01-02"]);
  assert.match(p.postDates.textContent, /Dec 31.*Jan 2/);
});

test("same-day selection, cancellation, reverse dates and leap-day keyboard navigation", () => {
  const p = picker("2028-02-28");
  p.chooseDates.click();
  p.pick("2028-02-29");
  p.pick("2028-02-29");
  assert.deepEqual(p.range(), ["2028-02-29","2028-02-29"]);
  p.chooseDates.click();
  p.pick("2028-02-27");
  p.cancelDates.click();
  assert.deepEqual(p.range(), ["2028-02-29","2028-02-29"]);
  p.chooseDates.click();
  p.pick("2028-02-29");
  p.pick("2028-02-21");
  assert.deepEqual(p.range(), ["2028-02-21","2028-02-29"]);
  p.chooseDates.click();
  p.pick("2028-02-29");
  p.postDays.keydown({key:"ArrowRight",preventDefault() {}});
  assert.equal(p.postDays.querySelector().dataset.date, "2028-03-01");
  p.pick("2028-03-01");
  assert.deepEqual(p.range(), ["2028-02-29","2028-03-01"]);
});
