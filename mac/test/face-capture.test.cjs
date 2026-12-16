const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../extension/face-capture.js'),'utf8');
const TOKEN='face-test-token-00000001',URL='chrome-extension://'+'a'.repeat(32)+'/face-capture.js';
const tick=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function harness(options={}) {
  const state={events:[],nodes:[],contexts:[],clock:100,tracksStopped:0,intervals:new Map()};
  const listeners=new Set();
  class Track extends EventTarget {constructor(){super();this.readyState='live';}stop(){this.readyState='ended';state.tracksStopped++;}}
  class Stream extends EventTarget {constructor(){super();this.tracks=[new Track()];}getAudioTracks(){return this.tracks;}getTracks(){return this.tracks;}}
  class Media extends EventTarget {
    constructor(){super();this.domListeners=[];this.paused=true;this.ended=false;this.currentTime=0;this.playbackRate=1;this.muted=false;this.duration=1;this.stream=new Stream();this.captureCalls=0;this.pauseCalls=0;}
    // Node EventTarget does not implement DOM capture-before-bubble ordering at
    // the target. Model those two passes for nested native page-cleanup events.
    addEventListener(name,fn,options=false){this.domListeners.push({name,fn,capture:typeof options==='boolean'?options:!!options.capture});}
    removeEventListener(name,fn,options=false){const capture=typeof options==='boolean'?options:!!options.capture;this.domListeners=this.domListeners.filter(item=>item.name!==name||item.fn!==fn||item.capture!==capture);}
    dispatchEvent(event){Object.defineProperty(event,'target',{value:this,configurable:true});const snapshot=[...this.domListeners];for(const capture of [true,false])for(const item of snapshot)if(item.name===event.type&&item.capture===capture&&this.domListeners.includes(item))item.fn.call(this,event);return true;}
    captureStream(){this.captureCalls++;if(options.captureThrows)throw new Error('SecurityError');return this.stream;}
    play(){this.paused=false;this.dispatchEvent(new Event('playing'));}
    pause(){this.pauseCalls++;if(options.pauseThrows)throw new Error('Pause failed');this.paused=true;this.dispatchEvent(new Event('pause'));}
    end(){this.ended=true;this.paused=true;this.dispatchEvent(new Event('ended'));}
  }
  class Video extends Media {}
  class Node extends EventTarget {connect(){}disconnect(){this.disconnected=true;}}
  class Worklet extends Node {
    constructor(context,name,config){super();this.context=context;this.config=config;state.nodes.push(this);this.port={posted:[],onmessage:null,postMessage(data){this.posted.push(data);},close(){this.closed=true;}};}
    emit(data){this.port.onmessage?.({data});}
  }
  class Context {
    constructor(){this.state='suspended';this.sampleRate=48000;this.destination={};this.baseLatency=0;this.outputLatency=0;this.audioWorklet={addModule:async()=>{if(options.moduleThrows)throw new Error('CSP blocked worklet');}};state.contexts.push(this);}
    async resume(){if(!options.staySuspended)this.state='running';}
    async close(){this.state='closed';}
    createMediaStreamSource(){return new Node();}
    createGain(){const n=new Node();n.gain={value:1};return n;}
  }
  const window={addEventListener:(_,fn)=>listeners.add(fn),postMessage:data=>state.events.push(data)};
  const location={origin:'https://chatgpt.com'};
  const context={window,location,HTMLMediaElement:Media,HTMLVideoElement:Video,AudioContext:Context,AudioWorkletNode:Worklet,
    Date:{now:()=>state.clock},ArrayBuffer,Float32Array,Int16Array,Map,Set,
    setTimeout:(fn,ms)=>{const timer=setTimeout(fn,ms===25?1:ms);if(ms!==25)timer.unref();return timer;},clearTimeout,
    setInterval:(fn,ms)=>{const timer=setInterval(fn,ms);state.intervals.set(timer,fn);timer.unref();return timer;},
    clearInterval:timer=>{state.intervals.delete(timer);clearInterval(timer);}};
  vm.createContext(context);vm.runInContext(source,context);
  function send(command,extra={},token=TOKEN){for(const fn of listeners)fn({source:window,origin:location.origin,data:{channel:'black-orb-face-v1',direction:'command',token,command,...extra}});}
  async function event(name){for(let i=0;i<100;i++){const result=state.events.find(e=>e.event===name);if(result)return result;await tick(1);}throw new Error('Missing '+name+': '+JSON.stringify(state.events));}
  async function arm(extra={}){send('arm',{workletUrl:URL,...extra});await event('armed');}
  return {state,api:context.BlackOrbFaceCapture,Media,Video,send,event,arm,advance:ms=>state.clock+=ms,poll:()=>{for(const fn of [...state.intervals.values()])fn();}};
}
function packet(seq=0,offset=0,pcmOffset=0,frames=480,channels=1){
  const original=Array.from({length:channels},()=>new Float32Array(frames).fill(.25).buffer);
  return {event:'data',seq,originalRate:48000,channels,originalOffset:offset,originalFrames:frames,pcm16Offset:pcmOffset,original,pcm16:new Int16Array(Math.floor(frames/3)).fill(8192).buffer};
}
test('unarmed and wrong-token claims never inspect or mute a player',async()=>{
  const h=harness(),media=new h.Media();assert.equal(h.api.claim(media,TOKEN),null);assert.equal(media.captureCalls,0);
  await h.arm();assert.equal(h.api.claim(media,'other-token-000000000'),null);assert.equal(media.muted,false);h.send('cancel');
});
test('owned capture is ready before play; original samples and mono copy require ACK before done',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);
  assert.equal(media.muted,true);assert.equal(h.api.allowPlay(media,TOKEN),true);media.play();
  const node=h.state.nodes[0];node.emit(packet());
  const data=await h.event('data');assert.equal(new Float32Array(data.original[0])[0],.25);assert.equal(data.originalRate,48000);assert.equal(data.pcm16.byteLength,320);
  media.end();node.emit({event:'sealed',originalFrames:480,pcm16Frames:160,totalBytes:2240});
  assert.ok(!h.state.events.some(e=>e.event==='done'));
  h.send('ack',{seq:0});assert.equal((await h.event('done')).originalFrames,480);assert.equal(media.muted,false);
  assert.equal(h.api.allowPlay(media,TOKEN),false);h.send('release');assert.equal(h.state.contexts[0].state,'closed');
});
test('cancel during track wait rejects late setup and never permits delayed native play',async()=>{
  const h=harness(),media=new h.Media();media.stream.tracks=[];await h.arm();
  const claimed=h.api.claim(media,TOKEN);await tick(2);h.send('cancel');
  await assert.rejects(claimed,/cancelled/);assert.equal(h.api.allowPlay(media,TOKEN),false);assert.equal(media.paused,true);assert.equal(media.muted,false);
});
test('track arrival after metadata delay permits setup, but bounded missing tracks fail closed',async()=>{
  const h=harness(),media=new h.Media(),tracks=media.stream.tracks;media.stream.tracks=[];await h.arm();
  const claimed=h.api.claim(media,TOKEN);await tick(2);media.stream.tracks=tracks;await claimed;assert.equal(media.muted,true);h.send('cancel');
  const next=harness(),missing=new next.Media();missing.stream.tracks=[];await next.arm();const pending=next.api.claim(missing,TOKEN);
  next.advance(8001);await assert.rejects(pending,/No capturable/);assert.equal((await next.event('error')).code,'no_audio_track');assert.equal(missing.paused,true);
});
test('blocked capture and blocked worklet do not start or mute native playback',async()=>{
  const h=harness({captureThrows:true}),media=new h.Media();await h.arm();await assert.rejects(h.api.claim(media,TOKEN),/blocked/);assert.equal(media.muted,false);assert.equal(media.paused,true);
  const blocked=harness({moduleThrows:true});blocked.send('arm',{workletUrl:URL});assert.equal((await blocked.event('error')).code,'worklet_blocked');assert.equal(blocked.state.contexts[0].state,'closed');
});
test('a suspended context fails explicitly; unlock can be released before any claim',async()=>{
  const h=harness({staySuspended:true});h.send('arm',{workletUrl:URL});assert.equal((await h.event('error')).code,'context_suspended');
  const idle=harness();idle.send('unlock',{workletUrl:URL});await idle.event('unlocked');idle.send('release');assert.equal(idle.state.contexts[0].state,'closed');
});
test('cancellation pauses owned playback before restoring its original mute state',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();h.send('cancel');
  assert.equal(media.paused,true);assert.equal(media.muted,false);assert.equal(media.pauseCalls,1);assert.equal(h.api.allowPlay(media,TOKEN),false);
  const stuck=harness({pauseThrows:true}),other=new stuck.Media();await stuck.arm();await stuck.api.claim(other,TOKEN);other.play();stuck.send('cancel');
  assert.equal(other.muted,true);assert.equal((await stuck.event('cancelled')).requiresReload,true);
});
test('a second player using the same armed token aborts without capturing the second one',async()=>{
  const h=harness(),media=new h.Media(),other=new h.Media();await h.arm();await h.api.claim(media,TOKEN);
  await assert.rejects(h.api.claim(other,TOKEN),/multiple/);assert.equal(other.captureCalls,0);assert.equal(media.paused,true);assert.equal((await h.event('error')).code,'multiple_players');
});
test('duplicate and foreign ACKs cannot grant extra worklet credits',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);const node=h.state.nodes[0];node.emit(packet());
  h.send('ack',{seq:0},'wrong-token-00000000');h.send('ack',{seq:0});h.send('ack',{seq:0});
  assert.equal(node.port.posted.filter(p=>p.command==='credit').length,1);h.send('cancel');
});
test('capture memory quota failure pauses the player and invalidates subsequent play',async()=>{
  const h=harness(),media=new h.Media();await h.arm({maxBytes:1048576});await h.api.claim(media,TOKEN);media.play();
  const node=h.state.nodes[0];let original=0,pcm=0;
  for(let seq=0;seq<20&&h.api.allowPlay(media,TOKEN);seq++){const p=packet(seq,original,pcm,16384,2);original+=p.originalFrames;pcm+=p.pcm16.byteLength/2;node.emit(p);h.send('ack',{seq});}
  assert.equal((await h.event('error')).code,'buffer_limit');assert.equal(media.paused,true);assert.equal(h.api.allowPlay(media,TOKEN),false);
});
test('owned progress is limited to once per second and contains state and counters without source URLs',async()=>{
  const h=harness(),media=new h.Media();media.src='https://private.invalid/SECRET';media.duration=Infinity;
  await h.arm();await h.api.claim(media,TOKEN);media.play();h.advance(500);h.poll();
  assert.equal(h.state.events.filter(e=>e.event==='progress').length,1);
  h.advance(500);media.currentTime=.5;h.poll();
  const progress=h.state.events.filter(e=>e.event==='progress');assert.equal(progress.length,2);
  assert.equal(progress[1].currentTime,.5);assert.equal(progress[1].contextState,'running');assert.equal(progress[1].pendingAcks,0);assert.equal(progress[1].lastSeq,-1);
  assert.ok(!('duration' in progress[1]));assert.ok(!JSON.stringify(progress).includes('SECRET'));h.send('cancel');
});
test('native buffering warns at20s, remains allowed until45s, then fails closed',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();const node=h.state.nodes[0];
  node.emit(packet());h.send('ack',{seq:0});h.advance(20000);h.poll();
  assert.equal(h.state.events.filter(e=>e.event==='buffering').length,1);assert.ok(!h.state.events.some(e=>e.event==='error'));
  h.advance(24999);h.poll();assert.ok(!h.state.events.some(e=>e.event==='error'));
  h.advance(1);h.poll();assert.equal((await h.event('error')).code,'native_progress_timeout');assert.equal(media.paused,true);assert.equal(h.api.allowPlay(media,TOKEN),false);
});
test('a native clock advancing again resets the buffering deadline',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();const node=h.state.nodes[0];
  node.emit(packet());h.send('ack',{seq:0});h.advance(20000);h.poll();
  h.advance(1000);media.currentTime=.2;node.emit(packet(1,480,160));h.send('ack',{seq:1});h.poll();
  h.advance(44000);h.poll();assert.ok(!h.state.events.some(e=>e.event==='error'));h.send('cancel');
});
test('native ended-property fallback seals exactly once even if its event arrives later',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();const node=h.state.nodes[0];
  node.emit(packet());h.send('ack',{seq:0});media.ended=true;media.paused=true;h.poll();
  media.dispatchEvent(new Event('ended'));h.poll();await tick(60);
  assert.equal(node.port.posted.filter(p=>p.command==='finish').length,1);
  node.emit({event:'sealed',originalFrames:480,pcm16Frames:160,totalBytes:2240});assert.equal((await h.event('done')).originalFrames,480);h.send('release');
});
test('native ending without a worklet seal fails after5s rather than hanging',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();const node=h.state.nodes[0];
  node.emit(packet());h.send('ack',{seq:0});media.end();h.advance(5001);h.poll();
  assert.equal((await h.event('error')).code,'seal_timeout');assert.equal(media.muted,false);assert.equal(h.api.allowPlay(media,TOKEN),false);
});

