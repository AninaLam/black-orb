const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');

test('setup creates a private, stable pairing per install and a self-contained unpacked extension', t => {
  const setup = path.resolve(__dirname,'../setup.mjs');
  function install(home = fs.mkdtempSync(path.join(os.tmpdir(),'orb-install-'))) {
    t.after(() => fs.rmSync(home,{recursive:true,force:true}));
    execFileSync(process.execPath,[setup],{env:{...process.env,HOME:home}});
    const dir = path.join(home,'Library','Application Support','Black Orb Face');
    const config = path.join(dir,'pairing.json');
    const extension = path.join(dir,'extension');
    const read = name => fs.readFileSync(path.join(extension,name),'utf8');
    const manifest = JSON.parse(read('manifest.json'));
    const {key,token} = JSON.parse(fs.readFileSync(config));
    assert.equal(key,manifest.key);
    assert.equal(fs.statSync(config).mode & 0o077,0);
    assert.equal(fs.statSync(path.join(extension,'private-config.js')).mode & 0o077,0);
    assert.match(token,/^[0-9a-f]{64}$/);
    assert.deepEqual(manifest.host_permissions,['http://127.0.0.1:17634/*']);
    assert.deepEqual(manifest.web_accessible_resources.flatMap(entry => entry.resources),['face-capture.js']);
    const scripts = manifest.content_scripts.flatMap(entry=>entry.js);
    const files = [...scripts,manifest.background.service_worker,'manifest.json','private-config.js'];
    assert.deepEqual(fs.readdirSync(extension).sort(),[...files,'icons'].sort());
    const icons = Object.values(manifest.icons);
    assert.deepEqual(fs.readdirSync(path.join(extension,'icons')).sort(),icons.map(file=>path.basename(file)).sort());
    for (const file of icons) {
      assert.deepEqual(fs.readFileSync(path.join(extension,file)),fs.readFileSync(path.resolve(__dirname,'../../extension',file)));
    }
    for (const name of files) {
      assert.equal(read(name).includes(token),name === 'private-config.js');
      if (name.endsWith('.js')) new (require('node:vm').Script)(read(name));
    }
    return {home,key,token};
  }
  const first=install();
  assert.deepEqual(install(first.home),first);
  const second=install();
  assert.notEqual(second.key,first.key);
  assert.notEqual(second.token,first.token);
});
