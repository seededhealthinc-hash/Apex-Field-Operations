"""Local checks for an exported Apex IPA. Never print provisioning data."""
from datetime import datetime, timezone
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile


def require(condition, field):
    if not condition:
        raise ValueError("Internal export rejected: " + field)


def checked_array(values, field, item_type=str):
    items = values.get(field, [])
    require(isinstance(items, list) and all(isinstance(item, item_type) and item for item in items),
            field)
    return items


def validate(profile, signed, leaf, team, name, now):
    require(profile.get('Name') == name, 'profile name')
    require(checked_array(profile, 'TeamIdentifier') == [team], 'profile team')
    require('iOS' in checked_array(profile, 'Platform'), 'profile platform')
    require(profile['CreationDate'] <= now < profile['ExpirationDate'], 'profile validity')
    require('ProvisionedDevices' not in profile and not profile.get('ProvisionsAllDevices'),
            'device or enterprise profile')
    require(leaf and leaf in checked_array(profile, 'DeveloperCertificates', bytes), 'signing certificate')
    allowed = profile.get('Entitlements')
    require(isinstance(allowed, dict) and isinstance(signed, dict), 'entitlements')
    # Older Apple accounts may have an App ID prefix different from the team ID.
    prefixes = checked_array(profile, 'ApplicationIdentifierPrefix')
    ids = {prefix + '.com.apexfieldoperations.app' for prefix in prefixes}
    for source in (allowed, signed):
        require(source.get('com.apple.developer.team-identifier') == team, 'team entitlement')
        require(source.get('application-identifier') in ids, 'application identifier')
        require(source.get('get-task-allow', False) is False, 'debug entitlement')
        require(source.get('beta-reports-active') is True, 'TestFlight entitlement')
    require(signed['application-identifier'] == allowed['application-identifier'], 'App ID prefix')
    # Apex has no additional capabilities approved for this build.
    basic = {'application-identifier', 'com.apple.developer.team-identifier',
             'get-task-allow', 'beta-reports-active', 'keychain-access-groups'}
    require(set(signed) <= basic, 'unexpected capability')
    groups = checked_array(signed, 'keychain-access-groups')
    permitted = checked_array(allowed, 'keychain-access-groups')
    for group in groups:
        require(group == signed['application-identifier'], 'shared keychain group')
        require(group in permitted or group.split('.')[0] + '.*' in permitted,
                'keychain profile permission')


def inspect(app):
    subprocess.run(['codesign', '--verify', '--deep', '--strict', app], check=True)
    profile = plistlib.loads(subprocess.check_output(
        ['security', 'cms', '-D', '-i', app / 'embedded.mobileprovision']))
    signed = plistlib.loads(subprocess.check_output(
        ['codesign', '-d', '--entitlements', '-', app]))
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(['codesign', '-d', '--extract-certificates', app], cwd=tmp, check=True)
        leaf = (Path(tmp) / 'codesign0').read_bytes()
    # plistlib reads Apple plist dates as naive UTC.
    validate(profile, signed, leaf, os.environ['TEAM_ID'], os.environ['PROFILE_NAME'],
             datetime.now(timezone.utc).replace(tzinfo=None))
    print('Local signature, profile and entitlement checks passed')


if __name__ == '__main__':
    inspect(Path(sys.argv[1]).resolve())
