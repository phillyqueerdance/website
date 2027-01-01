import {performanceAction,PERFORMANCE_ACTIONS} from '../functions/discovery-performance.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../admin/discovery.js',import.meta.url),'utf8').replace(/^import .*;\n/gm,'');
const html = fs.readFileSync(new URL('../admin/discovery.html',import.meta.url),'utf8');
const workbook = fs.readFileSync(new URL('../admin/apify-workbook.js',import.meta.url),'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const candidate = (extra = {}) => ({id:'a'.repeat(64),kind:'event',title:'A night together',date:'2099-12-19',fields:{'Title (internal)':'A night together',StartDate:'2099-12-19',EndDate:'2099-12-20',StartTime:'22:00',EndTime:'02:00',Location:'A local dance floor',Description:'Current copy',Lineup_Raw:'Named DJ'},sourceUrl:'https://www.instagram.com/p/TestPost/',listingUrl:'',changes:{},selectedFields:[],decision:'WAIT',status:'pending',version:1,result:{},error:'',...extra});
const current = {eventId:'TEST-121999',title:'A night together',location:'A local dance floor',fields:{description:'Current QDP copy.',lineup:'Original DJ',start:'2099-12-20T03:00:00Z',end:'2099-12-20T07:00:00Z',flyer:''}};
const correction = (extra={}) => candidate({kind:'correction',eventId:current.eventId,listingUrl:'https://queerdancephilly.com/?event=TEST-121999',changes:{description:'Recommended new copy.',lineup:'Original DJ, New DJ'},baseline:{...current,fields:{...current.fields,description:'An older saved comparison.'}},...extra});
const gate = () => {let release;const promise=new Promise(resolve=>{release=resolve;});return {promise,release};};
function setup(records=[candidate()],options={}) {
  class Element {
    constructor(tag='div') {this.tagName=tag.toUpperCase();this.children=[];this.listeners={};this.attributes={};this.dataset={};this._text='';this._value='';this.hidden=false;this.disabled=false;this.checked=false;this.className='';this.classList={add:name=>{this.className+=' '+name;}};}
    set textContent(value){this._text=String(value);this.children=[];}
    get textContent(){return this._text+this.children.map(child=>child.textContent||'').join('');}
    get text(){return this.textContent;}
    get childElementCount(){return this.children.length;}
    set value(value){this._value=String(value);}
    get value(){return this._value;}
    get options(){return this.children;}
    get selectedIndex(){return Math.max(0,this.children.findIndex(child=>child.value===this.value));}
    append(...children){this.children.push(...children);for(const c of children)c.parentElement=this;}
    add(option){if(!this.children.length||option.selected)this.value=option.value;this.append(option);}
    prepend(child){this.children=this.children.filter(v=>v!==child);this.children.unshift(child);child.parentElement=this;}
    contains(child){return child===this||this.children.some(c=>c.contains?.(child));}
    querySelector(selector){return selector.includes('flyer')?walk(this).find(x=>x.type==='checkbox'&&x.attributes['aria-label']?.startsWith('Apply Flyer')):null;}
    replaceChildren(...children){this._text='';this.children=[...children];}
    setAttribute(name,value){this.attributes[name]=String(value);}
    addEventListener(name,listener){(this.listeners[name]||=[]).push(listener);}
    async emit(name){for(const listener of this.listeners[name]||[])await listener({preventDefault(){}});}
  }
  const elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(match=>[match[1],new Element()]));
  const view=elements.get('view');
  for(const [value,text] of [['all','All pending'],['new','New'],['updated','Updated'],['waiting','Waiting'],['failed','Failed'],['excluded','Excluded'],['imported','Imported']]){const option=new Element('option');option.value=value;option.textContent=text;view.append(option);}view.value='all';
  const state={records:structuredClone(records),listings:[structuredClone(current)],...options},requests=[],downloads=[],timers=new Map();let timerId=0;
  const fetch=async(url,request)=>{
    const body=JSON.parse(request.body);requests.push(body);
    const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
    const pending=()=>state.records.filter(item=>item.decision!=='EXCLUDE'&&item.status!=='imported');
    if(body.action==='items'){
      if(state.itemsGate)await state.itemsGate.promise;
      if(state.failItems)return reply({error:'The inbox could not be reached.'},400);
      return reply({ok:'yes',items:pending().slice(body.offset||0,(body.offset||0)+(body.limit||25)),total:pending().length});
    }
    if(body.action==='bootstrap')return reply({ok:'yes',counts:{selected:pending().filter(item=>item.decision==='INCLUDE').length},runs:[],profileCheck:state.checks,storage:state.storage,checkpoint:{value:{coverage:{captions:12,slides:24}}}});
    if(body.action==='listings'){
      if(state.listingsGate)await state.listingsGate.promise;
      if(state.failListings)return reply({error:'Google is temporarily unavailable.'},400);
      return reply({ok:'yes',events:state.listings});
    }
    if(body.action==='save'){
      if(state.saveGate)await state.saveGate.promise;
      if(state.failSave)return reply({error:'This proposal changed. Refresh before saving.'},400);
      const item=state.records.find(item=>item.id===body.id);
      if(item.version!==body.version)return reply({error:'Stale revision'},400);
      Object.assign(item,{...body,fields:{...item.fields,...body.fields},changes:{...item.changes,...body.changes},version:item.version+1});return reply({ok:'yes',item,counts:{selected:pending().filter(i=>i.decision==='INCLUDE').length}});
    }
    if(body.action==='selected')return reply({ok:'yes',items:pending().filter(item=>item.decision==='INCLUDE').map(({id,version})=>({id,version}))});
    if(body.action==='import-options')return reply({ok:'yes',phased:!state.legacyImporter,batchSize:state.legacyImporter?5:20});
    if(body.action==='import'){
      if(state.importGate)await state.importGate.promise;
      return reply({ok:'yes',results:body.items.map(item=>{
        const saved=state.records.find(row=>row.id===item.id);saved.version++;saved.status=body.phase==='sheet'?'accepted':'ready';
        return{id:item.id,eventId:'FIXTURE',version:saved.version,sheetSaved:true,needsCalendar:body.phase==='sheet',needsPublish:body.phase!=='sheet'};
      })});
    }
    if(body.action==='publish'){for(const item of state.records)if(body.ids.includes(item.id))item.status='imported';return reply({ok:'yes',published:body.ids.length});}
    return reply({error:'Unknown fixture operation'},400);
  };
  const context=vm.createContext({URL,Map,Set,Intl,Date,JSON,Number,Object,String,Array,RegExp,Response,AbortController,console,fetch,location:{origin:'https://queerdancephilly.com'},
    document:{getElementById:id=>{assert.ok(elements.has(id),'Control exists in real HTML: '+id);return elements.get(id);},createElement:tag=>new Element(tag)},
    window:{addEventListener(){}},setTimeout(fn){timers.set(++timerId,fn);return timerId;},clearTimeout(id){timers.delete(id);},downloadReview:(...args)=>downloads.push(args)});
  vm.runInContext(workbook.match(/export const REVIEW_FIELDS = \[[\s\S]*?\n\];/)[0].replace('export ',''),context);
  vm.runInContext(fs.readFileSync(new URL('../admin/event-time.js',import.meta.url),'utf8'),context);
  if(options.series){
    context.Option=class extends Element{constructor(label,value,_,active){super('option');this.textContent=label;this.value=value;this.selected=active;}};
    vm.runInContext(fs.readFileSync(new URL('../admin/recurring.js',import.meta.url),'utf8'),context);
    context.QDPSeries=context.window.QDPSeries;
  }
  vm.runInContext(source,context);
  const settle=async()=>{for(let i=0;i<80;i++)await Promise.resolve();};
  const walk=root=>root.children.flatMap(child=>[child,...walk(child)]);
  const find=predicate=>walk(elements.get('items')).filter(predicate);
  const button=label=>find(element=>element.tagName==='BUTTON'&&element.textContent===label)[0];
  const field=label=>find(element=>element.attributes['aria-label']===label)[0];
  const cardStatus=()=>find(element=>element.className==='discovery-save-status')[0];
  return {context,elements,state,requests,downloads,timers,settle,find,button,field,cardStatus,walk};
}
test('current and recommended fields load automatically in one read without saving approval',async()=>{
  const h=setup([correction(),correction({id:'b'.repeat(64),eventId:'SECOND'})]);await h.settle();
  assert.equal(h.requests.filter(request=>request.action==='listings').length,1);
  assert.equal(h.requests.filter(request=>request.action==='save').length,0);
  assert.ok(h.elements.get('items').textContent.includes('Current QDP copy.'));
  assert.equal(h.field('Proposed Description · A night together').value,'Recommended new copy.');
  assert.equal(h.state.records[0].baseline.fields.description,'An older saved comparison.');
  const media=h.find(element=>element.className==='apify-media')[0];
  assert.equal(media.children[0].textContent,'https://www.instagram.com/p/TestPost/');
  assert.match(media.children.at(-1).textContent,/QDP listing/);
  assert.equal(h.elements.get('items').hidden,false);
});
test('other correction fields expand from current values and save without promoting them to recommendations',async()=>{
  const listing={...current,fields:{...current.fields,Status:'Draft','Title (internal)':'Current title'},
    editableFields:[{key:'description',label:'Description',type:'long'},{key:'lineup',label:'Raw lineup',type:'long'},
      {key:'Status',label:'Status',type:'text'},{key:'Title (internal)',label:'Title',type:'text'}]};
  const h=setup([correction({changes:{description:'Recommended copy'},recommendedFields:['description']})],{listings:[listing]});await h.settle();
  const details=h.find(n=>n.tagName==='DETAILS'&&n.children[0]?.textContent==='Other event fields')[0];
  assert.equal(Boolean(details.open),false);
  assert.ok(h.walk(details).some(n=>n.attributes['aria-label']==='Proposed Status · A night together'));
  const input=h.field('Proposed Status · A night together');assert.equal(input.value,'Draft');
  assert.equal(h.state.records[0].changes.Status,undefined);
  input.value='Reviewed';await input.emit('input');
  const check=h.field('Apply Status · A night together');check.checked=true;await check.emit('change');await h.settle();
  await h.button('Include').emit('click');await h.settle();
  const saved=h.requests.filter(r=>r.action==='save').at(-1);
  assert.equal(h.state.records[0].changes.Status,'Reviewed');assert.deepEqual(saved.changes,{});assert.deepEqual(saved.selectedFields,['Status']);
  assert.equal(saved.baseline.fields.Status,'Draft');assert.deepEqual(h.state.records[0].recommendedFields,['description']);
});
test('a previously saved manual multiline field remains a textarea when reopening the correction',async()=>{
  const photos='https://images.example/one.jpg\nhttps://images.example/two.jpg';
  const h=setup([correction({changes:{description:'Recommended copy',PhotoURLs:photos},recommendedFields:['description']})]);await h.settle();
  const input=h.field('Proposed PhotoURLs · A night together');
  assert.equal(input.tagName,'TEXTAREA');assert.equal(input.value,photos);
});
test('Include, Wait and Exclude show immediate saving feedback, confirmed state and selection counts',async()=>{
  const hold=gate(),h=setup([candidate()],{saveGate:hold});await h.settle();
  const include=h.button('Include'),pending=include.emit('click');await h.settle();
  assert.equal(h.elements.get('toast').dataset.state,'busy');assert.match(h.elements.get('toast').textContent,/Saving Include/);assert.equal(include.disabled,true);
  hold.release();await pending;await h.settle();
  assert.equal(include.attributes['aria-pressed'],'true');assert.equal(include.dataset.decision,'INCLUDE');assert.equal(h.elements.get('selection').textContent,'1 selected');
  for(const decision of ['Wait','Exclude']){const button=h.button(decision);await button.emit('click');await h.settle();assert.equal(button.attributes['aria-pressed'],'true');assert.equal(h.elements.get('selection').textContent,'0 selected');assert.match(h.elements.get('toast').textContent,/saved/);}
  assert.deepEqual(h.requests.filter(request=>request.action==='save').map(request=>request.decision),['INCLUDE','WAIT','EXCLUDE']);
});
test('failed decisions cannot look confirmed and the persistent error names the failure',async()=>{
  const h=setup([candidate()],{failSave:true});await h.settle();await h.button('Include').emit('click');await h.settle();
  assert.equal(h.elements.get('toast').dataset.state,'error');assert.match(h.elements.get('toast').textContent,/Not saved.*changed/s);
  assert.equal(h.button('Include').attributes['aria-pressed'],'false');assert.equal(h.button('Wait').attributes['aria-pressed'],'true');assert.equal(h.state.records[0].decision,'WAIT');
});
test('typing during a save preserves newer input and retries with the confirmed revision',async()=>{
  const hold=gate(),h=setup([candidate()],{saveGate:hold});await h.settle();const input=h.field('Description · A night together');
  input.value='First edit';await input.emit('input');const pending=input.emit('change');await h.settle();
  input.value='Newer edit while saving';await input.emit('input');hold.release();await pending;await h.settle();
  assert.equal(input.value,'Newer edit while saving');assert.match(h.cardStatus().textContent,/newer edits/);
  await h.button('Save edits').emit('click');await h.settle();assert.equal(h.state.records[0].fields.Description,'Newer edit while saving');
  assert.deepEqual(h.requests.filter(request=>request.action==='save').map(request=>request.version),[1,2]);
});
test('Include waits for the comparison and changes the saved baseline only on approval',async()=>{
  const hold=gate(),h=setup([correction()],{listingsGate:hold});await h.settle();
  const apply=h.field('Apply Description · A night together');apply.checked=true;await apply.emit('change');await h.settle();
  assert.equal(h.state.records[0].baseline.fields.description,'An older saved comparison.');
  const pending=h.button('Include').emit('click');await h.settle();assert.match(h.elements.get('toast').textContent,/Loading the current QDP listing/);assert.equal(h.state.records[0].decision,'WAIT');
  hold.release();await pending;await h.settle();assert.equal(h.state.records[0].baseline.fields.description,'Current QDP copy.');
  assert.equal(h.requests.filter(request=>request.action==='listings').length,1);assert.equal(h.requests.some(request=>request.action==='import'),false);
});
test('a failed comparison is explicit and Wait remains available without Google',async()=>{
  const h=setup([correction()],{failListings:true});await h.settle();
  assert.match(h.elements.get('items').textContent,/Google is temporarily unavailable/);
  await h.button('Wait').emit('click');await h.settle();assert.match(h.cardStatus().textContent,/Waiting · saved/);
  await h.button('Refresh comparison').emit('click');await h.settle();assert.equal(h.elements.get('toast').dataset.state,'error');assert.match(h.elements.get('toast').textContent,/Comparison refresh failed/);
});
test('Add selected shows progress before import and refreshes QDP once per selection',async()=>{
  const hold=gate(),h=setup([candidate({decision:'INCLUDE'})],{importGate:hold});await h.settle();
  const pending=h.elements.get('add').emit('click');await h.settle();assert.match(h.elements.get('toast').textContent,/Saving event rows:/);assert.equal(h.elements.get('add').attributes['aria-busy'],'true');assert.equal(h.elements.get('add').disabled,true);
  hold.release();await pending;await h.settle();assert.equal(h.requests.filter(request=>request.action==='publish').length,1);assert.match(h.elements.get('toast').textContent,/1 item\(s\) completed/);
});
test('forty-one selections finish every Sheet batch before Calendar batches and publish only once',async()=>{
  const records=Array.from({length:41},(_,i)=>candidate({id:(i+1).toString(16).padStart(64,'0'),decision:'INCLUDE'})),h=setup(records);await h.settle();
  await h.elements.get('add').emit('click');await h.settle();
  const imports=h.requests.filter(request=>request.action==='import');assert.deepEqual(imports.map(request=>request.phase),['sheet','sheet','sheet','calendar','calendar','calendar']);assert.deepEqual(imports.map(request=>request.items.length),[20,20,1,20,20,1]);
  assert.ok(imports.slice(3).every(request=>request.items.every(item=>item.version===2)));assert.equal(h.requests.filter(request=>request.action==='publish').length,1);assert.match(h.elements.get('toast').textContent,/41 item\(s\) completed/);
});
test('Review notes remain visible above the Links and IDs disclosure',async()=>{
  const h=setup();await h.settle();const editor=h.find(element=>element.className==='apify-editor')[0];
  const noteIndex=editor.children.findIndex(element=>element.textContent.includes('Review notes')),detailsIndex=editor.children.findIndex(element=>element.tagName==='DETAILS');
  assert.ok(noteIndex>=0&&noteIndex<detailsIndex);assert.equal(editor.children[detailsIndex].children[0].textContent,'Links & IDs');assert.equal(h.walk(editor.children[detailsIndex]).some(element=>element.textContent==='Review notes'),false);
  assert.ok(html.indexOf('id="selection"')<html.indexOf('Back to Admin'));assert.ok(html.indexOf('id="add"')<html.indexOf('Back to Admin'));assert.equal(html.includes('<footer'),false);
});
test('the updated client can finish imports while the older Apps Script is still installed',async()=>{
  const h=setup([candidate({decision:'INCLUDE'})],{legacyImporter:true});await h.settle();await h.elements.get('add').emit('click');await h.settle();
  const imports=h.requests.filter(request=>request.action==='import');assert.equal(imports.length,1);assert.equal(imports[0].phase,undefined);assert.equal(h.requests.filter(request=>request.action==='publish').length,1);
});
test('Refresh and Excel show progress, success and restored controls',async()=>{
  const h=setup();await h.settle();const hold=gate();h.state.itemsGate=hold;
  const pending=h.elements.get('refresh').emit('click');await h.settle();assert.equal(h.elements.get('refresh').attributes['aria-busy'],'true');assert.match(h.elements.get('toast').textContent,/Refreshing/);
  hold.release();await pending;await h.settle();assert.equal(h.elements.get('toast').textContent,'Inbox refreshed.');
  await h.elements.get('export').emit('click');await h.settle();assert.equal(h.downloads.length,1);assert.match(h.elements.get('toast').textContent,/download has started/);assert.equal(h.elements.get('export').disabled,false);
});
test('automatic listing reads filter requested events without writing or reconciling decisions',async()=>{
  const source=fs.readFileSync(new URL('../functions/discovery-api.js',import.meta.url),'utf8').replace(/^import .*;\n/gm,'').replace('export async function discoveryRequest','async function discoveryRequest');
  const calls=[],context=vm.createContext({performanceAction,PERFORMANCE_ACTIONS,Response,Request,URL,Map,Set,JSON,TextDecoder,Uint8Array,console,
    verifyAccess:async()=>({email:'fixture'}),requestAppsScriptAdmin:async(env,body)=>{calls.push(body);return {ok:'yes',events:[current,{...current,eventId:'OTHER'}],legacyDecisions:[{alias:'must-not-be-reconciled'}]};},
    database:()=>({prepare(){throw new Error('A comparison must not read or write D1');}})});
  vm.runInContext(source,context);
  const result=await context.discoveryRequest({env:{},request:new Request('https://queerdancephilly.com/admin/discovery',{method:'POST',headers:{Origin:'https://queerdancephilly.com','Content-Type':'application/json'},body:JSON.stringify({action:'listings',eventIds:['test-121999']})})});
  const body=await result.json();assert.equal(result.status,200);assert.deepEqual(body.events.map(event=>event.eventId),['TEST-121999']);assert.equal(calls.length,1);assert.equal(calls[0].action,'admin.discovery.snapshot');
});

