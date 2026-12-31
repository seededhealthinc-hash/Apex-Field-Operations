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
