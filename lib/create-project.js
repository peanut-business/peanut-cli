import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { compareSemver, existingFileWithin, readJsonObject, resolveLocalInputPath, sourceIdentityOf, validateSemver } from './protocol.js';
import { OFFICIAL_REPOSITORY, RELEASE_API, githubJson, assetUrl, validatePublishedTemplate, officialReleaseVersion, listOfficialReleases } from './release-source.js';
import { materializeTemplate, validateTemplatePackage } from './template-package.js';
import { planCreateModules, standardModuleRelease } from './module-selection.js';
import { composeCreate } from './module-composition.js';

const fail = (code) => { throw new Error(`PEANUT_CREATE_${code}`); };
const MAX_DOWNLOAD = 128 * 1024 * 1024;

function safePath(input, label, leafMayBeMissing = false) {
    if (typeof input !== 'string' || input === '' || input.includes('\0')) fail(`PATH_INVALID: ${label}`);
    const absolute = resolveLocalInputPath(input);
    if (path.normalize(absolute) !== absolute) fail(`ABSOLUTE_PATH_REQUIRED: ${label} must be normalized`);
    let cursor = path.parse(absolute).root;
    const parts = absolute.slice(cursor.length).split(path.sep).filter(Boolean);
    for (const [index, part] of parts.entries()) {
        cursor = path.join(cursor, part);
        const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
        if (!stat && leafMayBeMissing && index === parts.length - 1) return absolute;
        if (!stat || stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
            fail(`PATH_INVALID: ${label} ${JSON.stringify(absolute)}`);
        }
    }
    return absolute;
}

function targetPath(input) {
    const target = safePath(input, 'target', true);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || fs.readdirSync(target).length !== 0)) fail('TARGET_NOT_EMPTY');
    return target;
}

async function download(url, fetcher) {
    const response = await fetcher(url, { headers: { Accept: 'application/octet-stream', 'User-Agent': 'Peanut-CLI' }, signal: AbortSignal.timeout(120000) });
    if (!response.ok) fail(`DOWNLOAD_FAILED: HTTP ${response.status}`);
    if (Number(response.headers?.get('content-length')) > MAX_DOWNLOAD) fail('DOWNLOAD_TOO_LARGE');
    const chunks = [];
    let size = 0;
    if (response.body?.getReader) {
        const reader = response.body.getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                size += value.length;
                if (size > MAX_DOWNLOAD) fail('DOWNLOAD_TOO_LARGE');
                chunks.push(Buffer.from(value));
            }
        } finally { await reader.cancel(); }
        return Buffer.concat(chunks);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_DOWNLOAD) fail('DOWNLOAD_TOO_LARGE');
    return bytes;
}

async function officialPackage(options, fetcher) {
    const channel = options.channel ?? 'stable';
    if (!['stable', 'prerelease'].includes(channel)) fail('CHANNEL_INVALID');
    let release;
    if (options.ref) {
        const version = validateSemver(options.ref.replace(/^v/, ''));
        release = await githubJson(`${RELEASE_API}/tags/${encodeURIComponent('v' + version)}`, fetcher);
        if (release?.tag_name !== 'v' + version) fail('RELEASE_IDENTITY_INVALID');
    } else if (channel === 'stable') release = await githubJson(`${RELEASE_API}/latest`, fetcher);
    else {
        const releases = await listOfficialReleases(fetcher);
        release = releases.filter((item) => {
            const version = officialReleaseVersion(item);
            return version !== null && !item.draft && item.prerelease && version.includes('-');
        }).sort((a, b) => compareSemver(officialReleaseVersion(b), officialReleaseVersion(a)))[0];
    }
    if (!release || release.draft || !Array.isArray(release.assets) || !release.tag_name?.startsWith('v')) fail('RELEASE_NOT_PUBLISHED');
    const version = validateSemver(release.tag_name.slice(1));
    if ((channel === 'stable' && (release.prerelease || version.includes('-')))
        || (channel === 'prerelease' && (!release.prerelease || !version.includes('-')))) fail('CHANNEL_MISMATCH');
    const releaseManifest = await download(assetUrl(release, 'RELEASE_MANIFEST.json'), fetcher);
    const lock = await download(assetUrl(release, 'RELEASE_CANDIDATE_LOCK.json'), fetcher);
    const manifestBytes = await download(assetUrl(release, `peanut-scaffold-${options.edition}.json`), fetcher);
    const archive = await download(assetUrl(release, `peanut-scaffold-${options.edition}.tgz`), fetcher);
    const binding = validatePublishedTemplate(release, releaseManifest, lock, manifestBytes, archive, options.edition);
    const metadata = binding.metadata;
    return { metadata, archive, provenance: { repository: OFFICIAL_REPOSITORY,
        channel, requested_ref: release.tag_name, release_version: version,
        candidate_lock_sha256: binding.candidate_lock_sha256 } };
}

