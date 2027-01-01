import {performanceAction,PERFORMANCE_ACTIONS} from '../functions/discovery-performance.js';
import test from 'node:test';import assert from 'node:assert/strict';
import {sqliteD1} from './helpers/d1-sqlite.mjs';
import {stage,listItems,saveItem,reserveBudget,meta,setMeta,record} from '../functions/discovery-store.js';
import * as store from '../functions/discovery-store.js';
import {discoveryRequest} from '../functions/discovery-api.js';
import {candidateItem,correctionItem} from '../tools/discovery/inbox-payload.mjs';
import {reviewBlob} from '../admin/discovery-export.js';
import fs from 'node:fs';import vm from 'node:vm';
const candidate=(extra={})=>({kind:'event',fields:{'Title (internal)':'Test party',StartDate:'2099-12-19',EndDate:'2099-12-20',StartTime:'21:00',EndTime:'02:00',Location:'Test venue',Lineup_Raw:'Named artist',Description:'Original copy',Event_URL:'https://www.instagram.com/p/TestPost/',...extra}});
async function item(db,extra){const result=await stage(db,[candidate(extra)]);return (await listItems(db)).items.find(i=>i.id===result.ids[0]);}
test('new evidence preserves user edits and decisions; unchanged carry-forward is not an update',async()=>{
  const db=sqliteD1(),first=await item(db);const saved=(await saveItem(db,{id:first.id,version:first.version,fields:{Description:'My copy'},decision:'WAIT'})).item;
  await stage(db,[{...candidate(),discovery:first.discovery,runId:'another-run'}]);let read=(await listItems(db)).items[0];assert.equal(read.isUpdated,false);assert.equal(read.fields.Description,'My copy');
  await stage(db,[{...candidate({Description:'Updated source copy'}),discovery:first.discovery}]);read=(await listItems(db)).items[0];assert.equal(read.isUpdated,true);assert.equal(read.fields.Description,'My copy');assert.equal(read.decision,'WAIT');
  await assert.rejects(()=>saveItem(db,{id:first.id,version:saved.version,fields:{Description:'Stale'}}),/changed/);
});
test('owner-added correction fields persist independently of source recommendations and only selected fields apply',async()=>{
  const db=sqliteD1();const source={kind:'correction',eventId:'TEST',date:'2099-12-19',
    fields:candidate().fields,changes:{description:'Recommended copy'}};
  await stage(db,[source]);const original=(await listItems(db)).items[0];
  const saved=(await saveItem(db,{id:original.id,version:original.version,decision:'INCLUDE',
    changes:{Status:'Reviewed','Title (internal)':'Owner title'},selectedFields:['Status']})).item;
  assert.equal(saved.changes.Status,'Reviewed');assert.equal(saved.changes['Title (internal)'],'Owner title');
  assert.deepEqual(saved.selectedFields,['Status']);assert.deepEqual(saved.recommendedFields,['description']);
  await stage(db,[{...source,discovery:original.discovery}]);const read=(await listItems(db)).items[0];
  assert.equal(read.changes.Status,'Reviewed');assert.deepEqual(read.recommendedFields,['description']);
  await assert.rejects(()=>saveItem(db,{id:read.id,version:read.version,changes:{CalendarEventId:'replace'}}),/Invalid correction field/);
});
test('Exclude survives later staging; Wait restores the edition; different dates remain separate',async()=>{
  const db=sqliteD1(),first=await item(db);await saveItem(db,{id:first.id,version:first.version,decision:'EXCLUDE'});
  await stage(db,[candidate()]);assert.equal((await listItems(db)).total,1);
  await store.applyExclusions(db);assert.equal((await listItems(db)).total,0);const excluded=(await listItems(db,{view:'excluded'})).items[0];
  await saveItem(db,{id:excluded.id,version:excluded.version,decision:'WAIT'});assert.equal((await listItems(db)).total,1);
  await item(db,{StartDate:'2099-12-20',EndDate:'2099-12-21'});assert.equal((await listItems(db)).total,2);
});
test('two simultaneous saves cannot overwrite decisions or user edits',async()=>{
  const db=sqliteD1(),first=await item(db);const saved=await Promise.allSettled([
    saveItem(db,{id:first.id,version:first.version,fields:{Description:'First'},decision:'EXCLUDE'}),
    saveItem(db,{id:first.id,version:first.version,fields:{Description:'Second'},decision:'WAIT'})]);
  assert.equal(saved.filter(r=>r.status==='fulfilled').length,1);
  const row=record(await db.prepare('SELECT * FROM discovery_items WHERE id=?').bind(first.id).first());
  const decision=await db.prepare('SELECT decision FROM discovery_decisions WHERE alias=?').bind(first.id).first();assert.equal(decision.decision,row.decision);
});
test('budget reservations are atomic and unknown charges cannot be spent again',async()=>{
  const db=sqliteD1();const results=await Promise.allSettled([reserveBudget(db,{id:'one',amount:.59}),reserveBudget(db,{id:'two',amount:.59})]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  await reserveBudget(db,{id:'one',amount:.59});await assert.rejects(()=>reserveBudget(db,{id:'three',amount:.01}),/insufficient/);
  await db.prepare('UPDATE discovery_runs SET actual_usd=? WHERE id=?').bind(.05,'one').run();await reserveBudget(db,{id:'three',amount:.54});
});
test('checkpoint updates require the current version',async()=>{const db=sqliteD1();await setMeta(db,'checkpoint',{activeRun:'one'},0);await assert.rejects(()=>setMeta(db,'checkpoint',{},0),/changed/);const current=await meta(db,'checkpoint');await setMeta(db,'checkpoint',{activeRun:'two'},current.version);assert.equal((await meta(db,'checkpoint')).value.activeRun,'two');});
test('task credential cannot import, publish, save user decisions, or invoke arbitrary Google actions',async()=>{
  const db=sqliteD1();for(const action of ['import','import-options','publish','save','listings','admin.push']){const result=await discoveryRequest({env:{QDP_DISCOVERY:db,QDP_DISCOVERY_TASK_TOKEN:'test-only'},request:new Request('https://queerdancephilly.com/api/discovery',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer test-only'},body:JSON.stringify({action})})},true);assert.equal(result.status,403);}
  const invalid=await discoveryRequest({env:{QDP_DISCOVERY:db,QDP_DISCOVERY_TASK_TOKEN:'test-only'},request:new Request('https://queerdancephilly.com/api/discovery',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer invalid'},body:'{"action":"bootstrap"}'})},true);assert.equal(invalid.status,403);
});
test('task staging and lightweight state reads work without a Cloudflare account token',async()=>{
  const db=sqliteD1(),call=async(action,body={})=>discoveryRequest({env:{QDP_DISCOVERY:db,QDP_DISCOVERY_TASK_TOKEN:'scoped-token'},request:new Request('https://queerdancephilly.com/api/discovery',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer scoped-token'},body:JSON.stringify({action,...body})})},true);
  assert.equal((await (await call('stage',{items:[candidate()]})).json()).staged,1);
  assert.equal((await (await call('items')).json()).items.length,1);
  const posts=await call('posts.save',{posts:[{id:'post',source_url:'https://www.instagram.com/p/post/',caption:'Private long caption'}]});assert.equal(posts.status,200);
  const read=await (await call('posts.read')).json();assert.equal(read.posts[0].caption,undefined);
});
test('legacy candidates and corrections retain stable edition and proposal identity',async()=>{
  for(const location of ['The Ave Live','The Ave','NOTO']) assert.equal((await candidateItem({title:'Dance party',date:'2099-01-01',location})).fields.Location,location);
  const row=await candidateItem({title:'Test',date:'2099-01-01',start:'21:00',end:'02:00',nextDay:true,location:'Venue',lineup:'One'});assert.equal(row.fields.EndDate,'2099-01-02');
  const correction=await correctionItem({date:'2099-01-01',title:'Test',venue:'Venue',correction:'New poster.\nProposed lineup: Named artist',public_url:'https://queerdancephilly.com/?event=TEST-010199'});assert.equal(correction.eventId,'TEST-010199');assert.equal(correction.changes.lineup,'Named artist');
});
test('Excel export is a real ZIP with typed dates, four tabs, and literal formula-like text',async()=>{
  const blob=reviewBlob([{...candidate({'Title (internal)':'=HYPERLINK("unsafe")'}),id:'a'.repeat(64),decision:'WAIT',discovery:{id:'a'.repeat(64)},kind:'event'}],'Coverage');const text=new TextDecoder().decode(await blob.arrayBuffer());assert.ok(text.includes('New events'));assert.ok(text.includes('Corrections'));assert.ok(text.includes('Coverage'));assert.ok(text.includes('Readme'));assert.ok(text.includes('t="inlineStr"'));assert.ok(!text.includes('<f>'));assert.equal(new Uint8Array(await blob.arrayBuffer())[0],0x50);
});
test('Apps Script additions parse in the installed V8 syntax and are only reachable after Core authentication',()=>{
  const source=fs.readFileSync(new URL('../apps-script/DiscoveryInbox.gs',import.meta.url),'utf8');new vm.Script(source);
  const corePath=process.env.QDP_CORE_SOURCE;if(corePath){const core=fs.readFileSync(corePath,'utf8');new vm.Script(core);assert.ok(core.indexOf("Admin authorization failed.")<core.indexOf("'admin.discovery.snapshot'"));}
});

test('Instagram associations precede other discoveries chronologically across pagination',async()=>{
  const db=sqliteD1(),row=(title,date,url,extra={})=>candidate({'Title (internal)':title,StartDate:date,Event_URL:url,...extra});
  await stage(db,[
    {...row('IG late','2099-12-22','https://tickets.example.org/late',{Instagram_URL:'https://www.instagram.com/reel/Late/'}),sourceUrl:'https://tickets.example.org/late'},
    row('Other early','2099-12-01','https://venue.example.org/event'),
    row('IG early','2099-12-10','https://instagram.com/p/Early/'),
    row('IG undated','','https://www.instagram.com/p/Undated/'),
    row('Profile is not a post','2099-12-05','https://www.instagram.com/venue/'),
    row('Other undated','','https://venue.example.org/undated')
  ]);
  const titles=[];for(let offset=0;offset<6;offset+=2)titles.push(...(await listItems(db,{offset,limit:2})).items.map(item=>item.title));
  assert.deepEqual(titles,['IG early','IG late','IG undated','Other early','Profile is not a post','Other undated']);
});

function ownerApi(db,upstream){
  const source=fs.readFileSync(new URL('../functions/discovery-api.js',import.meta.url),'utf8').replace(/^import .*;\n/gm,'').replace('export async function discoveryRequest','async function discoveryRequest');
  const c=vm.createContext({performanceAction,PERFORMANCE_ACTIONS,...store,Response,Request,URL,TextDecoder,Uint8Array,Date,Map,Set,JSON,Object,Number,String,crypto,console,
    database:()=>db,verifyAccess:async()=>({email:'fixture'}),requestAppsScriptAdmin:upstream});vm.runInContext(source,c);
  return async(action,body={})=>{
    const response=await c.discoveryRequest({env:{},request:new Request('https://queerdancephilly.com/admin/discovery',{method:'POST',headers:{Origin:'https://queerdancephilly.com','Content-Type':'application/json'},body:JSON.stringify({action,...body})})});
    return {status:response.status,...await response.json()};
  };
}
test('phased imports preserve durable receipts, freeze prepared proposals, and publish only completed items',async()=>{
  const db=sqliteD1(),first=await item(db),saved=(await saveItem(db,{id:first.id,version:first.version,decision:'INCLUDE'})).item,calls=[];
  const call=ownerApi(db,async(env,body)=>{
    calls.push(body);
    if(body.action==='admin.discovery.publish')return{ok:'yes',publishedAt:'fixture'};
    if(body.phase==='capabilities')return{ok:'yes',importVersion:2};
    return{ok:'yes',results:body.items.map(item=>({id:item.id,eventId:'TEST-121999',sheetSaved:true,needsCalendar:body.phase==='sheet',calendarCreated:body.phase==='calendar'}))};
  });
  assert.equal((await call('import-options')).phased,true);
  const sheet=await call('import',{phase:'sheet',items:[{id:saved.id,version:saved.version}]});assert.equal(sheet.results[0].needsCalendar,true);assert.equal(sheet.results[0].version,saved.version+1);
  const prepared=(await listItems(db)).items[0];assert.equal(prepared.status,'accepted');
  await assert.rejects(()=>saveItem(db,{id:prepared.id,version:prepared.version,fields:{Description:'Cannot edit an importing row'}}),/already begun/);
  await stage(db,[{...candidate({Description:'New scan evidence'}),discovery:prepared.discovery}]);assert.deepEqual((await listItems(db)).items[0],prepared);
  assert.equal((await call('publish',{ids:[prepared.id]})).published,0);assert.equal(calls.filter(body=>body.action==='admin.discovery.publish').length,0);
  const calendar=await call('import',{phase:'calendar',items:[{id:prepared.id,version:prepared.version}]});assert.equal(calendar.results[0].needsPublish,true);assert.equal((await listItems(db)).items[0].status,'ready');
  assert.equal((await call('publish',{ids:[prepared.id]})).published,1);assert.equal((await listItems(db,{view:'imported'})).items[0].status,'imported');assert.equal(calls.filter(body=>body.action==='admin.discovery.publish').length,1);
});
test('a prepared selection resumes its Calendar phase after a failure without resubmitting its rows',async()=>{
  const db=sqliteD1(),first=await item(db),saved=(await saveItem(db,{id:first.id,version:first.version,decision:'INCLUDE'})).item;
  let fail=true;const phases=[],call=ownerApi(db,async(env,body)=>{
    phases.push(body.phase);return{ok:'yes',results:body.items.map(item=>body.phase==='sheet'?{id:item.id,sheetSaved:true,needsCalendar:true}:
      fail?{id:item.id,sheetSaved:true,error:'Calendar unavailable'}:{id:item.id,sheetSaved:true,needsCalendar:false,calendarCreated:true})};
  });
  await call('import',{phase:'sheet',items:[{id:saved.id,version:saved.version}]});let pending=(await listItems(db)).items[0];
  await call('import',{phase:'calendar',items:[{id:pending.id,version:pending.version}]});pending=(await listItems(db)).items[0];assert.equal(pending.status,'failed');assert.equal(pending.result.sheetSaved,true);
  await stage(db,[{...candidate({Description:'Later scan'}),discovery:pending.discovery}]);assert.deepEqual((await listItems(db)).items[0],pending);
  fail=false;await call('import',{phase:'calendar',items:[{id:pending.id,version:pending.version}]});assert.equal((await listItems(db)).items[0].status,'ready');assert.deepEqual(phases,['sheet','calendar','calendar']);
});
test('the selected query includes the full selection beyond one hundred entries',async()=>{
  const db=sqliteD1(),proposals=Array.from({length:101},(_,i)=>candidate({'Title (internal)':'Party '+i,Event_URL:'https://www.instagram.com/p/Unique'+i+'/'}));
  for(let offset=0;offset<proposals.length;offset+=10)await stage(db,proposals.slice(offset,offset+10));
  await db.prepare("UPDATE discovery_items SET decision='INCLUDE'").run();
  const call=ownerApi(db,async()=>{throw new Error('Selection reads must not call Google');}),selected=await call('selected');assert.equal(selected.items.length,101);
});

test('an overlapping tab and a dropped publish reply resume the same batch at the last completed phase',async()=>{
  const db=sqliteD1(), first=await item(db);
  const {ids:[second]}=await stage(db,[candidate({'Title (internal)':'Other night',StartDate:'2099-12-27'})]);
  const ids=[first.id,second];
  db._sql.prepare("UPDATE discovery_items SET status='ready',decision='INCLUDE'").run();
  const props=new Map(), counts=[0,0,0,0];
  const gas=vm.createContext({Date,Map,Set,JSON,nowISO:()=>new Date().toISOString(),qdpWithWriteLock_:work=>work(),
    PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k),setProperty:(k,v)=>props.set(k,v)})},
    qdpInboxReconcileCalendarDrafts_:()=>counts[0]++,pullCalendarToSheet_Full:()=>counts[1]++,
    qdpLivePublish:()=>counts[2]++,qdpArchivePublish:()=>counts[3]++});
  vm.runInContext(fs.readFileSync(new URL('../apps-script/DiscoveryInbox.gs',import.meta.url),'utf8'),gas);
  gas.qdpInboxReconcileCalendarDrafts_=()=>counts[0]++;
  let dropped=false,unblock,entered;
  const gate=new Promise(r=>unblock=r), started=new Promise(r=>entered=r);
  const call=ownerApi(db,async(_,body)=>{
    const receipt=gas.qdpInboxAdmin_(body);
    if(body.step===0){entered();await gate;}
    if(body.step===1 && !dropped){dropped=true;throw Error('Lost response');}
    return {ok:'yes',...receipt};
  });
  const firstReply=call('publish',{ids,stepwise:true});await started;
  assert.equal((await call('publish',{ids:[second],stepwise:true})).processing,true);
  unblock();assert.equal((await firstReply).step,1);
  assert.equal((await call('publish',{ids,stepwise:true})).status,400);
  assert.equal((await call('publish',{ids:[first.id],stepwise:true})).step,2);
  assert.equal((await call('publish',{ids,stepwise:true})).step,3);
  assert.equal((await call('publish',{ids:[second],stepwise:true})).published,2);
  assert.deepEqual(counts,[1,1,1,1]);
  assert.equal((await call('publish',{ids})).published,0);
});

const night=(changes,extra={})=>({kind:'correction',eventId:'NIGHT-1',date:'2099-12-19',
  fields:{'Title (internal)':'One night',StartDate:'2099-12-19',Instagram_URL:'https://www.instagram.com/p/SamePost/'},
  baseline:{eventId:'NIGHT-1',fields:{description:'Old copy',flyer:'https://example.org/current'}},changes,...extra});
const poster=(id,kind='event')=>{
  const url='https://drive.google.com/uc?export=view&id='+id;
  return night({flyer:url},{fields:{...night({}).fields,FlyerKind:kind,FlyerDesign:id,Flyer_URL:url},note:'Poster '+id});
};
test('one review per EventID before pagination and search, with independent old selections',async()=>{
  const db=sqliteD1(),a=poster('first'),b=poster('second','series');
  const {ids:[id]}=await stage(db,[a]);
  await saveItem(db,{id,version:1,decision:'INCLUDE',selectedFields:['flyer'],baseline:a.baseline});
  await stage(db,[night({description:'A new host'},{sourceUrl:'https://www.instagram.com/p/OtherPost/'}),b,
    night({lineup:'Separate night'},{eventId:'NIGHT-2'}),candidate()]);
  const call=ownerApi(db,()=>assert.fail('Read only'));
  const pages=await Promise.all([0,1,2].map(offset=>call('items',{offset,limit:1,groupCorrections:true})));
  assert.deepEqual(pages.map(p=>p.total),[3,3,3]);
  const combined=pages.flatMap(p=>p.items).find(x=>x.eventId==='NIGHT-1');
  assert.equal(combined.members.length,3);
  assert.deepEqual(combined.selectedFields,['flyer']);
  assert.equal(combined.decision,'INCLUDE');assert.equal(combined.changes.flyer,a.changes.flyer);
  assert.equal(combined.changes.description,'A new host');
  assert.equal(combined.flyerChoices.length,2);assert.equal(combined.sources.length,2);
  const match=await call('items',{query:'A new host',groupCorrections:true});
  assert.equal(match.total,1);assert.equal(match.items[0].flyerChoices.length,2);
  assert.equal((await listItems(db)).items.length,5,'the discovery job still sees individual sources');
  assert.equal(db._sql.prepare('SELECT count(*) n FROM discovery_items WHERE version>1').get().n,1);
});

const saveCard=(call,item,body={})=>call('save',{id:item.id,version:item.version,members:item.members,decision:item.decision,
  selectedFields:item.selectedFields,patch:true,...body});
test('one combined approval persists the chosen art, submits only checked changes and publishes once',async()=>{
  const db=sqliteD1(),a=poster('first'),b=poster('second','series'),requests=[];
  await stage(db,[a,night({description:'Host',lineup:'Original DJ'}),b]);
  const call=ownerApi(db,async(_,body)=>{
    requests.push(body);
    if(body.action==='admin.discovery.publish')return {ok:'yes',publishedAt:'done'};
    return {ok:'yes',results:body.items.map(i=>({id:i.id,prepared:true,needsCalendar:body.phase==='sheet',calendarCreated:body.phase==='calendar'}))};
  });
  const get=async()=> (await call('items',{groupCorrections:true})).items[0];
  const initial=await get(), first=await saveCard(call,initial,{changes:{flyer:b.changes.flyer,description:'Owner copy'},selectedFields:['description','flyer']});
  assert.equal(first.status,200,first.error);
  const included=await saveCard(call,first.item,{decision:'INCLUDE',baseline:a.baseline});
  assert.equal(included.status,200,included.error);
  assert.equal(included.counts.selected,1);assert.equal(included.counts.total,1);
  const saved=await get();
  assert.equal(saved.changes.flyer,b.changes.flyer);assert.equal(saved.flyerChoices.length,2);
  assert.deepEqual(saved.selectedFields,['description','flyer']);assert.equal(saved.changes.description,'Owner copy');
  const {items}=await call('selected');assert.equal(items.length,1);
  const sheet=await call('import',{items,phase:'sheet'});assert.equal(sheet.results.length,1);assert.equal(sheet.results[0].needsCalendar,true);
  assert.equal((await get()).status,'accepted');
  const calendar=await call('import',{items:(await call('selected')).items,phase:'calendar'});
  assert.equal(calendar.results[0].needsPublish,true);
  const last=requests.at(-1);
  assert.equal(last.items.length,1);
  assert.deepEqual(last.items[0].changes,{description:'Owner copy',flyer:b.changes.flyer});
  assert.equal(last.items[0].fields.Flyer_URL,b.changes.flyer);
  assert.equal(last.items[0].fields.FlyerKind,'series');
  assert.equal(last.items[0].fields.FlyerDesign,'second');
  await call('publish',{ids:[saved.id]});
  assert.equal(requests.filter(b=>b.action==='admin.discovery.publish').length,1);
  assert.equal(await get(),undefined);
  assert.equal((await call('items',{view:'imported',groupCorrections:true})).total,1);
  assert.equal((await listItems(db,{view:'imported'})).total,3);
});
test('stale grouped saves cannot overwrite an existing decision or drop a new option',async()=>{
  const db=sqliteD1(),call=ownerApi(db,()=>assert.fail('No upstream writes'));
  await stage(db,[poster('first'),night({description:'New copy'})]);
  const get=async(view='all')=>(await call('items',{groupCorrections:true,view})).items[0];
  const stale=await get();
  await stage(db,[poster('second')]);
  assert.equal((await saveCard(call,stale,{decision:'EXCLUDE'})).status,400);
  assert.equal((await get()).flyerChoices.length,2);
  const active=await get();
  const both=await Promise.all([saveCard(call,active,{decision:'WAIT'}),saveCard(call,active,{decision:'EXCLUDE'})]);
  assert.deepEqual(both.map(r=>r.status).sort(),[200,400]);
  const selected=both.find(r=>r.status===200).item;
  assert.equal((await listItems(db)).total,3);
  const dismissed=await saveCard(call,selected,{decision:'EXCLUDE'});assert.equal(dismissed.status,200);
  assert.equal((await get()).members.length,3);
  assert.equal((await call('counts')).counts.excluding,1);
  await call('selected',{applyExclusions:true});
  assert.equal(await get(),undefined);
  const hidden=await get('excluded');assert.equal(hidden.members.length,3);
  assert.equal((await saveCard(call,hidden,{decision:'WAIT'})).status,200);
  assert.equal((await get()).decision,'WAIT');
  assert.equal(db._sql.prepare("SELECT COUNT(*) n FROM discovery_decisions WHERE decision='WAIT'").get().n,3);
});
test('untouched legacy approvals use one import for approved fields, leaving new evidence pending',async()=>{
  const db=sqliteD1(),a=poster('first'),text=night({description:'New host'}),requests=[];
  await stage(db,[a,text]);
  for(const i of (await listItems(db)).items)await saveItem(db,{id:i.id,version:i.version,decision:'INCLUDE',selectedFields:Object.keys(i.changes),baseline:i.baseline});
  await stage(db,[poster('later')]);
  const call=ownerApi(db,async(_,body)=>{
    requests.push(body);
    if(body.action==='admin.discovery.publish')return {ok:'yes',publishedAt:'done'};
    return {ok:'yes',results:body.items.map(i=>({id:i.id,prepared:true,needsCalendar:body.phase==='sheet',calendarCreated:body.phase==='calendar'}))};
  });
  const {items}=await call('selected');assert.equal(items.length,1);assert.equal(items[0].related.length,1);
  const first=await call('import',{phase:'sheet',items});
  assert.equal(first.results[0].needsCalendar,true);
  const next=await call('selected');assert.equal(next.items.length,1);assert.equal(next.items[0].id,items[0].id);
  const final=await call('import',{phase:'calendar',items:next.items});
  assert.equal(final.results[0].needsPublish,true);
  assert.equal(requests[1].items.length,1);
  assert.deepEqual(requests[1].items[0].changes,{flyer:a.changes.flyer,description:'New host'});
  await call('publish',{ids:items.map(i=>i.id)});
  assert.deepEqual((await listItems(db)).items.map(i=>i.fields.FlyerDesign),['later']);
});
test('a grouped card can keep its flyer, recover from a stale listing and publish the approved text only',async()=>{
  const db=sqliteD1(),a=poster('first'),b=poster('next'),calls=[];
  await stage(db,[a,b,night({description:'New copy'}),night({description:'Alternate copy'})]);
  let stale=true;
  const call=ownerApi(db,async(_,body)=>{
    calls.push(body);
    if(body.action==='admin.discovery.publish')return {ok:'yes',publishedAt:'done'};
    return {ok:'yes',results:body.items.map(i=>body.phase==='sheet'?{id:i.id,prepared:true,needsCalendar:true}:
      stale?{id:i.id,error:'The listing changed since review.'}:{id:i.id,needsCalendar:false,calendarCreated:true,sheetSaved:true})};
  });
  const get=async()=> (await call('items',{groupCorrections:true})).items[0];
  const card=await get();
  assert.deepEqual(card.alternatives.description.sort(),['Alternate copy','New copy']);
  const chosen=await saveCard(call,card,{decision:'INCLUDE',selectedFields:['description'],changes:{description:'Alternate copy'},baseline:a.baseline});
  assert.equal(chosen.counts.selected,1);
  const run=async phase=>call('import',{phase,items:(await call('selected')).items});
  await run('sheet');const error=await run('calendar');
  assert.match(error.results[0].error,/changed/);
  const failed=await get();assert.equal(failed.members.length,4);
  stale=false;
  const updated=await saveCard(call,failed,{decision:'INCLUDE',baseline:{...a.baseline,revision:'fresh'}});
  assert.equal(updated.status,200,updated.error);
  await run('sheet');const done=await run('calendar');assert.equal(done.results[0].needsPublish,true);
  assert.deepEqual(calls.at(-1).items[0].changes,{description:'Alternate copy'});
  assert.equal(calls.at(-1).items[0].baseline.revision,'fresh');
});

test('exclude keeps page two intact through a refresh and finalizes only on Add, including exclusions alone',async()=>{
  const db=sqliteD1(),call=ownerApi(db,()=>assert.fail('No Google calls'));
  for(let i=0;i<30;i+=10)await stage(db,Array.from({length:10},(_,j)=>candidate({'Title (internal)':'Night '+(i+j),Event_URL:'https://www.instagram.com/p/night'+(i+j)+'/'})));
  const page=async(offset,view='all')=>call('items',{offset,groupCorrections:true,view});
  const original=(await page(25)).items.map(r=>r.id);
  const [a,b]= (await page(0)).items;
  const before=(await saveCard(call,a,{decision:'EXCLUDE'})).item;
  await saveCard(call,b,{decision:'EXCLUDE'});
  assert.equal((await page(0)).total,30);
  assert.deepEqual((await page(25)).items.map(r=>r.id),original);
  assert.deepEqual((await page(25,'new')).items.map(r=>r.id),original);
  assert.equal((await call('counts')).counts.excluding,2);
  await saveCard(call,before,{decision:'WAIT'});
  assert.equal((await call('selected')).items.length,0);
  assert.equal((await page(0)).total,30);
  const applied=await call('selected',{applyExclusions:true});
  assert.equal(applied.excluded,1);assert.equal(applied.items.length,0);
  assert.equal((await page(0)).total,29);assert.equal((await page(0,'excluded')).total,1);
  assert.equal((await call('selected',{applyExclusions:true})).excluded,0);
});
test('HOLD candidates, legacy records and partial field objects keep public copy and flyer evidence',async()=>{
  const db=sqliteD1(),lead=await item(db,{Description:'  ',Lineup_Raw:'TBA',Review_notes:'HOLD: details need confirmation'});
  assert.match(lead.fields.Description,/Test party/);
  assert.doesNotMatch(lead.fields.Description,/TBA|HOLD|10 PM/i);
  const c=await candidateItem({readiness:'HOLD',fields:candidate({Description:'HOLD: missing flyer',RawFlyerURL:''}).fields,description:'Bring your friends to Test party!',flyer_url:'https://example.org/schedule.jpg',flyerKind:'schedule'});
  assert.equal(c.fields.Description,'Bring your friends to Test party!');assert.equal(c.fields.RawFlyerURL,'https://example.org/schedule.jpg');
  const saved=await saveItem(db,{id:lead.id,version:lead.version,decision:'WAIT',patch:true,fields:{Description:'My description'}});
  await stage(db,[candidate({Description:'',Lineup_Raw:'TBA'})]);
  assert.equal((await listItems(db)).items[0].fields.Description,saved.item.fields.Description);
});
test('declining a flyer preserves the review and removes both image paths from the import',async()=>{
  const db=sqliteD1(),requests=[];
  const original=await item(db,{Flyer_URL:'https://drive.google.com/uc?id=abc',RawFlyerURL:'https://example.org/calendar',FlyerKind:'schedule'});
  const call=ownerApi(db,async(_,body)=>{
    requests.push(body);
    return {ok:'yes',results:body.items.map(i=>({id:i.id,sheetSaved:true,needsCalendar:true}))};
  });
  const saved=await saveCard(call,original,{decision:'INCLUDE',fields:{ArtworkDecision:'none',FlyerScope:'No flyer'}});
  assert.equal(saved.item.fields.Flyer_URL,original.fields.Flyer_URL);
  await call('import',{phase:'sheet',items:(await call('selected')).items});
  const f=requests[0].items[0].fields;
  assert.equal(f.Flyer_URL,'');assert.equal(f.RawFlyerURL,'');assert.equal(f.FlyerScope,'No flyer');
});