test('manual checks link directly to Instagram in a new tab, update on refresh and show warning states',async()=>{
  const h=setup([],{checks:{day:'2026-12-22',status:'SUCCEEDED',reported:true,inaccessible:['one','../bad','two.2'],
    possibleGaps:['dj_3'],privateOrEmpty:['maybe']},storage:{level:'critical',percent:87}});
  await h.settle();
  const box=h.elements.get('account-checks'),links=()=>h.walk(box).filter(e=>e.tagName==='A');
  assert.deepEqual(links().map(e=>e.href),['one','two.2','dj_3','maybe'].map(n=>'https://www.instagram.com/'+n+'/'));
  assert.ok(links().every(e=>e.target==='_blank'&&e.rel==='noopener noreferrer'));
  assert.ok(h.walk(box).some(e=>e.tagName==='DETAILS'&&e.textContent.includes('@maybe')));
  assert.ok(h.elements.get('storage-alert').textContent.includes('87%'));
  h.state.checks={reported:false,day:'2026-12-23'};h.state.storage={level:'ok'};
  await h.elements.get('refresh').emit('click');await h.settle();
  assert.equal(links().length,0);assert.match(box.textContent,/unavailable/);
  assert.equal(h.elements.get('storage-alert').hidden,true);
});

test('both sets of decisions stay in sync during saves, rollback and locking', async () => {
  const hold = gate();
  const h = setup([candidate(), candidate({id:'b'.repeat(64),status:'accepted'})], {saveGate:hold});
  await h.settle();
  const [first, second] = h.find(node => node.tagName === 'ARTICLE');
  const buttons = card => h.walk(card).filter(node => node.dataset.decision);
  const pressed = card => buttons(card).filter(node => node.attributes['aria-pressed'] === 'true').map(node => node.dataset.decision);
  assert.equal(buttons(first).length, 6);
  assert.match(first.children.at(-1).className, /discovery-decision-bottom/);
  assert.deepEqual(pressed(first), ['WAIT','WAIT']);
  const pending = buttons(first)[0].emit('click');
  await h.settle();
  assert.deepEqual(pressed(first), ['INCLUDE','INCLUDE']);
  assert.ok(buttons(first).every(b => b.disabled));
  hold.release(); await pending; await h.settle();
  await buttons(first)[5].emit('click'); await h.settle();
  assert.deepEqual(pressed(first), ['EXCLUDE','EXCLUDE']);
  assert.deepEqual(pressed(second), ['WAIT','WAIT']);
  assert.ok(buttons(second).every(b => b.disabled));
  assert.deepEqual(h.requests.filter(r => r.action === 'save').map(r => r.decision), ['INCLUDE','EXCLUDE']);
  h.state.failSave = true;
  await buttons(first)[4].emit('click'); await h.settle();
  assert.deepEqual(pressed(first), ['EXCLUDE','EXCLUDE']);
});

