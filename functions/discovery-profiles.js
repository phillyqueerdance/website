// Only the authenticated Admin needs account links. A new reservation, a roster
// refresh, or a late edit to a previous run must not displace the latest scrape.
export async function latestProfileCheck(db) {
  const row=await db.prepare(`SELECT r.day, json_extract(m.value,'$.state.collection.status') AS status,
    json_extract(m.value,'$.state.collection.profileCoverage') AS coverage
    FROM discovery_runs r CROSS JOIN discovery_meta m ON m.key='pipeline:'||r.id||':state:0'
    WHERE json_extract(CASE WHEN json_valid(m.value) THEN m.value END,'$.state.collection.actorRunId') IS NOT NULL
    AND (json_extract(m.value,'$.state.collection.finishedAt') IS NOT NULL OR
         json_type(m.value,'$.state.collection.profileCoverage')='object')
    ORDER BY r.day DESC, json_extract(m.value,'$.state.collection.finishedAt') DESC LIMIT 1`).first();
  if(!row)return null;
  const data=JSON.parse(row.coverage||'{}')||{};
  const names=(...keys)=>[...new Set(keys.flatMap(k=>Array.isArray(data[k])?data[k]:[])
    .filter(n=>typeof n==='string').map(n=>n.trim().replace(/^@/,'').toLowerCase())
    .filter(n=>/^(?!.*\.\.)[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$/.test(n)))].sort();
  const inaccessible=names('notFoundProfiles','notScrapedProfiles','failedProfiles','stalledProfiles','inaccessibleProfiles');
  return {day:row.day,status:row.status,reported:!!row.coverage,inaccessible,
    unavailableCount:Math.max(inaccessible.length,['notFound','notScraped','failed','stalled'].reduce((n,k)=>n+(Number(data[k])||0),0)),
    possibleGaps:names('possibleFivePostDepthGaps','possibleDepthGaps'),
    privateOrEmpty:names('privateOrEmptyProfiles'),privateOrEmptyCount:Number(data.privateOrEmpty)||0,capped:!!data.capped};
}
