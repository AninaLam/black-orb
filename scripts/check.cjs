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
const expected = ['manifest.json','icons'];
const icons = manifest.icons;
assert.deepEqual(Object.keys(icons), ['16','20','24','32','40','48','64','128']);
assert.deepEqual(fs.readdirSync(path.join(folder,'icons')).sort(),Object.values(icons).map(file=>path.basename(file)).sort());
for (const [size, file] of Object.entries(icons)) {
  assert.equal(file, 'icons/orb-' + size + '.png');
  if (+size <= 48) assert.equal(manifest.action.default_icon[size], file);
  const png = fs.readFileSync(path.join(folder,file));
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), +size);
  assert.equal(png.readUInt32BE(20), +size);
  assert.equal(png[25], 6, 'Expected a transparent RGBA icon');
}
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
