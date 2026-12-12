import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers/template-fixture.js';
import { createProject } from '../lib/create-project.js';
import { upgradeProject } from '../lib/upgrade-project.js';
import { sha256 } from '../lib/protocol.js';

const offline = () => { throw new Error('unexpected network access'); };
const cli = fileURLToPath(new URL('../bin/peanut.js', import.meta.url));

test('prune previews the real reference graph without expiring or rewriting recoveries', async (t) => {
    const f = fixture(t);
    await createProject(f.options, offline);
    const root = f.options.target;
    const appPath = path.join(root, '.peanut/application-manifest.json');
    const original = fs.readFileSync(appPath);
    const current = JSON.parse(original).template.version;
    const base = '.peanut/scaffold-baseline';
    const state = '.peanut/upgrades';
    const old = '1.0.0';
    const a = 'scaffold-' + 'a'.repeat(24);
    const b = 'scaffold-' + 'b'.repeat(24);
    const c = 'scaffold-' + 'c'.repeat(24);
    const orphan = 'scaffold-' + 'd'.repeat(24);
    const cacheA = 'a'.repeat(64), cacheB = 'b'.repeat(64), cacheC = 'c'.repeat(64);
    const mkdir = rel => fs.mkdirSync(path.join(root, rel), { recursive: true });
    const write = (rel, value) => { mkdir(path.dirname(rel)); fs.writeFileSync(path.join(root, rel), typeof value === 'string' ? value : JSON.stringify(value)); };
    const priorFile = `${base}/${old}/files/managed.txt`;
    const priorDigest = sha256('old');
    const priorManifest = JSON.stringify({ template: { version: old }, files: [{ classification: 'managed', path: 'managed.txt', baseline_path: priorFile, baseline_sha256: priorDigest }] });
    mkdir(`${base}/${current}/files`);
    write(priorFile, 'old');
    mkdir(`${base}/1.1.0/files`);
    for (const candidate of [a, b, c]) {
        write(`${state}/plans/${candidate}.json`, { protocol: 'peanut.scaffold-upgrade-plan.v2', candidate,
            identity: { from: { version: old }, to: { version: current } },
            manifest_paths: { to: `${root}/${state}/template-packages/${cacheA}/scaffold-manifest.json` } });
        const backup = `${state}/backups/${candidate}`;
        write(`${backup}/files/.peanut/application-manifest.json`, priorManifest);
        const files = { '.peanut/application-manifest.json': { present: true, backup: 'files/.peanut/application-manifest.json', sha256: sha256(priorManifest) } };
        if (candidate !== a) files[priorFile] = { present: true, mode: 0o644, sha256: priorDigest, backup: 'files/' + priorFile };
        write(`${backup}/recovery.json`, { protocol: 'peanut.scaffold-recovery.v2', candidate, files });
    }
    write(`${state}/engine-bindings/binding.json`, { protocol: 'peanut.cli-template-upgrade-binding.v1', metadata: { archive: { sha256: cacheB } } });
    write(`${state}/ledger.ndjson`, [ { candidate: a, status: 'verified' }, { candidate: b, status: 'verified' }, { candidate: c, status: 'applied' }, { candidate: orphan, status: 'started', from: { version: '1.1.0' } } ].map(x => JSON.stringify(x)).join('\n') + '\n');
    mkdir(`${base}/1.2.0/files`);
    for (const digest of [cacheA, cacheB, cacheC]) mkdir(`${state}/template-packages/${digest}`);
    const result = await upgradeProject({ path: root, prune: true, keepBackups: '1' }, offline);
    assert.equal(result.status, 'prune_planned');
    assert.equal(result.read_only, true);
    assert.equal(result.active_baseline, current);
    assert.equal(result.baselines.find(row => row.version === old).requires_live_baseline, true);
    assert.equal(result.baselines.find(row => row.version === '1.1.0').retention, 'historical_referenced');
    assert.equal(result.baselines.find(row => row.version === '1.2.0').retention, 'unreferenced_review_only');
    assert.equal(result.recoveries.find(row => row.candidate === a).retention, 'older_verified_review_only');
    assert.equal(result.recoveries.find(row => row.candidate === b).retention, 'retention_floor');
    assert.equal(result.recoveries.find(row => row.candidate === c).retention, 'unresolved_or_unclassified');
    assert.deepEqual(result.unsettled_plans.find(row => row.candidate === orphan), { candidate: orphan, status: 'started', backup_present: false });
    assert.equal(result.caches.find(row => row.archive_sha256 === cacheA).retention, 'referenced');
    assert.equal(result.caches.find(row => row.archive_sha256 === cacheB).retention, 'referenced');
    assert.equal(result.caches.find(row => row.archive_sha256 === cacheC).retention, 'unreferenced_review_only');
    assert.deepEqual(fs.readFileSync(appPath), original);
    assert.equal(fs.readFileSync(path.join(root, priorFile), 'utf8'), 'old');
    assert.equal(fs.existsSync(path.join(root, state, 'backups', a, 'recovery.json')), true);
    const cliResult = spawnSync(process.execPath, [cli, 'upgrade', '--path', root, '--prune', '--keep-backups', '1'], { encoding: 'utf8' });
    assert.equal(cliResult.status, 0, cliResult.stderr);
    assert.deepEqual(JSON.parse(cliResult.stdout), result);
    await assert.rejects(upgradeProject({ path: root, prune: true, yes: true }, offline), /ARGUMENTS_INVALID/);
    await assert.rejects(upgradeProject({ path: root, prune: true, keepBackups: '0' }, offline), /KEEP_BACKUPS_INVALID/);
    const reject = spawnSync(process.execPath, [cli, 'upgrade', '--path', root, '--prune', '--yes'], { encoding: 'utf8' });
    assert.notEqual(reject.status, 0);
    write(`${state}/backups/${a}/files/.peanut/application-manifest.json`, 'drift');
    await assert.rejects(upgradeProject({ path: root, prune: true }, offline), /RECOVERY_PREIMAGE_CHANGED/);
});
