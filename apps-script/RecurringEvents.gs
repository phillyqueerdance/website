/**
 * Queer Dance Philly 7.5.1 · recurring events and flyer inheritance.
 * Install alongside Core, DiscoveryInbox and Imports. Run setup once from QDP.
 * Dates in Events are Calendar occurrences. No parent event is a listing.
 */
const QRS_RULES_ = Object.freeze({
  daily:'Daily', weekdays:'Every weekday (Monday to Friday)', yearly:'Annually',
  weekly:'Weekly', fortnight:'Every other week', nth:'Monthly by weekday',
  last:'Monthly on last weekday', day:'Monthly by date', custom:'Custom dates'
});
const QRS_SCOPES_ = ['This occurrence','Entire series','This and following','No flyer','Use series flyer','Temporary schedule'];
const QRS_COLS_ = ['Repeat','FlyerScope','SeriesID','SeriesOriginalStart','SeriesFlyer','FlyerKind','SeriesPlan'];

function qrsMenu_(ui) {
  return ui.createMenu('Recurring events')
    .addItem('Set up recurring events','qdpRecurringSetup')
    .addItem('Review series and reminders','qdpRecurringReview')
    .addItem('Edit selected series','qdpRecurringEdit')
    .addItem('Apply flyer to selected occurrences','qdpRecurringSelection')
    .addItem('Use this flyer for the series','qdpRecurringFlyer')
    .addItem('Cancel this occurrence only','qdpRecurringCancel')
    .addItem('End series after selected date','qdpRecurringEnd');
}

function qdpRecurringSetup() {
  const ss=ss_(), sh=ss.getSheetByName(CONFIG.SHEET_EVENTS);
  if(!sh || SpreadsheetApp.getActive().getId()!==ss.getId()) throw Error('Open the configured QDP Index.');
  qdpWithWriteLock_(()=>{
    const headers=sh.getRange(1,1,1,sh.getLastColumn()).getValues()[0].map(qviS_);
    for(const name of QRS_COLS_) {
      if(headers.indexOf(name)!==headers.lastIndexOf(name)) throw Error('Duplicate Events column '+name);
      if(!headers.includes(name)){
        if(sh.getMaxColumns()<=headers.length)sh.insertColumnAfter(headers.length);
        sh.getRange(1,headers.push(name)).setValue(name);
      }
    }
    for(const [name,values] of [['Repeat',Object.values(QRS_RULES_)],['FlyerScope',QRS_SCOPES_]]){
      const range=sh.getRange(2,headers.indexOf(name)+1,sh.getMaxRows()-1,1);
      range.setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(values,true).setAllowInvalid(false).build());
      sh.setColumnWidth(headers.indexOf(name)+1,180);
    }
    for(const name of QRS_COLS_.slice(2)) sh.hideColumns(headers.indexOf(name)+1);
    sh.getRange(1,headers.indexOf('Repeat')+1).setNote('For a draft, choose a rule and use QDP → Create events. For a linked series use QDP → Recurring events.');
    sh.getRange(1,headers.indexOf('FlyerScope')+1).setNote('Choose a scope, then run QDP → Update Flyer URLs. Blank follows the series unless this event already has its own art.');
    SpreadsheetApp.flush();
  },20000,'Set up recurring events');
  qviNotice_('Events is ready. Run Pull Calendar → Sheet to link existing series. Setup did not change Calendar or publish any events.');
}

function qrsReady_(h) {return QRS_COLS_.every(k=>h.includes(k));}
function qrsRequire_(h){if(!qrsReady_(h))throw Error('Run QDP → Recurring events → Set up recurring events first.');}
function qrsToday_(){return Utilities.formatDate(new Date(),'America/New_York','yyyy-MM-dd');}
function qrsUtc_(instant){return new Date(instant).toISOString().slice(0,19).replace(/[-:]/g,'')+'Z';}
function qrsUntil_(day,zone){return qrsUtc_(+qviWall_(qviAddDays_(qviDate_(day),1),'00:00',zone)-1000);}
function qrsKey_(id){return 'QDP_SERIES_1_'+id;}
function qrsRead_(id){
  const raw=PropertiesService.getScriptProperties().getProperty(qrsKey_(id));
  return raw?JSON.parse(raw):null;
}
function qrsSave_(s){
  if(!s.id || !/^[a-z0-9_-]+$/i.test(s.id))throw Error('Invalid series ID.');
  const raw=JSON.stringify(s);
  if(Utilities.newBlob(raw).getBytes().length>8900)throw Error('Series settings are too large. Use a shorter shared link or fewer exceptions.');
  PropertiesService.getScriptProperties().setProperty(qrsKey_(s.id),raw);
}
function qrsDue_(s,today){
  const due=s.due || qviAddDays_(s.verified,56);
  return {due,reminder:today>=due?'Overdue for verification':today>=qviAddDays_(due,-7)?'Review soon':''};
}
function qrsNew_(id,title,day){
  const today=qrsToday_();
  return {id,title,first:day,verified:today,due:qviAddDays_(today,56),art:[]};
}
function qrsPlan_(input,first,zone,startTime){
  const p=typeof input==='string'?JSON.parse(input):input;
  if(!p || !Object.hasOwnProperty.call(QRS_RULES_,p.rule))throw Error('Choose a repeat schedule.');
  const d=new Date(qviDate_(first)+'T12:00:00Z'), day=d.getUTCDate(), weekday=['SU','MO','TU','WE','TH','FR','SA'][d.getUTCDay()];
  const interval=p.interval===undefined?1:p.interval;
  if(!Number.isInteger(interval)||interval<1||interval>99||interval!==1&&['custom','fortnight','weekdays'].includes(p.rule))
    throw Error('Choose a valid repeat interval from 1 to 99.');
  if(p.rule==='weekdays'&&[0,6].includes(d.getUTCDay()))throw Error('Choose a weekday as the first date.');
  if(p.weekdays!==undefined && (p.rule!=='weekly'||!Array.isArray(p.weekdays)||p.weekdays.length>7||
      !p.weekdays.includes(d.getUTCDay())||new Set(p.weekdays).size!==p.weekdays.length||
      p.weekdays.some(n=>!Number.isInteger(n)||n<0||n>6)))throw Error('Select valid weekdays including the first date.');
  const spec={daily:'FREQ=DAILY',yearly:'FREQ=YEARLY',weekdays:'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',weekly:'FREQ=WEEKLY',fortnight:'FREQ=WEEKLY;INTERVAL=2',
    nth:'FREQ=MONTHLY;BYDAY='+Math.ceil(day/7)+weekday,last:'FREQ=MONTHLY;BYDAY=-1'+weekday,
    day:'FREQ=MONTHLY;BYMONTHDAY='+day};
  if(p.rule==='last' && qviAddDays_(first,7).slice(0,7)===first.slice(0,7))throw Error('The first date must be the last such weekday of its month.');
  const clean=(xs,limit)=>{if(!Array.isArray(xs)||xs.length>limit)throw Error('Check the selected dates.');
    const out=xs.map(v=>qviDate_(v)).sort();
    if(out.some(v=>v<=first)||new Set(out).size!==out.length)throw Error('Additional dates must be unique and after the first date.');
    return out;};
  const skip=clean(p.skip||[],100), extra=clean(p.dates||[],100);
  if(skip.some(v=>extra.includes(v)))throw Error('Do not both skip and include the same date.');
  const recurrence=[];
  let end='';
  if(p.rule==='custom'){
    if(!extra.length || skip.length)throw Error('Choose the other dates for this event.');
    end=extra[extra.length-1];
  }else{
    let rule='RRULE:'+spec[p.rule];
    if(interval>1)rule+=';INTERVAL='+interval;
    if(p.weekdays)rule+=';BYDAY='+p.weekdays.map(i=>['SU','MO','TU','WE','TH','FR','SA'][i]).join(',')+';WKST=MO';
    if(p.end==='until'){
      end=qviDate_(p.until);
      if(end<=first)throw Error('Choose a last date after the first night.');
      rule+=';UNTIL='+qrsUntil_(end,zone);
    }else if(p.end==='count'){
      if(!Number.isInteger(+p.count)||+p.count<2||+p.count>1000)throw Error('Enter 2 to 1,000 occurrences.');
      rule+=';COUNT='+Number(p.count);
    }else if(p.end && p.end!=='open')throw Error('Invalid recurrence end.');
    recurrence.push(rule);
    if(end&&extra.some(d=>d>end))throw Error('An added date is after the end of this series.');
  }
  for(const [name,days] of [['RDATE',extra],['EXDATE',skip]])if(days.length)
    recurrence.push(name+':'+days.map(day=>qrsUtc_(qviWall_(day,startTime,zone))).join(','));
  return {recurrence,rule:p.rule,end,reuseFlyer:p.reuseFlyer===true,reuseLineup:p.reuseLineup===true,
    reuseDescription:p.reuseDescription===true,reuseLink:p.reuseLink===true};
}

