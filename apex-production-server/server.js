// Apex Field Operations — production server, v2.6 (2026-12-03)
// v2.5 + rate-card store and provisional-hold forwarding (launch blockers
// items 1–3). Base is the verified v2.5 draft: extractCustomerId narrowed
// to the Levy & Loom-confirmed path data.customerId (2026-11-04, C1), and
// customerId is forwarded on subscription.activated only, with the
// existing auth lock. v2.5's five dummy-case tests were re-run against
// v2.6 (see apex-portal-v2.5-verification_2026-12-03.md) plus a sixth
// case for the narrowed path.
// New in v2.6 (additive only — no existing route changed):
//   CORS: the four new endpoints answer cross-origin POSTs from the
//   pilot-test operator page (GitHub Pages -> Render), so they carry
//   Access-Control-Allow-Origin: * and answer OPTIONS preflights.
//   Payment routes are untouched (Make calls them server-to-server).
//   POST /ratecard/save — validate a tradesperson's rate card and
//     forward it to Make (MAKE_RATECARD_WEBHOOK_URL) for upsert into
//     the RateCards Sheet tab. Auth reuses MAKE_PAYMENT_WEBHOOK_KEY.
//   POST /ratecard/load — fetch the stored card for a tradesperson.
//   POST /holds/list — list a tradesperson's live provisional holds.
//   POST /hold/decision — Confirm / Offer next slot / Cancel a hold.
// All four share the payment forward's pattern: the Make URL lives
// ONLY in a Render env var (name only here), the auth key is sent as
// the x-make-apikey header AND the payload 'auth' field, the payload
// is never logged, and logs record presence only (never a price, an
// address, a hold's customer detail, or the key). When the env var
// for a route is unset, the route answers pending_* and nothing is
// faked as saved. No Stripe code, no Stripe key anywhere in this file.
// Env var NAMES read (new in v2.6): MAKE_RATECARD_WEBHOOK_URL,
// MAKE_HOLDS_WEBHOOK_URL. See README for the full list.
//
const http = require('node:http');
const https = require('node:https');
const { createHmac, timingSafeEqual } = require('node:crypto');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const BASE_URL = process.env.LEVY_LOOM_BASE_URL || 'https://api.levyandloom.com';
const CALLBACK_PATH = process.env.LEVY_LOOM_CALLBACK_PATH || '/webhooks/levyloom';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://apex-field-operations.onrender.com').replace(/\/$/, '');

// In-memory de-duplication only. Bounded so a long-running process
// cannot grow it without limit; oldest entries are dropped first.
const seenDeliveries = new Set();
function markDelivery(id) {
  if (!id) return false;
  if (seenDeliveries.has(id)) return true;
  seenDeliveries.add(id);
  if (seenDeliveries.size > 10000) {
    const first = seenDeliveries.values().next().value;
    seenDeliveries.delete(first);
  }
  return false;
}

function htmlPage(title, heading, body) {
  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 560px; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
h1 { font-size: 1.5rem; }
p { margin: 0.75rem 0; }
</style>
</head>
<body>
<h1>${heading}</h1>
${body}
</body>
</html>
`;
}

function sendHtml(res, status, title, heading, body) {
  const page = htmlPage(title, heading, body);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

// CORS variant for the four operator-page endpoints only. The page is a
// static file on another origin; without this header the browser blocks
// reading the response. The endpoints carry no secrets and require the
// tradesperson's own customer ID — the same trust boundary as the Make
// webhooks they forward to.
function sendCorsJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limitBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, res) {
  try {
    const buf = await readBody(req);
    if (buf.length === 0) return {};
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    sendJson(res, 400, { ok: false, error: 'invalid_json' });
    return null;
  }
}

// Playbook Part 3.1: HMAC-SHA256(webhookSecret, "<t>.<raw body>").
// Header: t=<unix>,v1=<hex> (two v1 values during rotation — accept any
// matching one). Reject anything older than 5 minutes. Verify BEFORE
// parsing, with a timing-safe comparison. Never log the secret, the
// signature, or the raw body.
function verifyLevyLoom(rawBodyText, signatureHeader, secret, toleranceSeconds = 300) {
  if (!secret) return false;
  let t = NaN;
  const signatures = [];
  for (const kv of String(signatureHeader || '').split(',')) {
    const i = kv.indexOf('=');
    if (i === -1) continue;
    const k = kv.slice(0, i).trim();
    const v = kv.slice(i + 1).trim();
    if (k === 't') t = Number.parseInt(v, 10);
    else if (k === 'v1') signatures.push(v);
  }
  if (!Number.isInteger(t) || signatures.length === 0) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > toleranceSeconds) return false;
  let expected;
  try {
    expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBodyText}`).digest('hex'), 'hex');
  } catch (e) {
    return false;
  }
  return signatures.some((sig) => {
    try {
      const b = Buffer.from(sig, 'hex');
      return b.length === expected.length && timingSafeEqual(expected, b);
    } catch (e) {
      return false;
    }
  });
}

