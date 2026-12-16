import fs from 'node:fs';
import path from 'node:path';
import { existingFileWithin, projectPath, readJsonObject, sha256File, validateApplicationManifest, validateSemver } from './protocol.js';

const candidatePattern = /^scaffold-[a-f0-9]{24}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const fail = (reason) => { throw new Error('PEANUT_UPGRADE_PRUNE_' + reason); };

/** Inspect the existing native recovery graph. Never expire a recovery by age or count alone. */
export function inspectUpgradePrune(root, keepBackups) {
    const keep = keepBackups === undefined ? null : Number(keepBackups);
    if (keep !== null && (!/^[1-9][0-9]*$/.test(String(keepBackups)) || !Number.isSafeInteger(keep))) fail('KEEP_BACKUPS_INVALID');
    const application = validateApplicationManifest(root);
    const active = validateSemver(application.template.version);
    const base = '.peanut/scaffold-baseline';
    const state = '.peanut/upgrades';
    const unknown = [];
    const cacheReferences = new Set();
    const planReferences = new Map();
    const recoveryReferences = new Map();
    const candidates = new Map();
    const latest = new Map();
    const list = (relative) => {
        const directory = projectPath(root, relative);
        const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
        if (!stat) return [];
        if (!stat.isDirectory() || stat.isSymbolicLink()) fail('STATE_PATH_INVALID');
        return fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    };
    const json = (relative) => readJsonObject(existingFileWithin(root, projectPath(root, relative), 'PEANUT_UPGRADE_PRUNE_STATE_INVALID'));
    const add = (map, version, candidate) => {
        if (!map.has(version)) map.set(version, new Set());
        map.get(version).add(candidate);
    };
    const cacheRef = (value) => {
        if (typeof value === 'string' && digestPattern.test(value)) cacheReferences.add(value);
    };
    const manifestRef = (value) => {
        if (typeof value !== 'string') return;
        const match = /(?:^|\/)\.peanut\/upgrades\/template-packages\/([a-f0-9]{64})(?:\/|$)/.exec(value.replaceAll('\\', '/'));
        if (match) cacheRef(match[1]);
    };
    cacheRef(application.template_package?.archive_sha256);
    for (const entry of list(`${state}/plans`)) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) { unknown.push(`${state}/plans/${entry.name}`); continue; }
        const record = json(`${state}/plans/${entry.name}`);
        if (record.execution_id !== undefined) fail('EXECUTION_HISTORY_REQUIRES_REVIEW');
        if (record.protocol !== 'peanut.scaffold-upgrade-plan.v2' || !candidatePattern.test(record.candidate ?? '')) fail('PLAN_INVALID');
        const from = validateSemver(record.identity?.from?.version);
        const to = validateSemver(record.identity?.to?.version);
        add(planReferences, from, record.candidate);
        add(planReferences, to, record.candidate);
        candidates.set(record.candidate, { from, to });
        for (const value of Object.values(record.manifest_paths ?? {})) manifestRef(value);
        manifestRef(record.identity?.source_selection?.template_package_path);
    }
    for (const entry of list(`${state}/engine-bindings`)) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) { unknown.push(`${state}/engine-bindings/${entry.name}`); continue; }
        const binding = json(`${state}/engine-bindings/${entry.name}`);
        if (binding.protocol !== 'peanut.cli-template-upgrade-binding.v1' || !digestPattern.test(binding.metadata?.archive?.sha256 ?? '')) fail('BINDING_INVALID');
        cacheRef(binding.metadata.archive.sha256);
    }
    const ledger = projectPath(root, `${state}/ledger.ndjson`);
    if (fs.lstatSync(ledger, { throwIfNoEntry: false })) {
        const file = existingFileWithin(root, ledger, 'PEANUT_UPGRADE_PRUNE_JOURNAL_INVALID');
        const text = fs.readFileSync(file, 'utf8');
        if (text && !text.endsWith('\n')) fail('JOURNAL_INCOMPLETE');
        for (const line of text.split('\n').filter(Boolean)) {
            const row = JSON.parse(line);
            if (row.execution_id !== undefined) fail('EXECUTION_HISTORY_REQUIRES_REVIEW');
            if (!candidatePattern.test(row?.candidate ?? '') || typeof row?.status !== 'string') fail('JOURNAL_INVALID');
            for (const side of ['from', 'to']) {
                if (row[side]?.version !== undefined) add(planReferences, validateSemver(row[side].version), row.candidate);
            }
            latest.delete(row.candidate);
            latest.set(row.candidate, row.status);
        }
    }
    const recoveries = [];
    for (const entry of list(`${state}/backups`)) {
        if (!entry.isDirectory() || !candidatePattern.test(entry.name)) { unknown.push(`${state}/backups/${entry.name}`); continue; }
        const relative = `${state}/backups/${entry.name}`;
        const record = json(`${relative}/recovery.json`);
        if (record.protocol !== 'peanut.scaffold-recovery.v2' || record.candidate !== entry.name || !record.files || Array.isArray(record.files)) fail('RECOVERY_INVALID');
        const saved = record.files['.peanut/application-manifest.json'];
        if (saved?.present !== true || saved.backup !== 'files/.peanut/application-manifest.json' || !digestPattern.test(saved.sha256 ?? '')) fail('RECOVERY_PREIMAGE_INVALID');
        const manifestFile = existingFileWithin(root, projectPath(root, `${relative}/${saved.backup}`), 'PEANUT_UPGRADE_PRUNE_PREIMAGE_INVALID');
        if (sha256File(manifestFile) !== saved.sha256) fail('RECOVERY_PREIMAGE_CHANGED');
        const original = readJsonObject(manifestFile);
        const from = validateSemver(original.template?.version);
        if (candidates.has(entry.name) && candidates.get(entry.name).from !== from) fail('RECOVERY_SOURCE_CHANGED');
        add(recoveryReferences, from, entry.name);
        let required = 0, recorded = 0;
        if (!Array.isArray(original.files)) fail('RECOVERY_PREIMAGE_INVALID');
        const prefix = `${base}/${from}/files/`;
        for (const file of original.files) {
            if (!['managed', 'generated-managed'].includes(file.classification)) continue;
            required++;
            const row = record.files[file.baseline_path];
            if (typeof file.baseline_path === 'string' && file.baseline_path === prefix + file.path
                && digestPattern.test(file.baseline_sha256 ?? '') && row?.present === true && row.sha256 === file.baseline_sha256
                && row.mode === 0o644 && row.backup === 'files/' + file.baseline_path) recorded++;
        }
        const status = latest.get(entry.name) ?? 'unknown';
        recoveries.push({ candidate: entry.name, from, to: candidates.get(entry.name)?.to ?? null, status,
            required_baseline_files: required, recorded_baseline_files: recorded,
            requires_live_baseline: recorded !== required || required === 0 });
    }
    const recoveredCandidates = new Set(recoveries.map(row => row.candidate));
    const verified = [...latest].filter(([candidate, status]) => status === 'verified' && recoveredCandidates.has(candidate)).map(([candidate]) => candidate);
    const recent = new Set(keep === null ? verified : verified.slice(-keep));
    for (const row of recoveries) row.retention = row.status !== 'verified' ? 'unresolved_or_unclassified' : recent.has(row.candidate) ? 'retention_floor' : 'older_verified_review_only';
    const unsettled = [...new Set([...candidates.keys(), ...latest.keys()])].flatMap(candidate => {
        const status = latest.get(candidate) ?? 'unknown';
        return ['verified', 'recovered', 'blocked'].includes(status) ? [] : [{ candidate, status, backup_present: recoveredCandidates.has(candidate) }];
    });
    const baselines = [];
    for (const entry of list(base)) {
        if (!entry.isDirectory()) { unknown.push(`${base}/${entry.name}`); continue; }
        let version;
        try { version = validateSemver(entry.name); } catch { unknown.push(`${base}/${entry.name}`); continue; }
        const planCount = planReferences.get(version)?.size ?? 0;
        const recoveryCount = recoveryReferences.get(version)?.size ?? 0;
        baselines.push({ version, plan_references: planCount, recovery_references: recoveryCount,
            requires_live_baseline: recoveries.some(row => row.from === version && row.requires_live_baseline),
            retention: version === active ? 'active' : planCount || recoveryCount ? 'historical_referenced' : 'unreferenced_review_only' });
    }
    const caches = [];
    for (const entry of list(`${state}/template-packages`)) {
        if (!entry.isDirectory() || !digestPattern.test(entry.name)) { unknown.push(`${state}/template-packages/${entry.name}`); continue; }
        caches.push({ archive_sha256: entry.name, retention: cacheReferences.has(entry.name) ? 'referenced' : 'unreferenced_review_only' });
    }
    return { status: 'prune_planned', read_only: true, active_baseline: active, keep_backups: keep,
        baselines, recoveries, caches, unsettled_plans: unsettled, unclassified_paths: unknown,
        scope: 'Reference and recorded coverage inspection only; no backup byte qualification, deletion, or expiry authorization.' };
}
