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
