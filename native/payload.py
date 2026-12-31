"""Reconstruct a deterministic ZIP of the public files checked by verify.py."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo
import sys


def staged_files():
    files = {p.relative_to('app').as_posix(): p.read_bytes()
             for p in Path('app').rglob('*') if p.is_file()}
    for stub in ['cordova.js', 'cordova_plugins.js']:
        files[stub] = b''
    return files


if __name__ == '__main__':
    files = staged_files()
    if not files.get('index.html'):
        sys.exit('Run prepare.sh first')
    with ZipFile(sys.argv[1], 'x') as archive:
        for name, data in sorted(files.items()):
            archive.writestr(ZipInfo(name), data)
