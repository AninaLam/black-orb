const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../extension/core.js');
const {createDiagnostics}=require('../extension/diagnostics.js');
const source=fs.readFileSync(require.resolve('../extension/adapter.js'),'utf8');

function fixture(options={}) {
  const state={now:0,value:0,intervals:new Map(),contexts:[],streams:[],meters:[],rawTraces:[],samplingError:null,pending:[],pendingReject:[],requests:[]};let next=0;
  const diag=createDiagnostics({installedVersion:'0.2.3',now:()=>state.now});
  class Track extends EventTarget {constructor(){super();this.enabled=true;this.muted=false;this.readyState='live';this.stops=0;this.label='PRIVATE DEVICE LABEL';this.deviceId='PRIVATE DEVICE ID';}stop(){this.stops++;this.readyState='ended';this.dispatchEvent(new Event('ended'));}}
  class Stream {constructor(){this.track=new Track();state.streams.push(this);}get active(){return this.track.readyState==='live';}getTracks(){return [this.track];}getAudioTracks(){return [this.track];}}
  class Context extends EventTarget {
    constructor(){super();this.state='suspended';this.currentTime=0;this.sampleRate=48000;this.sources=[];state.contexts.push(this);}
    resume(){if(options.resumeError)return Promise.reject(options.resumeError);if(options.pendingResume)return new Promise(resolve=>{this.resolveResume=()=>{if(this.state!=='closed')this.state='running';resolve();};});this.state='running';return Promise.resolve();}
    close(){this.state='closed';this.dispatchEvent(new Event('statechange'));return Promise.resolve();}
    createMediaStreamSource(stream){const node={stream,connections:[],connect(other){this.connections.push(other);},disconnect(){this.disconnected=true;}};this.sources.push(node);return node;}
    createAnalyser(){return {fftSize:2048,getFloatTimeDomainData(array){if(state.samplingError)throw state.samplingError;array.fill(state.value);}};}
  }
  const navigator={mediaDevices:{getUserMedia:constraints=>{state.requests.push(constraints);if(options.openError)return Promise.reject(options.openError);if(options.pendingOpen)return new Promise((resolve,reject)=>{state.pending.push(resolve);state.pendingReject.push(reject);});return Promise.resolve(new Stream());}}};
  const sandbox={BlackOrbCore:core,BlackOrbDiagnostics:{record(phase,details){state.rawTraces.push({phase,details});diag.record(phase,details);}},navigator,AudioContext:Context,
    DOMException,Float32Array,performance:{now:()=>state.now},setInterval:fn=>{const id=++next;state.intervals.set(id,fn);return id;},clearInterval:id=>state.intervals.delete(id)};
  vm.runInNewContext(source,sandbox);
  const mic=new sandbox.BlackOrbAdapter.Microphone(sample=>state.meters.push(sample));
  const step=(value=0,ms=40)=>{state.value=value;state.now+=ms;for(const context of state.contexts)if(context.state==='running')context.currentTime+=ms/1000;for(const fn of [...state.intervals.values()])fn();};
  return {mic,state,diag,Stream,step,lastMeter:()=>state.meters.at(-1),listen(signal=new AbortController().signal){let finished=false;const promise=mic.listen(5,signal).then(()=>{finished=true;return null;},error=>error);return {promise,get finished(){return finished;}};}};
}

test('eight seconds of zero samples warns without ending dictation or claiming speech',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);const listening=f.listen();
  for(let i=0;i<199;i++)f.step();assert.equal(f.lastMeter().noSignal,false);
  f.step();assert.equal(f.lastMeter().noSignal,true);assert.equal(f.lastMeter().signalStatus,'missing');assert.equal(f.lastMeter().signalReceived,false);
  assert.equal(f.lastMeter().streamActive,true);assert.equal(f.lastMeter().heard,false);assert.equal(listening.finished,false);assert.equal(f.state.intervals.size,1);
  const signals=f.diag.snapshot().events.filter(event=>event.phase==='mic.signal');assert.deepEqual(signals.map(event=>event.details.signalTransition),['periodic','missing']);
  assert.equal(signals.at(-1).details.sampleTicks,200);assert.equal(signals.at(-1).details.sampleCount,409600);
  f.mic.stop();assert.equal((await listening.promise).name,'AbortError');assert.equal(f.lastMeter().noSignal,false);assert.equal(f.lastMeter().signalStatus,'closed');
});

