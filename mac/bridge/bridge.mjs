import http from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { probeMacLoad } from './load.mjs';
import { remuxVideo } from './remux.mjs';
import { NativeListeningFeed } from './listening.mjs';
import { createDiagnostics } from './diagnostics.mjs';

const PORTRAIT = 'local-portrait';
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const MEDIA = /^\/media\/[a-f\d]{64}\/(?:index\.m3u8|segment\d+\.ts)$/;
const PCM_BYTES_PER_SECOND = 32000;
const MAX_AUDIO_BYTES = PCM_BYTES_PER_SECOND * 300;
const MAX_PACKET_BYTES = PCM_BYTES_PER_SECOND * 5;
const fault = (status, code) => Object.assign(new Error(code), {status, code});

export function createBridge({rendererURL = 'http://127.0.0.1:17631', rendererToken, bridgeToken,
  allowedOrigins = [], probeLoad = probeMacLoad, fetchImpl = fetch, now = Date.now,
  leaseMs = 45000, sweepMs = 2000, remux = remuxVideo, admissionMs = 8000, admissionPollMs = 1000,
  listenerFactory = options=>new NativeListeningFeed(options)} = {}) {
  const upstream = new URL(rendererURL);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.username || upstream.password || upstream.pathname !== '/') throw Error('Renderer must be loopback HTTP');
  if (!rendererToken || !bridgeToken || bridgeToken.length < 32) throw Error('Private credentials required');
  const origins = new Set(allowedOrigins);
  const expected = Buffer.from(`Bearer ${bridgeToken}`);
  let owner = null, closing = false;
  const diagnostics=createDiagnostics({now});
  const routeLabel=route=>{
    if(route.startsWith('/media/'))return '/media';
    if(['/health','/session','/listening','/playback','/diagnostics','/utterance'].includes(route))return route;
    const match=/^\/utterance\/[a-f\d-]{36}(?:\/(audio|finish|playable|video|picture)(?:\/\d+)?)?$/.exec(route);
    return match?`/utterance/:id${match[1]?'/'+match[1]:''}`:'/unknown';
  };
  const phase=(session,value,fields={})=>{
    if(session.phase!==value){session.phase=value;diagnostics.record('phase',{phase:value,...fields});}
  };
  function listener(session) {
    if(!session.listener)session.listener=listenerFactory({rendererURL:upstream.href,token:rendererToken,nativeID:session.nativeID,now,
      onEvent:event=>diagnostics.record('listening',event)});
    return session.listener;
  }
  function synchronizeListening(session){session.listener?.setLocked(!!session.utterance||session.playing===true);}
  const closedSessions = new Map();
  const authorized = value => {
    const supplied = Buffer.from(value || '');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  async function native(route, {method = 'GET', body, session, headers = {}, timeout = 10000, signal} = {}) {
    const began=now();
    const response = await fetchImpl(new URL(route, upstream), {
      method, body, redirect: 'error',
      headers: {...headers, authorization: `Bearer ${rendererToken}`, ...(session ? {'x-face-session': session.nativeID} : {})},
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    }).catch(() => {
      diagnostics.record('native_error',{route:routeLabel(route),method,code:'renderer_unreachable',durationMs:now()-began});
      throw fault(503, 'renderer_unreachable');
    });
    if (!response.ok) {
      let code = 'renderer_refused';
      try { const data = await response.json(); if (/^[a-z_]{1,40}$/.test(data.error)) code = data.error; } catch {}
      diagnostics.record('native_error',{route:routeLabel(route),method,status:response.status,code,durationMs:now()-began});
      throw fault(response.status >= 500 ? 503 : response.status, code);
    }
    return response;
  }
  async function health(options) {
    const result = await native('/health', options);
    const data = await result.json();
    if (data.protocol !== 2 || data.exclusiveSession !== 1 || !data.local || !data.continuous) throw fault(503, 'renderer_incompatible');
    return data;
  }
  const rendererOccupied = renderer => renderer.occupied === true || renderer.cleanupPending === true || renderer.closing === true || renderer.state === 'closing';
  async function admit(session, settling = false) {
    const began = now(), deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), admissionMs);
    const signal = AbortSignal.any([session.abort.signal, deadline.signal]);
    let sawBusy = settling, clearSamples = 0, attempt = 0;
    const check = () => {
      if (session.abort.signal.aborted || closing || owner !== session) throw fault(409, 'session_ended');
      if (deadline.signal.aborted || now() - began >= admissionMs) throw fault(409, sawBusy ? 'gpu_busy' : 'admission_timeout');
    };
    const bounded = async operation => {
      check(); let abort;
      try {
        return await Promise.race([operation(), new Promise((_, reject) => {
          abort = () => { try { check(); } catch (error) { reject(error); } };
          signal.addEventListener('abort', abort, {once:true}); if (signal.aborted) abort();
        })]);
      } finally { signal.removeEventListener('abort', abort); }
    };
    try {
      while (true) {
        check(); attempt++;
        const timeout = Math.max(1, Math.min(3000, admissionMs - (now() - began)));
        const [renderer, load] = await bounded(() => Promise.all([
          health({signal, timeout}), probeLoad({signal, timeout}),
        ]));
        check();
        diagnostics.record('admission_probe', {attempt, gpuPercent:load?.gpuPercent, waitMs:now()-began, code:load?.reason});
        if (rendererOccupied(renderer)) throw fault(409, 'occupied');
        if (!renderer.portraits?.includes(PORTRAIT)) throw fault(409, 'portrait_not_registered');
        if (!load || typeof load.busy !== 'boolean' || load.reason === 'load_unknown' || !Number.isFinite(load.gpuPercent) || load.gpuPercent < 0 || load.gpuPercent > 100) throw fault(409, 'load_unknown');
        if (load.busy && load.reason !== 'gpu_busy') throw fault(409, load.reason === 'blender_busy' ? 'blender_busy' : 'load_unknown');
        if (load.busy || load.gpuPercent >= 65) { sawBusy = true; clearSamples = 0; }
        else if (++clearSamples >= (sawBusy ? 2 : 1)) return;
        let waitTimer;
        try { await bounded(() => new Promise(resolve => { waitTimer = setTimeout(resolve, admissionPollMs); })); }
        finally { clearTimeout(waitTimer); }
      }
    } catch (error) {
      check(); throw error;
    } finally { clearTimeout(timer); deadline.abort(); }
  }
  async function playable(session, utterance) {
    const response = await native(`/utterance/${utterance.id}/playable`, {session,timeout:35000,signal:session.abort.signal});
    const data = await response.json();
    if (!MEDIA.test(data.media || '') || !data.media.endsWith('/index.m3u8') || data.session !== session.nativeID || data.portrait !== PORTRAIT) throw fault(503,'invalid_media');
    utterance.mediaPrefix = data.media.slice(0,data.media.lastIndexOf('/')+1);
    const manifestResponse = await native(data.media,{session,signal:session.abort.signal});
    const manifest = await manifestResponse.text();
    if (manifest.length > 200000) throw fault(503,'invalid_media');
    const segments = manifest.split(/\r?\n/).filter(line=>line && !line.startsWith('#'));
    if (segments.length > 750 || segments.some((file,index)=>file !== `segment${index}.ts`)) throw fault(503,'invalid_media');
    const audioSamples = utterance.bytes/2, frameCount = Math.ceil(audioSamples/640);
    const expectedBlocks = Math.ceil(frameCount/10);
    const completed = utterance.sealed && manifest.includes('#EXT-X-ENDLIST');
    if (completed && segments.length !== expectedBlocks) throw fault(503,'incomplete_video');
    if(utterance.reportedBlocks!==segments.length){utterance.reportedBlocks=segments.length;diagnostics.record('render_progress',{blocks:segments.length,frames:Math.min(frameCount,segments.length*10),samples:audioSamples});}
    if(completed)phase(session,'rendered',{frames:frameCount,samples:audioSamples});
    return {media:data.media, session:session.id, portrait:PORTRAIT,
      video:`/utterance/${utterance.id}/video`, videoSupported:audioSamples <= 16000*32,
      pictureTemplate:`/utterance/${utterance.id}/picture/{index}`,
      framesPerSecond:25, blockSeconds:0.4, sealed:utterance.sealed, completed,
      audioSamples, audioDuration:audioSamples/16000, frameCount, expectedBlocks, readyBlocks:segments.length,
      pictures:segments.map((_file,index)=>({index,startFrame:index*10,frameCount:Math.min(10,frameCount-index*10),
        startSeconds:index*.4,duration:Math.min(10,frameCount-index*10)/25,path:`/utterance/${utterance.id}/picture/${index}`}))};
  }
  async function release(session) {
    if (session.releasing) return session.releasing;
    session.abort.abort();
    session.listener?.close();
    phase(session,'closing');
    session.lastCleanupAttempt = now();
    session.releasing = (async () => {
      // Only our random native lease is ever addressed. A different owner is never stopped.
      let confirmed = !session.claimed;
      if (session.claimed) {
        try {
          const response = await native('/session', {method:'DELETE', session, timeout:5000});
          confirmed = (await response.json()).state === 'closed';
        } catch (error) {
          // This response proves that our lease is absent; it never deletes the other owner.
          confirmed = error.status === 409 && error.code === 'not_owner';
        }
      }
      if (confirmed) {
        if (owner === session) owner = null;
        closedSessions.set(session.id,now());
        phase(session,'closed');
      }
      return {state:confirmed?'closed':'closing',confirmed};
    })().finally(()=>{session.releasing=null;});
    return session.releasing;
  }
  async function ordered(session, operation) {
    const previous = session.queue;
    let finish;
    session.queue = new Promise(resolve => {finish = resolve;});
    await previous;
    try {
      if (owner !== session || session.abort.signal.aborted) throw fault(409, 'session_ended');
      return await operation();
    } finally { finish(); }
  }
  async function readBody(req, limit) {
    const chunks = []; let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > limit) throw fault(413, 'body_too_large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  async function readJSON(req) {
    try { return JSON.parse((await readBody(req, 4096)).toString('utf8')); }
    catch (error) { if (error.status) throw error; throw fault(400, 'invalid_json'); }
  }
  const send = (res, status, data) => {
    if (res.destroyed) return;
    res.writeHead(status, {'content-type':'application/json', 'cache-control':'no-store'});
    res.end(JSON.stringify(data));
  };
  const server = http.createServer(async (req, res) => {
    const began=now();let requestRoute=null,requestAuthorized=false;
    res.once('finish',()=>{
      if(requestAuthorized&&requestRoute&&(req.method!=='GET'||res.statusCode>=400))diagnostics.record('request',{route:requestRoute,method:req.method,status:res.statusCode,durationMs:now()-began});
    });
    try {
      if (closing) throw fault(503, 'bridge_closing');
      let host;
      try { host = new URL(`http://${req.headers.host}`).hostname; } catch { throw fault(400, 'invalid_host'); }
      if (!['127.0.0.1','localhost'].includes(host)) throw fault(403, 'local_only');
      const origin = req.headers.origin;
      if (origin && !origins.has(origin)) throw fault(403, 'origin_denied');
      if (origin) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        if (!origin) throw fault(403, 'origin_denied');
        res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('access-control-allow-headers', 'Authorization, Content-Type, X-Orb-Session, X-Audio-Sequence');
        res.setHeader('access-control-max-age', '600');
        res.writeHead(204); res.end(); return;
      }
      if (!authorized(req.headers.authorization)) throw fault(401, 'unauthorized');
      requestAuthorized=true;
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.search) throw fault(400, 'query_not_supported');
      const route = url.pathname;
      requestRoute=routeLabel(route);
      if(route==='/diagnostics'&&req.method==='GET'){
        const job=owner?.utterance;
        return send(res,200,{ok:true,...diagnostics.snapshot(),session:{owned:!!owner,ready:owner?.ready===true,phase:owner?.phase||'idle',closing:owner?.abort.signal.aborted===true},
          listening:owner?.listener?.status()||{state:'disabled',sequence:0},
          utterance:job?{samples:job.bytes/2,seconds:job.bytes/32000,sealed:job.sealed,ageMs:Math.max(0,now()-job.created),
            blocks:job.statusResult?.readyBlocks||0,completed:job.statusResult?.completed===true,videoReady:!!job.videoBytes,
            statusError:job.statusError?.code||null,videoError:job.videoError?.code||null}:null});
      }
      if (route === '/health' && req.method === 'GET') {
        const [renderer, load] = await Promise.all([health(), probeLoad()]);
        return send(res, 200, {ok:true, protocol:1, portrait:PORTRAIT,
          portraitRegistered: renderer.portraits?.includes(PORTRAIT) === true,
          occupied: !!owner || rendererOccupied(renderer), ownSession:!!owner, cleanupPending:owner?.abort.signal.aborted === true || renderer.cleanupPending === true,
          rendererReady:renderer.ready === true, load,
          audio:{sampleRate:16000, channels:1, format:'pcm_s16le', maxPacketSeconds:5, maxUtteranceSeconds:300},
          output:{pictureBlocks:true, framesPerSecond:25, blockSeconds:0.4, playbackRate:1}});
      }
      const clientID = req.headers['x-orb-session'];
      if (typeof clientID !== 'string' || !UUID.test(clientID)) throw fault(400, 'invalid_session');
      if (route === '/session' && req.method === 'DELETE') {
        if (owner?.id === clientID) {
          const receipt = await release(owner);
          return send(res,receipt.confirmed?200:202,receipt);
        }
        // A cancelled claim may arrive after DELETE. Tombstone this exact UUID;
        // never address or release a different native owner.
        closedSessions.set(clientID,now());
        return send(res,200,{state:'closed',confirmed:true});
      }
      if (route === '/session' && req.method === 'POST') {
        const data = await readJSON(req);
        if (data.sessionId !== clientID || data.portrait !== PORTRAIT) throw fault(400, 'invalid_session');
        if (closedSessions.has(clientID)) throw fault(409, 'session_ended');
        if (owner) {
          if(owner.id!==clientID)closedSessions.set(clientID,now());
          throw fault(409, 'occupied');
        }
        const session = {id:clientID, nativeID:randomUUID(), touched:now(), abort:new AbortController(), queue:Promise.resolve(), claimed:false, utterance:null};
        owner = session; // Reserve before asynchronous admission: simultaneous callers cannot both claim.
        phase(session,'admitting');
        const disconnected = () => { if (!res.writableFinished) void release(session); };
        res.once('close', disconnected);
        try {
          await admit(session, data.settleAfterBusy === true);
          if (session.abort.signal.aborted || closing) throw fault(409, 'session_ended');
          // Mark before the request: a timeout after server-side admission still needs cleanup.
          session.claimed = true;
          const response = await native('/session', {method:'POST', session,
            body:JSON.stringify({sessionId:session.nativeID, portrait:PORTRAIT, admission:'exclusive'}), signal:session.abort.signal});
          const result = await response.json();
          session.ready = result.state === 'ready';
          phase(session,session.ready?'ready':'warming');
          return send(res, 202, {...result, session:clientID, portrait:PORTRAIT});
        } catch (error) { error.release=await release(session); throw error; }
        finally { res.removeListener('close', disconnected); }
      }
      const session = owner;
      if (!session || session.id !== clientID) throw fault(409, 'not_owner');
      if (session.abort.signal.aborted) {
        if(route==='/session' && req.method==='GET')return send(res,200,{state:'closing',confirmed:false});
        throw fault(409,'session_closing');
      }
      session.touched = now();
      if (route === '/session') {
        if (req.method === 'GET') {
          const response = await native('/session', {session, signal:session.abort.signal});
          const result = await response.json();
          session.ready = result.state === 'ready';
          if(!session.ready)phase(session,'warming');
          else if(session.phase==='warming')phase(session,'ready');
          return send(res,200,{...result, session:clientID});
        }
        throw fault(405, 'method_not_allowed');
      }
      if(route==='/listening'){
        if(req.method==='POST'){
          const data=await readJSON(req);
          if(typeof data.enabled!=='boolean')throw fault(400,'invalid_listening');
          if(data.enabled&&!session.ready)throw fault(409,'renderer_warming');
          const feed=listener(session);feed.setEnabled(data.enabled);synchronizeListening(session);
          if(!session.utterance&&!session.playing)phase(session,data.enabled?'listening':'ready');
          return send(res,200,feed.status());
        }
        if(req.method==='GET')return send(res,200,session.listener?.status(true)||{state:'disabled',enabled:false,connected:false,locked:false,sequence:0,framesPerSecond:27,frames:[]});
        throw fault(405,'method_not_allowed');
      }
      if(route==='/playback'&&req.method==='POST'){
        const data=await readJSON(req);
        if(typeof data.playing!=='boolean')throw fault(400,'invalid_playback');
        session.playing=data.playing;synchronizeListening(session);
        phase(session,data.playing?'speaking':session.utterance?'held':session.listener?.enabled?'listening':'ready');
        return send(res,200,{playing:session.playing,listening:session.listener?.status()||{state:'disabled'}});
      }
      if (route === '/utterance' && req.method === 'POST') {
        const data = await readJSON(req);
        if (!UUID.test(data.id || '')) throw fault(400, 'invalid_utterance');
        return await ordered(session, async () => {
          if (!session.ready) throw fault(409,'renderer_warming');
          if (session.utterance) throw fault(409, 'utterance_open');
          try {
            await native('/utterance', {method:'POST', body:JSON.stringify({id:data.id, pictureBlocks:1}), session, signal:session.abort.signal});
          } catch (error) { if (error.status >= 500) await release(session); throw error; }
          session.utterance = {id:data.id, sequence:0, bytes:0, sealed:false, last:null, mediaPrefix:null, created:now()};
          synchronizeListening(session);phase(session,'receiving');
          return send(res,201,{id:data.id, pictureBlocks:1});
        });
      }
      const match = /^\/utterance\/([a-f\d-]{36})(?:\/(audio|finish|playable|video|picture\/\d{1,3}))?$/.exec(route);
      const utterance = session.utterance;
      if (MEDIA.test(route) && req.method === 'GET') {
        if (!utterance?.mediaPrefix || !route.startsWith(utterance.mediaPrefix)) throw fault(404,'media_ended');
        const response = await native(route, {session, signal:session.abort.signal});
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length > 8*1024*1024) throw fault(503,'media_too_large');
        res.writeHead(200, {'content-type':response.headers.get('content-type') || 'application/octet-stream','cache-control':'no-store'}); res.end(body); return;
      }
      if (!match || !UUID.test(match[1])) throw fault(404,'not_found');
      if (!utterance || utterance.id !== match[1]) throw fault(409,'utterance_ended');
      const action = match[2];
      if (action === 'audio' && req.method === 'POST') {
        const body = await readBody(req, MAX_PACKET_BYTES);
        const header = req.headers['x-audio-sequence'];
        if (typeof header !== 'string' || !/^\d+$/.test(header) || !body.length || body.length%2) throw fault(400,'invalid_audio');
        const sequence = Number(header), digest = createHash('sha256').update(body).digest('hex');
        return await ordered(session, async () => {
          if (utterance !== session.utterance) throw fault(409,'utterance_ended');
          if (utterance.last?.sequence === sequence && utterance.last.digest === digest) return send(res,200,utterance.last.receipt);
          if (utterance.sealed || !Number.isSafeInteger(sequence) || sequence !== utterance.sequence) throw fault(409,'invalid_audio_sequence');
          if (utterance.bytes + body.length > MAX_AUDIO_BYTES) throw fault(413,'utterance_limit');
          try { await native(route, {method:'POST',body,session,headers:{'content-type':'application/octet-stream','x-audio-sequence':String(sequence)},signal:session.abort.signal}); }
          catch (error) { await release(session); throw error; } // Ambiguous upload is never blindly replayed upstream.
          utterance.bytes += body.length; utterance.sequence++;
          diagnostics.record('audio_received',{samples:utterance.bytes/2,seconds:utterance.bytes/32000});
          const receipt = {sequence:utterance.sequence, seconds:utterance.bytes / PCM_BYTES_PER_SECOND};
          utterance.last = {sequence,digest,receipt};
          return send(res,200,receipt);
        });
      }
      if (action === 'finish' && req.method === 'POST') return await ordered(session, async () => {
        if (utterance !== session.utterance) throw fault(409,'utterance_ended');
        if (!utterance.sealed) {
          try { await native(route,{method:'POST',session,signal:session.abort.signal}); }
          catch (error) { await release(session); throw error; }
          utterance.sealed = true;
          phase(session,'rendering',{samples:utterance.bytes/2,seconds:utterance.bytes/32000});
        }
        return send(res,200,{ok:true, seconds:utterance.bytes / PCM_BYTES_PER_SECOND});
      });
      if (!action && req.method === 'DELETE') return await ordered(session, async () => {
        try { await native(route,{method:'DELETE',session,signal:session.abort.signal}); }
        catch (error) { await release(session); throw error; }
        session.utterance = null;
        synchronizeListening(session);phase(session,session.playing?'speaking':session.listener?.enabled?'listening':'ready');
        return send(res,200,{ok:true});
      });
      if (action === 'playable' && req.method === 'GET') {
        // Separate from the upload queue: waiting for video cannot block the audio needed to render it.
        if (utterance.statusError) throw utterance.statusError;
        if (!utterance.statusPromise && !utterance.statusResult?.completed && (!utterance.checkedAt || now()-utterance.checkedAt>=250)) {
          utterance.statusPromise = playable(session,utterance).then(result=>{utterance.statusResult=result;}).catch(error=>{
            diagnostics.record('render_poll_error',{code:error.code||'render_error',durationMs:now()-utterance.created});
            if (!['renderer_unreachable','renderer_refused'].includes(error.code) || now()-utterance.created>120000)utterance.statusError=error;
          }).finally(()=>{utterance.statusPromise=null;utterance.checkedAt=now();});
        }
        if(utterance.statusResult)return send(res,200,utterance.statusResult);
        return send(res,202,{state:'rendering',completed:false,sealed:utterance.sealed,audioSamples:utterance.bytes/2,audioDuration:utterance.bytes/32000});
      }
      if (action === 'video' && req.method === 'GET') {
        if (!utterance.sealed) throw fault(409,'video_pending');
        if (utterance.bytes > PCM_BYTES_PER_SECOND*32) throw fault(413,'video_job_limit');
        if(utterance.videoError)throw utterance.videoError;
        if(utterance.videoBytes){
          res.writeHead(200,{'content-type':'video/mp4','content-length':utterance.videoBytes.length,'cache-control':'no-store'});res.end(utterance.videoBytes);return;
        }
        if (!utterance.videoPromise) {
          phase(session,'assembling');
          utterance.videoPromise = (async () => {
            const status = utterance.statusResult?.completed ? utterance.statusResult : await playable(session,utterance);
            if (!status.completed) throw fault(409,'video_pending');
            const chunks = new Array(status.readyBlocks);let total = 0,next = 0;
            await Promise.all(Array.from({length:Math.min(4,status.readyBlocks)},async()=>{
              while(next<status.readyBlocks){
                const index=next++;
                const response = await native(`${utterance.mediaPrefix}segment${index}.ts`,{session,signal:session.abort.signal});
                const chunk = Buffer.from(await response.arrayBuffer());
                total += chunk.length;
                if(total>128*1024*1024)throw fault(503,'media_too_large');
                chunks[index]=chunk;
              }
            }));
            try {utterance.videoBytes=await remux(Buffer.concat(chunks),{signal:session.abort.signal});phase(session,'ready_to_play');}
            catch {throw fault(503,'video_remux_failed');}
          })().catch(error=>{diagnostics.record('video_error',{code:error.code||'video_error'});if(error.code!=='video_pending')utterance.videoError=error;}).finally(()=>{utterance.videoPromise=null;});
        }
        return send(res,202,{state:'assembling',videoReady:false});
      }
      if (action?.startsWith('picture/') && req.method === 'GET') {
        if (Number(action.slice(8)) >= 750) throw fault(400,'invalid_picture');
        const response = await native(route,{session,timeout:5000,signal:session.abort.signal});
        if (response.status === 204) {res.writeHead(204);res.end();return;}
        const body = Buffer.from(await response.arrayBuffer());
        if (body.length > 4*1024*1024) throw fault(503,'media_too_large');
        res.writeHead(200,{'content-type':'video/mp4','cache-control':'no-store'}); res.end(body);return;
      }
      throw fault(405,'method_not_allowed');
    } catch (error) {
      if(requestAuthorized)diagnostics.record('request_error',{route:requestRoute||'unknown',status:error.status||500,code:error.code||'bridge_error'});
      send(res,error.status || 500,{error:error.code || 'bridge_error',...(error.release?{release:error.release}:{})});
    }
  });
  server.requestTimeout = 40000;
  server.headersTimeout = 10000;
  const sweep = setInterval(() => {
    if(owner && (owner.abort.signal.aborted ? now()-(owner.lastCleanupAttempt||0)>5000 : now()-owner.touched>leaseMs))void release(owner);
    for(const [id,time]of closedSessions)if(now()-time>10*60000)closedSessions.delete(id);
  },sweepMs);
  sweep.unref();
  async function close() {
    closing = true; clearInterval(sweep);
    if (owner) await release(owner);
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
  return {server,close};
}
