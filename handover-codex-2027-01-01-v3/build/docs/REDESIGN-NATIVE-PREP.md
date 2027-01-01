# Apex Redesign + Native Prep Notes (APEX-051/039/040/041)

**Notes only, 31 Dec 2026. No redesign shipped, no native build run, no
store submission, no spend.** Brand/design approval and signing-key /
submit taps remain founder decisions (plan §6).

## Redesign direction (P1, APEX-051 — weave in where feasible)

Design system tokens from the plan: ink `#111827`, accent `#F97316`,
paper `#F5F3ED`. Status hierarchy first: Pending Review is the loudest
state in the product (it is the money moment); Approved/Auto-confirmed
calm, Change Requested amber, Rejected muted — never colour alone
(label + icon + position, screen-reader text).

- **Queue → detail:** Quotes tab becomes a queue of decision cards
  (customer name, trade, summary, postcode, appointment, price or
  "price incomplete — tap to fix", age). Detail holds lines, price
  issues in plain English, customer contact, and the three decision
  actions pinned at the bottom (thumb reach, 48px+ targets, keyboard
  order = visual order). Double-tap protection is server-side
  (decisionId); UI also disables while in flight and shows
  applied/duplicate/blocked honestly.
- **Ticket presentation:** quote detail styled as a job ticket —
  perforated divider, mono figures for money, total only when price is
  complete (blank = "No price yet", never £0).
- **Dispatch:** voice button prominent, "Type instead" equal weight,
  editable transcript before submit (APEX-003), photo field either real
  upload with privacy rules or removed (APEX-050 decision).
- **Route:** map moves into Dispatch/quote detail context (job pin,
  route line, ETA + attribution, traffic delay called out); standalone
  Route tab shows today's run in order. No ETA invented when the
  service cannot return one — honest empty state.
- **Settings:** grouped/collapsible (Service area / Hours & capacity /
  Rate card / Team / Account), owner-only groups hidden from operatives
  rather than shown-disabled, auto-confirm toggle with its gate wording
  and default OFF, getting-started checklist for a fresh account
  (rate card → service area → first quote) that disappears when done.
- **Sign-in:** email + password, invite-link landing, session-expired
  state that preserves unsent input; no social login until required.
- **Accessibility (APEX-048/044):** labels on every control, live
  regions for decision outcomes, focus visible, full keyboard path
  queue→detail→approve, large-text safe, offline banner that says what
  is preserved and that nothing was sent.
- **Website:** editorial marketing surface, claims audited against
  REQUIREMENTS-MATRIX (no Maps/ServiceM8/Xero/auto-confirm claims until
  verified live), £495 + £79/month via Levy & Loom wording exact.

## Native prep (Capacitor, `com.apexfieldoperations.app`)

Current state (INVENTORY): Capacitor 6 config + `android/` scaffold in
the deploy folder, **no AAB, no `ios/` project**, screenshots + listing
draft exist. Prep checklist, £0 routes first:

1. **Authoritative frontend first (APEX-045):** `cap sync` only from
   the reconciled build; one `webDir`, version bumped in one place.
2. **Secure token storage:** session token in iOS Keychain / Android
   Keystore via a secure-storage plugin — **not** Capacitor Preferences
   (plain storage) and never `localStorage`. Optional biometric unlock
   gates token retrieval; logout deletes the keychain item. API client
   already accepts the token via `setSessionToken()`.
3. **Permissions with rationale:** microphone (voice dispatch),
   location only if/when live positioning is a real feature (route
   display does not need device location — do not ask speculatively).
   Permission-denied states route to typing/manual entry.
4. **Deep links:** invite links + password-reset links open the app to
   the accept/reset screen; tokens single-use server-side (already).
5. **Android AAB (APEX-040):** GitHub Actions workflow (free tier) —
   checkout authoritative repo → install → `cap sync android` →
   Gradle `bundleRelease` with signing secrets from GitHub Secrets
   (keystore never in repo) → upload AAB artifact → Play internal
   testing track. Founder: signing-key choice + submit tap.
   Workflow file is deliberately **not** added in this local slice;
   it belongs in the authoritative repo after APEX-045.
6. **iOS (APEX-041):** add `ios/` via Capacitor, signing with the
   ready Apple business account, TestFlight via the app-specific
   password created 31 Dec (value never recorded here); £0 CI/Mac
   route first, no paid CI without approval. Founder: submit tap.
7. **Store readiness:** data-safety/privacy labels must match the new
   backend reality (account data, customer contact details, addresses
   sent for geocoding/routing once Maps is live, voice transcription);
   privacy/support pages updated for backend storage + Maps + voice
   before submission (APEX-038); screenshots from test data only,
   claims inside verified scope (APEX-042).
8. **Real-device Matrix evidence:** mic dictation + iPhone
   record→transcribe, maps/ETA, approve→one email, session expiry,
   offline behaviour — on a real Android and a real iPhone, not only
   emulators, before the release gate can pass.