test('correction previews follow the source, refresh in place and keep the flyer controls editable', async () => {
  const old = 'https://example.org/current.jpg', proposed = 'https://example.org/suggestion.jpg';
  const h = setup([correction({changes:{flyer:proposed},selectedFields:['flyer']})],
    {listings:[{...current,fields:{...current.fields,flyer:old}}]});
  await h.settle();
  const media = h.find(n => n.className === 'apify-media')[0];
  const previews = () => h.walk(media).filter(n => n.tagName === 'IMG').map(n => new URL(n.src,'https://test.example').searchParams.get('url'));
  assert.equal(media.children[0].href, 'https://www.instagram.com/p/TestPost/');
  assert.deepEqual(previews(), [old,proposed]);
  assert.equal(h.find(n => n.tagName === 'IMG').length, 2);
  assert.equal(h.field('Apply Flyer · A night together').checked, true);
  const input = h.field('Proposed Flyer · A night together');
  input.value = 'https://example.org/edit.jpg'; await input.emit('input');
  for (const callback of [...h.timers.values()]) callback();
  assert.deepEqual(previews(), [old,input.value]);
  h.state.listings[0].fields.flyer = 'https://example.org/fresh.jpg';
  await h.button('Refresh comparison').emit('click'); await h.settle();
  assert.deepEqual(previews(), [h.state.listings[0].fields.flyer,input.value]);
  h.state.failListings = true;
  await h.button('Refresh comparison').emit('click'); await h.settle();
  assert.deepEqual(previews(), [input.value]);
});

