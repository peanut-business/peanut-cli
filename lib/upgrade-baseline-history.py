#!/usr/bin/env python3
"""Restore only a missing historical native baseline, never application data or source."""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tarfile
import tempfile

HEX = re.compile(r'[a-f0-9]{64}\Z')
CANDIDATE = re.compile(r'scaffold-[a-f0-9]{24}\Z')
VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)*\Z')
BASE = '.peanut/scaffold-baseline'
UPGRADES = '.peanut/upgrades'
MAX_MEMBER = 64 * 1024 * 1024
MAX_TOTAL = 512 * 1024 * 1024


def require(condition, reason):
    if not condition:
        raise ValueError('PEANUT_BASELINE_HISTORY_' + reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    # Native Scaffold canonicalJson: sorted object keys, preserved array order.
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).replace('\u2028', '\\u2028').replace('\u2029', '\\u2029').encode('utf8')


def safe_path(root, relative):
    require(isinstance(relative, str) and '\\' not in relative and '\x00' not in relative
            and all(part not in ('', '.', '..') for part in relative.split('/')), 'PATH_INVALID')
    cursor = root
    for part in relative.split('/'):
        cursor /= part
        require(not cursor.is_symlink(), 'LINK_REJECTED')
    return cursor


def regular(path, limit=MAX_MEMBER):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit, 'FILE_INVALID')
    return info


def read(path):
    regular(path)
    return path.read_bytes()


def selection(root, plan_input):
    ledger_path = safe_path(root, UPGRADES + '/ledger.ndjson')
    if ledger_path.exists():
        require(all('execution_id' not in json.loads(line) for line in read(ledger_path).splitlines() if line.strip()), 'EXECUTION_HISTORY_REQUIRES_REVIEW')
    plan_path = Path(plan_input)
    if not plan_path.is_absolute():
        plan_path = root / plan_path
    relative = plan_path.relative_to(root).as_posix()
    require(plan_path.parent == root / UPGRADES / 'plans' and CANDIDATE.fullmatch(plan_path.stem), 'PLAN_PATH_INVALID')
    plan = json.loads(read(safe_path(root, relative)))
    candidate = plan['candidate']
    digest = sha(canonical([plan['identity'], plan['actions']]))
    require(plan['protocol'] == 'peanut.scaffold-upgrade-plan.v2' and plan['status'] == 'ready'
            and candidate == plan_path.stem == 'scaffold-' + digest[:24]
            and plan['plan_sha256'] == 'sha256:' + digest, 'PLAN_CHECKSUM_DRIFT')
    backup_root = UPGRADES + '/backups/' + candidate
    recovery = json.loads(read(safe_path(root, backup_root + '/recovery.json')))
    require(recovery['protocol'] == 'peanut.scaffold-recovery.v2' and recovery['candidate'] == candidate
            and recovery['pre_tree_sha256'] == 'sha256:' + sha(canonical(recovery['files'])), 'RECOVERY_CHECKSUM_DRIFT')
    state = recovery['files']['.peanut/application-manifest.json']
    require(state['present'] is True and state['backup'] == 'files/.peanut/application-manifest.json', 'RECOVERY_PREIMAGE_INVALID')
    raw = read(safe_path(root, backup_root + '/' + state['backup']))
    require(sha(raw) == state['sha256'] and plan['identity']['application_manifest_sha256'] == 'sha256:' + sha(raw), 'RECOVERY_PREIMAGE_CHANGED')
    old = json.loads(raw)
    version = old['template']['version']
    current = json.loads(read(safe_path(root, '.peanut/application-manifest.json')))
    require(old['protocol'] == current['protocol'] == 'peanut.application-scaffold.v2'
            and VERSION.fullmatch(version) and version == plan['identity']['from']['version']
            and version != current['template']['version'] and version != plan['identity']['to']['version'], 'NOT_HISTORICAL_SOURCE')
    release = safe_path(root, 'server/.peanut/release-identity.json')
    require(not release.exists(), 'SOURCE_APPLICATION_REQUIRED')
    prefix = BASE + '/' + version + '/'
    require(old['ownership']['baseline_root'] == prefix + 'files', 'BASELINE_ROOT_INVALID')
    expected = {}
    for file in old['files']:
        if file['classification'] not in ('managed', 'generated-managed'):
            continue
        name = prefix + 'files/' + file['path']
        safe_path(root, name)
        require(name not in expected and file['baseline_path'] == name and HEX.fullmatch(file['baseline_sha256']), 'BASELINE_FILE_INVALID')
        expected[name] = {'sha256': file['baseline_sha256'], 'mode': 0o644}
    require(expected, 'BASELINE_EMPTY')
    recorded = Path(plan['manifest_paths']['from'])
    require(recorded.parent == root / BASE / version and re.fullmatch(r'recorded-[a-f0-9]{64}\.json', recorded.name), 'RECORDED_PATH_INVALID')
    recorded_digest = plan['identity']['from']['manifest_sha256']
    require(recorded_digest.startswith('sha256:') and HEX.fullmatch(recorded_digest[7:]), 'RECORDED_DIGEST_INVALID')
    expected[recorded.relative_to(root).as_posix()] = {'sha256': recorded_digest[7:], 'mode': 0o600}
    return candidate, version, expected, sha(raw), recorded.relative_to(root).as_posix()


