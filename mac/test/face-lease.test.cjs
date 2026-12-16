const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const core=require('../../extension/core.js');
const TOKEN='face-lease-token-000001';

function fixture({shortCancelTimeout=false}={}) {
  const listeners=new Set(),commands=[];
  const speech={duration:1};
  const origin='https://chatgpt.com';
  const emit=(event,extra={})=>{for(const listener of [...listeners])listener({source:window,origin,data:{channel:'black-orb-face-v1',direction:'event',token:TOKEN,event,...extra}});};
  const window={addEventListener:(_,fn)=>listeners.add(fn),removeEventListener:(_,fn)=>listeners.delete(fn),postMessage(message){commands.push(message);if(message.channel==='black-orb-face-v1'&&message.command==='arm')emit('armed');}};
  const api=shortCancelTimeout?{...core,until:(read,options)=>core.until(read,{...options,timeout:options.timeout===2000?20:options.timeout,every:1})}:core;
  const sandbox={BlackOrbCore:api,BlackOrbFaceData:{SpeechBuffer:class {append(){}seal(){return speech;}}},window,location:{origin},AbortController,
    chrome:{runtime:{getURL:()=> 'chrome-extension://'+'a'.repeat(32)+'/face-capture.js'}},crypto:{randomUUID:()=>TOKEN}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/face.js'),'utf8'),sandbox);
  const face=new sandbox.BlackOrbFace({$:()=>({}),faceNote(){}});
  const until=async predicate=>{for(let i=0;i<300;i++){if(predicate())return;await core.delay(1);}throw new Error('Expected lease transition did not occur');};
  return {face,emit,commands,speech,until,mediaCommands:()=>commands.filter(message=>message.channel==='black-orb-media-v1')};
}

test('Face retains its observer until the final buffer and capture cancellation receipt arrive',async()=>{
  const f=fixture();let nativeEnded=false;
  const task=f.face.capture(async(reply,signal,onPlaying,options)=>{assert.equal(options.token,TOKEN);nativeEnded=true;},{},new AbortController().signal);
  await f.until(()=>nativeEnded);assert.equal(f.mediaCommands().length,0);
  f.emit('done');await f.until(()=>f.commands.some(message=>message.command==='cancel'));
  assert.equal(f.mediaCommands().length,0,'capture cancel request is not a cancellation receipt');
  f.emit('cancelled',{requiresReload:false});assert.equal(await task,f.speech);
  assert.equal(f.mediaCommands().length,1);assert.equal(f.mediaCommands()[0].command,'release');assert.equal(f.mediaCommands()[0].token,TOKEN);
});

test('missing capture cancellation receipt stops the exact observer token and locks Face',async()=>{
  const f=fixture({shortCancelTimeout:true});let nativeEnded=false;
  const task=f.face.capture(async()=>{nativeEnded=true;},{},new AbortController().signal);
  await f.until(()=>nativeEnded);f.emit('done');await task;
  assert.equal(f.face.captureUncertain,true);assert.equal(f.mediaCommands().length,1);assert.equal(f.mediaCommands()[0].command,'stop');assert.equal(f.mediaCommands()[0].token,TOKEN);
});

test('aborting during the seal wait releases ownership only after capture is confirmed cancelled',async()=>{
  const f=fixture(),controller=new AbortController();let nativeEnded=false;
  const task=f.face.capture(async()=>{nativeEnded=true;},{},controller.signal);
  const result=task.then(()=>null,error=>error);
  await f.until(()=>nativeEnded);controller.abort();await f.until(()=>f.commands.some(message=>message.command==='cancel'));
  assert.equal(f.mediaCommands().length,0);f.emit('cancelled',{requiresReload:false});
  assert.equal((await result).name,'AbortError');assert.equal(f.mediaCommands()[0].command,'release');
});

test('a capture error with uncertain native stop sends stop rather than release',async()=>{
  const f=fixture();let nativeStarted=false;
  const task=f.face.capture(async()=>{nativeStarted=true;},{},new AbortController().signal);
  const result=task.then(()=>null,error=>error);
  await f.until(()=>nativeStarted);f.emit('error',{code:'native_changed',requiresReload:true,message:'Capture stopped'});
  assert.equal((await result).code,'native_changed');assert.equal(f.face.captureUncertain,true);
  assert.equal(f.mediaCommands()[0].command,'stop');assert.equal(f.mediaCommands()[0].token,TOKEN);
});
