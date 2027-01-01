"""Validate local candidate storage before writing build files."""
import os
from pathlib import Path
from tempfile import mkdtemp


def validate_base(base, checkout, retain):
    if not base.is_absolute():
        raise ValueError('Expected absolute output directory')
    base = base.resolve(strict=True)
    checkout = checkout.resolve(strict=True)
    if checkout == base or checkout in base.parents:
        raise ValueError('Output must be outside the checkout')
    if retain:
        info = base.stat()
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError('APEX_PRIVATE_DIR must be owner-only and owned by this user')
        for path in ('/tmp', '/var/tmp', os.environ.get('TMPDIR'), os.environ.get('RUNNER_TEMP')):
            if path and Path(path).resolve() in (base, *base.parents):
                raise ValueError('Retention requires storage outside temporary directories')
    return base


def allocate(base, checkout, retain):
    base = validate_base(base, checkout, retain)
    return mkdtemp(prefix='apex.', dir=str(base))


if __name__ == '__main__':
    retain = 'APEX_PRIVATE_DIR' in os.environ
    base = os.environ.get('APEX_PRIVATE_DIR', os.environ.get('TMPDIR') or '/tmp')
    print(allocate(Path(base), Path(__file__).resolve().parents[1], retain))