function qrsUrl_(url){
  const raw=qviS_(url).replace(/\\_/g,'_'),id=qdpAdminProfileDriveId_(raw);
  if(!/^https:\/\/[^\s]+$/i.test(raw)||raw.length>3000)throw Error('Choose a valid saved flyer.');
  return id && !/[?&]resourcekey=/i.test(raw)?directDriveImageUrl_(id):raw;
}
function qrsSame_(a,b){
  if(!a||!b)return !a&&!b;
  return (qdpAdminProfileDriveId_(String(a))||a)===(qdpAdminProfileDriveId_(String(b))||b);
}
function qrsDefault_(s,day){
  const eligible=(s.art||[]).filter(a=>a.from<=day).sort((a,b)=>b.from.localeCompare(a.from));
  return eligible[0]?.url||'';
}
function qrsSetArt_(s,from,url){
  s.art=[...(s.art||[]).filter(a=>a.from<from),{from,url:qrsUrl_(url)}];
}
function qrsSetFlyer_(h,row,url,mode,kind){
  const set=(key,value)=>{const at=h.indexOf(key);if(at>=0)row[at]=value;};
  set('Flyer_URL',url);set('RawFlyerURL','');set('SeriesFlyer',mode===''?url:'');
  set('FlyerScope',mode);set('FlyerKind',kind||(url?(mode?'event':'series'):''));
}
function qrsProtected_(h,row){
  const val=k=>qviS_(row[h.indexOf(k)]),scope=val('FlyerScope'),current=val('Flyer_URL');
  return scope==='No flyer'||scope==='This occurrence'||!!(val('RawFlyerURL')&&!qrsSame_(val('RawFlyerURL'),current))||
    !!(current&&!qrsSame_(current,val('SeriesFlyer')));
}
function qrsInherit_(h,row,s,day){
  if(qrsProtected_(h,row))return;
  const url=qrsDefault_(s,day);
  if(url&&!qrsSame_(url,row[h.indexOf('Flyer_URL')]))qrsSetFlyer_(h,row,url,'');
}

// Only authoritative parent and original-start fields establish membership.
// Cache properties for this pull. No Calendar lookups per occurrence.
function qrsContext_(h,rows){
  if(!qrsReady_(h))return null;
  const props=PropertiesService.getScriptProperties().getProperties();
  const series=new Map(),dirty=new Set(),published=new Set(),approved=new Set();
  for(const row of rows)if(qviYes_(row[h.indexOf('Publish_To_Web')]))published.add(eventIdForApi_(row[h.indexOf('CalendarEventId')]));
  for(const row of rows){
    const id=qviS_(row[h.indexOf('SeriesID')]),cal=eventIdForApi_(row[h.indexOf('CalendarEventId')]);
    if(cal&&published.has(cal))approved.add(id||cal.replace(/_\d{8}(T\d{6}Z)?$/,''));
  }
  return {h,series,dirty,props,published,approved};
}
function qrsOnPull_(ctx,event,row,fresh,day){
  const {h,series,dirty,published,props}=ctx,id=event.recurringEventId;
  if(!id)return false;
  let s=series.get(id);
  if(!s){
    const raw=props[qrsKey_(id)];
    s=raw?JSON.parse(raw):qrsNew_(id,event.summary,day);
    if(!raw){
      dirty.add(id);
      s.adopted=true;
      // Existing series can have rules QDP doesn't create. Preserve unknown rules.
      try{
        const master=Calendar.Events.get(CONFIG.CALENDAR_ID,id,{fields:'id,recurrence,start'});
        const rule=master.recurrence?.find(r=>r.startsWith('RRULE:'))||'';
        if(master.start?.dateTime)s.first=qrsLocalDay_(master.start.dateTime);
        if(/^RRULE:FREQ=DAILY(?:;|$)/.test(rule)&&!rule.includes('BY'))s.rule='daily';
        else if(/^RRULE:FREQ=YEARLY(?:;|$)/.test(rule)&&!rule.includes('BY'))s.rule='yearly';
        else if(rule.includes('FREQ=WEEKLY')&&rule.includes('BYDAY=MO,TU,WE,TH,FR')&&!rule.includes('INTERVAL='))s.rule='weekdays';
        else if(/^RRULE:FREQ=WEEKLY(?:;|$)/.test(rule)&&!rule.includes(',')&&!/;INTERVAL=(?![12](?:;|$))/.test(rule))
          s.rule=/;INTERVAL=2(?:;|$)/.test(rule)?'fortnight':'weekly';
        else if(rule.includes('FREQ=MONTHLY')&&!rule.includes('INTERVAL=')&&!rule.includes(',')){
          if(rule.includes('BYMONTHDAY='))s.rule='day';
          else if(rule.includes('BYDAY=-1'))s.rule='last';
          else if(/BYDAY=[1-5]/.test(rule))s.rule='nth';
        }else if(!rule&&master.recurrence?.some(r=>r.startsWith('RDATE')))s.rule='custom';
      }catch(error){Logger.log('Series rule unavailable. Keeping Calendar dates.');}
    }
    series.set(id,s);
  }
  if((published.has(event.id)||ctx.approved.has(id))&&s.publish==null){s.publish=true;dirty.add(id);}
  const prior=row.slice(), put=(k,v)=>{if(h.includes(k))row[h.indexOf(k)]=v;};
  put('SeriesID',id);
  put('SeriesOriginalStart',event.originalStartTime?.dateTime||event.originalStartTime?.date||event.start.dateTime||day);
  if(s.rule)put('Repeat',QRS_RULES_[s.rule]);
  if(fresh && (!s.end||day<=s.end)){
    if(s.publish)put('Publish_To_Web','Yes');else if(s.publish===false)put('Publish_To_Web','No');
    for(const [k,v] of Object.entries(s.copy||{}))if(v&&!row[h.indexOf(k)])put(k,qviSafeCell_(v));
  }
  if(day>=qrsToday_())qrsInherit_(h,row,s,day);
  return prior.some((v,i)=>!sheetValuesEqual_(row[i],v));
}
function qrsFlush_(ctx){if(ctx)for(const id of ctx.dirty)qrsSave_(ctx.series.get(id));}