test('event times and correction times display only local hours and minutes without editing the original baseline', async () => {
  const lead = candidate();
  lead.fields.StartTime = '21:04:57';
  lead.fields.EndTime = '1:06:00.000';
  const h = setup([lead, correction({id:'b'.repeat(64), changes:{start:'2099-12-20T03:15:57.000Z',end:'2099-12-20T02:30:12'}})]);
  await h.settle();
  for (const [label, value] of [['Start time','21:04'],['End time','01:06'],
    ['Proposed Start time','22:15'],['Proposed End time','02:30']]) {
    const input = h.field(label + ' · A night together');
    assert.equal(input.tagName,'SELECT');
    await input.emit('focus');
    assert.ok(input.options.length>=289);
    assert.ok(input.options.some(o=>o.value===value));
    assert.ok(input.options.every(o=>!o.value||o.value===value||Number(o.value.slice(-2))%5===0));
    assert.equal(input.value, value);
  }
  assert.equal(h.requests.some(r => r.action === 'save'), false);
  assert.equal(h.field('Proposed Start date · A night together').value,'2099-12-19');
  assert.equal(h.field('Proposed End date · A night together').value,'2099-12-20');
  const start = h.field('Start time · A night together');
  start.value = '22:20'; await start.emit('input'); await start.emit('change'); await h.settle();
  assert.deepEqual(h.requests.find(r => r.action === 'save').fields, {StartTime:'22:20'});
});

