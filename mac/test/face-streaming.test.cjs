const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const {webcrypto} = require('node:crypto');
const core = require('../../extension/core.js');
const data = require('../extension/face-data.js');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const eventually = read => core.until(read, {every:1, timeout:2000});

// This suite exercises the real producer and HTTP request ordering. The media
// timeline and audible playback clock are controlled boundaries; the separate
// timeline/playback suites cover their real implementations.
function fixture({seconds=120, channels=2, clipBytes=1024, intercept}={}) {
  const events=[], jobs=[], delays=[], notes=[], playCalls=[];
  const playDone=deferred(), video={currentTime:0, pause(){events.push(['video.pause']);}};
  const original=Array.from({length:channels}, (_, channel) => {
    const samples=new Float32Array(seconds*8000);
    for(let i=0;i<samples.length;i++)samples[i]=((i%257)-128)/256*(channel+1)/channels;
    return samples;
  });
  // Non-silent PCM makes the real segmenter choose full 30-second pieces.
  const pcm=new Int16Array(seconds*16000).fill(1000);
  const buffers=[];
  let active=null, timeline=null, claimed=0;
  function controlledDelay(ms, signal) {
    core.check(signal);
    const wait=deferred();
    const abort=()=>wait.reject(new DOMException('Stopped','AbortError'));
    signal?.addEventListener('abort',abort,{once:true});
    const entry={ms, signal, wake:()=>wait.resolve()};delays.push(entry);
    return wait.promise.finally(()=>{
      signal?.removeEventListener('abort',abort);
      const index=delays.indexOf(entry);if(index!==-1)delays.splice(index,1);
    });
  }
  class Timeline {
    constructor(element, signal) {
      assert.equal(element,video);this.signal=signal;this.bufferedEnd=0;
      this.retainedBytes=0;this.appends=[];this.trims=[];this.finished=0;
      this.disposed=false;timeline=this;
    }
    async append(blob, duration) {
      core.check(this.signal);assert.equal(active,null,'native job is released before its picture is retained');
      this.appends.push({blob,duration});this.bufferedEnd+=duration;this.retainedBytes+=clipBytes;
      events.push(['append',this.appends.length,duration,this.bufferedEnd-video.currentTime]);
    }
    async trim(before) {this.trims.push(before);events.push(['trim',before]);}
    async finish() {this.finished++;events.push(['finish']);}
    dispose() {this.disposed=true;events.push(['dispose']);}
    isBuffered(time) {return time>=0&&time<this.bufferedEnd;}
  }
  const sandbox={
    BlackOrbCore:{...core,delay:controlledDelay}, BlackOrbFaceData:data,
    BlackOrbFaceTimeline:Timeline, AbortController, crypto:webcrypto, Blob, atob, btoa,
    window:{postMessage(){}},location:{origin:'https://chatgpt.com'},
    setInterval,clearInterval,
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../extension/face.js'),'utf8'),sandbox);
  const face=new sandbox.BlackOrbFace({$:()=>video,faceNote:note=>notes.push(note),clearListener(){}});
  face.context={
    createBuffer(channelCount,length,rate) {
      const copies=[];
      const buffer={numberOfChannels:channelCount,length,sampleRate:rate,duration:length/rate,copies,
        copyToChannel(samples,channel){copies.push({channel,samples:new Float32Array(samples)});}};
      buffers.push(buffer);return buffer;
    },
    async close(){events.push(['context.close']);},
  };
  face.connect=async signal=>{core.check(signal);face.session='owned-session';};
  face.capture=async()=>({channels:original.map(samples=>new Float32Array(samples)),pcm,rate:8000});
  face.request=async(path,method='GET',body,extra={})=>{
    events.push(['request',method,path,body]);
    if(path==='/playback')return {playing:body.playing};
    if(path==='/session'&&method==='DELETE') {
      assert.equal(active,null,'session cleanup follows exact utterance cleanup');return {confirmed:true};
    }
    if(path==='/utterance'&&method==='POST') {
      assert.equal(active,null,'native render jobs never overlap');
      const job={id:body.id,ordinal:++claimed,sequences:[],bytes:0,deleted:false};
      active=job;jobs.push(job);
      if(intercept)await intercept({path,method,body,extra,job,face});
      return {id:job.id};
    }
    const match=/^\/utterance\/([^/]+)(?:\/(audio|finish|playable|video))?$/.exec(path);
    assert.ok(match,`unexpected route ${method} ${path}`);
    const job=jobs.find(item=>item.id===match[1]);assert.ok(job,'request has a known exact job');
    assert.equal(active,job,'request addresses only the current renderer job');
    if(method==='DELETE') {job.deleted=true;active=null;return {confirmed:true};}
    if(intercept)await intercept({path,method,body,extra,job,face});
    if(match[2]==='audio') {
      assert.equal(extra.sequence,job.sequences.length,'PCM uploads remain ordered');
      job.sequences.push(extra.sequence);job.bytes+=Buffer.from(extra.pcm,'base64').length;return {};
    }
    if(match[2]==='finish')return {};
    if(match[2]==='playable')return {completed:true,videoSupported:true};
    if(match[2]==='video')return {base64:Buffer.from('fixture-picture').toString('base64')};
    assert.fail(`unexpected route ${method} ${path}`);
  };
  face.play=async(blob,audio,signal,onPlaying,state)=>{
    core.check(signal);assert.equal(blob,null);assert.equal(state.timeline,timeline);
    const call={audio,state,appendsAtStart:timeline.appends.length,completed:false};playCalls.push(call);
    events.push(['play']);onPlaying?.();
    const abort=()=>playDone.reject(new DOMException('Stopped','AbortError'));
    signal.addEventListener('abort',abort,{once:true});
    try {await playDone.promise;call.completed=true;events.push(['audio.complete']);}
    finally {signal.removeEventListener('abort',abort);}
  };
  const controller=new AbortController();let task;
  return {
    face,video,events,jobs,delays,notes,buffers,original,pcm,playCalls,controller,playDone,
    get timeline(){return timeline;},get active(){return active;},
    start(){task=face.speak(()=>{}, {},controller.signal,()=>events.push(['onPlaying']));task.catch(()=>{});return task;},
    wake(){for(const entry of [...delays])entry.wake();},
    async dispose(){controller.abort();playDone.resolve();for(const entry of [...delays])entry.wake();await task?.catch(()=>{});},
  };
}
const playbackFlags=f=>f.events.filter(event=>event[0]==='request'&&event[2]==='/playback').map(event=>event[3].playing);

test('prefetches two pieces, serializes exact jobs, and plays every original channel once',async t=>{
  const f=fixture({seconds:91});t.after(()=>f.dispose());const task=f.start();
  await eventually(()=>f.playCalls.length===1&&f.delays.length>0);
  assert.equal(f.playCalls[0].appendsAtStart,2);
  assert.equal(f.jobs.length,2);
  assert.deepEqual(playbackFlags(f),[true]);
  assert.equal(f.buffers.length,1);assert.equal(f.buffers[0].sampleRate,8000);
  assert.equal(f.buffers[0].duration,91);assert.equal(f.buffers[0].copies.length,2);
  for(const {channel,samples} of f.buffers[0].copies)assert.deepEqual(samples,f.original[channel]);
  f.video.currentTime=31;f.wake();await eventually(()=>f.timeline.finished===1);
  assert.equal(f.jobs.length,4);assert.equal(f.jobs.reduce((n,job)=>n+job.bytes,0),f.pcm.byteLength);
  assert.deepEqual(f.timeline.appends.map(item=>item.duration),[30,30,30,1]);
  assert.ok(f.jobs.every(job=>job.deleted));assert.equal(f.active,null);
  assert.deepEqual(playbackFlags(f),[true],'piece boundaries never resume generated listening');
  assert.equal(f.playCalls.length,1);assert.equal(f.playCalls[0].completed,false);
  f.playDone.resolve();await task;
  assert.deepEqual(playbackFlags(f),[true,false]);assert.equal(f.face.listenerHeld,false);
  assert.equal(f.timeline.disposed,true);
  const completed=f.events.findIndex(event=>event[0]==='audio.complete');
  const unheld=f.events.findIndex(event=>event[0]==='request'&&event[2]==='/playback'&&event[3].playing===false);
  assert.ok(unheld>completed,'listening resumes only after the single original track completes');
});

test('render-ahead stops at the time runway until playback advances',async t=>{
  const f=fixture();t.after(()=>f.dispose());const task=f.start();
  await eventually(()=>f.playCalls.length===1&&f.delays.length>0);
  f.wake();await eventually(()=>f.delays.length>0);await flush();
  assert.equal(f.jobs.length,2,'60 seconds ahead does not claim a third job');
  f.video.currentTime=1;f.wake();await eventually(()=>f.jobs.length===3&&f.delays.length>0);
  assert.equal(f.timeline.bufferedEnd,90);assert.equal(f.jobs.length,3);
  f.wake();await eventually(()=>f.delays.length>0);await flush();
  assert.equal(f.jobs.length,3,'89 seconds ahead does not claim a fourth job');
  f.video.currentTime=31;f.wake();await eventually(()=>f.timeline.finished===1);
  assert.equal(f.jobs.length,4);
  assert.ok(f.events.filter(event=>event[0]==='append').every(event=>event[3]<=90));
  assert.ok(f.timeline.trims.includes(21),'the producer asks to release video behind the playback clock');
  f.playDone.resolve();await task;
});

test('encoded-picture backpressure reserves room for a maximum-size next clip within 64 MiB',async t=>{
  const f=fixture({seconds:90,clipBytes:32*1024*1024});t.after(()=>f.dispose());const task=f.start();
  await eventually(()=>f.playCalls.length===1&&f.delays.length>0);
  f.video.currentTime=59;f.wake();await eventually(()=>f.delays.length>0);await flush();
  assert.equal(f.jobs.length,2,'two maximum-size prefetched clips prevent another claim');
  assert.equal(f.timeline.retainedBytes,64*1024*1024);
  f.timeline.retainedBytes=32*1024*1024;f.wake();await eventually(()=>f.delays.length>0);await flush();
  assert.equal(f.jobs.length,2,'32 MiB retained still reserves the next maximum-size clip');
  f.timeline.retainedBytes=31*1024*1024;f.wake();await eventually(()=>f.timeline.finished===1);
  assert.equal(f.jobs.length,3);assert.equal(f.playCalls.length,1);
  assert.ok(f.timeline.retainedBytes<=64*1024*1024);
  f.playDone.resolve();await task;
});

test('End during an in-flight render releases the captured job and never starts a successor or audio',async t=>{
  const pending=deferred(),entered=deferred();
  const f=fixture({intercept:async({path})=>{
    if(path.endsWith('/playable')){entered.resolve();await pending.promise;}
  }});
  t.after(()=>{pending.resolve();return f.dispose();});
  const task=f.start();await entered.promise;
  const job=f.jobs[0].id;f.controller.abort();pending.resolve();
  await assert.rejects(task,{name:'AbortError'});
  assert.equal(f.jobs.length,1);assert.equal(f.jobs[0].deleted,true);assert.equal(f.face.job,null);
  const deleted=f.events.filter(event=>event[0]==='request'&&event[1]==='DELETE').map(event=>event[2]);
  assert.deepEqual(deleted,['/utterance/'+job]);assert.equal(f.playCalls.length,0);
  assert.equal(f.timeline.disposed,true);
});

test('render cleanup never substitutes a newer global job pointer for its own exact job',async()=>{
  const pending=deferred(),entered=deferred();
  const f=fixture({seconds:1,intercept:async({path})=>{
    if(path.endsWith('/playable')){entered.resolve();await pending.promise;}
  }});
  const task=f.face.renderPiece(f.pcm,0,1,f.controller.signal,()=>false);task.catch(()=>{});
  await entered.promise;const exact=f.jobs[0].id;
  f.face.job='later-owned-job';f.controller.abort();pending.resolve();
  await assert.rejects(task,{name:'AbortError'});
  assert.equal(f.face.job,'later-owned-job');assert.equal(f.jobs[0].deleted,true);
  const deleted=f.events.filter(event=>event[0]==='request'&&event[1]==='DELETE').map(event=>event[2]);
  assert.deepEqual(deleted,['/utterance/'+exact]);
});

test('a later render error waits for the full original voice and cannot resume listening between pieces',async t=>{
  const f=fixture({seconds:90,intercept:async({path,job})=>{
    if(job.ordinal===3&&path.endsWith('/playable'))throw new Error('fixture renderer failed');
  }});
  t.after(()=>f.dispose());let settled=false;const task=f.start();
  task.finally(()=>{settled=true;}).catch(()=>{});
  await eventually(()=>f.playCalls.length===1&&f.delays.length>0);
  f.video.currentTime=1;f.wake();await eventually(()=>f.playCalls[0].state.producerError);
  assert.equal(f.playCalls[0].state.producerError.message,'fixture renderer failed');
  assert.equal(settled,false,'render failure must not finish the audible turn early');
  assert.equal(f.playCalls[0].completed,false);assert.equal(f.playCalls.length,1);
  assert.ok(f.jobs.every(job=>job.deleted));assert.deepEqual(playbackFlags(f),[true]);
  assert.equal(f.face.listenerHeld,true);
  f.playDone.resolve();await assert.rejects(task,{code:'playback_picture_degraded'});
  assert.equal(f.playCalls[0].completed,true);assert.equal(f.timeline.disposed,true);
  assert.deepEqual(playbackFlags(f),[true],'degraded playback requires cleanup before any new listening');
});

test('End interrupts a producer waiting for runway without another renderer claim',async t=>{
  const f=fixture();t.after(()=>f.dispose());const task=f.start();
  await eventually(()=>f.playCalls.length===1&&f.delays.length>0);
  f.controller.abort();await assert.rejects(task,{name:'AbortError'});
  assert.equal(f.jobs.length,2);assert.ok(f.jobs.every(job=>job.deleted));
  assert.equal(f.delays.length,0);assert.equal(f.timeline.disposed,true);
  assert.equal(f.face.continuousPlayback,null);assert.deepEqual(playbackFlags(f),[true]);
});

test('failure in the initial runway releases its exact job before any voice starts',async t=>{
  const f=fixture({seconds:61,intercept:async({path,job})=>{
    if(job.ordinal===2&&path.endsWith('/video'))throw new Error('fixture download failed');
  }});
  t.after(()=>f.dispose());await assert.rejects(f.start(),/fixture download failed/);
  assert.equal(f.jobs.length,2);assert.ok(f.jobs.every(job=>job.deleted));
  assert.equal(f.playCalls.length,0);assert.equal(f.timeline.appends.length,1);
  assert.equal(f.timeline.disposed,true);assert.deepEqual(playbackFlags(f),[true]);
});
