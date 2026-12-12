import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archive, fixture, officialFixture } from './helpers/template-fixture.js';
import { createProject } from '../lib/create-project.js';
import { readTemplateArchive } from '../lib/template-package.js';

test('Module lock is frozen independently of application branding', async (t) => {
    for (const mutable of [false, true]) {
        const { root, options } = fixture(t, ({ create, release, app, files, payload }) => {
            const bytes = Buffer.from('{"schema_version":1,"modules":[]}\n');
            payload.set('modules.lock', bytes);
            const entry = { path: 'modules.lock', source: 'files/modules.lock', mode: 0o644,
                classification: 'generated-managed', sha256: sha256(bytes), render: mutable };
            files.push(entry);
            const { source, render, ...recorded } = entry;
            app.files.push(recorded);
            release.files.push({ ...entry, template_sha256: entry.sha256 });
            create.scaffold_manifest_sha256 = sha256(Buffer.from(JSON.stringify(release, null, 4) + '\n'));
        });
        if (mutable) {
            await assert.rejects(createProject(options), /MODULE_IDENTITY_MUTABLE/);
            assert.equal(fs.existsSync(options.target), false);
        } else {
            await createProject(options);
            assert.deepEqual(JSON.parse(fs.readFileSync(path.join(options.target, 'modules.lock'))), { schema_version: 1, modules: [] });
        }
    }
});
import { sha256 } from '../lib/protocol.js';

test('archive creation accepts absent and strictly empty targets with native-compatible baselines', async (t) => {
    for (const empty of [false, true]) {
        const { options } = fixture(t);
        if (empty) fs.mkdirSync(options.target);
        const result = await createProject(options, () => { throw new Error('must not access network'); });
        assert.equal(result.application.version, '0.1.0');
        assert.equal(result.source.channel, 'development');
        const baseline = path.join(options.target, '.peanut/scaffold-baseline/5.0.2/files/scripts/run');
        assert.equal(fs.statSync(baseline).mode & 0o777, 0o644);
        assert.equal(fs.statSync(path.join(options.target, 'scripts/run')).mode & 0o777, 0o755);
        const app = JSON.parse(fs.readFileSync(path.join(options.target, '.peanut/application-manifest.json')));
        assert.equal(app.files.find((file) => file.path === 'scripts/run').baseline_mode, 0o755);
        assert.equal(fs.readFileSync(path.join(options.target, 'README.md'), 'utf8'), '# 业务系统\n');
        const catalog = JSON.parse(fs.readFileSync(path.join(options.target, 'server/generated/api-catalog.json')));
        assert.equal(catalog.inputs[0].sha256, sha256(fs.readFileSync(path.join(options.target, 'server/composer.json'))));
    }
});

test('workbench demo changes only the app-owned PHP configuration in current and older templates', async (t) => {
    const managedPath = 'server/config/peanut.php';
    const localPath = 'server/config/local/peanut.php';
    const defaultConfig = Buffer.from("<?php return ['demo' => ['preset' => 'none']];\n");
    for (const overridePath of ['server/config/peanut.local.php', localPath, managedPath]) {
        const { options } = fixture(t, ({ create, release, app, files, payload }) => {
            const override = files.find((file) => file.path === managedPath);
            const recorded = app.files.find((file) => file.path === managedPath);
            Object.assign(override, { path: overridePath, source: 'defaults/' + overridePath, sha256: sha256(defaultConfig) });
            Object.assign(recorded, { path: overridePath, sha256: override.sha256 });
            payload.set(overridePath, defaultConfig);
            if (overridePath !== managedPath) {
                payload.set(managedPath, defaultConfig);
                const entry = { path: managedPath, mode: 0o644, classification: 'managed', sha256: sha256(defaultConfig) };
                const source = { ...entry, source: 'files/' + managedPath, render: false };
                app.files.push(entry);
                files.push(source);
                release.files.push({ ...source, template_sha256: entry.sha256 });
                create.scaffold_manifest_sha256 = sha256(Buffer.from(JSON.stringify(release, null, 4) + '\n'));
            }
        });
        await createProject({ ...options, demo: 'workbench' });
        assert.match(fs.readFileSync(path.join(options.target, overridePath), 'utf8'), /'preset' => 'workbench'/);
        if (overridePath !== managedPath) {
            assert.deepEqual(fs.readFileSync(path.join(options.target, managedPath)), defaultConfig);
        }
    }
});

