import {homedir} from 'node:os';
import {join} from 'node:path';
import {readFileSync, statSync} from 'node:fs';
import {createHash} from 'node:crypto';

export const home = join(homedir(), 'Library', 'Application Support', 'Black Orb Face');
export const config = join(home, 'pairing.json');
export function readPairing() {
  if (statSync(config).mode & 0o077) throw Error('Pairing is readable by others. Check file permissions.');
  const {token,key} = JSON.parse(readFileSync(config, 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(token) || !key) throw Error('Invalid pairing file.');
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');
  const id = digest.slice(0,32).replace(/./g, n => String.fromCharCode(97 + parseInt(n,16)));
  return {key,token,origin:'chrome-extension://' + id};
}
