(() => {
  'use strict';
  const {check,delay,until} = BlackOrbCore;
  const trace=(phase,data={})=>globalThis.BlackOrbDiagnostics?.record(phase,data);
  const CHANNEL='black-orb-face-v1';
  const command=(token,name,extra={})=>window.postMessage({channel:CHANNEL,direction:'command',token,command:name,...extra},location.origin);
  function bytes64(bytes) {let value='';for(let i=0;i<bytes.length;i+=8192)value+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(value);}
  class Face {
    constructor(ui) {this.ui=ui;this.session=null;this.job=null;this.context=null;this.captureToken=null;this.source=null;this.video=ui.$('.face-stage video');this.cleanupTask=null;}
    async request(path,method='GET',body,extra={}) {
      const result=await chrome.runtime.sendMessage({type:'black-orb-face-request',path,method,body,session:this.session,...extra});
      if (!result?.ok) {trace('request.error',{operation:path.split('/').at(-1),code:result?.code||'request_failed'});throw Object.assign(new Error(result?.error || 'The Mac Face bridge is not responding. Orb is ready to use.'),{code:result?.code||'request_failed'});}
      return result.data;
    }
    unlock() {
      this.context ||= new AudioContext();
      if(this.unlocking)return this.unlocking;
      const token=crypto.randomUUID();this.unlockToken=token;
      const mainReady=new Promise((resolve,reject)=>{
        const finish=error=>{clearTimeout(timer);window.removeEventListener('message',handler);error?reject(error):resolve();};
        const handler=event=>{const d=event.data;if(event.source!==window||event.origin!==location.origin||d?.channel!==CHANNEL||d.direction!=='event'||d.token!==token)return;if(d.event==='unlocked')finish();if(d.event==='error')finish(new Error(d.message));};
        const timer=setTimeout(()=>finish(new Error('Face audio capture did not become ready. Orb still works.')),8000);
        window.addEventListener('message',handler);
        command(token,'unlock',{workletUrl:chrome.runtime.getURL('face-capture.js')});
      });
      trace('face.unlock');
      const resumed=Promise.race([this.context.resume(),delay(2000).then(()=>{throw new Error('Chrome did not enable the Face speaker. Click Start again.');})]);
      this.unlocking=Promise.all([resumed,mainReady]).finally(()=>{this.unlocking=null;});
      return this.unlocking;
    }
    async ready(signal, {admitting = false} = {}) {
      check(signal);
      if(this.captureUncertain)throw new Error('Face capture cleanup is uncertain. Reload this tab before starting again.');
      if(this.context?.state!=='running')throw new Error('Click Start talking once more to enable Face audio.');
      if(this.session){const own=await this.request('/session');check(signal);if(own.state!=='ready')throw new Error('The Mac Face session is not ready.');return own;}
      trace('face.ready');
      const result=await this.request('/health');check(signal);
      if (result.occupied || result.cleanupPending) throw Object.assign(new Error('Face is already in another conversation or finishing its cleanup. Orb is ready while that finishes.'),{code:'occupied'});
      if (!result.portraitRegistered) throw Object.assign(new Error('Check your portrait file and restart the Face helper.'),{code:'portrait_not_registered'});
      if (!result.load || typeof result.load.busy !== 'boolean' || result.load.reason === 'load_unknown') throw Object.assign(new Error('I could not check the Mac’s load safely. Orb is ready to use.'),{code:'load_unknown'});
      if (result.load.busy) {
        const reason = result.load.reason;
        if (reason === 'gpu_busy' && admitting) {
          trace('face.session.waiting',{reason, gpuPercent:result.load.gpuPercent, timeoutMs:8000});
          this.ui.faceNote('Waiting a few seconds for the Mac to settle. The microphone is off.');
        } else {
          const code = reason === 'blender_busy' ? reason : reason === 'gpu_busy' ? reason : 'load_unknown';
          throw Object.assign(new Error(code === 'blender_busy' ? 'Blender is using the Mac. Face will wait until it is free; Orb is ready.' : code === 'gpu_busy' ? 'The Mac’s GPU is busy right now. Start will wait briefly for it to settle.' : 'I could not check the Mac’s load safely. Orb is ready to use.'),{code});
        }
      }
      if (this.context?.state !== 'running') throw new Error('Click Start talking once more to enable Face audio.');
      return result;
    }
    connect(signal) {
      if(this.connectionTask)return this.connectionTask;
      this.connectionTask=this.openSession(signal).finally(()=>{this.connectionTask=null;});
      return this.connectionTask;
    }
    async openSession(signal) {
      const preflight=await this.ready(signal,{admitting:true});check(signal);
      if(this.session)return;
      this.session=crypto.randomUUID();this.heartbeatFailure=null;
      const pendingLease=this.session;let cancelAdmissionTask;
      const cancelAdmission=()=>{cancelAdmissionTask ||= this.request('/session','DELETE',undefined,{session:pendingLease}).catch(()=>null);};
      signal.addEventListener('abort',cancelAdmission,{once:true});
      try {
        check(signal);
        trace('face.session.open');
        this.ui.faceNote('Checking the Mac and giving it a moment to settle. The microphone is off.');
        const opening=await this.request('/session','POST',{sessionId:this.session,portrait:'local-portrait',settleAfterBusy:preflight.load?.reason==='gpu_busy'});check(signal);
        signal.removeEventListener('abort',cancelAdmission);
        const lease=this.session;
        this.heartbeat=setInterval(()=>this.request('/session').catch(error=>{if(this.session===lease&&!this.cleanupTask){this.heartbeatFailure=error;if(this.continuousPlayback)this.continuousPlayback.producerError ||= error;else this.onFailure?.(error);}}),10000);
        const began=Date.now();let seat=opening;
        while(seat.state!=='ready') {
          check(signal);if(this.heartbeatFailure)throw this.heartbeatFailure;
          if(seat.state!=='warming')throw new Error('The Face session ended while it was waking.');
          if(Date.now()-began>300000)throw new Error('Face is taking too long to wake on the Mac.');
          trace('face.session.warming',{elapsedMs:Date.now()-began});
          this.ui.faceNote(`Preparing your portrait. ${Math.floor((Date.now()-began)/1000)} seconds.`);
          await delay(1000,signal);seat=await this.request('/session');
        }
        trace('face.session.ready',{elapsedMs:Date.now()-began});
        await this.request('/listening','POST',{enabled:true});check(signal);
        this.startListening();this.ui.faceNote('Listening.');
      } catch(error){if(cancelAdmissionTask)await cancelAdmissionTask;await this.release();check(signal);throw error;}
      finally {signal.removeEventListener('abort',cancelAdmission);}
    }
    startListening() {
      this.stopListening();
      const controller=this.listenerController=new AbortController();
      this.listenerQueue=[];let sequence=-1,lastFrameAt=Date.now();
      this.listenerTimer=setInterval(()=>{const frame=this.listenerQueue.shift();if(frame&&!controller.signal.aborted&&!this.listenerHeld)this.ui.listenerFrame?.(frame.image,frame.transition);},1000/27);
      this.listenerTask=(async()=>{
        while(!controller.signal.aborted&&this.session) {
          const batch=await this.request('/listening');
          if(controller.signal.aborted)break;
          if(batch.error||batch.state==='error')throw new Error('The Mac listening animation reported an error. Open Connection details for the trace.');
          if(batch.locked||this.listenerHeld)lastFrameAt=Date.now();
          else if(Date.now()-lastFrameAt>30000)throw new Error('The Mac stopped sending listening pictures. Open Connection details for the trace.');
          if(batch.sequence!==sequence&&Array.isArray(batch.frames)&&batch.frames.length) {
            if(sequence>=0&&batch.sequence>sequence+1)trace('face.listening.gap',{sequence:batch.sequence,packets:batch.sequence-sequence-1});
            sequence=batch.sequence;lastFrameAt=Date.now();
            const frames=await Promise.all(batch.frames.map(async(base64,index)=>{const image=new Image();image.src='data:image/jpeg;base64,'+base64;await image.decode();return {image,transition:index===0&&batch.transition};}));
            if(controller.signal.aborted)break;
            if(!batch.locked&&!this.listenerHeld)this.listenerQueue=this.listenerQueue.concat(frames).slice(-20);
          }
          await delay(300,controller.signal);
        }
      })().catch(error=>{if(!controller.signal.aborted){trace('request.error',{operation:'session',code:'request_failed'});this.heartbeatFailure=error;this.ui.faceNote('The listening picture lost its connection. End and start again.');if(this.continuousPlayback)this.continuousPlayback.producerError ||= error;else this.onFailure?.(error);}});
    }
    stopListening() {this.listenerController?.abort();clearInterval(this.listenerTimer);this.listenerQueue=[];}
    async capture(nativeRead,reply,signal) {
      const token=crypto.randomUUID();this.captureToken=token;
      const buffer=new BlackOrbFaceData.SpeechBuffer();
      const controller=new AbortController();
      const abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});
      let armed=false,done=null,failure=null,cancelled=false;
      const handler=event=>{
        if(event.source!==window||event.origin!==location.origin)return;
        const d=event.data;if(d?.channel!==CHANNEL||d.direction!=='event'||d.token!==token)return;
        try {
          if(d.event==='armed'){armed=true;trace('face.capture.armed');}
          if(d.event==='claimed')trace('face.capture.claimed',{originalRate:d.originalRate});
          if(d.event==='progress'){trace('face.capture.progress',d);const seconds=Math.floor((d.capturedFrames||0)/(d.originalRate||48000));this.ui.faceNote(`Buffering Read Aloud: ${seconds} seconds. I’ll speak once it is ready.`);}
          if(d.event==='cancelled'){cancelled=true;if(d.requiresReload)this.captureUncertain=true;}
          if(d.event==='data'){buffer.append(d);command(token,'ack',{seq:d.seq});}
          if(d.event==='done'){done=buffer.seal(d);trace('face.capture.done',{duration:done.duration,originalFrames:d.originalFrames,pcm16Frames:d.pcm16Frames});}
          if(d.event==='error'){trace('face.capture.error',d);cancelled=true;if(d.requiresReload)this.captureUncertain=true;throw Object.assign(new Error(d.message || 'Face could not capture this Read Aloud voice.'),{code:d.code||'capture_error'});}
        } catch(error){failure=error;controller.abort();}
      };
      window.addEventListener('message',handler);
      try {
        trace('face.capture.arm');command(token,'arm',{workletUrl:chrome.runtime.getURL('face-capture.js'),maxSeconds:900,maxBytes:268435456});
        await until(()=>{if(failure)throw failure;return armed;},{signal:controller.signal,timeout:10000,message:'Face audio capture is unavailable in this page. Orb still works.'});
        this.ui.faceNote('Buffering Read Aloud: 0 seconds. Listening motion stays with you while it buffers.');
        trace('face.capture.wait');
        await nativeRead(reply,controller.signal,()=>trace('media.playing'), {token});
        trace('media.ended');
        await until(()=>{if(failure)throw failure;return done;},{signal:controller.signal,timeout:5000,message:'Face did not receive the end of the spoken answer.'});
        check(signal);return done;
      } catch(error){throw failure || error;}
      finally {
        controller.abort();command(token,'cancel');
        if(armed&&!cancelled){try{await until(()=>cancelled,{timeout:2000,every:25});}catch{this.captureUncertain=true;}}
        // Keep the exact native observer owner through the worklet tail and its
        // cancellation receipt. An uncertain capture receives an explicit stop.
        window.postMessage({channel:'black-orb-media-v1',direction:'command',token,
          command:cancelled&&!this.captureUncertain?'release':'stop'},location.origin);
        this.captureToken=null;window.removeEventListener('message',handler);signal.removeEventListener('abort',abort);
      }
    }
    speak(nativeRead,reply,signal,onPlaying) {
      this.task=this.runSpeak(nativeRead,reply,signal,onPlaying).finally(()=>{this.task=null;});
      return this.task;
    }
    async renderPiece(pcm,index,count,signal,showProgress) {
      check(signal);if(this.heartbeatFailure)throw this.heartbeatFailure;
      const job=crypto.randomUUID(),base='/utterance/'+job;this.job=job;
      trace('face.segment.create',{segmentIndex:index+1,segmentCount:count});
      try {
        await this.request('/utterance','POST',{id:job});check(signal);
        let sequence=0;
        for(let offset=0;offset<pcm.length;offset+=16000) {
          check(signal);const slice=pcm.subarray(offset,Math.min(pcm.length,offset+16000));
          const bytes=new Uint8Array(slice.length*2),view=new DataView(bytes.buffer);
          for(let i=0;i<slice.length;i++)view.setInt16(i*2,slice[i],true);
          await this.request(base+'/audio','POST',undefined,{pcm:bytes64(bytes),sequence:sequence++});
        }
        await this.request(base+'/finish','POST',{});check(signal);
        trace('face.segment.finish',{segmentIndex:index+1,segmentCount:count});
        const started=Date.now();let playable;
        do {
          check(signal);if(this.heartbeatFailure)throw this.heartbeatFailure;
          playable=await this.request(base+'/playable');
          if(playable.error)throw new Error(playable.error);
          trace('face.segment.render',{segmentIndex:index+1,segmentCount:count,framesReady:(playable.readyBlocks||0)*10,totalFrames:playable.frameCount,elapsedMs:Date.now()-started});
          if(showProgress())this.ui.faceNote(`Coming into focus: ${index+1}/${Math.min(2,count)}, ${Math.floor((Date.now()-started)/1000)} seconds${playable.expectedBlocks?', '+Math.min(100,Math.floor((playable.readyBlocks||0)/playable.expectedBlocks*100))+'%':''}.`);
          if(playable.completed)break;
          if(Date.now()-started>12*60*1000)throw new Error('The Mac is taking too long to draw this reply.');
          await delay(800,signal);
        } while(true);
        if(playable.videoSupported===false)throw new Error('This Face segment cannot be played safely.');
        trace('face.segment.download');const videoSince=Date.now();let video;
        do {
          check(signal);video=await this.request(base+'/video');check(signal);
          if(video.base64)break;
          if(Date.now()-videoSince>60000)throw new Error('The Face video could not be prepared.');
          await delay(500,signal);
        } while(true);
        return new Blob([Uint8Array.from(atob(video.base64),c=>c.charCodeAt(0))],{type:'video/mp4'});
      } finally {
        // Only this producer owns this exact job. Release it before claiming the next.
        await this.request(base,'DELETE');if(this.job===job)this.job=null;
      }
    }
    async runSpeak(nativeRead,reply,signal,onPlaying) {
      let timeline=null,producer=null,producerController=null,detach=null;
      try {
        await this.connect(signal);
        const speech=await this.capture(nativeRead,reply,signal);check(signal);
        if(this.captureUncertain)throw new Error('Face capture cleanup could not be confirmed. Reload this tab before starting again.');
        const pieces=BlackOrbFaceData.segments(speech.pcm,{alignFrames:true});
        const audio=this.context.createBuffer(speech.channels.length,speech.channels[0].length,speech.rate);
        speech.channels.forEach((samples,channel)=>audio.copyToChannel(samples,channel));
        speech.channels=null;
        producerController=new AbortController();const productionSignal=producerController.signal;
        detach=()=>producerController.abort();signal.addEventListener('abort',detach,{once:true});check(signal);
        timeline=new BlackOrbFaceTimeline(this.video,productionSignal);
        this.listenerHeld=true;this.listenerQueue=[];
        await this.request('/playback','POST',{playing:true});check(signal);
        let next=0,started=false;
        const appendNext=async()=>{
          const index=next++,piece=pieces[index];
          const blob=await this.renderPiece(speech.pcm.subarray(piece.start,piece.end),index,pieces.length,productionSignal,()=>!started);
          check(productionSignal);
          await timeline.append(blob,Math.ceil((piece.end-piece.start)/640)/25);
          trace('face.segment.ready',{segmentIndex:index+1,segmentCount:pieces.length,duration:timeline.bufferedEnd,bytes:timeline.retainedBytes});
        };
        // Two pieces provide a runway while the next piece is being generated.
        while(next<Math.min(2,pieces.length))await appendNext();
        if(next===pieces.length)await timeline.finish();
        const state={timeline,producerError:null};
        producer=(async()=>{
          while(next<pieces.length) {
            check(productionSignal);
            await timeline.trim(Math.max(0,this.video.currentTime-10));
            // At most ~90 seconds and 64 MiB of encoded picture, including the next clip.
            if(timeline.bufferedEnd-this.video.currentTime>=60||timeline.retainedBytes>=32*1024*1024){await delay(250,productionSignal);continue;}
            await appendNext();
          }
          if(pieces.length>2)await timeline.finish();
        })().catch(error=>{if(!productionSignal.aborted){state.producerError=error;trace('face.playback.error',{code:'playback_picture_degraded'});}});
        started=true;this.continuousPlayback=state;
        try {await this.play(null,audio,signal,onPlaying,state);}
        finally {this.continuousPlayback=null;producerController.abort();await producer;}
        if(state.producerError)throw Object.assign(new Error('You heard the whole reply, but the Face picture could not finish. End and start again.'),{code:'playback_picture_degraded'});
        await this.request('/playback','POST',{playing:false});check(signal);
        this.listenerHeld=false;this.ui.faceNote('Back to you.');
      } catch(error){trace('face.playback.error',{errorName:error.name,code:error.code||(error.name==='AbortError'?'cancelled':'unknown_error')});throw error;}
      finally {
        producerController?.abort();if(detach)signal.removeEventListener('abort',detach);
        if(producer)await producer;timeline?.dispose();
      }
    }
    async play(blob,audio,signal,onPlaying,continuous=null) {
      check(signal);const video=this.video;const url=continuous?null:URL.createObjectURL(blob);let timer=null,source=null;
      const now=()=>globalThis.performance?.now?.() ?? Date.now();
      let audioEnded=false,videoEnded=false,outputDrained=false,failed=null,closed=false,began=null,startedAt=now();
      let pictureWaiting=false;
      let held=false,resuming=false,seeking=false,seekAt=-Infinity,lastSeek=-Infinity,lagSince=null;
      let correctionCount=0,lastTrace=-Infinity,lastVideoProgress=now(),lastAudioProgress=now(),previousAudio=0;
      let previousVideo=video.currentTime||0,previousFrame=null,frameTime=null,frameCallback=null;
      const frameCallbacks=typeof video.requestVideoFrameCallback==='function';
      const abort=()=>{try{source?.stop();}catch{}video.pause();};
      const audioClock=()=>{
        if(began===null)return 0;
        let position=this.context.currentTime;
        try {
          const stamp=this.context.getOutputTimestamp?.(),age=stamp ? now()-stamp.performanceTime : Infinity;
          if(stamp&&Number.isFinite(stamp.contextTime)&&stamp.contextTime>0&&Number.isFinite(stamp.performanceTime)&&stamp.performanceTime>0&&age>=0&&age<=1000) {
            const output=stamp.contextTime+age/1000;
            if(output<=position+.05)position=output;
          }
        } catch {}
        return Math.max(0,Math.min(audio.duration,position-began));
      };
      const snapshot=()=>{const clock=audioClock();return {audioTime:clock,renderAudioTime:began===null?0:Math.max(0,this.context.currentTime-began),videoTime:video.currentTime,
        ...(frameTime===null?{}:{frameTime}),driftMs:(video.currentTime-clock)*1000,elapsedMs:Math.max(0,now()-startedAt),
        sinceVideoProgressMs:Math.max(0,now()-lastVideoProgress),correctionCount,playbackRate:video.playbackRate,
        contextState:this.context.state,paused:video.paused,ended:video.ended,readyState:video.readyState,
        audioEnded,videoEnded,outputDrained,intentionalPause:held,seeking};};
      const fault=(code,message)=>{if(failed||closed)return;failed=Object.assign(new Error(message),{code});trace('face.playback.error',{...snapshot(),code});abort();};
      const pictureFault=(code,message)=>{if(continuous&&began!==null){continuous.producerError ||= Object.assign(new Error(message),{code});video.pause();return;}fault(code,message);};
      const mediaError=()=>pictureFault('playback_media_error','The Face video reported a playback error. The microphone is staying off.');
      const ended=()=>{videoEnded=true;};
      const seeked=()=>{seeking=false;previousFrame=null;previousVideo=video.currentTime;};
      const frame=(timestamp,metadata)=>{
        if(closed)return;
        if(Number.isFinite(metadata.mediaTime)) {
          frameTime=metadata.mediaTime;
          if(!held&&!seeking&&!video.seeking&&!video.paused) {
            if(previousFrame!==null&&frameTime>previousFrame+.02)lastVideoProgress=now();
            previousFrame=frameTime;
          } else previousFrame=null;
        }
        frameCallback=video.requestVideoFrameCallback(frame);
      };
      const playVideo=async()=>{
        check(signal);const timeoutController=new AbortController();
        const stopWaiting=()=>timeoutController.abort();signal.addEventListener('abort',stopWaiting,{once:true});
        try {
          await Promise.race([
            Promise.resolve().then(()=>video.play()).then(()=>{if(closed||signal.aborted)video.pause();},()=>{throw Object.assign(new Error('Chrome could not start the Face video.'),{code:'playback_video_paused'});}),
            delay(8000,timeoutController.signal).then(()=>{throw Object.assign(new Error('The Face video did not start.'),{code:'playback_start_timeout'});})
          ]);
          check(signal);if(failed)throw failed;
        } finally {timeoutController.abort();signal.removeEventListener('abort',stopWaiting);}
      };
      signal.addEventListener('abort',abort,{once:true});video.addEventListener('error',mediaError);video.addEventListener('ended',ended);video.addEventListener('seeked',seeked);
      try {
        trace('face.playback.load');video.muted=true;video.playbackRate=1;if(!continuous){video.src=url;video.load();}
        await until(()=>{if(failed)throw failed;return video.readyState>=3;},{signal,timeout:15000,message:'The Face video could not load.'});
        if(this.context.state!=='running')throw Object.assign(new Error('Face audio is paused by Chrome. Click Start again.'),{code:'playback_context_interrupted'});
        source=this.context.createBufferSource();this.source=source;source.buffer=audio;source.connect(this.context.destination);source.onended=()=>{audioEnded=true;};
        if(source.playbackRate)source.playbackRate.value=1;
        if(frameCallbacks)frameCallback=video.requestVideoFrameCallback(frame);
        video.hidden=false;await playVideo();check(signal);
        began=this.context.currentTime;startedAt=now();lastVideoProgress=startedAt;lastAudioProgress=startedAt;
        source.start(began);trace('face.playback.start',{duration:audio.duration,...snapshot()});onPlaying();this.ui.faceNote('Playing reply.');
        timer=setInterval(()=>{
          if(closed||failed||signal.aborted)return;
          const time=now(),clock=audioClock();if(video.ended)videoEnded=true;
          if(audioEnded&&this.context.state==='running'&&clock>=audio.duration)outputDrained=true;
          if(!outputDrained&&this.context.state!=='running'){fault('playback_context_interrupted','Chrome interrupted the Face audio output. The microphone is staying off.');return;}
          if(clock>previousAudio+.02){lastAudioProgress=time;previousAudio=clock;}
          if(!outputDrained&&time-lastAudioProgress>=8000){fault('playback_audio_stalled','The Face audio clock stopped advancing. The microphone is staying off.');return;}
          if(seeking&&!video.seeking&&time-seekAt>100)seeked();
          if(!frameCallbacks&&!held&&!seeking&&!video.seeking&&!video.paused) {
            if(video.currentTime>previousVideo+.02)lastVideoProgress=time;
            previousVideo=video.currentTime;
          }
          if(time-lastTrace>=1000){lastTrace=time;trace('face.playback.progress',snapshot());}
          if(continuous?.producerError){this.ui.faceNote('My picture fell behind. Keep listening — the whole reply is still here.');return;}
          if(videoEnded)return; // A short video tail may end before the original audio.
          if(continuous&&!continuous.timeline.isBuffered(clock)){
            pictureWaiting=true;
            this.ui.faceNote('My picture is catching up. I’m still here.');return;
          }
          if(pictureWaiting){pictureWaiting=false;lastVideoProgress=time;this.ui.faceNote('Playing reply.');}
          const drift=video.currentTime-clock;
          if(held) {
            if(drift<=.04&&!resuming) {
              resuming=true;
              void playVideo().then(()=>{if(closed||signal.aborted)return;held=false;resuming=false;lastVideoProgress=now();previousFrame=null;previousVideo=video.currentTime;trace('face.playback.progress',{...snapshot(),correction:'resume'});},error=>{resuming=false;if(error.name!=='AbortError')pictureFault(error.code||'playback_video_paused',error.message);});
            }
            return;
          }
          if(video.paused){pictureFault('playback_video_paused','The Face picture was paused before the reply finished. The microphone is staying off.');return;}
          if(time-lastVideoProgress>=8000){pictureFault('playback_video_stalled','The Face picture stopped advancing for eight seconds. The microphone is staying off.');return;}
          // Match the existing native player: the original audio is the master.
          // Only the muted picture is held or sought; neither track changes rate.
          if(time-startedAt<1000||seeking||video.seeking)return;
          if(drift>.25&&!audioEnded) {
            held=true;previousFrame=null;correctionCount++;video.pause();lagSince=null;
            trace('face.playback.progress',{...snapshot(),correction:'hold'});return;
          }
          if(drift<-.35)lagSince??=time;else lagSince=null;
          const target=Math.max(0,Math.min(clock,Number.isFinite(video.duration)?video.duration-.08:clock));
          if(lagSince!==null&&time-lagSince>=300&&time-lastSeek>=1500&&target>.1&&target<audio.duration-.08) {
            seeking=true;seekAt=time;lastSeek=time;previousFrame=null;correctionCount++;
            try {video.currentTime=target;previousVideo=video.currentTime;}
            catch {pictureFault('playback_media_error','The Face picture could not follow its audio. The microphone is staying off.');return;}
            trace('face.playback.progress',{...snapshot(),correction:'seek'});lagSince=null;
          }
        },100);
        // Source.onended is a render-clock receipt. Keep the output device's
        // queued tail owned before the next segment, context close, or mic turn.
        try {await until(()=>{
          if(!outputDrained&&this.context.state!=='running')fault('playback_context_interrupted','Chrome interrupted the Face audio output. The microphone is staying off.');
          if(failed)throw failed;
          if(audioEnded&&this.context.state==='running'&&audioClock()>=audio.duration)outputDrained=true;
          if(continuous&&audioEnded&&outputDrained&&!videoEnded&&this.context.currentTime-began>=audio.duration+.15){
            continuous.producerError ||= Object.assign(new Error('The picture did not finish with the original voice.'),{code:'playback_picture_degraded'});
          }
          return audioEnded&&outputDrained&&(videoEnded||!!continuous?.producerError);
        },{signal,timeout:(audio.duration+10)*1000,every:40,message:'Face did not confirm the end of playback. The microphone is off.'});}
        catch(error){if(!error.code&&error.name!=='AbortError')error.code='playback_timeout';throw error;}
        this.ui.holdSpeakerFrame?.(video);trace(continuous?.producerError?'face.playback.degraded':'face.playback.end');
      } finally {
        closed=true;clearInterval(timer);if(frameCallback!==null)video.cancelVideoFrameCallback?.(frameCallback);abort();source?.disconnect();if(this.source===source)this.source=null;
        signal.removeEventListener('abort',abort);video.removeEventListener('error',mediaError);video.removeEventListener('ended',ended);video.removeEventListener('seeked',seeked);
        video.hidden=true;if(!continuous){video.removeAttribute('src');video.load();URL.revokeObjectURL(url);}
      }
    }
    async release() {
      clearInterval(this.heartbeat);this.stopListening();trace('face.session.release');
      if(this.session){const receipt=await this.request('/session','DELETE');if(receipt.confirmed!==true)throw new Error('Mac Face cleanup is still pending.');this.session=null;this.job=null;}
    }
    cancel() {
      if(this.cleanupTask)return this.cleanupTask;
      this.stopListening();clearInterval(this.heartbeat);
      if(this.captureToken)command(this.captureToken,'cancel');
      else if(this.unlockToken)command(this.unlockToken,'release');
      this.unlockToken=null;
      try{this.source?.stop();}catch{}this.video.pause();
      this.cleanupTask=Promise.allSettled([this.connectionTask,this.task]).then(()=>this.release()).then(async()=>{if(this.context){await this.context.close().catch(()=>{});this.context=null;}}).then(()=>this.captureUncertain?{ok:false,requiresReload:true,message:'Face could not confirm the native voice stopped. Reload this tab before starting again.'}:{ok:true},()=>({ok:false,requiresReload:true,message:'The Mac Face session could not be confirmed released. Reload this tab before starting again.'})).finally(()=>{this.cleanupTask=null;this.listenerHeld=false;this.ui.clearListener?.();this.ui.faceNote('Face is stopped. Ready when you are.');trace('face.cleanup');});
      return this.cleanupTask;
    }
  }
  globalThis.BlackOrbFace=Face;
})();
