"""Resume an unsigned build from a verified private checkpoint or rebuild."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile, BadZipFile

from retention import validate_base
from verify import verify
from tempfile import NamedTemporaryFile

ARTIFACT = {'ios': 'App.zip', 'android': 'app-release.aab'}


def reopen(folder, platform, revision):
    if folder.is_symlink() or not folder.is_dir():
        raise ValueError('Invalid checkpoint')
    info = folder.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('Invalid checkpoint permissions')
    names = [ARTIFACT[platform], 'web-payload.zip', 'REVISION']
    if platform == 'android':
        names.append('manifest.xml')
    for name in names + ['SHA256']:
        file = folder / name
        if file.is_symlink() or not file.is_file() or not file.stat().st_size:
            raise ValueError('Invalid checkpoint file: ' + name)
    if (folder / 'REVISION').read_bytes() != (revision + '\n').encode():
        raise ValueError('Different source revision')
    expected = []
    for name in names:
        digest = hashlib.sha256()
        with (folder / name).open('rb') as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(block)
        expected.append(f'{digest.hexdigest()}  {name}')
    if (folder / 'SHA256').read_text().splitlines() != expected:
        raise ValueError('Checkpoint checksum mismatch')
    for name in names[:2]:
        with ZipFile(folder / name) as archive:
            if archive.testzip() is not None:
                raise ValueError('Corrupt archive')
    return folder / names[0]


def require_clean():
    if subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=all',
                                '--', '../app', '.']):
        sys.exit('Use a clean native checkout')


def receipt(platform, revision):
    root = Path.home() / '.apex-native-receipts'
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise ValueError('Invalid receipt directory')
    if root.resolve().is_relative_to(Path(os.environ['APEX_PRIVATE_DIR']).resolve()):
        raise ValueError('Store receipts outside the artifact volume')
    return root / f'{platform}-{revision}'


def record(folder, target):
    digest = hashlib.sha256((folder / 'SHA256').read_bytes()).hexdigest()
    with NamedTemporaryFile(dir=target.parent, mode='w', delete=False) as tmp:
        tmp.write(digest)
    os.replace(tmp.name, target)
    print('Build manifest SHA256', digest)


def find(base, platform, revision, trusted):
    for folder in sorted(base.glob('apex.*')):
        try:
            manifest = folder / 'SHA256'
            if folder.is_symlink() or manifest.is_symlink() or not manifest.is_file():
                continue
            if hashlib.sha256(manifest.read_bytes()).hexdigest() != trusted:
                continue
            result = reopen(folder, platform, revision)
            verify(result)
            return result
        except (OSError, ValueError, BadZipFile, RuntimeError, KeyError):
            continue
    return None


if __name__ == '__main__':
    os.chdir(Path(__file__).resolve().parent)
    platform = sys.argv[1]
    if platform not in ARTIFACT or os.getenv('INTERNAL_EXPORT', '0') != '0':
        sys.exit('Only unsigned android or ios builds supported')
    base = validate_base(Path(os.environ['APEX_PRIVATE_DIR']), Path.cwd().parent, True)
    require_clean()
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    target = receipt(platform, revision)
    result = None
    if target.is_file() and not target.is_symlink():
        subprocess.run(['bash', 'prepare.sh', 'stage'], check=True)
        result = find(base, platform, revision, target.read_text())
    if result is None:
        subprocess.run(['bash', 'candidate.sh', platform], check=True)
        result = find(base, platform, revision, target.read_text())
        if result is None:
            sys.exit('No verified checkpoint after build')
    print('Reopened', result, revision)
