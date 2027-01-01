// Shared owner UI. All schedule/Calendar writes are validated again by Apps Script.
(() => {
  const el = (tag, text = '', cls = '') => {
    const v = document.createElement(tag); v.textContent = text; if(cls) v.className = cls; return v;
  };
  const choices = (values, current) => {
    const select=el('select');
    for(const [value,text] of values)select.add(new Option(text,value,false,value===current));
    return select;
  };
  const field=(name,input)=>{const label=el('label',name);label.append(input);return label;};
  const button=(name,handler)=>{const b=el('button',name,'series-btn');b.type='button';b.onclick=handler;return b;};
  const input=(type,value='')=>{const x=el('input');x.type=type;x.value=value;return x;};
  const add=(day,n)=>new Date(Date.parse(day+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);
  const pretty=day=>new Date(day+'T12:00:00Z').toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
  const weekdays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  function frequencyLabels(first) {
    const date=new Date(first+'T12:00Z'), known=Number.isFinite(+date);
    const weekday=weekdays[date.getUTCDay()], day=date.getUTCDate();
    const ordinal=['first','second','third','fourth','fifth'][Math.floor((day-1)/7)];
    return {
      daily:'Daily',
      weekly:known?'Weekly on '+weekday:'Weekly',
      nth:known?'Monthly on the '+ordinal+' '+weekday:'Monthly by weekday',
      yearly:known?'Annually on '+date.toLocaleDateString('en-US',{timeZone:'UTC',month:'long',day:'numeric'}):'Annually',
      weekdays:'Every weekday (Monday to Friday)',
      fortnight:known?'Every 2 weeks on '+weekday:'Every 2 weeks',
      day:known?'Monthly on day '+day:'Monthly by date',
      last:known?'Monthly on the last '+weekday:'Monthly on the last weekday',
      pattern:'Custom…',custom:'Choose individual dates'
    };
  }
  function labelFrequencies(select,first,labels) {
    const day=new Date(first+'T12:00Z').getUTCDay();
    for(const opt of select.options){
      if(!opt.value)continue;
      opt.textContent=labels[opt.value];
      if(opt.value==='weekdays')opt.disabled=day===0||day===6;
      if(opt.value==='last')opt.disabled=!!first&&first.slice(0,7)===add(first,7).slice(0,7);
    }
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
  function dates(first,p){
    if(!first)return [];
    const start=new Date(first+'T12:00Z'),count=p.end==='count'?p.count:Infinity,out=[],skip=new Set(p.skip||[]);
    if(p.rule==='custom')return [first,...(p.dates||[])].sort().slice(0,18);
    for(let i=0,n=0;i<3660&&n<count&&out.length<18;i++){
      const d=new Date(+start+i*86400000),day=d.toISOString().slice(0,10);
      if(p.end==='until'&&p.until&&day>p.until)break;
      if(qrsOccurs_(start,d,i,p)){
        n++;if(!skip.has(day))out.push(day);
      }
    }
    return [...new Set([...out,...(p.dates||[])])].sort().slice(0,18);
  }
  function editor(item,change){
    const root=el('details','','series-box apify-wide');
    let p={};try{p=JSON.parse(item.fields.SeriesPlan||'{}');}catch{}
    root.open=!!p.rule;
    const head=el('summary','Repeat event'), body=el('div','','series-grid');
    const labels=frequencyLabels(item.fields.StartDate);
    const rule=choices([['','Does not repeat'],...Object.entries(labels)],p.interval||p.weekdays?'pattern':p.rule||'');
    const end=choices([['open','Never'],['until','On a date'],['count','After a number of occurrences']],p.end||'open');
    const pattern=el('div','','series-grid series-pattern');
    const interval=input('number',p.interval||1);interval.min=1;interval.max=99;
    const unit=choices([['daily','Days'],['weekly','Weeks'],['monthly','Months'],['yearly','Years']],
      ['nth','day','last'].includes(p.rule)?'monthly':p.rule||'weekly');
    const monthly=choices(['day','nth','last'].map(k=>[k,labels[k]]),p.rule||'day');
    const weekly=el('div','','series-checks');
    let anchor=new Date(item.fields.StartDate+'T12:00Z').getUTCDay();
    const days=weekdays.map((name,i)=>{
      const box=input('checkbox');box.checked=i===anchor||!!p.weekdays?.includes(i);
      box.setAttribute('aria-label',name);
      const label=field(name.slice(0,3),box);label.prepend(box);weekly.append(label);
      return box;
    });
    pattern.append(field('Repeat every',interval),field('Frequency',unit),field('Monthly pattern',monthly),weekly);
    const until=input('date',p.until),count=input('number',p.count||8);count.min=2;count.max=1000;
    const addDay=input('date'),removeDay=input('date'), preview=el('div','','series-dates');
    const extra=new Set(p.dates||[]),skip=new Set(p.skip||[]);
    const hint=el('p','Verification every eight weeks. Missing a reminder never hides a date.','series-note');
    const copy=el('div','','series-checks'),checks={};
    for(const [key,name] of [['reuseFlyer','Flyer'],['reuseDescription','Description'],['reuseLineup','Lineup & artists'],['reuseLink','Event link']]){
      const x=input('checkbox');x.checked=p[key]===true;checks[key]=x;
      if(key==='reuseFlyer'&&(item.fields.FlyerKind==='schedule'||item.fields.ArtworkDecision==='none')){x.disabled=true;x.checked=false;}
      const label=field(name,x);label.prepend(x);copy.append(label);
    }
    const dateBox=el('div','','series-adjust');
    const adjust=(which,x,label)=>{
      const addBtn=button(label,()=>{
        if(!x.value||x.value<=item.fields.StartDate){x.focus();x.reportValidity();return;}
        (which===extra?skip:extra).delete(x.value);which.add(x.value);x.value='';draw(true);
      });
      x.setAttribute('aria-label',label);const row=el('div');row.append(x,addBtn);dateBox.append(row);
    };
    adjust(extra,addDay,'Add date');adjust(skip,removeDay,'Skip date');
    body.append(pattern,field('Ends',end),field('Last date',until),field('Occurrences',count),dateBox,el('strong','Carry over'),copy,hint,preview);
    root.append(head,field('Repeats',rule),body);
    function draw(write){
      const first=item.fields.StartDate;
      Object.assign(labels,frequencyLabels(first));
      labelFrequencies(rule,first,labels);labelFrequencies(monthly,first,labels);
      const next=new Date(first+'T12:00Z').getUTCDay();
      if(next!==anchor){
        if(days[anchor])days[anchor].checked=false;
        if(days[next])days[next].checked=true;
        anchor=next;
      }
      days.forEach((box,i)=>{box.disabled=anchor===i;});
      checks.reuseFlyer.disabled=item.fields.FlyerKind==='schedule'||item.fields.ArtworkDecision==='none';
      if(checks.reuseFlyer.disabled)checks.reuseFlyer.checked=false;
      body.hidden=!rule.value;head.textContent=rule.value?'Repeats · '+labels[rule.value]:'Does not repeat';
      pattern.hidden=rule.value!=='pattern';
      weekly.hidden=unit.value!=='weekly';monthly.parentElement.hidden=unit.value!=='monthly';
      const custom=rule.value==='custom';
      end.parentElement.hidden=custom;count.parentElement.hidden=custom||end.value!=='count';
      until.parentElement.hidden=custom||end.value!=='until';removeDay.parentElement.hidden=custom;
      if(first) addDay.min=removeDay.min=until.min=add(first,1);
      const plan={rule:rule.value,end:custom?'open':end.value,count:Number(count.value),until:until.value,
        dates:[...extra].sort(),skip:custom?[]:[...skip].sort()};
      if(rule.value==='pattern'){
        plan.rule=unit.value==='monthly'?monthly.value:unit.value;
        plan.interval=Number(interval.value);
        if(unit.value==='weekly')plan.weekdays=days.flatMap((box,i)=>box.checked?[i]:[]);
      }
      for(const [key,x] of Object.entries(checks))plan[key]=x.checked;
      preview.replaceChildren();
      if(first&&rule.value){
        const invalid=plan.rule==='last'&&first.slice(0,7)===add(first,7).slice(0,7) ||
          plan.rule==='weekdays'&&[0,6].includes(anchor);
        if(invalid)preview.append(el('p','Choose a first date that matches this repeat pattern.','series-warning'));
        const upcoming=invalid?[]:dates(first,plan);
        if(upcoming.length)preview.append(el('strong','Upcoming dates'),el('p',upcoming.map(pretty).join(' · ')));
        for(const [set,label] of [[extra,'Added'],[skip,'Skipped']])for(const v of set){
          if(custom&&set===skip)continue;
          preview.append(button(label+' '+v+' ×',()=>{set.delete(v);draw(true);}));
        }
        if(custom&&!extra.size)preview.append(el('p','Add at least one more date.','series-warning'));
        if(plan.reuseFlyer&&item.fields.FlyerKind==='event')preview.append(el('p','Check for a printed date or guest before reusing this design.','series-warning'));
      }
      if(write)change('SeriesPlan',rule.value?JSON.stringify(plan):'');
    }
    root.addEventListener('change',e=>{if(e.target!==addDay&&e.target!==removeDay)draw(true);});
    let firstDate=item.fields.StartDate;
    root.refresh=()=>{
      const changed=firstDate!==item.fields.StartDate;
      firstDate=item.fields.StartDate;
      draw(changed&&rule.value==='pattern'&&unit.value==='weekly');
    };draw(false);return root;
  }
  function safeLink(url,label){
    try{const u=new URL(url);if(u.protocol==='https:'){const a=el('a',label);a.href=u.href;a.target='_blank';a.rel='noopener noreferrer';return a;}}catch{}
    return el('span');
  }
  function open(eventId,mode,request,reload){
    const dialog=el('dialog','','series-modal');
    const close=button('Close',()=>dialog.close()),title=el('h2','Recurring event'),header=el('div','','series-head');
    header.append(title,close);
    const details=el('div'),area=el('div'),message=el('p','Loading dates…','series-note'),actions=el('div','','series-actions');
    message.setAttribute('role','status');dialog.append(header,details,area,message,actions);
    dialog.onclose=()=>dialog.remove();document.body.append(dialog);dialog.showModal();
    const fail=err=>{message.textContent=err.message;message.className='series-warning';};
    request('admin.series',{eventId,mode:'detail'}).then(info=>{
      title.textContent=info.title;
      const note=el('p',[info.rule,(info.tracked?'Tracking since ':'Verified ')+info.verified,'Review '+info.due,info.reminder,info.end?'Ends '+info.end:''].filter(Boolean).join(' · '));
      if(info.flyer){
        const img=el('img');img.alt='Current flyer';img.src='/admin/flyer?url='+encodeURIComponent(info.flyer);details.append(img);
      }
      details.append(note,safeLink(info.link,'Open event source'));
      const select=choices([['renew','Verify for eight weeks'],['reviewOn','Verify through a date'],['series','Apply flyer to recurring events'],
        ['following','Use flyer from this date forward'],['inherit','Restore series flyer'],['none','Show no flyer on this night'],
        ['move','Move this occurrence'],['dates','Add a date'],['extend','Extend a finite series'],['schedule','Edit pattern before first occurrence'],
        ['cancel','Cancel this occurrence only'],['end','End series after date']],mode);
      const occurrence=choices(info.dates.map(e=>[e.eventId,pretty(e.day)+(e.personal?' · individual choice':'')]),eventId);
      const first=info.firstDate||info.dates?.[0]?.day||info.day,labels=frequencyLabels(first);
      const when=input('date'),rule=choices(Object.entries(labels).filter(([k])=>!['custom','pattern'].includes(k)),'weekly');
      labelFrequencies(rule,first,labels);
      area.className='series-grid';area.append(field('Selected occurrence',occurrence),field('Action',select),field('Date',when),field('Repeats',rule));
      let pending=null,serial=0;
      const preview=button('Preview changes',async()=>{
        const v=++serial;preview.disabled=true;
        const payload={eventId,mode:select.value,date:when.value,plan:{rule:rule.value,end:when.value?'until':'open',until:when.value}};
        try{
          const result=await request('admin.series',payload);
          if(v!==serial)return;
          message.textContent=[result.summary,result.affected.map(pretty).join(' · ')].filter(Boolean).join('\n');
          pending={...payload,confirm:result.signature};apply.hidden=false;
          apply.textContent=select.value==='cancel'?'Cancel this night':select.value==='end'?'End series':'Confirm changes';
        }catch(e){fail(e);}finally{preview.disabled=false;}
      });
      const apply=button('Confirm changes',async()=>{
        if(!pending)return;
        const submitted=pending;pending=null;apply.disabled=preview.disabled=close.disabled=true;
        [...area.querySelectorAll('select,input')].forEach(c=>c.disabled=true);
        dialog.oncancel=e=>e.preventDefault();message.textContent='Saving…';
        try{
          const result=await request('admin.series',submitted);
          if(!result.saved)throw Error('Save was not confirmed. Reload before retrying.');
          dialog.close();await reload();
        }catch(e){fail(e);apply.hidden=preview.hidden=true;}finally{close.disabled=false;dialog.oncancel=null;}
      });
      actions.append(preview,apply);
      function reset(){
        serial++;apply.hidden=true;pending=null;message.className='series-note';
        const key=select.value;
        when.parentElement.hidden=!['reviewOn','move','end','extend','dates','schedule'].includes(key);
        rule.parentElement.hidden=key!=='schedule';
        when.parentElement.firstChild.textContent=key==='end'?'Last date to keep':key==='schedule'?'Last date (blank for ongoing)':'Date';
        message.textContent=['renew','reviewOn'].includes(key)?'Missing a check never changes publication.':'Only changes you confirm will be applied.';
      }
      select.onchange=()=>{when.value=select.value==='end'?info.day:'';reset();};
      occurrence.onchange=()=>{dialog.close();open(occurrence.value,select.value,request,reload);};
      when.oninput=rule.onchange=reset;select.onchange();
    }).catch(fail);
  }
  function dashboard(list,open){
    const host=document.getElementById('series-panel');if(!host)return;
    host.replaceChildren();host.hidden=!list?.length;if(host.hidden)return;
    const due=list.filter(v=>v.reminder);
    const group=el('details');group.open=!!due.length;
    group.append(el('summary','Recurring events · '+(due.length?due.length+' to verify':list.length+' series')));
    for(const x of list){
      const row=el('div','','series-entry'),copy=el('div');
      if(x.flyer){const img=el('img');img.alt='';img.loading='lazy';img.src='/admin/flyer?url='+encodeURIComponent(x.flyer);row.append(img);}
      copy.append(el('strong',x.name),el('p',[x.rule,(x.tracked?'Tracking since ':'Verified ')+x.verified,'Review '+x.due,x.reminder].filter(Boolean).join(' · '),x.reminder?'series-warning':'series-note'),
        el('p','Upcoming in Events · '+x.first+' – '+x.last,'series-note'));
      if(x.evidence)copy.append(safeLink(x.evidence.link,'Source for '+x.evidence.day));
      row.append(copy,button(x.reminder?'Review':'Manage',()=>open(x.eventId,'renew')));group.append(row);
    }
    host.append(group);
  }
  window.QDPSeries={editor,open,dashboard,dates};
})();
