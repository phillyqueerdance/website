import { discoveryIdentity, validateIdentity, digest } from '../shared/discovery-identity.js';

export const TASK_ACTIONS = new Set(['bootstrap','items','stage','posts.read','posts.save','checkpoint','run.read','run.save','budget.reserve','snapshot','flyers']);
export const DAY_LIMIT = 0.59;
export const CORRECTION_FIELDS = Object.freeze(['description','lineup','start','end','flyer',
  'Title (internal)','Title_Public (auto w/ emojis)','Status','Timezone','VenueID','Location',
  'Address (from Venue)','Neighborhood (from Venue)','ArtistIDs (comma-separated)',
  'HostCollectiveIDs (comma-separated)','PartyID','ExplicitQueer (Yes/No)','Publish_To_Web',
  'Event_URL','Ticket_URL','Source_URL','Instagram_URL','RawFlyerURL','PhotoURLs']);
const parse = (s, fallback = {}) => { try { return JSON.parse(s); } catch { return fallback; } };
export const now = () => new Date().toISOString();
export const today = () => new Intl.DateTimeFormat('en-CA', {timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
// The original date belongs to the discovery identity. Review uses the owner's date.
export const effectiveDateSQL = "COALESCE(json_extract(edits,'$.effectiveDate'),json_extract(edits,'$.fields.StartDate'),NULLIF(json_extract(data,'$.fields.StartDate'),''),date)";
const unfinishedSQL = "(status IN ('accepted','ready','importing') OR (status='failed' AND (json_extract(result,'$.sheetSaved')=1 OR json_extract(result,'$.prepared')=1 OR json_extract(result,'$.calendarCreated')=1)))";
export const upcomingSQL = `(${effectiveDateSQL}='' OR ${effectiveDateSQL}>=?)`;
export const reviewScopeSQL = `(${upcomingSQL} OR ${unfinishedSQL})`;
export function reviewCounts(db) {
  return db.prepare(`SELECT COUNT(*) AS total, COUNT(CASE WHEN decision='INCLUDE' THEN 1 END) AS selected,
    COUNT(CASE WHEN status='failed' OR error<>'' THEN 1 END) AS failed FROM discovery_items
    WHERE ${reviewScopeSQL} AND decision<>'EXCLUDE' AND status NOT IN ('imported','existing')`).bind(today()).first();
}
export function discoveryOrderSQL() {
  // Sort the entire inbox before LIMIT/OFFSET, including associations whose
  // primary event link now points to a venue or ticket page.
  const sources = ['$.sourceUrl','$.fields.Instagram_URL','$.fields.Event_URL'];
  const urls = sources.flatMap(path => ["json_extract(data,'" + path + "')", "json_extract(edits,'" + path + "')"]);
  const paths = ['p','reel','reels','tv'];
  const prefixes = ['https://instagram.com/','https://www.instagram.com/','https://m.instagram.com/','https://instagr.am/'];
  const instagram = prefixes.flatMap(prefix => paths.map(path => "lower(source.value) LIKE '" + prefix + path + "/%'"));
  const date = effectiveDateSQL;
  const time = "COALESCE(json_extract(edits,'$.fields.StartTime'),json_extract(data,'$.fields.StartTime'),'')";
  return `CASE WHEN EXISTS(SELECT 1 FROM json_each(json_array(${urls.join(',')})) source WHERE ${instagram.join(' OR ')}) THEN 0 ELSE 1 END,
    CASE WHEN ${date}='' THEN 1 ELSE 0 END,${date},${time},created_at,id`;
}
export function database(env) {
  if (!env.QDP_DISCOVERY) throw new Error('Discovery Review is not configured.');
  return env.QDP_DISCOVERY;
}
export function record(row) {
  const source = parse(row.data), edits = parse(row.edits);
  const sourceValues = {};
  // Legacy saves have no per-field history. Surface differences without dropping owner edits.
  for (const group of ['fields','changes']) {
    const values = Object.fromEntries(Object.keys(edits[group] || {}).filter(key =>
      (source[group]?.[key] ?? '') !== edits[group][key]).map(key => [key, source[group]?.[key] ?? '']));
    if (Object.keys(values).length) sourceValues[group] = values;
  }
  const date = edits.effectiveDate ?? edits.fields?.StartDate ?? (source.fields?.StartDate || row.date);
  return {...source, id:row.id, kind:row.kind, date, sourceValues,
    fields:{...source.fields,...edits.fields}, changes:{...source.changes,...edits.changes},
    recommendedFields:Object.keys(source.changes || {}),
    selectedFields:edits.selectedFields || source.selectedFields || [],baseline:edits.baseline || source.baseline,
    decision:row.decision,status:row.status,version:row.version,
    isNew:!!row.is_new,isUpdated:!!row.is_updated,result:parse(row.result),error:row.error,
    createdAt:row.created_at,updatedAt:row.updated_at,seenAt:row.seen_at};
}
export async function meta(db, key) {
  const row=await db.prepare('SELECT value,version FROM discovery_meta WHERE key=?').bind(key).first();
  return row?{value:parse(row.value,null),version:row.version}:null;
}
export async function setMeta(db,key,value,expectedVersion) {
  const stamp=now(),text=JSON.stringify(value);
  if (text.length>150000) throw new Error('Checkpoint section is too large. Save records in smaller sections.');
  const result=expectedVersion===0
    ? await db.prepare('INSERT OR IGNORE INTO discovery_meta(key,value,updated_at) VALUES(?,?,?)').bind(key,text,stamp).run()
    : await db.prepare('UPDATE discovery_meta SET value=?,version=version+1,updated_at=? WHERE key=? AND version=?').bind(text,stamp,key,expectedVersion).run();
  if (!result.meta.changes) throw new Error('This checkpoint changed. Reload its current version before retrying.');
  return {version:expectedVersion+1};
}
export function cleanFields(raw) {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) throw new Error('Event fields are required.');
  const allowed=['Title (internal)','StartDate','EndDate','StartTime','EndTime','Timezone','ExplicitQueer (Yes/No)',
    'Location','Description','Lineup_Raw','RawFlyerURL','Flyer_URL','Event_URL','Instagram_URL','Review_notes',
    'VenueID','ArtistIDs (comma-separated)','PartyID','HostCollectiveIDs (comma-separated)',
    'Title_Public (auto w/ emojis)','Status','Address (from Venue)','Neighborhood (from Venue)',
    'Publish_To_Web','Ticket_URL','Source_URL','PhotoURLs','SeriesPlan','SeriesEvidence','FlyerKind','FlyerScope',
    'MatchWarning','FlyerDesign','FlyerOptions','IgnoredDesigns','ArtworkDecision','SuggestedSeries'];
  const out={};
  for(const key of allowed) if(raw[key]!=null) {
    if(typeof raw[key]!=='string'||raw[key].length>50000) throw new Error('Invalid '+key+'.');
    if(key==='FlyerOptions'&&raw[key]){
      const list=JSON.parse(raw[key]);
      if(!Array.isArray(list)||list.some(v=>!v||typeof v.id!=='string'||typeof v.url!=='string'||
        !/^https:\/\//i.test(v.url)||!['event','series','schedule'].includes(v.kind)))throw Error('Invalid alternate flyer.');
    }
    if(key==='FlyerKind'&&raw[key]&&!['event','series','schedule'].includes(raw[key]))throw Error('Choose the type of artwork.');
    if((key==='SeriesPlan'||key==='SuggestedSeries')&&raw[key]){
      const plan=JSON.parse(raw[key]);
      if(!plan||!['weekly','fortnight','nth','last','day','custom'].includes(plan.rule)||
        [plan.dates,plan.skip].some(xs=>xs!==undefined&&(!Array.isArray(xs)||xs.length>100||xs.some(d=>!/^\d{4}-\d{2}-\d{2}$/.test(d)))))throw Error('Check the repeat schedule.');
    }
    out[key]=raw[key];
  }
  return out;
}
export async function normalizeItem(raw) {
  const kind=raw.kind==='correction'?'correction':'event';
  const fields=cleanFields(raw.fields || {}),date=String(raw.date || fields.StartDate || raw.Date || '');
  if(date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Use an ISO event date.');
  const changes={};
  for(const [key,value] of Object.entries(raw.changes||{})) {
    if(!CORRECTION_FIELDS.includes(key)||typeof value!=='string'||value.length>50000) throw new Error('Invalid correction field.');
    changes[key]=value;
  }
  let identity;
  if(raw.continueUndated && raw.discovery?.date==='' && raw.continueUndated===raw.discovery.id && /^[a-f0-9]{64}$/.test(raw.continueUndated)){
    identity={...validateIdentity({...raw.discovery,date:'2000-01-01'}),date:''};
  } else if(raw.discovery) identity=validateIdentity(raw.discovery);
  else if(date) identity=await discoveryIdentity({...fields,StartDate:date},kind,JSON.stringify(changes));
  else {
    // Undated leads stay visible, but can never be imported until dated.
    const id=await digest('undated|'+JSON.stringify([fields['Title (internal)'],fields.Location,fields.Event_URL]));
    identity={id,kind,date:'',aliases:[id]};
  }
  if(identity.kind!==kind || (identity.date!==date && !raw.continueUndated)) throw new Error('The discovery identity does not match this proposal.');
  const text=(key,max=6000)=>String(raw[key]||'').slice(0,max);
  const out={fields,changes,discovery:identity,eventId:text('eventId',128),title:text('title',1000)||fields['Title (internal)']||'',
    note:text('note'),readiness:text('readiness',500),sourceUrl:text('sourceUrl',3000)||fields.Instagram_URL||fields.Event_URL||'',
    listingUrl:text('listingUrl',3000),baseline:raw.baseline&&typeof raw.baseline==='object'?raw.baseline:null,
    selectedFields:[],runId:text('runId',128)};
  if(JSON.stringify(out).length>200000) throw new Error('Proposal is too large.');
  const content={...out};delete content.runId;
  return {id:identity.id,kind,date:identity.date,data:out,digest:await digest(JSON.stringify(content))};
}
export async function stage(db, items) {
  if(!Array.isArray(items)||items.length>10) throw new Error('Submit up to ten proposals per request.');
  const stamp=now(),statements=[],values=[];
  for(const raw of items){
    if(raw.recoveryFor){
      if(!/^[a-f0-9]{64}$/.test(raw.recoveryFor) || typeof raw.fields?.Flyer_URL!=='string' || !/^https:\/\//i.test(raw.fields.Flyer_URL) || raw.fields.Flyer_URL.length>3000)throw new Error('Invalid recovered flyer.');
      values.push({id:raw.recoveryFor,recoveryUrl:raw.fields.Flyer_URL});continue;
    }
    if(raw.continueUndated){
      const prior=await db.prepare('SELECT kind,date FROM discovery_items WHERE id=?').bind(raw.continueUndated).first();
      if(!prior || prior.kind!=='event' || prior.date!=='' || raw.discovery?.date!=='' || raw.discovery?.id!==raw.continueUndated || raw.kind!=='event')throw new Error('Undated proposal no longer available.');
    }
    let item=await normalizeItem(raw);
    // Pending listings keep their current artwork. Merge only new designs, including
    // concurrent suggestions from another source, never the owner's decisions.
    if(item.kind==='event'){
      const existing=await db.prepare('SELECT * FROM discovery_items WHERE id=?').bind(item.id).first();
      const earlier=values.find(v=>v.id===item.id);
      if(existing||earlier){
        const before=earlier?.data.fields||record(existing).fields,f={...item.data.fields};
        const options=new Map();
        for(const field of [before.FlyerOptions,f.FlyerOptions])if(field)for(const opt of JSON.parse(field)){
          if(opt?.id && /^https:\/\//.test(opt.url))options.set(opt.id,opt);
        }
        if(before.Flyer_URL){
          if(f.Flyer_URL&&f.Flyer_URL!==before.Flyer_URL&&f.FlyerDesign&&f.FlyerDesign!==before.FlyerDesign){
            options.set(f.FlyerDesign,{id:f.FlyerDesign,url:f.Flyer_URL,kind:f.FlyerKind||'event'});
          }
          for(const k of ['Flyer_URL','RawFlyerURL','FlyerKind','FlyerDesign']) {
            if(before[k])f[k]=before[k];else delete f[k];
          }
        }
        if(options.size)f.FlyerOptions=JSON.stringify([...options.values()]);
        if(existing?.decision==='INCLUDE'&&f.SeriesPlan&&f.SeriesPlan!==before.SeriesPlan){
          f.SuggestedSeries=f.SeriesPlan;delete f.SeriesPlan;
        }
        for(const k of ['SeriesPlan','SeriesEvidence','SuggestedSeries','MatchWarning'])if(!f[k]&&before[k])f[k]=before[k];
        item=await normalizeItem({...raw,fields:f});
      }
    }
    values.push(item);
  }
  for(const item of values) {
    if(item.recoveryUrl){
      statements.push(db.prepare(`UPDATE discovery_items SET data=json_set(data,'$.fields.Flyer_URL',?,'$.recoveredFlyer',?),is_updated=1,version=version+1,updated_at=?,seen_at=?
        WHERE id=? AND kind='event' AND status IN ('pending','failed') AND decision<>'EXCLUDE'
        AND NOT COALESCE(json_extract(result,'$.sheetSaved'),0) AND COALESCE(json_extract(data,'$.fields.Flyer_URL'),'')=''`).bind(item.recoveryUrl,item.recoveryUrl,stamp,stamp,item.id));
      continue;
    }
    statements.push(db.prepare(`INSERT INTO discovery_items(id,kind,date,data,digest,created_at,updated_at,seen_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=CASE WHEN COALESCE(json_extract(excluded.data,'$.fields.Flyer_URL'),'')=''
      AND json_extract(discovery_items.data,'$.recoveredFlyer') IS NOT NULL THEN json_set(excluded.data,'$.fields.Flyer_URL',json_extract(discovery_items.data,'$.recoveredFlyer'),'$.recoveredFlyer',json_extract(discovery_items.data,'$.recoveredFlyer')) ELSE excluded.data END,digest=excluded.digest,
      date=excluded.date,version=discovery_items.version+CASE WHEN discovery_items.digest<>excluded.digest THEN 1 ELSE 0 END,
      is_updated=CASE WHEN discovery_items.digest<>excluded.digest THEN 1 ELSE discovery_items.is_updated END,
      updated_at=CASE WHEN discovery_items.digest<>excluded.digest THEN excluded.updated_at ELSE discovery_items.updated_at END,
      seen_at=excluded.seen_at WHERE discovery_items.status NOT IN ('accepted','importing','ready','imported','existing')
      AND NOT COALESCE(json_extract(discovery_items.result,'$.sheetSaved'),0)`)
      .bind(item.id,item.kind,item.date,JSON.stringify(item.data),item.digest,stamp,stamp,stamp));
    statements.push(db.prepare('INSERT OR IGNORE INTO discovery_aliases(alias,item_id) SELECT value,? FROM json_each(?)')
      .bind(item.id,JSON.stringify(item.data.discovery.aliases)));
    statements.push(db.prepare(`UPDATE discovery_items SET decision=COALESCE((SELECT decision FROM discovery_decisions
      WHERE alias IN (SELECT value FROM json_each(?)) AND (kind=? OR decision IN ('WAIT','EXCLUDE'))
      AND (?='event' OR item_id=? OR decision IN ('WAIT','EXCLUDE')) ORDER BY updated_at DESC LIMIT 1),decision)
      WHERE id=? AND status NOT IN ('accepted','importing','ready','imported','existing')
      AND NOT COALESCE(json_extract(result,'$.sheetSaved'),0)`)
      .bind(JSON.stringify(item.data.discovery.aliases),item.kind,item.kind,item.id,item.id));
  }
  // At most ten proposals with eight aliases; split transaction groups to fit Free request limits.
  for(let i=0;i<statements.length;i+=35) await db.batch(statements.slice(i,i+35));
  return {staged:values.length,ids:values.map(v=>v.id)};
}
export async function listItems(db,body={}) {
  const view=String(body.view||'all'),limit=Math.min(50,Math.max(1,Number(body.limit)||25)),offset=Math.max(0,Number(body.offset)||0);
  const day=today(); let where=reviewScopeSQL,params=[day];
  if(view==='excluded') where+=" AND decision='EXCLUDE'";
  else if(view==='imported') where+=" AND status IN ('imported','existing')";
  else {
    where+=" AND decision<>'EXCLUDE' AND status NOT IN ('imported','existing')";
    if(view==='new') where+=' AND is_new=1';
    if(view==='updated') where+=' AND is_updated=1';
    if(view==='waiting') where+=" AND decision='WAIT'";
    if(view==='failed') where+=" AND (status='failed' OR error<>'')";
  }
  if(/^\d{4}-\d{2}-\d{2}$/.test(body.query||'')) {where+=` AND ${effectiveDateSQL}=?`;params.push(body.query);}
  else if(body.query) {where+=" AND (data LIKE ? OR edits LIKE ?)";params.push('%'+String(body.query).slice(0,150)+'%','%'+String(body.query).slice(0,150)+'%');}
  const [rows,count]=await db.batch([
    db.prepare(`SELECT * FROM discovery_items WHERE ${where} ORDER BY ${discoveryOrderSQL()} LIMIT ? OFFSET ?`).bind(...params,limit,offset),
    db.prepare(`SELECT COUNT(*) AS count FROM discovery_items WHERE ${where}`).bind(...params)
  ]);
  return {items:rows.results.map(record),total:count.results[0].count,offset,limit};
}
export async function saveItem(db,body) {
  if(!/^[a-f0-9]{64}$/.test(body.id||'')) throw new Error('Choose a proposal.');
  const row=await db.prepare('SELECT * FROM discovery_items WHERE id=?').bind(body.id).first();
  if(!row) throw new Error('Proposal not found.');
  if(row.version!==body.version) throw new Error('This proposal changed. Reload it before saving. Your edits have been retained in this page.');
  if(['accepted','imported','existing','importing','ready'].includes(row.status)||parse(row.result).sheetSaved) throw new Error('This proposal has already begun importing. Edit its existing Events record or retry its remaining steps.');
  const current=record(row), source=parse(row.data), previous=parse(row.edits);
  const edits={...previous,fields:{...previous.fields},changes:{...previous.changes}};
  for(const [group,values] of Object.entries({fields:cleanFields(body.fields||{}),changes:body.changes||{}})) {
    for(const [key,value] of Object.entries(values)) {
      if(group==='changes' && (!CORRECTION_FIELDS.includes(key)||typeof value!=='string'||value.length>50000))throw new Error('Invalid correction field.');
      // Older open tabs submit the whole form. An unchanged value does not establish ownership.
      if(body.patch===true || value!==(current[group]?.[key]??'')) edits[group][key]=value;
    }
    for(const key of body.restoreSource?.[group]||[]) delete edits[group][key];
  }
  if(edits.fields.StartDate && !/^\d{4}-\d{2}-\d{2}$/.test(edits.fields.StartDate))throw new Error('Use an ISO event date.');
  const changes={...source.changes,...edits.changes};
  const decision=body.decision||current.decision;
  if(!['WAIT','INCLUDE','EXCLUDE'].includes(decision))throw new Error('Choose Include, Wait or Exclude.');
  const selected=body.selectedFields??current.selectedFields;
  if(!Array.isArray(selected)||selected.some(k=>!Object.hasOwn(changes,k)))throw new Error('Select available correction fields.');
  if(current.kind==='correction'&&current.eventId&&decision==='INCLUDE'&&selected.includes('flyer')){
    const other=await db.prepare(`SELECT id FROM discovery_items WHERE id<>? AND kind='correction' AND decision='INCLUDE'
      AND status NOT IN ('imported','existing') AND upper(json_extract(data,'$.eventId'))=upper(?)
      AND EXISTS(SELECT 1 FROM json_each(edits,'$.selectedFields') WHERE value='flyer') LIMIT 1`).bind(row.id,current.eventId).first();
    if(other)throw Error('Another design is selected for this night. Set that suggestion to Decide later before choosing a different one.');
  }
  edits.selectedFields=selected;
  if(body.baseline && (body.baseline.eventId!==current.eventId || JSON.stringify(body.baseline).length>180000))throw new Error('Invalid listing comparison.');
  if(body.baseline && current.kind==='correction' && decision==='INCLUDE') edits.baseline=body.baseline;
  delete edits.effectiveDate;
  if(row.kind==='correction' && selected.includes('start') && changes.start) {
    const start=changes.start;
    if(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(start) && Number.isFinite(Date.parse(start))) {
      edits.effectiveDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(start));
    } else if(/^\d{4}-\d{2}-\d{2}T/.test(start)) edits.effectiveDate=start.slice(0,10);
  }
  const nonce=crypto.randomUUID();
  edits._nonce=nonce;
  const artOnly=current.kind==='correction' && (edits.fields.ArtworkDecision==='keep' ||
    current.fields.FlyerDesign || Object.keys(current.changes).every(key=>key==='flyer')&&current.changes.flyer);
  const stamp=now(),aliases=artOnly?[row.id]:current.discovery.aliases,statements=[db.prepare(`UPDATE discovery_items SET edits=?,decision=?,
    version=version+1,is_new=0,is_updated=0,error='',status='pending',updated_at=? WHERE id=? AND version=? AND status<>'importing'`)
    .bind(JSON.stringify(edits),decision,stamp,row.id,row.version)];
  // Include is intent here; a separate status records completed imports.
  const savedAliases=current.kind==='correction'&&decision!=='EXCLUDE'?[row.id]:aliases;
  for(const alias of savedAliases)statements.push(db.prepare(`INSERT INTO discovery_decisions(alias,item_id,kind,date,decision,updated_at)
    SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM discovery_items WHERE id=? AND json_extract(edits,'$._nonce')=?)
    ON CONFLICT(alias) DO UPDATE SET item_id=excluded.item_id,kind=excluded.kind,date=excluded.date,
    decision=excluded.decision,updated_at=excluded.updated_at`).bind(alias,row.id,row.kind,row.date,decision,stamp,row.id,nonce));
  if(decision!=='INCLUDE') statements.push(db.prepare(`UPDATE discovery_items SET decision=?,version=version+1,
    updated_at=? WHERE id<>? AND status NOT IN ('accepted','importing','ready','imported','existing')
    AND NOT COALESCE(json_extract(result,'$.sheetSaved'),0)
    AND id IN (SELECT item_id FROM discovery_aliases WHERE alias IN (SELECT value FROM json_each(?)))
    AND EXISTS(SELECT 1 FROM discovery_items WHERE id=? AND json_extract(edits,'$._nonce')=?)`)
    .bind(decision,stamp,row.id,JSON.stringify(aliases),row.id,nonce));
  const results=await db.batch(statements);
  if(!results[0].meta.changes)throw new Error('This proposal changed during saving. Reload before retrying.');
  return {counts:await reviewCounts(db),item:record({...row,edits:JSON.stringify(edits),decision,version:row.version+1,is_new:0,is_updated:0,status:'pending',error:'',updated_at:stamp})};
}
export async function reserveBudget(db,body) {
  if(typeof body.id!=='string'||!/^[-a-zA-Z0-9_:]{1,128}$/.test(body.id))throw new Error('A unique reservation ID is required.');
  const day=today(),amount=Number(body.amount);
  if(!Number.isFinite(amount)||amount<=0||amount>DAY_LIMIT)throw new Error('The daily actor budget is $0.59.');
  const stamp=now();
  const result=await db.prepare(`INSERT OR IGNORE INTO discovery_runs(id,day,status,reserved_usd,data,updated_at)
    SELECT ?,?,'reserved',?,'{}',? WHERE (SELECT COALESCE(SUM(COALESCE(actual_usd,reserved_usd)),0) FROM discovery_runs WHERE day=?) + ? <= 0.59000001`)
    .bind(body.id,day,amount,stamp,day,amount).run();
  const row=await db.prepare('SELECT * FROM discovery_runs WHERE id=?').bind(body.id).first();
  if(!row||row.day!==day||row.reserved_usd!==amount)throw new Error('The available daily actor budget is insufficient. Reuse saved runs.');
  return {reservation:row,created:!!result.meta.changes};
}