test('new storage templates create a runtime public link without tracking it in the baseline', async (t) => {
    const { options } = fixture(t, ({ create, release, app, files, payload }) => {
        create.directories.push('server/storage/public', 'server/storage/private');
        const name = 'server/docker/scripts/migrate-storage-layout.py';
        const bytes = Buffer.from('raise RuntimeError("template code must not execute during extraction")\n');
        payload.set(name, bytes);
        const entry = { path: name, source: 'files/' + name, mode: 0o755,
            classification: 'managed', sha256: sha256(bytes), render: false };
        files.push(entry);
        const { source, render, ...recorded } = entry;
        app.files.push(recorded);
        release.files.push({ ...entry, template_sha256: entry.sha256 });
        create.scaffold_manifest_sha256 = sha256(Buffer.from(JSON.stringify(release, null, 4) + '\n'));
    });
    await createProject(options, () => { throw new Error('must not access network'); });
    const entry = path.join(options.target, 'server/public/storage');
    assert.equal(fs.lstatSync(entry).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(entry), '../storage/public');
    assert.equal(fs.realpathSync(entry), path.join(options.target, 'server/storage/public'));
    assert.equal(fs.statSync(path.join(options.target, 'server/storage/private')).isDirectory(), true);
    const app = JSON.parse(fs.readFileSync(path.join(options.target, '.peanut/application-manifest.json')));
    assert.equal(app.files.some((file) => file.path === 'server/public/storage'), false);
    assert.equal(fs.existsSync(path.join(options.target, '.peanut/scaffold-baseline/5.0.2/files/server/public/storage')), false);
});

test('legacy storage directories remain compatible with fixed older templates', async (t) => {
    const { options } = fixture(t, ({ create }) => {
        create.directories.push('server/public/storage', 'server/private/storage');
    });
    await createProject(options, () => { throw new Error('must not access network'); });
    for (const directory of ['server/public/storage', 'server/private/storage']) {
        assert.equal(fs.lstatSync(path.join(options.target, directory)).isDirectory(), true);
    }
});

test('runtime directory declarations cannot widen the canonical storage roots', async (t) => {
    for (const directory of ['server/storage', 'server/storage/archive', 'server/storage/public/nested', 'server/storage/private/nested']) {
        const { options } = fixture(t, ({ create }) => { create.directories.push(directory); });
        await assert.rejects(createProject(options), /PEANUT_TEMPLATE_DIRECTORY_INVALID/);
        assert.equal(fs.existsSync(options.target), false);
    }
});

test('nonempty, hidden Git, symlink and wrong-digest inputs preserve targets', async (t) => {
    for (const kind of ['hidden', 'git', 'symlink', 'digest']) {
        const { root, options } = fixture(t);
        fs.mkdirSync(options.target);
        if (kind === 'hidden' || kind === 'git') fs.writeFileSync(path.join(options.target, kind === 'git' ? '.git' : '.keep'), 'preserve');
        if (kind === 'symlink') { fs.rmdirSync(options.target); fs.symlinkSync(root, options.target); }
        if (kind === 'digest') fs.appendFileSync(options.archive, 'corrupt');
        await assert.rejects(createProject(options));
        assert.equal(fs.readdirSync(root).some((name) => name.includes('.peanut-create-')), false);
        assert.equal(fs.existsSync(options.target), true);
    }
});

test('safe archive reader rejects links, traversal, duplicates and file-parent conflicts', () => {
    for (const entries of [
        [['../escape', Buffer.from('x')]], [['link', Buffer.alloc(0), 0o644, '2']],
        [['same', Buffer.alloc(0)], ['same', Buffer.alloc(0)]],
        [['Case', Buffer.alloc(0)], ['case', Buffer.alloc(0)]],
        [['parent', Buffer.alloc(0)], ['parent/child', Buffer.alloc(0)]],
    ]) assert.throws(() => readTemplateArchive(archive(entries)));
});

test('self-consistent package with false source identity is rejected before staging', async (t) => {
    const { root, options } = fixture(t, ({ app }) => { app.template.source_tree = 'e'.repeat(40); });
    await assert.rejects(createProject(options), /SOURCE_IDENTITY_INVALID/);
    assert.equal(fs.existsSync(options.target), false);
    assert.equal(fs.readdirSync(root).some((name) => name.includes('.peanut-create-')), false);
});

test('official stable creation uses exact Edition attachments and records the published source', async (t) => {
    const f = officialFixture(t);
    const result = await createProject(f.options, f.fetcher);
    assert.equal(result.source.channel, 'stable');
    assert.equal(result.source.release_version, '5.0.2');
    assert.equal(result.source.requested_ref, 'v5.0.2');
    assert.equal(result.package.source, 'official');
    const prefix = 'https://github.com/peanut-business/peanut-admin-code/releases/download/v5.0.2/';
    for (const name of ['RELEASE_MANIFEST.json', 'RELEASE_CANDIDATE_LOCK.json',
        'peanut-scaffold-standalone.json', 'peanut-scaffold-standalone.tgz']) {
        assert.equal(f.calls.filter((url) => url === prefix + name).length, 1);
    }
    assert.equal(f.calls.length, 5);
});