def archive_contents(root, archive, archive_sha, candidate, version, expected, preimage_sha, recorded):
    require(HEX.fullmatch(archive_sha), 'ARCHIVE_DIGEST_INVALID')
    regular(archive, MAX_TOTAL)
    actual, selected, total, inventory = {}, {}, 0, None
    with archive.open('rb') as stream:
        before = os.fstat(stream.fileno())
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
        require(digest.hexdigest() == archive_sha, 'ARCHIVE_DIGEST_DRIFT')
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode='r|gz') as tar:
            folded = set()
            for member in tar:
                name = member.name
                require(member.isfile() and member.size <= MAX_MEMBER and member.mode in (0o600, 0o644)
                        and name.casefold() not in folded and len(folded) < 100000, 'ARCHIVE_MEMBER_INVALID')
                # Never extract archive-supplied names. All writes use the native plan allowlist.
                require(name == 'manifest.json' or name.startswith(BASE + '/'), 'ARCHIVE_MEMBER_OUTSIDE_BASELINE')
                require('\\' not in name and all(p not in ('', '.', '..') for p in name.split('/')), 'ARCHIVE_MEMBER_PATH_INVALID')
                folded.add(name.casefold())
                total += member.size
                require(total <= MAX_TOTAL, 'ARCHIVE_LIMIT')
                with tar.extractfile(member) as entry:
                    data = entry.read(MAX_MEMBER + 1)
                require(len(data) == member.size, 'ARCHIVE_MEMBER_TRUNCATED')
                if name == 'manifest.json':
                    inventory = json.loads(data)
                    continue
                actual[name] = {'sha256': sha(data), 'mode': member.mode}
                if name in expected:
                    selected[name] = data
        after = os.fstat(stream.fileno())
        live = archive.lstat()
        require((before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) == (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns)
                and (after.st_dev, after.st_ino) == (live.st_dev, live.st_ino), 'ARCHIVE_CHANGED')
    require(isinstance(inventory, dict) and inventory['purpose'] == 'historical scaffold baseline recovery supplement'
            and inventory['application_root'] == str(root), 'ARCHIVE_IDENTITY_INVALID')
    declared = {}
    for v, record in inventory['versions'].items():
        require(VERSION.fullmatch(v), 'ARCHIVE_VERSION_INVALID')
        for name, value in record['files'].items():
            require(name.startswith(BASE + '/' + v + '/') and name not in declared, 'ARCHIVE_INVENTORY_INVALID')
            declared[name] = value
    require(actual == declared and inventory['versions'][version]['recovery_candidate'] == candidate
            and inventory['versions'][version]['files'] == expected and set(selected) == set(expected), 'ARCHIVE_INVENTORY_DRIFT')
    require(all(actual[name] == row for name, row in expected.items()), 'BASELINE_DIGEST_DRIFT')
    manifest = json.loads(selected[recorded])
    require(manifest['protocol'] == 'peanut.scaffold-recorded-baseline.v1'
            and manifest['recorded_from']['application_root'] == str(root)
            and manifest['recorded_from']['application_manifest_sha256'] == preimage_sha
            and manifest['release']['version'] == version, 'RECORDED_IDENTITY_INVALID')
    entries = {BASE + '/' + version + '/files/' + row['path']: row['template_sha256'] for row in manifest['files']}
    require(len(entries) == len(manifest['files']) and entries == {k: v['sha256'] for k, v in expected.items() if k != recorded}, 'RECORDED_INVENTORY_DRIFT')
    return selected


