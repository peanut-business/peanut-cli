import fs from 'node:fs';
import path from 'node:path';
import { existingFileWithin, readJsonObject } from './protocol.js';

const fileName = 'peanut.local.json';

export function readLocalPreferences(root) {
    const file = path.join(root, fileName);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return {};
    return readJsonObject(existingFileWithin(root, file, 'PEANUT_LOCAL_PREFERENCES_INVALID'));
}

export function localPathPreference(preferences, group, key) {
    const section = preferences[group];
    if (section === undefined) return undefined;
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
        throw new Error(`PEANUT_LOCAL_PREFERENCES_INVALID: ${fileName} ${group}`);
    }
    const value = section[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error(`PEANUT_LOCAL_PREFERENCES_INVALID: ${fileName} ${group}.${key}`);
    }
    return value;
}

export function writeLocalPreferences(root, preferences) {
    const file = path.join(root, fileName);
    fs.writeFileSync(file, JSON.stringify(preferences, null, 2) + '\n', { mode: 0o600 });
    return preferences;
}
