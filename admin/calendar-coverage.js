(() => {
  const COVERAGE_DAYS = 28;
  const phillyDateFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const coverageDateFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric"
  });
  const coverageLabelFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric"
  });

  function phillyDateKey(value) {
    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "";
    }

    const parts = Object.fromEntries(
      phillyDateFormatter.formatToParts(date).map(({ type, value }) => [type, value])
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function calendarCoverage(events, now) {
    const calendar = window.QDPLiveCalendar;
    const date = new Date(`${calendar.dayKey(now)}T00:00:00Z`);
    const coverage = new Map();
    for (let index = 0; index < COVERAGE_DAYS; index++) {
      coverage.set(date.toISOString().slice(0, 10), []);
      date.setUTCDate(date.getUTCDate() + 1);
    }

    for (const event of events) {
      if (!event.title || /^\(DELETED ENTRY\)/i.test(event.title) || event.publishToWeb === false || event.removedFromSheet) continue;
      const listings = coverage.get(phillyDateKey(event.start));
      if (listings && calendar.isVisible(event, now.getTime())) listings.push(event);
    }
    return coverage;
  }

  function renderCalendarCoverage(coverage) {
    const dates = [...coverage.keys()];
    const firstDate = new Date(`${dates[0]}T00:00:00Z`);
    const weekdayOffset = firstDate.getUTCDay();
    const rows = document.createDocumentFragment();

    for (let index = -weekdayOffset; index < dates.length; index += 7) {
      const row = document.createElement("tr");
      for (let column = 0; column < 7; column++) {
        const cell = document.createElement("td");
        row.append(cell);

        const day = dates[index + column];
        if (!day) continue;
        const date = new Date(`${day}T00:00:00Z`);
        const listings = coverage.get(day);
        const button = document.createElement("a");
        button.className = "coverage-day";
        button.href = "/admin/?coverage=" + day + "#events";
        button.dataset.level = Math.min(listings.length, 4);
        button.setAttribute("aria-label",
          `${coverageLabelFormatter.format(date)}, ${listings.length} published ${listings.length === 1 ? "event" : "events"}`);
        const label = document.createElement("time");
        label.dateTime = day;
        label.textContent = coverageDateFormatter.format(date);
        const count = document.createElement("strong");
        count.textContent = listings.length;
        button.append(label, count);
        cell.append(button);
      }
      rows.append(row);
    }

    document.getElementById("coverageBody").replaceChildren(rows);
  }

  async function loadCoverage() {
    const status = document.getElementById("coverageStatus");
    status.textContent = "Loading calendar coverage…";
    status.hidden = false;
    try {
      const response = await fetch("/admin/post-data", { credentials: "same-origin", cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.events)) throw new Error();
      renderCalendarCoverage(calendarCoverage(data.events, new Date()));
      status.hidden = true;
    } catch {
      document.getElementById("coverageBody").replaceChildren();
      status.textContent = "Calendar coverage unavailable. Refresh Analytics to retry.";
    }
  }

  document.getElementById("analyticsRefresh").addEventListener("click", loadCoverage);
  void loadCoverage();
})();