@contextlib.contextmanager
def native_source_locks(root):
    # Match the Scaffold source product/project lock order, not a new lease.
    with contextlib.ExitStack() as stack:
        for name in ('product.lock', 'project.lock'):
            path = safe_path(root, UPGRADES + '/' + name)
            fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            stream = stack.enter_context(os.fdopen(fd, 'r+b'))
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'LOCK_INVALID')
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            live = path.lstat()
            require((info.st_dev, info.st_ino) == (live.st_dev, live.st_ino), 'LOCK_CHANGED')
        yield


def assert_retirement_references(root, candidate, version, expected, preimage, recorded):
    """Retire only when every native plan/recovery for this version is accounted for."""
    latest = {}
    ledger = safe_path(root, UPGRADES + '/ledger.ndjson')
    raw = read(ledger)
    require(raw.endswith(b'\n'), 'JOURNAL_INCOMPLETE')
    for line in raw.splitlines():
        row = json.loads(line)
        require(CANDIDATE.fullmatch(row['candidate']) and isinstance(row['status'], str), 'JOURNAL_INVALID')
        latest[row['candidate']] = row
    require(latest.get(candidate, {}).get('status') == 'verified', 'RETIREMENT_NOT_VERIFIED')
    for cid, row in latest.items():
        if version in (row.get('from', {}).get('version'), row.get('to', {}).get('version')):
            require(row['status'] in ('verified', 'recovered', 'blocked'), 'RETIREMENT_PLAN_UNSETTLED')
    plans = safe_path(root, UPGRADES + '/plans')
    for path in plans.iterdir():
        require(path.suffix == '.json' and not path.is_symlink(), 'RETIREMENT_PLAN_UNCLASSIFIED')
        plan_bytes = read(path)
        plan = json.loads(plan_bytes)
        ident = plan['identity']
        if version not in (ident['from']['version'], ident['to']['version']):
            continue
        cid = plan['candidate']
        digest = sha(canonical([ident, plan['actions']]))
        require(cid == path.stem == 'scaffold-' + digest[:24] and plan['plan_sha256'] == 'sha256:' + digest, 'PLAN_CHECKSUM_DRIFT')
        require(latest.get(cid, {}).get('status') in ('verified', 'recovered', 'blocked'), 'RETIREMENT_PLAN_UNSETTLED')
        require(latest[cid].get('plan_sha256') == plan['plan_sha256'], 'RETIREMENT_JOURNAL_IDENTITY_DRIFT')
        # Use the existing CLI recover-plan binding contract, including the
        # complete plan file digest (not just its identity/actions digest).
        # This runs inside the native retirement lock for actual writes.
        relative = path.relative_to(root).as_posix()
        binding_path = safe_path(root, UPGRADES + '/engine-bindings/' + sha(relative.encode('utf8')) + '.json')
        if binding_path.exists():
            binding = json.loads(read(binding_path))
            require(binding.get('protocol') == 'peanut.cli-template-upgrade-binding.v1'
                    and binding.get('root') == str(root)
                    and binding.get('plan_path') == relative
                    and binding.get('plan_file_sha256') == sha(plan_bytes)
                    and binding.get('plan_sha256') == plan['plan_sha256'], 'PLAN_BINDING_MISMATCH')
        if ident['from']['version'] == version:
            source = Path(plan['manifest_paths']['from'])
            require(source == root / recorded and ident['from']['manifest_sha256'] == 'sha256:' + expected[recorded]['sha256'], 'RETIREMENT_OTHER_BASELINE_REQUIRED')
    backups = safe_path(root, UPGRADES + '/backups')
    for directory in backups.iterdir():
        require(directory.is_dir() and not directory.is_symlink() and CANDIDATE.fullmatch(directory.name), 'RETIREMENT_RECOVERY_UNCLASSIFIED')
        recovery = json.loads(read(safe_path(root, UPGRADES + '/backups/' + directory.name + '/recovery.json')))
        state = recovery['files']['.peanut/application-manifest.json']
        require(state['present'] is True and state['backup'] == 'files/.peanut/application-manifest.json', 'RECOVERY_PREIMAGE_INVALID')
        saved = read(safe_path(root, UPGRADES + '/backups/' + directory.name + '/' + state['backup']))
        require(sha(saved) == state['sha256'], 'RECOVERY_PREIMAGE_CHANGED')
        if json.loads(saved)['template']['version'] != version:
            continue
        other = selection(root, UPGRADES + '/plans/' + directory.name + '.json')
        require(other[1:] == (version, expected, preimage, recorded), 'RETIREMENT_OTHER_BASELINE_REQUIRED')


