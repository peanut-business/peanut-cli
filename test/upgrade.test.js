import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixture, archive, officialFixture } from './helpers/template-fixture.js';
import { createProject } from '../lib/create-project.js';
import { cachePublishedTemplateInput, inspectExecution, hasUnsettledExecution, inspectSavedNativePlan, nativeJournalHint, discoverUpgrade, upgradeProject, supportsExecutionBatches, inspectUnstartedExecution } from '../lib/upgrade-project.js';
import { readTemplateArchive, validateTemplatePackage } from '../lib/template-package.js';
import { native } from '../lib/runner/r4.js';
import { valid } from '../lib/runner/wire.js';
import { sha256 } from '../lib/protocol.js';

const offline = () => { throw new Error('unexpected network access'); };

test('official upgrade shares release binding and refuses drift before cache or plan writes', async (t) => {
    for (const rejected of [false, true]) {
        const f = officialFixture(t);
        await createProject({ ...f.options, archive: path.join(f.root, 'template.tgz'), manifest: path.join(f.root, 'template.json') }, offline);
        const manifestPath = path.join(f.options.target, '.peanut/application-manifest.json');
        const application = JSON.parse(fs.readFileSync(manifestPath));
        application.template.version = '5.0.1';
        fs.writeFileSync(manifestPath, JSON.stringify(application));
        const before = fs.readFileSync(manifestPath);
        const options = { path: f.options.target, ref: 'v5.0.2', ...(rejected ? { plan: true } : { check: true }) };
        if (rejected) { f.lock.candidate.tree = 'e'.repeat(40); f.seal(); }
        if (rejected) await assert.rejects(upgradeProject(options, f.fetcher), /PEANUT_RELEASE_IDENTITY_INVALID/);
        else {
            const result = await upgradeProject(options, f.fetcher);
            assert.equal(result.status, 'available');
            assert.equal(result.metadata.source.tree, f.lock.candidate.tree);
        }
        assert.deepEqual(fs.readFileSync(manifestPath), before);
        assert.equal(fs.existsSync(path.join(f.options.target, '.peanut/upgrades')), false);
        assert.equal(f.calls.filter(url => url.includes('/tags/v5.0.2')).length, 1);
        assert.equal(f.calls.some(url => url.includes('/latest')), false);
    }
});
test('fixed published preflight pins release, archive and canonical metadata before cache writes', async (t) => {
    const f = officialFixture(t);
    await createProject(f.options, f.fetcher);
    f.calls.length = 0; // isolate the fixed-ref upgrade calls from ordinary creation
    const root = f.options.target;
    const manifestPath = path.join(root, '.peanut/application-manifest.json');
    const before = fs.readFileSync(manifestPath);
    const pins = {
        expectedArchiveSha256: f.metadata.archive.sha256,
        expectedMetadataSha256: sha256(JSON.stringify(f.metadata, null, 2) + '\n'),
        expectedCandidateLockSha256: f.manifest.candidate_lock.sha256,
    };
    for (const key of Object.keys(pins)) {
        await assert.rejects(upgradeProject({ path: root, ref: 'v5.0.2', plan: true, ...pins, [key]: '0'.repeat(64) }, f.fetcher), /FIXED_PUBLISHED_INPUT_CHANGED/);
        assert.equal(fs.existsSync(path.join(root, '.peanut/upgrades')), false);
    }
    const cached = await cachePublishedTemplateInput(root, 'v5.0.2', f.fetcher);
    assert.equal(cached.archive_sha256, pins.expectedArchiveSha256);
    assert.equal(cached.metadata_sha256, pins.expectedMetadataSha256);
    assert.equal(cached.candidate_lock_sha256, pins.expectedCandidateLockSha256);
    assert.equal(cached.channel, 'stable');
    const sidecar = path.join(root, '.peanut/upgrades/template-packages', cached.archive_sha256, 'template-package.json');
    assert.equal(sha256(fs.readFileSync(sidecar)), cached.metadata_sha256);
    const result = await upgradeProject({ path: root, ref: 'v5.0.2', check: true, ...pins }, f.fetcher);
    assert.equal(result.status, 'up_to_date');
    assert.deepEqual(fs.readFileSync(manifestPath), before);
    assert.equal(f.calls.some(url => url.includes('/latest')), false);
});

async function appFixture(t) {
    const f = fixture(t);
    await createProject(f.options, offline);
    const manifestPath = path.join(f.options.target, '.peanut/application-manifest.json');
    const application = JSON.parse(fs.readFileSync(manifestPath));
    application.template.version = '5.0.1';
    fs.writeFileSync(manifestPath, JSON.stringify(application));
    return { ...f, application, manifestPath, upgrade: { path: f.options.target, archive: f.options.archive, manifest: f.options.manifest } };
}

test('a recorded local baseline can select a newer official release without claiming Git ancestry', async (t) => {
    const f = officialFixture(t);
    await createProject({ ...f.options, archive: path.join(f.root, 'template.tgz'), manifest: path.join(f.root, 'template.json') }, offline);
    const manifestPath = path.join(f.options.target, '.peanut/application-manifest.json');
    const application = JSON.parse(fs.readFileSync(manifestPath));
    const identity = { kind: 'local', snapshot_sha256: '1'.repeat(64) };
    delete application.template.source_commit;
    delete application.template.source_tree;
    Object.assign(application.template, { version: '5.0.1', source_identity: identity });
    delete application.generation_source.commit;
    delete application.generation_source.tree;
    Object.assign(application.generation_source, { repository: null, requested_ref: 'local:' + identity.snapshot_sha256, source_identity: identity });
    application.edition.source_sha256 = application.generation_source.edition_profile_sha256;
    fs.writeFileSync(manifestPath, JSON.stringify(application));
    const before = fs.readFileSync(manifestPath);
    const options = { path: f.options.target, ref: 'v5.0.2', check: true };
    const result = await upgradeProject(options, f.fetcher);
    assert.equal(result.status, 'available');
    assert.deepEqual(result.source_relation, { kind: 'recorded_local_baseline', content: 'unknown', base: identity,
        target: { kind: 'git', commit: f.metadata.source.commit, tree: f.metadata.source.tree } });
    assert.equal(result.major_change, true);
    for (const [version, expected] of [['5.0.2', 'source_identity_mismatch'], ['5.0.3', 'source_range_unsupported']]) {
        const changed = structuredClone(application);
        changed.template.version = version;
        assert.equal((await discoverUpgrade(changed, options, f.fetcher)).status, expected);
    }
    for (const change of [
        (app) => { app.template.source_identity = { ...identity, snapshot_sha256: '2'.repeat(64) }; },
        (app) => { app.template.inventory_sha256 = '2'.repeat(64); },
        (app) => { app.edition.source_sha256 = '2'.repeat(64); },
        (app) => { app.generation_source.requested_ref = 'HEAD'; },
    ]) {
        const changed = structuredClone(application);
        change(changed);
        const rejected = await discoverUpgrade(changed, options, f.fetcher);
        assert.equal(rejected.status, 'source_identity_unknown');
        assert.equal(rejected.source_relation.reason, 'recorded_local_baseline_invalid');
    }
    assert.deepEqual(fs.readFileSync(manifestPath), before);
    assert.equal(fs.existsSync(path.join(f.options.target, '.peanut/upgrades')), false);
    assert.equal(f.calls.some(url => url.includes('/compare/') || url.includes('/git/commits/')), false);
});

