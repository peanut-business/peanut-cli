import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { existingFileWithin, readJsonObject, resolveWorkingRoot } from './protocol.js';
import { automaticEnvironment, environmentInvocation, inspectEnvironment } from './project-environment.js';
import { localPathPreference, readLocalPreferences } from './local-preferences.js';

const CORE_WEB_PACKAGES = ['client', 'vue', 'ui-vue', 'nuxt', 'uniapp', 'testing'];
const ALLOWED_CLIENTS = ['web', 'platform', 'pc', 'uniapp'];
const ACTION_ALIASES = new Map([
    ['status', 'status'],
    ['path', 'path'],
    ['link', 'path'],
    ['local', 'path'],
    ['release', 'release'],
    ['reset', 'release'],
    ['unlink', 'release'],
    ['fixed', 'release'],
]);

function fail(code) {
    throw new Error(`PEANUT_CORE_${code}`);
}

function safeRealpath(target) {
    try {
        return fs.realpathSync(target);
    } catch {
        return null;
    }
}

function regularJsonIfExists(file) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
    return readJsonObject(file);
}

function validateClientSelection(value) {
    if (value === 'all') return ALLOWED_CLIENTS;
    const parts = value.split(',');
    if (!parts.length || parts.some((part) => !ALLOWED_CLIENTS.includes(part)) || new Set(parts).size !== parts.length) {
        fail('CLIENT_INVALID');
    }
    return parts;
}

export function parseCoreArguments(raw) {
    const options = {};
    let action = null;
    const flags = new Map([
        ['--path', 'path'],
        ['--core-php', 'corePhp'],
        ['--core-web', 'coreWeb'],
        ['--client', 'client'],
    ]);
    for (let index = 0; index < raw.length; index += 1) {
        const argument = raw[index];
        if (!argument.startsWith('-')) {
            const mapped = ACTION_ALIASES.get(argument);
            if (!mapped || action !== null) fail('ARGUMENTS_INVALID');
            action = mapped;
            continue;
        }
        const split = argument.indexOf('=');
        const flag = split < 0 ? argument : argument.slice(0, split);
        const key = flags.get(flag);
        if (!key || Object.hasOwn(options, key)) fail('ARGUMENTS_INVALID');
        const value = split < 0 ? (raw[++index] ?? '') : argument.slice(split + 1);
        if (!value || value.startsWith('--')) fail('ARGUMENTS_INVALID');
        options[key] = value;
    }
    action ??= 'status';
    if (options.client !== undefined) validateClientSelection(options.client);
    if (action === 'release' && (options.corePhp !== undefined || options.coreWeb !== undefined)) {
        fail('ARGUMENTS_INVALID');
    }
    return { action, ...options };
}

function assertScaffoldOrModuleRoot(root) {
    if (!fs.existsSync(path.join(root, 'server/composer.json')) || !fs.existsSync(path.join(root, 'scripts/core-dev'))) {
        throw new Error(`PEANUT_CORE_PROJECT_INVALID: expected server/composer.json and scripts/core-dev in ${root}`);
    }
}

