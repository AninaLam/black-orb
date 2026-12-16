const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const Timeline=require('../extension/face-timeline.js');
const source=fs.readFileSync(require.resolve('../extension/face-timeline.js'),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function box(type,...parts){const data=Buffer.concat(parts);const result=Buffer.alloc(data.length+8);result.writeUInt32BE(result.length);result.write(type,4);data.copy(result,8);return result;}
function mp4({profile=66,level=30,width=512,missingConfig=false,audio=false}={}){
  const config=Buffer.from([1,profile,0,level,255,225,0,4,103,profile,0,level,1,0,2,104,0]);
  const visual=Buffer.alloc(78);visual.writeUInt16BE(width,24);visual.writeUInt16BE(512,26);
  const entry=box('avc1',visual,missingConfig?box('free',config):box('avcC',config));
  const header=Buffer.alloc(8);header.writeUInt32BE(1,4);
  const handler=Buffer.alloc(12);handler.write(audio?'soun':'vide',8);
  return Buffer.concat([box('ftyp',Buffer.from('iso60000')),box('moov',box('mvex'),box('trak',box('mdia',box('hdlr',handler),box('minf',box('stbl',box('stsd',header,entry)))))),box('moof'),box('mdat',Buffer.from([0]))]);
}
function fixture({increments=[],errorAt=0,holdAt=0,quotaAt=0,autoOpen=true,gapAt=0}={}){
  const state={media:null,appends:0,loads:0,revoked:[],removes:[],eos:0,operations:[]};
  class BufferSource extends EventTarget {
    constructor(){super();this.updating=false;this.ranges=[];this.position=0;this.mode='segments';}
    get buffered(){const ranges=this.ranges;return {length:ranges.length,start:i=>ranges[i][0],end:i=>ranges[i][1]};}
    appendBuffer(bytes){assert.equal(this.updating,false);state.appends++;state.operations.push('append');
      if(state.appends===quotaAt)throw new DOMException('Full','QuotaExceededError');
      this.updating=true;
      const done=()=>{this.updating=false;
        if(state.appends===errorAt){this.dispatchEvent(new Event('error'));this.dispatchEvent(new Event('updateend'));return;}
        const start=this.position,end=start+(increments[state.appends-1]??2);this.position=end;
        if(this.ranges.length&&state.appends!==gapAt)this.ranges[this.ranges.length-1][1]=end;
        else this.ranges.push([start+(state.appends===gapAt?.1:0),end]);
        this.dispatchEvent(new Event('updateend'));
      };
      if(state.appends===holdAt)state.releaseAppend=done;else queueMicrotask(done);
    }
    remove(start,end){assert.equal(this.updating,false);this.updating=true;state.removes.push([start,end]);state.operations.push('remove');
      if(state.media.readyState==='ended')state.media.readyState='open';
      queueMicrotask(()=>{this.ranges=this.ranges.filter(range=>range[1]>end).map(range=>[Math.max(end,range[0]),range[1]]);this.updating=false;this.dispatchEvent(new Event('updateend'));});
    }
    abort(){this.updating=false;this.dispatchEvent(new Event('abort'));this.dispatchEvent(new Event('updateend'));}
  }
  class Media extends EventTarget {
    static isTypeSupported(type){state.mime=type;return true;}
    constructor(){super();this.readyState='closed';state.media=this;}
    addSourceBuffer(){assert.equal(this.readyState,'open');return state.buffer=new BufferSource();}
    endOfStream(){assert.equal(state.buffer.updating,false);this.readyState='ended';state.eos++;state.operations.push('eos');}
  }
  const video=new EventTarget();video.pause=()=>{state.paused=true;};video.removeAttribute=key=>{delete video[key];};video.getAttribute=key=>video[key]??null;
  video.load=()=>{state.loads++;if(autoOpen)queueMicrotask(()=>{state.media.readyState='open';state.media.dispatchEvent(new Event('sourceopen'));});};
  const sandbox={MediaSource:Media,URL:{createObjectURL:()=> 'blob:timeline',revokeObjectURL:url=>state.revoked.push(url)},AbortController,DOMException,setTimeout,clearTimeout};
  vm.runInNewContext(source,sandbox);
  const controller=new AbortController();const timeline=new sandbox.BlackOrbFaceTimeline(video,controller.signal);
  return {timeline,controller,state,video,blob:options=>new Blob([mp4(options)],{type:'video/mp4'})};
}

test('codec parser follows the declared video sample entry and validates AVC config',()=>{
  assert.equal(Timeline.codecFromMP4(mp4()),'avc1.42001e');
  assert.equal(Timeline.inspectMP4(mp4()).width,512);
  for(const input of [123456,mp4().subarray(0,-1),mp4({missingConfig:true}),mp4({audio:true})])assert.throws(()=>Timeline.inspectMP4(input),{code:'timeline_invalid_media'});
  const broken=mp4();broken.writeUInt32BE(0xffffffff);assert.throws(()=>Timeline.inspectMP4(broken),{code:'timeline_invalid_media'});
  const malformed=mp4();const at=malformed.indexOf(Buffer.from('avcC'))+4;malformed[at+4]=0;assert.throws(()=>Timeline.inspectMP4(malformed),{code:'timeline_invalid_media'});
});

test('successive independent MP4s use one sequence buffer, precise global offsets, and one load',async()=>{
  const f=fixture();const blob=f.blob();
  const results=await Promise.all([f.timeline.append(blob,2),f.timeline.append(blob,2),f.timeline.append(blob,2)]);
  assert.deepEqual(results.map(result=>[result.start,result.end]),[[0,2],[2,4],[4,6]]);
  assert.equal(f.state.buffer.mode,'sequence');assert.equal(f.state.loads,1);assert.equal(f.timeline.bufferedEnd,6);
  assert.equal(f.timeline.retainedBytes,blob.size*3);assert.equal(f.timeline.pendingBytes,0);assert.equal(f.timeline.isBuffered(5.9),true);assert.equal(f.timeline.isBuffered(6),false);
  await f.timeline.finish();assert.equal(f.state.eos,1);await f.timeline.finish();assert.equal(f.state.eos,1);
  await assert.rejects(f.timeline.append(blob,2),{code:'timeline_finished'});f.timeline.dispose();assert.equal(f.timeline.byteLength,0);
});

test('trim frees only fully played clips and never rewinds the sequence cursor',async()=>{
  const f=fixture();const blob=f.blob();await f.timeline.append(blob,2);await f.timeline.append(blob,2);
  await f.timeline.trim(1.9);assert.equal(f.state.removes.length,0);assert.equal(f.timeline.retainedBytes,blob.size*2);
  await f.timeline.trim(2);assert.equal(f.timeline.retainedBytes,blob.size);assert.equal(f.timeline.isBuffered(1),false);
  const next=await f.timeline.append(blob,2);assert.equal(next.start,4);assert.equal(next.end,6);assert.equal(f.state.loads,1);
  await f.timeline.finish();await f.timeline.trim(4);assert.equal(f.state.media.readyState,'ended');assert.equal(f.timeline.retainedBytes,blob.size);f.timeline.dispose();
});

test('trim byte accounting keeps an accepted fractional tail until its actual end',async()=>{
  const f=fixture({increments:[2.03]});const blob=f.blob();await f.timeline.append(blob,2);
  await f.timeline.trim(2);assert.equal(f.timeline.retainedBytes,blob.size);assert.equal(f.state.removes.length,0);
  await f.timeline.trim(2.03);assert.equal(f.timeline.retainedBytes,0);assert.equal(f.timeline.cursor,2);f.timeline.dispose();assert.equal(f.timeline.bufferedEnd,0);
});

test('duration validation rejects initial and accumulating offset errors and gaps',async()=>{
  const first=fixture({increments:[2.05]});await assert.rejects(first.timeline.append(first.blob(),2),{code:'timeline_duration_mismatch'});first.timeline.dispose();
  const cumulative=fixture({increments:[2.03,2.03]});await cumulative.timeline.append(cumulative.blob(),2);
  await assert.rejects(cumulative.timeline.append(cumulative.blob(),2),{code:'timeline_duration_mismatch'});cumulative.timeline.dispose();
  const gap=fixture({gapAt:2});await gap.timeline.append(gap.blob(),2);await assert.rejects(gap.timeline.append(gap.blob(),2),{code:'timeline_gap'});gap.timeline.dispose();
});

test('changed AVC config is rejected before a second append',async()=>{
  const f=fixture();await f.timeline.append(f.blob(),2);await assert.rejects(f.timeline.append(f.blob({level:31}),2),{code:'timeline_incompatible_codec'});
  assert.equal(f.state.appends,1);f.timeline.dispose();
});

test('async SourceBuffer error followed by updateend rejects active and queued operations',async()=>{
  const f=fixture({errorAt:1});const first=f.timeline.append(f.blob(),2),second=f.timeline.append(f.blob(),2);
  const results=await Promise.allSettled([first,second]);assert.ok(results.every(result=>result.status==='rejected'&&result.reason.code==='timeline_append_error'));
  assert.equal(f.state.appends,1);assert.equal(f.timeline.retainedBytes,0);assert.equal(f.timeline.pendingBytes,0);f.timeline.dispose();
});

test('Stop rejects active and queued appends and a late update cannot revive the owner',async()=>{
  const f=fixture({holdAt:1});const results=Promise.allSettled([f.timeline.append(f.blob(),2),f.timeline.append(f.blob(),2),f.timeline.finish()]);await tick();
  f.controller.abort();const settled=await results;assert.ok(settled.every(result=>result.status==='rejected'&&result.reason.name==='AbortError'));
  f.state.releaseAppend();await tick();assert.equal(f.state.appends,1);assert.equal(f.timeline.byteLength,0);assert.equal(f.state.eos,0);assert.deepEqual(f.state.revoked,['blob:timeline']);
});

test('Stop interrupts pending sourceopen and a pending Blob read without loading late data',async()=>{
  const unopened=fixture({autoOpen:false});const opening=unopened.timeline.append(unopened.blob(),2).catch(error=>error);await tick();unopened.controller.abort();assert.equal((await opening).name,'AbortError');
  const f=fixture();let release;const blob={size:mp4().length,arrayBuffer:()=>new Promise(resolve=>{release=resolve;})};
  const work=f.timeline.append(blob,2).catch(error=>error);await tick();f.timeline.dispose();assert.equal((await work).name,'AbortError');release(mp4().buffer);await tick();assert.equal(f.state.loads,0);assert.equal(f.timeline.pendingBytes,0);
});

test('quota exceptions and unexpected source closure reject without duplicate append or false finish',async()=>{
  const quota=fixture({quotaAt:1});await assert.rejects(quota.timeline.append(quota.blob(),2),{name:'QuotaExceededError'});assert.equal(quota.state.appends,1);quota.timeline.dispose();
  const f=fixture({holdAt:1});const work=f.timeline.append(f.blob(),2).catch(error=>error);await tick();f.state.media.dispatchEvent(new Event('sourceclose'));
  assert.equal((await work).code,'timeline_closed');assert.equal(f.state.eos,0);f.timeline.dispose();
});

test('dispose never pauses or clears a video which has a newer source owner',async()=>{
  const f=fixture();await f.timeline.append(f.blob(),2);f.video.src='blob:new-owner';f.timeline.dispose();assert.equal(f.video.src,'blob:new-owner');assert.equal(f.state.paused,undefined);
});

test('rejects oversized clips before reading them or allocating a media source',async()=>{
  const f=fixture();await assert.rejects(f.timeline.append({size:32*1024*1024+1,arrayBuffer(){throw Error('must not read');}},2),{code:'timeline_invalid_media'});
  assert.equal(f.state.media,null);assert.equal(f.timeline.byteLength,0);f.timeline.dispose();
});
