#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in android|ios|stage) ;; *) exit 2;; esac
node - <<'JS'
const fs = require('node:fs'), assert = require('node:assert/strict')
const config = require('./capacitor.config.json')
assert.equal(config.webDir, 'app')
assert.equal(config.appId, 'com.apexfieldoperations.app')
assert(!config.server.url && config.android.allowMixedContent === false)
const version = require('./package.json').version
for (const [file, marker] of [
  ['android/app/build.gradle', 'versionName "' + version + '"'],
  ['ios/App/App.xcodeproj/project.pbxproj', 'MARKETING_VERSION = ' + version + ';']
]) {
  const source = fs.readFileSync(file,'utf8')
  assert(source.includes(marker) && source.includes(config.appId))
}
fs.rmSync('app',{recursive:true,force:true})
fs.cpSync('../app','app',{recursive:true})
fs.cpSync('icons','app/icons',{force:false,recursive:true})
for(const icon of JSON.parse(fs.readFileSync('app/manifest.webmanifest')).icons)
  assert(fs.existsSync('app/'+icon.src))
JS
python3 -B preview.py
if [[ $1 == stage ]]; then exit 0; fi
node cap.cjs sync "$1"
dest=ios/App/App/public
if [[ $1 == android ]]; then dest=android/app/src/main/assets/public; fi
cmp app/index.html "$dest/index.html"
