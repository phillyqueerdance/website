import {latestProfileCheck} from './discovery-profiles.js';
import {performanceAction, PERFORMANCE_ACTIONS} from './discovery-performance.js';
import { verifyAccess, requestAppsScriptAdmin } from './admin/api.js';
import {database,meta,setMeta,stage,listItems,saveItem,reserveBudget,today,now,TASK_ACTIONS,reviewCounts,reviewUnitSQL,versionsSQL,importReviews,selectedReviews,applyExclusions} from './discovery-store.js';

const response=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff'}});
async function bodyJSON(request) {
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type')||''))throw new Error('Expected JSON.');
  if(Number(request.headers.get('Content-Length'))>512*1024)throw new Error('Request is too large.');
  const reader=request.body?.getReader();if(!reader)throw new Error('Request body is required.');
  const chunks=[];let length=0;
  try {while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>512*1024)throw new Error('Request is too large.');chunks.push(value);}}
  finally{await reader.cancel().catch(()=>{});}
  const bytes=new Uint8Array(length);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.length;}
  return JSON.parse(new TextDecoder().decode(bytes));
}
async function taskAuth(request,env) {
  const expected=String(env.QDP_DISCOVERY_TASK_TOKEN||''),provided=request.headers.get('Authorization')?.replace(/^Bearer /,'')||'';
  if(!expected||provided.length>256)return false;
  const enc=new TextEncoder();
  // HMAC verify is constant-time in both Workers and the local Web Crypto implementation.
  const key=await crypto.subtle.importKey('raw',enc.encode(expected),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  const signature=await crypto.subtle.sign('HMAC',key,enc.encode(expected));
  return crypto.subtle.verify('HMAC',key,signature,enc.encode(provided));
}
async function apps(env,body) {
  const data=await requestAppsScriptAdmin(env,body);
  if(data.ok!=='yes')throw new Error(data.error==='Unknown admin action.'
    ?'Install Core.gs v7.4.31 and DiscoveryInbox.gs, then update the existing Apps Script deployment.'
    :data.error||'Google did not confirm this operation.');
  return data;
}
async function bootstrap(db,isTask) {
  const [config,checkpoint,runs,counts,profileCheck,storage]=await Promise.all([
    meta(db,'config'),meta(db,'checkpoint'),db.prepare(`SELECT id,day,status,reserved_usd,actual_usd,
      json_object('coverage',json_extract(data,'$.coverage'),'counts',json_extract(data,'$.counts')) AS data,
      updated_at FROM discovery_runs ORDER BY updated_at DESC LIMIT 5`).all(),
    reviewCounts(db),isTask?null:latestProfileCheck(db),isTask?null:meta(db,'discovery-storage')
  ]);
  return {profileCheck,storage:storage?.value,runRevision:runs.results[0]?[runs.results[0].id,runs.results[0].updated_at].join('|'):'',config:config?.value||{},checkpoint,runs:runs.results.map(r=>({...r,data:JSON.parse(r.data)})),counts};
}
function importFields(item) {
  const f=item.fields;
  if(item.kind!=='event')return f;
  if(f.ArtworkDecision==='none')return {...f,Flyer_URL:'',RawFlyerURL:'',FlyerScope:'No flyer'};
  // A public source URL is not a receipt for a file in QDP's Drive folder.
  if(f.Flyer_URL&&!/^https:\/\/drive\.google\.com\//i.test(f.Flyer_URL))
    return {...f,RawFlyerURL:f.Flyer_URL,Flyer_URL:''};
  return f;
}
async function importSelected(context,db,body) {
  const phase=body.phase||'complete';
  if(!['sheet','calendar','complete'].includes(phase))throw new Error('Choose a valid import phase.');
  if(!Array.isArray(body.items)||!body.items.length||body.items.length>20)throw new Error('Import up to twenty selected proposals per request.');
  if(body.items.some(item=>!item||!/^[a-f0-9]{64}$/.test(item.id)||!Number.isInteger(item.version))||new Set(body.items.map(item=>item.id)).size!==body.items.length)throw new Error('Choose unique, saved proposals.');
  const claimed=[],results=[],token=crypto.randomUUID(),stamp=now(),lease=Date.now()+7*60000;
  const byId=await importReviews(db,body.items),claims=[],candidates=[];
  if([...byId.values()].some(({item})=>item.fields.SeriesPlan ||
    item.selectedFields.includes('flyer') && ['Entire series','This and following'].includes(item.fields.FlyerScope))){
    const version=await apps(context.env,{action:'admin.discovery.import',phase:'capabilities',items:[]});
    if(!version.calendarPatterns && [...byId.values()].some(({item})=>{
      const p=JSON.parse(item.fields.SeriesPlan||'{}');
      return p.interval || p.weekdays || ['daily','yearly','weekdays'].includes(p.rule);
    }))throw Error('Install DiscoveryInbox.gs and RecurringEvents.gs 7.5.1 and run Set up recurring events to use this repeat frequency.');
    if(!version.series)throw Error('Install the recurring event update and run Set up recurring events in the Index before importing this selection.');
  }
  for(const requested of body.items) {
    const review=byId.get(requested.id), item=review?.item;
    if(!item){results.push({id:requested.id,error:'This selection changed. Reload it before importing.'});continue;}
    const saved=item.result;
    if(['ready','imported','existing'].includes(item.status)){results.push({id:item.id,...saved,version:item.version,needsPublish:item.status==='ready'});continue;}
    if(phase==='sheet'&&item.status==='accepted'){results.push({id:item.id,...saved,version:item.version,needsCalendar:true});continue;}
    if(phase==='calendar'&&!saved.sheetSaved&&!saved.prepared){results.push({id:item.id,error:'Save this proposal to Events before creating its Calendar entry.'});continue;}
    if(review.rows.some(r=>!['pending','failed','accepted','importing'].includes(r.status))){
      results.push({id:item.id,error:'Review in progress. Refresh before retrying.'});continue;
    }
    claims.push(db.prepare(`UPDATE discovery_items SET status='importing',lease=?,lease_until=?,error='',updated_at=?,
      edits=CASE WHEN ? THEN json_set(edits,'$.reviewId',?) ELSE edits END WHERE ${versionsSQL}
      AND NOT EXISTS (SELECT 1 FROM discovery_items WHERE id IN (SELECT key FROM json_each(?)) AND decision<>'INCLUDE')`)
      .bind(token,lease,stamp,requested.related?.length?1:0,item.id,review.versions,review.versions,Date.now(),review.versions));
    candidates.push(review);
  }
  if(claims.length){
    const reserved=await db.batch(claims);
    reserved.forEach((result,index)=>{
      const {item,rows}=candidates[index];
      if(result.meta.changes===rows.length)claimed.push(item);
      else results.push({id:item.id,error:'This proposal is already processing or changed. Refresh to check its result.'});
    });
  }
  if(!claimed.length)return {results};
  let upstream;
  try {upstream=await apps(context.env,{action:'admin.discovery.import',phase,items:claimed.map(item=>({id:item.id,kind:item.kind,fields:importFields(item),
    eventId:item.eventId,changes:Object.fromEntries(item.selectedFields.map(key=>[key,correctionValue(key,item.changes[key],item.baseline?.fields?.timezone)])),baseline:item.baseline,
    discovery:item.discovery,sourceUrl:item.sourceUrl,listingUrl:item.listingUrl}))});}
  catch(error){upstream={results:claimed.map(item=>({id:item.id,error:error.message}))};}
  const updates=[],confirmed=[];
  for(const item of claimed) {
    const previous={...item.result};delete previous.error;
    const result={...previous,...(upstream.results?.find(r=>r.id===item.id)||{id:item.id,error:'The import response was incomplete. Retry safely to recover its saved progress.'})};
    if(!result.error&&!result.alreadyPublished&&
      ((result.needsCalendar&&!result.sheetSaved&&!result.prepared)||(!result.needsCalendar&&!result.calendarCreated)||(phase==='calendar'&&result.needsCalendar))) {
      result.error='The import phase was not fully confirmed. Refresh and retry to recover its saved progress.';
    }
    const state=result.error?'failed':result.alreadyPublished?'existing':result.needsCalendar?'accepted':'ready';
    updates.push(db.prepare(`UPDATE discovery_items SET status=?,result=?,error=?,lease=NULL,lease_until=0,version=version+1,updated_at=?
      WHERE id IN (SELECT key FROM json_each(?)) AND lease=?`).bind(state,JSON.stringify(result),result.error||'',now(),byId.get(item.id).versions,token));
    confirmed.push({...result,version:item.version+1,needsPublish:state==='ready'});
  }
  const saved=await db.batch(updates);
  saved.forEach((result,index)=>results.push(result.meta.changes?confirmed[index]:{id:claimed[index].id,error:'The import lease changed. Refresh to check its saved progress.'}));
  return {results};
}
// Keep membership stable even if the next request selects a subset or another tab overlaps.
async function publish(context,db,body,upstream=apps) {
  if(!Array.isArray(body.ids)||!body.ids.length||body.ids.length>5000||body.ids.some(id=>!/^[a-f0-9]{64}$/.test(id)))throw new Error('Choose completed imports to publish.');
  const ids=JSON.stringify([...new Set(body.ids)]), within=reviewUnitSQL+' IN (SELECT value FROM json_each(?))';
  await db.prepare(`UPDATE discovery_items SET result=json_set(result,'$.publicationId',?,'$.publicationStep',0)
    WHERE status='ready' AND ${within} AND json_extract(result,'$.publicationId') IS NULL`).bind(crypto.randomUUID(),ids).run();
  let published=0,publication;
  for(;;) {
    const row=await db.prepare(`SELECT json_extract(result,'$.publicationId') AS job,json_extract(result,'$.publicationStep') AS step
      FROM discovery_items WHERE status='ready' AND ${within} ORDER BY updated_at,id LIMIT 1`).bind(ids).first();
    if(!row)return {published,publication,pending:false};
    const group="status='ready' AND json_extract(result,'$.publicationId')=?", token=crypto.randomUUID();
    const claim=await db.prepare(`UPDATE discovery_items SET lease=?,lease_until=? WHERE ${group}
      AND json_extract(result,'$.publicationStep')=? AND (lease IS NULL OR lease_until<?)`)
      .bind(token,Date.now()+7*60000,row.job,row.step,Date.now()).run();
    if(!claim.meta.changes)return {published,pending:true,processing:true,step:row.step};
    try {
      publication=await upstream(context.env,{action:'admin.discovery.publish',publicationId:row.job,step:row.step});
      const legacy=!publication.publicationId&&Boolean(publication.publishedAt);
      const step=legacy?4:publication.step, stamp=now();
      if(!legacy&&(publication.publicationId!==row.job||!Number.isInteger(step)||step<=row.step||step>4||(step===4&&!publication.publishedAt)))
        throw new Error('The publication phase was not confirmed.');
      if(step===4) {
        const done=await db.prepare(`UPDATE discovery_items SET status='imported',result=json_set(result,'$.publicationStep',4,'$.publishedAt',?,'$.publication',json(?)),
          error='',version=version+1,updated_at=?,lease=NULL,lease_until=0 WHERE ${group} AND lease=?`)
          .bind(publication.publishedAt,JSON.stringify(publication),stamp,row.job,token).run();
        published+=done.meta.changes;
      } else await db.prepare(`UPDATE discovery_items SET result=json_set(result,'$.publicationStep',?),error='',updated_at=?,lease=NULL,lease_until=0 WHERE ${group} AND lease=?`)
        .bind(step,stamp,row.job,token).run();
      if(body.stepwise && step<4)return {published,publication,pending:true,step};
      if(body.stepwise && step===4) {
        const next=await db.prepare(`SELECT 1 FROM discovery_items WHERE status='ready' AND ${within} LIMIT 1`).bind(ids).first();
        return {published,publication,pending:!!next,step:next?0:4};
      }
    }catch(error){
      await db.prepare(`UPDATE discovery_items SET error=?,lease=NULL,lease_until=0 WHERE ${group} AND lease=?`).bind('Website refresh: '+error.message,row.job,token).run();
      throw error;
    }
  }
}
function correctionValue(key,value,zone) {
  if(!['start','end'].includes(key)||!/(?:Z|[+-]\d{2}:?\d{2})$/.test(value))return value;
  const parts=new Intl.DateTimeFormat('sv-SE',{timeZone:zone||'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(value));
  return parts.replace(' ','T');
}
export async function discoveryRequest(context,isTask=false) {
  try {
    if(isTask){if(!await taskAuth(context.request,context.env))return response({error:'Discovery task authorization required.'},403);}
    else {
      if(context.request.headers.get('Origin')!==new URL(context.request.url).origin)return response({error:'Cross-origin requests are not allowed.'},403);
      try{await verifyAccess(context);}catch{return response({error:'Sign in to QDP Admin.'},403);}
    }
    const body=await bodyJSON(context.request),action=String(body.action||'');
    if(isTask&&!TASK_ACTIONS.has(action)&&!PERFORMANCE_ACTIONS.has(action))return response({error:'This credential can handle review data only.'},403);
    const db=database(context.env);let result;
    if(PERFORMANCE_ACTIONS.has(action)) result=await performanceAction(db,action,body,payload=>apps(context.env,payload));
    else if(action==='bootstrap') result=await bootstrap(db,isTask);
    else if(action==='items') {
      const extra=!isTask&&body.withCounts;
      const [page,counts,run]=await Promise.all([listItems(db,{...body,groupCorrections:!isTask&&body.groupCorrections===true}),extra?reviewCounts(db):null,
        extra?db.prepare('SELECT id,updated_at FROM discovery_runs ORDER BY updated_at DESC LIMIT 1').first():null]);
      result={...page,...(counts?{counts,runRevision:run?[run.id,run.updated_at].join('|'):''}:{})};
    }
    else if(action==='stage') result=await stage(db,body.items);
    else if(action==='counts'&&!isTask)result={counts:await reviewCounts(db)};
    else if(action==='save'&&!isTask)result=await saveItem(db,body);
    else if(action==='import-options'&&!isTask) {
      try {
        const options=await apps(context.env,{action:'admin.discovery.import',phase:'capabilities',items:[]});
        if(options.importVersion!==2)throw new Error('Update DiscoveryInbox.gs before using the batched import.');
        result={phased:true,batchSize:20,optionalFlyer:true,optionalDetails:options.optionalDetails===true,series:options.series===true};
      } catch(error) {
        if(!/Import between one and five proposals/.test(error.message))throw error;
        result={phased:false,batchSize:5,optionalFlyer:false,notice:'Install the updated DiscoveryInbox.gs to enable batched imports and events without flyers. Using the current importer for this selection.'};
      }
    }
    else if(action==='selected'&&!isTask) {
      const excluded=body.applyExclusions===true ? await applyExclusions(db) : 0;
      result={items:await selectedReviews(db),excluded};
    }
    else if(action==='import'&&!isTask)result=await importSelected(context,db,body);
    else if(action==='publish'&&!isTask)result=await publish(context,db,body);
    else if(action==='listings'&&!isTask) {
      if(!Array.isArray(body.eventIds)||!body.eventIds.length||body.eventIds.length>50||body.eventIds.some(id=>typeof id!=='string'||id.length>128))throw new Error('Choose up to fifty current listings.');
      const wanted=new Set(body.eventIds.map(id=>id.toUpperCase()));
      const current=await apps(context.env,{action:'admin.discovery.snapshot',mode:'listings',eventIds:[...wanted]});
      // Comparisons are read-only: do not reconcile legacy decisions or change proposal versions here.
      result={events:(current.events||[]).filter(event=>wanted.has(event.eventId.toUpperCase())),readAt:current.readAt};
    }
    else if(action==='snapshot') {
      result=await apps(context.env,{action:'admin.discovery.snapshot'});
      const records=result.legacyDecisions;
      if(Array.isArray(records)&&records.length) {
        // Older workbook choices remain valid after the inbox migration.
        await db.prepare(`INSERT INTO discovery_decisions(alias,item_id,kind,date,decision,updated_at)
          SELECT json_extract(value,'$.alias'),json_extract(value,'$.id'),json_extract(value,'$.kind'),
          json_extract(value,'$.date'),json_extract(value,'$.decision'),json_extract(value,'$.updatedAt') FROM json_each(?) WHERE 1
          ON CONFLICT(alias) DO UPDATE SET item_id=excluded.item_id,kind=excluded.kind,date=excluded.date,
          decision=excluded.decision,updated_at=excluded.updated_at WHERE excluded.updated_at>discovery_decisions.updated_at`)
          .bind(JSON.stringify(records)).run();
        await db.prepare(`UPDATE discovery_items SET decision=(SELECT d.decision FROM discovery_decisions d
          JOIN discovery_aliases a ON a.alias=d.alias WHERE a.item_id=discovery_items.id
          AND (d.kind=discovery_items.kind OR d.decision IN ('WAIT','EXCLUDE'))
          AND (discovery_items.kind='event' OR d.item_id=discovery_items.id OR d.decision IN ('WAIT','EXCLUDE'))
          ORDER BY d.updated_at DESC LIMIT 1),version=version+1,updated_at=? WHERE status IN ('pending','failed') AND json_extract(edits,'$.reviewId') IS NULL AND json_extract(edits,'$.excludeOnAdd') IS NULL
          AND NOT COALESCE(json_extract(result,'$.sheetSaved'),0)
          AND EXISTS(SELECT 1 FROM discovery_decisions d JOIN discovery_aliases a ON a.alias=d.alias
            WHERE a.item_id=discovery_items.id AND d.updated_at>discovery_items.updated_at)` ).bind(now()).run();
      }
    }
    else if(action==='flyers') {
      if(!Array.isArray(body.items)||body.items.length>3)throw new Error('Preserve up to three proposal flyers at a time.');
      // No arbitrary Google operation is accepted through the task route.
      result=await apps(context.env,{action:'admin.discovery.flyers',items:body.items});
    }
    else if(action==='checkpoint') {
      if(!body.value||typeof body.value!=='object'||!Number.isInteger(body.version))throw new Error('A versioned checkpoint is required.');
      const allowed=['last_completed_collection_at','last_completed_review_at','last_review_status','coverage','profileResults','deferredGaps','activeRun'];
      const value=Object.fromEntries(Object.entries(body.value).filter(([key])=>allowed.includes(key)));
      result=await setMeta(db,'checkpoint',value,body.version);
    }
    else if(action==='posts.read') {
      const after=String(body.after||''),limit=Math.min(500,Math.max(1,Number(body.limit)||500));
      const rows=await db.prepare('SELECT id,data FROM discovery_posts WHERE id>? ORDER BY id LIMIT ?').bind(after,limit+1).all();
      result={posts:rows.results.slice(0,limit).map(row=>{const data=JSON.parse(row.data);return body.full?{...data,id:row.id}:
        {id:row.id,source_url:data.source_url,review_method:data.review_method,taken_at:data.taken_at,unavailable_images:data.unavailable_images};}),cursor:rows.results.length>limit?rows.results[limit-1].id:null};
    }
    else if(action==='posts.save') {
      if(!Array.isArray(body.posts)||body.posts.length>30)throw new Error('Save up to thirty screened post records.');
      const statements=body.posts.map(post=>{
        if(typeof post.id!=='string'||!post.id||post.id.length>300||JSON.stringify(post).length>60000)throw new Error('Invalid post checkpoint.');
        return db.prepare('INSERT INTO discovery_posts(id,data,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at').bind(post.id,JSON.stringify(post),now());
      });if(statements.length)await db.batch(statements);result={saved:statements.length};
    }
    else if(action==='budget.reserve')result=await reserveBudget(db,body);
    else if(action==='run.read') {
      const row=await db.prepare('SELECT * FROM discovery_runs WHERE id=?').bind(String(body.id||'')).first();
      result={run:row?{...row,data:JSON.parse(row.data)}:null};
    }
    else if(action==='run.save') {
      if(!/^[-a-zA-Z0-9_:]{1,128}$/.test(body.id||''))throw new Error('Invalid run ID.');
      if(JSON.stringify(body.data||{}).length>100000)throw new Error('Run checkpoint is too large.');
      if(body.actualUsd!=null&&(!Number.isFinite(body.actualUsd)||body.actualUsd<0))throw new Error('Invalid actual actor charge.');
      const prior=await db.prepare('SELECT actual_usd FROM discovery_runs WHERE id=?').bind(body.id).first();
      // Only the scraper's confirmed charge can settle a reservation. Unknown charges stay reserved.
      const actual=body.actualUsd==null?prior?.actual_usd:body.actualUsd;
      await db.prepare(`INSERT INTO discovery_runs(id,day,status,data,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data,actual_usd=?,updated_at=excluded.updated_at`)
        .bind(body.id,today(),String(body.status||'reviewing').slice(0,100),JSON.stringify(body.data||{}),now(),actual??null).run();result={saved:true};
    }
    else throw new Error('Unknown discovery operation.');
    return response({ok:'yes',...result});
  } catch(error) {
    console.error(JSON.stringify({operation:'discovery',error:error.message}));
    return response({error:error.message||'Discovery Review is unavailable.'},400);
  }
}
