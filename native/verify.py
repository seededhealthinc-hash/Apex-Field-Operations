"""Compare the complete packaged web tree and check release metadata."""
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree
import os
import plistlib
import sys

def check(condition, label):
    if not condition:
        raise ValueError(label)

def verify(artifact):
    roots = {
        '.zip': 'App.xcarchive/Products/Applications/App.app/',
        '.ipa': 'Payload/App.app/',
        '.aab': 'base/assets/',
    }
    root = roots[artifact.suffix]
    ios = artifact.suffix != '.aab'
    prefix = root + 'public/'
    expected = {p.relative_to('app').as_posix(): p.read_bytes()
                for p in Path('app').rglob('*') if p.is_file()}
    for stub in ['cordova.js', 'cordova_plugins.js']:
        expected[stub] = b''
    with ZipFile(artifact) as archive:
        if artifact.suffix == '.ipa':
            apps = {n.split('/')[1] for n in archive.namelist()
                    if n.startswith('Payload/') and n.split('/')[1].endswith('.app')}
            check(apps == {'App.app'}, 'Unexpected IPA app')
            check(archive.namelist().count(root + 'Info.plist') == 1, 'IPA plist count')
        files = [n[len(prefix):] for n in archive.namelist()
                 if n.startswith(prefix) and not n.endswith('/')]
        check(sorted(files) == sorted(expected), 'Unexpected or missing web files')
        for name in files:
            check(archive.read(prefix + name) == expected[name], 'Changed asset ' + name)
        print(len(files), 'packaged web files match')
        if ios:
            info = plistlib.loads(archive.read(root + 'Info.plist'))
            for key in ['NSMicrophoneUsageDescription', 'NSSpeechRecognitionUsageDescription']:
                check(info.get(key, '').strip(), key)
            if artifact.suffix == '.ipa':
                build = os.environ.get('BUILD_NUMBER')
                check(build and info.get('CFBundleVersion') == build, 'IPA build number')
            app_id = info['CFBundleIdentifier']
            version = info['CFBundleShortVersionString']
        else:
            manifest = ElementTree.parse(artifact.with_name('manifest.xml')).getroot()
            android = '{http://schemas.android.com/apk/res/android}'
            app_id = manifest.get('package')
            version = manifest.get(android + 'versionName')
            permissions = {p.get(android + 'name') for p in manifest.findall('uses-permission')}
            check({'android.permission.INTERNET', 'android.permission.RECORD_AUDIO'} <= permissions,
                  'Missing Android permissions')
            check(manifest.find('uses-sdk').get(android + 'targetSdkVersion') == '34', 'target SDK')
            print('Android permissions', sorted(permissions))
        check(app_id == 'com.apexfieldoperations.app' and version == '2.9.0', 'Release identity')
        print(app_id, version, 'packaged metadata verified')

if __name__ == '__main__':
    verify(Path(sys.argv[1]))