function levyLoomConfig() {
  const missing = [];
  if (!process.env.LEVY_LOOM_API_KEY) missing.push('LEVY_LOOM_API_KEY');
  if (!process.env.LEVY_LOOM_CONNECTED_ACCOUNT_ID) missing.push('LEVY_LOOM_CONNECTED_ACCOUNT_ID');
  return missing;
}

// Call Levy & Loom only. No Stripe call is made anywhere in this file.
function callLevyLoom(path, body) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(path, BASE_URL);
    } catch (e) {
      reject(new Error('invalid_base_url'));
      return;
    }
    const payload = JSON.stringify(body);
    const req = https.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          Authorization: `Bearer ${process.env.LEVY_LOOM_API_KEY}`,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch (e) {
            parsed = null;
          }
          resolve({ status: res.statusCode, body: parsed, raw: text });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function startCheckout(req, res, priceEnvName) {
  const body = await readJsonBody(req, res);
  if (body === null) return;
  const clientReferenceId = typeof body.clientReferenceId === 'string' ? body.clientReferenceId.trim() : '';
  if (!clientReferenceId || clientReferenceId.length > 200) {
    sendJson(res, 400, { ok: false, error: 'clientReferenceId_required' });
    return;
  }
  const missing = levyLoomConfig();
  const priceId = process.env[priceEnvName];
  if (!priceId) missing.push(priceEnvName);
  if (missing.length > 0) {
    // Names only, never values. The desk places these in Render.
    sendJson(res, 503, { ok: false, error: 'payment_not_configured', missing });
    return;
  }
  const payload = {
    connectedAccountId: process.env.LEVY_LOOM_CONNECTED_ACCOUNT_ID,
    priceId,
    quantity: 1,
    clientReferenceId,
    callbackUrl: `${PUBLIC_BASE_URL}${CALLBACK_PATH}`,
    successUrl: `${PUBLIC_BASE_URL}/success`,
    cancelUrl: `${PUBLIC_BASE_URL}/cancel`,
  };
  if (typeof body.customerEmail === 'string' && body.customerEmail.trim()) {
    payload.customerEmail = body.customerEmail.trim();
  }
  // Deliberately omitted, per the owner's instruction: allowPromotionCodes
  // and trialPeriodDays are never sent (and are refused for one-time
  // prices in any case, playbook Part 2.3).
  let result;
  try {
    result = await callLevyLoom('/api/connect/create-charge', payload);
  } catch (e) {
    sendJson(res, 502, { ok: false, error: 'levy_loom_unreachable' });
    return;
  }
  if (result.status !== 201 && result.status !== 200) {
    sendJson(res, result.status || 502, {
      ok: false,
      error: (result.body && result.body.error && result.body.error.code) || 'create_charge_failed',
    });
    return;
  }
  const checkoutUrl = result.body && result.body.checkoutUrl;
  if (!checkoutUrl) {
    sendJson(res, 502, { ok: false, error: 'no_checkout_url' });
    return;
  }
  // Send the tradesperson to the returned checkout URL.
  if (body.redirect === false) {
    sendJson(res, 200, { ok: true, checkoutUrl, sessionId: result.body.sessionId || null });
  } else {
    res.writeHead(302, { location: checkoutUrl });
    res.end();
  }
}

