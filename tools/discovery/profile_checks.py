"""Derive the Admin manual-check list from the approved run, never from followers."""
from collections import defaultdict
from datetime import datetime, timedelta


def timestamp(value):
    try:
        return float(value) if str(value).isdecimal() else datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp()
    except (TypeError, ValueError, OverflowError):
        return None


def profile_checks(plan, results, rows=(), prior=None):
    approved = {name.lower() for name in plan['usernames']}
    observed, counts = {}, {}
    categories = {'not_found': 'notFound', 'not_scraped': 'notScraped', 'private_or_empty': 'privateOrEmpty',
                  'stalled': 'stalled', 'scraped': 'withPosts'}
    for row in results:
        name = row['profile'].lower().lstrip('@')
        if name not in approved or name in observed:
            raise ValueError('RUN_SUMMARY contains a duplicate or unapproved account. Verify the attached run.')
        observed[name] = categories.get(row['result'], 'failed')
        counts[name] = int(row.get('posts') or 0)
    evidence = defaultdict(dict)
    for row in rows:
        name = (row.get('scraped_username') or row.get('ownerUsername') or row.get('user', {}).get('username') or '').lower()
        if name in approved:
            post = row.get('pk') or row.get('id') or row.get('code')
            if post:
                evidence[name][str(post)] = timestamp(row.get('taken_at', row.get('timestamp')))
    groups = defaultdict(list)
    gaps = []
    depth = plan['postsPerProfile']
    boundary = datetime.fromisoformat(plan['newerThan'].replace('Z', '+00:00')) + timedelta(hours=6)
    for name in sorted(approved):
        groups[observed.get(name, 'notScraped')].append(name)
        dates = list(evidence[name].values())
        if max(counts.get(name, 0),len(dates)) < depth:
            continue
        # Missing timestamps or incomplete results cannot prove window coverage.
        if len(dates)<depth or None in dates or min(dates) > boundary.timestamp():
            gaps.append(name)
    result = dict(prior or {})
    result.update(attempted=len(approved), possibleFivePostDepthGaps=gaps,
                  lastGlobalCollectionBoundary=boundary.isoformat(), depthComparisonScope='global boundary')
    for category in set(categories.values()) | {'failed'}:
        result[category] = len(groups[category])
        if category != 'withPosts':
            result[category+'Profiles'] = groups[category]
    return result
