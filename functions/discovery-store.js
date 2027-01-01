import {hasCopy,draftDescription} from '../shared/discovery-description.js';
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
// The collection job retains one identity per source/design. Admin groups only
// editable corrections for the same occurrence. In-flight receipts stay frozen.
export const reviewUnitSQL = "COALESCE(json_extract(edits,'$.reviewId'),id)";
const eventKeySQL = "upper(trim(json_extract(data,'$.eventId')))";
const editableSQL = "status IN ('pending','failed') AND NOT COALESCE(json_extract(result,'$.sheetSaved'),0) AND NOT COALESCE(json_extract(result,'$.calendarCreated'),0)";
// Save the decision immediately, but keep this review card in its original
// page and filters until the owner submits. Historical exclusions stay hidden.
const pendingExclusionSQL = "decision='EXCLUDE' AND json_extract(edits,'$.excludeOnAdd') IS NOT NULL";
const visibleSQL = "(decision<>'EXCLUDE' OR json_extract(edits,'$.excludeOnAdd') IS NOT NULL)";
function decisionEditsSQL(value,decision) {
  return decision==='EXCLUDE'
    ? `json_set(${value},'$.excludeOnAdd',COALESCE(json_extract(edits,'$.excludeOnAdd'),NULLIF(decision,'EXCLUDE')))`
    : `json_remove(${value},'$.excludeOnAdd')`;
}
function reviewFlagsSQL(decision) {
  return decision==='EXCLUDE' ? '' : "is_new=0,is_updated=0,error='',status='pending',";
}
export async function applyExclusions(db) {
  const result=await db.prepare(`UPDATE discovery_items SET edits=json_remove(edits,'$.excludeOnAdd'),
    is_new=0,is_updated=0,version=version+1,updated_at=? WHERE ${pendingExclusionSQL} AND ${editableSQL}`).bind(now()).run();
  return result.meta.changes;
}
const cardKeySQL = `CASE WHEN kind='correction' AND ${eventKeySQL}<>'' AND ${editableSQL} AND ${visibleSQL}
  THEN 'event:'||${eventKeySQL} ELSE ${reviewUnitSQL} END`;
const distinct = values => [...new Set(values.filter(Boolean))];
const memberVersions = rows => Object.fromEntries(rows.map(r=>[r.id,r.version]).sort(([a],[b])=>a.localeCompare(b)));

