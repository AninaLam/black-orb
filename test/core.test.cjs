const {test} = require('node:test');
const assert = require('node:assert/strict');
const {SilenceGate, pauseSeconds, TurnLoop, delay} = require('../extension/core.js');

function speak(gate, from=0, to=400) { for(let at=from; at<=to; at+=40) gate.sample(true,at); }
test('default pause, valid range and invalid saved preferences',()=>{
  assert.equal(pauseSeconds(undefined),5); assert.equal(pauseSeconds(null),5);
  assert.equal(pauseSeconds('oops'),5); assert.equal(pauseSeconds(90),15);
  assert.equal(pauseSeconds(.1),1); assert.equal(pauseSeconds('6.5'),6.5);
});
test('silence before speech never sends, including after a long idle',()=>{
  const gate=new SilenceGate(5);
  for(let at=0;at<=600000;at+=100) assert.equal(gate.sample(false,at).ready,false);
});
test('an isolated click does not arm a turn',()=>{
  const gate=new SilenceGate(5); gate.sample(false,0); gate.sample(true,40);
  for(let at=80;at<10000;at+=40) assert.equal(gate.sample(false,at).ready,false);
});
test('five full seconds begin after the last speech',()=>{
  const gate=new SilenceGate(5); speak(gate);
  assert.equal(gate.sample(false,5360).ready,false);
  assert.equal(gate.sample(false,5400).ready,true);
});
test('speaking during the pause resets the countdown',()=>{
  const gate=new SilenceGate(5); speak(gate); gate.sample(false,4000); gate.sample(true,4400);
  assert.equal(gate.sample(false,8000).ready,false);
  assert.equal(gate.sample(false,9400).ready,true);
});
test('changing the slider provides the whole new interval',()=>{
  const gate=new SilenceGate(5); speak(gate); gate.sample(false,4000);
  gate.setPause(1,4000); assert.equal(gate.sample(false,4999).ready,false);
  assert.equal(gate.sample(false,5000).ready,true);
});
test('long speech has no extension-imposed duration cut-off',()=>{
  const gate=new SilenceGate(5);
  for(let at=0;at<=20*60*1000;at+=40) assert.equal(gate.sample(true,at).ready,false);
});
function rig(overrides={}) {
  const events=[];
  const microphone={setPause(){},async open(){events.push('mic-open');},async listen(){events.push('listen');},stop(){events.push('mic-stop');},finishNow(){}};
  const adapter={async preflight(){events.push('preflight');},async startDictation(){events.push('dictate');},async finishDictation(){events.push('transcript');},baseline(){return new Set();},async send(){events.push('send');},async waitReply(){events.push('reply');return {};},async readAloud(_,signal,playing){events.push('play');playing();events.push('ended');},cancel(){events.push('cancel');},...overrides};
  const loop=new TurnLoop(adapter,microphone,state=>events.push(state.state));
  return {events,adapter,microphone,loop};
}
test('five complete turns use one send and one playback each, mic closed during replies',async()=>{
  let turns=0; const r=rig();
  r.adapter.readAloud=async(_,signal,playing)=>{r.events.push('play');playing();r.events.push('ended');if(++turns===5)r.loop.stop();};
  await r.loop.start();
  assert.equal(r.events.filter(x=>x==='send').length,5);
  assert.equal(r.events.filter(x=>x==='play').length,5);
  assert.equal(r.events.filter(x=>x==='mic-open').length,5);
  for(let i=0;i<r.events.length;i++)if(r.events[i]==='send'){
    assert.ok(r.events.lastIndexOf('mic-stop',i)>r.events.lastIndexOf('mic-open',i));
  }
});
test('stopping while transcription is pending never sends the late transcript',async()=>{
  let resolveTranscript; const r=rig({finishDictation:()=>new Promise(resolve=>{resolveTranscript=resolve;})});
  const task=r.loop.start(); while(!resolveTranscript)await delay(1);
  r.loop.stop(); resolveTranscript(); await task;
  assert.ok(!r.events.includes('send'));
});
test('a long or buffering playback never opens the mic early',async()=>{
  let finishPlayback; const r=rig({readAloud:(_,signal,playing)=>{playing();return new Promise(resolve=>{finishPlayback=resolve;});}});
  const task=r.loop.start();while(!finishPlayback)await delay(1);
  await delay(25); assert.equal(r.events.filter(x=>x==='mic-open').length,1);
  r.loop.stop();finishPlayback();await task;
  assert.equal(r.events.filter(x=>x==='mic-open').length,1);
});
test('missing native Read Aloud fails before opening the microphone',async()=>{
  const r=rig({async preflight(){throw new Error('No Read Aloud');}});await r.loop.start();
  assert.ok(r.events.includes('error'));assert.ok(!r.events.includes('mic-open'));assert.ok(!r.events.includes('send'));
});
test('two Start presses cannot run two loops',async()=>{
  let finish;const r=rig({preflight:()=>new Promise(resolve=>{finish=resolve;})});
  const one=r.loop.start();const two=r.loop.start();assert.equal(one,two);r.loop.stop();finish();await one;
  assert.ok(!r.events.includes('send'));
});
test('ambiguous Send failure is never retried',async()=>{
  const r=rig({async send(){r.events.push('send');throw new Error('No receipt');}});await r.loop.start();
  assert.equal(r.events.filter(x=>x==='send').length,1);assert.ok(!r.events.includes('play'));assert.equal(r.loop.state,'error');
});
