import test from 'node:test';
import assert from 'node:assert/strict';
import {sqliteD1} from './helpers/d1-sqlite.mjs';
import {stage,saveItem,listItems} from '../functions/discovery-store.js';
import {matchFacts,syncSnapshot} from '../functions/discovery-performance.js';

const original = {kind:'event',fields:{'Title (internal)':'June edition',StartDate:'2099-06-12',Location:'Room',Flyer_URL:'',Lineup_Raw:'TBA',Description:'Organizer text'}};
test('an untouched decision accepts later evidence and genuine edits, including a clear, survive',async()=>{
  const db=sqliteD1(),{ids:[id]}=await stage(db,[original]);
  const first=(await listItems(db)).items[0];
  // Also cover an older open tab that sends a full form without a patch marker.
  await saveItem(db,{...first,id,decision:'WAIT'});
  await stage(db,[{...original,fields:{...original.fields,Flyer_URL:'https://example.org/art.jpg',Lineup_Raw:'New DJ'}}]);
  const updated=(await listItems(db)).items[0];
  assert.equal(updated.fields.Lineup_Raw,'New DJ');
  assert.equal(updated.fields.Flyer_URL,'https://example.org/art.jpg');
  await saveItem(db,{id,version:updated.version,patch:true,fields:{Description:''}});
  await stage(db,[{...original,fields:{...original.fields,Description:'New organizer copy'}}]);
  assert.equal((await listItems(db)).items[0].fields.Description,'');
});
test('a reschedule changes filters, display and selection counts while interrupted imports remain reachable',async()=>{
  const db=sqliteD1(),{ids:[id]}=await stage(db,[original]);
  const saved=await saveItem(db,{id,version:1,patch:true,fields:{StartDate:'2000-01-01'},decision:'INCLUDE'});
  assert.equal(saved.item.date,'2000-01-01');
  assert.equal(saved.item.discovery.date,'2099-06-12');
  assert.equal(saved.counts.selected,0);
  assert.equal((await listItems(db)).total,0);
  await db.prepare("UPDATE discovery_items SET status='ready' WHERE id=?").bind(id).run();
  assert.equal((await listItems(db)).total,1);
});
test('comparison IDs, aliases, and Calendar coverage belong to each fact',async()=>{
  const db=sqliteD1(),alias='a'.repeat(64);
  await syncSnapshot(db,async()=>({inboxVersion:1,readAt:'2099-06-01',window:{timeMin:'2099-06-01T00:00:00-04:00',timeMax:'2099-06-20T00:00:00-04:00'},
    events:[{eventId:'ONE',sourceKey:'qdp-discovery:v1:'+alias,fields:{start:'2099-06-10T18:00:00-04:00'}}],calendar:[],intake:[],references:{}}));
  const {comparisons,matchingComplete}=await matchFacts(db,{facts:[{eventId:'ONE'},{date:'2099-07-01'},{date:'2099-06-03',aliases:[alias]},{eventId:'MISSING'}]});
  assert.deepEqual(comparisons.map(c=>c.potentialMatches.map(m=>m.id)),[['ONE'],[],['ONE'],[]]);
  assert.deepEqual(comparisons.map(c=>c.datedComparisonComplete),[true,false,true,false]);
  assert.equal(matchingComplete,false);
});
