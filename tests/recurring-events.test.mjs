import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {sqliteD1} from './helpers/d1-sqlite.mjs';
import {stage,saveItem,listItems,applyExclusions} from '../functions/discovery-store.js';
import {pipelinePayload} from '../tools/discovery/pipeline-payload.mjs';
import {flyerRecoveryAction} from '../functions/discovery-flyer-recovery.js';

const code=fs.readFileSync(new URL('../apps-script/RecurringEvents.gs',import.meta.url),'utf8');
const at=(day,time='21:00')=>new Date(day+'T'+time+':00-05:00');
const dayOf=v=>new Date(+new Date(v)-5*3600000).toISOString().slice(0,10);
const plus=(d,n)=>new Date(+at(d,'10:00')+86400000*n).toISOString().slice(0,10);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const plain=v=>JSON.parse(JSON.stringify(v));
function simulated(){
  const props={},calls=[],events=new Map(),push=(...args)=>calls.push(args);
  const context=vm.createContext({
    CONFIG:{CALENDAR_ID:'test'},FLAGS:{PUSH_ENABLED:true},QVI:{TZ:'America/New_York'},
    Calendar:{Events:{get:(cal,id)=>events.get(id),instances:()=>({items:[...events.values()].filter(e=>e.recurringEventId)}),
      list:()=>({items:[]}),patch:(body,cal,id)=>{push('patch',id,body);return {id,...body};},
      remove:(cal,id)=>push('remove',id)}},
    PropertiesService:{getScriptProperties:()=>({getProperties:()=>({...props}),getProperty:k=>props[k],setProperty:(k,v)=>{props[k]=v;}})},
    Utilities:{newBlob:text=>({getBytes:()=>Buffer.from(text)}),formatDate:dayOf},
    SpreadsheetApp:{flush(){}},qviDate_:v=>v,qviAddDays_:plus,qviWall_:at,qviParts_:v=>({date:dayOf(v),time:'21:00'}),
    qviS_:v=>String(v??'').trim(),qviSafeCell_:v=>v,qviHash_:hash,qdpAdminRevision_:hash,
    qviYes_:v=>v==='Yes',qdpAdminProfileDriveId_:()=>'',sheetValuesEqual_:(a,b)=>a===b,
    stripIdentityEmojis_:v=>v,normalizeKey_:v=>v.toLowerCase(),eventIdForApi_:v=>v,
    qviRead_:(row,col,k)=>row[col[k]],archiveEventRows_:v=>push('archive',v),
    pullCalendarToSheet_Full:()=>push('pull'),qdpLivePublish:()=>push('publish'),qdpArchivePublish:()=>push('archive-publish'),
    Logger:{log:()=>{}}
  });
  vm.runInContext(code+"\nqrsToday_=()=> '2099-01-01';",context);
  const headers=['EventID','StartDate','CalendarEventId','Title (internal)','Flyer_URL','RawFlyerURL','Lineup_Raw','Publish_To_Web','Event_URL',...vm.runInContext('QRS_COLS_',context)];
  const rows=['2099-01-02','2099-01-09','2099-01-16'].map((day,i)=>{
    const row=Array(headers.length).fill('');
    for(const [k,v] of Object.entries({EventID:'E'+i,StartDate:day,CalendarEventId:'instance'+i,SeriesID:'master',
      SeriesOriginalStart:at(day).toISOString(),'Title (internal)':'Night',Publish_To_Web:'Yes'}))row[headers.indexOf(k)]=v;
    events.set('instance'+i,{id:'instance'+i,recurringEventId:'master',etag:'e'+i,start:{dateTime:at(day).toISOString()},originalStartTime:{dateTime:at(day).toISOString()}});
    return row;
  });
  events.set('master',{id:'master',etag:'parent',recurrence:['RRULE:FREQ=WEEKLY'],start:{dateTime:at('2099-01-02').toISOString(),timeZone:'America/New_York'}});
  const table={headers,rows,col:{calId:2},sheet:{getRange:()=>({getValues:()=>rows.map(r=>r.slice()),getFormulas:()=>rows.map(r=>r.map(()=>''))})}};
  context.qviEventTable_=()=>table;
  context.writeChangedCellsByColumn_=(_,changes)=>{for(const [n,row] of changes)rows[n-2]=row;};
  context.qrsSave_({...context.qrsNew_('master','Night','2099-01-02'),rule:'weekly',publish:true});
  return {g:context,t:table,rows,h:headers,calls,events,props};
}