test('local check validates the same template without writing APP/cache or invoking tools', async (t) => {
    const f = await appFixture(t);
    const before = fs.readFileSync(f.manifestPath);
    const result = await upgradeProject({ ...f.upgrade, check: true }, offline);
    assert.equal(result.status, 'available');
    assert.equal(result.metadata.version, '5.0.2');
    assert.equal(result.source_relation.kind, 'explicit_local_selection');
    assert.deepEqual(fs.readFileSync(f.manifestPath), before);
    assert.equal(fs.existsSync(path.join(f.options.target, '.peanut/upgrades')), false);
    const current = await discoverUpgrade({ ...f.application, template: { ...f.application.template, version: '5.0.2' } }, f.upgrade, offline);
    assert.equal(current.status, 'up_to_date');
    const downgrade = await discoverUpgrade({ ...f.application, template: { ...f.application.template, version: '6.0.0' } }, f.upgrade, offline);
    assert.equal(downgrade.status, 'source_range_unsupported');
});

test('upgrade never installs dependencies and refuses a template without sealed tooling', async (t) => {
    const f = await appFixture(t);
    await assert.rejects(upgradeProject({ ...f.upgrade, plan: true }, offline), /TEMPLATE_TOOLING_REQUIRED/);
    assert.equal(fs.existsSync(path.join(f.options.target, 'server/vendor')), false);
    assert.equal(JSON.parse(fs.readFileSync(f.manifestPath)).template.version, '5.0.1');
    const metadata = JSON.parse(fs.readFileSync(f.options.manifest));
    const cache = path.join(f.options.target, '.peanut/upgrades/template-packages', metadata.archive.sha256);
    fs.writeFileSync(path.join(cache, 'files/README.md'), 'tampered');
    await assert.rejects(upgradeProject({ ...f.upgrade, plan: true }, offline), /ENGINE_CONTENT_MISMATCH/);
    fs.writeFileSync(path.join(cache, 'files/README.md'), '# Scaffold Product Token\n');
    fs.writeFileSync(path.join(cache, 'undeclared.php'), '<?php exit(0);');
    await assert.rejects(upgradeProject({ ...f.upgrade, plan: true }, offline), /ENGINE_UNDECLARED_INPUT/);
});

test('tooling is separately sealed, excluded from creation, and rejects corrupt locks or undeclared members', async (t) => {
    const files = [
        ['tooling/composer.json', Buffer.from('{}')],
        ['tooling/composer.lock', Buffer.from('{"packages":[]}')],
        ['tooling/vendor/composer/installed.json', Buffer.from('{"dev":false,"packages":[]}')],
        ['tooling/vendor/autoload.php', Buffer.from('<?php return null;')],
    ];
    const tooling = { protocol: 'peanut.scaffold-upgrade-tooling.v1', autoload: 'tooling/vendor/autoload.php',
        composer_lock_sha256: sha256(files[1][1]), packages: [],
        files: files.map(([name, bytes]) => ({ path: name, sha256: sha256(bytes), mode: 0o644 })) };
    const f = fixture(t, () => {}, [...files, ['upgrade-tooling.json', Buffer.from(JSON.stringify(tooling))]]);
    await createProject(f.options, offline);
    assert.equal(fs.existsSync(path.join(f.options.target, 'tooling')), false);
    assert.equal(fs.existsSync(path.join(f.options.target, 'server/vendor')), false);
    const metadata = JSON.parse(fs.readFileSync(f.options.manifest));
    const bytes = fs.readFileSync(f.options.archive);
    assert.equal(validateTemplatePackage(metadata, bytes, 'standalone').tooling.autoload, tooling.autoload);
    const members = [...readTemplateArchive(bytes)].map(([name, member]) => [name, member.bytes, member.mode]);
    members.push(['tooling/vendor/extra.php', Buffer.from('<?php exit(0);')]);
    const extra = archive(members);
    assert.throws(() => validateTemplatePackage({ ...metadata, archive: { ...metadata.archive, bytes: extra.length, sha256: sha256(extra) } }, extra, 'standalone'), /UNDECLARED_MEMBER/);
    const tampered = members.filter(([name]) => name !== 'tooling/vendor/extra.php').map(([name, content, mode]) => [name, name === 'tooling/vendor/autoload.php' ? Buffer.from('changed') : content, mode]);
    const changed = archive(tampered);
    assert.throws(() => validateTemplatePackage({ ...metadata, archive: { ...metadata.archive, bytes: changed.length, sha256: sha256(changed) } }, changed, 'standalone'), /TOOLING_FILE_CHANGED/);
});

