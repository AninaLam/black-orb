(function (root) {
  'use strict';
  const abortError = () => new DOMException('Stopped', 'AbortError');
  function check(signal) { if (signal?.aborted) throw abortError(); }
  function delay(ms, signal) {
    check(signal);
    return new Promise((resolve, reject) => {
      const done = () => { signal?.removeEventListener('abort', cancel); resolve(); };
      const timer = setTimeout(done, ms);
      const cancel = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); reject(abortError()); };
      signal?.addEventListener('abort', cancel, {once: true});
    });
  }
  async function until(read, {signal, timeout = 30000, every = 100, message = 'The page did not respond.'} = {}) {
    const start = Date.now();
    while (true) {
      check(signal);
      const value = await read();
      check(signal);
      if (value) return value;
      if (Date.now() - start > timeout) throw new Error(message);
      await delay(every, signal);
    }
  }
  function pauseSeconds(value) {
    if (value === null || value === '') return 5;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(1, Math.min(15, Math.round(n * 2) / 2)) : 5;
  }
  // Silence alone never creates a turn. Short clicks cannot arm the send timer.
  class SilenceGate {
    constructor(seconds = 5) { this.seconds = pauseSeconds(seconds); this.reset(); }
    reset() { this.lastTick = null; this.lastVoice = null; this.voiceMs = 0; this.heard = false; }
    setPause(value, now) {
      this.seconds = pauseSeconds(value);
      // Changing the slider gives the new interval in full, never an immediate send.
      if (this.heard) this.lastVoice = now;
    }
    sample(isSpeech, now) {
      const dt = this.lastTick === null ? 0 : Math.min(100, Math.max(0, now - this.lastTick));
      this.lastTick = now;
      if (isSpeech) {
        this.voiceMs += dt;
        this.lastVoice = now;
        if (this.voiceMs >= 240) this.heard = true;
      } else if (!this.heard && this.lastVoice !== null && now - this.lastVoice > 500) {
        this.voiceMs = 0;
      }
      const elapsed = this.heard ? Math.max(0, now - this.lastVoice) : 0;
      return {heard: this.heard, remaining: Math.max(0, this.seconds - elapsed / 1000),
        progress: this.heard ? Math.min(1, elapsed / (this.seconds * 1000)) : 0,
        ready: this.heard && elapsed >= this.seconds * 1000};
    }
  }
  class TurnLoop {
    constructor(adapter, microphone, onState = () => {}) {
      this.adapter = adapter; this.microphone = microphone; this.onState = onState;
      this.pause = 5; this.state = 'idle'; this.controller = null; this.task = null;
      this.cleanupTask = null; this.stopRequest = null; this.reloadRequired = null; this.reloadDetail = null;
    }
    setPause(value) { this.pause = pauseSeconds(value); this.microphone.setPause(this.pause); }
    emit(state, detail = '', extra = {}) { this.state = state; this.onState({state, detail, ...extra}); }
    start({replay = false} = {}) {
      if (this.task) return this.task;
      if (this.reloadRequired) { this.emit('error', this.reloadRequired, {requiresReload:true,nativeUncertain:this.reloadDetail?.nativeUncertain!==false,pendingTranscript:this.reloadDetail?.pendingTranscript===true,reason:this.reloadDetail?.code}); return Promise.resolve(); }
      this.cleanupTask = null; this.stopRequest = null; this.stopOriginState = null;
      const controller = new AbortController(); this.controller = controller;
      let failure = null, failureState = null, failureCode = null;
      this.task = (replay ? this.runReplay(controller.signal) : this.run(controller.signal)).catch(error => {
        if (!controller.signal.aborted && error.name !== 'AbortError') {
          failure = error.message; failureState = this.state; failureCode = error.code;
          this.emit('stopping', 'Waiting for voice playback to stop.');
        }
      }).finally(async () => {
        this.microphone.stop();
        const result = await this.cleanup();
        if (result?.ok === false) {
          this.reloadRequired = result.message; this.reloadDetail = result;
          this.emit('error', failure ? failure+' '+result.message : result.message, {requiresReload:true,nativeUncertain:result.nativeUncertain!==false,pendingTranscript:result.pendingTranscript===true,originState: failureState || this.stopOriginState, reason: failureCode || result.code});
        }
        else if (this.stopRequest) this.emit(this.stopRequest.state, this.stopRequest.detail);
        else if (failure) this.emit('error', failure, {originState:failureState,reason:failureCode});
        this.controller = null; this.task = null;
      });
      return this.task;
    }
    cleanup() {
      if (!this.cleanupTask) this.cleanupTask = (async () => {
        try { return await this.adapter.cancel(); }
        catch { return {ok: false, requiresReload: true, message: 'ChatGPT’s voice could not be confirmed stopped. Reload this tab before starting again.'}; }
      })();
      return this.cleanupTask;
    }
    async runReplay(signal) {
      this.emit('checking','Checking the last reply. The microphone stays off.');
      const reply=await this.adapter.preflightReplay(signal);check(signal);
      this.emit('loading','Replaying the last reply. The microphone stays off.');
      await this.adapter.readAloud(reply,signal,()=>this.emit('speaking','Replaying the reply with the microphone off.'));
      check(signal);this.stopRequest={state:'paused',detail:'Replay finished. Start talking when you are ready.'};
    }
    async run(signal) {
      this.emit('checking', 'Checking Dictate and Read Aloud.');
      await this.adapter.preflight(signal); check(signal);
      while (true) {
        this.emit('starting', 'Opening the microphone.');
        await this.microphone.open(signal); check(signal);
        await this.adapter.startDictation(signal); check(signal);
        this.emit('listening', 'Take your time. Pause to send your message.');
        await this.microphone.listen(this.pause, signal); check(signal);
        this.microphone.stop();
        this.emit('transcribing', 'Waiting for the transcript.');
        await this.adapter.finishDictation(signal); check(signal);
        // Capture the old reply BEFORE Send; never retry a possibly accepted send.
        const baseline = this.adapter.baseline();
        this.emit('sending', 'Sending your message to this chat.');
        await this.adapter.send(signal); check(signal);
        this.emit('thinking', 'Waiting for the written reply.');
        const reply = await this.adapter.waitReply(baseline, signal); check(signal);
        this.emit('loading', 'Starting Read Aloud.');
        await this.adapter.readAloud(reply, signal, () => this.emit('speaking', 'The microphone will reopen after the reply ends.'));
        check(signal);
        this.emit('settling', 'Getting ready to listen again.');
        await delay(650, signal); // speaker tail / echo clearance, not a playback estimate
      }
    }
    finishNow() { if (this.state === 'listening') this.microphone.finishNow(); }
    stop(state = 'paused', detail = 'Take your time. The microphone is off.', reason = 'manual_stop') {
      if(this.state!=='stopping')this.stopOriginState=this.state;
      root.BlackOrbDiagnostics?.record('turn.stop',{reason,originState:this.stopOriginState});
      this.stopRequest = {state, detail};
      this.controller?.abort(); this.microphone.stop();
      if (this.task) {
        this.emit('stopping', 'Waiting for voice playback to stop.');
        this.cleanup();
      } else {
        this.emit(state, detail);
        this.cleanup().then(result => {
          if (result?.ok === false) {
            this.reloadRequired = result.message; this.reloadDetail = result;
            this.emit('error', result.message, {requiresReload:true,nativeUncertain:result.nativeUncertain!==false,pendingTranscript:result.pendingTranscript===true,reason:result.code,originState:this.stopOriginState});
          }
        });
      }
    }
  }
  const api = {check, delay, until, pauseSeconds, SilenceGate, TurnLoop};
  root.BlackOrbCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
