from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from retention import allocate


class StorageTests(unittest.TestCase):
    def test_paths(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            checkout = root / 'checkout'
            checkout.mkdir(mode=0o700)
            link = root / 'link'
            link.symlink_to(checkout)
            for bad in (checkout, link, Path('relative')):
                with self.subTest(path=bad), self.assertRaises(ValueError):
                    allocate(bad, checkout, False)
            with self.assertRaisesRegex(ValueError, 'temporary'):
                allocate(root, checkout, True)
            shared = root / 'shared'
            shared.mkdir()
            shared.chmod(0o755)
            with self.assertRaisesRegex(ValueError, 'owner-only'):
                allocate(shared, checkout, True)
            output = Path(allocate(shared, checkout, False))
            self.assertEqual(output.stat().st_mode & 0o777, 0o700)

    def test_recovery(self):
        from hashlib import sha256
        from zipfile import ZipFile
        from recover import ARTIFACT, find, record
        from unittest.mock import patch
        for platform, name in ARTIFACT.items():
            with self.subTest(platform=platform), TemporaryDirectory() as tmp:
                base = Path(tmp)
                trusted = ''
                folder = base / 'apex.test'
                folder.mkdir(mode=0o700)
                (folder / 'REVISION').write_text('abc\n')
                self.assertIsNone(find(base, platform, 'abc', trusted))
                files = [name, 'web-payload.zip', 'REVISION']
                for filename in files[:2]:
                    with ZipFile(folder / filename, 'w') as archive:
                        archive.writestr('example', b'fixture')
                if platform == 'android':
                    files.append('manifest.xml')
                    (folder / 'manifest.xml').write_text('<manifest/>')
                (folder / 'SHA256').write_text(''.join(
                    sha256((folder / f).read_bytes()).hexdigest() + '  ' + f + '\n'
                    for f in files))
                receipt = base / 'receipt'
                record(folder, receipt)
                trusted = receipt.read_text()
                # Even a matching receipt cannot turn a dummy ZIP into a native package.
                self.assertIsNone(find(base, platform, 'abc', trusted))
                with patch('recover.verify') as inspect:
                    self.assertIsNone(find(base, platform, 'abc', '0' * 64))
                    inspect.assert_not_called()
                    self.assertEqual(find(base, platform, 'abc', trusted), folder / name)
                    inspect.assert_called_once_with(folder / name)
                from recover import reopen
                with self.assertRaises(ValueError):
                    reopen(folder, platform, 'other')
                folder.chmod(0o755)
                with self.assertRaises(ValueError):
                    reopen(folder, platform, 'abc')
                folder.chmod(0o700)
                (folder / name).write_bytes(b'changed')
                with self.assertRaises(ValueError):
                    reopen(folder, platform, 'abc')

    def test_dirty_direct_build(self):
        import os
        import subprocess
        import shutil
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(['git', 'init', '-q', tmp], check=True)
            native = root / 'native'
            native.mkdir()
            for name in ['candidate.sh', 'recover.py', 'verify.py', 'payload.py', 'retention.py']:
                shutil.copy(name, native)
            result = subprocess.run(['bash', 'candidate.sh', 'android'], cwd=native,
                                    env=dict(os.environ, APEX_PRIVATE_DIR=tmp),
                                    capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Use a clean native checkout', result.stderr)
            self.assertFalse(list(root.glob('apex.*')))
