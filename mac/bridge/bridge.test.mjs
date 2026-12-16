import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from './bridge.mjs';
import { remuxVideo } from './remux.mjs';
import { WebSocketServer } from 'ws';
import { createDiagnostics } from './diagnostics.mjs';

const exec = promisify(execFile), TOKEN='test-bridge-token-not-a-real-secret-00000000';
const NATIVE='test-renderer-token-not-a-real-secret-0000';
const listen = server => new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve=>{server.closeAllConnections();server.close(resolve);});
async function fixture(t,{busy=false,occupied=false,registered=true,warming=false,remux,clock,...extra}={}) {
  const calls=[], state={owner:null,job:null,appendCalls:0,failAudio:false,failDelete:false,occupied,ready:!warming,partnerMessages:[],nativePeer:null};
  const upstream=http.createServer(async(req,res)=>{
    calls.push({method:req.method,path:req.url,owner:req.headers['x-face-session']});
    assert.equal(req.headers.authorization,`Bearer ${NATIVE}`);
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=Buffer.concat(chunks), route=req.url;
    const send=(status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
    if(route==='/health')return send(200,{protocol:2,exclusiveSession:1,local:true,continuous:true,ready:!!state.owner,occupied:state.occupied||!!state.owner,cleanupPending:state.cleanupPending===true,portraits:registered?['other-portrait','other-example','local-portrait']:['other-portrait','other-example']});
    const owner=req.headers['x-face-session'];
    if(route==='/session') {
      if(req.method==='POST'){
        if(state.owner||state.occupied)return send(409,{error:'occupied'});
        const data=JSON.parse(body);assert.equal(data.sessionId,owner);assert.equal(data.portrait,'local-portrait');state.owner=owner;
        if(state.failClaim)return send(503,{error:'admission_failed'});
        return send(202,{state:state.ready?'ready':'warming',portrait:'local-portrait'});
      }
      if(owner!==state.owner)return send(409,{error:'not_owner'});
      if(req.method==='DELETE'){
        if(state.failDelete)return send(503,{error:'failed'});
        state.owner=null;state.job=null;return send(200,{state:'closed'});
      }
      return send(200,{state:state.ready?'ready':'warming',portrait:'local-portrait'});
    }
    if(owner!==state.owner)return send(409,{error:'not_owner'});
    if(route==='/utterance' && req.method==='POST'){
      if(state.job)return send(429,{error:'occupied'});
      state.job={id:JSON.parse(body).id,bytes:0,sequence:0,sealed:false};return send(201,{id:state.job.id});
    }
    if(!state.job)return send(409,{error:'ended'});
    const job=state.job, base=`/utterance/${job.id}`, media=`/media/${'a'.repeat(64)}/`;
    if(route===base && req.method==='DELETE'){state.job=null;return send(200,{ok:true});}
    if(route===base+'/audio'){
      assert.equal(Number(req.headers['x-audio-sequence']),job.sequence++);state.appendCalls++;job.bytes+=body.length;
      if(state.failAudio)return send(503,{error:'failed'});
      return send(200,{sequence:job.sequence,seconds:job.bytes/32000});
    }
    if(route===base+'/finish'){job.sealed=true;return send(200,{ok:true});}
    if(route===base+'/playable')return send(200,{media:media+'index.m3u8',session:state.owner,portrait:'local-portrait'});
    if(route===media+'index.m3u8'){
      const count=Math.ceil(Math.ceil(job.bytes/2/640)/10);
      res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl'});
      return res.end('#EXTM3U\n'+Array.from({length:count},(_,i)=>`#EXTINF:0.4,\nsegment${i}.ts\n`).join('')+(job.sealed?'#EXT-X-ENDLIST\n':''));
    }
    if(route.startsWith(media)){res.writeHead(200,{'content-type':'video/mp2t'});return res.end('fake transport block');}
    if(route.startsWith(base+'/picture/')){res.writeHead(200,{'content-type':'video/mp4'});return res.end('fake mp4');}
    send(404,{error:'not_found'});
  });
  const sockets=new WebSocketServer({noServer:true});
  upstream.on('upgrade',(request,socket,head)=>{
    if(request.url!=='/native/frames'||request.headers.authorization!==`Bearer ${NATIVE}`||request.headers['x-face-session']!==state.owner){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
    sockets.handleUpgrade(request,socket,head,peer=>{
      state.nativePeer=peer;peer.on('message',raw=>state.partnerMessages.push(JSON.parse(raw.toString())));
      peer.on('close',()=>{if(state.nativePeer===peer)state.nativePeer=null;});
    });
  });
  const rendererURL=await listen(upstream);
  const bridge=createBridge({rendererURL,rendererToken:NATIVE,bridgeToken:TOKEN,
    allowedOrigins:['chrome-extension://'+'a'.repeat(32)],
    probeLoad:async()=>({busy,reason:busy?'blender_busy':'ready',gpuPercent:busy?84:0}),
    ...(remux?{remux}:{}),...(clock?{now:clock}:{}),...extra});
  const url=await listen(bridge.server);
  t.after(async()=>{await bridge.close();await new Promise(resolve=>sockets.close(resolve));await close(upstream);});
  const id=randomUUID();
  async function call(route,{method='GET',body,headers={},session=id}={}){
    return fetch(url+route,{method,body:body===undefined?undefined:Buffer.isBuffer(body)?body:JSON.stringify(body),
      headers:{authorization:`Bearer ${TOKEN}`,'x-orb-session':session,...headers}});
  }
  async function claim(){const r=await call('/session',{method:'POST',body:{sessionId:id,portrait:'local-portrait'}});assert.equal(r.status,202);return r.json();}
  async function poll(route,predicate){
    for(let i=0;i<100;i++){
      const response=await call(route);
      if(await predicate(response.clone()))return response;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw Error('Fixture polling deadline exceeded');
  }
  async function job(seconds=.42){
    const jobID=randomUUID();assert.equal((await call('/utterance',{method:'POST',body:{id:jobID}})).status,201);
    let sequence=0, remaining=Math.round(seconds*32000);
    while(remaining){const count=Math.min(160000,remaining);assert.equal((await call(`/utterance/${jobID}/audio`,{method:'POST',body:Buffer.alloc(count),headers:{'x-audio-sequence':String(sequence++)}})).status,200);remaining-=count;}
    return jobID;
  }
  return {bridge,url,call,claim,job,poll,id,state,calls};
}

test('authentication, host and origin restrictions protect every route',async t=>{
  const f=await fixture(t);
  assert.equal((await fetch(f.url+'/health')).status,401);
  const wrongHost=await new Promise((resolve,reject)=>{
    const request=http.get(f.url+'/health',{headers:{host:'attacker.test',authorization:`Bearer ${TOKEN}`}},response=>{response.resume();resolve(response.statusCode);});request.on('error',reject);
  });
  assert.equal(wrongHost,403);
  assert.equal((await f.call('/health',{headers:{origin:'https://chatgpt.com'}})).status,403);
  const r=await f.call('/health',{headers:{origin:'chrome-extension://'+'a'.repeat(32)}});
  assert.equal(r.status,200);assert.equal((await r.json()).portraitRegistered,true);
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
});
for(const options of [{busy:true,error:'blender_busy'},{occupied:true,error:'occupied'},{registered:false,error:'portrait_not_registered'}]){
  test(`refuses admission without mutating renderer: ${options.error}`,async t=>{
    const f=await fixture(t,options);
    const response=await f.call('/session',{method:'POST',body:{sessionId:f.id,portrait:'local-portrait'}});
    assert.equal(response.status,409);assert.equal((await response.json()).error,options.error);
    assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
    const cleanup=await f.call('/session',{method:'DELETE'});
    assert.equal(cleanup.status,200);assert.equal((await cleanup.json()).confirmed,true);
    assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  });
}
test('complete lifecycle preserves audio sequencing, picture timing and serial ownership',async t=>{
  let remuxCalls=0;
  const f=await fixture(t,{remux:async input=>{remuxCalls++;assert.match(input.toString(),/fake transport/);return Buffer.from('video-only fixture');}});
  await f.claim();assert.notEqual(f.state.owner,f.id);
  const id=await f.job(.42), route=`/utterance/${id}`;
  const retry=await f.call(route+'/audio',{method:'POST',body:Buffer.alloc(13440),headers:{'x-audio-sequence':'0'}});
  assert.equal(retry.status,200);assert.equal(f.state.appendCalls,1);
  assert.equal((await f.call(route+'/audio',{method:'POST',body:Buffer.alloc(2),headers:{'x-audio-sequence':'2'}})).status,409);
  assert.equal((await f.call(route+'/audio',{method:'POST',body:Buffer.alloc(3),headers:{'x-audio-sequence':'1'}})).status,400);
  const pending=await (await f.call(route+'/playable')).json();assert.equal(pending.completed,false);
  assert.equal((await f.call(route+'/video')).status,409);
  assert.equal((await f.call(route+'/finish',{method:'POST'})).status,200);
  const info=await(await f.poll(route+'/playable',async response=>(await response.json()).completed===true)).json();
  assert.equal(info.completed,true);assert.equal(info.audioSamples,6720);assert.equal(info.frameCount,11);
  assert.deepEqual(info.pictures.map(x=>[x.index,x.startFrame,x.frameCount,x.duration]),[[0,0,10,.4],[1,10,1,.04]]);
  assert.equal(info.session,f.id);assert.equal(info.video,route+'/video');
  assert.equal((await f.call(route+'/audio',{method:'POST',body:Buffer.alloc(2),headers:{'x-audio-sequence':'1'}})).status,409);
  const [v1,v2]=await Promise.all([f.poll(route+'/video',r=>r.status===200),f.poll(route+'/video',r=>r.status===200)]);
  assert.equal(await v1.text(),'video-only fixture');assert.equal(await v2.text(),'video-only fixture');assert.equal(remuxCalls,1);
  assert.equal((await f.call(route+'/picture/1')).status,200);
  assert.equal((await f.call(route+'/picture/750')).status,400);
  const nativeOwner=f.state.owner;
  assert.equal((await f.call(route,{method:'DELETE'})).status,200);
  await f.job();assert.equal(f.state.owner,nativeOwner);
  assert.equal((await f.call('/session',{method:'DELETE'})).status,200);assert.equal(f.state.owner,null);
});
test('concurrent admission keeps exactly one owner; another session cannot stop it',async t=>{
  const f=await fixture(t), second=randomUUID();
  const replies=await Promise.all([
    f.call('/session',{method:'POST',body:{sessionId:f.id,portrait:'local-portrait'}}),
    f.call('/session',{method:'POST',session:second,body:{sessionId:second,portrait:'local-portrait'}}),
  ]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[202,409]);
  const loser=replies[0].status===202?second:f.id;
  assert.equal((await f.call('/session',{method:'DELETE',session:loser})).status,200);
  assert.equal((await f.call('/session',{method:'DELETE',session:randomUUID()})).status,200);
  assert.ok(f.state.owner);assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='POST').length,1);
});
test('warming session rejects utterance locally until a ready heartbeat arrives',async t=>{
  const f=await fixture(t,{warming:true});
  assert.equal((await f.claim()).state,'warming');
  const id=randomUUID();
  const early=await f.call('/utterance',{method:'POST',body:{id}});
  assert.equal(early.status,409);assert.equal((await early.json()).error,'renderer_warming');
  assert.equal(f.calls.filter(c=>c.path==='/utterance').length,0);
  f.state.ready=true;assert.equal((await(await f.call('/session')).json()).state,'ready');
  assert.equal((await f.call('/utterance',{method:'POST',body:{id}})).status,201);
});
test('native generated listening frames stay in one warm session and cannot race speaking playback',async t=>{
  const f=await fixture(t);await f.claim();
  assert.equal((await f.call('/listening',{method:'POST',body:{enabled:true}})).status,200);
  await f.poll('/listening',async response=>(await response.json()).connected===true);
  const nativeOwner=f.state.owner, peer=f.state.nativePeer;
  const frame=Buffer.from([255,216,255,224,0,16,0,255,217]).toString('base64');
  const frames=Array(10).fill(frame);
  peer.send(JSON.stringify({type:'listener_frames',frames,transition:true}));
  const received=await(await f.poll('/listening',async response=>(await response.json()).frames.length===10)).json();
  assert.equal(received.state,'listening');assert.equal(received.transition,true);assert.equal(received.framesPerSecond,27);
  const id=await f.job(), route=`/utterance/${id}`;
  assert.equal((await(await f.call('/listening')).json()).state,'held');
  peer.send(JSON.stringify({type:'listener_frames',frames,transition:false}));
  await f.call('/playback',{method:'POST',body:{playing:true}});
  assert.deepEqual((await(await f.call('/listening')).json()).frames,[]);
  await f.call(route+'/finish',{method:'POST'});
  await f.call(route,{method:'DELETE'});
  assert.equal(f.state.owner,nativeOwner);assert.equal(f.state.nativePeer,peer);
  assert.equal((await(await f.call('/listening')).json()).state,'held');
  await f.call('/playback',{method:'POST',body:{playing:false}});
  peer.send(JSON.stringify({type:'listener_frames',frames,transition:false}));
  const resumed=await(await f.poll('/listening',async response=>(await response.json()).state==='listening')).json();
  assert.ok(resumed.sequence>received.sequence);
  const diag=await(await f.call('/diagnostics')).json();
  assert.equal(diag.session.phase,'listening');assert.equal(diag.listening.sequence,resumed.sequence);
  const encoded=JSON.stringify(diag);
  assert.ok(!encoded.includes(frame)&&!encoded.includes(NATIVE)&&!encoded.includes(TOKEN)&&!encoded.includes(nativeOwner));
  assert.ok(diag.events.some(event=>event.phase==='listener_first_frames'));
  assert.ok(f.state.partnerMessages.some(message=>message.type==='partner_playback'&&message.playing===true));
  assert.ok(f.state.partnerMessages.some(message=>message.type==='partner_playback'&&message.playing===false));
  await f.call('/listening',{method:'POST',body:{enabled:false}});
  assert.equal((await(await f.call('/listening')).json()).state,'disabled');
  await f.call('/session',{method:'DELETE'});assert.equal(f.state.owner,null);
});
test('listener rejects oversized or malformed batches and diagnostic event storage is bounded',async t=>{
  const f=await fixture(t);await f.claim();await f.call('/listening',{method:'POST',body:{enabled:true}});
  await f.poll('/listening',async response=>(await response.json()).connected===true);
  f.state.nativePeer.send(JSON.stringify({type:'listener_frames',frames:['not a jpeg']}));
  const result=await(await f.poll('/listening',async response=>(await response.json()).state==='error')).json();
  assert.deepEqual(result.frames,[]);assert.equal(result.error,'invalid_listener_frames');
  const diagnostics=createDiagnostics({now:()=>100});
  for(let i=0;i<200;i++)diagnostics.record('request',{phase:'receiving',samples:i,token:TOKEN,audio:'not stored',transcript:'not stored'});
  const snapshot=diagnostics.snapshot();assert.equal(snapshot.events.length,120);assert.equal(snapshot.lastSequence,200);
  assert.ok(!JSON.stringify(snapshot).includes('not stored'));assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});
test('five-minute cap refuses the excess packet; full-video jobs stay bounded at32seconds',async t=>{
  const f=await fixture(t);await f.claim();const id=await f.job(300), route=`/utterance/${id}`;
  assert.equal((await f.call(route+'/audio',{method:'POST',body:Buffer.alloc(2),headers:{'x-audio-sequence':'60'}})).status,413);
  assert.equal(f.state.job.bytes,32000*300);
  await f.call(route+'/finish',{method:'POST'});
  assert.equal((await f.call(route+'/video')).status,413);
});
test('ambiguous upstream audio failure releases only its own session',async t=>{
  const f=await fixture(t);await f.claim();const id=await f.job();f.state.failAudio=true;
  assert.equal((await f.call(`/utterance/${id}/audio`,{method:'POST',body:Buffer.alloc(640),headers:{'x-audio-sequence':'1'}})).status,503);
  assert.equal(f.state.owner,null);
  assert.equal((await f.call('/session')).status,409);
});
test('failed native cleanup remains unconfirmed and blocks all new admission',async t=>{
  const f=await fixture(t);await f.claim();const nativeOwner=f.state.owner;f.state.failDelete=true;
  const failed=await f.call('/session',{method:'DELETE'});
  assert.equal(failed.status,202);assert.deepEqual(await failed.json(),{state:'closing',confirmed:false});
  const status=await(await f.call('/session')).json();assert.equal(status.state,'closing');
  const second=randomUUID();
  assert.equal((await f.call('/session',{method:'POST',session:second,body:{sessionId:second,portrait:'local-portrait'}})).status,409);
  assert.equal(f.state.owner,nativeOwner);
  f.state.failDelete=false;
  const complete=await f.call('/session',{method:'DELETE'});
  assert.equal(complete.status,200);assert.equal((await complete.json()).confirmed,true);assert.equal(f.state.owner,null);
  assert.equal((await f.call('/session',{method:'DELETE'})).status,200);
});
test('dead client lease and shutdown release their own native worker',async t=>{
  let time=0;const f=await fixture(t,{clock:()=>time,leaseMs:100,sweepMs:10});await f.claim();
  time=101;await new Promise(resolve=>setTimeout(resolve,40));assert.equal(f.state.owner,null);
  const next=randomUUID();assert.equal((await f.call('/session',{method:'POST',session:next,body:{sessionId:next,portrait:'local-portrait'}})).status,202);await f.bridge.close();assert.equal(f.state.owner,null);
});
test('real ffmpeg joins75 HLS blocks into a30second silent MP4 with750 unchanged video frames',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'black-orb-remux-fixture-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  await exec('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=black:s=64x64:r=25:d=30',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=16000:duration=30','-c:v','libx264','-g','10','-keyint_min','10','-sc_threshold','0','-bf','0','-c:a','aac','-shortest',
    '-f','hls','-hls_time','0.4','-hls_list_size','0','-hls_playlist_type','event','-hls_segment_filename',path.join(directory,'segment%d.ts'),path.join(directory,'index.m3u8')],
    {encoding:'buffer',maxBuffer:1024*1024,timeout:10000});
  const manifest=await fs.readFile(path.join(directory,'index.m3u8'),'utf8');
  const names=manifest.split('\n').filter(line=>line.endsWith('.ts'));assert.equal(names.length,75);
  const blocks=await Promise.all(names.map(name=>fs.readFile(path.join(directory,name))));
  const mp4=await remuxVideo(Buffer.concat(blocks));
  const {spawn}=await import('node:child_process');
  const result=await new Promise((resolve,reject)=>{
    const p=spawn('ffprobe',['-v','error','-count_frames','-show_entries','stream=codec_type,nb_read_frames,duration','-of','json','pipe:0']);let output='';
    p.stdout.on('data',x=>output+=x);p.on('error',reject);p.on('close',code=>code?reject(Error('probe failed')):resolve(JSON.parse(output)));p.stdin.end(mp4);
  });
  assert.equal(result.streams.length,1);assert.equal(result.streams[0].codec_type,'video');assert.equal(result.streams[0].nb_read_frames,'750');
});


