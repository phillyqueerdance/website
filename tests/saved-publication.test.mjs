import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const src=process.env.QDP_PUBLIC_DATA_SOURCE && readFileSync(process.env.QDP_PUBLIC_DATA_SOURCE,'utf8');
const check=(name,fn)=>test(name,{skip:!src&&'Set QDP_PUBLIC_DATA_SOURCE to the supplied publisher'},fn);
function setup(){
  const props=new Map([['QDP_ARCHIVE_ADMIN_DIRTY_V1','{"revision":"saved"}']]);
  const c=vm.createContext({Date,Map,Set,Intl,console,trim:v=>String(v||''),Logger:{log(){}},ScriptApp:{getScriptId:()=>'fixture'},
    PropertiesService:{getScriptProperties:()=>({getProperty:k=>props.get(k),setProperty:(k,v)=>props.set(k,v)})},
    ContentService:{MimeType:{JSON:'json'},createTextOutput:content=>({setMimeType(){return this;},getContent:()=>content})}});
  vm.runInContext(src,c);return {c,props};
}
check('both archive entry points include saved sheet edits and keep their own run receipts',()=>{
  const {c,props}=setup();let reads=0;
  c.qdpArchivePublish_=force=>{assert.equal(force,false);reads++;return {unchanged:reads>1};};
  assert.equal(c.qdpPublicArchiveHeld_(),false);
  assert.equal(c.qdpArchivePublish().unchanged,false);
  assert.equal(c.qdpArchiveAutoRefresh({triggerUid:'timer'}).unchanged,true);
  assert.equal(JSON.parse(props.get('QDP_ARCHIVE_LAST_AUTOMATIC_RUN')).outcome,'unchanged');
  assert.equal(JSON.parse(props.get('QDP_ARCHIVE_LAST_MANUAL_RUN')).outcome,'published');
});
check('the public fallback returns approved saved rows through the ordinary publisher',()=>{
  const {c}=setup();c.qdpPublicEvents_=()=>[{eventId:'NEW'}];
  assert.deepEqual(JSON.parse(c.doGet({parameter:{resource:'events'}}).getContent()).events,[{eventId:'NEW'}]);
});
check('separate wall dates and clocks, including midnight and overnight ends, publish in the event timezone',()=>{
  const {c}=setup(),f=(a,b)=>c.qdpPublicDateTime_(a,b,'America/New_York','America/New_York');
  assert.equal(f(new Date('2026-12-19T05:00:00Z'),'22:00'),'2026-12-19T22:00:00-05:00');
  assert.equal(f('2026-12-20',0),'2026-12-20T00:00:00-05:00');
  assert.equal(f('12/20/2026','02:30'),'2026-12-20T02:30:00-05:00');
  assert.equal(f((Date.UTC(2026,11,19)-Date.UTC(1899,11,30))/86400000,22/24),'2026-12-19T22:00:00-05:00');
  assert.equal(c.qdpPublicDateTime_('2026-12-19','22:00','America/Chicago'),'2026-12-19T22:00:00-06:00');
  assert.throws(()=>f('2026-03-08','02:30'),/does not exist/);
  assert.equal(f('2026-11-01','01:30'),'2026-11-01T01:30:00-04:00');
  for(const offset of ['-04:00','-05:00']){const dt=new Date('2026-11-01T01:30:00'+offset);assert.equal(f(dt,dt),'2026-11-01T01:30:00'+offset);}
});