test('leaving a field to click a decision includes the edit in one request', async () => {
  const h = setup(); await h.settle();
  const input = h.field('Description · A night together');
  input.value = 'Saved with the decision'; await input.emit('input');
  h.context.document.activeElement = h.context.document.body = {};
  await input.emit('change'); await h.settle();
  const bottom = h.find(n => n.dataset.decision === 'INCLUDE').at(-1);
  assert.equal(bottom.disabled,false);
  await bottom.emit('click'); await h.settle();
  for (const callback of [...h.timers.values()]) callback();
  await h.settle();
  const saves = h.requests.filter(r=>r.action === 'save');
  assert.equal(saves.length,1);
  assert.equal(saves[0].fields.Description,input.value);
  assert.equal(saves[0].decision,'INCLUDE');
});

test('recurring editor previews custom dates and saves only the changed plan',async()=>{
  const h=setup([candidate()],{series:true});await h.settle();
  const root=h.find(e=>e.className.includes('series-box'))[0];
  const rule=h.walk(root).find(e=>e.tagName==='SELECT');
  rule.value='fortnight';await root.emit('change');
  await h.settle();
  const plan=JSON.parse(h.state.records[0].fields.SeriesPlan);
  assert.equal(plan.rule,'fortnight');assert.equal(plan.reuseLineup,false);
  assert.ok(h.walk(root).find(e=>e.className==='series-dates').textContent.includes('2100'));
  assert.equal(h.state.records[0].decision,'WAIT');
});
test('flyer-only controls select the design, then allow deciding later or keeping current',async()=>{
  const h=setup([correction({changes:{flyer:'https://example.org/new.png'},baseline:{...current,seriesId:'master'}})],{series:true});
  await h.settle();
  assert.ok(h.find(e=>e.className==='series-scope').length);
  const click=async name=>{await h.button(name).onclick();await h.settle();};
  await click('Use suggested flyer');
  assert.equal(h.state.records[0].decision,'INCLUDE');
  assert.deepEqual(plain(h.state.records[0].selectedFields),['flyer']);
  await click('Decide later');assert.equal(h.state.records[0].decision,'WAIT');
  await click('Keep current flyer');assert.equal(h.state.records[0].decision,'EXCLUDE');
  assert.equal(h.state.records[0].fields.ArtworkDecision,'keep');
  assert.equal(h.requests.some(b=>b.action==='import'),false);
});

