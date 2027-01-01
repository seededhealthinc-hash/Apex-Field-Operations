"""Stage only the offline app subset of Nova's public v3 handover."""
import hashlib
from pathlib import Path
import subprocess

revision = '53b50505ce6cae1c5971fa4fb69cc3322d2c0c78'
root = 'handover-codex-2027-01-01-v3/'
source = 'https://github.com/seededhealthinc-hash/Apex-Field-Operations.git'
pages = ['dispatch', 'quotes', 'route', 'holds', 'settings']


def read(name):
    return subprocess.check_output(['git', 'show', f'{revision}:{root}{name}'])


def stage():
    if subprocess.run(['git', 'cat-file', '-e', revision], stderr=subprocess.DEVNULL).returncode:
        subprocess.run(['git', 'fetch', '--no-tags', '--depth=1', source, revision], check=True)
    hashes = {path: digest for digest, path in
              (line.split('  ', 1) for line in read('MANIFEST-SHA256.txt').decode().splitlines() if line)}
    for name in [f'app/{page}.html' for page in pages] + ['assets/apex.js', 'assets/style.css']:
        path = 'build/preview/public/' + name
        data = read(path)
        if hashlib.sha256(data).hexdigest() != hashes['./' + path]:
            raise ValueError('Handover checksum mismatch: ' + name)
        target = Path('app/preview') / name
        target.parent.mkdir(parents=True, exist_ok=True)
        data = data.replace(b'../index.html', b'../../index.html').replace(b'Back to website', b'Back to Apex')
        target.write_bytes(data)
    index = Path('app/index.html')
    html = index.read_text()
    marker = '<section id="view-intake">'
    if html.count(marker) != 1:
        raise ValueError('Review native preview entry point')
    link = '<a href="preview/app/dispatch.html" style="display:block;padding:14px;color:inherit;text-decoration:underline">Try the redesign (fixture data only)</a>'
    index.write_text(html.replace(marker, marker + link))
    if Path("app/index.html").read_bytes().replace(link.encode(), b"", 1) != Path("../app/index.html").read_bytes():
        raise ValueError("Unexpected changes to original app")


if __name__ == '__main__':
    stage()
