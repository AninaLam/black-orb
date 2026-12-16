const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../../extension/core.js');
const tick=()=>core.delay(0);

function fixture({duration=20,frameCallbacks=true,playPending=false,outputLatency=0,continuous=null}={}) {
  let now=1000,position=0,next=0,source,releasePlay;
  const timers=new Map(),frames=new Map(),listeners=new Map(),traces=[],seeks=[];
  const video={duration,hidden:true,paused:true,ended:false,seeking:false,readyState:4,playbackRate:1,playCalls:0,pauseCalls:0,
    addEventListener(name,fn){listeners.set(name,fn);},removeEventListener(name){listeners.delete(name);},load(){},removeAttribute(){},
    pause(){this.paused=true;this.pauseCalls++;},play(){this.playCalls++;this.paused=false;return playPending?new Promise(resolve=>{releasePlay=()=>{this.paused=false;resolve();};}):Promise.resolve();}
  };
  Object.defineProperty(video,'currentTime',{get:()=>position,set:value=>{seeks.push(value);position=value;video.seeking=true;}});
  if(frameCallbacks) {
    video.requestVideoFrameCallback=fn=>{const id=++next;frames.set(id,fn);return id;};
    video.cancelVideoFrameCallback=id=>frames.delete(id);
  }
  const context={state:'running',currentTime:20,destination:{},getOutputTimestamp:()=>({contextTime:context.currentTime-outputLatency,performanceTime:now}),
    createBufferSource(){source={playbackRate:{value:1},starts:[],stopCalls:0,connect(){},disconnect(){},start(...args){this.starts.push(args);},stop(){this.stopCalls++;}};return source;}};
  const sandbox={BlackOrbCore:core,BlackOrbDiagnostics:{record:(phase,details)=>traces.push({phase,details})},window:{},location:{origin:'https://chatgpt.com'},
    URL:{createObjectURL:()=> 'blob:fixture',revokeObjectURL(){}},setInterval:fn=>{const id=++next;timers.set(id,fn);return id;},clearInterval:id=>timers.delete(id),
    AbortController,performance:{now:()=>now}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/face.js'),'utf8'),sandbox);
  const face=new sandbox.BlackOrbFace({$:()=>video,faceNote(){},holdSpeakerFrame(){}});face.context=context;
  const controller=new AbortController();let result,completed=false,played=0;
  const task=face.play({}, {duration},controller.signal,()=>played++,continuous).then(()=>{completed=true;return result=null;},error=>result=error);
  function advance(ms,{audio=true,move=true,present=true,completeSeek=true}={}) {
    now+=ms;if(audio)context.currentTime+=ms/1000;
    if(video.seeking&&completeSeek){video.seeking=false;listeners.get('seeked')?.();}
    if(move&&!video.paused&&!video.seeking)position+=ms/1000;
    if(present&&!video.paused&&!video.seeking)for(const [id,fn] of [...frames]){frames.delete(id);fn(now,{mediaTime:position,presentedFrames:id});}
    for(const fn of [...timers.values()])fn();
  }
  return {face,video,context,controller,traces,seeks,timers,frames,task,advance,
    get source(){return source;},get result(){return result;},get completed(){return completed;},get played(){return played;},
    setPosition:value=>{position=value;},resolvePlay:()=>releasePlay?.(),
    endAudio:()=>{context.currentTime=20+duration+outputLatency;source.onended();},renderAudioEnd:()=>{context.currentTime=20+duration;source.onended();},
    endVideo:()=>{video.ended=true;video.paused=true;listeners.get('ended')?.();}};
}

test('startup jitter and a600ms picture lag recover without restarting or cutting the original audio',async()=>{
  const f=fixture();await tick();assert.equal(f.played,1);
  f.advance(400,{move:false});assert.equal(f.source.stopCalls,0);assert.equal(f.seeks.length,0,'startup grace tolerates an initial lag');
  f.setPosition(.4);f.advance(600);f.advance(100);f.setPosition(f.video.currentTime-.6);
  for(let i=0;i<6;i++)f.advance(100);
  assert.equal(f.seeks.length,1);assert.equal(f.source.stopCalls,0);assert.equal(f.source.starts.length,1);assert.equal(f.source.playbackRate.value,1);assert.equal(f.video.playbackRate,1);
  f.advance(200);assert.ok(Math.abs(f.video.currentTime-(f.context.currentTime-20))<.05);
  f.endAudio();f.endVideo();await f.task;assert.equal(f.completed,true);
});

test('video ahead is held and resumed while the original audio continues at rate1',async()=>{
  const f=fixture();await tick();f.advance(1000);f.setPosition(1.4);f.advance(100,{move:false});
  assert.equal(f.video.paused,true);assert.equal(f.source.stopCalls,0);
  f.advance(300,{move:false});await tick();assert.equal(f.video.paused,false);assert.equal(f.video.playCalls,2);
  assert.equal(f.source.starts.length,1);assert.equal(f.seeks.length,0);f.endAudio();f.endVideo();await f.task;
});

test('audible output timestamp prevents a render-clock lead from falsely seeking the picture',async()=>{
  const f=fixture({outputLatency:.4});await tick();
  for(let i=0;i<25;i++){f.setPosition(Math.max(0,(f.context.currentTime-20)+.1-.4));f.advance(100,{move:false});}
  assert.equal(f.seeks.length,0);assert.equal(f.video.playCalls,1);assert.equal(f.source.stopCalls,0);
  const progress=f.traces.filter(event=>event.phase==='face.playback.progress').at(-1).details;
  assert.ok(Math.abs(progress.renderAudioTime-progress.audioTime-.4)<.001);assert.ok(Math.abs(progress.driftMs)<1);
  f.endAudio();f.endVideo();await f.task;
});

test('seek-rendered still frames cannot hide eight seconds without natural video progress',async()=>{
  const f=fixture();await tick();
  for(let i=0;i<79;i++)f.advance(100,{move:false,present:false});
  assert.equal(f.source.stopCalls,0,'a single lag is not a stall');
  f.advance(100,{move:false,present:false});await f.task;
  assert.equal(f.result.code,'playback_video_stalled');assert.ok(f.source.stopCalls>0);assert.ok(f.seeks.length<=5,'recovery seeks remain rate-limited');
  const fault=f.traces.find(event=>event.phase==='face.playback.error');assert.equal(fault.details.sinceVideoProgressMs,8000);assert.equal(fault.details.contextState,'running');
});

test('context interruption stops safely with its typed state and never reports successful playback',async()=>{
  const f=fixture();await tick();f.context.state='interrupted';f.advance(100);await f.task;
  assert.equal(f.result.code,'playback_context_interrupted');assert.equal(f.completed,false);assert.ok(f.source.stopCalls>0);
  assert.equal(f.traces.find(event=>event.phase==='face.playback.error').details.contextState,'interrupted');
});

test('Stop while video is intentionally held cannot cause a later automatic resume',async()=>{
  const f=fixture();await tick();f.advance(1000);f.setPosition(1.5);f.advance(100,{move:false});assert.equal(f.video.paused,true);
  f.controller.abort();await f.task;f.advance(1000,{move:false});await tick();
  assert.equal(f.result.name,'AbortError');assert.equal(f.video.playCalls,1);assert.equal(f.video.paused,true);assert.equal(f.timers.size,0);assert.equal(f.frames.size,0);
});

test('Stop during a pending initial video play prevents late source start and pauses a late resolution',async()=>{
  const f=fixture({playPending:true});await tick();assert.equal(f.source.starts.length,0);f.controller.abort();await f.task;
  f.resolvePlay();await tick();assert.equal(f.result.name,'AbortError');assert.equal(f.source.starts.length,0);assert.equal(f.video.paused,true);
});

test('an early actual video end waits for the original audio end rather than treating paused as a fault',async()=>{
  const f=fixture();await tick();f.endVideo();f.advance(100);await tick();assert.equal(f.completed,false);assert.equal(f.source.stopCalls,0);
  f.endAudio();await f.task;assert.equal(f.completed,true);
});

test('actual audio end alone does not complete playback before the picture ending',async()=>{
  const f=fixture();await tick();f.endAudio();await tick();assert.equal(f.completed,false);
  f.endVideo();await f.task;assert.equal(f.completed,true);
});

test('both render endings still retain the last400ms queued at the actual audio output device',async()=>{
  const f=fixture({duration:2,outputLatency:.4});await tick();f.endVideo();f.renderAudioEnd();
  await core.delay(45);assert.equal(f.completed,false);assert.equal(f.source.stopCalls,0,'render completion cannot cut the queued output tail');
  f.advance(200,{move:false});await core.delay(45);assert.equal(f.completed,false);assert.equal(f.source.stopCalls,0);
  f.advance(210,{move:false});await f.task;assert.equal(f.completed,true);
});

test('context interruption during the final output tail fails even before the next watchdog tick',async()=>{
  const f=fixture({duration:2,outputLatency:.4});await tick();f.endVideo();f.renderAudioEnd();
  f.context.state='interrupted';await f.task;
  assert.equal(f.completed,false);assert.equal(f.result.code,'playback_context_interrupted');
  const fault=f.traces.find(event=>event.phase==='face.playback.error');assert.equal(fault.details.audioEnded,true);assert.equal(fault.details.outputDrained,false);
});

test('without video frame callbacks natural media-clock progress still supports lag recovery',async()=>{
  const f=fixture({frameCallbacks:false});await tick();for(let i=0;i<20;i++)f.advance(100);
  f.setPosition(f.video.currentTime-.6);for(let i=0;i<6;i++)f.advance(100);
  assert.equal(f.seeks.length,1);assert.equal(f.source.stopCalls,0);f.endAudio();f.endVideo();await f.task;
});


test('streaming picture underrun keeps original voice running and catches up only into buffered time',async()=>{
  let buffered=3;const continuous={timeline:{isBuffered:t=>t<buffered},producerError:null};
  const f=fixture({continuous});await tick();for(let i=0;i<20;i++)f.advance(100);
  for(let i=0;i<100;i++)f.advance(100,{move:false,present:false});
  assert.equal(f.source.stopCalls,0);assert.equal(f.completed,false);assert.equal(continuous.producerError,null);
  const before=f.seeks.length;buffered=20;
  for(let i=0;i<5;i++)f.advance(100,{move:false,present:false});
  assert.ok(f.seeks.length>before);assert.ok(f.seeks.at(-1)>12);assert.equal(f.source.starts.length,1);
  f.endVideo();f.endAudio();await f.task;assert.equal(f.completed,true);
});

test('streaming producer failure drains whole original voice without successful Face receipt',async()=>{
  const continuous={timeline:{isBuffered:()=>true},producerError:null};
  const f=fixture({duration:2,outputLatency:.4,continuous});await tick();
  continuous.producerError=Error('render failed');f.advance(100);assert.equal(f.source.stopCalls,0);
  f.renderAudioEnd();await core.delay(45);assert.equal(f.completed,false);assert.equal(f.source.stopCalls,0);
  f.advance(410,{move:false});await f.task;
  assert.equal(f.source.starts.length,1);assert.equal(f.source.playbackRate.value,1);
  assert.ok(f.traces.some(e=>e.phase==='face.playback.degraded'));assert.ok(!f.traces.some(e=>e.phase==='face.playback.end'));
});
