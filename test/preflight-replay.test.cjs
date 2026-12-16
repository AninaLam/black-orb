const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const core = require('../extension/core.js');
const source = fs.readFileSync(require.resolve('../extension/adapter.js'), 'utf8');

function fixture({readDisabled = false, activeReader = null} = {}) {
  const state = {menuOpen: false, menuClicks: 0, readClicks: 0, activeClicks: 0};
  function button(name, click = () => {}) {
    return {isConnected: true, disabled: false, getClientRects: () => [{}],
      getAttribute: key => key === 'aria-label' ? name : null, click};
  }
  const read = button('Read aloud', () => state.readClicks++);
  Object.defineProperty(read, 'isConnected', {get: () => state.menuOpen});
  read.getClientRects = () => state.menuOpen ? [{}] : [];
  read.disabled = readDisabled;
  const menu = button('More actions', () => {
    state.menuClicks++;
    state.menuOpen = !state.menuOpen;
  });
  menu.getAttribute = key => key === 'aria-label' ? 'More actions'
    : key === 'aria-expanded' ? String(state.menuOpen) : null;
  const active = activeReader && button(activeReader, () => state.activeClicks++);
  const root = {querySelectorAll: () => [menu]};
  const main = {querySelectorAll: selector => selector === 'button,[role="menuitem"]'
    ? [menu, ...(active ? [active] : [])] : []};
  const document = {
    querySelector: selector => selector === 'main' ? main : null,
    querySelectorAll: selector => selector === 'button,[role="menuitem"]' && state.menuOpen ? [read] : []
  };
  const context = {BlackOrbCore: core, document, location: {pathname: '/c/replay'},
    getComputedStyle: () => ({visibility: 'visible'})};
  vm.runInNewContext(source, context);
  const adapter = new context.BlackOrbAdapter.ChatGPTAdapter();
  const reply = {id: 'completed-reply', complete: true, root};
  adapter.replies = () => [reply];
  return {adapter, state, read, reply};
}

test('replay checks a menu Read Aloud item while open, then closes without starting playback', async () => {
  const f = fixture();
  const reply = await f.adapter.preflightReplay(new AbortController().signal);
  assert.equal(reply, f.reply);
  assert.equal(f.state.menuClicks, 2);
  assert.equal(f.state.menuOpen, false);
  assert.equal(f.read.isConnected, false, 'the item is unavailable after its menu closes');
  assert.equal(f.adapter.ownedMenu, null);
  assert.equal(f.state.readClicks, 0, 'preflight must not begin a second playback');
});

test('replay rejects a disabled menu Read Aloud item and still closes its menu', async () => {
  const f = fixture({readDisabled: true});
  await assert.rejects(f.adapter.preflightReplay(new AbortController().signal), /no working Read Aloud button/);
  assert.equal(f.state.menuClicks, 2);
  assert.equal(f.state.menuOpen, false);
  assert.equal(f.adapter.ownedMenu, null);
  assert.equal(f.state.readClicks, 0);
});

test('replay rejects an already playing native reader without opening or stopping anything', async () => {
  const f = fixture({activeReader: 'Stop reading aloud'});
  await assert.rejects(f.adapter.preflightReplay(new AbortController().signal), /Finish the current recording or reply/);
  assert.equal(f.state.menuClicks, 0);
  assert.equal(f.state.readClicks, 0);
  assert.equal(f.state.activeClicks, 0);
});