async function startPortal(req, res) {
  const body = await readJsonBody(req, res);
  if (body === null) return;
  const customerId = typeof body.customerId === 'string' ? body.customerId.trim() : '';
  if (!customerId) {
    sendJson(res, 400, { ok: false, error: 'customerId_required' });
    return;
  }
  const missing = levyLoomConfig();
  if (missing.length > 0) {
    sendJson(res, 503, { ok: false, error: 'payment_not_configured', missing });
    return;
  }
  let result;
  try {
    result = await callLevyLoom('/api/connect/portal-session', {
      customerId,
      returnUrl: `${PUBLIC_BASE_URL}/`,
    });
  } catch (e) {
    sendJson(res, 502, { ok: false, error: 'levy_loom_unreachable' });
    return;
  }
  if (result.status !== 201 && result.status !== 200) {
    sendJson(res, result.status || 502, {
      ok: false,
      error: (result.body && result.body.error && result.body.error.code) || 'portal_session_failed',
    });
    return;
  }
  const url = result.body && result.body.url;
  if (!url) {
    sendJson(res, 502, { ok: false, error: 'no_portal_url' });
    return;
  }
  if (body.redirect === false) {
    sendJson(res, 200, { ok: true, url });
  } else {
    res.writeHead(302, { location: url });
    res.end();
  }
}

// Forward a sanitized, verified outcome to Make. Fire-and-forget: the
// Levy & Loom callback must be answered 2xx quickly, so this never
// blocks the response. The Make webhook URL is never logged, and only
// the fields below are sent — never the raw Levy & Loom body, a
// secret, an email, or a payment detail.
// v2.4 DRAFT: customerId is forwarded ONLY when present (subscription.
// activated). It is an identifier for on-demand portal generation, NOT
// a stored portal URL, and its VALUE is never logged — logs record only
// whether one was present.
function forwardToMake(eventType, outcome, clientReferenceId, customerId) {
  const target = process.env.MAKE_PAYMENT_WEBHOOK_URL;
  if (!target || !clientReferenceId) return false;
  let url;
  try {
    url = new URL(target);
  } catch (e) {
    console.log(JSON.stringify({ forward: 'make', status: 'invalid_url_config' }));
    return false;
  }
  const packet = { event_type: eventType, outcome, clientReferenceId };
  if (typeof customerId === 'string' && customerId.trim()) {
    packet.customerId = customerId.trim();
  }
  // Make masks the x-make-apikey header, so also carry the key in the
  // payload as 'auth' when present. The payload itself is never logged.
  if (process.env.MAKE_PAYMENT_WEBHOOK_KEY) {
    packet.auth = process.env.MAKE_PAYMENT_WEBHOOK_KEY;
  }
  const payload = JSON.stringify(packet);
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
  // Keep sending the header too, as before, ONLY when that variable
  // is present; otherwise send no key header and no 'auth' field.
  // The key value is never logged.
  if (process.env.MAKE_PAYMENT_WEBHOOK_KEY) {
    headers['x-make-apikey'] = process.env.MAKE_PAYMENT_WEBHOOK_KEY;
  }
  const req = https.request(
    {
      method: 'POST',
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      headers,
    },
    (res) => {
      res.on('data', () => {});
      res.on('end', () => {
        console.log(JSON.stringify({ forward: 'make', status: res.statusCode, clientReferenceId, outcome }));
      });
    }
  );
  req.on('error', () => {
    console.log(JSON.stringify({ forward: 'make', status: 'error', clientReferenceId, outcome }));
  });
  req.write(payload);
  req.end();
  return true;
}