const gpuLoad = percent => ({busy:percent>=65, reason:percent>=65?'gpu_busy':'ready', gpuPercent:percent});
const claimRequest = f => f.call('/session',{method:'POST',body:{sessionId:f.id,portrait:'local-portrait'}});
const waitUntil = async predicate => {for(let i=0;i<200;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,2));}assert.fail('condition timed out');};

test('GPU settling admits only after two consecutive clear samples and resets on another spike',async t=>{
  const values=[80,59,70,63,62];let probes=0;
  const f=await fixture(t,{admissionMs:300,admissionPollMs:5,probeLoad:async()=>gpuLoad(values[Math.min(probes++,values.length-1)])});
  const response=await claimRequest(f);assert.equal(response.status,202);assert.equal(probes,5);
  assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='POST').length,1);
  const events=(await(await f.call('/diagnostics')).json()).events.filter(e=>e.type==='admission_probe');
  assert.deepEqual(events.map(e=>e.gpuPercent),values);assert.equal(events.at(-1).attempt,5);
});

test('a preflight GPU spike still requires two clear admission samples',async t=>{
  let probes=0;const f=await fixture(t,{admissionMs:100,admissionPollMs:5,probeLoad:async()=>{probes++;return gpuLoad(63);}});
  const response=await f.call('/session',{method:'POST',body:{sessionId:f.id,portrait:'local-portrait',settleAfterBusy:true}});
  assert.equal(response.status,202);assert.equal(probes,2);
});

