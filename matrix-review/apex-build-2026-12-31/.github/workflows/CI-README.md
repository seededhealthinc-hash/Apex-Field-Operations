# Apex CI — status: root workflow added on PR3 branch (round-10)

Round-10 update: a repo-root `/.github/workflows/apex-ci.yml` was added
**on the PR3 branch only** (`matrix-review-head-20261231`), pointing at
`matrix-review/apex-build-2026-12-31/` tests, `contents: read`, no
secrets/deploy. It does not exist on main and nothing was merged.
The nested copy beside this README is retained for reference; GitHub
ignores nested workflows. Run evidence is recorded in
`MATRIX-SUBMISSION.md` round 10 — CI is only "verified" for a commit
with a real green run.

`apex-ci.yml` beside this file is a ready-to-use GitHub Actions workflow,
but **it does not run today, and nothing in this tree should be described
as "CI-verified" because of it.**

## Why it does not run yet

- This build tree is submitted in PR #3 under
  `matrix-review/apex-build-2026-12-31/`, so in the repository the
  workflow sits at
  `matrix-review/apex-build-2026-12-31/.github/workflows/apex-ci.yml`.
- GitHub only discovers and runs workflows placed in
  `/.github/workflows/` at the **repository root**. A workflow nested
  inside a subfolder is ignored — it will not trigger on push or pull
  request, and it produces no checks.
- It will only start running after a **founder-approved merge/move**
  places `apex-ci.yml` at the repo root (`/.github/workflows/apex-ci.yml`)
  on a branch GitHub evaluates for workflows. Until that happens, test
  evidence for Apex is local test runs only.

## What the workflow does (once activated)

- Triggers on `push` and `pull_request`.
- Token permissions: `contents: read` only.
- Node.js 20 (`actions/checkout@v4`, `actions/setup-node@v4`).
- Locates the Apex tree either at the repo root (`core/` + `backend/`)
  or nested under `matrix-review/apex-build-2026-12-31/`, so it works
  whichever layout the founder-approved move leaves in place. If neither
  layout is found, the job fails loudly instead of passing empty.
- Runs `npm test` in `core/`, then `npm test` in `backend/`.
  Both `package.json` files declare zero dependencies (test script:
  `node --test`), so there is deliberately no install step. If
  dependencies are added later, an install step must be added too.
- Runs preview tests **only if present**, in this precedence:
  `npm test` in `preview/` first (its `package.json` test script runs
  `test-preview.cjs` plus the `preview/test/` `node:test` suite); then
  a standalone `preview/test-preview.js`; then `preview-bundle/` tests.
  In a tree with no preview integration at all, that step skips cleanly
  with a log message rather than failing the job.

## What it deliberately does not do

- No secrets are read or required.
- No deploy, no publish, no release, no package upload.
- No write permissions of any kind.

## Activation checklist (founder-approved move only)

1. Founder approves the merge/move to the repo root.
2. Place the file at `/.github/workflows/apex-ci.yml` in the repository.
3. Push or open a pull request and confirm the "Apex CI" check actually
   appears and runs core + backend tests on Node 20.
4. Only after that first real run passes may Apex be described as
   CI-verified — and only for the commit that run covered.