export function resolveConfiguredSources(root, options = {}, discoverAdjacent = true, inspectActive = false) {
    const selectionFile = path.join(root, '.local/core-dev.json');
    const selection = fs.lstatSync(selectionFile, { throwIfNoEntry: false })
        ? readJsonObject(existingFileWithin(root, selectionFile, 'PEANUT_CORE_SELECTION_INVALID')) : null;
    if (selection && (selection.schema_version !== 1 || typeof selection.application_root !== 'string'
        || !path.isAbsolute(selection.application_root)
        || ['php_core_dir', 'web_core_dir', 'backend_env'].some(field =>
            typeof selection[field] !== 'string' || !path.isAbsolute(selection[field])))) fail('SELECTION_INVALID');
    const movedFrom = selection && selection.application_root !== root ? selection.application_root : null;
    const hostFile = path.join(root, '.local/toolchain/host.json');
    let legacy;
    const legacySource = (kind) => {
        if (legacy === undefined) {
            legacy = regularJsonIfExists(hostFile);
            if (!legacy && process.env.PEANUT_TOOLCHAIN_PROFILE) {
                const profile = path.resolve(root, process.env.PEANUT_TOOLCHAIN_PROFILE);
                if (!fs.existsSync(profile)) fail(`PROFILE_UNAVAILABLE: ${profile}`);
                legacy = regularJsonIfExists(fs.realpathSync(profile));
                if (!legacy) fail(`PROFILE_INVALID: ${profile}`);
            }
        }
        const value = legacy?.core?.[kind];
        return typeof value === 'string' ? value : undefined;
    };
    const preferences = options.corePhp && options.coreWeb ? {} : readLocalPreferences(root);
    const adjacentPhp = path.resolve(root, '../peanut-admin-core-php');
    const adjacentWeb = path.resolve(root, '../peanut-admin-core-web');
    const rawPhp = options.corePhp
        ?? (inspectActive ? selection?.php_core_dir : undefined)
        ?? localPathPreference(preferences, 'core', 'php')
        ?? selection?.php_core_dir
        ?? legacySource('php')
        ?? (discoverAdjacent && fs.existsSync(path.join(adjacentPhp, 'composer.json')) ? adjacentPhp : null);
    const rawWeb = options.coreWeb
        ?? (inspectActive ? selection?.web_core_dir : undefined)
        ?? localPathPreference(preferences, 'core', 'web')
        ?? selection?.web_core_dir
        ?? legacySource('web')
        ?? (discoverAdjacent && fs.existsSync(path.join(adjacentWeb, 'pnpm-workspace.yaml'))
            ? adjacentWeb : null);
    return {
        selection_file_present: selection !== null,
        selection,
        moved_from: movedFrom,
        expected_php_dir: rawPhp ? (safeRealpath(path.resolve(root, rawPhp)) ?? path.resolve(root, rawPhp)) : null,
        expected_web_dir: rawWeb ? (safeRealpath(path.resolve(root, rawWeb)) ?? path.resolve(root, rawWeb)) : null,
    };
}

function inspectPhpCore(root, expectedPhpDir) {
    const composerManifest = readJsonObject(path.join(root, 'server/composer.json'));
    const constraint = composerManifest.require?.['peanut-admin/core'] ?? null;
    const lock = regularJsonIfExists(path.join(root, 'server/composer.lock'));
    const lockedPkg = Array.isArray(lock?.packages)
        ? lock.packages.find((item) => item?.name === 'peanut-admin/core') ?? null
        : null;
    const lockedVersion = lockedPkg?.version ?? null;
    const lockedRef = lockedPkg?.source?.reference ?? lockedPkg?.dist?.reference ?? null;
    const autoloadReady = fs.existsSync(path.join(root, 'server/vendor/autoload.php'));
    const servicesReady = fs.existsSync(path.join(root, 'server/vendor/services.php'));
    const installedData = regularJsonIfExists(path.join(root, 'server/vendor/composer/installed.json'));
    const installedPackages = Array.isArray(installedData) ? installedData : (installedData?.packages ?? []);
    const installedPkg = Array.isArray(installedPackages)
        ? installedPackages.find((item) => item?.name === 'peanut-admin/core') ?? null
        : null;
    const coreDir = path.join(root, 'server/vendor/peanut-admin/core');
    const stat = fs.lstatSync(coreDir, { throwIfNoEntry: false });
    if (!stat) {
        return {
            present: false,
            vendor_installed: autoloadReady,
            mode: 'missing',
            constraint,
            locked_version: lockedVersion,
            installed_version: null,
            symlink_target: null,
            services_ready: servicesReady,
            synced: false,
        };
    }
    if (stat.isSymbolicLink()) {
        const resolved = safeRealpath(coreDir);
        const manifest = resolved ? regularJsonIfExists(path.join(resolved, 'composer.json')) : null;
        const validPackage = manifest?.name === 'peanut-admin/core';
        const matchesExpected = !expectedPhpDir || resolved === expectedPhpDir;
        const synced = Boolean(resolved && validPackage && matchesExpected && autoloadReady && servicesReady);
        return {
            present: true,
            vendor_installed: autoloadReady,
            mode: 'local-path',
            constraint,
            locked_version: lockedVersion,
            installed_version: installedPkg?.version ?? manifest?.version ?? null,
            symlink_target: resolved ?? path.resolve(path.dirname(coreDir), fs.readlinkSync(coreDir)),
            valid_checkout: validPackage,
            services_ready: servicesReady,
            synced,
        };
    }
    const installedVersion = installedPkg?.version ?? null;
    const installedRef = installedPkg?.source?.reference ?? installedPkg?.dist?.reference ?? null;
    const packageName = regularJsonIfExists(path.join(coreDir, 'composer.json'))?.name;
    const synced = Boolean(packageName === 'peanut-admin/core' && autoloadReady && servicesReady
        && lockedVersion && installedVersion === lockedVersion && (!lockedRef || lockedRef === installedRef));
    return {
        present: true,
        vendor_installed: autoloadReady,
        mode: 'release',
        constraint,
        locked_version: lockedVersion,
        installed_version: installedVersion,
        symlink_target: null,
        services_ready: servicesReady,
        synced,
    };
}

