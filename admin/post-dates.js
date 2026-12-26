(() => {
  "use strict";
  const byId = id => document.getElementById(id);
  const dialog = byId("postCalendar"), days = byId("postDays");
  const start = byId("postStart"), end = byId("postEnd");
  const today = start.value;
  // Calendar keys describe Philadelphia dates. Do date arithmetic in UTC to
  // keep both the weekday and the selection independent of device time zone.
  const date = key => new Date(key + "T00:00:00Z");
  const keyOf = value => value.toISOString().slice(0, 10);
  const format = options => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options });
  const range = format({ month: "short", day: "numeric", year: "numeric" });
  const monthName = format({ month: "long", year: "numeric" });
  const label = format({ dateStyle: "full" });
  let first, cursor;

  function updateSummary() {
    byId("postDates").textContent = range.formatRange(date(start.value), date(end.value));
  }

  function render() {
    const month = date(cursor);
    month.setUTCDate(1);
    byId("postMonth").textContent = monthName.format(month);
    byId("postDatePrompt").textContent = first
      ? "Choose last date · From " + range.format(date(first))
      : "Choose first date";
    const fragment = document.createDocumentFragment();
    const day = new Date(month);
    const from = first || start.value, to = first || end.value;
    while (day.getUTCMonth() === month.getUTCMonth()) {
      const key = keyOf(day);
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = day.getUTCDate();
      button.dataset.date = key;
      button.tabIndex = key === cursor ? 0 : -1;
      button.setAttribute("aria-label", label.format(day));
      button.setAttribute("aria-pressed", String(key >= from && key <= to));
      if (key === today) button.setAttribute("aria-current", "date");
      if (key === from || key === to) button.classList.add("range-end");
      if (day.getUTCDate() === 1) button.style.gridColumnStart = String(day.getUTCDay() + 1);
      fragment.append(button);
      day.setUTCDate(day.getUTCDate() + 1);
    }
    days.replaceChildren(fragment);
  }

  function focusDay() {
    days.querySelector('[tabindex="0"]').focus();
  }

  byId("chooseDates").addEventListener("click", () => {
    first = "";
    cursor = start.value;
    render();
    dialog.showModal();
    focusDay();
  });
  byId("cancelDates").addEventListener("click", () => dialog.close());
  function moveMonth(delta) {
    const next = date(cursor);
    next.setUTCMonth(next.getUTCMonth() + delta, 1);
    cursor = keyOf(next);
    render();
  }
  byId("postPrevMonth").addEventListener("click", () => moveMonth(-1));
  byId("postNextMonth").addEventListener("click", () => moveMonth(1));
  days.addEventListener("keydown", event => {
    const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    if (!delta) return;
    event.preventDefault();
    const next = date(cursor);
    next.setUTCDate(next.getUTCDate() + delta);
    cursor = keyOf(next);
    render();
    focusDay();
  });
  days.addEventListener("click", event => {
    const key = event.target.dataset.date;
    if (!key) return;
    if (!first) {
      first = cursor = key;
      render();
      focusDay();
      return;
    }
    [start.value, end.value] = [first, key].sort();
    updateSummary();
    dialog.close();
  });
  updateSummary();
})();
