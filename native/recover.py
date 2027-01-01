"""Resume an unsigned build from a verified private checkpoint or rebuild."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile, BadZipFile

from retention import validate_base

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


def find(base, platform, revision):
    for folder in sorted(base.glob('apex.*')):
        try:
            return reopen(folder, platform, revision)
        except (OSError, ValueError, BadZipFile, RuntimeError):
            continue
    return None


if __name__ == '__main__':
    os.chdir(Path(__file__).resolve().parent)
    platform = sys.argv[1]
    if platform not in ARTIFACT or os.getenv('INTERNAL_EXPORT', '0') != '0':
        sys.exit('Only unsigned android or ios builds supported')
    base = validate_base(Path(os.environ['APEX_PRIVATE_DIR']), Path.cwd().parent, True)
    if subprocess.check_output(['git', 'status', '--porcelain', '--', '../app', '.']):
        sys.exit('Use a clean native checkout')
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
    result = find(base, platform, revision)
    if result is None:
        subprocess.run(['bash', 'candidate.sh', platform], check=True)
        result = find(base, platform, revision)
        if result is None:
            sys.exit('No verified checkpoint after build')
    print('Reopened', result, revision)