function qrsPrepare_(h,row,draft,body,plan,publish){
  qrsRequire_(h);
  const p=qrsPlan_(plan,draft.startDate,draft.timezone,draft.startTime);
  if(!body.id||!draft.start||!draft.end)throw Error('Choose a complete first occurrence.');
  const get=k=>qviS_(row[h.indexOf(k)]),key=body.id;
  const s=qrsRead_(key)||qrsNew_(key,draft.title,draft.startDate);
  if(s.creation && s.creation!==qviHash_(JSON.stringify(plan)))throw Error('This series was started with different settings. Restore the original choices before retrying.');
  s.creation=qviHash_(JSON.stringify(plan));
  s.rule=p.rule;s.end=p.end;s.publish=!!publish;
  s.copy={};
  for(const k of ['VenueID','PartyID','HostCollectiveIDs (comma-separated)','ExplicitQueer (Yes/No)',
    ...(p.reuseLink?['Event_URL']:[]),...(p.reuseLineup?['Lineup_Raw','ArtistIDs (comma-separated)']:[])])if(get(k))s.copy[k]=get(k);
  body.recurrence=p.recurrence;
  const firstDescription=body.description;
  if(!p.reuseDescription)body.description='';
  if(!p.reuseLineup)body.summary=draft.title;
  const art=get('FlyerScope')==='No flyer'?'':get('RawFlyerURL')||get('Flyer_URL');
  if(art)qrsUrl_(art);
  if(art&&p.reuseFlyer) {
    if(get('FlyerKind')==='schedule'||get('FlyerScope')==='Temporary schedule')throw Error('Venue schedules cannot serve as an evergreen flyer. Choose event or series artwork.');
    qrsSetArt_(s,draft.startDate,art);
  }
  row[h.indexOf('SeriesPlan')]=JSON.stringify(plan);
  row[h.indexOf('Repeat')]=QRS_RULES_[p.rule];
  return {s,firstDescription,p,art,first:draft.start.toISOString(),body};
}
function qrsCheckOverlap_(entry){
  // Include drafts in this batch and existing Calendar events through the sync window.
  const body=entry.body, zone=body.start.timeZone, first=entry.s.first;
  const limit=[qviAddDays_(first,90),entry.s.end||'9999-12-31'].sort()[0];
  const days=new Set(qrsDates_(first,JSON.parse(entry.planText||'{}'),limit));
  const name=normalizeKey_(stripIdentityEmojis_(body.summary));
  let pageToken;
  do{
    const page=Calendar.Events.list(CONFIG.CALENDAR_ID,{singleEvents:true,showDeleted:false,maxResults:1000,
      timeMin:qviWall_(first,'00:00',zone).toISOString(),timeMax:qviWall_(qviAddDays_(limit,1),'00:00',zone).toISOString(),
      fields:'nextPageToken,items(id,recurringEventId,summary,start,location)',pageToken});
    for(const e of page.items||[]){
      if(e.recurringEventId===body.id||!e.start?.dateTime)continue;
      const d=qviParts_(e.start.dateTime,zone);
      if(days.has(d.date)&&normalizeKey_(stripIdentityEmojis_(e.summary||''))===name&&
        (d.time===qviParts_(body.start.dateTime,zone).time || (body.location && e.location===body.location)))
        throw Error('A matching Calendar date already exists on '+d.date+'. Link its series or skip that date before creating this one.');
    }
    pageToken=page.nextPageToken;
  }while(pageToken);
}
// Calculate from calendar dates so DST changes do not shift a night.
function qrsOccurs_(first, d, i, p) {
  if(!i)return true;
  const day=d.getUTCDay(), same=day===first.getUTCDay(), n=p.interval||1;
  switch(p.rule){
    case 'daily': return i%n===0;
    case 'weekdays': return day>0 && day<6;
    case 'yearly': return (d.getUTCFullYear()-first.getUTCFullYear())%n===0 &&
      d.getUTCMonth()===first.getUTCMonth() && d.getUTCDate()===first.getUTCDate();
    case 'fortnight': return i%14===0;
    case 'weekly': {
      const week=Math.floor((i+(first.getUTCDay()+6)%7)/7);
      return week%n===0 && (p.weekdays ? p.weekdays.includes(day) : same);
    }
    case 'day': case 'nth': case 'last': {
      const months=(d.getUTCFullYear()-first.getUTCFullYear())*12+d.getUTCMonth()-first.getUTCMonth();
      if(months%n)return false;
      if(p.rule==='day')return d.getUTCDate()===first.getUTCDate();
      if(p.rule==='last')return same && new Date(+d+7*86400000).getUTCMonth()!==d.getUTCMonth();
      return same&&Math.ceil(d.getUTCDate()/7)===Math.ceil(first.getUTCDate()/7);
    }
    default:return false;
  }
}
function qrsDates_(first,plan,last){
  const out=[], skipped=new Set(plan.skip||[]), from=new Date(first+'T12:00Z');
  for(let day=first,i=0,n=0;day<=last&&i<3660;day=qviAddDays_(day,1),i++){
    if(plan.end==='until'&&day>plan.until)break;
    if(qrsOccurs_(from,new Date(day+'T12:00Z'),i,plan)){
      if(!skipped.has(day))out.push(day);
      if(plan.end==='count'&&++n>=+plan.count)break;
    }
  }
  return [...new Set(out.concat((plan.dates||[]).filter(d=>d<=last)))].sort();
}
function qrsStart_(h,row,draft,body,plan,publish,batch){
  const entry=qrsPrepare_(h,row,draft,body,plan,publish);
  entry.planText=JSON.stringify(plan);
  if(batch)qrsCheckBatch_(entry,batch);
  qrsCheckOverlap_(entry);
  qrsSave_(entry.s);
  return entry;
}
function qrsCheckBatch_(entry,batch){
  const a=entry.body, first=entry.s.first;
  const dates=new Set(qrsDates_(first,JSON.parse(entry.planText),qviAddDays_(first,90)));
  for(const {body:b,series} of batch){
    if(!b||a.id===b.id||normalizeKey_(stripIdentityEmojis_(a.summary))!==normalizeKey_(stripIdentityEmojis_(b.summary)))continue;
    const firstB=qviParts_(b.start.dateTime,b.start.timeZone);
    const datesB=series?qrsDates_(firstB.date,JSON.parse(series.planText),qviAddDays_(firstB.date,90)):[firstB.date];
    if(datesB.some(d=>dates.has(d))&&(firstB.time===qviParts_(a.start.dateTime,a.start.timeZone).time||a.location&&a.location===b.location))
      throw Error('Another selection covers this date. Import one series and check its individual dates.');
  }
}
function qrsFirst_(master,entry,row,h){
  if(master.id!==entry.body.id||!master.recurrence?.length)throw Error('Calendar did not confirm a recurring series. Check the existing creation before retrying.');
  const matches=(Calendar.Events.instances(CONFIG.CALENDAR_ID,master.id,{originalStart:entry.first,showDeleted:false,maxResults:3}).items||[])
    .filter(e=>e.status!=='cancelled'&&e.recurringEventId===master.id&&Date.parse(e.originalStartTime?.dateTime)===Date.parse(entry.first));
  if(matches.length!==1)throw Error('The first Calendar occurrence could not be confirmed. Retry with the saved creation ID.');
  let event=matches[0];
  if(!entry.p.reuseDescription && entry.firstDescription && event.description!==entry.firstDescription){
    if(event.description)throw Error('First-night description changed in Calendar. Check that occurrence.');
    event=Calendar.Events.patch({description:entry.firstDescription},CONFIG.CALENDAR_ID,event.id,{sendUpdates:'none'},{'If-Match':event.etag});
  }
  if(!event.id||event.id===master.id)throw Error('Choose a single Calendar occurrence.');
  row[h.indexOf('SeriesID')]=master.id;row[h.indexOf('SeriesOriginalStart')]=entry.first;
  if(entry.art)qrsSetFlyer_(h,row,qrsUrl_(entry.art),entry.p.reuseFlyer?'':'This occurrence',
    entry.p.reuseFlyer?'series':row[h.indexOf('FlyerScope')]==='Temporary schedule'?'schedule':row[h.indexOf('FlyerKind')]||'event');
  else if(row[h.indexOf('FlyerScope')]==='No flyer')qrsSetFlyer_(h,row,'','No flyer');
  row[h.indexOf('SeriesPlan')]='';
  return event;
}
function qrsRecover_(master,table,row){
  if(!master.recurrence?.length)return master;
  qrsRequire_(table.headers);
  const s=qrsRead_(master.id),plan=JSON.parse(row[table.headers.indexOf('SeriesPlan')]||'null');
  if(!s || !plan)throw Error('Check the existing series before recovering its first date.');
  return qrsFirst_(master,{s,body:master,first:master.start.dateTime,p:plan,art:qviRead_(row,table.col,'flyer'),
    firstDescription:qviRead_(row,table.col,'description')},row,table.headers);
}

