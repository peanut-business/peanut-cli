import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../lib/protocol.js';

const helper = fileURLToPath(new URL('../lib/upgrade-baseline-history.py', import.meta.url));
const canonical = value => JSON.stringify(value, null, 0); // Fixture uses recursively sorted objects.
const sorted = value => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;

test('historical archive restores the exact missing baseline without rolling back the APP', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'peanut-history-test-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = '.peanut/scaffold-baseline';
    const state = '.peanut/upgrades';
    const old = '1.0.0', current = '1.1.0';
    const prefix = `${base}/${old}`;
    const baseline = `${prefix}/files/managed.txt`;
    const content = Buffer.from('original managed content\n');
    const write = (relative, data, mode = 0o600) => {
        const target = path.join(root, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof data === 'object' && !Buffer.isBuffer(data) ? JSON.stringify(data) : data, { mode });
        fs.chmodSync(target, mode);
        return target;
    };
    const oldApp = { protocol: 'peanut.application-scaffold.v2', template: { version: old }, ownership: { baseline_root: prefix + '/files' },
        files: [{ classification: 'managed', path: 'managed.txt', baseline_path: baseline, baseline_sha256: sha256(content) }] };
    const oldBytes = Buffer.from(JSON.stringify(oldApp));
    const recorded = Buffer.from(JSON.stringify({ protocol: 'peanut.scaffold-recorded-baseline.v1',
        recorded_from: { application_root: root, application_manifest_sha256: sha256(oldBytes) }, release: { version: old },
        files: [{ path: 'managed.txt', template_sha256: sha256(content) }] }));
    const recordedName = `${prefix}/recorded-${sha256(recorded)}.json`;
    const identity = { from: { version: old, manifest_sha256: 'sha256:' + sha256(recorded) }, to: { version: current }, application_manifest_sha256: 'sha256:' + sha256(oldBytes) };
    const actions = [];
    const planDigest = sha256(canonical(sorted([identity, actions])));
    const candidate = 'scaffold-' + planDigest.slice(0, 24);
    const plan = `${state}/plans/${candidate}.json`;
    write(plan, { protocol: 'peanut.scaffold-upgrade-plan.v2', status: 'ready', candidate, plan_sha256: 'sha256:' + planDigest,
        identity, actions, manifest_paths: { from: path.join(root, recordedName) } });
    const beforeManifest = { protocol: oldApp.protocol, template: { version: current } };
    const currentFile = write('.peanut/application-manifest.json', beforeManifest);
    write(`${base}/${current}/files/managed.txt`, 'current');
    const backup = `${state}/backups/${candidate}`;
    write(`${backup}/files/.peanut/application-manifest.json`, oldBytes);
    const files = { '.peanut/application-manifest.json': { present: true, backup: 'files/.peanut/application-manifest.json', sha256: sha256(oldBytes) } };
    write(`${backup}/recovery.json`, { protocol: 'peanut.scaffold-recovery.v2', candidate, files,
        pre_tree_sha256: 'sha256:' + sha256(canonical(sorted(files))) });
    const rows = { [baseline]: { sha256: sha256(content), mode: 0o644 }, [recordedName]: { sha256: sha256(recorded), mode: 0o600 } };
    const archiveManifest = { purpose: 'historical scaffold baseline recovery supplement', application_root: root,
        versions: { [old]: { recovery_candidate: candidate, files: rows } } };
    const archive = path.join(root, state, 'baseline-history', 'history.tar.gz');
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const py = process.env.PEANUT_TOOL_PYTHON3 || 'python3';
    const make = spawnSync(py, ['-c', 'import sys,tarfile,io,json,base64\nwith tarfile.open(sys.argv[1],"w:gz",format=tarfile.PAX_FORMAT) as t:\n for name,row in json.loads(sys.argv[2]).items():\n  b=base64.b64decode(row[0]);m=tarfile.TarInfo(name);m.mode=row[1];m.size=len(b);t.addfile(m,io.BytesIO(b))', archive,
        JSON.stringify({ [baseline]: [content.toString('base64'), 0o644], [recordedName]: [recorded.toString('base64'), 0o600],
            'manifest.json': [Buffer.from(JSON.stringify(archiveManifest)).toString('base64'), 0o600] })], { encoding: 'utf8' });
    assert.equal(make.status, 0, make.stderr);
    fs.chmodSync(archive, 0o600);
    const digest = sha256(fs.readFileSync(archive));
    const run = (restore = false, hash = digest) => spawnSync(py, [helper, '--root', root, '--plan', plan, '--archive', archive, '--sha256', hash,
        ...(restore ? ['--restore'] : [])], { encoding: 'utf8' });
    const check = run();
    assert.equal(check.status, 0, check.stderr);
    assert.equal(JSON.parse(check.stdout).status, 'baseline_history_verified');
    assert.equal(fs.existsSync(path.join(root, prefix)), false);
    assert.notEqual(run(true, '0'.repeat(64)).status, 0);
    assert.equal(fs.existsSync(path.join(root, prefix)), false);
    const restored = run(true);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(JSON.parse(restored.stdout).status, 'baseline_history_restored');
    assert.deepEqual(fs.readFileSync(path.join(root, baseline)), content);
    assert.deepEqual(fs.readFileSync(path.join(root, recordedName)), recorded);
    assert.equal(fs.statSync(path.join(root, baseline)).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.join(root, recordedName)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(currentFile)), beforeManifest);
    assert.equal(fs.readFileSync(path.join(root, `${base}/${current}/files/managed.txt`), 'utf8'), 'current');
    const again = run(true);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(JSON.parse(again.stdout).status, 'baseline_history_present');
    const journal = `${state}/ledger.ndjson`;
    const journalRow = { candidate, from: { version: old }, to: { version: current }, plan_sha256: 'sha256:' + planDigest, status: 'verified' };
    const setJournal = status => write(journal, JSON.stringify({ ...journalRow, status }) + '\n');
    const retire = (check = false) => spawnSync(py, [helper, '--root', root, '--plan', plan, '--archive', archive, '--sha256', digest,
        '--retire', ...(check ? ['--check'] : [])], { encoding: 'utf8' });
    setJournal('applied');
    assert.notEqual(retire().status, 0);
    assert.equal(fs.existsSync(path.join(root, baseline)), true);
    setJournal('verified');
    // Match the existing CLI recover-plan binding of the complete saved plan bytes.
    const originalPlanBytes = fs.readFileSync(path.join(root, plan));
    const bindingPath = `${state}/engine-bindings/${sha256(plan)}.json`;
    const binding = { protocol: 'peanut.cli-template-upgrade-binding.v1', root,
        plan_path: plan, plan_file_sha256: sha256(originalPlanBytes), plan_sha256: 'sha256:' + planDigest };
    write(bindingPath, binding);
    const changedPlan = { ...JSON.parse(originalPlanBytes), app_owned_pre_state: { drift: true } };
    write(plan, changedPlan);
    const driftedCheck = retire(true);
    assert.notEqual(driftedCheck.status, 0, 'retire preflight accepted bytes rejected by recover-plan');
    assert.match(driftedCheck.stderr, /PLAN_BINDING_MISMATCH/);
    const driftedRetirement = retire();
    assert.notEqual(driftedRetirement.status, 0);
    assert.match(driftedRetirement.stderr, /PLAN_BINDING_MISMATCH/);
    assert.equal(fs.existsSync(path.join(root, baseline)), true);
    write(plan, originalPlanBytes);
    const ready = retire(true);
    assert.equal(ready.status, 0, ready.stderr);
    assert.equal(JSON.parse(ready.stdout).status, 'baseline_history_retire_ready');
    assert.equal(fs.existsSync(path.join(root, baseline)), true);
    const unrelated = write(`${prefix}/files/unknown.txt`, 'unrecorded');
    assert.notEqual(retire().status, 0);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrecorded');
    fs.unlinkSync(unrelated);
    const retired = retire();
    assert.equal(retired.status, 0, retired.stderr);
    assert.equal(JSON.parse(retired.stdout).status, 'baseline_history_retired');
    assert.equal(fs.existsSync(path.join(root, prefix)), false);
    assert.equal(sha256(fs.readFileSync(archive)), digest);
    assert.deepEqual(JSON.parse(fs.readFileSync(currentFile)), beforeManifest);
    assert.equal(fs.existsSync(path.join(root, backup, 'recovery.json')), true);
    const retiredAgain = retire();
    assert.equal(retiredAgain.status, 0, retiredAgain.stderr);
    assert.equal(JSON.parse(retiredAgain.stdout).status, 'baseline_history_already_retired');
    const recovered = run(true);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.deepEqual(fs.readFileSync(path.join(root, baseline)), content);
    assert.deepEqual(fs.readFileSync(path.join(root, recordedName)), recorded);
    fs.writeFileSync(path.join(root, baseline), 'conflicting existing bytes');
    assert.notEqual(run(true).status, 0);
    assert.equal(fs.readFileSync(path.join(root, baseline), 'utf8'), 'conflicting existing bytes');
    fs.writeFileSync(path.join(root, baseline), content);
    fs.rmSync(path.join(root, recordedName));
    assert.notEqual(run(true).status, 0);
    assert.equal(fs.existsSync(path.join(root, recordedName)), false);
});
