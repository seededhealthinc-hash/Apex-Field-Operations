#!/usr/bin/env bash
# Local builds only. Never upload artifacts or fetch provisioning profiles.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
if [[ -n ${APEX_PRIVATE_DIR:-} ]]; then
  python3 -B -c 'from recover import require_clean; require_clean()'
fi
out=$(python3 retention.py)
echo "Private build directory: $out"
git rev-parse HEAD > "$out/REVISION"
npm ci --ignore-scripts --no-audit
bash prepare.sh "$1"
case "$1" in
  android)
    (cd android && ./gradlew --no-daemon testDebugUnitTest bundleRelease)
    artifact=app-release.aab
    cp android/app/build/outputs/bundle/release/app-release.aab "$out/"
    tool="$out/bundletool.jar"
    curl -fsSL --retry 2 https://github.com/google/bundletool/releases/download/1.18.3/bundletool-all-1.18.3.jar -o "$tool"
    echo "a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29  $tool" | shasum -a 256 -c -
    java -jar "$tool" dump manifest --bundle="$out/$artifact" > "$out/manifest.xml"
    ;;
  ios)
    args=(CODE_SIGNING_ALLOWED=NO)
    if [[ ${INTERNAL_EXPORT:-0} == 1 ]]; then
      : "${TEAM_ID:?}" "${BUILD_NUMBER:?}" "${PROFILE_NAME:?}"
      [[ $BUILD_NUMBER =~ ^[1-9][0-9]*$ ]]
      args=(CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM="$TEAM_ID" CURRENT_PROJECT_VERSION="$BUILD_NUMBER"
            CODE_SIGN_IDENTITY="Apple Distribution" PROVISIONING_PROFILE_SPECIFIER="$PROFILE_NAME")
    fi
    xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Release \
      -destination 'generic/platform=iOS' -archivePath "$out/App.xcarchive" "${args[@]}" archive
    if [[ ${INTERNAL_EXPORT:-0} == 1 ]]; then
      plist="$out/options.plist"
      plutil -create xml1 "$plist"
      plutil -insert method -string app-store-connect "$plist"
      plutil -insert destination -string export "$plist"
      plutil -insert testFlightInternalTestingOnly -bool YES "$plist"
      plutil -insert manageAppVersionAndBuildNumber -bool NO "$plist"
      plutil -insert signingStyle -string manual "$plist"
      plutil -insert teamID -string "$TEAM_ID" "$plist"
      /usr/libexec/PlistBuddy -c 'Add :provisioningProfiles dict' "$plist"
      /usr/libexec/PlistBuddy -c "Add :provisioningProfiles:com.apexfieldoperations.app string $PROFILE_NAME" "$plist"
      xcodebuild -exportArchive -archivePath "$out/App.xcarchive" -exportOptionsPlist "$plist" -exportPath "$out/export"
      shopt -s nullglob
      exports=("$out"/export/*.ipa)
      [[ ${#exports[@]} == 1 ]] || { echo "Expected exactly one IPA" >&2; exit 1; }
      artifact=${exports[0]#"$out"/}
    else
      artifact=App.zip
      ditto -c -k --keepParent "$out/App.xcarchive" "$out/App.zip"
    fi
    ;;
esac
python3 verify.py "$out/$artifact"
if [[ "$artifact" == *.ipa ]]; then
  ditto -x -k "$out/$artifact" "$out/inspect"
  python3 signing.py "$out/inspect/Payload/App.app"
fi
python3 payload.py "$out/web-payload.zip"
native_dir=$PWD
cd "$out"
test -f "$artifact"
test -s REVISION
cat REVISION
unzip -tq "$artifact"
files=("$artifact" web-payload.zip REVISION)
if [[ $1 == android ]]; then files+=(manifest.xml); fi
shasum -a 256 "${files[@]}" > SHA256
cat SHA256
shasum -a 256 -c SHA256
python3 -c 'import os; assert not os.stat(".").st_mode & 0o077; print("Private directory verified")'

if [[ ${INTERNAL_EXPORT:-0} == 0 ]]; then
  cd "$native_dir"
  python3 -B - "$out" "$1" "$(git rev-parse HEAD)" <<'PYTHON'
from pathlib import Path
from recover import reopen, record, receipt
import sys
import os
folder, platform, revision = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
print('Reopened verified output', reopen(folder, platform, revision))
if 'APEX_PRIVATE_DIR' in os.environ:
    record(folder, receipt(platform, revision))
PYTHON
fi
