// Optional MAIN-world native-player capture. No microphone, TTS, network transport,
// or independent play() interception. This file also serves as its AudioWorklet module.
(() => {
  'use strict';
  const PROCESSOR = 'black-orb-original-audio-v1';
  if (typeof AudioWorkletProcessor === 'function' && typeof registerProcessor === 'function') {
    class OriginalAudioCollector extends AudioWorkletProcessor {
      constructor(options) {
        super();
        const config = options?.processorOptions || {};
        this.chunkFrames = Math.max(128, Math.min(16384, Math.round(sampleRate / 4)));
        this.maxFrames = Math.floor(sampleRate * Math.min(900, config.maxSeconds || 900));
        this.maxBytes = Math.min(268435456, config.maxBytes || 268435456);
        this.credits = 4; this.seq = 0; this.frames = 0; this.pcmFrames = 0; this.bytes = 0;
        this.used = 0; this.channels = 0; this.buffers = null; this.pcm = [];
        this.ratio = sampleRate / 16000; this.phase = 0; this.sum = 0; this.dead = false;
        this.port.onmessage = ({data}) => {
          if (data?.command === 'credit' && Number.isInteger(data.seq)) this.credits = Math.min(4, this.credits + 1);
          else if (data?.command === 'cancel') this.dead = true;
          else if (data?.command === 'finish' && !this.dead) {
            if (!this.flush()) return;
            this.dead = true;
            this.port.postMessage({event: 'sealed', originalFrames: this.frames, pcm16Frames: this.pcmFrames, totalBytes: this.bytes});
          }
        };
      }
      fail(code) { if (!this.dead) this.port.postMessage({event: 'error', code}); this.dead = true; return false; }
      allocate() { this.buffers = Array.from({length: this.channels}, () => new Float32Array(this.chunkFrames)); }
      flush() {
        if (!this.used) return true;
        if (this.credits <= 0) return this.fail('backpressure');
        const original = this.buffers.map(channel => channel.slice(0, this.used).buffer);
        const pcm16 = new Int16Array(this.pcm).buffer;
        const bytes = original.reduce((sum, buffer) => sum + buffer.byteLength, pcm16.byteLength);
        if (this.bytes + bytes > this.maxBytes) return this.fail('byte_limit');
        this.credits--; this.bytes += bytes;
        const packet = {event: 'data', seq: this.seq++, originalRate: sampleRate, channels: this.channels,
          originalOffset: this.frames - this.used, originalFrames: this.used,
          pcm16Offset: this.pcmFrames, original, pcm16};
        this.pcmFrames += this.pcm.length;
        this.port.postMessage(packet, [...original, pcm16]);
        this.used = 0; this.pcm = []; this.allocate();
        return true;
      }
      resample(value) {
        // Streaming area-average conversion: maintains fractional phase across chunks.
        // Playback retains the full-rate channels; this mono16k copy is for the renderer.
        let left = 1;
        while (left > 1e-8) {
          const take = Math.min(left, this.ratio - this.phase);
          this.sum += value * take; this.phase += take; left -= take;
          if (this.phase >= this.ratio - 1e-8) {
            const sample = Math.max(-1, Math.min(1, this.sum / this.ratio));
            this.pcm.push(Math.round(sample * (sample < 0 ? 32768 : 32767)));
            this.sum = 0; this.phase = 0;
          }
        }
      }
      process(inputs, outputs) {
        for (const output of outputs) for (const channel of output) channel.fill(0);
        if (this.dead) return false;
        const input = inputs[0];
        if (!input?.length || !input[0]?.length) return true;
        if (input.length > 2) return this.fail('channel_count');
        if (!this.channels) { this.channels = input.length; this.allocate(); }
        if (input.length !== this.channels) return this.fail('channel_change');
        for (let frame = 0; frame < input[0].length; frame++) {
          if (this.frames >= this.maxFrames) return this.fail('duration_limit');
          let mono = 0;
          for (let channel = 0; channel < this.channels; channel++) {
            const value = input[channel][frame];
            if (!Number.isFinite(value)) return this.fail('invalid_samples');
            this.buffers[channel][this.used] = value; mono += value / this.channels;
          }
          this.resample(mono); this.used++; this.frames++;
          if (this.used === this.chunkFrames && !this.flush()) return false;
        }
        return true;
      }
    }
    registerProcessor(PROCESSOR, OriginalAudioCollector);
    return;
  }

  if (typeof window === 'undefined' || globalThis.BlackOrbFaceCapture) return;
  const CHANNEL = 'black-orb-face-v1';
  const MAX_SECONDS = 900, MAX_BYTES = 268435456, MAX_UNACKED_BYTES = 16777216;
  let session = null, prepared = null, preparing = null, prepareEpoch = 0, packagedURL = null;
  const validToken = token => typeof token === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(token);
  const workletURL = value => typeof value === 'string' && /^chrome-extension:\/\/[a-p]{32}\/face-capture\.js$/.test(value);
  const emit = (token, event, extra = {}, transfer = []) => window.postMessage({channel: CHANNEL, direction: 'event', token, event, ...extra}, location.origin, transfer);
  const current = s => session === s && !s.dead;
  const failError = (code, message) => Object.assign(new Error(message), {code});
  const check = s => { if (!current(s)) throw failError('cancelled', 'Face capture was cancelled.'); };
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function bounded(promise, ms, code, message) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(failError(code, message)), ms); })]); }
    finally { clearTimeout(timer); }
  }
  function closePrepared() {
    prepareEpoch++;
    const old = prepared; prepared = null; preparing = null;
    old?.context.close().catch(() => {});
  }
  async function prepare(url) {
    if (!workletURL(url)) throw failError('worklet_url', 'Face capture requires its packaged extension worklet.');
    if (packagedURL && packagedURL !== url) throw failError('worklet_url', 'The Face worklet package changed. Reload this tab.');
    packagedURL ||= url;
    if (prepared?.url === url && prepared.context.state === 'running') return prepared;
    if (preparing) return preparing;
    if (prepared) { prepared.context.close().catch(() => {}); prepared = null; }
    const epoch = prepareEpoch;
    preparing = (async () => {
      const Context = globalThis.AudioContext;
      if (!Context || typeof globalThis.AudioWorkletNode !== 'function') throw failError('unsupported', 'This browser cannot capture native audio for Face.');
      const context = new Context({latencyHint: 'interactive'});
      try {
        if (!context.audioWorklet?.addModule) throw failError('unsupported', 'AudioWorklet is unavailable.');
        await bounded(context.audioWorklet.addModule(url), 5000, 'worklet_timeout', 'The Face audio worklet did not load.');
        await bounded(context.resume(), 1500, 'context_suspended', 'Click Start again to allow Face audio processing.');
        if (context.state !== 'running') throw failError('context_suspended', 'Chrome has not allowed Face audio processing.');
        if (!Number.isFinite(context.sampleRate) || context.sampleRate < 8000 || context.sampleRate > 192000) throw failError('sample_rate', 'This audio sample rate is unsupported for Face capture.');
        if (epoch !== prepareEpoch) throw failError('cancelled', 'Face audio preparation was cancelled.');
        prepared = {context, url}; return prepared;
      } catch (error) { context.close().catch(() => {}); throw error; }
    })();
    try { return await preparing; } finally { if (epoch === prepareEpoch) preparing = null; }
  }
  function listen(s, target, name, fn, options = false) {
    target.addEventListener(name, fn, options);
    s.cleanups.push(() => target.removeEventListener(name, fn, options));
  }
  function clean(s, stop) {
    clearInterval(s.watchdog); clearTimeout(s.drainTimer); clearTimeout(s.armTimer);
    s.cleanups.splice(0).forEach(fn => fn());
    if (s.node) { s.node.port.onmessage = null; s.node.port.postMessage({command: 'cancel'}); s.node.disconnect(); s.node.port.close?.(); }
    s.source?.disconnect(); s.sink?.disconnect();
    s.stream?.getTracks().forEach(track => track.stop());
    if (stop && s.media && !s.media.paused && !s.media.ended) { try { s.media.pause(); } catch {} }
    // Never unmute a still-playing native player, including a failed pause().
    if (s.media && (s.media.paused || s.media.ended)) s.media.muted = s.previousMuted;
    return !s.media || s.media.paused || s.media.ended;
  }
  function fail(s, code, message, extra = {}) {
    if (!current(s)) return;
    s.dead = true; const stopped = clean(s, true); s.pending.clear(); session = null;
    closePrepared();
    emit(s.token, 'error', {code, message, requiresReload: !stopped, nativeEnded: !!s.nativeEnded,
      capturedFrames: s.frames, ...extra});
  }
  function maybeDone(s) {
    if (!current(s) || !s.nativeEnded || !s.sealed || s.pending.size) return;
    if (!s.frames || !s.hasEnergy) { fail(s, 'empty_capture', 'Native audio was silent or inaccessible to Face capture.'); return; }
    s.phase = 'done'; clean(s, false);
    emit(s.token, 'done', {originalRate: s.rate, channels: s.channels, originalFrames: s.frames, pcm16Frames: s.pcmFrames, totalBytes: s.totalBytes});
  }
  function nativeEnd(s) {
    if (!current(s) || s.nativeEnded) return;
    s.nativeEnded = true; s.nativeEndAt = Date.now();
    // Preserve the terminal native state before the page's ended handler unloads
    // or resets its player. This receipt is never inferred from elapsed duration.
    s.lastProgressAt = undefined; progress(s, s.nativeEndAt);
    if (s.sealed) { maybeDone(s); return; }
    // One seal request whether the native event or the ended-property poll wins.
    const drain = Math.min(500, Math.max(50, ((s.context.baseLatency || 0) + (s.context.outputLatency || 0)) * 1000 + 25));
    s.drainTimer = setTimeout(() => { if (current(s)) s.node.port.postMessage({command: 'finish'}); }, drain);
  }
  function progress(s, now) {
    if (s.lastProgressAt !== undefined && now - s.lastProgressAt < 1000) return;
    s.lastProgressAt = now;
    const time = s.media.currentTime, duration = s.media.duration;
    const waiting = !!s.playingAt && !s.nativeEnded && now - s.nativeLastAdvanceAt >= 20000;
    emit(s.token, 'progress', {
      ...(Number.isFinite(time) && time >= 0 ? {currentTime: time} : {}),
      ...(Number.isFinite(duration) && duration >= 0 ? {duration} : {}),
      paused: !!s.media.paused, ended: !!s.media.ended, muted: !!s.media.muted,
      contextState: s.context.state, trackState: s.track?.readyState === 'live' ? 'live' : s.track?.readyState === 'ended' ? 'ended' : 'unknown',
      trackMuted: !!s.track?.muted, capturedFrames: s.frames, originalRate: s.context.sampleRate,
      capturedSeconds: s.frames / s.context.sampleRate, pendingAcks: s.pending.size, lastSeq: s.nextSeq - 1,
      sinceLastDataMs: Math.max(0, now - s.lastDataAt), waitMs: s.playingAt ? Math.max(0, now - s.nativeLastAdvanceAt) : 0,
      workletSealed: !!s.sealed, nativeEnded: !!s.nativeEnded, status: waiting ? 'buffering' : s.nativeEnded ? 'ended' : 'capturing'
    });
  }
  function acceptData(s, data) {
    if (!current(s) || s.phase === 'done') return;
    if (data?.event === 'error') { fail(s, data.code || 'processor_error', 'Face audio capture stopped before a complete reply was collected.'); return; }
    if (data?.event === 'sealed') {
      if (data.originalFrames !== s.frames || data.pcm16Frames !== s.pcmFrames || data.totalBytes !== s.totalBytes) { fail(s, 'sample_mismatch', 'The Face audio sample receipt did not match.'); return; }
      s.sealed = true; maybeDone(s); return;
    }
    if (data?.event !== 'data') return;
    const originals = data.original;
    const frames = data.originalFrames;
    if (data.seq !== s.nextSeq || data.originalOffset !== s.frames || data.pcm16Offset !== s.pcmFrames ||
        data.originalRate !== s.context.sampleRate || !Number.isInteger(frames) || frames < 1 || frames > 16384 ||
        !Array.isArray(originals) || originals.length < 1 || originals.length > 2 || data.channels !== originals.length ||
        originals.some(buffer => !(buffer instanceof ArrayBuffer) || buffer.byteLength !== frames * 4) ||
        !(data.pcm16 instanceof ArrayBuffer) || data.pcm16.byteLength % 2 ||
        data.pcm16.byteLength > (Math.ceil(frames * 16000 / data.originalRate) + 1) * 2) {
      fail(s, 'invalid_packet', 'Face audio capture returned an invalid sample packet.'); return;
    }
    const bytes = originals.reduce((sum, buffer) => sum + buffer.byteLength, data.pcm16.byteLength);
    if (s.totalBytes + bytes > s.maxBytes || s.frames + frames > s.maxSeconds * data.originalRate || s.pendingBytes + bytes > MAX_UNACKED_BYTES) {
      fail(s, 'buffer_limit', 'This reply exceeds the Face audio buffer limit.'); return;
    }
    for (const buffer of originals) if (!s.hasEnergy) {
      const samples = new Float32Array(buffer);
      for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) > 0.00001) { s.hasEnergy = true; break; }
    }
    s.nextSeq++; s.frames += frames; s.pcmFrames += data.pcm16.byteLength / 2; s.totalBytes += bytes;
    s.rate = data.originalRate; s.channels = data.channels; s.lastDataAt = Date.now();
    s.pendingBytes += bytes; s.pending.set(data.seq, {bytes, at: Date.now()});
    const {event, ...packet} = data;
    emit(s.token, 'data', packet, [...originals, data.pcm16]);
  }
  async function attach(s, media) {
    check(s);
    if (!(media instanceof HTMLMediaElement) || media instanceof HTMLVideoElement) throw failError('not_audio', 'Face requires the owned native audio player.');
    if (typeof media.captureStream !== 'function') throw failError('unsupported', 'This native player does not support audio capture.');
    if (!media.paused || media.currentTime > 0.05 || media.playbackRate !== 1) throw failError('player_not_fresh', 'Face must capture this reply from its beginning at normal speed.');
    s.media = media; s.previousMuted = media.muted;
    try { s.stream = media.captureStream(); }
    catch { throw failError('capture_blocked', 'Chrome blocked capture of this native audio.'); }
    const began = Date.now();
    let tracks;
    while (true) {
      check(s); tracks = s.stream.getAudioTracks();
      if (tracks.length) break;
      if (Date.now() - began > 8000) throw failError('no_audio_track', 'No capturable native audio track appeared. The player may be unsupported or cross-origin protected.');
      await delay(25);
    }
    if (tracks.length !== 1 || tracks[0].readyState === 'ended') throw failError('audio_tracks', 'The native audio track could not be owned safely.');
    s.track = tracks[0];
    check(s);
    if (Number.isFinite(media.duration) && media.duration > s.maxSeconds) throw failError('duration_limit', 'This reply is longer than the Face capture limit.');
    s.context = prepared.context;
    if (s.context.state !== 'running') throw failError('context_suspended', 'Face audio processing is suspended. Start again with a click.');
    s.node = new AudioWorkletNode(s.context, PROCESSOR, {numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 2, channelCountMode: 'max', processorOptions: {maxSeconds: s.maxSeconds, maxBytes: s.maxBytes}});
    s.node.port.onmessage = ({data}) => acceptData(s, data);
    listen(s, s.node, 'processorerror', () => fail(s, 'processor_error', 'The Face audio collector stopped.'));
    s.source = s.context.createMediaStreamSource(s.stream);
    s.sink = s.context.createGain(); s.sink.gain.value = 0;
    s.source.connect(s.node); s.node.connect(s.sink); s.sink.connect(s.context.destination);
    listen(s, media, 'playing', () => {
      if (!s.playingAt) { s.playingAt = Date.now(); s.nativeLastAdvanceAt = s.playingAt; }
    });
    // At-target capture listeners precede ordinary ended listeners, even those
    // installed earlier by the page. Its cleanup may synchronously reset ended.
    listen(s, media, 'ended', event => { if (event.target === media && (event.isTrusted || media.ended)) nativeEnd(s); }, true);
    listen(s, media, 'pause', () => {
      if (!s.nativeEnded && !media.ended) fail(s, 'native_paused', 'Native Read Aloud paused before Face capture completed.', {mediaEvent: 'pause'});
    });
    for (const name of ['error', 'emptied', 'seeking', 'ratechange']) listen(s, media, name, () => {
      // Only an already-received native ending permits page teardown while the
      // worklet drains. A mid-reply change still fails, even near its duration.
      if (!s.nativeEnded) fail(s, 'native_changed', 'Native Read Aloud changed during Face capture.', {mediaEvent: name,
        ...(Number.isFinite(media.currentTime) ? {currentTime: media.currentTime} : {}),
        ...(Number.isFinite(media.duration) ? {duration: media.duration} : {})});
    });
    listen(s, s.stream, 'addtrack', () => fail(s, 'track_changed', 'The native audio source changed during capture.'));
    media.muted = true; s.phase = 'capturing'; s.lastDataAt = Date.now();
    s.nativeLastTime = media.currentTime; s.nativeStartTime = media.currentTime; s.nativeLastAdvanceAt = Date.now();
    s.watchdog = setInterval(() => {
      if (!current(s) || s.phase === 'done') return;
      const now = Date.now();
      if (media.ended) nativeEnd(s);
      if (!current(s) || s.phase === 'done') return;
      if (Number.isFinite(media.currentTime) && media.currentTime > s.nativeLastTime + 0.0001) {
        s.nativeLastTime = media.currentTime; s.nativeLastAdvanceAt = now; s.bufferingWarned = false;
      }
      progress(s, now);
      if (s.context.state !== 'running') { fail(s, 'context_suspended', 'Face audio processing was suspended.'); return; }
      if (now - s.createdAt > (s.maxSeconds + 60) * 1000) { fail(s, 'duration_limit', 'Face capture exceeded its time limit.'); return; }
      const oldest = s.pending.values().next().value;
      if (oldest && now - oldest.at > 10000) { fail(s, 'ack_timeout', 'The Face audio consumer stopped accepting samples.'); return; }
      if (s.nativeEnded) {
        if (!s.sealed && now - s.nativeEndAt > 5000) fail(s, 'seal_timeout', 'Native Read Aloud ended, but Face capture did not finish sealing the audio.');
        return;
      }
      if (s.playingAt) {
        const stalledFor = now - s.nativeLastAdvanceAt;
        if (stalledFor >= 45000) { fail(s, 'native_progress_timeout', 'Native Read Aloud stopped advancing before the reply finished. Face capture has stopped.'); return; }
        if (stalledFor >= 20000 && !s.bufferingWarned) {
          s.bufferingWarned = true;
          emit(s.token, 'buffering', {currentTime: Number.isFinite(media.currentTime) ? media.currentTime : 0, waitMs: stalledFor});
        }
        // During genuine native buffering there may be no capture samples. Allow
        // that pause up to the explicit progress deadline rather than failing at5s.
        if (stalledFor < 2000 && now - s.lastDataAt > 5000) { fail(s, 'no_samples', 'The native player supplied no capturable audio samples.'); return; }
        if (!s.hasEnergy && media.currentTime - s.nativeStartTime > 5) fail(s, 'silent_capture', 'Native audio is silent or inaccessible to Face capture.');
      }
    }, 250);
    emit(s.token, 'claimed', {originalRate: s.context.sampleRate, nativeMuted: true});
    progress(s, Date.now());
  }
  function claim(media, token) {
    const s = session;
    if (!s || s.token !== token || s.dead) return null;
    if (s.media && s.media !== media) {
      fail(s, 'multiple_players', 'This reply used more than one native audio player. Face capture stopped.');
      return Promise.reject(failError('multiple_players', 'Face capture cannot follow multiple native players.'));
    }
    if (s.claimPromise) return s.claimPromise;
    clearTimeout(s.armTimer);
    s.claimPromise = (async () => {
      if (s.phase !== 'armed') throw failError('not_armed', 'Face capture was not ready before native playback.');
      await attach(s, media); check(s);
    })().catch(error => { fail(s, error.code || 'capture_error', error.message); throw error; });
    return s.claimPromise;
  }
  function allowPlay(media, token) { return !!session && !session.dead && !session.nativeEnded && session.token === token && session.media === media && session.phase === 'capturing'; }
  async function command(data) {
    const token = data.token;
    if (!validToken(token)) return;
    if (data.command === 'unlock') {
      try { await prepare(data.workletUrl); emit(token, 'unlocked'); }
      catch (error) { if (error.code !== 'cancelled') emit(token, 'error', {code: error.code || 'worklet_blocked', message: error.message}); }
      return;
    }
    if (data.command === 'arm') {
      if (session) { emit(token, 'error', {code: 'busy', message: 'Release the previous Face audio capture first.'}); return; }
      const s = {token, phase: 'preparing', dead: false, createdAt: Date.now(), maxSeconds: Math.max(1, Math.min(MAX_SECONDS, Number(data.maxSeconds) || MAX_SECONDS)),
        maxBytes: Math.max(1048576, Math.min(MAX_BYTES, Number(data.maxBytes) || MAX_BYTES)), cleanups: [], pending: new Map(), pendingBytes: 0,
        frames: 0, pcmFrames: 0, totalBytes: 0, nextSeq: 0, hasEnergy: false, nativeEnded: false, sealed: false};
      session = s;
      try {
        await prepare(data.workletUrl); check(s); s.phase = 'armed';
        s.armTimer = setTimeout(() => fail(s, 'claim_timeout', 'The owned native audio player did not appear.'), 45000);
        emit(token, 'armed', {maxSeconds: s.maxSeconds, maxBytes: s.maxBytes});
      }
      catch (error) { fail(s, error.code || 'worklet_blocked', error.message); }
      return;
    }
    const s = session;
    if (!s && (data.command === 'cancel' || data.command === 'release')) { closePrepared(); emit(token, 'cancelled', {requiresReload: false}); return; }
    if (!s || s.token !== token) return;
    if (data.command === 'ack' && Number.isInteger(data.seq)) {
      const pending = s.pending.get(data.seq);
      if (!pending) return;
      s.pending.delete(data.seq); s.pendingBytes -= pending.bytes;
      s.node?.port.postMessage({command: 'credit', seq: data.seq}); maybeDone(s);
    } else if (data.command === 'cancel' || data.command === 'release') {
      s.dead = true; const stopped = clean(s, true); s.pending.clear(); session = null; closePrepared();
      emit(token, 'cancelled', {requiresReload: !stopped});
    }
  }
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== CHANNEL || event.data.direction !== 'command') return;
    void command(event.data);
  });
  globalThis.BlackOrbFaceCapture = Object.freeze({claim, allowPlay});
})();
