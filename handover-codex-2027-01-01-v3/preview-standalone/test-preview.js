'use strict';
const fs = require('fs'), path = require('path');
const root = __dirname;
const { seed, lineTotal, quoteTotal, money, pendingCount } = require('./assets/apex.js');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL:', name)); };

// Pricing rules
ok('blank rate = no price', lineTotal({ qty: 1.5, rate: null }) === null);
ok('empty-string rate = no price', lineTotal({ qty: 1, rate: '' }) === null);
ok('typed 0 is a real £0 line', lineTotal({ qty: 1, rate: 0 }) === 0);
ok('priced line maths', lineTotal({ qty: 2, rate: 55 }) === 110);
ok('negative rate blocked', lineTotal({ qty: 1, rate: -5 }) === null);
ok('zero qty blocked', lineTotal({ qty: 0, rate: 50 }) === null);
const s = seed();
ok('fixture Q-1041 incomplete (blank rates)', quoteTotal(s.quotes[0]) === null);
ok('fixture Q-1042 complete £110', quoteTotal(s.quotes[1]) === 110);
ok('all new quotes Pending Review by default',
   s.quotes.filter(q => q.status === 'Pending Review').length === 2);
ok('pending count', pendingCount(s) === 2);
ok('rate card starts empty', s.settings.rate === '');
ok('auto-confirm off by default', s.settings.autoConfirm === false);
ok('money format', money(1234.5) === '£1,234.50');

// Files + content guards
const pages = ['index.html','how.html','who.html','get-started.html',
  'app/dispatch.html','app/quotes.html','app/holds.html','app/route.html','app/settings.html'];
for (const p of pages) {
  const f = path.join(root, p);
  ok('exists ' + p, fs.existsSync(f));
  const html = fs.readFileSync(f, 'utf8');
  ok(p + ' labelled preview/fixture', /PRIVATE PREVIEW/.test(html) && /fixture/i.test(html));
  ok(p + ' no Coming Soon camouflage', !/coming soon/i.test(html));
  ok(p + ' no Stripe', !/stripe/i.test(html));
  ok(p + ' skip link + main landmark', /class="skip-link" href="#main"/.test(html) && /<main id="main"/.test(html));
  ok(p + ' one h1', (html.match(/<h1[ >]/g)||[]).length === 1);
  ok(p + ' buttons typed', !/<button(?![^>]*type=)/.test(html));
  // inline script syntax
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try { new Function(m[1]); } catch (e) { ok(p + ' inline JS parses: ' + e.message, false); }
  }
  // local links resolve
  for (const m of html.matchAll(/href="([^"#]+)"/g)) {
    const href = m[1].split('?')[0];
    if (/^(https?:|mailto:)/.test(href)) continue;
    ok(p + ' link -> ' + href, fs.existsSync(path.join(path.dirname(f), href)));
  }
}
const all = pages.map(p => fs.readFileSync(path.join(root, p), 'utf8')).join('\n');
ok('£495 + £79 Levy & Loom present', /£495/.test(all) && /£79/.test(all) && /Levy &amp; Loom|Levy & Loom/.test(all));
ok('Pending Review present', /Pending Review/.test(all));
ok('Maps P0 honesty on Route', /launch-essential/.test(fs.readFileSync(path.join(root,'app/route.html'),'utf8')));
for (const p of pages.slice(0,4)) ok(p + ' meta description', /name="description"/.test(fs.readFileSync(path.join(root,p),'utf8')));
ok('design tokens in CSS', ['#111827','#F97316','#F5F3ED'].every(c =>
  fs.readFileSync(path.join(root,'assets/style.css'),'utf8').includes(c)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