test('weekly, alternating, ordinal, last, monthly date and custom recurrence previews',()=>{
  const {g}=simulated(),dates=(rule,first,last,p={})=>plain(g.qrsDates_(first,{rule,...p},last));
  assert.deepEqual(dates('weekly','2027-01-01','2027-01-31',{skip:['2027-01-08'],dates:['2027-01-09'],end:'count',count:3}),['2027-01-01','2027-01-09','2027-01-15']);
  assert.deepEqual(dates('fortnight','2027-01-01','2027-01-31'),['2027-01-01','2027-01-15','2027-01-29']);
  assert.deepEqual(dates('nth','2027-02-20','2027-04-30'),['2027-02-20','2027-03-20','2027-04-17']);
  assert.deepEqual(dates('last','2027-02-27','2027-04-30'),['2027-02-27','2027-03-27','2027-04-24']);
  assert.deepEqual(dates('day','2027-01-31','2027-04-30'),['2027-01-31','2027-03-31']);
  assert.deepEqual(dates('custom','2027-02-20','2027-07-31',{dates:['2027-06-26']}),['2027-02-20','2027-06-26']);
  assert.throws(()=>g.qrsPlan_({rule:'last'},'2027-02-20','ET','21:00'),/last such/);
  assert.throws(()=>g.qrsPlan_({rule:'custom',dates:['2027-02-20']},'2027-02-20','ET','21:00'),/unique/);
});
test('open series has no expiry and the first occurrence keeps its own ID, flyer and guest',()=>{
  const {g,rows,h,events}=simulated(),row=rows[0];row[4]='https://example.org/event';row[6]='Guest';
  const body={id:'master',summary:'Night',description:'Guest only',start:events.get('master').start};
  const draft={title:'Night',startDate:'2099-01-02',startTime:'21:00',start:at('2099-01-02'),end:at('2099-01-03','02:00'),timezone:'America/New_York'};
  const entry=g.qrsStart_(h,row,draft,body,{rule:'weekly',end:'open'},true);
  assert.equal(body.description,'');assert.deepEqual(plain(body.recurrence),['RRULE:FREQ=WEEKLY']);
  assert.equal(entry.s.copy.Lineup_Raw,undefined);
  assert.equal(g.qrsFirst_(body,entry,row,h).id,'instance0');assert.equal(row[h.indexOf('FlyerScope')],'This occurrence');
  assert.equal(row[6],'Guest');
});
test('existing Calendar series get reminders and new dates inherit safely past the due date',()=>{
  const {g,h,rows,events}=simulated(),s=g.qrsRead_('master');
  assert.equal(s.due,'2099-02-26');
  assert.equal(g.qrsDue_(s,'2099-02-18').reminder,'');
  assert.match(g.qrsDue_(s,'2099-02-19').reminder,/soon/);
  assert.match(g.qrsDue_(s,'2099-02-27').reminder,/Overdue/);
  s.due='2098-12-01';g.qrsSetArt_(s,'2098-11-01','https://example.org/shared');g.qrsSave_(s);
  const ctx=g.qrsContext_(h,rows),row=Array(h.length).fill('');
  g.qrsOnPull_(ctx,events.get('instance1'),row,true,'2099-01-09');
  assert.equal(row[4],'https://example.org/shared');assert.equal(row[7],'Yes');assert.equal(row[h.indexOf('SeriesID')],'master');
  for(const scope of ['No flyer','This occurrence']){
    row[h.indexOf('FlyerScope')]=scope;row[4]=scope==='No flyer'?'':'https://example.org/guest';
    g.qrsOnPull_(ctx,events.get('instance1'),row,false,'2099-01-09');
    assert.equal(row[4],scope==='No flyer'?'':'https://example.org/guest');
  }
});
test('series flyer replaces inherited art, preserving other custom art and no-flyer dates',()=>{
  const {g,t,rows,h}=simulated();
  rows[0][4]='https://example.org/default';rows[1][4]='https://example.org/custom';
  rows[2][h.indexOf('FlyerScope')]='No flyer';
  const input={mode:'series',eventId:'E0'},proposal=g.qrsChanges_(input,t);
  assert.deepEqual(plain(proposal.affected),['2099-01-02']);
  g.qrsChanges_({...input,confirm:proposal.signature},t);
  assert.equal(rows[1][4],'https://example.org/custom');assert.equal(rows[2][4],'');
  assert.equal(g.qrsDefault_(g.qrsRead_('master'),'2099-04-01'),rows[0][4]);
});
test('renew only touches the reminder, cancelling a date targets only its instance',()=>{
  const {g,t,calls}=simulated();
  for(const mode of ['renew','cancel']){
    const input={mode,eventId:'E1'},p=g.qrsChanges_(input,t);
    assert.deepEqual(calls,[]);g.qrsChanges_({...input,confirm:p.signature},t);
    if(mode==='renew')assert.deepEqual(calls,[]);
  }
  assert.deepEqual(calls[0],['remove','instance1']);assert.equal(calls[1][1][0].rowN,3);
});
test('end is inclusive, preserves history, protects stale previews, trims Calendar and archives later rows',()=>{
  const {g,t,calls,events}=simulated(),input={mode:'end',eventId:'E1',date:'2099-01-09'};
  const p=g.qrsChanges_(input,t);assert.deepEqual(plain(p.affected),['2099-01-16']);assert.equal(calls.length,0);
  events.get('master').etag='changed';
  assert.throws(()=>g.qrsChanges_({...input,confirm:p.signature},t),/changed/);assert.equal(calls.length,0);
  g.qrsChanges_({...input,confirm:g.qrsChanges_(input,t).signature},t);
  assert.equal(calls[0][1],'master');assert.match(calls[0][2].recurrence[0],/UNTIL=20990110T045959Z/);
  assert.equal(calls[1][1][0].rowN,4);assert.deepEqual(calls.map(a=>a[0]),['patch','archive','pull','publish','archive-publish']);
});
test('same artwork on a changed source stays dismissed, second design and factual corrections stay eligible',async()=>{
  const db=sqliteD1(),date='2099-01-02',eventId='QDP-X',event={eventId,title:'Event',fields:{flyer:'https://example.org/schedule'},flyerKind:'schedule'};
  const submit=async(visualId,source_url)=>{
    const review={corrections:[{date,title:'Event',eventId,source_url}],flyers:[{correctionIndex:0,verified:true,visualId}]};
    const {items}=await pipelinePayload(review,{events:[event],items:[]});
    items[0].changes.flyer='https://example.org/'+visualId;
    const {ids:[id]}=await stage(db,items);return id;
  };
  const first=await submit('one','https://instagram.com/p/A'),second=await submit('two','https://instagram.com/p/A');
  const v=(await listItems(db)).items.find(i=>i.id===first);
  await saveItem(db,{id:first,version:v.version,decision:'EXCLUDE',fields:{ArtworkDecision:'keep'}});
  assert.equal((await listItems(db)).items.length,2);
  await applyExclusions(db);
  assert.equal(await submit('one','https://instagram.com/p/B'),first);
  assert.deepEqual((await listItems(db)).items.map(x=>x.id),[second]);
  assert.equal(db._sql.prepare('SELECT count(*) n FROM discovery_decisions').get().n,1);
});
test('a later party flyer on a pending lead becomes a choice, schedule stays eligible for free recovery',async()=>{
  const db=sqliteD1(),f={'Title (internal)':'Night',StartDate:'2099-01-02',Flyer_URL:'https://example.org/schedule',FlyerKind:'schedule',Instagram_URL:'https://www.instagram.com/p/TestXYZ/'};
  await stage(db,[{fields:f}]);
  const job=await flyerRecoveryAction(db,'flyer-retries.claim',{runId:'unit',limit:10});assert.equal(job.jobs.length,1);
  await stage(db,[{fields:{...f,FlyerKind:'event',Flyer_URL:'https://example.org/new',FlyerDesign:'new'}}]);
  const row=(await listItems(db)).items[0];assert.equal(row.fields.Flyer_URL,f.Flyer_URL);
  assert.equal(JSON.parse(row.fields.FlyerOptions)[0].url,'https://example.org/new');
});
test('recurring candidates require evidence, support blank guest lists and flag possible duplicates',async()=>{
  const candidate={title:'Night',location:'Club',date:'2099-01-02',seriesPlan:{rule:'weekly'}};
  await assert.rejects(pipelinePayload({candidates:[candidate]},{}),/confirmed recurring/);
  candidate.seriesEvidence='Promoter confirms Fridays 9–2';
  const {items}=await pipelinePayload({candidates:[candidate]},{comparisons:[{factKey:0,potentialMatches:[{id:'QDP-A',reason:'overlapping performer'}]}]});
  assert.equal(items[0].fields.Lineup_Raw,'');assert.match(items[0].fields.MatchWarning,/QDP-A/);
  assert.equal(JSON.parse(items[0].fields.SeriesPlan).rule,'weekly');
});
test('one correction can contain the facts and every verified design without staging rejected artwork again',async()=>{
  const db=sqliteD1(),eventId='SAME',date='2099-04-30';
  const review={corrections:[{eventId,date,title:'Same night',source_url:'https://www.instagram.com/p/Same/',changes:{description:'Host added'}}],
    flyers:['first','second'].map(visualId=>({visualId,verified:true,kind:'event',correctionIndex:0}))};
  const snapshot={events:[{eventId,fields:{flyer:'https://example.org/current'}}],items:[]};
  const {items}=await pipelinePayload(review,snapshot);
  const designs=items.filter(i=>i.fields.FlyerDesign);
  assert.equal(designs.length,2);
  for(const i of designs)i.changes.flyer=i.fields.Flyer_URL='https://example.org/'+i.fields.FlyerDesign;
  await stage(db,items);
  const page=await listItems(db,{groupCorrections:true});
  assert.equal(page.total,1);assert.equal(page.items[0].changes.description,'Host added');
  assert.equal(page.items[0].flyerChoices.length,2);
  snapshot.items=[{id:designs[0].discovery.id,decision:'EXCLUDE'}];
  const retry=await pipelinePayload(review,snapshot);
  assert.deepEqual(retry.items.filter(i=>i.fields.FlyerDesign).map(i=>i.fields.FlyerDesign),['second']);
  assert.equal(retry.items.filter(i=>i.changes.description==='Host added').length,1);
});
test('a pending event keeps the original flyer available after changing designs and later collection',async()=>{
  const db=sqliteD1(),date='2099-01-02',fields={'Title (internal)':'Test event',StartDate:date,Flyer_URL:'https://example.org/first',
    FlyerKind:'event',FlyerDesign:'A',FlyerOptions:JSON.stringify([{id:'B',url:'https://example.org/second',kind:'series'}])};
  const {ids:[id]}=await stage(db,[{fields}]);
  await saveItem(db,{id,version:1,decision:'WAIT',fields:{Flyer_URL:'https://example.org/second',FlyerKind:'series',FlyerDesign:'B'}});
  const view=async()=> (await listItems(db,{groupCorrections:true})).items[0];
  assert.ok(JSON.parse((await view()).fields.FlyerOptions).some(o=>o.id==='A'));
  await stage(db,[{fields:{...fields,FlyerDesign:'C',Flyer_URL:'https://example.org/third'}}]);
  const updated=await view();
  assert.equal(updated.fields.FlyerDesign,'B');
  assert.deepEqual(JSON.parse(updated.fields.FlyerOptions).map(x=>x.id).sort(),['A','B','C']);
});