async function developmentFixture(t) {
    const checkout = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'peanut-development-source-'));
    t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
    const git = (...args) => {
        const result = spawnSync('git', ['-c', 'user.name=CLI fixture', '-c', 'user.email=fixture@example.invalid',
            '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', '-C', checkout, ...args], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
    };
    git('init', '--quiet');
    git('remote', 'add', 'origin', 'https://github.com/peanut-business/peanut-admin-code.git');
    fs.mkdirSync(path.join(checkout, 'scaffold'));
    const profiles = Buffer.from('{"protocol":"peanut.edition-profiles.v1"}\n');
    fs.writeFileSync(path.join(checkout, 'scaffold/edition-profiles.json'), profiles);
    const commit = (revision) => {
        const inventory = Buffer.from(JSON.stringify({ revision, files: [{ target: 'README.md', classification: 'managed', profiles: ['minimal', 'standard', 'full'] }] }) + '\n');
        fs.writeFileSync(path.join(checkout, 'scaffold/application-template-inventory.json'), inventory);
        git('add', '--', 'scaffold');
        git('commit', '--quiet', '-m', 'fixed development source ' + revision);
        return { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
            inventory_sha256: sha256(inventory), edition_profile_sha256: sha256(profiles) };
    };
    const base = commit(1), target = commit(2);
    const f = fixture(t, ({ app, release, create }) => {
        Object.assign(app.generation_source, target, { requested_ref: target.commit });
        Object.assign(app.template, { source_commit: target.commit, source_tree: target.tree, inventory_sha256: target.inventory_sha256 });
        app.edition.source_sha256 = target.edition_profile_sha256;
        Object.assign(release.release, { source_commit: target.commit, source_tree: target.tree, inventory_sha256: target.inventory_sha256 });
        create.scaffold_manifest_sha256 = sha256(Buffer.from(JSON.stringify(release, null, 4) + '\n'));
    });
    await createProject(f.options, offline);
    const manifestPath = path.join(f.options.target, '.peanut/application-manifest.json');
    const current = JSON.parse(fs.readFileSync(manifestPath));
    const useBase = (application, source) => {
        const identity = { kind: 'git', commit: source.commit, tree: source.tree };
        Object.assign(application.generation_source, source, { requested_ref: 'local:' + '1'.repeat(64), source_identity: identity });
        Object.assign(application.template, { source_commit: source.commit, source_tree: source.tree,
            inventory_sha256: source.inventory_sha256, source_identity: identity });
        application.edition.source_sha256 = source.edition_profile_sha256;
        return application;
    };
    useBase(current, base);
    fs.writeFileSync(manifestPath, JSON.stringify(current));
    return { ...f, checkout, git, commit, base, target, current, useBase, manifestPath,
        upgrade: { path: f.options.target, archive: f.options.archive, manifest: f.options.manifest, sourceCheckout: checkout } };
}

// Fixed bc9e five-field public context; native baseline/Git membership proof is separately reviewed.
async function developmentBindingFixture(t, variant = '', workflowPresent = true) {
    const f = await developmentFixture(t);
    f.current.application.profile = 'standard';
    if (!workflowPresent) delete f.current.application.workflow;
    fs.writeFileSync(f.manifestPath, JSON.stringify(f.current));
    const engine = Buffer.from(`<?php
$variant = ${JSON.stringify(variant)};
$options = [];
foreach (array_slice($argv, 2) as $arg) { [$key, $value] = explode('=', substr($arg, 2), 2); $options[$key] = $value; }
$root = $options['project-root']; $command = $argv[1];
if ($variant === 'module-error') {
    fwrite(STDERR, json_encode(['status' => 'error', 'error' => 'PLUGIN_ARTIFACT_MISMATCH: custom.newsroom']));
    exit(1);
}
if ($variant === 'tamper-after-' . $command) file_put_contents(dirname(__DIR__) . '/README.md', 'changed by native command');
file_put_contents($root . '/consumer-calls.jsonl', json_encode([$command, $options]) . "\\n", FILE_APPEND);
if ($command === 'template-plan') {
    $app = json_decode(file_get_contents($root . '/.peanut/application-manifest.json'), true);
    $metadata = json_decode(file_get_contents($options['template-package-manifest']), true);
    $base = array_intersect_key($app['generation_source'], array_flip(['commit','tree','inventory_sha256']));
    $target = array_intersect_key($metadata['source'], array_flip(['commit','tree','inventory_sha256']));
    $release = fn($source) => ['version' => '5.0.2', 'source_commit' => $source['commit'], 'source_tree' => $source['tree'], 'inventory_sha256' => $source['inventory_sha256']];
    $plan = ['protocol' => 'peanut.scaffold-upgrade-plan.v2', 'status' => 'blocked', 'actions' => [['conflict' => true]],
        'identity' => ['from' => $release($base), 'to' => $release($target),
            'source_selection' => ['source_checkout' => $options['source-checkout'] ?? null],
            'source_relation' => ['kind' => 'development_successor', 'repository' => 'peanut-business/peanut-admin-code', 'base' => $base, 'target' => $target],
            'development_source' => ['profile' => $app['application']['profile'],
                'workflow' => array_key_exists('workflow', $app['application']) ? $app['application']['workflow'] : $metadata['workflow'],
                'workflow_present' => array_key_exists('workflow', $app['application']),
                'workflow_paths_sha256' => array_key_exists('workflow', $app['application']) ? null : hash('sha256', '[]'),
                'excluded_paths_sha256' => hash('sha256', '[]')]],
        'manifest_paths' => ['to' => $options['template-manifest']]];
    if ($variant === 'ready') { $plan['status'] = 'ready'; $plan['actions'] = [['conflict' => false]]; }
    if ($variant === 'missing') unset($plan['identity']['source_relation']);
    if ($variant === 'relation') $plan['identity']['source_relation']['base']['commit'] = str_repeat('f', 40);
    if ($variant === 'checkout') $plan['identity']['source_selection']['source_checkout'] = '/wrong';
    if ($variant === 'profile') $plan['identity']['development_source']['profile'] = 'full';
    if ($variant === 'workflow') $plan['identity']['development_source']['workflow'] = 'none';
    if ($variant === 'digest') $plan['identity']['development_source']['excluded_paths_sha256'] = 'invalid';
    if ($variant === 'presence') $plan['identity']['development_source']['workflow_present'] = !array_key_exists('workflow', $app['application']);
    if ($variant === 'presence-type') $plan['identity']['development_source']['workflow_present'] = 1;
    if ($variant === 'paths') $plan['identity']['development_source']['workflow_paths_sha256'] = 'invalid';
    if ($variant === 'old-schema') { unset($plan['identity']['development_source']['workflow_present'], $plan['identity']['development_source']['workflow_paths_sha256']); }
} elseif ($command === 'resolve') {
    $plan = json_decode(file_get_contents($options['plan']), true);
    $plan['status'] = 'ready'; $plan['actions'] = [['conflict' => false]];
    if ($variant === 'resolve-presence') $plan['identity']['development_source']['workflow_present'] = !$plan['identity']['development_source']['workflow_present'];
    if ($variant === 'resolve-paths') $plan['identity']['development_source']['workflow_paths_sha256'] = str_repeat('f', 64);
} else { echo json_encode(['status' => $command === 'verify' ? 'verified' : $command]); exit(0); }
$plan['plan_sha256'] = 'sha256:' . hash('sha256', json_encode([$plan['identity'], $plan['actions']]));
$plan['plan_path'] = '.peanut/upgrades/plans/' . $plan['status'] . '.json';
if (!is_dir($root . '/.peanut/upgrades/plans')) mkdir($root . '/.peanut/upgrades/plans', 0700, true);
file_put_contents($root . '/' . $plan['plan_path'], json_encode($plan)); echo json_encode($plan);
exit($plan['status'] === 'blocked' ? 2 : 0);
`);
    const members = readTemplateArchive(fs.readFileSync(f.options.archive));
    const create = JSON.parse(members.get('template-create.json').bytes);
    const release = JSON.parse(members.get('scaffold-manifest.json').bytes);
    const row = { path: 'scripts/scaffold-upgrade', source: 'files/scripts/scaffold-upgrade', mode: 0o644,
        classification: 'managed', sha256: sha256(engine), render: false };
    create.files.push(row);
    const { source, render, ...recorded } = row;
    create.application_manifest.files.push(recorded);
    release.files.push({ ...row, template_sha256: row.sha256 });
    const encode = (value) => Buffer.from(JSON.stringify(value, null, 4) + '\n');
    const releaseBytes = encode(release);
    create.scaffold_manifest_sha256 = sha256(releaseBytes);
    const createBytes = encode(create);
    members.set('scaffold-manifest.json', { bytes: releaseBytes, mode: 0o644 });
    members.set('template-create.json', { bytes: createBytes, mode: 0o644 });
    members.set(row.source, { bytes: engine, mode: row.mode });
    const toolingFiles = [['tooling/composer.json', Buffer.from('{}')], ['tooling/composer.lock', Buffer.from('{"packages":[]}')],
        ['tooling/vendor/composer/installed.json', Buffer.from('{"dev":false,"packages":[]}')], ['tooling/vendor/autoload.php', Buffer.from('<?php return null;')]];
    const tooling = { protocol: 'peanut.scaffold-upgrade-tooling.v1', autoload: 'tooling/vendor/autoload.php',
        composer_lock_sha256: sha256(toolingFiles[1][1]), packages: [],
        files: toolingFiles.map(([name, bytes]) => ({ path: name, sha256: sha256(bytes), mode: 0o644 })) };
    for (const [name, bytes] of [...toolingFiles, ['upgrade-tooling.json', encode(tooling)]]) members.set(name, { bytes, mode: 0o644 });
    const packed = archive([...members].map(([name, member]) => [name, member.bytes, member.mode]));
    const metadata = JSON.parse(fs.readFileSync(f.options.manifest));
    Object.assign(metadata, { create_manifest_sha256: sha256(createBytes), scaffold_manifest_sha256: sha256(releaseBytes), upgrade_tooling_sha256: sha256(encode(tooling)) });
    Object.assign(metadata.archive, { bytes: packed.length, sha256: sha256(packed) });
    fs.writeFileSync(f.options.archive, packed); fs.writeFileSync(f.options.manifest, encode(metadata));
    return f;
}