test('earlier page ended cleanup cannot discard the final captured packet or bypass its ACK',async()=>{
  const h=harness(),media=new h.Media();let pageEnded=0;
  media.addEventListener('ended',()=>{
    pageEnded++;media.ended=false;media.currentTime=0;media.duration=NaN;
    for(const name of ['emptied','seeking','ratechange','pause','error'])media.dispatchEvent(new Event(name));
  });
  await h.arm();await h.api.claim(media,TOKEN);media.play();const node=h.state.nodes[0];
  node.emit(packet());h.send('ack',{seq:0});media.currentTime=media.duration;media.end();
  assert.equal(pageEnded,1);assert.equal(media.ended,false);
  assert.equal(h.api.allowPlay(media,TOKEN),false,'terminal capture cannot authorize another native play');
  assert.ok(!h.state.events.some(event=>event.event==='error'));
  assert.equal(h.state.events.filter(event=>event.event==='progress').at(-1).nativeEnded,true);
  assert.equal(h.state.tracksStopped,0,'the source stays connected while its tail drains');
  await tick(60);assert.equal(node.port.posted.filter(message=>message.command==='finish').length,1);
  // The worklet's remaining partial packet may reach MAIN after native ending.
  const tail=packet(1,480,160,96);new Float32Array(tail.original[0]).fill(.75);
  node.emit(tail);node.emit({event:'sealed',originalFrames:576,pcm16Frames:192,totalBytes:2688});
  assert.ok(!h.state.events.some(event=>event.event==='done'),'sealing cannot skip an unacknowledged final packet');
  const lastData=h.state.events.filter(event=>event.event==='data').at(-1);
  assert.equal(new Float32Array(lastData.original[0]).at(-1),.75);
  h.send('ack',{seq:1});assert.equal((await h.event('done')).originalFrames,576);
  assert.equal(h.state.tracksStopped,1);assert.equal(media.muted,false);assert.ok(!h.state.events.some(event=>event.event==='error'));
  assert.equal(media.domListeners.length,1,'cleanup removes the capture-phase listener with its matching option');
  h.send('release');
});