test('a raw schedule stays selectable after a saved flyer is chosen and the card reloads',async()=>{
  const db=sqliteD1(),raw='https://example.org/calendar',poster='https://drive.google.com/uc?id=poster';
  const fields={'Title (internal)':'Test event',StartDate:'2099-01-02',RawFlyerURL:raw,
    FlyerKind:'schedule',FlyerOptions:JSON.stringify([{id:'poster',url:poster,kind:'event'}])};
  const {ids:[id]}=await stage(db,[{fields}]);
  await saveItem(db,{id,version:1,decision:'WAIT',fields:{Flyer_URL:poster,RawFlyerURL:'',FlyerKind:'event',FlyerDesign:'poster'}});
  const [row]=(await listItems(db)).items;
  const choice=JSON.parse(row.fields.FlyerOptions).find(o=>o.url===raw);
  assert.equal(choice?.kind,'schedule');
  assert.equal(choice.saved,false);
});

test('Google-style frequencies match Calendar rules and previews including leap years and custom weeks',()=>{
  const {g}=simulated();
  const web={window:{}};
  vm.runInNewContext(fs.readFileSync(new URL('../admin/recurring.js',import.meta.url),'utf8'),web);
  const check=(first,p,expected,rule)=>{
    const plan={...p,dates:[],skip:[],end:'count',count:expected.length};
    assert.equal(g.qrsPlan_(plan,first,'ET','21:00').recurrence[0],'RRULE:'+rule+';COUNT='+expected.length);
    assert.deepEqual(plain(g.qrsDates_(first,plan,expected.at(-1))),expected);
    assert.deepEqual(plain(web.window.QDPSeries.dates(first,plan)),expected);
  };
  check('2027-01-16',{rule:'nth'},['2027-01-16','2027-02-20','2027-03-20'],'FREQ=MONTHLY;BYDAY=3SA');
  check('2027-01-16',{rule:'nth',interval:2},['2027-01-16','2027-03-20','2027-05-15'],'FREQ=MONTHLY;BYDAY=3SA;INTERVAL=2');
  check('2027-01-01',{rule:'weekdays'},['2027-01-01','2027-01-04','2027-01-05'],'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
  check('2027-01-01',{rule:'daily'},['2027-01-01','2027-01-02'],'FREQ=DAILY');
  check('2028-02-29',{rule:'yearly'},['2028-02-29','2032-02-29','2036-02-29'],'FREQ=YEARLY');
  check('2027-01-01',{rule:'weekly',interval:2,weekdays:[5,6]},['2027-01-01','2027-01-02','2027-01-15','2027-01-16'],'FREQ=WEEKLY;INTERVAL=2;BYDAY=FR,SA;WKST=MO');
  assert.throws(()=>g.qrsPlan_({rule:'weekly',weekdays:[6]},'2027-01-01','ET','21:00'),/first/);
  assert.throws(()=>g.qrsPlan_({rule:'weekdays'},'2027-01-02','ET','21:00'),/weekday/);
  assert.throws(()=>g.qrsPlan_({rule:'daily',interval:0},'2027-01-02','ET','21:00'),/interval/);
});