// Build a temporary source row. The owner's edits to the combined review live
// on its head, never in the evidence supplied by a later collection.
function reviewRow(rows) {
  if(rows.length===1) return rows[0];
  const parts=rows.map(row=>({row,item:record(row),edits:parse(row.edits)}));
  const rank=p=>{
    const saved=p.edits.card || p.edits.reviewId===p.row.id;
    if(p.item.decision==='INCLUDE')return saved?0:1;
    return saved?2:p.item.changes.flyer?4:3;
  };
  parts.sort((a,b)=>rank(a)-rank(b)||a.row.created_at.localeCompare(b.row.created_at)||a.row.id.localeCompare(b.row.id));
  const head=parts[0], items=parts.map(p=>p.item), first=head.item;
  const approved=items.filter(i=>i.decision==='INCLUDE');
  const selectedFields=distinct((approved.length?approved:items).flatMap(i=>i.selectedFields));
  const keys=distinct(items.flatMap(i=>Object.keys(i.changes)));
  const changes={}, alternatives={}, flyerChoices=[], sourceValues={};
  for(const key of keys) {
    const providers=items.filter(i=>Object.hasOwn(i.changes,key));
    const chosen=providers.find(i=>i.decision==='INCLUDE' && i.selectedFields.includes(key))
      || providers.find(i=>Object.hasOwn(i.sourceValues.changes||{},key))
      || providers.find(i=>i.selectedFields.includes(key)) || providers[0];
    changes[key]=chosen.changes[key];
    if(Object.hasOwn(chosen.sourceValues.changes||{},key)) (sourceValues.changes||={})[key]=chosen.sourceValues.changes[key];
    const variants=[...new Set(providers.map(i=>i.changes[key]))];
    if(key!=='flyer' && variants.length>1) alternatives[key]=variants;
  }
  const sources=distinct(items.flatMap(i=>[i.sourceUrl,i.fields.Instagram_URL,i.fields.Event_URL]));
  sources.sort((a,b)=>Number(/instagram\.com|instagr\.am/i.test(b))-Number(/instagram\.com|instagr\.am/i.test(a)));
  for(const i of items) {
    const f=i.fields;
    const add=(url,kind,id,raw,saved)=>{
      if(!url||flyerChoices.some(c=>c.url===url||id&&id===c.id))return;
      flyerChoices.push({url,kind:kind||'event',id:id||'',raw:raw||'',saved:!!saved,source:i.sourceUrl});
    };
    if(i.changes.flyer && i.changes.flyer!==f.Flyer_URL) add(i.changes.flyer,f.FlyerKind);
    add(f.Flyer_URL,f.FlyerKind,f.FlyerDesign,f.RawFlyerURL,true);
    for(const option of parse(f.FlyerOptions,[])) add(option.url,option.kind,option.id,'',true);
  }
  if(!Object.hasOwn(changes,'flyer')&&flyerChoices.length)changes.flyer=flyerChoices[0].url;
  const data={...parse(head.row.data),changes,selectedFields,sources,flyerChoices,alternatives,
    members:rows.map(({id,version})=>({id,version})).sort((a,b)=>a.id.localeCompare(b.id)),
    sourceUrl:sources[0]||'',note:distinct(items.map(i=>i.note)).join('\n'),
    readiness:distinct(items.map(i=>i.readiness)).join('\n'),baseline:first.baseline,
    fields:{...first.fields,MatchWarning:distinct(items.map(i=>i.fields.MatchWarning)).join('\n')}};
  const edits=head.edits.card||{};
  const owner=items.find(i=>i.changes.flyer===changes.flyer);
  if(owner?.fields.FlyerScope)data.fields.FlyerScope=owner.fields.FlyerScope;
  return {...head.row,data:JSON.stringify(data),edits:JSON.stringify(edits),
    aggregate:{sourceValues,recommendedFields:distinct(items.flatMap(i=>i.recommendedFields))},
    is_new:+items.some(i=>i.isNew),is_updated:+items.some(i=>i.isUpdated),
    decision:approved.length?'INCLUDE':first.decision,error:distinct(items.map(i=>i.error)).join('\n')};
}

function chooseArtwork(item) {
  const fields=item.fields, match=item.flyerChoices.find(c=>c.url===item.changes.flyer);
  fields.Flyer_URL=match?.saved?match.url:'';
  fields.FlyerKind=match?.kind||'event';
  fields.FlyerDesign=match?.id||'';
  fields.RawFlyerURL=match?.raw||'';
  if(fields.FlyerKind==='schedule')fields.FlyerScope='This occurrence';
  return item;
}
export function reviewRecord(rows) {
  const row=reviewRow(rows),item=record(row);
  if(!row.aggregate)return item;
  item.recommendedFields=row.aggregate.recommendedFields;
  if(row.aggregate.sourceValues.changes)item.sourceValues.changes={...item.sourceValues.changes,...row.aggregate.sourceValues.changes};
  if(item.sourceValues.changes){
    for(const [key,source] of Object.entries(item.sourceValues.changes)){
      if(source===item.changes[key] || (key==='flyer' && item.flyerChoices.some(c=>c.url===item.changes.flyer)))delete item.sourceValues.changes[key];
    }
    if(!Object.keys(item.sourceValues.changes).length)delete item.sourceValues.changes;
  }
  return chooseArtwork(item);
}

// Match any source, but return its entire card. Rank cards before the page cut.
// The window carries only IDs and sort positions, not the listing snapshots.
async function reviewPage(db,scope,params,match,filters,limit,offset) {
  const index=`WITH members AS (
    SELECT id,${cardKeySQL} AS card,ROW_NUMBER() OVER (ORDER BY ${discoveryOrderSQL()}) AS pos,
      CASE WHEN ${match} THEN 1 ELSE 0 END AS hit FROM discovery_items WHERE ${scope}
  ), cards AS (SELECT card,MIN(pos) AS pos FROM members GROUP BY card HAVING MAX(hit)=1)`;
  const args=[...filters,...params];
  const [rows,count]=await db.batch([
    db.prepare(`SELECT i.*,page.card FROM (${index}
      SELECT m.id,c.card,c.pos FROM members m JOIN (SELECT * FROM cards ORDER BY pos LIMIT ? OFFSET ?) c ON c.card=m.card
    ) page JOIN discovery_items i ON i.id=page.id ORDER BY page.pos,i.id`).bind(...args,limit,offset),
    db.prepare(`SELECT COUNT(DISTINCT ${cardKeySQL}) AS count FROM discovery_items WHERE ${scope} AND ${match}`).bind(...params,...filters)
  ]);
  const groups=new Map();
  for(const row of rows.results) {
    if(!groups.has(row.card))groups.set(row.card,[]);
    groups.get(row.card).push(row);
  }
  return {items:[...groups.values()].map(reviewRecord),total:count.results[0].count,offset,limit};
}

