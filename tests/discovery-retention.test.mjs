import test from 'node:test';
import assert from 'node:assert/strict';
import {sqliteD1} from './helpers/d1-sqlite.mjs';
import {meta,setMeta} from '../functions/discovery-store.js';
import {latestProfileCheck} from '../functions/discovery-profiles.js';
import {sweepStorage,capacity,retireParts} from '../functions/discovery-retention.js';
import {syncSnapshot} from '../functions/discovery-performance.js';
import {readSnapshot} from '../functions/discovery-snapshot.js';

const age=days=>new Date(Date.now()-days*86400000).toISOString();
async function run(db,id,days,status='delivered',phase='complete',collection={}) {
  await db.prepare('INSERT INTO discovery_runs (id,day,status,updated_at) VALUES(?,?,?,?)')
    .bind(id,age(days).slice(0,10),status,age(days)).run();
  const prefix='pipeline:'+id+':',manifest={};
  for(const section of ['metrics','venues','inputs','media','review']) {
    manifest[section]={parts:[section+':1']};
    for(const i of [0,1])await setMeta(db,prefix+section+':'+i,'saved',0);
  }
  await setMeta(db,prefix+'state:0',{state:{phase,runId:id,collection,progress:{flyers:{proof:true}}},manifest},0);
  await db.prepare('UPDATE discovery_meta SET updated_at=? WHERE key LIKE ?').bind(age(days),prefix+'%').run();
}
test('cleanup expires only delivered raw work; owners, incomplete runs, receipts and compact data survive',async()=>{
  const db=sqliteD1();
  await setMeta(db,'checkpoint',{activeRun:'active'},0);
  await run(db,'old',8,'delivered_with_coverage_gaps');
  db._sql.exec("INSERT INTO discovery_meta(key,value,updated_at) VALUES('other:opaque','not JSON','2000'),('pipeline:old:media:17','unquoted legacy text','2000')");
  await run(db,'recent',6);
  await run(db,'active',10);
  await run(db,'interrupted',15,'blocked','awaiting_review');
  await run(db,'ambiguous',19,'delivered','awaiting_review');
  db._sql.exec("INSERT INTO discovery_items(id,kind,date,data,digest,created_at,updated_at,seen_at) VALUES('wait','event','2099-01-01','{}','x','2020','2020','2020'); INSERT INTO discovery_posts VALUES('screened','{}','2020')");
  await setMeta(db,'pipeline:old:inputs:1-extra','not a chunk',0);
  await setMeta(db,'pipeline:old:media:5','new generation',0);
  const result=await sweepStorage(db);
  assert.equal(result.archived,1);assert.equal(result.parts,9);
  assert.equal(db._sql.prepare("SELECT value FROM discovery_meta WHERE key='other:opaque'").get().value,'not JSON');
  const root=await meta(db,'pipeline:old:state:0');
  assert.deepEqual(Object.keys(root.value.manifest).sort(),['metrics','venues']);
  assert.ok(root.value.state.progress.flyers.proof);
  for(const key of ['metrics:1','venues:1','inputs:1-extra','media:5'])assert.ok(await meta(db,'pipeline:old:'+key));
  for(const id of ['recent','active','interrupted','ambiguous']){
    for(const suffix of ['inputs:0','media:1','review:1'])assert.ok(await meta(db,'pipeline:'+id+':'+suffix));
  }
  assert.equal((await sweepStorage(db)).parts,0);
  assert.equal(db._sql.prepare('SELECT decision FROM discovery_items').get().decision,'WAIT');
  assert.equal(db._sql.prepare('SELECT id FROM discovery_posts').get().id,'screened');
});
test('retirement restarts the clock; batches drain a backlog without an Admin visit',async()=>{
  const db=sqliteD1();await setMeta(db,'checkpoint',{},0);await run(db,'archive',12);
  for(let i=2;i<205;i++)await setMeta(db,'pipeline:archive:metrics:'+i,'data',0);
  db._sql.exec("UPDATE discovery_meta SET updated_at='2020-01-01' WHERE key LIKE 'pipeline:archive:metrics:%'");
  await retireParts(db,{manifest:{metrics:{parts:['metrics:0']}}},{manifest:{}},'pipeline:archive:');
  assert.ok((await sweepStorage(db)).more);assert.ok((await sweepStorage(db)).more);
  assert.equal((await sweepStorage(db)).more,false);
  assert.ok(await meta(db,'pipeline:archive:metrics:0'));assert.ok(await meta(db,'pipeline:archive:metrics:1'));
  assert.equal(await meta(db,'pipeline:archive:metrics:2'),null);
});
test('snapshot rotation protects current, recently retired, and re-used pages; corrupt heads stop cleanup',async()=>{
  const db=sqliteD1(),snapshot=events=>async()=>({inboxVersion:1,events,references:{venues:[]}});
  await syncSnapshot(db,snapshot([{eventId:'A'}]));
  const old=(await readSnapshot(db)).value;
  await setMeta(db,'image:unfinished:test',{},0);
  db._sql.exec("UPDATE discovery_meta SET updated_at='2020-01-01'");
  await syncSnapshot(db,snapshot([{eventId:'B'}]));
  const current=(await readSnapshot(db)).value;
  const result=await sweepStorage(db);assert.equal(result.fragments,1);assert.equal(result.snapshots,0);
  db._sql.exec("UPDATE discovery_meta SET updated_at='2020-01-01'");
  assert.equal((await sweepStorage(db)).snapshots,2);
  assert.equal(await meta(db,old.index[0].key),null);
  for(const key of [current.index[0].key,...current.indexParts,'snapshot:references:'+current.referencesHash])assert.ok(await meta(db,key));
  await db.prepare('DELETE FROM discovery_meta WHERE key=?').bind(current.indexParts[0]).run();
  await assert.rejects(sweepStorage(db),/cleanup failed/);
  assert.equal((await meta(db,'discovery-storage')).value.level,'failed');
});
test('storage thresholds and latest actor results are independent of run bookkeeping',async()=>{
  assert.deepEqual([null,349999999,350000000,425000000].map(n=>capacity(n).level),['unknown','ok','warning','critical']);
  const db=sqliteD1();
  await run(db,'old',8,'delivered','complete',{actorRunId:'x',finishedAt:age(8),profileCoverage:{notFoundProfiles:['old']}});
  await run(db,'latest',2,'blocked','awaiting_review',{actorRunId:'y',finishedAt:age(2),
    profileCoverage:{notFoundProfiles:['@DJ.One','DJ.one','../path','bad?test'],stalledProfiles:['dj_two'],privateOrEmptyProfiles:['maybe'],possibleFivePostDepthGaps:['five']}});
  await run(db,'new',0,'reserved','new');
  const checks=await latestProfileCheck(db);
  assert.deepEqual(checks.inaccessible,['dj.one','dj_two']);assert.deepEqual(checks.privateOrEmpty,['maybe']);
  assert.deepEqual(checks.possibleGaps,['five']);
});