// Compare again under the shared lock after a preview. Never accept a row number
// or a Calendar parent from the browser as authority to mutate Calendar.
function qrsRows_(h,rows){
  const value=(row,k)=>qviS_(row[h.indexOf(k)]), out=[];
  rows.forEach((row,i)=>{
    const id=value(row,'SeriesID'),eventId=value(row,'EventID');
    if(!id||!eventId)return;
    let day;try{day=qviDate_(row[h.indexOf('StartDate')],'America/New_York');}catch(_){return;}
    const original=value(row,'SeriesOriginalStart');
    out.push({id,eventId,n:i+2,day,original,cal:eventIdForApi_(value(row,'CalendarEventId')),
      label:value(row,'Title (internal)'),url:value(row,'Flyer_URL'),scope:value(row,'FlyerScope'),
      link:value(row,'Event_URL'),protected:qrsProtected_(h,row),row});
  });
  return out;
}
function qrsDashboard_(data){
  if(!data||!qrsReady_(data.headers))return null;
  const props=PropertiesService.getScriptProperties().getProperties(),today=qrsToday_(),byId=new Map();
  for(const item of qrsRows_(data.headers,data.rows).sort((a,b)=>a.day.localeCompare(b.day))){
    if(item.day<today)continue;
    if(!byId.has(item.id))byId.set(item.id,[]);
    byId.get(item.id).push(item);
  }
  const list=[];
  for(const [id,rows] of byId){
    const s=JSON.parse(props[qrsKey_(id)]||'null');if(!s)continue;
    const info=qrsDue_(s,today),r=rows[0];
    const last=[...rows].reverse().find(e=>e.link && e.link!==s.copy?.Event_URL);
    list.push({eventId:r.eventId,name:r.label,first:r.day,last:rows[rows.length-1].day,
      verified:s.verified,tracked:!!s.adopted,dates:rows.slice(0,20).map(x=>({day:x.day})),rule:QRS_RULES_[s.rule]||'Calendar series',end:s.end||'',
      evidence:last?{day:last.day,link:last.link}:null,flyer:qrsDefault_(s,r.day)||r.url,...info});
  }
  return list.sort((a,b)=>a.due.localeCompare(b.due));
}
function qrsResolve_(t,eventId){
  qrsRequire_(t.headers);
  const rows=qrsRows_(t.headers,t.rows), matches=rows.filter(x=>x.eventId===eventId);
  if(matches.length!==1)throw Error('Select one linked series occurrence. Pull Calendar and refresh if needed.');
  const source=matches[0],s=qrsRead_(source.id);
  if(!s||s.id!==source.id)throw Error('Pull Calendar to refresh this series.');
  const all=rows.filter(x=>x.id===s.id).sort((a,b)=>a.day.localeCompare(b.day));
  if(all.some(x=>!x.cal || x.cal===s.id)||new Set(all.map(x=>x.cal)).size!==all.length)throw Error('Review missing or duplicate Calendar occurrence IDs before changing this series.');
  return {source,s,all};
}
function qrsWrite_(t,changes){
  if(!changes.size)return;
  const current=t.sheet.getRange(2,1,t.rows.length,t.headers.length);
  const rows=current.getValues(),formulas=current.getFormulas();
  for(const [n,row] of changes){
    if(rows[n-2].some((v,i)=>!sheetValuesEqual_(v,t.rows[n-2][i])))throw Error('A date changed in Events. Refresh the preview.');
    if(row.some((v,i)=>formulas[n-2][i]&&!sheetValuesEqual_(v,rows[n-2][i])))throw Error('A target field contains a formula. Review the selected dates.');
  }
  writeChangedCellsByColumn_(t.sheet,changes,t.rows);
  SpreadsheetApp.flush();
}
function qrsApplyArt_(t,s,rows,from,url,source,force){
  const changes=new Map();
  qrsSetArt_(s,from,url);
  for(const x of rows){
    if(x.day<from||x.day<qrsToday_()||x.protected&&!(force&&x.eventId===source))continue;
    const next=x.row.slice();
    qrsSetFlyer_(t.headers,next,qrsUrl_(url),'');
    changes.set(x.n,next);
  }
  qrsWrite_(t,changes);qrsSave_(s);return changes.size;
}
function qrsManualFlyers_(selectedOnly){
  const selected=selectedOnly?qviSelectedEventRows_():null;
  const message=qdpWithWriteLock_(()=>{
    const t=qviEventTable_(false),h=t.headers;qrsRequire_(h);
    const changes=new Map(),series=new Map(),get=(row,k)=>qviS_(row[h.indexOf(k)]);
    let sourceUrl='';
    if(selected){
      if(selected.spreadsheetId!==ss_().getId())throw Error('Wrong spreadsheet.');
      const urls=selected.numbers.map(n=>get(t.rows[n-2],'RawFlyerURL')||get(t.rows[n-2],'Flyer_URL')).filter(Boolean);
      if(!urls.length||urls.some(u=>!qrsSame_(u,urls[0])))throw Error('Select one source flyer and blank dates. Different existing flyers are protected.');
      sourceUrl=qrsUrl_(urls[0]);
    }
    t.rows.forEach((row,i)=>{
      const n=i+2, scope=get(row,'FlyerScope'),raw=get(row,'RawFlyerURL'),id=get(row,'SeriesID');
      if(selected&&!selected.numbers.includes(n))return;
      if(!selected&&(!raw&&!['Entire series','This and following','No flyer','Use series flyer','Temporary schedule'].includes(scope)))return;
      if(!selected&&raw&&qrsSame_(raw,get(row,'Flyer_URL'))&&(!scope||scope==='This occurrence')&&
          (get(row,'Flyer_URL').includes('/uc?')||!qdpAdminProfileDriveId_(raw)))return;
      if(!selected&&scope==='No flyer'&&!raw&&!get(row,'Flyer_URL'))return;
      if(!selected&&raw&&!qdpAdminProfileDriveId_(raw)&&!['No flyer','Use series flyer'].includes(scope))return;
      if(!get(row,'StartDate')||qviDate_(row[h.indexOf('StartDate')],QVI.TZ)<qrsToday_())return;
      const day=qviDate_(row[h.indexOf('StartDate')],QVI.TZ),next=row.slice();
      const url=sourceUrl||raw||get(row,'Flyer_URL');
      if(selected){
        if(scope==='No flyer')return;
        qrsSetFlyer_(h,next,url,'This occurrence');
      }else if(scope==='No flyer')qrsSetFlyer_(h,next,'','No flyer');
      else if(scope==='Temporary schedule'){
        qrsSetFlyer_(h,next,qrsUrl_(url),id?'This occurrence':'','schedule');
        next[h.indexOf('SeriesFlyer')]='';
      }else if(scope==='Use series flyer'){
        if(!id)throw Error('Row '+n+' has no linked series.');
        qrsSetFlyer_(h,next,qrsDefault_(qrsRead_(id),day),'');
      }else if(['Entire series','This and following'].includes(scope)&&id){
        if(get(row,'FlyerKind')==='schedule'&&(!raw||qrsSame_(raw,get(row,'Flyer_URL'))))throw Error('Choose reusable art instead of a temporary schedule on row '+n+'.');
        if(series.has(id))throw Error('Choose one default per series per update.');
        const s=qrsRead_(id);if(!s)throw Error('Pull Calendar before updating the series.');
        const from=scope==='Entire series'?qrsToday_():day;
        qrsSetArt_(s,from,url);series.set(id,{s,from});
        qrsSetFlyer_(h,next,qrsUrl_(url),'');
      }else if(raw){
        if(!id&&scope==='Entire series'&&get(row,'Repeat'))next[h.indexOf('Flyer_URL')]=qrsUrl_(url);
        else if(!qrsSame_(raw,get(row,'Flyer_URL'))||id)qrsSetFlyer_(h,next,qrsUrl_(url),id?'This occurrence':'');
        if(!id){next[h.indexOf('RawFlyerURL')]=raw;next[h.indexOf('SeriesFlyer')]='';next[h.indexOf('FlyerKind')]='event';}
      }
      if(next.some((v,j)=>!sheetValuesEqual_(v,row[j])))changes.set(n,next);
    });
    if(series.size)for(const item of qrsRows_(h,t.rows)){
      const update=series.get(item.id);if(!update||item.day<update.from)continue;
      const row=changes.get(item.n)||item.row.slice();
      qrsInherit_(h,row,update.s,item.day);changes.set(item.n,row);
    }
    qrsWrite_(t,changes);
    for(const {s} of series.values())qrsSave_(s);
    return 'Checked '+changes.size+' event rows. Updated '+series.size+' series defaults.';
  },20000,'Update event flyers');
  qviNotice_(message);
}
function qdpRecurringSelection(){return qrsManualFlyers_(true);}