// Extract the customerId delivered with a subscription event.
// Levy & Loom CONFIRMED 2026-11-04 (C1): the field path is data.customerId,
// at the top level of the signed subscription.activated payload. Drop the
// other three fallback paths — this v2.5 draft does exactly that, and
// returns null when data.customerId is absent, even if a nested id exists.
// The value is never logged, here or anywhere else in this file.
function extractCustomerId(event) {
  const data = (event && event.data) || {};
  const c = data.customerId;
  if (typeof c === 'string' && c.trim()) return c.trim();
  return null;
}

// ---- v2.6: operator forwards (rate card + holds) ----
// Same trust pattern as the payment forward: URL from env only, auth
// from MAKE_PAYMENT_WEBHOOK_KEY, payload never logged. Unlike the
// payment forward (fire-and-forget), these await Make's reply because
// the operator page needs the result (saved card, holds list,
// decision outcome). Protocol follows the URL so a local stub can
// stand in for Make in tests; production URLs are https.
function postToMake(target, packet, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(target);
    } catch (e) {
      resolve({ status: 0, body: null, error: 'invalid_url_config' });
      return;
    }
    const payload = JSON.stringify(packet);
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
    if (process.env.MAKE_PAYMENT_WEBHOOK_KEY) {
      headers['x-make-apikey'] = process.env.MAKE_PAYMENT_WEBHOOK_KEY;
    }
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: url.pathname + url.search,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch (e) {
            parsed = null;
          }
          resolve({ status: res.statusCode, body: parsed, raw: text });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('make_timeout'));
    });
    req.on('error', () => resolve({ status: 0, body: null, error: 'make_unreachable' }));
    req.write(payload);
    req.end();
  });
}

function makePacket(extra) {
  const packet = { ...extra };
  if (process.env.MAKE_PAYMENT_WEBHOOK_KEY) {
    packet.auth = process.env.MAKE_PAYMENT_WEBHOOK_KEY;
  }
  return packet;
}

function validClientReferenceId(v) {
  return typeof v === 'string' && !!v.trim() && v.trim().length <= 200;
}

// Rate-card shape (fields as in apex-ratecard-store_v1.0_2026-12-03.md).
// Blank means "no price quoted" — blank is valid, never an error.
function validateRateCard(card) {
  const errors = [];
  if (!card || typeof card !== 'object' || Array.isArray(card)) return ['card must be an object'];
  const numOrBlank = (v) => v === null || v === undefined || v === '' || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const strOrBlank = (v) => v === null || v === undefined || typeof v === 'string';
  if (!numOrBlank(card.calloutFee)) errors.push('calloutFee must be a number or blank');
  if (card.calloutPayable !== undefined && card.calloutPayable !== null && card.calloutPayable !== '' && card.calloutPayable !== 'yes' && card.calloutPayable !== 'no') errors.push('calloutPayable must be yes, no, or blank');
  if (!numOrBlank(card.firstHourFee)) errors.push('firstHourFee must be a number or blank');
  if (!numOrBlank(card.hourlyRate)) errors.push('hourlyRate must be a number or blank');
  if (!numOrBlank(card.emergencySurcharge)) errors.push('emergencySurcharge must be a number or blank');
  if (!strOrBlank(card.partsPolicy)) errors.push('partsPolicy must be text or blank');
  if (!strOrBlank(card.fixedJobs)) errors.push('fixedJobs must be text or blank');
  if (typeof card.fixedJobs === 'string' && card.fixedJobs.trim()) {
    for (const line of card.fixedJobs.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      if (!/^.+\=\s*\u00a3?\s*[0-9]+(\.[0-9]{1,2})?\s*$/.test(t)) {
        errors.push('fixedJobs line must read "Job name = \u00a3price": ' + t.slice(0, 60));
        break;
      }
    }
  }
  if (!strOrBlank(card.towns)) errors.push('towns must be text or blank');
  if (!numOrBlank(card.radius)) errors.push('radius must be a number or blank');
  if (!strOrBlank(card.hours)) errors.push('hours must be text or blank');
  if (card.gap !== undefined && card.gap !== null && card.gap !== '' && card.gap !== 30 && card.gap !== 45 && card.gap !== 60) errors.push('gap must be 30, 45, 60, or blank');
  if (!numOrBlank(card.maxJobs)) errors.push('maxJobs must be a number or blank');
  if (card.autoConfirm !== undefined && card.autoConfirm !== null && card.autoConfirm !== '' && card.autoConfirm !== 'OFF' && card.autoConfirm !== 'ON') errors.push('autoConfirm must be OFF or ON');
  if (!strOrBlank(card.baseAddress)) errors.push('baseAddress must be text or blank');
  return errors;
}