function inspectWebCore(root, expectedWebDir, clients) {
    const result = {};
    for (const client of clients) {
        const manifestPath = path.join(root, client, 'package.json');
        if (!fs.existsSync(manifestPath)) {
            result[client] = { installed: false, mode: 'missing', synced: false, packages: {} };
            continue;
        }
        const manifest = readJsonObject(manifestPath);
        const declared = { ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) };
        const coreDeps = CORE_WEB_PACKAGES
            .map((shortName) => [shortName, `@peanut-admin/${shortName}`])
            .filter(([, fullName]) => typeof declared[fullName] === 'string');
        const nodeModulesDir = path.join(root, client, 'node_modules');
        const nodeModulesReal = safeRealpath(nodeModulesDir);
        const packages = {};
        const clientModes = new Set();
        let clientSynced = Boolean(nodeModulesReal);
        for (const [shortName, fullName] of coreDeps) {
            const expectedSpec = declared[fullName];
            const pkgDir = path.join(nodeModulesDir, fullName);
            const stat = fs.lstatSync(pkgDir, { throwIfNoEntry: false });
            if (!stat || !nodeModulesReal) {
                packages[fullName] = {
                    expected_version: expectedSpec,
                    mode: 'missing',
                    installed_version: null,
                    symlink_target: null,
                    dist_ready: false,
                    synced: false,
                };
                clientModes.add('missing');
                clientSynced = false;
                continue;
            }
            const resolved = safeRealpath(pkgDir);
            const linkTarget = stat.isSymbolicLink() ? path.resolve(path.dirname(pkgDir), fs.readlinkSync(pkgDir)) : null;
            const sourceTarget = resolved ?? linkTarget;
            const isExternal = Boolean(sourceTarget && !sourceTarget.startsWith(nodeModulesReal + path.sep));
            const pkgManifest = resolved ? regularJsonIfExists(path.join(resolved, 'package.json')) : null;
            const installedVersion = pkgManifest?.version ?? null;
            const distReady = Boolean(resolved
                && fs.existsSync(path.join(resolved, 'dist/index.js'))
                && fs.existsSync(path.join(resolved, 'dist/index.d.ts')));
            if (isExternal) {
                const expectedPkgDir = expectedWebDir ? path.join(expectedWebDir, 'packages', shortName) : null;
                const matchesExpected = !expectedPkgDir || resolved === (safeRealpath(expectedPkgDir) ?? expectedPkgDir);
                const validName = pkgManifest?.name === fullName;
                const synced = Boolean(validName && matchesExpected && distReady);
                packages[fullName] = {
                    expected_version: expectedSpec,
                    mode: 'local-path',
                    installed_version: installedVersion,
                    symlink_target: sourceTarget,
                    dist_ready: distReady,
                    synced,
                };
                clientModes.add('local-path');
                if (!synced) clientSynced = false;
            } else {
                const synced = Boolean(pkgManifest?.name === fullName && installedVersion && distReady);
                packages[fullName] = {
                    expected_version: expectedSpec,
                    mode: 'release',
                    installed_version: installedVersion,
                    symlink_target: null,
                    dist_ready: distReady,
                    synced,
                };
                clientModes.add('release');
                if (!synced) clientSynced = false;
            }
        }
        const mode = clientModes.size === 0 ? 'none' : clientModes.size === 1 ? [...clientModes][0] : 'mixed';
        result[client] = {
            installed: Boolean(nodeModulesReal),
            mode,
            synced: clientSynced,
            packages,
        };
    }
    // The application's native verifier knows its pnpm/npm lock and archive formats.
    // doctor supplies the selected Node binary without preparing a toolchain on a status read.
    const fixedClients = clients.filter(client => result[client].mode === 'release');
    if (fixedClients.length) {
        const environment = inspectEnvironment(root, 'node');
        const node = environment.tools?.node?.argv?.[0];
        for (const client of fixedClients) {
            const check = node ? spawnSync('bash', [path.join(root, 'scripts/local-core-web'), 'status', '--client', client], {
                cwd: root, encoding: 'utf8',
                env: { ...process.env, PATH: [path.dirname(node), process.env.PATH].join(path.delimiter) },
            }) : null;
            if (!check || check.status !== 0 || check.error) {
                result[client].synced = false;
                result[client].reason = environment.reason || check?.error?.message || check?.stderr?.trim() || 'fixed Core lock check failed';
                for (const pkg of Object.values(result[client].packages)) pkg.synced = false;
            }
        }
    }
    return result;
}

