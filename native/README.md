# APEX-041 and APEX-040

Use a clean checkout, Node 24 and npm. Run from native. The generated app directory is disposable. prepare.sh copies the repository app and fills missing icon files from the handover. Review any new frontend revision before staging. No server credentials are needed.

* Android requires JDK 17 and licensed SDK 34. Run bash candidate.sh android for an unsigned release bundle.
* iOS requires macOS, Xcode 26 and CocoaPods. Run bash candidate.sh ios for an unsigned archive. Check the selected SDK and current store requirements before signing.
* Local internal export is opt-in and unverified. On a trusted Mac with an installed matching App Store profile and Apple Distribution identity, supply TEAM_ID, PROFILE_NAME, a reserved positive BUILD_NUMBER and INTERNAL_EXPORT=1 to bash candidate.sh ios. Verify team, bundle ID, entitlements and build number before use. Never put signing inputs in the repository or PR. The export destination is local only.
* Keep the printed private directory securely outside the checkout and remove it after review. CI prints hashes and discards binaries when runners exit. No build upload is enabled.
* For offline navigation checks run bash prepare.sh android then CHROMIUM=/path/to/chrome python smoke.py with Python Playwright installed.

Resume from the PR head and latest Actions results. Match independent Matrix findings to the exact SHA and rerun after changes. Physical device testing must cover microphone allow/deny and typing fallback, screen readers, keyboard and safe areas, backgrounding and offline recovery. Default native launch artwork and final redesign need review. No store clearance is implied.

Use node cap.cjs or the npm scripts for Capacitor commands. The wrapper supplies the default import expected by CLI 6 with tar 8. Direct npx cap sync bypasses this compatibility step. Android verification downloads Google's pinned bundletool 1.18.3 and checks its SHA-256 before reading the final manifest. Both unsigned paths compare every staged web file plus the empty Cordova stubs. Review this allowlist when adding plugins.

After local export, signing.py verifies the extracted app signature and compares the signing certificate, profile, App ID, team and TestFlight entitlements. It rejects device provisioning, debugging, shared keychain groups and unexpected capabilities. Review the allowlist when approved capabilities change. CI uses synthetic profile data only. It cannot establish Apple account access, profile trust, build number availability or device installability.

For local retention set APEX_PRIVATE_DIR to an existing absolute, private, persistent directory outside the checkout. Each run creates a separate mode-700 directory. Verify it after retrieval by running shasum -a 256 -c SHA256 inside it and comparing REVISION with the reviewed commit. Hosted PR checks use the exact head SHA and temporary storage. The web-payload.zip hash covers the same staged files compared byte for byte against the packaged app. This ZIP alone cannot be installed.

The retention check resolves symlinks and rejects the checkout, shared or foreign-owned retention roots and known temporary paths. It cannot guarantee a volume's lifetime. Confirm persistence by reopening the retained directory and rechecking hashes in a later session. Without APEX_PRIVATE_DIR the build is temporary.

## Native fixture preview

The original intake remains the entry point. Its generated copy links to five offline redesign pages with separate fixture storage and a return link. Use fictitious data only. The website, server workflow, API client and backend are excluded. No live rendering or customer delivery is implied.

The first build needs Git access to the public handover commit pinned in preview.py. Subsequent builds can reuse the local Git objects. Each selected file must match the v3 manifest before staging. For a new handover review the allowlist, navigation paths and fixture behaviour before changing the pin.

## Resuming a private unsigned build

On each authorised build host set APEX_PRIVATE_DIR as above and run
`python3 -B recover.py ios` or `python3 -B recover.py android` from native
in a clean checkout. Use separate checkouts for parallel builds. The command
reopens the matching platform and commit, rehashes each file and tests both
ZIP containers. Missing or damaged checkpoints trigger a fresh unsigned
build without deleting previous output. Treat the local manifest as an
integrity check only. Compare against trusted original build logs before use.
CI also reopens the outputs before runner teardown. It has no persistent
volume and never uploads binaries. Signed exports are outside this mechanism.

Retained builds check native and app source cleanliness before allocation.
For unsigned builds the original host stores the SHA256 manifest digest in
an owner-only directory at ~/.apex-native-receipts outside the artifact root.
Keep this host trusted. A receipt protects against artifact replacement alone,
not compromise of the host. Recovery restages the pinned frontend and reruns
package and metadata verification. Missing receipts require a new build.