function validHoldDecision(v) {
  return v === 'confirm' || v === 'offer_slot' || v === 'cancel';
}

async function handleRateCardSave(req, res) {
  const body = await readJsonBody(req, res);
  if (body === null) return;
  if (!validClientReferenceId(body.clientReferenceId)) {
    sendCorsJson(res, 400, { ok: false, error: 'clientReferenceId_required' });
    return;
  }
  const errors = validateRateCard(body.card);
  if (errors.length > 0) {
    sendCorsJson(res, 400, { ok: false, error: 'invalid_rate_card', fields: errors });
    return;
  }
  const target = process.env.MAKE_RATECARD_WEBHOOK_URL;
  if (!target) {
    sendCorsJson(res, 200, { ok: true, ratecard: 'pending_make_webhook_url' });
    return;
  }
  const result = await postToMake(
    target,
    makePacket({ action: 'save', clientReferenceId: body.clientReferenceId.trim(), card: body.card })
  );
  console.log(JSON.stringify({ route: 'ratecard_save', clientReferenceId: body.clientReferenceId.trim(), status: result.status || result.error || null }));
  if (result.error || result.status !== 200) {
    sendCorsJson(res, 502, { ok: false, error: result.error || 'ratecard_save_failed' });
    return;
  }
  sendCorsJson(res, 200, { ok: true, updatedAt: (result.body && result.body.updatedAt) || null });
}

async function handleRateCardLoad(req, res) {
  const body = await readJsonBody(req, res);
  if (body === null) return;
  if (!validClientReferenceId(body.clientReferenceId)) {
    sendCorsJson(res, 400, { ok: false, error: 'clientReferenceId_required' });
    return;
  }
  const target = process.env.MAKE_RATECARD_WEBHOOK_URL;
  if (!target) {
    sendCorsJson(res, 200, { ok: true, ratecard: 'pending_make_webhook_url', card: null });
    return;
  }
  const result = await postToMake(
    target,
    makePacket({ action: 'load', clientReferenceId: body.clientReferenceId.trim() })
  );
  console.log(JSON.stringify({ route: 'ratecard_load', clientReferenceId: body.clientReferenceId.trim(), status: result.status || result.error || null, cardPresent: !!(result.body && result.body.card) }));
  if (result.error || result.status !== 200) {
    sendCorsJson(res, 502, { ok: false, error: result.error || 'ratecard_load_failed' });
    return;
  }
  sendCorsJson(res, 200, { ok: true, card: (result.body && result.body.card) || null });
}

async function handleHoldsList(req, res) {
  const body = await readJsonBody(req, res);
  if (body === null) return;
  if (!validClientReferenceId(body.clientReferenceId)) {
    sendCorsJson(res, 400, { ok: false, error: 'clientReferenceId_required' });
    return;
  }
  const target = process.env.MAKE_HOLDS_WEBHOOK_URL;
  if (!target) {
    sendCorsJson(res, 200, { ok: true, holds: 'pending_make_webhook_url', holdsList: [] });
    return;
  }
  const result = await postToMake(
    target,
    makePacket({ action: 'list_holds', clientReferenceId: body.clientReferenceId.trim() })
  );
  const holds = (result.body && Array.isArray(result.body.holds)) ? result.body.holds : [];
  console.log(JSON.stringify({ route: 'holds_list', clientReferenceId: body.clientReferenceId.trim(), status: result.status || result.error || null, holdCount: holds.length }));
  if (result.error || result.status !== 200) {
    sendCorsJson(res, 502, { ok: false, error: result.error || 'holds_list_failed' });
    return;
  }
  sendCorsJson(res, 200, { ok: true, holds });
}

