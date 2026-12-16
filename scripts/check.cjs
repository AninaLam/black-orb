const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const assert = require('node:assert/strict');
const folder = path.resolve(__dirname,'../extension');
const manifest = JSON.parse(fs.readFileSync(path.join(folder,'manifest.json')));
assert.equal(manifest.manifest_version,3);
assert.deepEqual(manifest.permissions,['storage']);
assert.ok(!manifest.background && !manifest.host_permissions && !manifest.web_accessible_resources);
assert.equal(manifest.version,require('../package.json').version);
const expected = ['manifest.json'];
for (const entry of manifest.content_scripts) {
  assert.deepEqual(entry.matches,['https://chatgpt.com/*']);
  for (const file of entry.js) {
    assert.match(file,/^[a-z-]+\.js$/);
    expected.push(file);
    execFileSync(process.execPath,['--check',path.join(folder,file)]);
  }
}
assert.deepEqual(fs.readdirSync(folder).sort(),expected.sort(),'Package only the files declared in the manifest');
console.log('Manifest, permissions, file list and syntax checked.');
