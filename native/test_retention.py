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
        from recover import ARTIFACT, find
        for platform, name in ARTIFACT.items():
            with self.subTest(platform=platform), TemporaryDirectory() as tmp:
                base = Path(tmp)
                folder = base / 'apex.test'
                folder.mkdir(mode=0o700)
                (folder / 'REVISION').write_text('abc\n')
                self.assertIsNone(find(base, platform, 'abc'))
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
                self.assertEqual(find(base, platform, 'abc'), folder / name)
                self.assertIsNone(find(base, platform, 'other'))
                folder.chmod(0o755)
                self.assertIsNone(find(base, platform, 'abc'))
                folder.chmod(0o700)
                (folder / name).write_bytes(b'changed')
                self.assertIsNone(find(base, platform, 'abc'))