export function inspectCoreStatus(root, options = {}) {
    assertScaffoldOrModuleRoot(root);
    const clients = requestedClients(root, options.client);
    const sources = resolveConfiguredSources(root, options, false, true);
    const versions = regularJsonIfExists(path.join(root, 'release-versions.json'));
    const php = inspectPhpCore(root, sources.expected_php_dir);
    const web = inspectWebCore(root, sources.expected_web_dir, clients);
    const modes = new Set([php.mode, ...Object.values(web).filter((item) => item.mode !== 'none').map((item) => item.mode)]);
    const overallMode = modes.size === 1 ? [...modes][0] : 'mixed';
    const allWebSynced = Object.values(web).every((item) => item.synced);
    const synced = php.synced && allWebSynced;
    return {
        status: synced ? 'ok' : 'out_of_sync',
        mode: overallMode,
        root,
        core_sources: {
            php: sources.expected_php_dir,
            web: sources.expected_web_dir,
            selection_file_present: sources.selection_file_present,
            moved_from: sources.moved_from,
        },
        release_contract: {
            php: versions?.core_php?.resolved_version ?? null,
            web: versions?.core_web?.packages?.['@peanut-admin/client']?.version ?? null,
        },
        php,
        web,
    };
}

function requestedClients(root, selection = 'all') {
    const clients = validateClientSelection(selection);
    if (selection !== 'all') return clients;
    return clients.filter(client => fs.existsSync(path.join(root, client, 'package.json')));
}

