import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {readPairing} from './pairing.mjs';
import {createBridge} from './bridge/bridge.mjs';
import {createRenderer} from './renderer/server.mjs';

if (process.argv.length !== 4) throw Error('Usage: node mac/start.mjs /path/to/.venv/bin/python /path/to/portrait.png');
const [python,portrait] = process.argv.slice(2).map(file => path.resolve(file));
fs.accessSync(python, fs.constants.X_OK);
fs.accessSync(portrait, fs.constants.R_OK);
if (!fs.statSync(portrait).isFile()) throw Error('Choose an image file.');
execFileSync('ffmpeg',['-version'],{stdio:'ignore'});
const {token:bridgeToken,origin} = readPairing();
const rendererToken = randomBytes(32).toString('hex');
const renderer = createRenderer({python,portrait,token:rendererToken});
renderer.gateway.listen(0,'127.0.0.1');
await once(renderer.gateway, 'listening');
const rendererURL = 'http://127.0.0.1:' + renderer.gateway.address().port;
const bridge = createBridge({rendererURL,rendererToken,bridgeToken,allowedOrigins:[origin]});
try {
  bridge.server.listen(17634,'127.0.0.1');
  await once(bridge.server,'listening');
} catch (error) {
  await renderer.close();
  throw error;
}
console.log('Black Orb Face is ready on this Mac. The model loads on first use. Press Ctrl+C here to stop.');
let closing = false;
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, async () => {
  if (closing) return;
  closing = true;
  try { await bridge.close(); } finally { await renderer.close(); }
});
