import {randomBytes,generateKeyPairSync} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {config, home, readPairing} from './pairing.mjs';

process.umask(0o077);
const output = join(home, 'extension');
mkdirSync(output,{recursive:true, mode:0o700});
if (!existsSync(config)) {
  const {publicKey} = generateKeyPairSync('rsa', {modulusLength:2048});
  const key = publicKey.export({format:'der',type:'spki'}).toString('base64');
  writeFileSync(config, JSON.stringify({key,token:randomBytes(32).toString('hex')}), {flag:'wx', mode:0o600});
}
const {key,token} = readPairing();
const base = new URL('../extension/', import.meta.url);
const overlay = new URL('./extension/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json',base)));
Object.assign(manifest, {
  name:'Black Orb + Face (Mac preview)', key,
  description:'Hands-free text chat with ChatGPT Read Aloud and optional portrait animation on your Mac.',
  background:{service_worker:'background.js'},
  host_permissions:['http://127.0.0.1:17634/*'],
  web_accessible_resources:[{resources:['face-capture.js'],matches:['https://chatgpt.com/*']}]
});
mkdirSync(join(output,'icons'), {recursive:true, mode:0o700});
for (const file of Object.values(manifest.icons)) {
  if (!/^icons\/orb-[0-9]+\.png$/.test(file)) throw Error('Invalid icon path');
  writeFileSync(join(output,file), readFileSync(new URL(file,base)));
}
manifest.content_scripts[0].js = ['face-capture.js','media-observer.js'];
manifest.content_scripts[1].js = ['core.js','diagnostics.js','adapter.js','appearance.js','ui.js',
  'face-ui.js','face-timeline.js','face-data.js','face.js','content.js'];
for (const name of [...manifest.content_scripts.flatMap(s => s.js),'background.js']) {
  const source = ['core.js','appearance.js','ui.js'].includes(name) ? base : overlay;
  writeFileSync(join(output,name), readFileSync(new URL(name, source)));
}
writeFileSync(join(output,'private-config.js'),
  'globalThis.BLACK_ORB_PAIRING = Object.freeze(' + JSON.stringify({token}) + ');\n',{mode:0o600});
writeFileSync(join(output,'manifest.json'),JSON.stringify(manifest,null,2));
console.log('Load this folder in Chrome. Keep it private.\n' + output);