test('persistent GPU load times out without native mutation and frees the reservation',async t=>{
  const f=await fixture(t,{admissionMs:45,admissionPollMs:5,probeLoad:async()=>gpuLoad(65)});
  const response=await claimRequest(f);assert.equal(response.status,409);const error=await response.json();
  assert.equal(error.error,'gpu_busy');assert.equal(error.release.confirmed,true);
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  assert.equal((await(await f.call('/diagnostics')).json()).session.owned,false);
});

for(const [load,code] of [[{busy:true,reason:'load_unknown'},'load_unknown'],[{busy:true,reason:'blender_busy',gpuPercent:30},'blender_busy']]){
  test(`admission never retries ${code}`,async t=>{
    let probes=0;const f=await fixture(t,{admissionMs:100,admissionPollMs:5,probeLoad:async()=>{probes++;return load;}});
    const response=await claimRequest(f);assert.equal((await response.json()).error,code);assert.equal(probes,1);
    assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  });
}

test('native cleanup and occupied owners refuse admission even when GPU is busy',async t=>{
  for(const flag of ['occupied','cleanupPending']){
    let probes=0;const f=await fixture(t,{admissionMs:100,admissionPollMs:5,probeLoad:async()=>{probes++;return gpuLoad(80);}});
    f.state[flag]=true;const response=await claimRequest(f);assert.equal((await response.json()).error,'occupied');assert.equal(probes,1);
    assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  }
});

