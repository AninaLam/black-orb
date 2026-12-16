const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture() {
  const events = [], intervals = new Map();
  let listener, nextInterval = 0;
  class Media {
    constructor() { this.handlers = new Map(); this.paused = true; this.ended = false; }
    addEventListener(name, fn, options = false) { const list = this.handlers.get(name) || []; list.push({fn, capture:typeof options === 'boolean' ? options : !!options.capture}); this.handlers.set(name, list); }
    removeEventListener(name, fn, options = false) { const capture=typeof options === 'boolean' ? options : !!options.capture;const list=(this.handlers.get(name)||[]).filter(item=>item.fn!==fn||item.capture!==capture);if(list.length)this.handlers.set(name,list);else this.handlers.delete(name); }
    dispatch(name) { const list=[...(this.handlers.get(name)||[])];for(const capture of [true,false])for(const item of list)if(item.capture===capture&&(this.handlers.get(name)||[]).includes(item))item.fn({type:name,target:this,isTrusted:false}); }
    play() { this.paused = false; this.dispatch('playing'); return Promise.resolve(); }
    pause() { this.paused = true; this.dispatch('pause'); }
  }
  class Video extends Media {}
  const window = {addEventListener: (name, fn) => { listener = fn; }, postMessage: event => events.push(event)};
  const context = {window, location: {origin: 'https://chatgpt.com'}, HTMLMediaElement: Media,
    HTMLVideoElement: Video, DOMException,
    setInterval(fn) { const id = ++nextInterval; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); }};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/media-observer.js'), 'utf8'), context);
  return {Media, events, intervals, poll: () => [...intervals.values()].forEach(fn => fn()),
    send(command, token = 'owned-replay') {
      listener({source: window, origin: 'https://chatgpt.com', data: {
        channel: 'black-orb-media-v1', direction: 'command', token, command
      }});
    }};
}

test('owned native ended property completes once when its event is missed, and release stops polling', async () => {
  const f = fixture();
  f.send('arm');
  const owned = new f.Media(), unrelated = new f.Media();
  await owned.play();
  await unrelated.play();
  unrelated.ended = true;
  f.poll();
  assert.equal(f.events.filter(event => event.event === 'ended').length, 0,
    'an unrelated player cannot complete the owned reply');

  owned.ended = true;
  owned.dispatch('pause');
  assert.equal(f.events.filter(event => event.event === 'pause').length, 0,
    'native end-associated pause must not turn natural completion into interruption');
  f.poll();
  f.poll();
  owned.dispatch('ended');
  assert.equal(f.events.filter(event => event.event === 'ended').length, 1,
    'polling and a late native event must share one completion receipt');
  assert.equal(f.events.find(event => event.event === 'ended').token, 'owned-replay');
  assert.equal(f.intervals.size, 1);

  const latePoll = [...f.intervals.values()][0];
  f.send('release');
  assert.equal(f.intervals.size, 0);
  assert.equal(owned.handlers.size, 0);
  f.send('arm', 'next-replay');
  latePoll();
  owned.dispatch('ended');
  assert.equal(f.events.filter(event => event.event === 'ended').length, 1,
    'a stale callback cannot complete the next playback session');
});

test('observer latches native ended before an earlier page listener resets its player',async()=>{
  const f=fixture(),owned=new f.Media();let nativeCleanup=0;
  owned.addEventListener('ended',()=>{nativeCleanup++;owned.ended=false;owned.paused=true;owned.dispatch('pause');owned.dispatch('error');});
  f.send('arm');await owned.play();owned.ended=true;owned.dispatch('ended');
  assert.equal(nativeCleanup,1);assert.equal(owned.ended,false);
  assert.equal(f.events.filter(event=>event.event==='ended').length,1);
  assert.equal(f.events.filter(event=>event.event==='pause'||event.event==='error').length,0);
  f.poll();owned.dispatch('ended');assert.equal(f.events.filter(event=>event.event==='ended').length,1);
  f.send('release');assert.equal(owned.handlers.size,1,'only the native page listener remains');assert.equal(f.intervals.size,0);
});

test('observer never treats a synthetic ended event as native completion while media remains live',async()=>{
  const f=fixture(),owned=new f.Media();f.send('arm');await owned.play();owned.dispatch('ended');
  assert.equal(f.events.filter(event=>event.event==='ended').length,0);
  owned.handlers.get('ended')[0].fn({type:'ended',target:{},isTrusted:true});assert.equal(f.events.filter(event=>event.event==='ended').length,0);
  owned.dispatch('error');assert.equal(f.events.filter(event=>event.event==='error').length,1);f.send('release');
});