def assert_exact_directory(root, target, expected):
    actual = set()
    for entry in target.rglob('*'):
        require(not entry.is_symlink() and (entry.is_file() or entry.is_dir()), 'RETIREMENT_PATH_UNSAFE')
        if entry.is_file():
            actual.add(entry.relative_to(root).as_posix())
    require(actual == set(expected), 'RETIREMENT_DIRECTORY_HAS_UNRECORDED_FILES')


def process(root, plan, archive, digest, restore=False, retire=False, check=False):
    root = Path(root).resolve(strict=True)
    archive = Path(archive).absolute()
    require(archive.resolve(strict=True) == archive, 'ARCHIVE_LINK_REJECTED')
    require(not (restore and retire) and not (restore and check), 'ARGUMENTS_INVALID')
    with native_source_locks(root) if restore or (retire and not check) else contextlib.nullcontext():
        candidate, version, expected, preimage, recorded = selection(root, plan)
        data = archive_contents(root, archive, digest, candidate, version, expected, preimage, recorded)
        base = safe_path(root, BASE)
        target = safe_path(root, BASE + '/' + version)
        require(base.is_dir(), 'BASELINE_DIRECTORY_REQUIRED')
        if retire:
            require(archive.parent == safe_path(root, UPGRADES + '/baseline-history')
                    and stat.S_IMODE(regular(archive, MAX_TOTAL).st_mode) == 0o600, 'RETIREMENT_PERSISTENT_ARCHIVE_REQUIRED')
            assert_retirement_references(root, candidate, version, expected, preimage, recorded)
        if target.exists():
            require(target.is_dir(), 'BASELINE_TARGET_CONFLICT')
            for name, row in expected.items():
                file = safe_path(root, name)
                require(sha(read(file)) == row['sha256'] and stat.S_IMODE(file.stat().st_mode) == row['mode'], 'EXISTING_BASELINE_DRIFT')
            status = 'baseline_history_present'
            if retire:
                assert_exact_directory(root, target, expected)
                if check:
                    status = 'baseline_history_retire_ready'
                else:
                    # The archive has been fully read and bound to all relevant recovery references.
                    # Detach only this exact, verified version; the active source and archive stay intact.
                    with tempfile.TemporaryDirectory(prefix='.history-retire-', dir=str(base)) as temporary:
                        stage = Path(temporary) / version
                        target.rename(stage)
                        fd = os.open(base, os.O_RDONLY)
                        try:
                            os.fsync(fd)
                        finally:
                            os.close(fd)
                        shutil.rmtree(stage)
                    status = 'baseline_history_retired'
        elif retire:
            status = 'baseline_history_already_retired'
        elif restore:
            # Restore one complete missing version atomically. Never merge or overwrite an existing version.
            with tempfile.TemporaryDirectory(prefix='.history-restore-', dir=str(base)) as temporary:
                stage = Path(temporary) / version
                stage.mkdir(mode=0o700)
                prefix = BASE + '/' + version + '/'
                for name, content in data.items():
                    file = stage / name[len(prefix):]
                    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with file.open('xb') as output:
                        output.write(content)
                        os.fchmod(output.fileno(), expected[name]['mode'])
                        output.flush()
                        os.fsync(output.fileno())
                require(not target.exists() and not target.is_symlink(), 'BASELINE_TARGET_CONFLICT')
                stage.rename(target)
                fd = os.open(base, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            status = 'baseline_history_restored'
        else:
            status = 'baseline_history_verified'
    return {'status': status, 'candidate': candidate, 'version': version, 'baseline_files': len(expected)-1,
            'recorded_manifest': recorded, 'archive_sha256': digest, 'application_recovered': False,
            'read_only': not restore and (not retire or check)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--plan', required=True)
    parser.add_argument('--archive', required=True)
    parser.add_argument('--sha256', required=True)
    parser.add_argument('--restore', action='store_true')
    parser.add_argument('--retire', action='store_true')
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    try:
        print(json.dumps(process(args.root, args.plan, args.archive, args.sha256, args.restore, args.retire, args.check)))
    except (ValueError, OSError, KeyError, TypeError, tarfile.TarError) as error:
        parser.exit(1, str(error) + '\n')
