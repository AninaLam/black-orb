const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../extension/core.js');
function harness(options={},overrides={}) {
  const state={stopClicks:0,cancelClicks:0,controls:[],listeners:new Set(),traces:[],posted:[]};
  function makeButton(name,click=()=>{}) {return {name,isConnected:true,disabled:false,pressed:null,getClientRects:()=>[{}],getAttribute(key){return key==='aria-label'?this.name:key==='aria-pressed'?this.pressed:null;},click};}
  const main={isConnected:true,querySelectorAll:()=>state.controls};
  const read=makeButton('Read aloud');read.pressed='false';
  const reply={isConnected:true,querySelectorAll:()=>[read]};
  const dictate=makeButton('Dictate');state.controls=[dictate];
  const location={pathname:'/c/test',origin:'https://chatgpt.com'};
  const window={addEventListener:(_,fn)=>state.listeners.add(fn),removeEventListener:(_,fn)=>state.listeners.delete(fn),postMessage(data){
    state.posted.push(data);
    if(data.command==='arm')for(const fn of state.listeners)fn({source:window,origin:location.origin,data:{...data,direction:'event',event:'armed'}});
  }};
  const context={BlackOrbCore:overrides.core||core,Date:overrides.Date||Date,BlackOrbDiagnostics:{record:(phase,details)=>state.traces.push({phase,details})},document:{querySelector:selector=>selector==='main'?main:null},location,window,crypto:{randomUUID:()=>String(Math.random())},getComputedStyle:()=>({visibility:'visible'})};
  vm.createContext(context);vm.runInContext(fs.readFileSync(require.resolve('../extension/adapter.js'),'utf8'),context);
  const adapter=new context.BlackOrbAdapter.ChatGPTAdapter({cancelEvery:1,cancelIdle:3,cancelTimeout:100,...options});
  adapter.draft=()=>'';adapter.composer=()=>({});adapter.generationActive=()=>false;adapter.replies=()=>[{root:reply}];
  return {state,makeButton,main,read,reply,dictate,adapter,location,window};
}
test('a new empty modern chat can start before its first answer has a Read Aloud button',async()=>{
  const h=harness();h.adapter.replies=()=>[];
  await h.adapter.preflight(new AbortController().signal);
  assert.equal(h.adapter.recording,false);
});
test('Stop cancels Dictate whose native controls appear after abort',async()=>{
  const h=harness(),controller=new AbortController();
  const work=h.adapter.startDictation(controller.signal).catch(error=>error.name);
  controller.abort();const stopped=h.adapter.cancel();
  await core.delay(5);
  h.state.controls=[h.makeButton('Cancel dictation',()=>{h.state.cancelClicks++;h.state.controls=[h.dictate];})];
  assert.equal(await work,'AbortError');
  assert.equal((await stopped).ok,true);assert.equal(h.state.cancelClicks,1);assert.equal(h.adapter.recording,false);
});
test('Stop waits through disabled loading and stops only its owned reply',async()=>{
  const h=harness(),controller=new AbortController();
  h.read.click=()=>{
    if(h.read.name==='Read aloud'){h.read.name='Loading audio…';h.read.disabled=true;}
    else {h.state.stopClicks++;h.read.name='Read aloud';h.read.disabled=false;h.read.pressed='false';}
  };
  const work=h.adapter.readAloud({root:h.reply},controller.signal,()=>{}).catch(error=>error.name);
  while(h.read.name!=='Loading audio…')await core.delay(1);
  controller.abort();const stopped=h.adapter.cancel();
  assert.equal(h.adapter.cancel(),stopped);
  await core.delay(5);assert.equal(h.state.stopClicks,0);
  h.read.name='Stop reading aloud';h.read.disabled=false;h.read.pressed='true';
  assert.equal(await work,'AbortError');assert.equal((await stopped).ok,true);assert.equal(h.state.stopClicks,1);
  assert.equal(h.adapter.nativePlayback,null);
});
test('Stop during active native playback confirms idle after a single stop click',async()=>{
  const h=harness();h.read.name='Stop reading aloud';h.read.pressed='true';
  h.read.click=()=>{h.state.stopClicks++;h.read.name='Read aloud';h.read.pressed='false';};
  h.adapter.nativePlayback={control:h.read,root:h.reply,route:h.location.pathname,seenActive:true,stopClicked:false};
  assert.equal((await h.adapter.cancel()).ok,true);assert.equal(h.state.stopClicks,1);
});
test('unchanged idle before delayed startup is not a receipt; timeout requires reload',async()=>{
  const h=harness({cancelTimeout:12});
  h.adapter.nativePlayback={control:h.read,root:h.reply,route:h.location.pathname,seenActive:false,stopClicked:false};
  const result=await h.adapter.cancel();assert.equal(result.requiresReload,true);
  await assert.rejects(h.adapter.preflight(new AbortController().signal),/Reload this tab/);
  assert.equal(h.state.stopClicks,0);
});
test('a route change never cancels a recording owned by the new chat',async()=>{
  const h=harness();
  h.adapter.dictation={root:h.main,route:'/c/old',seenActive:true};
  h.state.controls=[h.makeButton('Cancel dictation',()=>h.state.cancelClicks++)];
  assert.equal((await h.adapter.cancel()).requiresReload,true);assert.equal(h.state.cancelClicks,0);
});
test('the turn task and tab lock remain held until asynchronous native cleanup finishes',async()=>{
  let finish,preflights=0;
  const adapter={async preflight(signal){preflights++;await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Stopped','AbortError')),{once:true}));},cancel:()=>new Promise(resolve=>finish=resolve)};
  const mic={setPause(){},stop(){}};
  const loop=new core.TurnLoop(adapter,mic);
  const work=loop.start();loop.stop();
  assert.equal(loop.state,'stopping');assert.equal(loop.start(),work);assert.equal(preflights,1);
  finish({ok:true});await work;assert.equal(loop.state,'paused');assert.equal(loop.task,null);
});
test('errors wait for native cleanup before reporting a settled microphone state',async()=>{
  let finish;
  const seen=[];
  const adapter={async preflight(){throw new Error('Native start failed');},cancel:()=>new Promise(resolve=>finish=resolve)};
  const loop=new core.TurnLoop(adapter,{setPause(){},stop(){}},state=>seen.push(state));
  const work=loop.start();while(!finish)await core.delay(1);
  assert.equal(loop.state,'stopping');assert.ok(!seen.some(x=>x.state==='error'));
  finish({ok:true});await work;assert.equal(loop.state,'error');assert.equal(seen.at(-1).detail,'Native start failed');
});
test('uncertain cleanup exposes native uncertainty and blocks later starts',async()=>{
  let starts=0;
  const seen=[];
  const adapter={async preflight(){starts++;throw new Error('Native start failed');},async cancel(){throw new Error('Cleanup failed');}};
  const loop=new core.TurnLoop(adapter,{setPause(){},stop(){}},state=>seen.push(state));
  await loop.start();assert.equal(seen.at(-1).nativeUncertain,true);assert.equal(seen.at(-1).requiresReload,true);
  await loop.start();assert.equal(starts,1);
});
test('stopping during transcription waits for the late stable draft and never sends it',async()=>{
  const h=harness({cancelTimeout:2000});
  let draft='',resolved=false,sendClicks=0;
  h.adapter.draft=()=>draft;
  const send=h.makeButton('Send',()=>sendClicks++);send.disabled=true;
  h.state.controls=[h.dictate,send];
  h.adapter.dictation={root:h.main,route:h.location.pathname,seenActive:true,finishing:true,cancelClicked:false};
  h.adapter.recording=true;
  const stopped=h.adapter.cancel().then(result=>{resolved=true;return result;});
  await core.delay(25);assert.equal(resolved,false);assert.equal(h.adapter.recording,true);
  draft='The old transcript arrived after Stop.';send.disabled=false;
  await core.delay(25);assert.equal(resolved,false);
  assert.equal((await stopped).ok,true);assert.equal(sendClicks,0);assert.equal(draft,'The old transcript arrived after Stop.');
  await assert.rejects(h.adapter.preflight(new AbortController().signal),/words in the message box/);
});
test('an idle Dictate button with no finished transcript times out instead of unlocking',async()=>{
  const h=harness({cancelTimeout:12});
  h.adapter.dictation={root:h.main,route:h.location.pathname,seenActive:true,finishing:true,cancelClicked:false};
  const result=await h.adapter.cancel();
  assert.equal(result.requiresReload,true);assert.equal(result.pendingTranscript,true);assert.equal(result.nativeUncertain,false);assert.equal(result.code,'transcript_unconfirmed');
  assert.match(result.message,/recording stopped.*transcript completion/);
  assert.equal((await h.adapter.cancel()).code,'transcript_unconfirmed','later cleanup keeps its specific latched reason');
  await assert.rejects(h.adapter.preflight(new AbortController().signal),/Reload this tab/);
  assert.equal(h.state.traces.at(-1).phase,'native.cleanup.error');
  assert.equal(h.state.traces.at(-1).details.pendingTranscript,true);
});

test('a late draft that disappears before settling still requires reload and is never sent',async()=>{
  const h=harness({cancelTimeout:80});let draft='',sendClicks=0;
  const send=h.makeButton('Send',()=>sendClicks++);send.disabled=true;
  h.state.controls=[h.dictate,send];h.adapter.draft=()=>draft;
  h.adapter.dictation={root:h.main,route:h.location.pathname,seenActive:true,finishing:true,cancelClicked:false};
  const work=h.adapter.cancel();
  await core.delay(10);draft='PRIVATE TRANSCRIPT';send.disabled=false;
  await core.delay(10);draft='';send.disabled=true;
  const result=await work;
  assert.equal(result.code,'transcript_unconfirmed');assert.equal(result.nativeUncertain,false);assert.equal(result.requiresReload,true);assert.equal(sendClicks,0);
  assert.ok(h.adapter.dictation,'unfinished operation remains owned');
  assert.ok(!JSON.stringify(h.state.traces).includes('PRIVATE TRANSCRIPT'));
});

test('active native recording and a disconnected owned root stay classified as native uncertainty',async()=>{
  for(const kind of ['active','disconnected']) {
    const h=harness({cancelTimeout:12});
    h.adapter.dictation={root:h.main,route:h.location.pathname,seenActive:true,finishing:true,cancelClicked:false};
    if(kind==='active')h.state.controls=[h.makeButton('Submit dictation')];
    else h.main.isConnected=false;
    const result=await h.adapter.cancel();
    assert.equal(result.code,'native_cleanup_timeout',kind);assert.equal(result.nativeUncertain,true,kind);assert.equal(result.pendingTranscript,false,kind);
  }
});

test('pending transcription never hides an unconfirmed native playback',async()=>{
  const h=harness({cancelTimeout:12});
  h.adapter.dictation={root:h.main,route:h.location.pathname,seenActive:true,finishing:true,cancelClicked:false};
  h.adapter.nativePlayback={control:h.read,root:h.reply,route:h.location.pathname,seenActive:false,stopClicked:false};
  const result=await h.adapter.cancel();
  assert.equal(result.nativeUncertain,true);assert.equal(result.pendingTranscript,false);assert.equal(result.code,'native_cleanup_timeout');
});

test('dictation progress is bounded to once per second and exposes only control booleans and elapsed time',()=>{
  let now=1000;class Clock extends Date {static now(){return now;}}
  const h=harness({}, {Date:Clock});h.adapter.draft=()=>'PRIVATE QUESTION';
  const operation={root:h.main,route:h.location.pathname,phaseBegan:900,finishing:true};
  h.adapter.dictationTrace('dictation.progress',operation);
  now=1900;h.adapter.dictationTrace('dictation.progress',operation);
  now=2000;h.adapter.dictationTrace('dictation.progress',operation);
  assert.equal(h.state.traces.length,2);assert.equal(h.state.traces[1].details.elapsedMs,1100);
  assert.equal(h.state.traces[0].details.hasDraft,true);assert.equal(h.state.traces[0].details.ownedRootConnected,true);
  assert.ok(Object.values(h.state.traces[0].details).every(value=>['boolean','number'].includes(typeof value)));
  assert.ok(!JSON.stringify(h.state.traces).includes('PRIVATE QUESTION'));
});

test('native dictation startup timeout carries a concrete error code and redacted state',async()=>{
  const fakeCore={...core,async until(read,options){assert.equal(options.timeout,15000);await read();throw new Error(options.message);}};
  const h=harness({}, {core:fakeCore});
  await assert.rejects(h.adapter.startDictation(new AbortController().signal),{code:'dictation_start_timeout'});
  assert.equal(h.state.traces.at(-1).phase,'dictation.error');assert.equal(h.state.traces.at(-1).details.code,'dictation_start_timeout');
  assert.equal(h.state.traces.at(-1).details.dictateEnabled,true);
});

test('empty native transcription timeout retains its concrete code and cancellation distinguishes the idle recording',async()=>{
  const fakeCore={...core,async until(read,options){assert.equal(options.timeout,60000);assert.equal(!!(await read()),false);throw new Error(options.message);}};
  const h=harness({cancelTimeout:12}, {core:fakeCore});
  const send=h.makeButton('Send');send.disabled=true;
  const finish=h.makeButton('Submit dictation',()=>{h.state.controls=[h.dictate,send];});
  h.state.controls=[finish];h.adapter.dictation={root:h.main,route:h.location.pathname,seenActive:true,finishing:false,cancelClicked:false};
  await assert.rejects(h.adapter.finishDictation(new AbortController().signal),{code:'transcript_timeout'});
  assert.equal(h.state.traces.find(event=>event.phase==='dictation.finish').details.activeDictationControl,true);
  assert.equal(h.state.traces.find(event=>event.phase==='dictation.finish').details.submitControl,true);
  assert.equal(h.state.traces.find(event=>event.phase==='dictation.finish').details.stopControl,false);
  const error=h.state.traces.at(-1);assert.equal(error.phase,'dictation.error');assert.equal(error.details.code,'transcript_timeout');
  assert.equal(error.details.hasDraft,false);assert.equal(error.details.sendEnabled,false);assert.equal(error.details.dictateEnabled,true);
  const result=await h.adapter.cancel();assert.equal(result.code,'transcript_unconfirmed');assert.equal(result.nativeUncertain,false);
});

test('native end releases the owned player',async()=>{
  {
    const h=harness();let played=0;
    h.read.click=()=>{const token=h.state.posted[0].token;for(const event of ['playing','ended'])for(const listener of h.state.listeners)listener({source:h.window,origin:h.location.origin,data:{channel:'black-orb-media-v1',direction:'event',token,event}});};
    await h.adapter.readAloud({root:h.reply},new AbortController().signal,()=>played++);
    assert.equal(played,1);
    assert.deepEqual(h.state.posted.map(message=>message.command),['arm','release']);
    assert.equal(h.adapter.playback,null);assert.equal(h.adapter.nativePlayback,null);

  }
});