test('destructive changes before a terminal receipt still fail even just short of duration',async()=>{
  for(const name of ['error','emptied','seeking','ratechange']) {
    const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();
    media.currentTime=media.duration-.000001;media.dispatchEvent(new Event(name));
    const failure=await h.event('error');assert.equal(failure.code,'native_changed',name);assert.equal(failure.mediaEvent,name);
    assert.equal(failure.nativeEnded,false);assert.equal(media.paused,true);assert.equal(h.api.allowPlay(media,TOKEN),false);
    assert.ok(!h.state.events.some(event=>event.event==='done'));h.send('release');
  }
});

test('a synthetic ended event without a native ended property cannot permit destructive reset',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();
  media.dispatchEvent(new Event('ended'));assert.equal(h.api.allowPlay(media,TOKEN),true);
  media.dispatchEvent(new Event('emptied'));assert.equal((await h.event('error')).code,'native_changed');
});

test('an ended event captured from a descendant cannot complete the owned native player',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();
  const ended=media.domListeners.find(item=>item.name==='ended'&&item.capture);
  ended.fn({type:'ended',target:{},isTrusted:true});assert.equal(h.api.allowPlay(media,TOKEN),true);
  media.dispatchEvent(new Event('emptied'));assert.equal((await h.event('error')).nativeEnded,false);
});

