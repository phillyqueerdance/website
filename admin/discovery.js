import {REVIEW_FIELDS} from './apify-workbook.js?v=20261120-daily-1';
import {downloadReview} from './discovery-export.js?v=20270101-1';

const el = Object.fromEntries(['items','status','count','view','query','refresh','previous','next','page','add','selection','run-status','coverage','export','toast','account-checks','check-date','storage-alert'].map(id => [id, document.getElementById(id)]));
const dirty = new Map(), saving = new Map(), cards = new Map();
let rows = [], offset = 0, total = 0, busy = 0, selected = 0, excluding = 0, viewGeneration = 0;
let listingsJob = null, toastTimer, searchTimer, coverageRaw = '{}';
const fieldLabels = {description:'Description', lineup:'Lineup', start:'Start time', end:'End time', flyer:'Flyer'};
const decisionLabels = {INCLUDE:'Included · saved', WAIT:'Waiting · saved', EXCLUDE:'Excluded · saved'};
const node = (tag, text = '', cls = '') => {
  const element = document.createElement(tag);
  element.textContent = text;
  if (cls) element.className = cls;
  return element;
};
const locked = item => ['accepted','ready','importing','imported','existing'].includes(item.status) || !!item.result?.sheetSaved;
const title = item => item.fields['Title (internal)'] || item.title || 'Untitled lead';
let reloadDates=false,overlapCounts=false;
function patchFor(ui) {
  const {item, edits, restoreSource} = ui;
  const body = {patch:true,fields:{...edits.fields},changes:{...edits.changes},selectedFields:item.selectedFields,decision:item.decision};
  if (item.members) body.members=item.members;
  if (restoreSource) body.restoreSource=restoreSource;
  if (item.kind==='correction' && item.decision==='INCLUDE') body.baseline=item.baseline;
  return body;
}

