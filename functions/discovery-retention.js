// Only disposable discovery work is eligible. Callers cannot supply keys, age or run IDs.
import {meta, now, setMeta} from './discovery-store.js';
import {readSnapshot} from './discovery-snapshot.js';

const DAY=86400000, LIMIT=100, STATUS='discovery-storage';
const identifiers = manifest => Object.values(manifest||{}).flatMap(section=>section.parts||[]);
const snapshotKeys = head => [...(head.indexParts||[]), 'snapshot:references:'+head.referencesHash,
  ...head.index.map(entry=>entry.key)];

// The age of an immutable part starts again when superseded, not when first written.
// Touch before publishing the new head: even an interrupted or racing write can
// only delay reclamation. The sweeper separately checks live references.
export async function retireParts(db,previous,next,prefix='') {
  if(!previous)return;
  const keys=value=>prefix?identifiers(value.manifest):snapshotKeys(value);
  const kept=new Set(keys(next));
  const removed=keys(previous).filter(key=>!kept.has(key)).map(key=>prefix+key);
  if(removed.length)await db.prepare('UPDATE discovery_meta SET updated_at=? WHERE key IN (SELECT value FROM json_each(?))')
    .bind(now(),JSON.stringify(removed)).run();
}

// CROSS JOIN fixes loop order: fetch the exact root by key before testing
// its JSON. Other discovery_meta entries can be opaque binary/text fragments.
const inactive=`EXISTS (SELECT 1 FROM discovery_meta c WHERE c.key='checkpoint'
  AND CASE WHEN json_valid(c.value) THEN json_type(c.value)='object'
      AND coalesce(json_extract(c.value,'$.activeRun'),'')<>r.id ELSE 0 END)`;
const delivered=`r.status IN ('delivered','delivered_with_coverage_gaps') AND ${inactive}`;

// Detach heavy sections in a single guarded update. A crash before deletion
// leaves only unreachable chunks, picked up by the next pass.
async function compact(db,cutoff) {
  const change=await db.prepare(`UPDATE discovery_meta SET
    value=json_set(json_remove(value,'$.manifest.inputs','$.manifest.media','$.manifest.review'),'$.state.archivedAt',?),
    version=version+1,updated_at=?
    WHERE key IN (SELECT m.key FROM discovery_runs r CROSS JOIN discovery_meta m ON m.key='pipeline:'||r.id||':state:0'
      WHERE ${delivered} AND r.updated_at<=? AND m.updated_at<=?
      AND json_extract(m.value,'$.state.phase')='complete'
      AND json_extract(m.value,'$.state.runId')=r.id
      AND (json_type(m.value,'$.manifest.inputs')='object' OR json_type(m.value,'$.manifest.media')='object'
           OR json_type(m.value,'$.manifest.review')='object') LIMIT 4)`)
    .bind(now(),now(),cutoff,cutoff).run();
  return change.meta.changes;
}

async function obsoleteParts(db,cutoff) {
  // Use only the five numbered namespaces of completed, non-active runs.
  // Build the live set once per DELETE, and check it in the same statement.
  return db.prepare(`DELETE FROM discovery_meta WHERE key IN (
    WITH roots AS MATERIALIZED (
      SELECT 'pipeline:'||r.id||':' AS prefix,json_extract(m.value,'$.manifest') AS sections
      FROM discovery_runs r CROSS JOIN discovery_meta m ON m.key='pipeline:'||r.id||':state:0'
      WHERE ${delivered} AND json_extract(m.value,'$.state.phase')='complete'
      AND json_extract(m.value,'$.state.runId')=r.id AND json_type(m.value,'$.manifest')='object'
    ), live AS MATERIALIZED (
      SELECT prefix||part.value AS key FROM roots,json_each(sections) section,json_each(CASE WHEN section.type='object' THEN section.value END,'$.parts') part
    )
    SELECT p.key FROM roots CROSS JOIN discovery_meta p
      ON p.key>=prefix AND p.key<prefix||char(65535)
    JOIN json_each('["inputs","media","review","venues","metrics"]') s
      ON p.key GLOB (prefix||s.value||':[0-9]*')
      AND substr(p.key,length(prefix||s.value||':')+1) NOT GLOB '*[^0-9]*'
    WHERE p.updated_at<=? AND p.key NOT IN (SELECT key FROM live) LIMIT ${LIMIT})`).bind(cutoff).run();
}

async function obsoleteSnapshots(db,cutoff) {
  const head=await readSnapshot(db);
  if(!head)return 0;
  const live=snapshotKeys(head.value);
  if(!head.value.referencesHash||live.some(key=>!key))throw new Error('Incomplete snapshot keys');
  const result=await db.prepare(`DELETE FROM discovery_meta WHERE key IN (
    SELECT m.key FROM discovery_meta m JOIN json_each('["events","calendar","intake","references","index"]') k
    ON substr(m.key,1,length(k.value)+10)='snapshot:'||k.value||':'
    WHERE m.key>='snapshot:' AND m.key<'snapshot;' AND m.updated_at<=?
    AND length(m.key)=length(k.value)+74 AND substr(m.key,-64) NOT GLOB '*[^0-9a-f]*'
    AND m.key NOT IN (SELECT value FROM json_each(?))
    AND EXISTS (SELECT 1 FROM discovery_meta WHERE key='snapshot-head' AND version=?) LIMIT ${LIMIT})`)
    .bind(cutoff,JSON.stringify(live),head.version).run();
  return result.meta.changes;
}

export function capacity(bytes) {
  if(!Number.isFinite(bytes)||bytes<=0)return {bytes:null,level:'unknown'};
  const ratio=bytes/500000000;
  return {bytes,percent:Math.round(ratio*1000)/10,level:ratio>=.85?'critical':ratio>=.7?'warning':'ok'};
}

export async function sweepStorage(db) {
  const at=now(), cutoff=days=>new Date(Date.parse(at)-days*DAY).toISOString();
  const prior=await meta(db,STATUS);
  let step='archiving delivered journals';
  try {
    const archived=await compact(db,cutoff(7));
    step='removing obsolete snapshots';
    const snapshots=await obsoleteSnapshots(db,cutoff(2));
    step='removing abandoned uploads';
    const fragments=(await db.prepare(`DELETE FROM discovery_meta WHERE key IN
      (SELECT key FROM discovery_meta WHERE (key GLOB 'frame:*' OR key GLOB 'image:*') AND updated_at<=? LIMIT ${LIMIT})`)
      .bind(cutoff(2)).run()).meta.changes;
    step='cleaning unreferenced journal parts';
    const result=await obsoleteParts(db,cutoff(7)), parts=result.meta.changes;
    const more=archived===4||Math.max(parts,fragments,snapshots)===LIMIT;
    const status={at,more,archived,parts,snapshots,fragments,...capacity(result.meta.size_after)};
    step='confirming storage status';
    await setMeta(db,STATUS,status,prior?.version||0);
    return status;
  } catch(error) {
    // A full D1 may also reject this alert. The client must always stop and notify.
    try{await setMeta(db,STATUS,{at,level:'failed',step},prior?.version||0);}catch{}
    throw new Error('Discovery storage cleanup failed while '+step+'. Do not start collection. '+error.message);
  }
}
