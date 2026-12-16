const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const core = require('../../extension/core.js');
const {webcrypto, randomUUID} = require('node:crypto');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

function fixture(transport) {
  const requests = [], notes = [], intervals = new Map();
  let intervalID = 0, contextCloses = 0, clearedPictures = 0;
  const video = {paused:false, pause() { this.paused = true; }};
  const context = {
    state:'running',
    async close() { this.state = 'closed'; contextCloses++; },
  };
  const sandbox = {
    BlackOrbCore:core, AbortController, crypto:webcrypto,
    window:{postMessage() {}}, location:{origin:'https://chatgpt.com'},
    chrome:{runtime:{async sendMessage(message) {
      requests.push(message);
      return {ok:true, data:await transport(message)};
    }}},
    setInterval(callback, period) {
      const id = ++intervalID; intervals.set(id, {callback, period}); return id;
    },
    clearInterval(id) { intervals.delete(id); },
    AudioContext:function() { return context; },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/face.js'), 'utf8'), sandbox);
  const face = new sandbox.BlackOrbFace({
    $:() => video, faceNote(note) { notes.push(note); }, clearListener() { clearedPictures++; },
  });
  face.context = context;
  return {
    face, requests, notes, intervals, video, context,
    get contextCloses() { return contextCloses; },
    get clearedPictures() { return clearedPictures; },
  };
}

function renderer({admission, listening, released = () => true} = {}) {
  let owner = null; const cancelled = new Set();
  return {
    get owner() { return owner; },
    async request(message) {
      const {path, method, session, body} = message;
      if (path === '/health') {
        assert.equal(method, 'GET');
        return {load:{busy:false}, occupied:false, portraitRegistered:true};
      }
      if (path === '/session' && method === 'POST') {
        assert.equal(owner, null);
        assert.equal(body.sessionId, session);
        assert.equal(body.portrait, 'local-portrait');
        if (admission) await admission.promise;
        if(cancelled.has(session))throw Object.assign(new Error('session_ended'),{code:'session_ended'});
        owner = session;
        return {state:'ready'};
      }
      if (path === '/session' && method === 'GET') {
        assert.equal(session, owner, 'readiness must address the exact owned lease');
        return {state:'ready'};
      }
      if (path === '/session' && method === 'DELETE') {
        if(!owner && admission){cancelled.add(session);return {state:'closed',confirmed:true};}
        assert.equal(session, owner, 'cleanup must address the exact owned lease');
        if (!released()) return {state:'closing', confirmed:false};
        owner = null;
        return {state:'closed', confirmed:true};
      }
      if (path === '/listening' && method === 'POST') {
        assert.equal(session, owner);
        assert.equal(body.enabled, true);
        return {state:'listening'};
      }
      if (path === '/listening' && method === 'GET') {
        assert.equal(session, owner);
        if (listening) return listening.promise;
        return {state:'held', locked:true, sequence:0, frames:[]};
      }
      assert.fail(`Unexpected request: ${method} ${path}`);
    },
  };
}

const calls = (f, method, path) => f.requests.filter(item => item.method === method && item.path === path);

test('two Face connections reuse one lease and recheck readiness with the exact owner', async () => {
  const backend = renderer();
  const f = fixture(message => backend.request(message));
  const controller = new AbortController();
  try {
    await f.face.connect(controller.signal);
    const firstLease = f.face.session;
    assert.ok(firstLease);
    assert.equal(backend.owner, firstLease);
    await f.face.connect(controller.signal);
    assert.equal(f.face.session, firstLease);
    assert.equal(calls(f, 'POST', '/session').length, 1);
    assert.equal(calls(f, 'GET', '/health').length, 1);
    assert.equal(calls(f, 'GET', '/session').length, 1);
    assert.equal(calls(f, 'GET', '/session')[0].session, firstLease);
    assert.equal(calls(f, 'POST', '/listening').length, 1);
    const result = await f.face.cancel();
    assert.equal(result.ok, true);
    assert.equal(calls(f, 'DELETE', '/session').length, 1);
    assert.equal(calls(f, 'DELETE', '/session')[0].session, firstLease);
    assert.equal(backend.owner, null);
    assert.equal(f.face.session, null);
    assert.equal(f.contextCloses, 1);
  } finally {
    controller.abort();
    await f.face.cancel();
  }
});

test('an unconfirmed release retains the lease until its exact cleanup receipt arrives', async () => {
  let confirmed = false;
  const backend = renderer({released:() => confirmed});
  const f = fixture(message => backend.request(message));
  const controller = new AbortController();
  try {
    await f.face.connect(controller.signal);
    const lease = f.face.session;
    f.face.job = randomUUID();
    const job = f.face.job;
    await assert.rejects(f.face.release(), /cleanup is still pending/);
    assert.equal(f.face.session, lease);
    assert.equal(f.face.job, job);
    assert.equal(backend.owner, lease);
    confirmed = true;
    await f.face.release();
    assert.equal(f.face.session, null);
    assert.equal(f.face.job, null);
    assert.equal(backend.owner, null);
    assert.ok(calls(f, 'DELETE', '/session').every(item => item.session === lease));
  } finally {
    confirmed = true; controller.abort();
    await f.face.cancel();
  }
});

test('End during an in-flight claim immediately cancels that exact lease and awaits its result', async () => {
  const admission = deferred(), backend = renderer({admission});
  const f = fixture(message => backend.request(message));
  const controller = new AbortController();
  const connection = f.face.connect(controller.signal);
  const rejectedConnection = assert.rejects(connection, {name:'AbortError'});
  await core.until(() => calls(f, 'POST', '/session').length === 1, {every:1, timeout:1000});
  const lease = f.face.session;
  controller.abort();
  let cleanupFinished = false;
  const cleanup = f.face.cancel().then(result => { cleanupFinished = true; return result; });
  await core.delay(0);
  assert.equal(cleanupFinished, false);
  assert.equal(calls(f, 'DELETE', '/session').length, 1);
  assert.equal(calls(f, 'DELETE', '/session')[0].session, lease);
  assert.equal(f.face.session, lease);
  admission.resolve();
  await rejectedConnection;
  const result = await cleanup;
  assert.equal(result.ok, true);
  assert.equal(calls(f, 'DELETE', '/session').length, 2);
  assert.ok(calls(f, 'DELETE', '/session').every(call=>call.session===lease));
  assert.equal(calls(f, 'POST', '/listening').length, 0);
  assert.equal(backend.owner, null);
  assert.equal(f.face.session, null);
  assert.equal(f.face.connectionTask, null);
});

test('End stops the listening pump immediately and suppresses a late poll error during cleanup', async () => {
  const listening = deferred(), backend = renderer({listening});
  const f = fixture(message => backend.request(message));
  const controller = new AbortController();
  await f.face.connect(controller.signal);
  const listener = f.face.listenerController;
  const listenerTimer = f.face.listenerTimer, heartbeat = f.face.heartbeat;
  const playback = deferred(); f.face.task = playback.promise;
  f.face.listenerQueue = [{image:{}}];
  let failures = 0, cleanupFinished = false;
  f.face.onFailure = () => { failures++; };
  const cleanup = f.face.cancel().then(result => { cleanupFinished = true; return result; });
  assert.equal(listener.signal.aborted, true);
  assert.equal(f.intervals.has(listenerTimer), false);
  assert.equal(f.intervals.has(heartbeat), false);
  assert.equal(f.face.listenerQueue.length, 0);
  assert.equal(f.video.paused, true);
  listening.reject(new Error('Late disconnected poll'));
  await f.face.listenerTask;
  assert.equal(failures, 0);
  assert.equal(cleanupFinished, false);
  assert.equal(calls(f, 'DELETE', '/session').length, 0);
  playback.resolve();
  const result = await cleanup;
  assert.equal(result.ok, true);
  assert.equal(backend.owner, null);
  assert.equal(f.clearedPictures, 1);
  controller.abort();
});


test('Start permits a GPU-only preflight spike and asks bridge to settle; idle readiness still reports it',async()=>{
  const backend=renderer(),f=fixture(message=>message.path==='/health'?{load:{busy:true,reason:'gpu_busy',gpuPercent:75},portraitRegistered:true,occupied:false}:backend.request(message));
  await assert.rejects(f.face.ready(new AbortController().signal),{code:'gpu_busy'});
  assert.equal(calls(f,'POST','/session').length,0);
  await f.face.connect(new AbortController().signal);
  assert.equal(calls(f,'POST','/session')[0].body.settleAfterBusy,true);
  assert.ok(f.notes.some(note=>note.includes('settle')));await f.face.cancel();
});

for(const [status,code] of [
  [{load:{busy:true,reason:'gpu_busy'},occupied:true,portraitRegistered:true},'occupied'],
  [{load:{busy:true,reason:'gpu_busy'},cleanupPending:true,portraitRegistered:true},'occupied'],
  [{load:{busy:true,reason:'load_unknown'},portraitRegistered:true},'load_unknown'],
  [{load:{busy:true,reason:'blender_busy'},portraitRegistered:true},'blender_busy'],
  [{portraitRegistered:true},'load_unknown'],
])test(`Start does not request admission for ${code}`,async()=>{
  const f=fixture(async()=>status);await assert.rejects(f.face.connect(new AbortController().signal),{code});
  assert.equal(calls(f,'POST','/session').length,0);
});

test('Face request preserves the typed bridge refusal for diagnostics',async()=>{
  const sandbox={BlackOrbCore:core,chrome:{runtime:{sendMessage:async()=>({ok:false,error:'GPU stayed busy',code:'gpu_busy'})}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/face.js'),'utf8'),sandbox);
  const face=new sandbox.BlackOrbFace({$:()=>({})});await assert.rejects(face.request('/session','POST'),{code:'gpu_busy'});
});