// Limit the existing recurrence without rewriting its historical pattern.
// Keep exception lists and never extend a shorter rule when ending a series.
function qrsLimit_(master,day,extend){
  const zone=master.start.timeZone||QVI.TZ,stamp=qrsUntil_(day,zone);
  const rules=master.recurrence||[];
  if(!rules.length||!master.start.dateTime||rules.filter(r=>/^RRULE:/.test(r)).length>1)
    throw Error('Review this complex or all-day series directly in Calendar.');
  const out=[];
  for(const r of rules){
    if(/^RRULE:/.test(r)){
      const until=r.match(/;UNTIL=([^;]+)/)?.[1];
      if(!extend&&until&&until<=stamp){out.push(r);continue;}
      out.push(r.replace(/;(?:COUNT|UNTIL)=[^;]+/g,'')+(extend&&day==='9999-12-30'?'':';UNTIL='+stamp));
    }else if(/^RDATE(?:;[^:]*)?:/.test(r)){
      if(extend)throw Error('To extend custom dates, add the new dates explicitly.');
      const parts=r.split(':'), dates=parts[1].split(',').filter(d=>d.endsWith('Z')?d<=stamp:d.slice(0,8)<=day.replace(/-/g,''));
      if(dates.length)out.push(parts[0]+':'+dates.join(','));
    }else if(/^EXDATE(?:;[^:]*)?:/.test(r))out.push(r);
    else throw Error('This Calendar schedule requires a manual review.');
  }
  if(!out.some(r=>/^(RRULE|RDATE)/.test(r)))out.unshift('RRULE:FREQ=DAILY;COUNT=1');
  return out;
}
function qrsLocalDay_(stamp){
  return /^\d{4}-\d{2}-\d{2}$/.test(stamp)?stamp:qviParts_(stamp,QVI.TZ).date;
}
function qrsChanges_(body,t) {
  const {source:x,s,all}=qrsResolve_(t,body.eventId),today=qrsToday_(),mode=body.mode;
  const upcoming=all.filter(e=>e.day>=today);
  const data={title:x.label,day:x.day,firstDate:s.first,rule:QRS_RULES_[s.rule]||'Calendar series',verified:s.verified,tracked:!!s.adopted,
    ...qrsDue_(s,today),end:s.end||'',eventId:x.eventId,flyer:x.url,defaultFlyer:qrsDefault_(s,x.day),
    dates:upcoming.map(e=>({eventId:e.eventId,day:e.day,personal:e.protected})),link:x.link};
  if(!mode||mode==='detail')return data;
  if(!['renew','reviewOn','series','following','inherit','none','cancel','end','extend','move','dates','schedule'].includes(mode))throw Error('Choose a supported series action.');
  const mutatesCalendar=['cancel','end','extend','move','dates','schedule'].includes(mode);
  let master,instance,recurrence,patch,through;
  let affected=[],summary,from;
  const calendar=CONFIG.CALENDAR_ID;
  if(mutatesCalendar){
    if(!FLAGS.PUSH_ENABLED)throw Error('Calendar writes are disabled.');
    master=Calendar.Events.get(calendar,s.id);
    if(master.id!==s.id||master.status==='cancelled'||!master.recurrence?.length||!master.etag)throw Error('Pull Calendar and check the linked series.');
    instance=Calendar.Events.get(calendar,x.cal);
    if(instance.id!==x.cal || instance.recurringEventId!==s.id||!instance.etag||instance.status==='cancelled'||
       qrsLocalDay_(instance.start.dateTime)!==x.day)throw Error('The selected occurrence changed. Pull Calendar before continuing.');
  }
  if(mode==='renew'||mode==='reviewOn'){
    through=mode==='renew'?qviAddDays_(today,56):qviDate_(body.date);
    if(through<=today)throw Error('Choose a future verification date.');
    summary='Mark verified today. Next verification due '+through+'. The schedule stays unchanged.';
  }else if(mode==='series'||mode==='following'){
    from=mode==='series'?today:x.day;
    if(!x.url)throw Error('Save the flyer on this date first.');
    if(x.row[t.headers.indexOf('FlyerKind')]==='schedule')throw Error('Select a reusable party flyer first.');
    affected=upcoming.filter(e=>e.day>=from&&(!e.protected||e.eventId===x.eventId));
    summary='Use this flyer from '+from+' for '+affected.length+' current dates and new occurrences. Other custom flyers stay in place.';
  }else if(mode==='none'||mode==='inherit'){
    affected=[x];summary=mode==='none'?'Hide the flyer for this night only.':'Restore the default for this night only.';
  }else if(mode==='cancel'){
    if(Date.parse(instance.start.dateTime)<=Date.now())throw Error('Only future dates can be cancelled here.');
    affected=[x];summary='Cancel '+x.day+' in Google Calendar and QDP. Other nights stay scheduled.';
  }else if(mode==='move'){
    through=qviDate_(body.date);
    if(through<today||through===x.day||all.some(e=>e.day===through)||s.end&&through>s.end)throw Error('Choose a different, unused date within the schedule.');
    const a=qviParts_(instance.start.dateTime,QVI.TZ),b=qviParts_(instance.end.dateTime,QVI.TZ);
    const span=Math.round((Date.parse(b.date)-Date.parse(a.date))/86400000);
    patch={start:{dateTime:qviWall_(through,a.time,QVI.TZ).toISOString(),timeZone:QVI.TZ},
      end:{dateTime:qviWall_(qviAddDays_(through,span),b.time,QVI.TZ).toISOString(),timeZone:QVI.TZ}};
    if(Date.parse(patch.start.dateTime)<=Date.now()||Date.parse(instance.start.dateTime)<=Date.now())throw Error('Choose an upcoming occurrence.');
    const collisions=Calendar.Events.instances(calendar,s.id,{timeMin:qviWall_(through,'00:00',QVI.TZ).toISOString(),timeMax:qviWall_(qviAddDays_(through,1),'00:00',QVI.TZ).toISOString()});
    if((collisions.items||[]).some(e=>e.status!=='cancelled'&&e.id!==x.cal&&qrsLocalDay_(e.start.dateTime)===through))throw Error('Another occurrence is already scheduled that day.');
    affected=[x];summary='Move '+x.day+' to '+through+' in Calendar and QDP. Keep its original hours and flyer.';
  }else if(mode==='end'){
    through=qviDate_(body.date||x.day);
    if(through<today||through<qrsLocalDay_(master.start.dateTime))throw Error('Choose today or a later date on or after the first occurrence.');
    if(all.some(e=>e.original&&(qrsLocalDay_(e.original)>through)!==(e.day>through)))throw Error('A moved date crosses that cutoff. Resolve its move in Calendar first.');
    if(s.end&&s.end<through)throw Error('The saved series already ends earlier.');
    if(master.recurrence.some(r=>/;COUNT=/.test(r))){
      const next=Calendar.Events.instances(calendar,s.id,{timeMin:qviWall_(qviAddDays_(through,1),'00:00',QVI.TZ).toISOString(),showDeleted:false,maxResults:4});
      if(!(next.items||[]).some(e=>e.start?.dateTime&&qrsLocalDay_(e.start.dateTime)>through&&!e.originalStartTime?.date))
        throw Error('No later Calendar occurrence was confirmed. Check the current end date.');
      if(master.recurrence.some(r=>r.startsWith('RDATE')))throw Error('Check this count-limited series with extra dates in Calendar.');
    }
    affected=all.filter(e=>e.day>through);
    recurrence=qrsLimit_(master,through,false);
    summary='Keep dates through '+through+'. End the Google Calendar series and remove ALL later dates from QDP, including dates outside the current window.';
  }else if(mode==='extend'){
    through=qviDate_(body.date);
    const until=master.recurrence.join(';').match(/;UNTIL=(\d{8})/);
    if(through<=today||through<=x.day||through<=(s.end||'')||all.some(e=>e.day>through)||
      (!s.end&&!until&&!master.recurrence.some(r=>/;COUNT=/.test(r))))throw Error('Choose a later end for a finite series. Ongoing series only need verification.');
    const future=Calendar.Events.instances(calendar,s.id,{timeMin:qviWall_(qviAddDays_(through,1),'00:00',QVI.TZ).toISOString(),showDeleted:false,maxResults:4});
    if((future.items||[]).some(e=>e.start?.dateTime&&qrsLocalDay_(e.start.dateTime)>through))throw Error('This would shorten the existing series. Choose a later date.');
    recurrence=qrsLimit_(master,through,true);
    summary='Extend the Calendar schedule through '+through+'.';
  }else if(mode==='dates'){
    const day=qviDate_(body.date);
    if(day<=today||all.some(e=>e.day===day))throw Error('Choose a new, future date.');
    const exists=Calendar.Events.instances(calendar,s.id,{timeMin:qviWall_(day,'00:00',QVI.TZ).toISOString(),timeMax:qviWall_(qviAddDays_(day,1),'00:00',QVI.TZ).toISOString(),showDeleted:true});
    if((exists.items||[]).some(e=>[e.start?.dateTime,e.originalStartTime?.dateTime].some(v=>v&&qrsLocalDay_(v)===day)))throw Error('A Calendar occurrence already uses this date. Check its current status.');
    const stamp=qrsUtc_(qviWall_(day,qviParts_(master.start.dateTime,QVI.TZ).time,QVI.TZ));
    if(master.recurrence.join(',').includes(stamp))throw Error('This date is already scheduled or was explicitly skipped.');
    recurrence=master.recurrence.concat('RDATE:'+stamp);
    through=s.end&&day>s.end?day:s.end;summary='Add '+day+' to this series with its normal hours.';
  }else if(mode==='schedule'){
    if(Date.parse(master.start.dateTime)<=Date.now())throw Error('For a running series, use Move, Add, Extend or End to preserve earlier dates. Start a new pattern after the last retained date.');
    const first=qviParts_(master.start.dateTime,QVI.TZ);
    const p=qrsPlan_(body.plan,first.date,QVI.TZ,first.time);recurrence=p.recurrence;through=p.end;
    const proposed=qrsDates_(first.date,body.plan,all[all.length-1].day);
    affected=all.filter(e=>!proposed.includes(e.day));
    if(affected.some(e=>e.protected||e.original&&qrsLocalDay_(e.original)!==e.day))throw Error('A custom occurrence would be lost. Resolve that date before changing the schedule.');
    summary='Change upcoming series to '+QRS_RULES_[p.rule]+'. Removed dates are shown below.';
  }
  const signature=qdpAdminRevision_([mode,today,s,x.eventId,x.url,through,patch,recurrence,master?.etag,instance?.etag,
    all.map(e=>[e.eventId,e.cal,e.day,e.url,e.scope,e.protected])]);
  const result={...data,summary,affected:affected.map(e=>e.day),signature};
  if(!body.confirm)return result;
  if(body.confirm!==signature)throw Error('The series changed. Refresh and preview it again.');
  if(mode==='renew'||mode==='reviewOn'){
    s.adopted=false;s.verified=today;s.due=through;qrsSave_(s);
  }else if(mode==='series'||mode==='following'){
    qrsApplyArt_(t,s,upcoming,from,x.url,x.eventId,true);
  }else if(mode==='none'||mode==='inherit'){
    const next=x.row.slice();qrsSetFlyer_(t.headers,next,mode==='none'?'':qrsDefault_(s,x.day),mode==='none'?'No flyer':'');
    qrsWrite_(t,new Map([[x.n,next]]));
  }else{
    if(mode==='cancel'){
      Calendar.Events.remove(calendar,x.cal,{sendUpdates:'none'},{'If-Match':instance.etag});
    }else if(mode==='move'){
      Calendar.Events.patch(patch,calendar,x.cal,{sendUpdates:'none'},{'If-Match':instance.etag});
    }else{
      const changed=Calendar.Events.patch({recurrence},calendar,s.id,{sendUpdates:'none'},{'If-Match':master.etag});
      if(changed.id!==s.id||!changed.recurrence?.length)throw Error('Calendar did not confirm the changed schedule. Refresh before retrying.');
      if(mode==='schedule')s.rule=body.plan.rule;
      s.end=through||'';qrsSave_(s);
    }
    if(['end','cancel','schedule'].includes(mode)&&affected.length){
      const fresh=qviEventTable_(false);
      for(const e of affected)if(!fresh.rows[e.n-2]||eventIdForApi_(qviRead_(fresh.rows[e.n-2],fresh.col,'calId'))!==e.cal)throw Error('Calendar changed but rows moved. Pull and verify the removed dates.');
      archiveEventRows_(affected.map(e=>({rowN:e.n,status:'Deleted from Calendar'})),{failClosed:true,silent:true});
    }
    if(mode==='move')pullCalendarToSheetCore_({event:Calendar.Events.get(calendar,x.cal),sheetName:CONFIG.SHEET_EVENTS});
    pullCalendarToSheet_Full();
  }
  if(!['renew','reviewOn'].includes(mode)){
    SpreadsheetApp.flush();qdpLivePublish(false);
    if(['end','cancel','schedule'].includes(mode))qdpArchivePublish();
  }
  return {saved:true,summary};
}
function qrsManage_(body){
  if(body.mode==='reminders')return {series:qrsDashboard_(qviEventTable_(false))};
  return qdpWithWriteLock_(()=>qrsChanges_(body,qviEventTable_(false)),20000,'Manage recurring events');
}
function qdpSeriesDialogAction(body){return qrsManage_(body);}

