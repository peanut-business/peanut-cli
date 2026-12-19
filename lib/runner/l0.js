import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {projectPath} from '../protocol.js';
import {fail} from './wire.js';

export function application(root) {
  if (fs.realpathSync(root) !== root) fail('APPLICATION_PATH_CHANGED');
  const data = JSON.parse(fs.readFileSync(projectPath(root, '.peanut/application-manifest.json'), 'utf8'));
  if (!data.application?.slug || !data.template?.version) fail('APPLICATION_MANIFEST_INVALID');
  return {slug:data.application.slug, version:data.template.version, edition:data.edition?.name??'', app_version:data.application.version??''};
}

export function register(scopes, directory, name) {
  const root = fs.realpathSync(path.resolve(directory));
  const {slug} = application(root);
  const label = name ?? slug;
  if (!label || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)) fail('APPLICATION_NAME_INVALID');
  if (scopes.some(row => row.label === label && row.root !== root)) fail('APPLICATION_NAME_IN_USE');
  const existing = scopes.find(row => row.root === root);
  if (existing) existing.label = label;
  else scopes.push({root,label,scope_id:'scope_'+randomBytes(16).toString('hex')});
}

export function remove(scopes, value) {
  const index = scopes.findIndex(row => row.label === value || row.root === path.resolve(value));
  if (index < 0) fail('APPLICATION_NOT_REGISTERED');
  scopes.splice(index,1);
}