test('signal restoration distinguishes nonzero input from speech and exposes the label only to UI',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);assert.equal(f.lastMeter().inputLabel,'PRIVATE DEVICE LABEL');const listening=f.listen();
  for(let i=0;i<200;i++)f.step();f.step(.000001);
  assert.equal(f.lastMeter().noSignal,false);assert.equal(f.lastMeter().signalReceived,true);assert.equal(f.lastMeter().speech,false);assert.equal(f.lastMeter().heard,false);
  assert.equal(f.diag.snapshot().events.at(-1).details.signalTransition,'restored');
  assert.ok(!JSON.stringify(f.state.rawTraces).includes('PRIVATE'));assert.ok(!JSON.stringify(f.diag.snapshot()).includes('PRIVATE'));
  f.mic.stop();await listening.promise;assert.equal(f.lastMeter().inputLabel,'');
});

test('normal diagnostics emit no more than once per five seconds after first signal',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);const listening=f.listen();
  for(let i=0;i<375;i++)f.step(.001);
  const signals=f.diag.snapshot().events.filter(event=>event.phase==='mic.signal');assert.equal(signals.length,3);assert.equal(signals[0].details.signalTransition,'first');
  for(let i=1;i<signals.length;i++)assert.ok(signals[i].at-signals[i-1].at>=5000);
  assert.equal(f.diag.snapshot().current.phase,'mic.listening');f.mic.stop();await listening.promise;
});

test('accepted speech still requires the unchanged full five-second pause',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);const listening=f.listen();
  for(let i=0;i<10;i++)f.step(.02);assert.equal(f.lastMeter().heard,true);assert.ok(Math.abs(f.lastMeter().threshold-.0096)<1e-12);
  for(let i=0;i<124;i++)f.step();assert.equal(listening.finished,false);
  f.step();assert.equal(await listening.promise,null);assert.equal(listening.finished,true);assert.equal(f.state.intervals.size,0);f.mic.stop();
});

test('sampling exceptions reject cleanly and remove the repeating timer',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);const listening=f.listen();
  f.state.samplingError=new DOMException('PRIVATE DEVICE ERROR','InvalidStateError');f.step();
  const error=await listening.promise;assert.equal(error.code,'microphone_sampling_failed');assert.equal(f.state.intervals.size,0);assert.equal(f.lastMeter().signalStatus,'error');
  assert.ok(!JSON.stringify(f.diag.snapshot()).includes('PRIVATE'));f.mic.stop();
});

test('nonfinite analyser values produce a typed error rather than an endless apparent zero meter',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);const listening=f.listen();f.step(NaN);
  assert.equal((await listening.promise).code,'microphone_invalid_samples');assert.equal(f.state.intervals.size,0);f.mic.stop();
});

test('disconnected tracks and interrupted contexts produce distinct lifecycle errors',async()=>{
  for(const kind of ['track','context']) {
    const f=fixture();await f.mic.open(new AbortController().signal);const listening=f.listen();
    if(kind==='track'){f.mic.track.readyState='ended';f.mic.track.dispatchEvent(new Event('ended'));}
    else {f.mic.context.state='interrupted';f.mic.context.dispatchEvent(new Event('statechange'));}
    assert.equal((await listening.promise).code,kind==='track'?'microphone_track_ended':'microphone_context_interrupted');
    assert.equal(f.state.intervals.size,0);const errors=f.diag.snapshot().events.filter(event=>event.phase==='mic.error').length;f.mic.stop();
    assert.equal(f.diag.snapshot().events.filter(event=>event.phase==='mic.error').length,errors,'own close is not a second failure');
  }
});

test('muted or disabled live tracks are reported without pretending their active stream contains speech',async()=>{
  const f=fixture();await f.mic.open(new AbortController().signal);f.mic.track.muted=true;f.mic.track.enabled=false;const listening=f.listen();f.step();
  assert.equal(f.lastMeter().trackMuted,true);assert.equal(f.lastMeter().trackEnabled,false);assert.equal(f.lastMeter().signalReceived,false);assert.equal(f.lastMeter().heard,false);
  f.mic.stop();await listening.promise;
});

