/* Apex private preview — fixture data only. Nothing here talks to a server,
   sends a message, or takes a payment. State lives in this browser only. */
'use strict';
const KEY = 'apex-preview-fixtures-v1';

function seed() {
  return {
    quotes: [
      { id:'Q-1041', fixture:true, customer:'Fixture customer A', trade:'Plumbing & Heating',
        title:'Replace kitchen tap', scope:'Remove the old tap, fit the replacement, check for leaks.',
        postcode:'W6 (fixture)', when:'Tomorrow, 9:00am (fixture)', status:'Pending Review', age:'Waiting 22 min',
        lines:[ {label:'Labour — 1.5 hrs', qty:1.5, rate:null, unit:'hr'},
                {label:'Parts — tap and fittings', qty:1, rate:null, unit:'item'} ] },
      { id:'Q-1042', fixture:true, customer:'Fixture customer B', trade:'Electrical',
        title:'Replace two light fittings', scope:'Take down both fittings, fit the new ones, test both circuits.',
        postcode:'SW11 (fixture)', when:'Tomorrow, 1:30pm (fixture)', status:'Pending Review', age:'Waiting 1 hr 5 min',
        lines:[ {label:'Labour — 2 hrs at fixture rate', qty:2, rate:55, unit:'hr'},
                {label:'Parts — supplied by customer', qty:1, rate:0, unit:'item'} ] },
      { id:'Q-1038', fixture:true, customer:'Fixture customer C', trade:'Carpentry & Joinery',
        title:'Rehang garden gate', scope:'New hinges, plane the edge, check it shuts clean.',
        postcode:'W12 (fixture)', when:'Friday, 10:00am (fixture)', status:'Approved', age:'Decided yesterday',
        lines:[ {label:'Labour — 1 hr at fixture rate', qty:1, rate:50, unit:'hr'},
                {label:'Parts — hinges (fixture price)', qty:1, rate:14, unit:'item'} ] }
    ],
    holds: [
      { id:'H-207', fixture:true, customer:'Fixture customer D', job:'Boiler service (fixture)',
        slot:'Thursday 8:00–10:00am (fixture)', status:'Provisional hold',
        alternatives:['Thursday 2:00–4:00pm (fixture)','Friday 8:00–10:00am (fixture)'] },
      { id:'H-208', fixture:true, customer:'Fixture customer E', job:'Leaking radiator valve (fixture)',
        slot:'Friday 11:00am–1:00pm (fixture)', status:'Provisional hold',
        alternatives:['Friday 3:00–5:00pm (fixture)','Monday 9:00–11:00am (fixture)'] }
    ],
    route: ['Q-1041','Q-1042','Q-1038'],
    settings: { rate:'', callout:'', firstHour:'', emergency:'', markup:'',
      baseArea:'', radius:'', towns:'', hours:'', maxJobs:'', gap:'',
      autoConfirm:false, saved:false }
  };
}
function load() {
  try { const raw = localStorage.getItem(KEY); if (raw) return JSON.parse(raw); } catch (e) {}
  const s = seed(); save(s); return s;
}
function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {} }
function resetFixtures() { const s = seed(); save(s); return s; }

/* Pricing rule, same as the real product: a blank rate means NO price.
   Apex never invents a price, and a missing rate is never shown as £0. */
function lineTotal(line) {
  if (line.rate === null || line.rate === '' || line.rate === undefined) return null;
  const q = Number(line.qty), r = Number(line.rate);
  if (!isFinite(q) || !isFinite(r) || q <= 0 || r < 0) return null;
  return Math.round(q * r * 100) / 100;
}
function quoteTotal(q) {
  let total = 0;
  for (const line of q.lines) { const t = lineTotal(line); if (t === null) return null; total += t; }
  return Math.round(total * 100) / 100;
}
function money(n) { return '£' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role','status');
    t.setAttribute('aria-live','polite'); document.body.appendChild(t); }
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => { t.hidden = true; }, 5200);
}
function pendingCount(state) { return state.quotes.filter(q => q.status === 'Pending Review').length; }
function paintBadges(state) {
  const n = pendingCount(state);
  document.querySelectorAll('[data-pending-badge]').forEach(b => {
    b.textContent = n; b.hidden = n === 0;
    b.setAttribute('aria-label', n + ' quotes pending review');
  });
}
const LOGO = '<svg width="38" height="34" viewBox="0 0 38 34" aria-hidden="true"><path d="M19 2 36 32 H28 L19 15 L10 32 H2 Z" fill="none" stroke="#F97316" stroke-width="4" stroke-linejoin="round"/><path d="M12 25 H26" stroke="#111827" stroke-width="4"/></svg>';
function logoHTML(href) {
  return '<a class="logo" href="' + href + '">' + LOGO +
    '<span><span class="name">APEX</span><br><span class="sub">FIELD OPERATIONS</span></span></a>';
}
if (typeof module !== 'undefined') module.exports = { seed, lineTotal, quoteTotal, money, esc, pendingCount };
