"""Regression checks for flyers that arrive after an edition is already listed."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from PIL import Image

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'tools/discovery'))
from artwork import compare_sources,validate_comparisons


class LaterArtwork(unittest.TestCase):
    def setUp(self):
        self.flyer='https://drive.google.com/uc?export=view&id=calendar'
        self.snapshot={'comparisons':[{'factKey':0,'potentialMatches':[{'kind':'events','id':'X'}]}],
                       'items':[],'events':[{'eventId':'X','flyerKind':'schedule','fields':{'flyer':self.flyer}}]}
        self.review={'editionFacts':[{'key':'ig:later'}],'postReviews':[{'key':'ig:later'}]}

    def test_listing_needs_a_comparison_even_with_unchanged_text(self):
        with self.assertRaisesRegex(ValueError,'Missing checks'):
            validate_comparisons(self.review,self.snapshot)
        self.review['artworkChecks']=[{'key':'ig:later','eventId':'X','current':self.flyer,'outcome':'crop'}]
        self.assertEqual(validate_comparisons(self.review,self.snapshot),1)
        self.snapshot['events'][0]['fields']['flyer']='https://example.org/changed'
        with self.assertRaisesRegex(ValueError,'changed'):
            validate_comparisons(self.review,self.snapshot)

    def test_distinct_requires_its_own_verified_flyer(self):
        self.snapshot['comparisons'][0]['factKey']=1
        self.review['corrections']=[{'eventId':'X'}]
        self.review['artworkChecks']=[{'key':'ig:later','eventId':'X','current':self.flyer,'outcome':'distinct','correctionIndex':0}]
        with self.assertRaisesRegex(ValueError,'distinct'):
            validate_comparisons(self.review,self.snapshot)
        self.review['flyers']=[{'correctionIndex':0,'verified':True,'visualId':'visual-01'}]
        self.assertEqual(validate_comparisons(self.review,self.snapshot),1)

    def test_current_and_declined_designs_are_visible_to_the_reviewer(self):
        self.snapshot['items']=[{'id':'C','kind':'correction','decision':'EXCLUDE','eventId':'X',
            'fields':{},'changes':{'flyer':'https://example.org/declined.jpg'}}]
        def download(url,target,limit,stats):
            target.parent.mkdir(parents=True,exist_ok=True)
            Image.new('RGB',(90,110),'purple').save(target,'JPEG')
        with tempfile.TemporaryDirectory() as directory,patch('artwork.download',side_effect=download):
            evidence=compare_sources(self.snapshot,directory,{})
            self.assertEqual([s['role'] for s in evidence],['current','EXCLUDE'])
            self.assertTrue(all(s['status']=='available' for s in evidence))