export function coreActionContract(root, action) {
    const script = existingFileWithin(root, path.join(root, 'scripts/core-dev'), 'PEANUT_CORE_SCRIPT_REQUIRED');
    const source = fs.readFileSync(script, 'utf8');
    const commands = source.match(/^Usage: scripts\/core-dev \{([^\n}]+)\}/m)?.[1].split('|') ?? [];
    const command = action === 'path' ? 'install' : 'reset';
    if (!commands.includes(command)) fail(`ACTION_UNSUPPORTED: ${command} by this scaffold`);
    return { script, supports: flag => source.includes(`    ${flag})`), canSelect: commands.includes('select') };
}

export async function runCoreDev(options = {}) {
    const root = resolveWorkingRoot(options.path);
    assertScaffoldOrModuleRoot(root);
    const action = options.action ?? 'status';
    if (action === 'status') {
        return inspectCoreStatus(root, options);
    }
    if (!['path', 'release'].includes(action)) fail('ACTION_UNSUPPORTED');
    const { script, supports, canSelect } = coreActionContract(root, action);
    const clients = requestedClients(root, options.client);
    for (const client of clients) {
        if (!fs.existsSync(path.join(root, client, 'package.json'))) fail(`CLIENT_NOT_PRESENT: ${client}`);
    }
    const args = [];
    let selectionArgs;
    if (action === 'path') {
        const sources = resolveConfiguredSources(root, options);
        const { expected_php_dir: php, expected_web_dir: web } = sources;
        const priorEnv = sources.selection?.backend_env;
        const env = priorEnv && sources.moved_from && priorEnv.startsWith(sources.moved_from + path.sep)
            ? path.join(root, path.relative(sources.moved_from, priorEnv))
            : priorEnv ?? path.join(root, 'server/.env');
        if (!php || !web) fail('SOURCE_PATHS_REQUIRED');
        if (!fs.lstatSync(env, { throwIfNoEntry: false })?.isFile()) fail(`BACKEND_ENV_INVALID: ${env}`);
        selectionArgs = ['--php-core-dir', php, '--web-core-dir', web, '--backend-env', env];
        args.push('install');
        for (let index = 0; index < selectionArgs.length; index += 2) {
            if (!supports(selectionArgs[index])) fail(`OPTION_UNSUPPORTED: ${selectionArgs[index]}`);
        }
        args.push(...selectionArgs);
    } else args.push('reset');
    if (clients.length) {
        if (!supports('--client')) fail('OPTION_UNSUPPORTED: --client');
        args.push('--client', clients.join(','));
    }
    const run = (execution, args) => {
        const result = spawnSync(execution.executable, [...execution.args, ...args], {
            cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (result.stdout) process.stderr.write(result.stdout);
        if (result.stderr) process.stderr.write(result.stderr);
        if (result.error || result.status !== 0) fail(`COMMAND_FAILED: ${result.error?.message ?? result.status}`);
    };
    const tools = action === 'path' || clients.length ? 'php,composer,node,pnpm' : 'php,composer,node';
    const execution = environmentInvocation(root, tools, 'run');
    if (!automaticEnvironment(root)) run(environmentInvocation(root, null, 'prepare'), []);
    run(execution, ['bash', script, ...args]);
    if (action === 'path' && canSelect && !sourceSelectionMatches(root, selectionArgs)) {
        run(execution, ['bash', script, 'select', ...selectionArgs]);
    }
    const status = inspectCoreStatus(root, options);
    const expectedMode = action === 'path' ? 'local-path' : 'release';
    if (!status.php.synced || status.php.mode !== expectedMode || Object.values(status.web)
        .some(client => !client.synced || ![expectedMode, 'none'].includes(client.mode))) {
        fail(`SWITCH_INCOMPLETE: ${JSON.stringify(status)}`);
    }
    return status;
}

function sourceSelectionMatches(root, args) {
    const saved = regularJsonIfExists(path.join(root, '.local/core-dev.json'));
    return saved?.application_root === root && saved.php_core_dir === args[1]
        && saved.web_core_dir === args[3] && saved.backend_env === args[5];
}
