#!/usr/bin/env bash
# Local builds only. Never upload artifacts or fetch provisioning profiles.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
out=$(mktemp -d "${TMPDIR:-/tmp}/apex.XXXXXXXX")
echo "Private build directory: $out"
git rev-parse HEAD > "$out/REVISION"
npm ci --ignore-scripts --no-audit
bash prepare.sh "$1"
case "$1" in
  android)
    (cd android && ./gradlew --no-daemon testDebugUnitTest bundleRelease)
    cp android/app/build/outputs/bundle/release/app-release.aab "$out/"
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
      shasum -a 256 "$out"/export/*.ipa > "$out/SHA256"
      exit
    fi
    ditto -c -k --keepParent "$out/App.xcarchive" "$out/App.zip"
    ;;
esac
shasum -a 256 "$out"/*.* > "$out/SHA256"
