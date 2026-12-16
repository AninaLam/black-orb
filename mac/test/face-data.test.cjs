const {test}=require('node:test');
const assert=require('node:assert/strict');
const {SpeechBuffer,segments}=require('../extension/face-data.js');
function part(seq=0){return {seq,originalOffset:seq*480,pcm16Offset:seq*160,originalRate:48000,channels:2,originalFrames:480,original:[new Float32Array(480).fill(.25).buffer,new Float32Array(480).fill(-.5).buffer],pcm16:new Int16Array(160).fill(1234).buffer};}
test('original stereo samples survive capture assembly independently of render PCM',()=>{const b=new SpeechBuffer();b.append(part());b.append(part(1));const out=b.seal({originalFrames:960,pcm16Frames:320});assert.equal(out.channels[0].length,960);assert.ok(out.channels[0].every(v=>v===.25));assert.ok(out.channels[1].every(v=>v===-.5));assert.ok(out.pcm.every(v=>v===1234));});
test('missing, duplicate, changed-format or truncated capture blocks fail closed',()=>{for(const mutate of [d=>d.seq=2,d=>d.originalOffset=1,d=>d.channels=3,d=>d.originalFrames=1]){const b=new SpeechBuffer(),d=part();mutate(d);assert.throws(()=>b.append(d));}const b=new SpeechBuffer();b.append(part());assert.throws(()=>b.append(part()));assert.throws(()=>b.seal({originalFrames:480,pcm16Frames:159}));});
test('long answers split into bounded ordered jobs with every PCM sample retained',()=>{const pcm=new Int16Array(16000*121+123).fill(2000);pcm.fill(0,16000*27,16000*28);const list=segments(pcm);assert.equal(list[0].start,0);assert.equal(list.at(-1).end,pcm.length);assert.ok(list[0].end<30*16000);for(let i=0;i<list.length;i++){assert.ok(list[i].end-list[i].start<=30*16000);if(i)assert.equal(list[i].start,list[i-1].end);}assert.equal(list.reduce((n,s)=>n+s.end-s.start,0),pcm.length);});

test('frame alignment is opt-in and preserves the original default quiet cut',()=>{
  const pcm=new Int16Array(30*16000+1);
  assert.deepEqual(segments(pcm),[{start:0,end:479488},{start:479488,end:480001}]);
  assert.deepEqual(segments(pcm,{alignFrames:false}),segments(pcm));
  assert.deepEqual(segments(pcm,{alignFrames:true}),[{start:0,end:479360},{start:479360,end:480001}]);
});

test('aligned long-answer cuts prefer a quiet frame boundary in the 25–30 second window',()=>{
  const pcm=new Int16Array(121*16000+123).fill(2000);
  pcm.fill(0,27*16000,28*16000);
  const list=segments(pcm,{alignFrames:true});
  assert.ok(list[0].end>=27*16000&&list[0].end<28*16000);
  assert.equal(list[0].start,0);assert.equal(list.at(-1).end,pcm.length);
  let covered=0;
  for(let i=0;i<list.length;i++){
    const {start,end}=list[i];assert.equal(start,covered);assert.ok(end>start);assert.ok(end-start<=30*16000);
    assert.equal(start%640,0);
    if(i<list.length-1){assert.equal(end%640,0);assert.ok(end-start>=25*16000);}
    covered=end;
  }
  const restored=Int16Array.from(list.flatMap(({start,end})=>Array.from(pcm.subarray(start,end))));
  assert.deepEqual(restored,pcm);assert.equal(covered,pcm.length);
  assert.notEqual(list.at(-1).end%640,0,'final partial frame stays exact');
});

test('aligned segmentation covers exact limits and tiny final tails without padding or loss',()=>{
  for(const length of [0,1,639,640,641,25*16000,30*16000,30*16000+1,60*16000,60*16000+639]){
    const pcm=new Int16Array(length).fill(2000),list=segments(pcm,{alignFrames:true});
    let expected=0;
    for(const [index,segment] of list.entries()){
      assert.equal(segment.start,expected);assert.ok(segment.end-segment.start<=480000);assert.ok(segment.end>segment.start);
      if(index<list.length-1)assert.equal(segment.end%640,0);expected=segment.end;
    }
    assert.equal(expected,length);
    if(length>480000)assert.equal(list[0].end,480000,'continuous speech uses the full 30 second limit');
  }
});

test('aligned quiet search includes the exact 25 second lower bound',()=>{
  const pcm=new Int16Array(30*16000+1).fill(2000),cut=25*16000;
  pcm.fill(0,cut-512,cut+512);
  assert.equal(segments(pcm,{alignFrames:true})[0].end,cut);
});