test('the gallery, current flyer and field controls share one saved review and never approve other fields',async()=>{
  const old='https://example.org/old.jpg',a='https://example.org/a.jpg',b='https://example.org/b.jpg';
  const members=['a','b','c'].map(id=>({id:id.repeat(64),version:1}));
  const item=correction({changes:{description:'New host',flyer:a},selectedFields:['description'],members,
    sources:['https://www.instagram.com/p/TestPost/','https://www.instagram.com/p/SecondPost/'],
    flyerChoices:[{url:a,kind:'event',id:'first'},{url:b,kind:'schedule',id:'second'}],
    alternatives:{description:['New host','Different copy']},baseline:{...current,seriesId:'S'}});
  const h=setup([item],{series:true,listings:[{...current,seriesId:'S',fields:{...current.fields,flyer:old}}]});
  await h.settle();
  assert.equal(h.requests.find(r=>r.action==='items').groupCorrections,true);
  const media=h.find(n=>n.className==='apify-media')[0];
  const previews=()=>h.walk(media).filter(n=>n.tagName==='IMG').map(n=>new URL(n.src,'https://test.example').searchParams.get('url'));
  assert.deepEqual(previews(),[old,a,b]);assert.equal(h.find(n=>n.className==='apify-card').length,1);
  const choose=async label=>{await (h.field(label+' · A night together')||h.button(label)).emit('click');await h.settle();};
  await choose('Use flyer 2');
  assert.equal(h.field('Proposed Flyer · A night together').value,b);
  assert.equal(h.field('Apply Flyer · A night together').checked,true);
  assert.equal(h.find(e=>e.className==='series-scope')[0].hidden,true);
  const sent=h.requests.filter(r=>r.action==='save').at(-1);
  assert.deepEqual(sent.members,members);assert.equal(sent.changes.flyer,b);
  assert.equal(sent.decision,'WAIT');assert.deepEqual(sent.selectedFields,['description','flyer']);
  await choose('Include');await choose('Use flyer 1');
  assert.equal(h.find(e=>e.className==='series-scope')[0].hidden,false);
  assert.equal(h.state.records[0].changes.flyer,a);
  await choose('Keep current flyer');
  assert.deepEqual(h.state.records[0].selectedFields,['description']);
  assert.equal(h.state.records[0].decision,'INCLUDE');
  assert.equal(h.field('Apply Flyer · A night together').checked,false);
  assert.equal(h.field('Apply Description · A night together').checked,true);
  assert.equal(h.requests.some(r=>r.action==='import'),false);
});

