# START HERE — Apex Field Operations handover to Codex (v3, 1 Jan 2027, Nova)

Supersedes v2 (31 Dec 2026). Incremental handover — do not wait for full build.

## Roles / gates
- Codex: native iOS/Android packaging (PR #4 `codex/native-preflight` @ 5200de3c2dcbb69d5a4d1cf364ef8f4fcf656e45 — Nova does not touch it).
- Nova: website/web app redesign, backend P0, Matrix automation, this handover.
- NO merge to main, production deploy, store publish, live activation, or spend without founder approval. Independent GPT Matrix is mandatory release gate; Nova does not certify own work. Launch NOT READY.

## Exact commits (seededhealthinc-hash/Apex-Field-Operations)
- Matrix/integration PR #3 head `matrix-review-head-20261231` @ 179c0fa3f61d12727d73157d4a2354d752148a0a (integrated bundle afa0b75c4d4110f382a703e5f319fa454dba7f35 + CI workflow step) (base matrix-review-base-20261231 @ 52b776c08a8cc1b83d84234f2c08bb07383dfbb5)
  https://github.com/seededhealthinc-hash/Apex-Field-Operations/pull/3
  Contains `matrix-review/apex-build-2026-12-31/` = this package's `build/` incl. integrated `preview/` bundle.
- Matrix round-8 VERIFIED local remediation @ 70156e6b057d6bed50a64344b381e3fa14687eed, verdict https://github.com/seededhealthinc-hash/Apex-Field-Operations/pull/3#issuecomment-8266976824 — PARTIAL product, NOT release clearance, CI unverified then.
- Codex native PR #4 @ 5200de3c2dcbb69d5a4d1cf364ef8f4fcf656e45 (PARTIAL, unsigned CI verified).
- This handover also pushed to non-production branch `codex-handover-20270101` branched from 179c0fa3f61d12727d73157d4a2354d752148a0a; Drive zip apex-codex-handover-2027-01-01-v3.zip id 1cK1IgHr2SRS0pa9CXEWVhggnoXB5CO_6 sha256 c68aca754606bfe999d2111a57751c5f4eb31df910fdac3371b27851b02dbb82.

## Package layout
- `build/` core/ backend/ frontend/ docs/ preview/ + CHECKPOINT.md REQUIREMENTS-MATRIX.md (54 reqs) INVENTORY.md MATRIX-*.md
- `build/preview/` AUTHORITATIVE integrated private preview: redesigned 9 pages (`public/`) + real backend slices, loopback server, fixture Maps labelled, outbox queued never sent.
- `preview-standalone/` original static preview + screenshots/ (desktop+mobile) + test-preview.js; mockups-ref/ reference only.
- MANIFEST-SHA256.txt checksums. Secret scan clean 1 Jan 2027; .env names only, no key values anywhere.

## Dependencies / build / test (Node >=20, zero npm dependencies in core/backend/preview)
```sh
cd build/core && npm test        # 87/87 verified 1 Jan 2027
cd build/backend && npm test     # 181/181 verified 1 Jan 2027, mocked, no network/key
cd build/preview && npm test     # 138 page checks + 2 fixture-workflow tests, verified 1 Jan 2027
cd build/preview && node server.mjs   # http://127.0.0.1:8765/  (refuses production)
# standalone: cd preview-standalone && python3 -m http.server 8765
```

## Status (honest)
- Done: 9-page redesign (charcoal #111827/orange #F97316/warm stone #F5F3ED), integrated preview bundle, auth/secure persistence, dispatch/quotes Pending Review/holds/booking gates/outbox, Maps adapter (mocked in tests).
- Google Maps: billing linked to Apex project 31 Dec 2026, key "Apex Maps" available in Cloud Console (value never in package/chat), Geocoding/Maps JS/Routes enabled. Live per-leg routing/ETA + attribution NOT yet activated/tested — separately gated, no billable activation without founder approval.
- Gaps: page-by-page live-data rendering (pages still fixture-render; API proven by workflow test), CI run on integrated head, real Make/ServiceM8/Xero (9046239 OFF filter fault), Levy & Loom live, Groq voice verification, native signing/device/store (Codex + founder).
- Rules: Pending Review default, blank rate = no price, never invent variable price, approve-only customer send, £495+£79/mo Levy & Loom only, Apex never holds customer money, Coming Soon P2 only never conceals P0, Maps/routing/ETA P0.
- Mockups Drive: 1XGO4kE6omrRROF5yh4lMubGaPHJYvqg6. Redesign/handover Drive folder: 1KJDb2Iim_HwLCI6Qk0nPjTjPTUPyLxmO.
