# Matrix Submission — Apex local slices, 31 Dec 2026
Independent GPT Matrix audit requested. Muse internal Matrix does not replace this gate.
Non-production review branch only. No merge/deploy/publish/spend/live activation.

## Slices
- core/ quote/decisions/holds/settings/pricing. Requirements APEX-010,015,016,047.
- backend/ Google Maps geocoding/routing/traffic ETA adapter + feature flags. APEX-022,023,024,025,052.
- REQUIREMENTS-MATRIX.md (54: verified14 partial31 missing5 proposed4), INVENTORY, CHECKPOINT, internal Matrix reports D1-D7/R1-R5.

## Test evidence (re-run 31 Dec)
core npm test 67/67 pass. backend npm test 60/60 pass. Mocked fetch, no key/network/spend.

## Acceptance criteria
Pending Review default; never invent variable price; incomplete blocks approval; idempotent decisions/holds; Maps adapter typed failures, fixture refused in production, P0 routing cannot be disabled in production, Coming Soon P2 only server-enforced disabled default; Levy & Loom only £495+£79/mo, Apex never holds customer money.
Not claimed: integrated/live, auth/persistence APEX-014, authoritative wiring APEX-045, native, cross-platform gate. Launch NOT READY.