test('End cancels a reserved GPU wait; a late probe cannot claim or clear a newer owner',async t=>{
  let finishProbe,probes=0;const f=await fixture(t,{admissionMs:300,admissionPollMs:5,probeLoad:()=>++probes===1?new Promise(resolve=>finishProbe=resolve):Promise.resolve(gpuLoad(0))});
  const opening=claimRequest(f);await waitUntil(()=>!!finishProbe);
  const receipt=await(await f.call('/session',{method:'DELETE'})).json();assert.equal(receipt.confirmed,true);
  const next=randomUUID();const nextClaim=await f.call('/session',{method:'POST',session:next,body:{sessionId:next,portrait:'local-portrait'}});assert.equal(nextClaim.status,202);
  const nativeOwner=f.state.owner;finishProbe(gpuLoad(0));
  assert.equal((await(await opening).json()).error,'session_ended');assert.equal(f.state.owner,nativeOwner);
  assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='POST').length,1);
  assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='DELETE').length,0);
});

test('DELETE before POST tombstones only that cancelled UUID',async t=>{
  const f=await fixture(t);await f.claim();const owner=f.state.owner, cancelled=randomUUID();
  const receipt=await(await f.call('/session',{method:'DELETE',session:cancelled})).json();assert.equal(receipt.confirmed,true);
  const late=await f.call('/session',{method:'POST',session:cancelled,body:{sessionId:cancelled,portrait:'local-portrait'}});
  assert.equal((await late.json()).error,'session_ended');assert.equal(f.state.owner,owner);
  assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='DELETE').length,0);
});

