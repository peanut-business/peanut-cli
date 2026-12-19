import { sha256, validateSemver } from './protocol.js';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';

export const OFFICIAL_REPOSITORY = 'peanut-business/peanut-admin-code';
export const OFFICIAL_SOURCE = `https://github.com/${OFFICIAL_REPOSITORY}.git`;
export const RELEASE_API = `https://api.github.com/repos/${OFFICIAL_REPOSITORY}/releases`;
const sha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const fail = (code) => { throw new Error(code); };
const githubErrors = new Map([
    ['PEANUT_GH_MISSING', 'Runner 找不到 gh，请安装 GitHub CLI 并确认 PATH，然后重试。'],
    ['PEANUT_GH_LOGIN_REQUIRED', 'Runner 本机的 gh 未登录 GitHub，请用运行 Runner 的账户执行 gh auth login --hostname github.com，然后重试。'],
    ['PEANUT_GH_LOGIN_EXPIRED', 'Runner 本机的 gh 登录已失效，请执行 gh auth login --hostname github.com 重新登录，然后重试。'],
    ['PEANUT_GH_RATE_LIMIT', 'GitHub API 请求额度已用完或暂时限流，请等待额度恢复后重试。'],
    ['PEANUT_GH_REQUEST_FAILED', 'gh 查询 GitHub 发行失败，请检查 Runner 的网络和 GitHub 访问权限后重试。'],
    ['PEANUT_GITHUB_ANONYMOUS_RATE_LIMIT', 'GitHub 匿名 API 请求已限流，请等待额度恢复，或在本机为 Runner 开启 gh 登录后重试。'],
]);

export function githubErrorHint(code) {
    return githubErrors.get(code);
}

function githubFailure(code) {
    throw Object.assign(new Error(`${code}: ${githubErrorHint(code)}`), { code });
}