// Spreadsheet entry points. Show dialogs before acquiring the write lock.
function qrsDraftDialog_(selected){
  const t=qviEventTable_(false);
  if(!qrsReady_(t.headers))return false;
  if(selected.spreadsheetId!==ss_().getId())throw Error('Open the configured Events sheet.');
  const drafts=selected.numbers.filter(n=>!qviRead_(t.rows[n-2],t.col,'calId')&&qviS_(t.rows[n-2][t.index.Repeat]));
  if(!drafts.length)return false;
  if(selected.numbers.length!==1)throw Error('Select one repeating draft at a time to preview its dates.');
  const row=t.rows[drafts[0]-2],first=qviRowParts_(row,t.col,ss_().getSpreadsheetTimeZone());
  const rule=Object.keys(QRS_RULES_).find(k=>QRS_RULES_[k]===row[t.index.Repeat]);
  if(!rule)throw Error('Choose a schedule in Repeat.');
  qrsDialog_({create:true,selected,revision:qdpAdminRevision_([row]),first:first.date,rule,
    publish:qviYes_(qviRead_(row,t.col,'publish')),title:qviRead_(row,t.col,'title'),reuse:['Entire series','This and following'].includes(row[t.index.FlyerScope]),
    plan:JSON.parse(row[t.index.SeriesPlan]||'null')});
  return true;
}
function qdpSeriesPreviewDraft(input){
  const t=qviEventTable_(false),row=t.rows[input.selected.numbers[0]-2];
  if(!row||input.selected.spreadsheetId!==ss_().getId()||input.revision!==qdpAdminRevision_([row]))throw Error('The draft changed. Open it again.');
  const first=qviRowParts_(row,t.col,ss_().getSpreadsheetTimeZone());
  qrsPlan_(input.plan,first.date,QVI.TZ,first.time);
  return qrsDates_(first.date,input.plan,qviAddDays_(first.date,3660)).slice(0,20);
}
function qdpSeriesCreateDraft(input){
  if(!Array.isArray(input.selected?.numbers)||input.selected.numbers.length!==1||!Number.isInteger(input.selected.numbers[0])||input.selected.numbers[0]<2)throw Error('Select one Events draft.');
  qdpSeriesPreviewDraft(input);
  return qdpCreateCalendarRows_(input.selected,input);
}
function qrsOpen_(mode){
  const selected=qviSelectedEventRows_(),t=qviEventTable_(false);
  if(selected.numbers.length!==1||selected.spreadsheetId!==ss_().getId())throw Error('Select one occurrence in Events.');
  const eventId=qviRead_(t.rows[selected.numbers[0]-2],t.col,'eventId');
  const info=qrsChanges_({eventId},t);
  qrsDialog_({items:[{...info,name:info.title,first:info.day}],mode});
}
function qdpRecurringEdit(){qrsOpen_('move');}
function qdpRecurringEnd(){qrsOpen_('end');}
function qdpRecurringCancel(){qrsOpen_('cancel');}
function qdpRecurringFlyer(){qrsOpen_('series');}
function qdpRecurringReview(){
  const t=qviEventTable_(false);qrsRequire_(t.headers);
  const items=qrsDashboard_(t);
  if(!items.length)return qviNotice_('No upcoming linked series. Run Pull Calendar → Sheet first.');
  qrsDialog_({items,mode:'renew'});
}
function qrsDialog_(config){
  const safe=JSON.stringify(config).replace(/</g,'\\u003c').replace(/>/g,'\\u003e');
  const html=`<!doctype html><meta charset="utf-8"><style>
  body{font:15px system-ui;padding:8px;color:#272136}label{display:block;margin:10px 0}
  select,input,button,textarea{font:inherit;max-width:100%;padding:7px}select,textarea{width:100%;box-sizing:border-box}
  button{border:0;background:#47396c;color:white;border-radius:5px;padding:10px 16px}button:disabled{opacity:.5}
  #status{white-space:pre-wrap;line-height:1.45}#note{font-weight:600}#art{max-width:98px;max-height:122px;float:right;margin-left:12px}
  </style><div id="existing"><select id="target" aria-label="Series"></select><img id="art" alt="" hidden><p id="note"></p>
  <select id="mode" aria-label="Action">
  <option value="renew">Verify for eight weeks</option><option value="reviewOn">Verify through a date</option>
  <option value="series">Use this flyer for all upcoming dates</option><option value="following">Use from this night forward</option>
  <option value="inherit">Restore series flyer</option><option value="none">No flyer for this date</option>
  <option value="move">Move this occurrence</option><option value="dates">Add an extra date</option>
  <option value="extend">Extend a finite series</option><option value="schedule">Change pattern before first night</option>
  <option value="cancel">Cancel this occurrence only</option><option value="end">End after date (inclusive)</option></select>
  <label id="dayBox">Date <input id="day" type="date"></label></div>
  <section id="settings"><b id="title"></b><label>Repeats<select id="rule"></select></label>
  <label id="intervalBox">Repeat every (units of the selected frequency)<input type="number" id="interval" min="1" max="99" value="1"></label>
  <label>Ends<select id="end"><option value="open">Never · check every eight weeks</option>
  <option value="until">On a date</option><option value="count">After a number of occurrences</option></select></label>
  <input type="date" id="until" aria-label="Last date"><input type="number" id="count" value="8" min="2" max="1000" aria-label="Occurrences">
  <label>Additional dates, YYYY-MM-DD, separated by commas<textarea id="dates" rows="1"></textarea></label>
  <label>Skip these dates, YYYY-MM-DD<textarea id="skip" rows="1"></textarea></label>
  <div id="copy"><label><input type="checkbox" id="flyer"> Reuse flyer</label>
  <label><input type="checkbox" id="description"> Reuse description</label>
  <label><input type="checkbox" id="lineup"> Reuse lineup and artist IDs</label>
  <label><input type="checkbox" id="link"> Reuse event link</label></div></section>
  <p id="status" role="status"></p><button id="preview">Preview</button> <button id="apply" hidden>Confirm</button>
  <script>
  const cfg=${safe}, $=id=>document.getElementById(id), rules=${JSON.stringify(QRS_RULES_)};
  if(cfg.first){
    const anchor=new Date(cfg.first+'T12:00Z');
    const wd=anchor.toLocaleDateString('en-US',{weekday:'long',timeZone:'UTC'});
    const ordinal=['first','second','third','fourth','fifth'][Math.floor((anchor.getUTCDate()-1)/7)];
    Object.assign(rules,{weekly:'Weekly on '+wd,fortnight:'Every 2 weeks on '+wd,nth:'Monthly on the '+ordinal+' '+wd,
      last:'Monthly on the last '+wd, day:'Monthly on day '+anchor.getUTCDate(),
      yearly:'Annually on '+anchor.toLocaleDateString('en-US',{month:'long',day:'numeric',timeZone:'UTC'})});
  }
  for(const [k,v] of Object.entries(rules)) $('rule').add(new Option(v,k));
  for(const [i,x] of (cfg.items||[]).entries()) $('target').add(new Option([x.reminder,x.name,x.first].filter(Boolean).join(' · '),i));
  const plan=cfg.plan||{};
  $('rule').value=plan.rule||cfg.rule||'weekly';$('end').value=plan.end||'open';$('until').value=plan.until||'';
  $('interval').value=plan.interval||1;
  $('count').value=plan.count||8;$('skip').value=(plan.skip||[]).join(', ');$('dates').value=(plan.dates||[]).join(', ');
  $('flyer').checked=plan.reuseFlyer??cfg.reuse??false;$('description').checked=!!plan.reuseDescription;
  $('lineup').checked=!!plan.reuseLineup;$('link').checked=!!plan.reuseLink;
  $('title').textContent=cfg.create?cfg.title+' · '+cfg.first+(cfg.publish?' · List new dates on QDP':' · Draft only. Set Publish_To_Web to Yes before creating to list the series.'):'New schedule';
  $('existing').hidden=!!cfg.create;$('copy').hidden=!cfg.create;$('mode').value=cfg.mode||'renew';
  let pending,version=0;
  function update(){
    version++;pending=null;$('apply').hidden=true;$('status').textContent='';
    const x=cfg.items?.[+$('target').value],mode=$('mode').value;
    if(x){$('note').textContent=[x.rule,(x.tracked?'Tracking since ':'Verified ')+x.verified,'Review '+x.due,x.reminder,x.end?'Ends '+x.end:'',x.dates?.map(d=>d.day).join(', '),x.evidence?.link||x.link].filter(Boolean).join(' · ');
      const id=String(x.flyer||'').match(/(?:[?&]id=|\\/d\\/)([\\w-]+)/)?.[1];$('art').hidden=!id;if(id)$('art').src='https://drive.google.com/thumbnail?sz=w200&id='+id;}
    $('settings').hidden=!cfg.create&&mode!=='schedule';
    $('dayBox').hidden=!['reviewOn','move','dates','extend','end'].includes(mode);
    $('until').hidden=$('end').value!=='until';$('count').hidden=$('end').value!=='count';
    $('end').disabled=$('rule').value==='custom';
    $('intervalBox').hidden=['custom','weekdays','fortnight'].includes($('rule').value);
  }
  function resetDay(){const x=cfg.items?.[+$('target').value];$('day').value=$('mode').value==='end'?x?.first||'':'';update();}
  document.addEventListener('input',update);$('target').onchange=$('mode').onchange=resetDay;resetDay();
  const days=id=>$(id).value.split(/[,\\s]+/).filter(Boolean);
  function send(confirm){
    const n=version, p={rule:$('rule').value,end:$('end').value,count:+$('count').value,until:$('until').value,dates:days('dates'),skip:days('skip'),
      reuseFlyer:$('flyer').checked,reuseDescription:$('description').checked,reuseLineup:$('lineup').checked,reuseLink:$('link').checked};
    if(!$('intervalBox').hidden && +$('interval').value!==1)p.interval=+$('interval').value;
    if(p.rule==='weekly' && plan.weekdays)p.weekdays=plan.weekdays;
    const input=confirm?pending:cfg.create?{selected:cfg.selected,revision:cfg.revision,plan:p}:
      {mode:$('mode').value,eventId:cfg.items[+$('target').value].eventId,date:$('day').value,plan:p};
    $('preview').disabled=$('apply').disabled=true;$('status').textContent='Working…';
    const done=()=>{$('preview').disabled=$('apply').disabled=false;};
    const runner=google.script.run.withFailureHandler(e=>{done();$('status').textContent=e.message;$('apply').hidden=true;})
      .withSuccessHandler(r=>{done();if(confirm){$('status').textContent=r.summary||r;$('apply').hidden=$('preview').hidden=true;return;}
        if(n!==version)return;
        $('status').textContent=cfg.create?'First dates (up to 20) · '+r.join(', '):r.summary+' '+r.affected.join(', ');
        pending=input;if(!cfg.create)pending.confirm=r.signature;
        $('apply').textContent=cfg.create?'Create series':'Confirm';$('apply').hidden=false;});
    if(!cfg.create)runner.qdpSeriesDialogAction(input);else if(confirm)runner.qdpSeriesCreateDraft(input);else runner.qdpSeriesPreviewDraft(input);
  }
  $('preview').onclick=()=>send(false);$('apply').onclick=()=>send(true);
  </script>`;
  SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutput(html).setWidth(510).setHeight(640),config.create?'Create recurring event':'Manage recurring events');
}
