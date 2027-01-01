/* Apex private preview — website pages only (logo + small helpers).
   App pages do NOT use this file: they bind to the real backend via
   assets/app-api.js -> assets/api-client.js. There is no fixture seed
   and no browser-storage state anywhere in this bundle. */
'use strict';
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
const LOGO = '<svg width="38" height="34" viewBox="0 0 38 34" aria-hidden="true"><path d="M19 2 36 32 H28 L19 15 L10 32 H2 Z" fill="none" stroke="#F97316" stroke-width="4" stroke-linejoin="round"/><path d="M12 25 H26" stroke="#111827" stroke-width="4"/></svg>';
function logoHTML(href) {
  return '<a class="logo" href="' + href + '">' + LOGO +
    '<span><span class="name">APEX</span><br><span class="sub">FIELD OPERATIONS</span></span></a>';
}
if (typeof module !== 'undefined') module.exports = { esc, logoHTML };