function link(label, url, cls = 'discovery-listing-link') {
  try {
    const target = new URL(url);
    if (target.protocol !== 'https:') return null;
    const anchor = node('a', label, cls);
    anchor.href = target.href; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
    return anchor;
  } catch { return null; }
}
function message(element, text, state = 'info') {
  element.textContent = text;
  element.dataset.state = state;
  element.hidden = !text;
  element.setAttribute('aria-busy', String(state === 'busy'));
}
function status(text, state = 'info', notify = true) {
  message(el.status, text, state);
  if (!notify) return;
  clearTimeout(toastTimer);
  message(el.toast, text, state);
  if (state === 'success') toastTimer = setTimeout(() => { el.toast.hidden = true; }, 7000);
}
function cardMessage(ui, text, state = 'info', notify = false) {
  message(ui.message, text, state);
  if (notify) status(text + ' — ' + title(ui.item), state);
}
async function request(action, data = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);
  try {
    const response = await fetch('/admin/discovery', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({action, ...data}), signal:controller.signal});
    if (response.redirected || !response.headers.get('Content-Type')?.includes('application/json')) {
      throw new Error('Your Admin session needs refreshing. Sign in to QDP Admin again, then retry.');
    }
    const result = await response.json();
    if (!response.ok || result.ok !== 'yes') throw new Error(result.error || 'Discovery Review could not complete that action.');
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('The request took too long. Your edits are still here. Refresh the inbox to check the saved result before retrying.');
    throw error;
  } finally { clearTimeout(timeout); }
}
function setCounts(counts) {
  selected=counts.selected || 0;
  excluding=counts.excluding || 0;
}
function controls() {
  el.add.disabled = !!busy || saving.size > 0 || (selected === 0 && excluding === 0);
  el.refresh.disabled = el.export.disabled = !!busy;
  el.view.disabled = el.query.disabled = !!busy;
  el.previous.disabled = !!busy || offset === 0;
  el.next.disabled = !!busy || offset + 25 >= total;
  el.selection.textContent = selected + ' selected' + (excluding ? ' · '+excluding+' to exclude' : '');
  for (const ui of cards.values()) {
    const disabled = !!busy || saving.has(ui.item.id) || locked(ui.item);
    ui.save.disabled = disabled;
    ui.editor.disabled = !!busy || locked(ui.item);
    for (const button of ui.decisions) {
      button.disabled = disabled;
      button.setAttribute('aria-pressed', String(ui.item.decision === button.dataset.decision));
    }
    for(const b of ui.artButtons||[])b.disabled=disabled;
    for(const {button,dismiss} of ui.gallery||[]){
      button.disabled=disabled || ui.comparing || !!ui.scope?.input.disabled;
      if(dismiss)dismiss.disabled=disabled;
    }
    if (ui.retry) ui.retry.disabled = !!busy || ui.comparing || saving.has(ui.item.id);
  }
}
function markDirty(ui) {
  dirty.set(ui.item.id, ui);
  cardMessage(ui, 'Unsaved changes');
}
function comparisonChanged(ui) {
  const baseline = ui.item.baseline;
  return !!baseline && !!ui.current && Object.keys(ui.item.changes).some(key => String(baseline.fields?.[key] || '') !== String(ui.current.fields?.[key] || ''));
}
function comparisonNote(ui) {
  if (!ui.current) return;
  const changed = comparisonChanged(ui);
  message(ui.comparisonStatus, changed ? 'The QDP listing changed since this proposal was saved. Compare it below, then save Include again to confirm.' : 'Current QDP listing loaded. Choose the fields you want to apply.', changed ? 'warning' : 'info');
}
function save(ui, {decision, notify = false} = {}) {
  const item = ui.item;
  clearTimeout(ui.editTimer);
  if(decision==='INCLUDE' && item.fields.SeriesPlan){
    try{
      const p=JSON.parse(item.fields.SeriesPlan);
      const first=item.fields.StartDate,date=new Date(first+'T12:00Z');
      if(!first || (p.rule==='last'&&date.getUTCMonth()===new Date(+date+7*86400000).getUTCMonth()) ||
        (p.rule==='weekdays'&&[0,6].includes(date.getUTCDay())) ||
        (p.weekdays&&!p.weekdays.includes(date.getUTCDay())) ||
        (p.interval!==undefined&&(!Number.isInteger(p.interval)||p.interval<1||p.interval>99)) ||
        (p.rule==='custom'&&!p.dates?.length) ||
        p.end==='until'&&(!p.until||p.until<=item.fields.StartDate) ||
        p.end==='count'&&(!Number.isInteger(p.count)||p.count<2)) throw Error();
    }catch{cardMessage(ui,'Check the repeat dates before including this series.','error',true);return Promise.reject(Error('Invalid series dates.'));}
  }
  if (decision) item.decision = decision;
  if (!decision && !notify && !dirty.has(item.id)) return saving.get(item.id) || Promise.resolve();
  dirty.set(item.id, ui);
  const progress = decision ? 'Saving ' + decision[0] + decision.slice(1).toLowerCase() + '…' : 'Saving edits…';
  cardMessage(ui, progress, 'busy', notify);
  const previous = saving.get(item.id) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    if (!decision && !notify && !dirty.has(item.id)) return;
    try {
      if (item.kind === 'correction' && item.decision === 'INCLUDE') {
        if (!item.selectedFields.length) throw new Error('Choose at least one correction field to apply, then select Include.');
        if (ui.comparing || !ui.current) {
          cardMessage(ui, 'Loading the current QDP listing before saving Include…', 'busy', notify);
          await loadComparisons();
        }
        if (!ui.current) throw new Error('The current QDP listing is unavailable. Retry the comparison before choosing Include. Wait and Exclude can still be saved.');
        item.baseline = ui.current;
      }
      const submitted = JSON.stringify(patchFor(ui));
      const result = await request('save', {id:item.id, version:item.version, ...JSON.parse(submitted)});
      const saved = result.item;
      if (!saved || saved.id !== item.id || !Number.isInteger(saved.version) || saved.version <= item.version || saved.decision !== JSON.parse(submitted).decision) {
        throw new Error('The save was not confirmed. Your edits are still here; refresh to check the saved result.');
      }
      const unchanged = JSON.stringify(patchFor(ui)) === submitted;
      const sent=JSON.parse(submitted);
      for(const group of ['fields','changes']) for(const [key,value] of Object.entries(sent[group])) {
        if(ui.edits[group][key]===value) delete ui.edits[group][key];
      }
      if(JSON.stringify(sent.restoreSource)===JSON.stringify(ui.restoreSource)) delete ui.restoreSource;
      if(saved.date!==item.date) reloadDates=true;
      item.version = saved.version;
      if(saved.members)item.members=saved.members;
      ui.savedDecision = saved.decision;
      if (unchanged) { Object.assign(item, saved); dirty.delete(item.id); }
      else { item.date=saved.date; item.status = saved.status; item.error = saved.error; item.result = saved.result; }
      ui.meta.textContent=[dateLabel(saved.date),item.fields.Location].filter(Boolean).join(' · ');
      if (unchanged) showSourceDifferences(ui);
      ui.error.hidden = true;
      const done = unchanged ? (decision ? decisionLabels[decision] : 'Edits saved') : 'Saved. Your newer edits still need saving.';
      cardMessage(ui, done, unchanged ? 'success' : 'info', notify);
      comparisonNote(ui);
      if(result.counts) setCounts(result.counts);
      else await refreshSummary();
    } catch (error) {
      if (decision) item.decision = ui.savedDecision;
      cardMessage(ui, 'Not saved: ' + error.message, 'error', true);
      throw error;
    }
  });
  if(saving.size&&!saving.has(item.id))overlapCounts=true;
  saving.set(item.id, operation);
  controls();
  const finish = () => {
    if (saving.get(item.id) === operation) saving.delete(item.id);
    controls();
    if(overlapCounts && !saving.size){overlapCounts=false;const gen=viewGeneration;void request('counts').then(r=>{if(!saving.size&&gen===viewGeneration){setCounts(r.counts);controls();}}).catch(()=>{});}
    if(reloadDates && !saving.size && !dirty.size && !busy) {reloadDates=false;void load().catch(()=>{});}
  };
  operation.then(finish, finish);
  return operation;
}
function saveOnChange(ui) {
  // A blur can fire change while focus is briefly on the document body.
  // Let the following click save the edit and decision together.
  const focus = document.activeElement;
  if (focus && (focus === document.body || ui.article.contains(focus))) {
    clearTimeout(ui.editTimer);
    ui.editTimer = setTimeout(() => save(ui).catch(() => {}), 300);
  } else save(ui).catch(() => {});
}
// Native selects keep the same interaction on desktop and iPhone. Add the
// review's exact minute to the menu without changing the source value on load.
const clockTimes=Array.from({length:288},(_,i)=>String(Math.floor(i/12)).padStart(2,'0')+':'+String(i%12*5).padStart(2,'0'));
function clockOption(time) {
  const [hour,minute]=time.split(':');
  const label=!time?'Choose time':/^\d\d:\d\d$/.test(time)?(+hour%12||12)+':'+minute+(+hour<12?' AM':' PM'):time;
  const option=node('option',label);option.value=time;return option;
}
function setTimeOptions(select, value) {
  const current=QDPEventTime.minute(value).split('T').pop();
  // A page can have 50 or more selects. Build the full menu on first use.
  if(!select.dataset.clock){
    select.dataset.clock='compact';
    const expand=()=>{
      if(select.dataset.clock==='compact')fillTimeOptions(select,select.value);
    };
    for(const event of ['focus','pointerdown','touchstart','keydown'])select.addEventListener(event,expand);
  }
  if(select.dataset.clock==='full')fillTimeOptions(select,current);
  else {select.replaceChildren(clockOption(current));select.value=current;}
}
function fillTimeOptions(select,current) {
  const values=clockTimes.slice();
  if(current&&!values.includes(current)){values.push(current);values.sort();}
  select.replaceChildren(clockOption(''),...values.map(clockOption));
  select.value=current;select.dataset.clock='full';
}
function field(ui, definition) {
  const label = node('label', definition.label, 'field' + (definition.wide ? ' apify-wide' : ''));
  const value = ui.item.fields[definition.name] || '';
  const time=definition.type==='time';
  const input = node(definition.type === 'textarea' ? 'textarea' : time||definition.type === 'yes-no' ? 'select' : 'input');
  if(time)setTimeOptions(input,value);
  else {
    if (input.tagName === 'SELECT') for (const choice of ['', 'Yes', 'No']) {
      const option = node('option', choice || 'Unspecified'); option.value = choice; input.append(option);
    }
    else if (input.tagName === 'INPUT') input.type = definition.type==='date' ? 'date' : 'text';
    input.value = value;
    if(value && !input.value){input.type='text';input.value=value;}
  }
  input.setAttribute('aria-label', definition.label + ' · ' + title(ui.item));
  if(definition.name==='RawFlyerURL')ui.rawFlyer=input;
  const update=()=>{
    ui.edits.fields[definition.name] = ui.item.fields[definition.name] = input.value;
    markDirty(ui);
  };
  input.addEventListener('input', update);
  input.addEventListener('change', () => {
    if(input.value!==ui.item.fields[definition.name])update();
    if(definition.name==='RawFlyerURL'&&ui.eventArt){pendingGallery(ui,ui.eventArt);controls();}
    saveOnChange(ui);
  });
  label.append(input);
  return label;
}
function dateLabel(date) {
  if (!date) return 'Date unconfirmed';
  try { return new Intl.DateTimeFormat('en-US', {weekday:'short', month:'short', day:'numeric', year:'numeric', timeZone:'UTC'}).format(new Date(date + 'T12:00:00Z')); }
  catch { return date; }
}
function timeLabel(value) {
  if (!value) return 'Not listed';
  try { return new Intl.DateTimeFormat('en-US', {weekday:'short', month:'short', day:'numeric', hour:'numeric', minute:'2-digit', timeZone:'America/New_York', timeZoneName:'short'}).format(new Date(value)); }
  catch { return value; }
}
function flyer(url, label, original) {
  const figure = node('figure', '', 'discovery-flyer');
  const image = node('img'); image.alt = label; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer';
  const previewURL=value=>'/admin/flyer?url='+encodeURIComponent(value);
  let fallback=original && original!==url ? original : '';
  const caption = node('figcaption', 'Flyer preview unavailable. Open the URL to view it.'); caption.hidden = true;
  image.addEventListener('error', () => {
    if(fallback){const next=fallback;fallback='';image.src=previewURL(next);return;}
    image.hidden=true;caption.hidden=false;
    const open=link('Open original image',original||url);if(open)caption.replaceChildren(node('span','Preview unavailable. '),open);
  });
  image.src=previewURL(url);
  figure.append(image, caption);
  return figure;
}
function saveSelection(ui) {
  markDirty(ui);
  // Removing the last check must also remove a previous Include.
  const decision=ui.item.decision==='INCLUDE' && !ui.item.selectedFields.length?'WAIT':undefined;
  return save(ui,{decision,notify:true}).catch(()=>{});
}
function syncFlyerChoice(ui) {
  const {item}=ui, applied=item.selectedFields.includes('flyer');
  for(const {button,url} of ui.gallery||[]) {
    const active=url===null ? !applied : applied && url===item.changes.flyer;
    button.setAttribute('aria-pressed',String(active));
  }
  if(ui.scope) {
    const choice=item.flyerChoices?.find(c=>c.url===item.changes.flyer);
    ui.scope.label.hidden=(choice?.kind || (!item.flyerChoices && item.fields.FlyerKind))==='schedule';
    ui.scope.note.hidden=ui.scope.label.hidden;
  }
}
function selectFlyer(ui,choice) {
  const {item}=ui;
  if(choice) {
    if(item.changes.flyer!==choice.url && ui.scope) {
      ui.scope.input.value=ui.edits.fields.FlyerScope=item.fields.FlyerScope='This occurrence';
      ui.scope.note.textContent='';
    }
    ui.flyerInput.value=ui.edits.changes.flyer=item.changes.flyer=choice.url;
    item.selectedFields=[...new Set([...item.selectedFields,'flyer'])];
  } else item.selectedFields=item.selectedFields.filter(key=>key!=='flyer');
  ui.flyerCheckbox.checked=!!choice;
  syncFlyerChoice(ui);
  return saveSelection(ui);
}
function choiceButton(ui,preview,action) {
  const button=node('button','','discovery-flyer-choice');
  button.type='button';
  button.append(preview,node('span',action));
  button.setAttribute('aria-label',action+' · '+title(ui.item));
  button.disabled=!!busy || ui.comparing || saving.has(ui.item.id);
  return button;
}
function pendingGallery(ui,media) {
  const {item}=ui, f=item.fields, primary=f.Flyer_URL||f.RawFlyerURL||item.changes.flyer;
  media.replaceChildren();ui.gallery=[];
  const ignored=new Set((f.IgnoredDesigns||'').split(',').filter(Boolean));
  const options=[{url:primary,id:f.FlyerDesign||item.id,kind:f.FlyerKind,raw:f.RawFlyerURL||'',saved:!!f.Flyer_URL}];
  try{options.push(...JSON.parse(f.FlyerOptions||'[]'));}catch{ /* Keep the primary image. */ }
  const seen=new Set(),choices=options.filter(o=>{
    if(!o?.url||seen.has(o.url)||(o.url!==primary&&ignored.has(o.id)))return false;
    seen.add(o.url);return true;
  });
  if(!choices.length){
    media.append(node('p','No flyer available.','apify-muted'));return;
  }
  const activeURL=()=>item.fields.ArtworkDecision==='none'?null:(item.fields.Flyer_URL||item.fields.RawFlyerURL||item.changes.flyer||'');
  const sync=()=>{
    for(const {url,button,dismiss} of ui.gallery){
      const active=url===activeURL();
      button.setAttribute('aria-pressed',String(active));
      if(dismiss)dismiss.hidden=active||choices.length===1;
    }
  };
  async function choose(choice){
    const values={ArtworkDecision:choice?'use':'none',FlyerScope:choice?'':'No flyer'};
    if(choice)Object.assign(values,{
      Flyer_URL:choice.saved===false?'':choice.url,RawFlyerURL:choice.saved===false?choice.url:choice.raw||'',
      FlyerDesign:choice.id||'',FlyerKind:choice.kind||'event'
    });
    if((!choice||choice.kind==='schedule') && item.fields.SeriesPlan){
      values.SeriesPlan=JSON.stringify({...JSON.parse(item.fields.SeriesPlan),reuseFlyer:false});
    }
    Object.assign(ui.edits.fields,values);Object.assign(item.fields,values);
    if(ui.rawFlyer)ui.rawFlyer.value=item.fields.RawFlyerURL||'';
    ui.seriesEditor?.refresh();
    markDirty(ui);sync();
    try{await save(ui,{notify:true});}catch{ /* Keep edits visible for retry. */ }
  }
  choices.forEach((choice,i)=>{
    const label=choice.kind==='schedule'?'Temporary schedule':choice.kind==='series'?'Series flyer':'Event flyer';
    const caption=choices.length===1 ? label : 'Flyer '+(i+1)+' · '+label;
    const preview=flyer(choice.url,caption,choice.raw);
    media.append(link(caption,choice.url)||node('span',caption));
    if(locked(item)){media.append(preview);return;}
    const button=choiceButton(ui,preview,choices.length===1?'Use this flyer':'Use flyer '+(i+1));
    button.addEventListener('click',()=>choose(choice));
    const dismiss=node('button','Dismiss this design','discovery-button');dismiss.type='button';
    dismiss.addEventListener('click',async()=>{
      if(choice.url===activeURL())return;
      ignored.add(choice.id);
      ui.edits.fields.IgnoredDesigns=item.fields.IgnoredDesigns=[...ignored].join(',');
      markDirty(ui);
      try{await save(ui,{notify:true});pendingGallery(ui,media);controls();}catch{ /* Displayed by save. */ }
    });
    ui.gallery.push({button,dismiss,url:choice.url});
    media.append(button,dismiss);
  });
  if(!locked(item)){
    const none=node('button','Use no flyer','discovery-button discovery-no-flyer');none.type='button';
    none.addEventListener('click',()=>choose(null));ui.gallery.push({button:none,url:null});
    media.append(none);sync();
  } else if(!activeURL())media.append(node('span','No flyer selected.'));
}
function correctionFlyers(ui) {
  const {item}=ui,current=(ui.current||item.baseline)?.fields?.flyer;
  const proposed=item.changes.flyer || item.fields.Flyer_URL || item.fields.RawFlyerURL;
  const options=(item.flyerChoices||[]).filter(o=>o.url && o.url!==current);
  if(proposed && proposed!==current && !options.some(o=>o.url===proposed))options.push({url:proposed,kind:item.fields.FlyerKind,raw:item.fields.RawFlyerURL});
  const canChoose=ui.flyerCheckbox && options.length && !locked(item) &&
    (item.members || options.length>1 || Object.keys(item.changes).some(k=>k!=='flyer'));
  ui.gallery=[];
  ui.flyers.replaceChildren();
  function addPreview(url,label,choice,action) {
    const preview=flyer(url,label,choice?.raw);
    const heading=link(label,url,'discovery-listing-link') || node('span',label);
    ui.flyers.append(heading);
    if(canChoose) {
      const button=choiceButton(ui,preview,action);
      button.addEventListener('click',()=>selectFlyer(ui,choice));
      ui.gallery.push({button,url:choice?.url??null});
      ui.flyers.append(button);
    } else ui.flyers.append(preview);
  }
  if(current)addPreview(current,'Current QDP flyer',null,'Keep current flyer');
  options.forEach((choice,i)=>{
    const multiple=options.length>1;
    const suffix=choice.kind==='schedule'?' · Temporary schedule':choice.kind==='series'?' · Series flyer':'';
    addPreview(choice.url,(multiple?'Suggested flyer '+(i+1):'Suggested flyer')+suffix,choice,multiple?'Use flyer '+(i+1):'Use suggested flyer');
  });
  ui.flyers.hidden=!current && !options.length;
  syncFlyerChoice(ui);
}
function renderCurrent(ui) {
  correctionFlyers(ui);
  if (ui.renderOtherFields) ui.renderOtherFields();
  for (const [key, element] of ui.currentCells) {
    const value = ui.current?.fields?.[key];
    element.replaceChildren();
    if (key === 'flyer' && value) {
      element.append(link(value, value, 'discovery-url') || node('p', value));
    } else element.append(node('p', key === 'start' || key === 'end' ? timeLabel(value) : value || 'Not listed'));
  }
  comparisonNote(ui);
}
function loadComparisons(force = false) {
  if (listingsJob && !force) return listingsJob;
  const targets = [...cards.values()].filter(ui => ui.item.kind === 'correction');
  if (!targets.length) return Promise.resolve();
  const generation = viewGeneration;
  for (const ui of targets) {
    ui.comparing = true;
    ui.current = null;
    correctionFlyers(ui);
    message(ui.comparisonStatus, 'Loading the current QDP listing…', 'busy');
    for (const element of ui.currentCells.values()) message(element, 'Loading current listing…', 'busy');
  }
  controls();
  const job = request('listings', {eventIds:[...new Set(targets.map(ui => ui.item.eventId))]}).then(data => {
    if (generation !== viewGeneration) return;
    const byId = new Map(data.events.map(event => [event.eventId.toUpperCase(), event]));
    for (const ui of targets) {
      ui.current = byId.get(ui.item.eventId.toUpperCase()) || null;
      if (ui.current) {
        for (const element of ui.currentCells.values()) { element.dataset.state = 'info'; element.setAttribute('aria-busy', 'false'); }
        renderCurrent(ui);
      } else {
        message(ui.comparisonStatus, 'This event was not found in the current QDP Events sheet. Wait or exclude it, or check its QDP listing.', 'error');
        for (const element of ui.currentCells.values()) message(element, 'Listing not found', 'error');
      }
    }
  }).catch(error => {
    if (generation === viewGeneration) for (const ui of targets) {
      ui.current = null;
      message(ui.comparisonStatus, 'Could not load the current listing. ' + error.message, 'error');
      for (const element of ui.currentCells.values()) message(element, 'Current listing unavailable. Use Retry comparison above.', 'error');
    }
    throw error;
  }).finally(() => {
    for (const ui of targets) ui.comparing = false;
    controls();
  });
  listingsJob = job;
  return job;
}
function correctionEditor(ui) {
  const {item, editor} = ui;
  editor.classList.add('discovery-correction-editor');
  if (item.note) editor.append(node('p', item.note, 'discovery-correction-note'));
  const comparison = node('div', '', 'discovery-comparison-status');
  ui.comparisonStatus = node('p', 'Loading the current QDP listing…');
  ui.comparisonStatus.setAttribute('role', 'status'); ui.comparisonStatus.setAttribute('aria-live', 'polite');
  ui.retry = node('button', 'Refresh comparison', 'discovery-button'); ui.retry.type = 'button';
  ui.retry.addEventListener('click', async () => {
    const label = ui.retry.textContent; ui.retry.textContent = 'Refreshing…'; ui.retry.setAttribute('aria-busy', 'true');
    status('Refreshing current QDP comparisons…', 'busy');
    try { await loadComparisons(true); status('Current QDP comparisons refreshed.', 'success'); }
    catch (error) { status('Comparison refresh failed: ' + error.message, 'error'); }
    finally { ui.retry.textContent = label; ui.retry.setAttribute('aria-busy', 'false'); controls(); }
  });
  comparison.append(ui.comparisonStatus, ui.retry); editor.append(comparison);
  const recommended = new Set(item.recommendedFields || Object.keys(item.changes));
  const rendered = new Set(), inputs = new Map();
  const more = node('details', '', 'discovery-more');
  more.append(node('summary', 'Other event fields'));
  const otherFields = node('div', '', 'discovery-other-fields');
  more.append(otherFields);
  function appendChange(key, value, parent, definition = {}, isRecommended = false) {
    if (rendered.has(key) || definition.readOnly) return;
    rendered.add(key);
    const label = fieldLabels[key] || definition.label || key;
    const row = node('section', '', 'discovery-change'); row.dataset.field = key;
    const heading = node('div', '', 'discovery-change-heading');
    heading.append(node('h3', label));
    const apply = node('label', '', 'discovery-apply'), checkbox = node('input');
    checkbox.type = 'checkbox'; checkbox.checked = item.selectedFields.includes(key);
    checkbox.setAttribute('aria-label', 'Apply ' + label + ' · ' + title(item));
    apply.append(checkbox, node('span', 'Apply change')); heading.append(apply);
    const columns = node('div', '', 'discovery-compare');
    const current = node('div', '', 'discovery-current'), proposed = node('div', '', 'discovery-proposed');
    current.append(node('p', 'Current QDP listing', 'discovery-column-label'));
    const currentValue = node('div', 'Loading current listing…', 'discovery-current-value');
    ui.currentCells.set(key, currentValue); current.append(currentValue);
    proposed.append(node('p', isRecommended ? 'Recommended change' : 'Your change', 'discovery-column-label'));
    const long = ['description','lineup','PhotoURLs'].includes(key) || ['long','textarea'].includes(definition.type);
    const combined=key==='start' || key==='end', time=combined||definition.type==='time';
    const input=node(time?'select':long?'textarea':'input');
    const day=combined?node('input'):null;
    const accessible='Proposed ' + label + ' · ' + title(item);
    input.setAttribute('aria-label',accessible);
    if(day){
      day.type='date';
      day.setAttribute('aria-label',accessible.replace(' time ·',' date ·'));
      day.className='discovery-picker-date';
    }
    if(!time){
      input.maxLength = definition.maxLength || 50000;
      if(key==='flyer'||definition.type==='url')input.type='url';
      else if(definition.type==='date')input.type='date';
    }
    const setValue=raw=>{
      if(day)day.value=QDPEventTime.minute(raw).split('T')[0];
      if(time)setTimeOptions(input,raw);
      else input.value=raw||'';
    };
    const readValue=()=>day ? (day.value&&input.value ? day.value+'T'+input.value : '') : input.value;
    inputs.set(key,setValue);
    setValue(value);
    if(key==='flyer'){ui.flyerCheckbox=checkbox;ui.flyerInput=input;}
    const variants=item.alternatives?.[key];
    if(variants?.length>1) {
      const picker=node('select','','discovery-variants');
      picker.setAttribute('aria-label','Choose suggested '+label+' · '+title(item));
      const manual=node('option','Your edit');manual.value='';picker.append(manual);
      variants.forEach((value,index)=>{
        const option=node('option',(index+1)+' · '+(value||'(blank)'));
        option.value=String(index);picker.append(option);
      });
      const sync=()=>{const index=variants.indexOf(item.changes[key]);picker.value=index<0?'':String(index);};
      picker.addEventListener('change',()=>{
        if(picker.value===''){sync();return;}
        const next=variants[Number(picker.value)];
        setValue(next);
        ui.edits.changes[key]=item.changes[key]=next;markDirty(ui);saveOnChange(ui);
      });
      for(const control of [day,input])control?.addEventListener('input',()=>{picker.value='';});
      sync();proposed.append(node('p',variants.length+' different suggestions','discovery-variant-count'),picker);
    }
    if(day)proposed.append(day);
    proposed.append(input);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked && !Object.hasOwn(item.changes,key)) ui.edits.changes[key] = item.changes[key] = readValue();
      item.selectedFields = checkbox.checked ? [...new Set([...item.selectedFields, key])] : item.selectedFields.filter(field => field !== key);
      if(key==='flyer')syncFlyerChoice(ui);
      saveSelection(ui);
    });
    const update = () => {
      ui.edits.changes[key] = item.changes[key] = readValue();
      if (key === 'flyer') {
        if(ui.scope){
          ui.scope.input.value=ui.edits.fields.FlyerScope=item.fields.FlyerScope='This occurrence';
          ui.scope.note.textContent='';
        }
        clearTimeout(ui.flyerTimer);
        ui.flyerTimer = setTimeout(() => correctionFlyers(ui), 300);
      }
      markDirty(ui);
    };
    for(const control of [day,input])if(control){
      control.addEventListener('input',update);
      control.addEventListener('change',()=>{
        if(readValue()!==item.changes[key])update();
        saveOnChange(ui);
      });
    }
    columns.append(current, proposed); row.append(heading, columns); parent.append(row);
  }
  for (const key of recommended) if (Object.hasOwn(item.changes,key)) appendChange(key,item.changes[key],editor,{},true);
  for (const [key,value] of Object.entries(item.changes)) if (!recommended.has(key)) appendChange(key,value,otherFields);
  ui.renderOtherFields = () => {
    for (const definition of ui.current?.editableFields || []) {
      const key = definition.key;
      if (recommended.has(key)) continue;
      if (inputs.has(key) && !Object.hasOwn(item.changes,key)) {
        inputs.get(key)(ui.current.fields[key]);
      }
      appendChange(key,Object.hasOwn(item.changes,key) ? item.changes[key] : ui.current.fields[key],otherFields,definition);
    }
  };
  if (!Object.keys(item.changes).length) editor.append(node('p', 'No recommended changes were supplied. Expand “Other event fields” to make your own corrections.', 'apify-muted'));
  editor.append(more);
}
function eventEditor(ui) {
  const primary = REVIEW_FIELDS.filter(field => field.type !== 'link' && !['Timezone','Review_notes'].includes(field.name));
  for (const definition of primary) ui.editor.append(field(ui, definition));
  ui.editor.append(field(ui, {name:'Review_notes', label:'Review notes', type:'textarea', wide:true}));
  const more = node('details', '', 'discovery-more'); more.append(node('summary', 'Links & IDs'));
  const fields = node('div', '', 'discovery-more-fields');
  for (const definition of [
    {name:'Timezone', label:'Time zone'}, {name:'Event_URL', label:'Event URL', wide:true},
    {name:'Instagram_URL', label:'Instagram URL', wide:true}, {name:'RawFlyerURL', label:'Original flyer image URL', wide:true},
    {name:'VenueID', label:'Venue ID'}, {name:'ArtistIDs (comma-separated)', label:'Artist IDs'},
    {name:'PartyID', label:'Party ID'}, {name:'HostCollectiveIDs (comma-separated)', label:'Collective IDs'}
  ]) fields.append(field(ui, definition));
  more.append(fields); ui.editor.append(more);
}
function showSourceDifferences(ui) {
  ui.differences.replaceChildren();
  const groups=Object.entries(ui.item.sourceValues||{});
  ui.differences.hidden=!groups.length || locked(ui.item);
  if(ui.differences.hidden) return;
  ui.differences.append(node('summary','Saved edits that differ from the source'));
  for(const [group,values] of groups) for(const [key,value] of Object.entries(values)) {
    const row=node('div'), restore=node('button','Use source value','discovery-button');
    restore.type='button';
    const display = raw => (['start','end','StartTime','EndTime'].includes(key) ? QDPEventTime.minute(raw) : raw) || '(blank)';
    row.append(node('strong',fieldLabels[key]||key),node('p','Saved: '+display(ui.item[group][key])),node('p','Source: '+display(value)),restore);
    restore.addEventListener('click',async()=>{
      (ui.restoreSource ||= {})[group]=[...new Set([...(ui.restoreSource?.[group]||[]),key])];
      delete ui.edits[group][key];
      if(group==='changes' && !ui.item.recommendedFields.includes(key)) {
        ui.item.selectedFields=ui.item.selectedFields.filter(k=>k!==key);
        if(ui.item.decision==='INCLUDE'&&!ui.item.selectedFields.length)ui.item.decision='WAIT';
      }
      markDirty(ui);
      try {await save(ui,{notify:true});await flushEdits();await load();} catch { /* The card displays the error. */ }
    });
    ui.differences.append(row);
  }
}
function decisionButtons(ui) {
  const choices = node('fieldset', '', 'apify-decisions');
  choices.append(node('legend', 'Review decision'));
  for (const decision of ['INCLUDE','WAIT','EXCLUDE']) {
    const button = node('button', decision[0] + decision.slice(1).toLowerCase(), 'apify-decision');
    button.type = 'button'; button.dataset.decision = decision;
    button.setAttribute('aria-pressed', String(ui.item.decision === decision));
    button.addEventListener('click', async () => {
      const label = button.textContent; button.textContent = 'Saving…'; button.setAttribute('aria-busy', 'true');
      try { await save(ui, {decision, notify:true}); }
      catch { /* The card and persistent notice retain the exact error. */ }
      finally { button.textContent = label; button.setAttribute('aria-busy', 'false'); controls(); }
    });
    choices.append(button); ui.decisions.push(button);
  }
  return choices;
}
function artworkActions(ui,media,edit){
  const item=ui.item, f=item.fields;
  if(f.FlyerKind&&!item.members&&!ui.gallery)media.append(node('strong',({schedule:'Temporary schedule',series:'Series flyer',event:'Event flyer'})[f.FlyerKind]||'Artwork'));
  if(f.SuggestedSeries && !f.SeriesPlan){
    const apply=node('button','Review new repeat schedule','series-btn');apply.type='button';
    apply.onclick=async()=>{edit('SeriesPlan',f.SuggestedSeries);edit('SuggestedSeries','');await save(ui,{decision:'WAIT'});await flushEdits();await load();};
    media.append(apply);
  }
  if(f.SeriesEvidence)ui.editor.prepend(node('p',f.SeriesEvidence,'series-note apify-wide'));
  if(f.MatchWarning)ui.editor.prepend(node('p',f.MatchWarning,'series-warning apify-wide'));
  const box=node('div','','series-art-actions');ui.artButtons=[];
  const add=(label,run)=>{
    const b=node('button',label,'series-btn');b.type='button';b.onclick=()=>run().catch(e=>cardMessage(ui,e.message,'error',true));
    ui.artButtons.push(b);box.append(b);
  };
  if(item.kind==='correction'&&!item.members&&item.changes.flyer&&Object.keys(item.changes).length===1&&!locked(item)){
    const check=ui.editor.querySelector('[data-field="flyer"] input[type="checkbox"]');
    add('Use suggested flyer',async()=>{
      if(check)check.checked=true;
      item.selectedFields=[...new Set([...item.selectedFields,'flyer'])];await save(ui,{decision:'INCLUDE',notify:true});
    });
    add('Keep current flyer',async()=>{
      item.selectedFields=item.selectedFields.filter(k=>k!=='flyer');if(check)check.checked=false;
      edit('ArtworkDecision','keep');
      await save(ui,{decision:Object.keys(item.changes).every(k=>k==='flyer')?'EXCLUDE':'WAIT',notify:true});
      box.replaceChildren(node('span','Current flyer kept.'));
    });
    add('Decide later',async()=>save(ui,{decision:'WAIT',notify:true}));
  }
  if(box.childElementCount)media.append(box);
}
function card(item) {
  const article = node('article', '', 'apify-card'); article.dataset.kind = item.kind; article.dataset.id = item.id;
  const heading = node('div', '', 'apify-card-header'), summary = node('div', '', 'discovery-card-title');
  const type = node('div', item.kind === 'correction' ? 'Listing correction' : 'New event', 'discovery-card-type');
  if (item.isNew || item.isUpdated) type.append(node('span', item.isUpdated ? 'Updated' : 'New', 'discovery-badge'));
  const meta=node('p',[dateLabel(item.date),item.fields.Location].filter(Boolean).join(' · '),'discovery-card-meta');
  summary.append(type, node('h2', title(item)),meta);
  const state = item.status === 'ready' ? (['Saved to Events and Calendar; website refresh pending.','Calendar receipts reconciled; ID matching pending.','Calendar Pull completed; live publication pending.','Live events published; archive publication pending.'][item.result?.publicationStep||0]) : item.status === 'accepted' ? 'Prepared for Calendar. Add selected to QDP will finish the remaining steps.' : item.status === 'imported' ? 'Website refresh completed.' : item.status === 'existing' ? 'Already present in QDP.' : item.status === 'importing' ? 'Import is processing. Refresh to check its result.' : item.readiness || '';
  if (state) summary.append(node('p', state, 'discovery-card-status'));
  heading.append(summary); article.append(heading);
  const ui = {item, article, meta, edits:{fields:{},changes:{}}, savedDecision:item.decision, current:null, currentCells:new Map(), decisions:[], comparing:false};
  ui.message = node('p', locked(item) ? 'Saved to QDP' : decisionLabels[item.decision] || 'Choose a review decision', 'discovery-save-status');
  ui.message.setAttribute('role', 'status'); ui.message.setAttribute('aria-live', 'polite');
  const bar = node('div', '', 'discovery-decision-bar');
  bar.append(decisionButtons(ui), ui.message); article.append(bar);
  ui.error = node('p', item.error || '', 'discovery-notice discovery-error'); ui.error.hidden = !item.error;
  article.append(ui.error);
  const layout = node('div', '', 'apify-review-layout'), media = node('div', '', 'apify-media');
  const source = item.sourceUrl || item.fields.Instagram_URL || item.fields.Event_URL;
  for(const url of item.sources?.length?item.sources:[source]) {
    const sourceBox=link(url,url,'discovery-url');if(sourceBox)media.append(sourceBox);
  }
  if(item.kind==='event'){
    ui.eventArt=node('div','','discovery-flyers');
    pendingGallery(ui,ui.eventArt);media.append(ui.eventArt);
  }
  if (item.kind === 'correction') {
    ui.flyers = node('div', '', 'discovery-flyers');
    media.append(ui.flyers);
  }
  const listing = item.listingUrl || (item.kind === 'correction' && item.eventId ? location.origin + '/?event=' + encodeURIComponent(item.eventId) : '');
  const publicLink = link('QDP listing', listing); if (publicLink) media.append(publicLink);
  if (item.result?.eventId) { const edit = link('Edit accepted event', location.origin + '/admin/?editEvent=' + encodeURIComponent(item.result.eventId) + '#events'); if (edit) media.append(edit); }
  ui.editor = node('fieldset', '', 'apify-editor'); ui.editor.disabled = locked(item);
  if (item.kind === 'correction') correctionEditor(ui); else eventEditor(ui);
  if(globalThis.QDPSeries) {
    const edit=(key,value)=>{ui.edits.fields[key]=item.fields[key]=value;markDirty(ui);saveOnChange(ui);};
    if(item.kind==='event'){
      const editor=ui.seriesEditor=globalThis.QDPSeries.editor(item,edit);
      ui.editor.append(editor);
      ui.editor.addEventListener('change',e=>{if(!editor.contains(e.target))editor.refresh();});
    }
    if(item.changes.flyer && item.baseline?.seriesId && (item.fields.FlyerKind!=='schedule'||item.flyerChoices?.some(c=>c.kind!=='schedule'))){
      const scope=node('select');
      for(const value of ['This occurrence','Entire series','This and following'])scope.add(new Option(value,value));
      scope.value=item.fields.FlyerScope||'This occurrence';
      const label=node('label','Flyer applies to','series-scope');label.append(scope);ui.editor.append(label);
      const note=node('p','','series-note apify-wide');ui.editor.append(note);
      ui.scope={input:scope,label,note};
      scope.addEventListener('change',async()=>{
        const value=scope.value;note.textContent='';
        if(value==='This occurrence'){edit('FlyerScope',value);return;}
        scope.disabled=true;controls();
        try{
          const info=await seriesRequest('admin.series',{mode:'detail',eventId:item.eventId});
          const dates=info.dates.filter(x=>(!x.personal||x.eventId===item.eventId)&&(value==='Entire series'||x.day>=info.day));
          note.textContent='Includes new dates and these current nights · '+dates.map(x=>x.day).join(', ')+'. Other custom flyers stay in place.';
          edit('FlyerScope',value);
        }catch(e){scope.value=item.fields.FlyerScope||'This occurrence';note.textContent=e.message;}
        finally{scope.disabled=false;controls();}
      });
    }
    artworkActions(ui,media,edit);
  }
  ui.differences=node('details','','discovery-more');showSourceDifferences(ui);ui.editor.append(ui.differences);
  ui.save = node('button', 'Save edits', 'discovery-button'); ui.save.type = 'button';
  ui.save.addEventListener('click', async () => {
    ui.save.textContent = 'Saving…'; ui.save.setAttribute('aria-busy', 'true');
    try { await save(ui, {notify:true}); }
    catch { /* Displayed by save. */ }
    finally { ui.save.textContent = 'Save edits'; ui.save.setAttribute('aria-busy', 'false'); controls(); }
  });
  const saveRow = node('div', '', 'discovery-save-row'); saveRow.append(ui.save, node('span', 'Edits also save when you leave a field.', 'discovery-save-hint'));
  ui.editor.append(saveRow); layout.append(media, ui.editor); article.append(layout);
  const bottom = node('div', '', 'discovery-decision-bar discovery-decision-bottom');
  bottom.append(decisionButtons(ui));
  article.append(bottom);
  cards.set(item.id, ui);
  return article;
}
function renderCoverage(coverage) {
  coverageRaw = JSON.stringify(coverage || {}, null, 2);
  el.coverage.replaceChildren();
  const entries = [];
  const read = (object, prefix = '') => {
    for (const [key, value] of Object.entries(object || {})) {
      const label = (prefix ? prefix + ' · ' : '') + key.replace(/[_-]/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
      if (value && typeof value === 'object' && !Array.isArray(value)) read(value, label);
      else entries.push([label, Array.isArray(value) ? value.length + ' recorded' : String(value ?? 'Not recorded')]);
    }
  };
  read(coverage);
  if (!entries.length) { el.coverage.append(node('p', 'No coverage details recorded for the latest review.', 'apify-muted')); return; }
  const list = node('dl', '', 'discovery-coverage-list');
  for (const [label, value] of entries.slice(0, 50)) list.append(node('dt', label), node('dd', value));
  el.coverage.append(list);
}
function renderChecks(check, storage) {
  const alert=el['storage-alert'], box=el['account-checks'];
  alert.hidden=!['failed','warning','critical','unknown'].includes(storage?.level);
  if(!alert.hidden)alert.textContent=storage.level==='failed'?'Storage cleanup failed. Check the review before the next scrape.':
    storage.level==='unknown'?'Discovery storage usage could not be measured.':
    (storage.level==='critical'?'Critical: ':'Warning: ')+storage.percent+'% of discovery storage allocated at the last check.';
  el['check-date'].textContent=check ? 'Latest scrape · '+dateLabel(check.day) : '';
  box.replaceChildren();
  if(!check?.reported){
    box.append(node('p','Account results are unavailable for this scrape.'));
    return;
  }
  const group=(label,handles,count,collapse=false)=>{
    const names=[...new Set(handles.filter(name=>/^(?!.*\.\.)[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$/i.test(name)))];
    const total=Math.max(count||0,names.length);
    if(!total&&collapse)return;
    const part=node(collapse?'details':'div','','discovery-check-group');
    part.append(node(collapse?'summary':'h4',label+' · '+total));
    if(collapse)part.append(node('p','Instagram returned no posts. The scraper cannot distinguish private accounts from empty results.'));
    if(names.length){
      const list=node('div','','discovery-handles');
      for(const name of names)list.append(link('@'+name,'https://www.instagram.com/'+name+'/', 'discovery-handle'));
      part.append(list);
    }
    if(total>names.length)part.append(node('p','Usernames unavailable for '+(total-names.length)+' account(s).'));
    box.append(part);
  };
  if(check.capped||check.status!=='SUCCEEDED')box.append(node('p','Collection was incomplete. Some accounts may be missing.'));
  group('Couldn’t access',check.inaccessible,check.unavailableCount);
  group('May have more than five posts',check.possibleGaps);
  group('Private or empty',check.privateOrEmpty,check.privateOrEmptyCount,true);
}
async function refreshSummary() {
  const data = await request('bootstrap');
  summaryRevision=data.runRevision||'';
  renderChecks(data.profileCheck,data.storage);
  setCounts(data.counts);
  const run = data.runs[0];
  el['run-status'].textContent = run ? 'Latest review · ' + dateLabel(run.day) + ' · ' + run.status.replace(/[_-]/g, ' ') : 'Your saved backlog is ready.';
  renderCoverage(data.checkpoint?.value?.coverage || run?.data?.coverage || {});
  controls();
}
let summaryLoaded=false,summaryRevision='';
async function load(refreshCoverage=false) {
  busy++; controls(); el.items.setAttribute('aria-busy', 'true');
  status('Loading discoveries…', 'busy', false);
  try {
    const data = await request('items', {groupCorrections:true, view:el.view.value, query:el.query.value, offset,withCounts:summaryLoaded&&!refreshCoverage});
    rows = data.items; total = data.total; cards.clear(); viewGeneration++; listingsJob = null;
    el.items.replaceChildren(...rows.map(card));
    if (!rows.length) {
      const empty = node('div', '', 'discovery-empty'); empty.append(node('h2', 'Nothing in this view'), node('p', 'Try another view or clear your search.')); el.items.append(empty);
    }
    el.count.textContent = total + ' ' + el.view.options[el.view.selectedIndex].text.toLowerCase() + ' item' + (total === 1 ? '' : 's');
    el.page.textContent = total ? (offset + 1) + '–' + Math.min(offset + 25, total) + ' of ' + total : 'No items';
    void loadComparisons().catch(() => {});
    if(!summaryLoaded||refreshCoverage||(data.runRevision!=null && summaryRevision!==data.runRevision)){await refreshSummary();summaryLoaded=true;} else if(data.counts)setCounts(data.counts);
    status('', 'info', false);
  } catch (error) { status('Could not load the inbox: ' + error.message, 'error'); throw error; }
  finally { busy--; el.items.setAttribute('aria-busy', 'false'); controls(); }
}
async function flushEdits() {
  await Promise.all([...saving.values()]);
  for (const ui of [...dirty.values()]) await save(ui);
}
async function action(button, label, work) {
  busy++; const original = button.textContent; button.textContent = label; button.setAttribute('aria-busy', 'true'); controls();
  status(label, 'busy');
  try { await work(); }
  catch (error) { status(error.message, 'error'); }
  finally { busy--; button.textContent = original; button.setAttribute('aria-busy', 'false'); controls(); }
}
el.add.addEventListener('click', () => action(el.add, 'Adding selected items…', async () => {
  await flushEdits();
  const selection = await request('selected',{applyExclusions:true}), ids = new Set(), errors = [], warnings = [], completed = new Set(), calendar = [];
  offset=0;
  if (!selection.items.length) {
    await load(true);
    status(selection.excluded ? 'Exclusions applied. No events added.' : 'No saved Include selections are ready to add.', 'info');
    return;
  }
  const options = await request('import-options');
  const batchSize = options.phased ? 20 : 5;
  const collect = (data, preparing = false) => {
    for (const result of data.results) {
      if (result.warning) warnings.push(result.warning);
      if (result.error) errors.push(result.error);
      else if (result.needsCalendar) {
        if (!preparing) throw new Error('Calendar creation is still pending. Refresh before retrying the saved selection.');
        if (!Number.isInteger(result.version)) throw new Error('The saved row revision was not confirmed. Refresh before retrying.');
        calendar.push({id:result.id, version:result.version});
      } else { completed.add(result.id); if (result.needsPublish) ids.add(result.id); }
    }
  };
  // Finish every Sheet batch before starting any Calendar creation batch.
  for (let index = 0; index < selection.items.length; index += batchSize) {
    status((options.phased ? '1 of 3 · Saving event rows: ' : 'Adding selected items: ') + index + ' of ' + selection.items.length + ' checked…', 'busy');
    collect(await request('import', {items:selection.items.slice(index, index + batchSize), ...(options.phased ? {phase:'sheet'} : {})}), options.phased);
  }
  for (let index = 0; index < calendar.length; index += batchSize) {
    status('2 of 3 · Creating Calendar events and applying corrections: ' + index + ' of ' + calendar.length + ' checked…', 'busy');
    collect(await request('import', {phase:'calendar',items:calendar.slice(index, index + batchSize)}));
  }
  if (ids.size) {
    status(options.phased ? '3 of 3 · Matching IDs with one Calendar Pull, then refreshing QDP…' : 'Refreshing QDP for ' + ids.size + ' item(s)…', 'busy');
    const phases=['Reconciling Calendar receipts','Matching IDs with one Calendar Pull','Publishing live events','Publishing archive data'];
    let outcome;
    do {
      status('3 of 3 · '+phases[outcome?.step || 0]+(outcome?.processing?' · in progress in another request…':'…'),'busy');
      outcome=await request('publish',{ids:[...ids],stepwise:true});
      if(outcome.processing) await new Promise(resolve=>setTimeout(resolve,2500));
    } while(outcome.pending);
  }
  await load(true);
  status(completed.size + ' item(s) completed.' + (errors.length ? '\n' + errors.length + ' need attention:\n' + [...new Set(errors)].join('\n') : '') + (warnings.length ? '\n' + [...new Set(warnings)].join('\n') : '') + (options.notice ? '\n' + options.notice : ''), errors.length ? 'error' : 'success');
}));
el.refresh.addEventListener('click', () => action(el.refresh, 'Refreshing inbox…', async () => {
  await flushEdits(); await load(true); status('Inbox refreshed.', 'success');
}));
el.view.addEventListener('change', () => action(el.refresh, 'Loading view…', async () => {
  await flushEdits(); offset = 0; await load(); status('View updated.', 'success');
}));
el.query.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => action(el.refresh, 'Searching…', async () => {
    await flushEdits(); offset = 0; await load(); status(total + ' matching item(s).', 'success');
  }), 350);
});
for (const [button, direction] of [[el.previous, -1], [el.next, 1]]) button.addEventListener('click', () => action(button, 'Loading…', async () => {
  await flushEdits(); offset = Math.max(0, offset + direction * 25); await load(); status('Page loaded.', 'success');
}));
el.export.addEventListener('click', () => action(el.export, 'Preparing Excel…', async () => {
  await flushEdits(); const all = []; let page = 0, count;
  do {
    status('Preparing Excel: ' + all.length + ' item(s) collected…', 'busy');
    const data = await request('items', {groupCorrections:true, view:el.view.value, query:el.query.value, offset:page, limit:50});
    all.push(...data.items); count = data.total; page += 50;
  } while (page < count);
  downloadReview(all, coverageRaw); status('Excel ready. Your download has started.', 'success');
}));
window.addEventListener('beforeunload', event => { if (dirty.size || saving.size) { event.preventDefault(); event.returnValue = ''; } });
load().catch(() => {});

// Read through the existing owner endpoint. No access or writes from the task token.
async function seriesRequest(action,body){
    const res=await fetch('/admin/api',{method:'POST',credentials:'same-origin',cache:'no-store',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,action})});
    const data=await res.json();if(!res.ok||data.ok!=='yes')throw Error(data.error||'Load the current Admin dashboard.');
    return data;
}
if(globalThis.QDPSeries) {
  const refreshSeries=async()=>{
    const {series}=await seriesRequest('admin.series',{mode:'reminders'});
    globalThis.QDPSeries.dashboard(series?.filter(s=>s.reminder),(id,mode)=>globalThis.QDPSeries.open(id,mode,seriesRequest,async()=>{await flushEdits();await refreshSeries();await load();}));
  };
  refreshSeries().catch(()=>{ /* Older deployments lack the series endpoint. */ });
}
