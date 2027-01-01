'use strict';
// Page/content guards for the preview bundle. App-page API binding is
// covered by test/page-api-binding.test.mjs; the full backend workflow
// by test/fixture-workflow.test.mjs.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, 'public');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL:', name)); };

const pages = ['index.html','how.html','who.html','get-started.html',
  'app/dispatch.html','app/quotes.html','app/holds.html','app/route.html',
  'app/settings.html','app/live.html'];
for (const p of pages) {
  const f = path.join(root, p);
  ok('exists ' + p, fs.existsSync(f));
  const html = fs.readFileSync(f, 'utf8');
  ok(p + ' labelled preview/fixture', /PRIVATE PREVIEW/.test(html) && /fixture/i.test(html));
  ok(p + ' no Coming Soon camouflage', !/coming soon/i.test(html));
  ok(p + ' no Stripe', !/stripe/i.test(html));
  ok(p + ' no browser-storage state', !/localStorage|sessionStorage/.test(html));
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    try { new Function(m[1]); } catch (e) { ok(p + ' inline JS parses: ' + e.message, false); }
  }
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
ok('design tokens in CSS', ['#111827','#F97316','#F5F3ED'].every(c =>
  fs.readFileSync(path.join(root,'assets/style.css'),'utf8').includes(c)));
ok('app-api asset exists', fs.existsSync(path.join(root,'assets/app-api.js')));
ok('api-client asset exists', fs.existsSync(path.join(root,'assets/api-client.js')));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
