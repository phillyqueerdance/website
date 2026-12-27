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
  const labels={weekly:'Weekly',fortnight:'Every other week',nth:'Monthly by weekday',last:'Monthly on the last weekday',day:'Monthly by date',custom:'Custom dates'};
  function dates(first,p){
    if(!first)return [];
    const start=new Date(first+'T12:00Z'), count=p.end==='count'?p.count:Infinity,out=[];
    for(let i=0,n=0;i<800&&n<count&&out.length<18;i++){
      const day=add(first,i),d=new Date(day+'T12:00Z'),same=start.getUTCDay()===d.getUTCDay();
      if(p.rule!=='custom'&&p.end==='until'&&p.until&&day>p.until)break;
      if(!i||p.rule==='weekly'&&same||p.rule==='fortnight'&&i%14===0||
        p.rule==='day'&&d.getUTCDate()===start.getUTCDate()||
        p.rule==='nth'&&same&&Math.ceil(d.getUTCDate()/7)===Math.ceil(start.getUTCDate()/7)||
        p.rule==='last'&&same&&day.slice(0,7)!==add(day,7).slice(0,7)){
        n++;if(!p.skip.includes(day))out.push(day);
      }
    }
    return [...new Set([...out,...p.dates])].sort().slice(0,18);
  }
  function editor(item,change){
    const root=el('details','','series-box apify-wide');
    let p={};try{p=JSON.parse(item.fields.SeriesPlan||'{}');}catch{}
    root.open=!!p.rule;
    const head=el('summary','Repeat event'), body=el('div','','series-grid');
    const rule=choices([['','Does not repeat'],...Object.entries(labels)],p.rule||'');
    const end=choices([['open','Ongoing'],['until','Through a date'],['count','After a number of dates']],p.end||'open');
    const until=input('date',p.until),count=input('number',p.count||8);count.min=2;count.max=1000;
    const addDay=input('date'),removeDay=input('date'), preview=el('div','','series-dates');
    const extra=new Set(p.dates||[]),skip=new Set(p.skip||[]);
    const hint=el('p','Verification every eight weeks. Missing a reminder never hides a date.','series-note');
    const copy=el('div','','series-checks'),checks={};
    for(const [key,name] of [['reuseFlyer','Flyer'],['reuseDescription','Description'],['reuseLineup','Lineup & artists'],['reuseLink','Event link']]){
      const x=input('checkbox');x.checked=p[key]===true;checks[key]=x;
      if(key==='reuseFlyer'&&item.fields.FlyerKind==='schedule'){x.disabled=true;x.checked=false;}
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
    body.append(field('Schedule ends',end),field('Last date',until),field('Number of dates',count),dateBox,el('strong','Carry over'),copy,hint,preview);
    root.append(head,field('Repeats',rule),body);
    function draw(write){
      const first=item.fields.StartDate;
      body.hidden=!rule.value;head.textContent=rule.value?'Repeats · '+labels[rule.value]:'Repeat event';
      const custom=rule.value==='custom';
      end.parentElement.hidden=custom;count.parentElement.hidden=custom||end.value!=='count';
      until.parentElement.hidden=custom||end.value!=='until';removeDay.parentElement.hidden=custom;
      if(first) addDay.min=removeDay.min=until.min=add(first,1);
      const plan={rule:rule.value,end:custom?'open':end.value,count:Number(count.value),until:until.value,
        dates:[...extra].sort(),skip:custom?[]:[...skip].sort()};
      for(const [key,x] of Object.entries(checks))plan[key]=x.checked;
      preview.replaceChildren();
      if(first&&rule.value){
        const upcoming=dates(first,plan);
        preview.append(el('strong','Upcoming dates'),el('p',upcoming.map(pretty).join(' · ')));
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
    root.refresh=()=>draw(false);draw(false);return root;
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
      const when=input('date'),rule=choices(Object.entries(labels).filter(([k])=>k!=='custom'),'weekly');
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