function ghJson(endpoint) {
    const { GH_TOKEN, GITHUB_TOKEN, GH_ENTERPRISE_TOKEN, GITHUB_ENTERPRISE_TOKEN, GH_DEBUG, DEBUG, ...env } = process.env;
    const result = spawnSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', '--include',
        '--header', 'Accept: application/vnd.github+json', endpoint], {
        env: { ...env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat' },
        encoding: 'utf8',
        timeout: 120000,
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Inspect gh diagnostics locally. Only fixed messages reach the CLI and UI.
    if (result.error?.code === 'ENOENT') githubFailure('PEANUT_GH_MISSING');
    if (result.error) githubFailure('PEANUT_GH_REQUEST_FAILED');
    const raw = result.stdout ?? '';
    const separator = /\r?\n\r?\n/.exec(raw);
    const headers = separator ? raw.slice(0, separator.index) : '';
    const status = Number(/^HTTP\/\S+ (\d{3})\b/.exec(headers)?.[1]);
    if (status === 401) githubFailure('PEANUT_GH_LOGIN_EXPIRED');
    if (status === 429 || (status === 403 && (/^(x-ratelimit-remaining:[ \t]*0|retry-after:[ \t]*\d+)[ \t]*\r?$/im.test(headers)
        || /rate limit/i.test(result.stderr)))) githubFailure('PEANUT_GH_RATE_LIMIT');
    if (result.status !== 0 && !status && /gh auth login/i.test(result.stderr)) githubFailure('PEANUT_GH_LOGIN_REQUIRED');
    if (result.status !== 0 || status !== 200) githubFailure('PEANUT_GH_REQUEST_FAILED');
    try {
        return JSON.parse(raw.slice(separator.index + separator[0].length));
    } catch {
        githubFailure('PEANUT_GH_REQUEST_FAILED');
    }
}

export function officialSource(source) {
    return [OFFICIAL_SOURCE, `https://github.com/${OFFICIAL_REPOSITORY}`, `git@github.com:${OFFICIAL_REPOSITORY}.git`].includes(source);
}

export async function githubJson(url, fetcher = fetch, binary = false) {
    if (!binary && fetcher === fetch && process.env.PEANUT_GITHUB_AUTH === 'gh') {
        const endpoint = new URL(url);
        if (endpoint.origin === 'https://api.github.com' && endpoint.pathname.startsWith('/repos/')) {
            return ghJson(endpoint.pathname + endpoint.search);
        }
    }
    const response = await fetcher(url, { headers: { Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json', 'User-Agent': 'Peanut-CLI' }, signal: AbortSignal.timeout(120000) });
    if (!binary && !response.ok && (response.status === 429 || (response.status === 403
        && (response.headers?.get('x-ratelimit-remaining') === '0' || response.headers?.get('retry-after'))))) {
        githubFailure('PEANUT_GITHUB_ANONYMOUS_RATE_LIMIT');
    }
    if (!response.ok) fail(`PEANUT_RELEASE_DOWNLOAD_FAILED: HTTP ${response.status}: ${url}`);
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
}

/** Only v-prefixed product versions participate in official discovery. */
export function officialReleaseVersion(release) {
    if (typeof release?.tag_name !== 'string' || !release.tag_name.startsWith('v')) return null;
    try { return validateSemver(release.tag_name.slice(1)); } catch { return null; }
}

/** Exhaust bounded discovery before choosing a version; a full final page is incomplete. */
export async function listOfficialReleases(fetcher = fetch, repository = OFFICIAL_REPOSITORY) {
    const releases = [];
    for (let page = 1; page <= 20; page += 1) {
        const batch = await githubJson(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`, fetcher);
        if (!Array.isArray(batch) || batch.length > 100) fail('PEANUT_RELEASE_RESPONSE_INVALID');
        releases.push(...batch);
        if (batch.length < 100) return releases;
    }
    fail('PEANUT_RELEASE_DISCOVERY_LIMIT');
}

export function assetUrl(release, name, repository = OFFICIAL_REPOSITORY) {
    const assets = release.assets?.filter((item) => item.name === name);
    const expected = `https://github.com/${repository}/releases/download/${encodeURIComponent(release.tag_name)}/${encodeURIComponent(name)}`;
    if (assets?.length !== 1 || assets[0].browser_download_url !== expected) fail(`PEANUT_RELEASE_ASSET_INVALID: ${name}`);
    return expected;
}

/** GitHub's API digest is required independently of any publisher-authored index. */
export async function downloadDigestedAsset(release, name, repository, fetcher = fetch) {
    const url = assetUrl(release, name, repository);
    const asset = release.assets.find((item) => item.name === name);
    if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) fail(`PEANUT_RELEASE_ASSET_DIGEST_REQUIRED: ${name}`);
    const bytes = await githubJson(url, fetcher, true);
    if (`sha256:${sha256(bytes)}` !== asset.digest) fail(`PEANUT_RELEASE_ASSET_DIGEST_MISMATCH: ${name}`);
    return bytes;
}

/** Bind the selected attachment bytes to the current publisher's manifest/lock protocol.
 * Discovery happens once in the caller; no tag re-resolution or raw scaffold fallback.
 */
export function validatePublishedTemplate(release, manifestBytes, lockBytes, metadataBytes, archive, edition) {
    const version = validateSemver(release.tag_name.slice(1));
    const tag = `v${version}`;
    if (release.draft || release.tag_name !== tag || !Array.isArray(release.assets)
        || release.prerelease !== version.includes('-')) fail('PEANUT_RELEASE_NOT_PUBLISHED');
    let manifest, lock, metadata;
    try {
        manifest = JSON.parse(manifestBytes);
        lock = JSON.parse(lockBytes);
        metadata = JSON.parse(metadataBytes);
    } catch { fail('PEANUT_RELEASE_IDENTITY_INVALID'); }
    const templates = manifest?.template_artifacts;
    if (manifest?.schema_version !== 1 || manifest.version !== version || manifest.tag !== tag
        || manifest.repository !== `https://github.com/${OFFICIAL_REPOSITORY}`
        || manifest.candidate_lock?.path !== 'RELEASE_CANDIDATE_LOCK.json'
        || manifest.candidate_lock.sha256 !== sha256(lockBytes)
        || lock?.schema_version !== 1 || lock.protocol !== 'peanut.release-candidate-lock.v1' || lock.version !== version || lock.tag !== tag
        || !sha(lock.candidate?.commit) || !sha(lock.candidate?.tree) || !digest(lock.inputs?.application_template_inventory_sha256)
        || manifest.commit !== lock.candidate.commit
        || templates?.protocol !== 'peanut.template-release-inputs.v1' || templates.version !== version
        || !isDeepStrictEqual(templates, lock.template_artifacts)
        || lock.inputs.template_artifacts_sha256 !== sha256(JSON.stringify(templates))
        || templates.source?.commit !== lock.candidate.commit || templates.source?.tree !== lock.candidate.tree
        || templates.source?.inventory_sha256 !== lock.inputs.application_template_inventory_sha256
        || metadata?.version !== version || metadata.source?.repository !== OFFICIAL_REPOSITORY
        || metadata.source.commit !== lock.candidate.commit || metadata.source.tree !== lock.candidate.tree
        || metadata.source.inventory_sha256 !== lock.inputs.application_template_inventory_sha256) fail('PEANUT_RELEASE_IDENTITY_INVALID');
    const entry = templates.editions?.[edition];
    const name = `peanut-scaffold-${edition}`;
    if (metadata.edition !== edition || entry?.archive !== name + '.tgz' || entry.manifest !== name + '.json'
        || entry.profile !== metadata.profile || entry.workflow !== metadata.workflow
        || ['scaffold_manifest_sha256', 'create_manifest_sha256', 'upgrade_tooling_sha256'].some((key) =>
            !digest(metadata[key]) || entry[key] !== metadata[key])) fail('PEANUT_RELEASE_TEMPLATE_BINDING_INVALID');
    for (const [asset, bytes] of [[name + '.json', metadataBytes], [name + '.tgz', archive], ['RELEASE_CANDIDATE_LOCK.json', lockBytes]]) {
        const row = manifest.artifacts?.[asset];
        if (row?.size_bytes !== bytes.length || row.sha256 !== sha256(bytes)
            || (asset !== 'RELEASE_CANDIDATE_LOCK.json' && !isDeepStrictEqual(row, templates.assets?.[asset]))) {
            fail('PEANUT_RELEASE_ASSET_BINDING_INVALID');
        }
    }
    return { metadata, candidate_lock_sha256: sha256(lockBytes) };
}