test('real DOMException permission and resume failures retain typed errors and clean resources',async()=>{
  const denied=fixture({openError:new DOMException('PRIVATE permission message','NotAllowedError')});
  await assert.rejects(denied.mic.open(new AbortController().signal),{code:'microphone_permission_denied'});assert.equal(denied.state.contexts.length,0);
  const resumed=fixture({resumeError:new DOMException('PRIVATE resume message','InvalidStateError')});
  await assert.rejects(resumed.mic.open(new AbortController().signal),{code:'microphone_open_failed'});
  assert.equal(resumed.state.streams[0].track.stops,1);assert.equal(resumed.state.contexts[0].state,'closed');assert.equal(resumed.mic.stream,null);
  assert.ok(!JSON.stringify([...denied.state.rawTraces,...resumed.state.rawTraces]).includes('PRIVATE'));
});

test('late getUserMedia after Stop closes only its old stream and cannot clear a new owner',async()=>{
  const f=fixture({pendingOpen:true}),oldController=new AbortController();
  const old=f.mic.open(oldController.signal).then(()=>null,error=>error);oldController.abort();f.mic.stop();
  const newer=f.mic.open(new AbortController().signal);const currentStream=new f.Stream();f.state.pending[1](currentStream);await newer;
  const oldStream=new f.Stream();f.state.pending[0](oldStream);assert.equal((await old).name,'AbortError');
  assert.equal(oldStream.track.stops,1);assert.equal(currentStream.track.stops,0);assert.equal(f.mic.stream,currentStream);assert.equal(f.mic.context.state,'running');f.mic.stop();
});

test('cancellation during pending resume stops the stream without waiting for that resume',async()=>{
  const f=fixture({pendingResume:true}),controller=new AbortController();const work=f.mic.open(controller.signal).then(()=>null,error=>error);
  await core.delay(0);assert.equal(f.state.contexts.length,1);controller.abort();
  assert.equal((await work).name,'AbortError');assert.equal(f.state.streams[0].track.stops,1);assert.equal(f.state.contexts[0].state,'closed');
  f.state.contexts[0].resolveResume();await Promise.resolve();assert.equal(f.state.contexts[0].sources.length,0);assert.equal(f.mic.stream,null);
});

test('late permission rejection after Stop cannot mislabel the newer microphone owner as failed',async()=>{
  const f=fixture({pendingOpen:true}),oldController=new AbortController();const old=f.mic.open(oldController.signal).then(()=>null,error=>error);
  oldController.abort();f.mic.stop();const current=f.mic.open(new AbortController().signal);const stream=new f.Stream();f.state.pending[1](stream);await current;
  f.state.pendingReject[0](new DOMException('Late denial','NotAllowedError'));assert.equal((await old).name,'AbortError');
  assert.equal(f.mic.stream,stream);assert.ok(!f.diag.snapshot().events.some(event=>event.phase==='mic.error'));f.mic.stop();
});

test('a browser-origin AbortError is an open failure when the caller did not cancel',async()=>{
  const f=fixture({openError:new DOMException('Device changed','AbortError')});
  await assert.rejects(f.mic.open(new AbortController().signal),{code:'microphone_open_failed'});
  assert.equal(f.diag.snapshot().lastFailure.phase,'mic.error');
});

test('persisted microphone diagnostics exclude labels, device IDs, words, and sample arrays',async()=>{
  let saved;const storage={async get(){return {};},async set(value){saved=value;}};const diag=createDiagnostics({storage});await diag.ready;
  diag.record('mic.signal',{rms:.01,peak:.03,threshold:.0096,noiseFloor:.003,sampleTicks:125,sampleCount:256000,signalReceived:true,signalAgeMs:0,noSignal:false,trackMuted:false,trackEnabled:true,trackState:'live',contextState:'running',signalStatus:'received',inputLabel:'PRIVATE LABEL',deviceId:'PRIVATE ID',label:'PRIVATE LABEL',transcript:'PRIVATE WORDS',samples:[.1,.2],audio:new Float32Array(10)});
  await diag.flush();const data=JSON.stringify({saved,snapshot:diag.snapshot()});assert.ok(!data.includes('PRIVATE'));assert.ok(!('samples' in diag.snapshot().events[0].details));
  assert.equal(diag.snapshot().events[0].details.rms,.01);assert.equal(diag.snapshot().events[0].details.trackEnabled,true);
});