test('settling reserves exclusively before any asynchronous load checks',async t=>{
  let releaseProbe, probes=0;const f=await fixture(t,{admissionMs:300,admissionPollMs:5,probeLoad:()=>++probes===1?new Promise(resolve=>releaseProbe=resolve):Promise.resolve(gpuLoad(0))});
  const first=claimRequest(f);await waitUntil(()=>!!releaseProbe);
  const second=randomUUID(), response=await f.call('/session',{method:'POST',session:second,body:{sessionId:second,portrait:'local-portrait'}});
  assert.equal((await response.json()).error,'occupied');releaseProbe(gpuLoad(0));assert.equal((await first).status,202);
  assert.equal(probes,1);assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='POST').length,1);
});

test('a hung probe consumes one bounded total admission budget and cannot claim late',async t=>{
  let finishProbe;const f=await fixture(t,{admissionMs:35,admissionPollMs:5,probeLoad:()=>new Promise(resolve=>finishProbe=resolve)});
  const start=Date.now(),response=await claimRequest(f);assert.equal((await response.json()).error,'admission_timeout');assert.ok(Date.now()-start<1000);
  finishProbe(gpuLoad(0));await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);assert.equal((await(await f.call('/diagnostics')).json()).session.owned,false);
});

test('a disconnected admission request releases its reservation without native mutation',async t=>{
  let probeStarted=false;const f=await fixture(t,{admissionMs:300,probeLoad:async()=>{probeStarted=true;return new Promise(()=>{});}});
  const controller=new AbortController(),opening=fetch(f.url+'/session',{method:'POST',headers:{authorization:`Bearer ${TOKEN}`,'x-orb-session':f.id},body:JSON.stringify({sessionId:f.id,portrait:'local-portrait'}),signal:controller.signal}).catch(error=>error);
  await waitUntil(()=>probeStarted);controller.abort();assert.equal((await opening).name,'AbortError');
  await f.poll('/diagnostics',async response=>!(await response.json()).session.owned);
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
});


test('an ambiguous native claim is cleaned up once and is never retried',async t=>{
  const f=await fixture(t);f.state.failClaim=true;
  const response=await claimRequest(f),body=await response.json();assert.equal(response.status,503);assert.equal(body.error,'admission_failed');assert.equal(body.release.confirmed,true);
  assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='POST').length,1);
  assert.equal(f.calls.filter(c=>c.path==='/session'&&c.method==='DELETE').length,1);assert.equal(f.state.owner,null);
});

test('admission requires numeric GPU evidence below65 even if a probe labels it ready',async t=>{
  for(const gpuPercent of [undefined,NaN,1000]){
    const f=await fixture(t,{admissionMs:40,admissionPollMs:5,probeLoad:async()=>({busy:false,reason:'ready',gpuPercent})});
    assert.equal((await(await claimRequest(f)).json()).error,'load_unknown');assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  }
  const f=await fixture(t,{admissionMs:40,admissionPollMs:5,probeLoad:async()=>({busy:false,reason:'ready',gpuPercent:65})});
  assert.equal((await(await claimRequest(f)).json()).error,'gpu_busy');assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
});