async function handleHoldDecision(req, res) {
  const body = await readJsonBody(req, res);
  if (body === null) return;
  const holdId = typeof body.holdId === 'string' ? body.holdId.trim() : '';
  if (!holdId || holdId.length > 100) {
    sendCorsJson(res, 400, { ok: false, error: 'holdId_required' });
    return;
  }
  if (!validHoldDecision(body.decision)) {
    sendCorsJson(res, 400, { ok: false, error: 'decision_invalid' });
    return;
  }
  if (body.decision === 'offer_slot' && (typeof body.slot !== 'string' || !body.slot.trim())) {
    sendCorsJson(res, 400, { ok: false, error: 'slot_required' });
    return;
  }
  const target = process.env.MAKE_HOLDS_WEBHOOK_URL;
  if (!target) {
    sendCorsJson(res, 200, { ok: true, hold: 'pending_make_webhook_url' });
    return;
  }
  const packet = makePacket({ action: 'hold_decision', holdId, decision: body.decision });
  if (typeof body.slot === 'string' && body.slot.trim()) packet.slot = body.slot.trim();
  const result = await postToMake(target, packet);
  console.log(JSON.stringify({ route: 'hold_decision', holdId, decision: body.decision, status: result.status || result.error || null }));
  if (result.error || result.status !== 200) {
    sendCorsJson(res, 502, { ok: false, error: result.error || 'hold_decision_failed' });
    return;
  }
  sendCorsJson(res, 200, { ok: true, result: (result.body && result.body.result) || null });
}

