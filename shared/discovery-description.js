// New reviews supply written copy. Give older, incomplete proposals an editable
// invitation using only the details already on their card.
export function hasCopy(value) {
  const copy=String(value||'').trim();
  return !!copy && !/^(?:hold|wait(?:ing)?|tba|tbd|n\/a|unknown|pending|none|[-–—])(?:[.!\s]*|\s*[:–—-][\s\S]*)$/i.test(copy) &&
    !/^https?:\/\/\S+$/i.test(copy);
}
export function draftDescription(fields) {
  const fact = value => {
    const s=String(value||'').replace(/^\[?HOLD\b\]?\s*[:–—-]?\s*/i,'').trim();
    return hasCopy(s) && !/https?:\/\/|@?\b(?:tba|tbd|unconfirmed|unknown|rumored|pending|hold)\b|\?|\b\d{1,2}(:\d\d)?\s*[ap]\.?m\.?\b/i.test(s) ? s : '';
  };
  const title=fact(fields['Title (internal)']), venue=fact(fields.Location);
  const where=venue && !title.toLowerCase().includes(venue.toLowerCase()) ? ' at '+venue : '';
  const names=String(fields.Lineup_Raw||'').split(/[;\n]+/).map(fact).filter(Boolean);
  const lineup=new Intl.ListFormat('en-US',{type:'conjunction'}).format(names);
  if(title && lineup && !title.toLowerCase().includes(lineup.toLowerCase()))return `Grab a friend and come dance with ${lineup} at ${title}${where ? ' ('+venue+')' : ''}.`;
  if(title)return `Meet on the dance floor for ${title}${where}. Who are you bringing?`;
  if(lineup)return `Come dance with ${lineup}${where}. Bring someone who’ll stay for one more song.`;
  return `Tell your friends where to find you. Meet on the dance floor${where}.`;
}
