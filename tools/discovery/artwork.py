"""Comparison evidence for the scheduled visual review. Never writes to a listing."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse,parse_qs
import hashlib
import json
import re
from PIL import Image
from media import download


def compare_sources(snapshot, directory, metrics):
    """Put the exact current and previously offered artwork beside the new originals."""
    sources = []
    targets = {m['id'] for c in snapshot['comparisons'] for m in c['potentialMatches'] if m['kind']=='events'}
    for event in snapshot['events']:
        if event['eventId'] in targets:
            sources.append(dict(eventId=event['eventId'], role='current', kind=event.get('flyerKind',''),
                                url=event['fields'].get('flyer','')))
    for item in snapshot['items']:
        fields = item['fields']
        if item['kind']=='correction' and item.get('eventId') not in targets:
            continue
        url = item.get('changes',{}).get('flyer') or fields.get('Flyer_URL')
        if url:
            sources.append(dict(eventId=item.get('eventId'), proposal=item['id'], role=item.get('decision','pending'),
                                kind=fields.get('FlyerKind',''), url=url))
        for option in json.loads(fields.get('FlyerOptions') or '[]'):
            sources.append(dict(proposal=item['id'],role='previous option',url=option['url']))
    def fetch(url):
        if not url:
            return {'status':'missing'}
        try:
            parsed=urlparse(url)
            if parsed.hostname in ('drive.google.com','lh3.googleusercontent.com','drive.usercontent.google.com'):
                match=re.search(r'/d/([\w-]+)',parsed.path)
                file_id=match[1] if match else parse_qs(parsed.query).get('id',[''])[0]
                if re.fullmatch(r'[\w-]+',file_id):
                    url='https://lh3.googleusercontent.com/d/'+file_id+'=w1600'
            path=Path(directory)/'comparison-artwork'/hashlib.sha256(url.encode()).hexdigest()
            download(url,path,6*1024*1024,metrics)
            with Image.open(path) as image:
                image.verify()
            return {'status':'available','path':str(path)}
        except Exception:
            return {'status':'unavailable'}
    urls=list(dict.fromkeys(s['url'] for s in sources))
    with ThreadPoolExecutor(max_workers=5) as workers:
        results=dict(zip(urls,workers.map(fetch,urls)))
    return [{**s,**results[s['url']]} for s in sources]


def validate_comparisons(review,snapshot):
    # Keep no-change sightings in the matching input too. A new design requires
    # a verified original and its own edition-specific correction.
    checks=review.get('artworkChecks',[])
    events={str(e['eventId']).upper():e for e in snapshot['events']}
    keys={post['key'] for post in review.get('postReviews',[])}
    completed=set()
    proposals=review.get('corrections',[])
    for check in checks:
        eid=str(check.get('eventId','')).upper()
        outcome=check.get('outcome')
        if eid not in events or check.get('key') not in keys or outcome not in (
                'same','crop','distinct','unavailable','no_flyer','ambiguous','different_event','lower_priority'):
            raise ValueError('Choose a matched EventID, reviewed post key and artwork outcome.')
        if check.get('current','') != (events[eid]['fields'].get('flyer') or ''):
            raise ValueError('The current artwork changed. Compare the new baseline for '+eid+'.')
        if outcome=='distinct':
            i=check.get('correctionIndex')
            if not isinstance(i,int) or not 0<=i<len(proposals) or str(proposals[i].get('eventId','')).upper()!=eid or not any(
                    f.get('correctionIndex')==i and f.get('verified') is True for f in review.get('flyers',[])):
                raise ValueError('A distinct design requires its own verified flyer correction for '+eid+'.')
        completed.add((check['key'],eid))
    required={(fact['key'],str(m['id']).upper()) for i,fact in enumerate(review.get('editionFacts',[]))
              for comparison in snapshot['comparisons'] if comparison.get('factKey')==len(review.get('candidates',[]))+len(proposals)+i
              for m in comparison['potentialMatches'] if m['kind']=='events'}
    for row in proposals:
        eid=str(row.get('eventId','')).upper()
        if keys and eid in events and not any(e==eid for _,e in completed):
            raise ValueError('Record the artwork comparison for '+eid+' even when the listing has a flyer.')
    if required-completed:
        raise ValueError('Compare every matched listing with its new post. Missing checks '+str(sorted(required-completed)))
    return len(checks)
