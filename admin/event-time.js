// Only edit minutes. Keep the original timestamp for revision checks and
// untouched fields, even if an older record includes seconds.
(() => {
  const philadelphia = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });

  function minute(value) {
    const text = String(value || "").trim();
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) && Number.isFinite(Date.parse(text))) {
      const parts = Object.fromEntries(philadelphia.formatToParts(new Date(text)).map(p => [p.type, p.value]));
      return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
    }
    return text.replace(/^(?:(\d{4}-\d{2}-\d{2})[T ])?(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/,
      (_, date, hour, minutes) => (date ? date + "T" : "") + hour.padStart(2, "0") + ":" + minutes);
  }

  function set(input, value) {
    input.step = "60";
    input.value = minute(value);
  }

  globalThis.QDPEventTime = Object.freeze({ minute, set });
})();