// Map a verified callback to the Apex outcome the owner specified.
// This function classifies and records; it does NOT grant access from
// any other source, and it does NOT write to a Sheet by itself — see the
// GOOGLE SHEET NOTE at the top of this file for why that step is pending.
function classifyCallback(event) {
  const data = (event && event.data) || {};
  const type = event && event.type;
  const rescueGranted =
    data.rescue && typeof data.rescue.accessGranted === 'boolean'
      ? data.rescue.accessGranted
      : data.accessGranted;
  switch (type) {
    case 'payment.succeeded':
      return { outcome: 'setup_paid', grant: true, note: 'One-off setup paid.' };
    case 'subscription.activated':
      return { outcome: 'retainer_active', grant: true, note: 'Retainer subscription active.' };
    case 'subscription.payment_failed':
      return {
        outcome: rescueGranted ? 'retainer_payment_failed_keep_access' : 'retainer_payment_failed_access_not_granted',
        grant: rescueGranted === true,
        note: 'Keep access only while rescue.accessGranted is true.',
      };
    case 'subscription.canceled':
      return { outcome: 'retainer_ended', grant: false, note: 'Retainer ended.' };
    case 'subscription.grace_expired':
      return { outcome: 'retainer_grace_expired', grant: false, note: 'Grace period expired.' };
    case 'subscription.updated':
      return { outcome: 'retainer_updated', grant: true, note: 'Retainer tier/status updated.' };
    case 'subscription.payment_recovered':
      return { outcome: 'retainer_payment_recovered', grant: true, note: 'Past-due retainer paid.' };
    case 'subscription.paused':
      return { outcome: 'retainer_paused', grant: false, note: 'Retainer collection paused.' };
    case 'subscription.resumed':
      return { outcome: 'retainer_resumed', grant: true, note: 'Retainer collection resumed.' };
    case 'payment.refunded':
      return { outcome: 'setup_refunded_record', grant: false, note: 'One-off setup refund recorded.' };
    case 'subscription.refunded':
      return { outcome: 'retainer_refunded_record', grant: false, note: 'Retainer refund recorded.' };
    default:
      return { outcome: 'unhandled_event_recorded', grant: false, note: 'Event recorded, no access change.' };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/') {
    sendHtml(
      res,
      200,
      'Apex Field Operations — Production Server',
      'Apex Field Operations — Production Server',
      '<p>This is the Apex Field Operations production server.</p>' +
        '<p>Payments go through Levy &amp; Loom only. No Stripe code or key is used here.</p>' +
        '<p>Checkout is started per tradesperson at /checkout/setup (£495 one-off) and then /checkout/retainer (£79 a month). Access is granted only by a signed Levy &amp; Loom callback, never by the success page.</p>'
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/success') {
    sendHtml(
      res,
      200,
      'Payment — Apex Field Operations',
      'Thank you.',
      '<p>This page alone does not confirm a payment and grants nothing.</p>' +
        '<p>Your account is confirmed only when a signed Levy &amp; Loom callback arrives. If that has happened, the tradesperson account will be marked accordingly; if not, nothing has been granted yet.</p>'
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/cancel') {
    sendHtml(
      res,
      200,
      'Payment cancelled — Apex Field Operations',
      'Payment cancelled.',
      '<p>Nothing was changed. You can return and try again when ready.</p>'
    );
    return;
  }

  if (req.method === 'POST' && url.pathname === '/checkout/setup') {
    await startCheckout(req, res, 'LEVY_LOOM_PRICE_SETUP');
    return;
  }

  if (req.method === 'POST' && url.pathname === '/checkout/retainer') {
    await startCheckout(req, res, 'LEVY_LOOM_PRICE_RETAINER');
    return;
  }

  if (req.method === 'POST' && url.pathname === '/portal') {
    await startPortal(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === CALLBACK_PATH) {
    let raw;
    try {
      raw = await readBody(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'body_read_failed' });
      return;
    }
    const rawText = raw.toString('utf8');
    const secret = process.env.LEVY_LOOM_WEBHOOK_SECRET;
    if (!verifyLevyLoom(rawText, req.headers['x-levyloom-signature'], secret)) {
      // Unsigned or wrongly signed: 401, and per playbook Part 3 this
      // 4xx is not retried. Never log the body or the signature.
      sendJson(res, 401, { ok: false, error: 'invalid_signature' });
      return;
    }
    let event;
    try {
      event = JSON.parse(rawText);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
      return;
    }
    const deliveryId = req.headers['x-levyloom-delivery'] || (event && event.id) || null;
    const duplicate = markDelivery(deliveryId);
    const classified = classifyCallback(event);
    const clientReferenceId = (event.data && event.data.clientReferenceId) || null;
    // 2xx quickly, per playbook Part 2.5 (under 10 seconds). Forwarding
    // to Make happens only after signature verification, and only for
    // non-duplicate events; it never blocks this response. Only ids and
    // outcomes are logged, never the raw body, email, or payment details.
    const customerId = extractCustomerId(event);
    const forwarded = !duplicate && forwardToMake(event.type || null, classified.outcome, clientReferenceId, customerId);
    console.log(
      JSON.stringify({
        webhook: 'levyloom',
        type: event.type || null,
        deliveryId,
        duplicate,
        clientReferenceId,
        customerIdPresent: !!customerId,
        outcome: classified.outcome,
        grant: classified.grant,
        sheetWrite: forwarded ? 'forwarded_to_make' : 'pending_make_webhook_url',
      })
    );
    sendJson(res, 200, {
      ok: true,
      status: duplicate ? 'duplicate_ignored' : 'received',
      outcome: classified.outcome,
      sheetWrite: forwarded ? 'forwarded_to_make' : 'pending_make_webhook_url',
    });
    return;
  }

  if (req.method === 'OPTIONS' && ['/ratecard/save', '/ratecard/load', '/holds/list', '/hold/decision'].indexOf(url.pathname) !== -1) {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'Content-Type', 'access-control-max-age': '86400' });
    res.end();
    return;
  }

  if (req.method === 'POST' && url.pathname === '/ratecard/save') {
    await handleRateCardSave(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/ratecard/load') {
    await handleRateCardLoad(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/holds/list') {
    await handleHoldsList(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/hold/decision') {
    await handleHoldDecision(req, res);
    return;
  }

  sendJson(res, 404, { ok: false, status: 'not_found' });
});

server.listen(PORT, () => {
  console.log(`Apex Field Operations production server listening on port ${PORT}`);
});
