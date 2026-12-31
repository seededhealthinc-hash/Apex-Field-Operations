"""Synthetic IPA content checks only. No signing or Apple account required."""
import os
from pathlib import Path
import plistlib
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from verify import verify


class ExportChecks(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        Path('app').mkdir()
        Path('app/index.html').write_bytes(b'original')

    def package(self, html=b'original', **overrides):
        artifact = Path('test.ipa')
        root = 'Payload/App.app/'
        info = dict(CFBundleIdentifier='com.apexfieldoperations.app',
                    CFBundleShortVersionString='2.9.0', CFBundleVersion='12',
                    NSMicrophoneUsageDescription='mic', NSSpeechRecognitionUsageDescription='speech')
        with ZipFile(artifact, 'w') as archive:
            archive.writestr(root + 'Info.plist', plistlib.dumps({**info, **overrides}))
            archive.writestr(root + 'public/index.html', html)
            for name in ('cordova.js', 'cordova_plugins.js'):
                archive.writestr(root + 'public/' + name, b'')
        return artifact

    @patch.dict(os.environ, BUILD_NUMBER='12')
    def test_export(self):
        verify(self.package())
        for changes in [dict(html=b'changed'), dict(CFBundleVersion='11'),
                        dict(CFBundleIdentifier='wrong'), dict(CFBundleShortVersionString='1'),
                        dict(NSMicrophoneUsageDescription=''), dict(NSSpeechRecognitionUsageDescription='')]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                verify(self.package(**changes))


class SigningChecks(unittest.TestCase):
    def test_profile(self):
        from datetime import datetime, timedelta
        from signing import validate

        now = datetime(2026, 1, 1)
        app_id = 'PREFIX.com.apexfieldoperations.app'
        signed = {'com.apple.developer.team-identifier': 'TEAM',
                  'application-identifier': app_id, 'beta-reports-active': True,
                  'get-task-allow': False, 'keychain-access-groups': [app_id]}
        allowed = {**signed, 'keychain-access-groups': ['PREFIX.*']}
        profile = dict(Name='Internal', TeamIdentifier=['TEAM'], Platform=['iOS'],
                       CreationDate=now - timedelta(days=1), ExpirationDate=now + timedelta(days=1),
                       ApplicationIdentifierPrefix=['PREFIX'], DeveloperCertificates=[b'fixture'],
                       Entitlements=allowed)

        def run(p, s):
            validate(p, s, b'fixture', 'TEAM', 'Internal', now)

        run(profile, signed)
        for malformed in ('PREFIX.*', {'PREFIX.*': True}, ['PREFIX.*', 1]):
            with self.subTest(profile_groups=malformed), self.assertRaises(ValueError):
                run({**profile, 'Entitlements': {**allowed, 'keychain-access-groups': malformed}}, signed)
        with self.assertRaises(ValueError):
            run(profile, {**signed, 'keychain-access-groups': [app_id, 1]})
        for key, value in [('Name', 'Other'), ('TeamIdentifier', ['OTHER']),
                           ('CreationDate', now + timedelta(days=1)), ('ExpirationDate', now),
                           ('Platform', ['macOS']), ('ProvisionedDevices', ['device']),
                           ('ProvisionsAllDevices', True), ('DeveloperCertificates', [b'other']),
                           ('ApplicationIdentifierPrefix', ['OTHER']),
                           ('ApplicationIdentifierPrefix', ['PREFIX', 1]),
                           ('Platform', 'iOS'), ('DeveloperCertificates', b'fixture')]:
            with self.subTest(profile=key), self.assertRaises(ValueError):
                run({**profile, key: value}, signed)
        for key, value in [('get-task-allow', True), ('beta-reports-active', False),
                           ('application-identifier', 'PREFIX.other'),
                           ('com.apple.developer.team-identifier', 'OTHER'),
                           ('keychain-access-groups', ['PREFIX.other'])]:
            with self.subTest(signed=key), self.assertRaises(ValueError):
                run(profile, {**signed, key: value})
            with self.subTest(allowed=key), self.assertRaises(ValueError):
                run({**profile, 'Entitlements': {**allowed, key: value}}, signed)
        with self.assertRaises(ValueError):
            run(profile, {**signed, 'unexpected': True})
