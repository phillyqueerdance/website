"""Read Val's public venue schedule without a paid scraper."""
import argparse
import json
import re
import urllib.parse
import urllib.request


_METER = None

def meter(requests=0, size=0):
    if _METER is not None:
        _METER['venueRequests'] = _METER.get('venueRequests', 0) + requests
        _METER['venueBytes'] = _METER.get('venueBytes', 0) + size

def fetch(url, headers=None):
    request = urllib.request.Request(url, headers={"User-Agent": "QDP event discovery (public schedules)", **(headers or {})})
    meter(requests=1)
    with urllib.request.urlopen(request, timeout=25) as response:
        raw = response.read(5 * 1024 * 1024 + 1)
    meter(size=len(raw))
    if len(raw) > 5 * 1024 * 1024:
        raise ValueError("Public schedule exceeded the retrieval limit; review coverage is incomplete.")
    return raw.decode("utf-8")


def vals():
    url = "https://valslesbianbar.com/events"
    page = fetch(url)
    asset = re.search(r'src=["\'](/assets/index-[^"\']+\.js)["\']', page)
    if not asset:
        raise ValueError("The public calendar app asset was not found.")
    source = fetch(urllib.parse.urljoin(url, asset[1]))
    origin = re.search(r'VITE_SUPABASE_URL:["\'](https://[^"\']+)["\']', source)
    key = re.search(r'VITE_SUPABASE_ANON_KEY:["\']([^"\']+)["\']', source)
    if not origin or not key:
        raise ValueError("The published calendar data route changed; use the public venue page.")
    # The exact published-document query used by the public venue app. No staff/draft data.
    endpoint = origin[1] + "/rest/v1/vals_site_documents?select=content,revision&id=eq.published"
    documents = json.loads(fetch(endpoint, {"apikey": key[1], "Accept": "application/json"}))
    if len(documents) != 1 or "content" not in documents[0]:
        raise ValueError("The published calendar document is unavailable.")
    content = documents[0]["content"]
    events = content.get("events")
    if not isinstance(events, list):
        raise ValueError("The public calendar schema changed.")
    return {"venue": "Val's", "source": url, "status": "collected", "events": events,
            "note": "Raw public schedule entries require edition-specific lineup, flyer and QDP comparison review."}


VENUE_SOURCES = {'vals': ("Val's", vals)}


def collect_all(stats=None):
    global _METER
    _METER = stats
    try:
        return {'venues': [{'key': key, **collect(name, adapter)} for key, (name, adapter) in VENUE_SOURCES.items()]}
    finally:
        _METER = None

def collect(name, adapter):
    try:
        return adapter()
    except Exception as error:
        return {"venue": name, "status": "incomplete", "error": str(error)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    result = collect_all()
    with open(args.output, "w") as stream:
        json.dump(result, stream, ensure_ascii=False, indent=2)
    print(json.dumps([{key: row[key] for key in ["venue", "status"]} for row in result['venues']]))