test('a confirmed terminal receipt does not permit a replacement audio track during drain',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();media.end();
  media.stream.dispatchEvent(new Event('addtrack'));
  assert.equal((await h.event('error')).code,'track_changed');assert.ok(!h.state.events.some(event=>event.event==='done'));
});

test('cancellation during the terminal drain cannot later finish or release buffered audio',async()=>{
  const h=harness(),media=new h.Media();await h.arm();await h.api.claim(media,TOKEN);media.play();const node=h.state.nodes[0];
  node.emit(packet());media.end();h.send('cancel');await tick(60);
  node.emit({event:'sealed',originalFrames:480,pcm16Frames:160,totalBytes:2240});h.send('ack',{seq:0});
  assert.equal(node.port.posted.filter(message=>message.command==='finish').length,0);
  assert.ok(!h.state.events.some(event=>event.event==='done'));assert.equal(h.api.allowPlay(media,TOKEN),false);
  assert.equal((await h.event('cancelled')).requiresReload,false);
});

function processor(rate=48000,options={}){
  let Constructor;
  class Base {constructor(){this.port={messages:[],onmessage:null,postMessage(data){this.messages.push(data);}};}}
  vm.runInNewContext(source,{AudioWorkletProcessor:Base,registerProcessor:(_,ctor)=>Constructor=ctor,sampleRate:rate,Float32Array,Int16Array});
  const p=new Constructor({processorOptions:options});
  const feed=(frames,channels=1,value=.25)=>p.process([Array.from({length:channels},()=>new Float32Array(frames).fill(value))],[[new Float32Array(frames)]]);
  return {p,feed};
}
test('worklet preserves stereo samples and continuous 16k sample accounting across 44.1k chunks',()=>{
  const {p,feed}=processor(44100);
  for(let n=0;n<441;n++){
    feed(100,2);
    for(const m of p.port.messages.splice(0))if(m.event==='data'){assert.equal(m.channels,2);assert.equal(new Float32Array(m.original[1])[0],.25);p.port.onmessage({data:{command:'credit',seq:m.seq}});}
  }
  p.port.onmessage({data:{command:'finish'}});const sealed=p.port.messages.find(m=>m.event==='sealed');assert.equal(sealed.originalFrames,44100);assert.equal(sealed.pcm16Frames,16000);
});
test('worklet bounds an unacknowledged consumer at four chunks and then stops',()=>{
  const {p,feed}=processor();for(let i=0;i<6;i++)feed(12000);
  assert.equal(p.port.messages.filter(m=>m.event==='data').length,4);assert.equal(p.port.messages.at(-1).code,'backpressure');assert.equal(p.dead,true);
});
test('worklet duration limit and cancellation stop producing samples',()=>{
  const {p,feed}=processor(48000,{maxSeconds:1});for(let i=0;i<5;i++){feed(12000);for(const m of p.port.messages)if(m.event==='data')p.port.onmessage({data:{command:'credit',seq:m.seq}});}
  assert.ok(p.port.messages.some(m=>m.code==='duration_limit'));
  const cancelled=processor();cancelled.p.port.onmessage({data:{command:'cancel'}});assert.equal(cancelled.feed(128),false);assert.equal(cancelled.p.frames,0);
});