export function reviewCounts(db) {
  return db.prepare(`SELECT COUNT(DISTINCT ${cardKeySQL}) AS total, COUNT(DISTINCT CASE WHEN decision='INCLUDE' THEN ${cardKeySQL} END) AS selected,
    COUNT(DISTINCT CASE WHEN ${pendingExclusionSQL} THEN ${cardKeySQL} END) AS excluding,
    COUNT(DISTINCT CASE WHEN status='failed' OR error<>'' THEN ${cardKeySQL} END) AS failed FROM discovery_items
    WHERE ${reviewScopeSQL} AND ${visibleSQL} AND status NOT IN ('imported','existing')`).bind(today()).first();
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
function eventFlyer(fields, id) {
  return {id:fields.FlyerDesign||id,url:fields.Flyer_URL||fields.RawFlyerURL,kind:fields.FlyerKind||'event',
    raw:fields.RawFlyerURL||'',saved:!!fields.Flyer_URL};
}
export function record(row) {
  const source = parse(row.data), edits = parse(row.edits);
  const sourceValues = {};
  const fields={...source.fields,...edits.fields};
  if(row.kind==='event' && ['pending','failed'].includes(row.status) && !parse(row.result).sheetSaved &&
     !Object.hasOwn(edits.fields||{},'Description') && !hasCopy(fields.Description)) fields.Description=draftDescription(fields);
  // Swapping a pending event's flyer must leave the earlier design available
  // on reload and when a later delivery adds another option.
  if(row.kind==='event' && fields.FlyerOptions && (fields.Flyer_URL||fields.RawFlyerURL)){
    const options=parse(fields.FlyerOptions,[]);
    const old=eventFlyer(source.fields,row.id);
    if(old.url && old.url!==(fields.Flyer_URL||fields.RawFlyerURL) && !options.some(o=>o.url===old.url))options.push(old);
    fields.FlyerOptions=JSON.stringify(options);
  }
  // Legacy saves have no per-field history. Surface differences without dropping owner edits.
  for (const group of ['fields','changes']) {
    const values = Object.fromEntries(Object.keys(edits[group] || {}).filter(key =>
      (source[group]?.[key] ?? '') !== edits[group][key]).map(key => [key, source[group]?.[key] ?? '']));
    if (Object.keys(values).length) sourceValues[group] = values;
  }
  const date = edits.effectiveDate ?? edits.fields?.StartDate ?? (source.fields?.StartDate || row.date);
  return {...source, id:row.id, kind:row.kind, date, sourceValues,
    fields, changes:{...source.changes,...edits.changes},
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
      if(!plan||!['daily','weekdays','yearly','weekly','fortnight','nth','last','day','custom'].includes(plan.rule)||
        (plan.interval!==undefined && (!Number.isInteger(plan.interval)||plan.interval<1||plan.interval>99))||
        (plan.weekdays!==undefined && (plan.rule!=='weekly'||!Array.isArray(plan.weekdays)||!plan.weekdays.length||plan.weekdays.length>7||
          plan.weekdays.some(d=>!Number.isInteger(d)||d<0||d>6)))||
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
        if(!hasCopy(f.Description) && hasCopy(existing && parse(existing.data).fields?.Description))
          f.Description=parse(existing.data).fields.Description;
        const options=new Map();
        for(const field of [before.FlyerOptions,f.FlyerOptions])if(field)for(const opt of JSON.parse(field)){
          if(opt?.id && /^https:\/\//.test(opt.url))options.set(opt.id,opt);
        }
        if(!before.Flyer_URL && before.RawFlyerURL){
          if(!f.RawFlyerURL && !f.Flyer_URL){
            for(const k of ['RawFlyerURL','FlyerKind','FlyerDesign'])if(before[k])f[k]=before[k];
          }else if(f.RawFlyerURL!==before.RawFlyerURL && f.Flyer_URL!==before.RawFlyerURL &&
                   (!before.FlyerDesign || before.FlyerDesign!==f.FlyerDesign)){
            const old=eventFlyer(before,item.id);
            options.set(old.id,old);
          }
        }
        if(before.Flyer_URL){
          const url=f.Flyer_URL||f.RawFlyerURL;
          if(url && url!==before.Flyer_URL && url!==before.RawFlyerURL && (!f.FlyerDesign || f.FlyerDesign!==before.FlyerDesign)){
            const next=eventFlyer(f,f.FlyerDesign||await digest(url));
            options.set(next.id,next);
          }else if(f.RawFlyerURL && (f.Flyer_URL===before.Flyer_URL || (f.FlyerDesign && f.FlyerDesign===before.FlyerDesign))){
            before.RawFlyerURL=f.RawFlyerURL;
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
      AND NOT COALESCE(json_extract(discovery_items.result,'$.sheetSaved'),0)
      AND NOT (decision='INCLUDE' AND json_extract(edits,'$.reviewId') IS NOT NULL)`)
      .bind(item.id,item.kind,item.date,JSON.stringify(item.data),item.digest,stamp,stamp,stamp));
    statements.push(db.prepare('INSERT OR IGNORE INTO discovery_aliases(alias,item_id) SELECT value,? FROM json_each(?)')
      .bind(item.id,JSON.stringify(item.data.discovery.aliases)));
    statements.push(db.prepare(`UPDATE discovery_items SET decision=COALESCE((SELECT decision FROM discovery_decisions
      WHERE alias IN (SELECT value FROM json_each(?)) AND (kind=? OR decision IN ('WAIT','EXCLUDE'))
      AND (?='event' OR item_id=? OR decision IN ('WAIT','EXCLUDE')) ORDER BY updated_at DESC LIMIT 1),decision)
      WHERE id=? AND json_extract(edits,'$.reviewId') IS NULL AND status NOT IN ('accepted','importing','ready','imported','existing')
      AND json_extract(edits,'$.excludeOnAdd') IS NULL AND NOT COALESCE(json_extract(result,'$.sheetSaved'),0)`)
      .bind(JSON.stringify(item.data.discovery.aliases),item.kind,item.kind,item.id,item.id));
  }
  // At most ten proposals with eight aliases; split transaction groups to fit Free request limits.
  for(let i=0;i<statements.length;i+=35) await db.batch(statements.slice(i,i+35));
  return {staged:values.length,ids:values.map(v=>v.id)};
}
export async function listItems(db,body={}) {
  const view=String(body.view||'all'),limit=Math.min(50,Math.max(1,Number(body.limit)||25)),offset=Math.max(0,Number(body.offset)||0);
  const day=today(); let where=reviewScopeSQL,params=[day];
  if(view==='excluded') where+=" AND decision='EXCLUDE' AND json_extract(edits,'$.excludeOnAdd') IS NULL";
  else if(view==='imported') where+=" AND status IN ('imported','existing')";
  else {
    where+=` AND ${visibleSQL} AND status NOT IN ('imported','existing')`;
  }
  const scope=where, match=[],filters=[];
  if(view==='new') match.push('is_new=1');
  if(view==='updated') match.push('is_updated=1');
  if(view==='waiting') match.push("(decision='WAIT' OR (decision='EXCLUDE' AND json_extract(edits,'$.excludeOnAdd')='WAIT'))");
  if(view==='failed') match.push("(status='failed' OR error<>'')");
  if(/^\d{4}-\d{2}-\d{2}$/.test(body.query||'')) {match.push(`${effectiveDateSQL}=?`);filters.push(body.query);}
  else if(body.query) {match.push("(data LIKE ? OR edits LIKE ?)");filters.push('%'+String(body.query).slice(0,150)+'%','%'+String(body.query).slice(0,150)+'%');}
  if(body.groupCorrections)return reviewPage(db,scope,params,match.join(' AND ')||'1',filters,limit,offset);
  if(match.length){where+=' AND '+match.join(' AND ');params.push(...filters);}
  const [rows,count]=await db.batch([
    db.prepare(`SELECT * FROM discovery_items WHERE ${where} ORDER BY ${discoveryOrderSQL()} LIMIT ? OFFSET ?`).bind(...params,limit,offset),
    db.prepare(`SELECT COUNT(*) AS count FROM discovery_items WHERE ${where}`).bind(...params)
  ]);
  return {items:rows.results.map(record),total:count.results[0].count,offset,limit};
}
function prepareEdits(row,body) {
  const current=record(row), source=parse(row.data), previous=parse(row.edits);
  const edits={...previous,fields:{...previous.fields},changes:{...previous.changes}};
  for(const [group,values] of Object.entries({fields:cleanFields(body.fields||{}),changes:body.changes||{}})) {
    for(const [key,value] of Object.entries(values)) {
      if(group==='changes' && (!CORRECTION_FIELDS.includes(key)||typeof value!=='string'||value.length>50000))throw new Error('Invalid correction field.');
      // Older open tabs submit the whole form. An unchanged value does not establish ownership.
      if(body.patch===true || value!==(current[group]?.[key]??'')) edits[group][key]=value;
    }
    for(const key of body.restoreSource?.[group]||[]) {
      delete edits[group][key];
      const original=row.aggregate?.sourceValues[group];
      if(original && Object.hasOwn(original,key))edits[group][key]=original[key];
    }
  }
  if(edits.fields.StartDate && !/^\d{4}-\d{2}-\d{2}$/.test(edits.fields.StartDate))throw new Error('Use an ISO event date.');
  const changes={...source.changes,...edits.changes};
  const decision=body.decision||current.decision;
  if(!['WAIT','INCLUDE','EXCLUDE'].includes(decision))throw new Error('Choose Include, Wait or Exclude.');
  const selected=body.selectedFields??current.selectedFields;
  if(!Array.isArray(selected)||selected.some(k=>!Object.hasOwn(changes,k)))throw new Error('Select available correction fields.');
  edits.selectedFields=selected;
  if(body.baseline && (String(body.baseline.eventId||'').toUpperCase()!==String(current.eventId||'').toUpperCase() || JSON.stringify(body.baseline).length>180000))throw new Error('Invalid listing comparison.');
  if(body.baseline && current.kind==='correction' && decision==='INCLUDE') edits.baseline=body.baseline;
  delete edits.effectiveDate;
  if(row.kind==='correction' && selected.includes('start') && changes.start) {
    const start=changes.start;
    if(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(start) && Number.isFinite(Date.parse(start))) {
      edits.effectiveDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(start));
    } else if(/^\d{4}-\d{2}-\d{2}T/.test(start)) edits.effectiveDate=start.slice(0,10);
  }
  return {current,edits,changes,selected,decision};
}

// Validate the entire membership, not just the visible head. Use the same
// compare-and-swap for saves and import claims so concurrent tabs cannot
// partially change the choices on one card.
export const versionsSQL = `id IN (SELECT key FROM json_each(?)) AND NOT EXISTS (
  SELECT 1 FROM json_each(?) expected LEFT JOIN discovery_items actual ON actual.id=expected.key
  WHERE actual.id IS NULL OR actual.version<>expected.value OR actual.status='importing' AND actual.lease_until>=?
)`;

// A previously saved card has one receipt. Also coalesce pre-upgrade approvals
// when they agree. Waiting sources never enter an import just by sharing an ID.
export async function selectedReviews(db) {
  const {results}=await db.prepare(`SELECT id,version,${cardKeySQL} AS card FROM discovery_items
    WHERE decision='INCLUDE' AND id=${reviewUnitSQL} AND ${reviewScopeSQL} AND status NOT IN ('imported','existing')
    ORDER BY ${discoveryOrderSQL()}`).bind(today()).all();
  const byCard=new Map();
  for(const {id,version,card} of results){
    if(!byCard.has(card))byCard.set(card,{id,version});
    else (byCard.get(card).related||=[]).push({id,version});
  }
  return [...byCard.values()];
}

export async function importReviews(db,requests) {
  const ids=requests.flatMap(r=>[r,...(r.related||[])].map(x=>x.id));
  if(new Set(ids).size!==ids.length||ids.some(id=>!/^[a-f0-9]{64}$/.test(id)))throw Error('Choose distinct saved reviews.');
  const {results}=await db.prepare(`SELECT *,${reviewUnitSQL} AS unit,${cardKeySQL} AS cardKey FROM discovery_items
    WHERE ${reviewUnitSQL} IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all();
  const groups=new Map();
  for(const row of results){
    if(!groups.has(row.unit))groups.set(row.unit,[]);
    groups.get(row.unit).push(row);
  }
  const byId=new Map();
  for(const request of requests) {
    const units=[request,...(request.related||[])],rows=units.flatMap(x=>groups.get(x.id)||[]);
    if(!rows.length||units.some(x=>!rows.some(r=>r.id===x.id&&r.version===x.version)))continue;
    if(rows.some(r=>r.cardKey!==rows[0].cardKey || r.decision!=='INCLUDE'))continue;
    const item=reviewRecord(rows);
    if(units.length>1){
      const selected=units.map(x=>reviewRecord(groups.get(x.id)));
      if(selected.some(i=>i.kind!=='correction' || i.status!=='pending' || i.members ||
          i.baseline?.revision!==item.baseline?.revision || i.baseline?.calendar?.etag!==item.baseline?.calendar?.etag ||
          i.selectedFields.some(k=>i.changes[k]!==item.changes[k] || i.baseline?.fields?.[k]!==item.baseline?.fields?.[k])))
        throw Error('Saved corrections disagree. Review '+item.title+' and confirm Include once.');
      // Keep the receipt ID stable through both phases, regardless of sort order.
      item.id=request.id;item.version=request.version;
    } else if(item.id!==request.id)continue;
    if(item.kind==='correction' && !item.selectedFields.includes('flyer')){
      for(const k of ['Flyer_URL','RawFlyerURL','FlyerKind','FlyerDesign','FlyerScope','FlyerOptions'])delete item.fields[k];
    }
    byId.set(request.id,{item,versions:JSON.stringify(memberVersions(rows)),rows});
  }
  return byId;
}

async function saveReview(db,body) {
  const stale=()=>new Error('These suggestions changed. Refresh the inbox before saving this event.');
  if(!Array.isArray(body.members)||body.members.length<2||body.members.some(m=>!m||!/^[a-f0-9]{64}$/.test(m.id)||!Number.isInteger(m.version)))throw stale();
  const {results:rows}=await db.prepare(`SELECT * FROM discovery_items WHERE ${cardKeySQL}=
    (SELECT ${cardKeySQL} FROM discovery_items WHERE id=?) AND ${reviewScopeSQL}`).bind(body.id,today()).all();
  if(rows.length!==body.members.length || JSON.stringify(memberVersions(rows))!==JSON.stringify(memberVersions(body.members)) ||
      rows.some(r=>r.kind!=='correction'||!['pending','failed'].includes(r.status)||parse(r.result).sheetSaved||parse(r.result).calendarCreated))throw stale();
  const row=reviewRow(rows);
  if(row.id!==body.id || row.version!==body.version)throw stale();
  const {edits,decision,changes}=prepareEdits(row,body);
  if(decision==='INCLUDE' && (!edits.selectedFields.length||!edits.baseline))throw Error('Compare this listing and choose at least one change.');
  // Pin approved values even if a later collection updates the same source.
  if(decision==='INCLUDE')for(const k of edits.selectedFields)edits.changes[k]=changes[k];
  const stamp=now(),versions=JSON.stringify(memberVersions(rows)),nonce=crypto.randomUUID();
  const date=edits.effectiveDate||parse(row.data).fields.StartDate||row.date;
  const [saved]=await db.batch([
    db.prepare(`UPDATE discovery_items SET edits=${decisionEditsSQL(`json_set(
      CASE WHEN id=? THEN json_set(edits,'$.card',json(?)) ELSE json_remove(edits,'$.card') END,
      '$.reviewId',?,'$.effectiveDate',?,'$._nonce',?)`,decision)},
      decision=?,version=version+1,${reviewFlagsSQL(decision)}updated_at=?
      WHERE ${versionsSQL}`)
      .bind(row.id,JSON.stringify(edits),row.id,date,nonce,decision,stamp,versions,versions,Date.now()),
    db.prepare(`INSERT INTO discovery_decisions(alias,item_id,kind,date,decision,updated_at)
      SELECT id,id,kind,date,decision,updated_at FROM discovery_items
      WHERE id IN (SELECT key FROM json_each(?)) AND json_extract(edits,'$._nonce')=?
      ON CONFLICT(alias) DO UPDATE SET item_id=excluded.item_id,kind=excluded.kind,date=excluded.date,
        decision=excluded.decision,updated_at=excluded.updated_at`).bind(versions,nonce)
  ]);
  if(saved.meta.changes!==rows.length)throw stale();
  const item=reviewRecord(rows.map(r=>({...r,decision,version:r.version+1,is_new:0,is_updated:0,status:'pending',error:'',updated_at:stamp,
    edits:JSON.stringify({...parse(r.edits),reviewId:row.id,card:r.id===row.id?edits:undefined,effectiveDate:date})})));
  return {counts:await reviewCounts(db),item};
}

export async function saveItem(db,body) {
  if(!/^[a-f0-9]{64}$/.test(body.id||'')) throw new Error('Choose a proposal.');
  if(body.members)return saveReview(db,body);
  const row=await db.prepare('SELECT * FROM discovery_items WHERE id=?').bind(body.id).first();
  if(!row) throw new Error('Proposal not found.');
  if(row.version!==body.version) throw new Error('This proposal changed. Reload it before saving. Your edits have been retained in this page.');
  if(['accepted','imported','existing','importing','ready'].includes(row.status)||parse(row.result).sheetSaved) throw new Error('This proposal has already begun importing. Edit its existing Events record or retry its remaining steps.');
  if(parse(row.edits).reviewId)throw Error('This event has a combined review. Refresh the inbox before saving.');
  const {current,edits,selected,decision}=prepareEdits(row,body);
  if(current.kind==='correction'&&current.eventId&&decision==='INCLUDE'&&selected.includes('flyer')){
    const other=await db.prepare(`SELECT id FROM discovery_items WHERE id<>? AND kind='correction' AND decision='INCLUDE'
      AND status NOT IN ('imported','existing') AND upper(json_extract(data,'$.eventId'))=upper(?)
      AND EXISTS(SELECT 1 FROM json_each(edits,'$.selectedFields') WHERE value='flyer') LIMIT 1`).bind(row.id,current.eventId).first();
    if(other)throw Error('Another design is selected for this night. Set that suggestion to Decide later before choosing a different one.');
  }
  const nonce=crypto.randomUUID();
  edits._nonce=nonce;
  const artOnly=current.kind==='correction' && (edits.fields.ArtworkDecision==='keep' ||
    current.fields.FlyerDesign || Object.keys(current.changes).every(key=>key==='flyer')&&current.changes.flyer);
  const stamp=now(),aliases=artOnly?[row.id]:current.discovery.aliases,statements=[db.prepare(`UPDATE discovery_items SET edits=${decisionEditsSQL("?",decision)},decision=?,
    version=version+1,${reviewFlagsSQL(decision)}updated_at=? WHERE id=? AND version=? AND status<>'importing'`)
    .bind(JSON.stringify(edits),decision,stamp,row.id,row.version)];
  // Include is intent here; a separate status records completed imports.
  const savedAliases=current.kind==='correction'&&decision!=='EXCLUDE'?[row.id]:aliases;
  for(const alias of savedAliases)statements.push(db.prepare(`INSERT INTO discovery_decisions(alias,item_id,kind,date,decision,updated_at)
    SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM discovery_items WHERE id=? AND json_extract(edits,'$._nonce')=?)
    ON CONFLICT(alias) DO UPDATE SET item_id=excluded.item_id,kind=excluded.kind,date=excluded.date,
    decision=excluded.decision,updated_at=excluded.updated_at`).bind(alias,row.id,row.kind,row.date,decision,stamp,row.id,nonce));
  if(decision!=='INCLUDE') statements.push(db.prepare(`UPDATE discovery_items SET edits=${decisionEditsSQL("edits",decision)},decision=?,version=version+1,
    updated_at=? WHERE id<>? AND json_extract(edits,'$.reviewId') IS NULL AND status NOT IN ('accepted','importing','ready','imported','existing')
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