test('native module failures retain the command and offending module', async (t) => {
    const f = await developmentBindingFixture(t, 'module-error');
    await assert.rejects(upgradeProject({ ...f.upgrade, plan: true, sourceCheckout: f.checkout }, offline),
        /PEANUT_UPGRADE_NATIVE_FAILED: template-plan: PLUGIN_ARTIFACT_MISMATCH: custom.newsroom/);
});

test('native development binding forwards checkout and retains proof through saved consumers', async (t) => {
    for (const workflowPresent of [true, false]) {
        const f = await developmentBindingFixture(t, '', workflowPresent);
        const before = fs.readFileSync(f.manifestPath);
        const relative = (file) => path.relative(process.cwd(), file);
        const planned = await upgradeProject({ ...f.upgrade, plan: true,
            archive: relative(f.upgrade.archive), manifest: relative(f.upgrade.manifest),
            sourceCheckout: relative(f.checkout) }, offline);
        assert.equal(planned.status, 'blocked');
        const bindingDirectory = path.join(f.options.target, '.peanut/upgrades/engine-bindings');
        const bindingFile = path.join(bindingDirectory, fs.readdirSync(bindingDirectory)[0]);
        const binding = JSON.parse(fs.readFileSync(bindingFile));
        assert.equal(binding.source_checkout, fs.realpathSync(f.checkout));
        assert.deepEqual(binding.development_source, planned.plan.identity.development_source);
        assert.equal(binding.development_source.profile, 'standard');
        assert.equal(binding.development_source.workflow, 'runtime');
        assert.equal(binding.development_source.workflow_present, workflowPresent);
        assert.equal(binding.development_source.workflow_paths_sha256, workflowPresent ? null : sha256('[]'));
        const applied = await upgradeProject({ path: f.options.target, applyPlan: path.relative(f.options.target, planned.plan_path),
            confirmPlanSha256: planned.plan.plan_sha256, preservePaths: 'README.md', replacePaths: '-' }, offline);
        assert.equal(applied.status, 'verified');
        const resolvedBinding = fs.readdirSync(bindingDirectory).map(name => JSON.parse(fs.readFileSync(path.join(bindingDirectory, name)))).find(value => value.plan_path.endsWith('/ready.json'));
        assert.deepEqual(resolvedBinding.development_source, binding.development_source);
        assert.equal(resolvedBinding.source_checkout, binding.source_checkout);
        await upgradeProject({ path: f.options.target, recoverPlan: path.relative(f.options.target, applied.plan_path) }, offline);
        const calls = fs.readFileSync(path.join(f.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        assert.deepEqual(calls.map(([command]) => command), ['template-plan', 'resolve', 'apply', 'verify', 'recover']);
        assert.equal(calls[0][1]['source-checkout'], f.checkout);
        assert.deepEqual(fs.readFileSync(f.manifestPath), before);
        for (const [key, value] of [['profile', 'full'], ['workflow', 'full'], ['workflow_present', !workflowPresent],
            ['workflow_paths_sha256', 'e'.repeat(64)], ['excluded_paths_sha256', 'e'.repeat(64)]]) {
            const changed = structuredClone(binding); changed.development_source[key] = value;
            fs.writeFileSync(bindingFile, JSON.stringify(changed));
            for (const action of ['applyPlan', 'recoverPlan']) {
                await assert.rejects(upgradeProject({ path: f.options.target, [action]: planned.plan_path }, offline), /PLAN_DEVELOPMENT_SOURCE_MISMATCH/);
            }
        }
        assert.equal(fs.readFileSync(path.join(f.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').length, 5);
    }
});

test('verify-only reuses exact saved native plan without another apply or recover', async (t) => {
    const f = await developmentBindingFixture(t, 'ready');
    const planned = await upgradeProject({ ...f.upgrade, plan: true }, offline);
    assert.equal(planned.status, 'ready');
    const inspected=inspectSavedNativePlan(f.options.target, planned.plan_path);
    assert.equal(inspected.plan_file_sha256,sha256(fs.readFileSync(planned.plan_path)));
    assert.equal(inspected.apply_authorized,false);
    const metadata=JSON.parse(fs.readFileSync(f.options.manifest));
    const engine=path.join(f.options.target,'.peanut/upgrades/template-packages',metadata.archive.sha256,'files/scripts/scaffold-upgrade');
    const original=fs.readFileSync(engine);
    fs.writeFileSync(engine,Buffer.concat([original,Buffer.from('\n// tamper')]));
    assert.throws(()=>inspectSavedNativePlan(f.options.target,planned.plan_path),/ENGINE_CONTENT_MISMATCH/);
    fs.writeFileSync(engine,original);
    const result = await upgradeProject({ path: f.options.target, verifyPlan: planned.plan_path }, offline);
    assert.equal(result.status, 'verified');
    const calls = fs.readFileSync(path.join(f.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.map(([command]) => command), ['template-plan', 'verify']);
    const bin = fileURLToPath(new URL('../bin/peanut.js', import.meta.url));
    const rejected = spawnSync(process.execPath, [bin, 'upgrade', '--verify-plan', planned.plan_path, '--apply-plan', planned.plan_path], { encoding: 'utf8' });
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /ARGUMENTS_INVALID/);
});

test('resolve-only seals the original conflict decisions without apply or recovery',async(t)=>{
 const f=await developmentBindingFixture(t);
 const planned=await upgradeProject({...f.upgrade,plan:true},offline);
 assert.equal(planned.status,'blocked');
 const manifest=fs.readFileSync(f.manifestPath);
 const resolved=await upgradeProject({path:f.options.target,resolvePlan:planned.plan_path,confirmPlanSha256:planned.plan.plan_sha256,preservePaths:'README.md',replacePaths:'-'},offline);
 assert.equal(resolved.status,'ready');
 const checked=inspectSavedNativePlan(f.options.target,resolved.plan_path);
 assert.equal(checked.apply_authorized,false);
 assert.deepEqual(fs.readFileSync(f.manifestPath),manifest);
 const calls=fs.readFileSync(path.join(f.options.target,'consumer-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert.deepEqual(calls.map(([c])=>c),['template-plan','resolve']);
 const bin=fileURLToPath(new URL('../bin/peanut.js',import.meta.url));
 const invalid=spawnSync(process.execPath,[bin,'upgrade','--resolve-plan',planned.plan_path,'--apply-plan',resolved.plan_path],{encoding:'utf8'});
 assert.equal(invalid.status,2);
});
test('native development binding rejects missing or mismatched native proof before saving', async (t) => {
    for (const workflowPresent of [true, false]) {
        for (const variant of ['missing', 'relation', 'checkout', 'profile', 'workflow', 'digest', 'presence', 'presence-type', 'paths', 'old-schema']) {
            const f = await developmentBindingFixture(t, variant, workflowPresent);
            await assert.rejects(upgradeProject({ ...f.upgrade, plan: true }, offline), /PLAN_DEVELOPMENT_SOURCE_MISMATCH/);
            assert.equal(fs.existsSync(path.join(f.options.target, '.peanut/upgrades/engine-bindings')), false);
        }
        for (const variant of ['resolve-presence', 'resolve-paths']) {
            const f = await developmentBindingFixture(t, variant, workflowPresent);
            const planned = await upgradeProject({ ...f.upgrade, plan: true }, offline);
            await assert.rejects(upgradeProject({ path: f.options.target, applyPlan: planned.plan_path,
                confirmPlanSha256: planned.plan.plan_sha256, preservePaths: 'README.md', replacePaths: '-' }, offline), /PLAN_DEVELOPMENT_SOURCE_MISMATCH/);
            const calls = fs.readFileSync(path.join(f.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
            assert.deepEqual(calls.map(([command]) => command), ['template-plan', 'resolve']);
        }
    }
});

test('development successor requires explicit fixed ancestry and checks remain read-only', async (t) => {
    const f = await developmentFixture(t);
    const before = fs.readFileSync(f.manifestPath);
    const result = await upgradeProject({ ...f.upgrade, check: true }, offline);
    assert.equal(result.status, 'available');
    assert.equal(result.source_relation.kind, 'development_successor');
    assert.equal(result.source_relation.base.commit, f.base.commit);
    assert.equal(result.source_relation.target.commit, f.target.commit);
    const retainedIdentity = structuredClone(f.current);
    retainedIdentity.application.profile = 'standard';
    delete retainedIdentity.application.workflow;
    const retained = await discoverUpgrade(retainedIdentity, f.upgrade, offline);
    assert.equal(retained.status, 'available');
    assert.equal(retained.source_relation.application_profile, 'standard');
    assert.equal(retained.source_relation.template_profile, 'full');
    assert.equal(retainedIdentity.application.profile, 'standard');
    assert.equal(Object.hasOwn(retainedIdentity.application, 'workflow'), false);
    const local = structuredClone(f.current);
    const localIdentity = { kind: 'local', snapshot_sha256: '1'.repeat(64) };
    local.generation_source.source_identity = local.template.source_identity = localIdentity;
    for (const key of ['commit', 'tree', 'repository']) delete local.generation_source[key];
    delete local.template.source_commit;
    delete local.template.source_tree;
    const localResult = await discoverUpgrade(local, f.upgrade, offline);
    assert.equal(localResult.status, 'available');
    assert.equal(localResult.source_relation.kind, 'local_snapshot');
    assert.deepEqual(localResult.source_relation.base, localIdentity);
    assert.deepEqual(localResult.source_relation.target, { kind: 'git', commit: f.target.commit, tree: f.target.tree });
    assert.equal(Object.hasOwn(localResult.source_relation.base, 'commit'), false);
    const changedLocal = structuredClone(local);
    changedLocal.template.source_identity = { kind: 'local', snapshot_sha256: '2'.repeat(64) };
    assert.equal((await discoverUpgrade(changedLocal, f.upgrade, offline)).status, 'source_identity_unknown');
    f.git('remote', 'set-url', 'origin', 'https://example.invalid/foreign.git');
    assert.equal((await discoverUpgrade(local, f.upgrade, offline)).status, 'source_identity_unknown');
    f.git('remote', 'set-url', 'origin', 'https://github.com/peanut-business/peanut-admin-code.git');
    const { sourceCheckout, ...withoutProof } = f.upgrade;
    const missing = await upgradeProject({ ...withoutProof, check: true }, offline);
    assert.equal(missing.status, 'source_identity_unknown');
    assert.equal(missing.source_relation.reason, 'development_source_checkout_required');
    assert.deepEqual(fs.readFileSync(f.manifestPath), before);
    assert.equal(fs.existsSync(path.join(f.options.target, '.peanut/upgrades')), false);
});

test('development successor rejects unknown identity, foreign origin and non-ancestor history', async (t) => {
    const f = await developmentFixture(t);
    const check = (application = f.current) => discoverUpgrade(application, f.upgrade, offline);
    for (const change of [
        (app) => { app.template.source_commit = 'e'.repeat(40); },
        (app) => { app.application.profile = 'unsupported-profile'; },
        (app) => { app.generation_source.tree = app.template.source_tree = 'f'.repeat(40); },
        (app) => { app.generation_source.inventory_sha256 = app.template.inventory_sha256 = 'f'.repeat(64); },
    ]) {
        const application = structuredClone(f.current); change(application);
        assert.equal((await check(application)).status, 'source_identity_unknown');
    }
    f.git('remote', 'set-url', 'origin', 'https://example.invalid/foreign.git');
    assert.equal((await check()).status, 'source_identity_unknown');
    f.git('remote', 'set-url', 'origin', 'https://github.com/peanut-business/peanut-admin-code.git');
    const newer = f.commit(3);
    assert.equal((await check(f.useBase(structuredClone(f.current), newer))).status, 'source_ahead');
    f.git('checkout', '--quiet', '--detach', f.base.commit);
    const sibling = f.commit(4);
    assert.equal((await check(f.useBase(structuredClone(f.current), sibling))).status, 'source_diverged');
    fs.writeFileSync(path.join(f.checkout, '.git/info/grafts'), f.target.commit + '\n');
    assert.equal((await check()).source_relation.reason, 'development_repository_invalid');
    fs.unlinkSync(path.join(f.checkout, '.git/info/grafts'));
    const customGraft = path.join(f.checkout, 'injected-graft');
    fs.writeFileSync(customGraft, f.target.commit + ' ' + sibling.commit + '\n');
    const previousGraft = process.env.GIT_GRAFT_FILE;
    process.env.GIT_GRAFT_FILE = customGraft;
    try {
        assert.equal((await check(f.useBase(structuredClone(f.current), sibling))).status, 'source_diverged');
    } finally {
        if (previousGraft === undefined) delete process.env.GIT_GRAFT_FILE;
        else process.env.GIT_GRAFT_FILE = previousGraft;
    }
    assert.equal(fs.existsSync(path.join(f.options.target, '.peanut/upgrades')), false);
});

test('development successor does not admit equal-version official source changes or mixed arguments', async (t) => {
    const f = await developmentFixture(t);
    const official = structuredClone(f.current);
    Object.assign(official.generation_source, { channel: 'stable', requested_ref: 'v5.0.2', release_version: '5.0.2' });
    assert.equal((await discoverUpgrade(official, f.upgrade, offline)).status, 'source_identity_mismatch');
    await assert.rejects(discoverUpgrade(f.current, { ref: 'v5.0.2', sourceCheckout: f.checkout }, offline), /DEVELOPMENT_SOURCE_ARGUMENTS_INVALID/);
    const bin = fileURLToPath(new URL('../bin/peanut.js', import.meta.url));
    for (const args of [['--source-checkout', f.checkout], ['--apply-plan', 'x', '--source-checkout', f.checkout]]) {
        const result = spawnSync(process.execPath, [bin, 'upgrade', ...args], { encoding: 'utf8' });
        assert.equal(result.status, 2);
        assert.match(result.stderr, /ARGUMENTS_INVALID/);
    }
});

test('saved plans reject outside state and parser rejects mixed selections and retired prepare', async (t) => {
    const f = await appFixture(t);
    await assert.rejects(upgradeProject({ path: f.options.target, recoverPlan: '../outside.json' }), /PLAN_OUTSIDE_STATE/);
    const bin = fileURLToPath(new URL('../bin/peanut.js', import.meta.url));
    for (const args of [['--prepare-engine'], ['--archive'], ['--plan', '--check'], ['--apply-plan', 'x', '--archive', '/x']]) {
        const result = spawnSync(process.execPath, [bin, 'upgrade', ...args], { encoding: 'utf8' });
        assert.equal(result.status, 2);
        assert.match(result.stderr, /ARGUMENTS_INVALID/);
    }
});

test('upgrade --yes runs plan, apply and verify automatically only when ready and confirmed', async (t) => {
    const blocked = await developmentBindingFixture(t);
    const blockedResult = await upgradeProject({ ...blocked.upgrade, yes: true }, offline);
    assert.equal(blockedResult.status, 'blocked');
    assert.deepEqual(
        fs.readFileSync(path.join(blocked.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).map(([c]) => c),
        ['template-plan'],
    );

    const major = await developmentBindingFixture(t, 'ready');
    const majorManifest = JSON.parse(fs.readFileSync(major.manifestPath, 'utf8'));
    majorManifest.template.version = '4.0.0';
    fs.writeFileSync(major.manifestPath, JSON.stringify(majorManifest));
    const majorPending = await upgradeProject({ ...major.upgrade, yes: true }, offline);
    assert.equal(majorPending.status, 'confirmation_required');
    assert.equal(majorPending.risk, 'major_version_change');
    assert.deepEqual(
        fs.readFileSync(path.join(major.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).map(([c]) => c),
        ['template-plan'],
    );

    const majorConfirmed = await upgradeProject({ ...major.upgrade, yes: true, confirmMajorUpgrade: true }, offline);
    assert.equal(majorConfirmed.status, 'verified');
    assert.deepEqual(
        fs.readFileSync(path.join(major.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).map(([c]) => c),
        ['template-plan', 'template-plan', 'apply', 'verify'],
    );

    const ready = await developmentBindingFixture(t, 'ready');
    const bin = fileURLToPath(new URL('../bin/peanut.js', import.meta.url));
    const cliReady = spawnSync(process.execPath, [bin, 'upgrade', '--path', ready.options.target, '--archive', ready.upgrade.archive, '--manifest', ready.upgrade.manifest, '--source-checkout', ready.checkout, '--yes'], { encoding: 'utf8' });
    assert.equal(cliReady.status, 0, cliReady.stderr);
    assert.equal(JSON.parse(cliReady.stdout).status, 'verified');
    assert.deepEqual(
        fs.readFileSync(path.join(ready.options.target, 'consumer-calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).map(([c]) => c),
        ['template-plan', 'apply', 'verify'],
    );

    for (const args of [['--yes', '--plan'], ['--yes', '--check'], ['--yes=1']]) {
        const result = spawnSync(process.execPath, [bin, 'upgrade', ...args], { encoding: 'utf8' });
        assert.equal(result.status, 2);
        assert.match(result.stderr, /ARGUMENTS_INVALID/);
    }
});


test('native journal keeps an unverified legacy apply isolated from later batches', t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const ledger = path.join(root, '.peanut/upgrades/ledger.ndjson');
    fs.mkdirSync(path.dirname(ledger), {recursive: true});
    const append = row => fs.appendFileSync(ledger, JSON.stringify(row) + '\n');
    append({candidate:'old', operation:'apply', status:'applied'});
    append({candidate:'new', operation:'verify', status:'verified'});
    append({candidate:'old', execution_id:'other', operation:'verify', status:'verified'});
    append({candidate:'old', operation:'preflight', status:'ready'});
    assert.equal(hasUnsettledExecution(root), true);
    append({candidate:'old', operation:'recover', status:'recovered'});
    assert.equal(hasUnsettledExecution(root), false);
    fs.appendFileSync(ledger, '{');
    assert.throws(() => hasUnsettledExecution(root), /JOURNAL_INCOMPLETE/);
});

test('native journal hint never restarts a started plan and never claims live source verified',()=>{
 const sha='a'.repeat(64),identity='b'.repeat(64),plan={candidate:'scaffold-'+sha.slice(0,24),plan_sha256:'sha256:'+sha};
 const e=(operation,status)=>({schema_version:2,candidate:plan.candidate,plan_sha256:plan.plan_sha256,identity_sha256:identity,operation,status});
 const ready=e('preflight','ready'),started=e('apply','started'),applied=e('apply','applied'),verified=e('verify','verified');
 assert.equal(nativeJournalHint(plan,[]).next,'freeze_and_reconcile');
 assert.equal(nativeJournalHint(plan,[ready]).next,'recheck_original_admission');
 assert.equal(nativeJournalHint(plan,[ready,started]).next,'freeze_and_reconcile');
 const done=nativeJournalHint(plan,[ready,started,applied,verified]);
 assert.equal(done.next,'verify_original_plan');assert.equal(done.source_verified,false);assert.equal(done.apply_authorized,false);
 assert.equal(nativeJournalHint(plan,[ready,started,ready]).next,'freeze_and_reconcile');
 assert.equal(nativeJournalHint(plan,[ready,started,e('recover','recovered')]).next,'verify_recovery_evidence');
 assert.throws(()=>nativeJournalHint(plan,[ready,{...started,plan_sha256:'sha256:'+'c'.repeat(64)}]),/JOURNAL_IDENTITY_MISMATCH/);
});

test('execution journal separates two authorizations of the same content and freezes legacy lookup',()=>{
 const sha='a'.repeat(64),plan={candidate:'scaffold-'+sha.slice(0,24),plan_sha256:'sha256:'+sha};
 const a='exec_'+'1'.repeat(32),b='exec_'+'2'.repeat(32);
 const e=(id,operation,status)=>({schema_version:2,candidate:plan.candidate,plan_sha256:plan.plan_sha256,identity_sha256:'b'.repeat(64),execution_id:id,operation,status});
 const history=[e(a,'authorize','ready'),e(a,'apply','started'),e(a,'apply','applied'),e(a,'verify','verified'),e(a,'recover','recovered'),e(b,'authorize','ready')];
 assert.equal(nativeJournalHint({...plan,execution_id:a},history).journal_state,'recovered');
 assert.equal(nativeJournalHint({...plan,execution_id:b},history).journal_state,'not_started');
 assert.equal(nativeJournalHint(plan,history).next,'freeze_and_reconcile');
 assert.equal(nativeJournalHint({...plan,execution_id:b},[...history,e(b,'apply','started')]).journal_state,'started');
 assert.equal(nativeJournalHint({...plan,execution_id:b},[...history,e(b,'authorize','ready')]).next,'freeze_and_reconcile');
 assert.throws(()=>nativeJournalHint({...plan,execution_id:b+'\n'},history),/EXECUTION_PLAN_INVALID/);
 assert.throws(()=>nativeJournalHint({...plan,execution_id:b},[...history,e('../bad','authorize','ready')]),/JOURNAL_IDENTITY_MISMATCH/);
});

test('explicit authorization binds a separate snapshot using the pinned published engine',async t=>{
 const engine=Buffer.from(`<?php
$o=[];foreach(array_slice($argv,2) as $arg){[$k,$v]=explode('=',substr($arg,2),2);$o[$k]=$v;}
$command=$argv[1];
if($command==='capabilities'){echo json_encode(['protocol'=>'peanut.scaffold-upgrade-capabilities.v1','execution_batches'=>true,'execution_inspection'=>true]);exit(0);}
if($command==='inspect-admission'){
 $plan=json_decode(file_get_contents($o['plan']),true);
 echo json_encode(['candidate'=>$plan['candidate'],'status'=>'settled']);exit(0);
}
$root=$o['project-root'];
file_put_contents($root.'/consumer-calls.jsonl',json_encode([$command,$o])."\\n",FILE_APPEND);
if($command==='template-plan'){
 $m=json_decode(file_get_contents($o['template-package-manifest']),true);
 $plan=['protocol'=>'peanut.scaffold-upgrade-plan.v2','status'=>'ready','identity'=>['to'=>['version'=>$m['version'],'source_commit'=>$m['source']['commit'],'source_tree'=>$m['source']['tree'],'inventory_sha256'=>$m['source']['inventory_sha256']]],'actions'=>[],'manifest_paths'=>['to'=>$o['template-manifest']]];
 $plan['plan_sha256']='sha256:'.hash('sha256',json_encode([$plan['identity'],$plan['actions']]));$plan['candidate']='scaffold-'.substr($plan['plan_sha256'],7,24);
}elseif($command==='authorize'){
 $plan=json_decode(file_get_contents($o['plan']),true);
 $plan['execution_id']=$o['execution-id'];
}elseif($command==='apply' && !isset(json_decode(file_get_contents($o['plan']),true)['execution_id'])){
 fwrite(STDERR,json_encode(['status'=>'error','error'=>'SCAFFOLD_EXECUTION_REPLAY: /private/example']));exit(1);
}else{echo json_encode(['status'=>$command==='verify'?'verified':$command]);exit(0);}
$plan['plan_path']='.peanut/upgrades/plans/'.$plan['candidate'].(isset($plan['execution_id'])?'-'.$plan['execution_id']:'').'.json';
if(!is_dir($root.'/.peanut/upgrades/plans'))mkdir($root.'/.peanut/upgrades/plans',0700,true);
file_put_contents($root.'/'.$plan['plan_path'],json_encode($plan));echo json_encode($plan);
`);
 const f=officialFixture(t,{engine});await createProject(f.options,f.fetcher);
 const root=f.options.target,manifest=path.join(root,'.peanut/application-manifest.json');
 const app=JSON.parse(fs.readFileSync(manifest));app.template.version='5.0.1';fs.writeFileSync(manifest,JSON.stringify(app));
 const planned=await upgradeProject({path:root,ref:'v5.0.2',plan:true},f.fetcher);
 assert.equal(supportsExecutionBatches(root,planned.plan_path),true);
 assert.equal(inspectExecution(root,planned.plan_path,'php'),'settled');
 const before=fs.readFileSync(planned.plan_path),executionId='exec_'+'a'.repeat(32),opts={path:root,authorizePlan:planned.plan_path,executionId,confirmPlanSha256:planned.plan.plan_sha256};
 const stateDir=path.join(root,'.peanut/upgrades'),ledger=path.join(stateDir,'ledger.ndjson');
 for(const name of ['product.lock','project.lock'])fs.writeFileSync(path.join(stateDir,name),'',{mode:0o600});
 const event={schema_version:2,candidate:planned.plan.candidate,plan_sha256:planned.plan.plan_sha256,identity_sha256:'a'.repeat(64),operation:'preflight',status:'ready'};
 const content=JSON.stringify(event)+'\n';fs.writeFileSync(ledger,content);
 const proof=()=>inspectUnstartedExecution(root,planned.plan_path,executionId,'php');
 assert.deepEqual(proof(),{journal_sha256:sha256(content),execution_artifacts_absent:true});
 const artifact=path.join(stateDir,'plans',planned.plan.candidate+'-'+executionId+'.json');
 fs.writeFileSync(artifact,'{}');assert.throws(proof,/JOURNAL_UNVERIFIED/);fs.unlinkSync(artifact);
 fs.appendFileSync(ledger,JSON.stringify({...event,execution_id:executionId,operation:'authorize'})+'\n');assert.throws(proof,/JOURNAL_UNVERIFIED/);fs.writeFileSync(ledger,content);
 fs.appendFileSync(ledger,'incomplete');assert.throws(proof,/JOURNAL_UNVERIFIED/);fs.writeFileSync(ledger,content);
 assert.deepEqual(fs.readFileSync(planned.plan_path),before);assert.equal(fs.readFileSync(ledger,'utf8'),content);
 await assert.rejects(upgradeProject({...opts,executionId:executionId+'\n'},offline),/ARGUMENTS_INVALID/);
 await assert.rejects(upgradeProject({...opts,confirmPlanSha256:'sha256:'+'f'.repeat(64)},offline),/EXECUTION_ADMISSION_INVALID/);
 const authorized=await upgradeProject(opts,offline);
 assert.throws(proof,/JOURNAL_UNVERIFIED/);
 assert.equal(authorized.status,'authorized');assert.equal(authorized.execution_id,executionId);assert.notEqual(authorized.plan_path,planned.plan_path);
 assert.deepEqual(fs.readFileSync(planned.plan_path),before);assert.equal(inspectSavedNativePlan(root,authorized.plan_path).plan_sha256,planned.plan.plan_sha256.slice(7));
 assert.deepEqual(fs.readFileSync(path.join(root,'consumer-calls.jsonl'),'utf8').trim().split('\n').map(JSON.parse).map(([c])=>c),['template-plan','authorize']);
 await assert.rejects(upgradeProject({...opts,authorizePlan:authorized.plan_path},offline),/EXECUTION_ADMISSION_INVALID/);
 assert.throws(()=>native(root,'peanut',['upgrade','--apply-plan',planned.plan_path]),error=>{
   assert.match(error.message,/SCAFFOLD_EXECUTION_REPLAY.*重新预演/);
   assert.doesNotMatch(error.message,/private/);
   return valid('task_ack',{task_id:'task_1',outcome:'dev_failed',result:{stage:1,error:error.message}});
 });
 assert.equal(native(root,'peanut',['upgrade','--apply-plan',authorized.plan_path]).status,'verified');
});