function resumeTemplateOptions(options) {
    if (!options.compositionStage || options.archive || options.manifest || options.ref) return options;
    const stage = resolveLocalInputPath(options.compositionStage);
    const state = readJsonObject(existingFileWithin(stage, path.join(stage, 'create.json'), 'PEANUT_CREATE_MODULE_STAGE_STATE_INVALID'));
    if (state.protocol !== 'peanut.create-module-stage.v1' || state.binding?.target !== options.target) {
        fail('MODULE_STAGE_IDENTITY_MISMATCH');
    }
    const manifest = readJsonObject(existingFileWithin(
        stage, path.join(stage, 'application/.peanut/application-manifest.json'), 'PEANUT_CREATE_MODULE_STAGE_MANIFEST_INVALID',
    ));
    const source = manifest.generation_source;
    if (!['stable', 'prerelease'].includes(source?.channel) || !source.release_version
        || (options.channel && options.channel !== source.channel)) fail('MODULE_STAGE_SOURCE_MISMATCH');
    return { ...options, ref: source.release_version, channel: source.channel };
}

export async function selectTemplatePackage(options, fetcher = fetch) {
    if (!['standalone', 'multi-tenant'].includes(options.edition)) fail('EDITION_REQUIRED');
    let selected;
    if (options.archive || options.manifest) {
        if (!options.archive || !options.manifest || options.ref || options.channel) fail('LOCAL_PACKAGE_ARGUMENTS_INVALID');
        const archivePath = safePath(options.archive, '--archive');
        const manifestPath = safePath(options.manifest, '--manifest');
        if (!fs.statSync(archivePath).isFile() || fs.statSync(archivePath).size > MAX_DOWNLOAD
            || !fs.statSync(manifestPath).isFile() || fs.statSync(manifestPath).size > 4 * 1024 * 1024) fail('LOCAL_PACKAGE_INVALID');
        const metadata = readJsonObject(manifestPath);
        selected = { metadata, archive: fs.readFileSync(archivePath), provenance: {
            repository: metadata.source?.repository, channel: 'development', requested_ref: `local:${metadata.archive?.sha256}`, release_version: null } };
    } else selected = await officialPackage(options, fetcher);
    const bundle = validateTemplatePackage(selected.metadata, selected.archive, options.edition);
    const source = sourceIdentityOf(selected.metadata.source, true);
    if (source.kind === 'local') {
        if (selected.provenance.channel !== 'development' || selected.provenance.release_version !== null) fail('LOCAL_SOURCE_CHANNEL_INVALID');
        selected.provenance.requested_ref = 'local:' + source.snapshot_sha256;
    }
    return { ...selected, bundle };
}

export async function createProject(options, fetcher = fetch) {
    const compositionRequested = options.standard || ['modulePreset', 'moduleRelease', 'moduleChannel', 'moduleIndex', 'moduleIndexSha256', 'modules',
        'compositionStage', 'modulePhp', 'planSha256']
        .some((key) => options[key] !== undefined);
    if (compositionRequested && options.plan !== true && !options.planSha256) fail('MODULE_COMPOSITION_REVIEW_REQUIRED');
    if (options.planSha256 !== undefined && (options.plan || !/^[a-f0-9]{64}$/.test(options.planSha256))) fail('MODULE_PLAN_ARGUMENTS_INVALID');
    // Both template Editions are eligible; native selection enforces each Module's declared Edition.
    if (options.demo !== undefined && !['none', 'workbench'].includes(options.demo)) fail('DEMO_PRESET_INVALID');
    const target = targetPath(options.target);
    const name = typeof options.name === 'string' ? options.name.trim() : '';
    if (!name || Buffer.byteLength(name) > 80 || /[\x00-\x1f\x7f{}"'`\\<>&]/.test(name)) fail('NAME_INVALID');
    if (typeof options.slug !== 'string' || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(options.slug) || options.slug.length > 63) fail('SLUG_INVALID');
    if (typeof options.package !== 'string' || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(options.package) || options.package.length > 120) fail('PACKAGE_INVALID');
    if (!['standalone', 'multi-tenant'].includes(options.edition)) fail('EDITION_REQUIRED');
    if (options.source !== undefined) fail('GIT_SOURCE_UNSUPPORTED_USE_TEMPLATE_PACKAGE');
    const selected = await selectTemplatePackage(resumeTemplateOptions({ ...options, target }), fetcher);
    const bundle = selected.bundle;
    for (const key of ['profile', 'workflow']) if (options[key] !== undefined && options[key] !== selected.metadata[key]) fail('PACKAGE_PROJECTION_MISMATCH');
    if (options.standard) {
        if (options.modulePreset !== undefined && options.modulePreset !== 'standard') fail('STANDARD_PRESET_CONFLICT');
        const moduleRelease = options.moduleRelease ?? standardModuleRelease(selected);
        options = { ...options, modulePreset: 'standard', moduleRelease };
    }
    if (options.plan || compositionRequested) return { ...await composeCreate(selected,
        await planCreateModules(bundle, options, fetcher), { ...options, target, name }, fetcher), target,
        template: { version: selected.metadata.version, source: selected.metadata.source,
            archive_sha256: selected.metadata.archive.sha256 } };
    const stage = fs.mkdtempSync(path.join(path.dirname(target), `.${path.basename(target)}.peanut-create-`));
    const operation = randomUUID();
    try {
        const manifest = materializeTemplate(bundle, { ...options, name }, stage, selected.provenance);
        targetPath(target);
        fs.renameSync(stage, target);
        return { status: 'created', operation_id: operation, target, application: manifest.application,
            template_version: manifest.template.version, source: manifest.generation_source, package: manifest.template_package };
    } finally {
        fs.rmSync(stage, { recursive: true, force: true });
    }
}

export const createDefaults = Object.freeze({ channel: 'stable' });