test('multiple pending event flyers remain selectable without changing the event decision',async()=>{
  const first={id:'first',kind:'event',url:'https://example.org/first'};
  const second={id:'second',kind:'series',url:'https://example.org/second'};
  const item=candidate();Object.assign(item.fields,{Flyer_URL:first.url,FlyerKind:first.kind,FlyerDesign:first.id,FlyerOptions:JSON.stringify([second])});
  const h=setup([item],{series:true});await h.settle();
  const choices=()=>h.find(n=>n.className==='discovery-flyer-choice');
  assert.equal(choices().length,2);
  await choices()[1].emit('click');await h.settle();
  assert.equal(h.state.records[0].fields.Flyer_URL,second.url);
  assert.equal(h.state.records[0].decision,'WAIT');
  assert.equal(choices()[1].attributes['aria-pressed'],'true');
  await choices()[0].emit('click');await h.settle();
  assert.equal(h.state.records[0].fields.Flyer_URL,first.url);
  assert.equal(h.state.records[0].decision,'WAIT');
});

test('one temporary schedule can be previewed, declined and re-enabled without excluding the event',async()=>{
  const item=candidate();Object.assign(item.fields,{RawFlyerURL:'https://example.org/vals.jpg',FlyerKind:'schedule'});
  const h=setup([item],{series:true});await h.settle();
  assert.equal(h.find(e=>e.tagName==='IMG').length,1);
  await h.button('Use no flyer').emit('click');await h.settle();
  assert.equal(h.state.records[0].fields.ArtworkDecision,'none');assert.equal(h.state.records[0].decision,'WAIT');
  await h.find(e=>e.className==='discovery-flyer-choice')[0].emit('click');await h.settle();
  assert.equal(h.state.records[0].fields.ArtworkDecision,'use');
});
test('recurrence choices spell out the ordinal and update when the first date changes',async()=>{
  const item=candidate();item.fields.StartDate='2027-01-16';
  const h=setup([item],{series:true});await h.settle();
  const root=h.find(e=>e.className.includes('series-box'))[0];
  const rule=h.walk(root).find(e=>e.tagName==='SELECT');
  assert.match(rule.textContent,/Monthly on the third Saturday/);assert.match(rule.textContent,/Weekly on Saturday/);
  rule.value='nth';await root.emit('change');await h.settle();
  assert.match(root.textContent,/Feb 20, 2027/);
});
