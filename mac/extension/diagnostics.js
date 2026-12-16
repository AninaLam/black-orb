(function (root) {
  'use strict';
  const KEY = 'blackOrbDiagnosticsV1', MAX_EVENTS = 200, MAX_BYTES = 131072;
  const PHASES = new Set([
    'boot','idle','checking','starting','listening','transcribing','sending','thinking','loading','speaking','settling','stopping','paused','error','unknown',
    'mic.open','mic.ready','mic.listening','mic.signal','mic.closed','mic.error',
    'turn.stop','dictation.start','dictation.recording','dictation.finish','dictation.transcribing','dictation.complete','dictation.interrupted','dictation.cancel','dictation.cancelled','dictation.progress','dictation.error','native.cleanup.error',
    'face.unlock','face.ready','face.capture.arm','face.capture.armed','face.capture.claimed','face.capture.data','face.capture.progress','face.capture.wait','face.capture.waiting','face.capture.done','face.capture.cancel','face.capture.cancelled','face.capture.error',
    'face.listening.gap','face.session.open','face.session.waiting','face.session.warming','face.session.ready','face.session.heartbeat','face.session.release',
    'face.segment.create','face.segment.upload','face.segment.finish','face.segment.render','face.segment.ready','face.segment.download',
    'face.playback.load','face.playback.start','face.playback.progress','face.playback.end','face.playback.degraded','face.playback.error','face.cleanup',
    'face.listening.gap','request.start','request.end','request.error','media.armed','media.playing','media.waiting','media.stalled','media.pause','media.ended','media.error'
  ]);
  const STATUS = new Set(['unknown','idle','checking','starting','listening','transcribing','sending','thinking','loading','speaking','settling','stopping','paused','armed','preparing','capturing','buffering','collecting','warming','ready','queued','uploading','generating','rendering','completed','complete','done','playing','waiting','stalled','ended','error','failed','cancelled','blocked','released','unavailable','open','closed','running','suspended','interrupted','supported','unsupported','ok','live']);
  const CODES = new Set([
    'microphone_permission_denied','microphone_not_found','microphone_unavailable','microphone_open_failed','microphone_context_interrupted','microphone_track_ended','microphone_sampling_failed','microphone_invalid_samples',
    'timeline_invalid_media','timeline_unsupported','timeline_closed','timeline_media_error','timeline_append_error','timeline_operation_aborted','timeline_timeout','timeline_finished','timeline_incompatible_codec','timeline_duration_mismatch','timeline_gap','timeline_invalid_trim','timeline_not_ready','playback_picture_degraded','playback_video_stalled','playback_audio_stalled','playback_context_interrupted','playback_media_error','playback_start_timeout','playback_video_paused',
    'manual_stop','listening_error','dictation_start_timeout','dictation_finish_unavailable','transcript_timeout','transcript_unconfirmed','native_cleanup_timeout',
    'unknown_error','cancelled','unsupported','worklet_url','worklet_timeout','worklet_blocked','context_suspended','sample_rate','not_audio','player_not_fresh','capture_blocked','no_audio_track','audio_tracks','duration_limit','processor_error','native_paused','native_changed','track_changed','ack_timeout','no_samples','silent_capture','multiple_players','not_armed','capture_error','busy','claim_timeout','empty_capture','sample_mismatch','invalid_packet','buffer_limit','backpressure','byte_limit','channel_count','channel_change','invalid_samples',
    'gpu_busy','blender_busy','admission_timeout','session_ended','load_unknown','occupied','portrait_not_registered','renderer_unreachable','warming','request_timeout','request_failed','runtime_unavailable','native_start_timeout','native_end_timeout','native_progress_timeout','seal_timeout','capture_end_timeout','session_timeout','render_timeout','video_timeout','playback_timeout','playback_stalled','cleanup_uncertain','unsent_draft','dictation_unavailable','read_aloud_unavailable','route_changed','tab_hidden','permission_denied','autoplay_blocked','storage_unavailable','storage_write_failed'
  ]);
  const NUMBERS = new Set(['gpuPercent','rms','peak','threshold','noiseFloor','sampleTicks','sampleCount','signalAgeMs','zeroSignalMs','clockAdvanceMs','level','remaining','renderAudioTime','frameTime','sinceVideoProgressMs','correctionCount','playbackRate','stableMs','turn','attempt','seq','sequence','samples','originalFrames','pcm16Frames','frames','framesReady','totalFrames','receivedFrames','expectedFrames','capturedFrames','capturedSeconds','renderedSeconds','bytes','totalBytes','pendingBytes','chunks','packets','pendingChunks','pendingAcks','lastSeq','originalRate','sampleRate','channels','segmentIndex','segmentCount','durationMs','duration','currentTime','elapsedMs','sinceLastDataMs','lastAdvanceMs','lastProgressMs','progress','httpStatus','audioTime','videoTime','driftMs','readyState','networkState','pauseSeconds','timeoutMs','waitMs','requestCount']);
  const BOOLEANS = new Set(['signalReceived','noSignal','streamActive','trackEnabled','speech','heard','outputDrained','audioEnded','videoEnded','intentionalPause','seeking','hasDraft','sendEnabled','dictateEnabled','activeDictationControl','ownedRootConnected','finishing','cancelClicked','pendingTranscript','submitControl','stopControl','ok','nativeEnded','workletSealed','requiresReload','nativeUncertain','hasAudio','hasVideo','ready','completed','playing','paused','ended','muted','trackMuted','nativeMuted','hasEnergy','cancelled','occupied','portraitRegistered','busy']);
  const ENUMS = {
    status: STATUS, contextState: STATUS, mediaState: STATUS, captureState: STATUS, trackState: STATUS, originState: STATUS,
    mediaEvent:new Set(['error','emptied','seeking','ratechange','pause']),
    correction:new Set(['hold','resume','seek']),
    signalStatus:new Set(['sampling','missing','received','closed','error']),signalTransition:new Set(['first','missing','restored','periodic']),
    view: new Set(['orb','face']), method: new Set(['GET','POST','DELETE']),
    operation: new Set(['health','session','utterance','audio','finish','playable','video','capture','playback','cleanup','unlock','dictation','read_aloud']),
    errorName: new Set(['Error','AbortError','NotAllowedError','NotFoundError','NotReadableError','OverconstrainedError','NotSupportedError','SecurityError','InvalidStateError','TypeError','TimeoutError','NetworkError'])
  };
  const OBSERVATIONS = new Set(['mic.signal','turn.stop','dictation.progress','face.listening.gap','request.start','request.end','request.error','media.armed','media.playing','media.waiting','media.stalled','media.pause','media.ended','media.error','face.capture.data','face.capture.progress','face.capture.wait','face.capture.waiting','face.session.heartbeat','face.playback.progress']);
  const clone = value => JSON.parse(JSON.stringify(value));
  const version = value => typeof value === 'string' && /^\d{1,5}(?:\.\d{1,5}){0,3}$/.test(value) ? value : 'unknown';
  const number = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e12 ? Math.round(value * 1e6) / 1e6 : null;
  const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.floor(value) : null;
  function details(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    // Iterate our schema, never the caller's keys. Free text, nested objects,
    // URLs, identifiers, credentials, buffers, and audio samples cannot pass.
    for (const key of NUMBERS) {
      const n = number(value[key]);
      if (n !== null && (n >= 0 || key === 'driftMs' || key === 'lastSeq' && n === -1)) result[key] = n;
    }
    for (const key of BOOLEANS) if (typeof value[key] === 'boolean') result[key] = value[key];
    for (const [key, allowed] of Object.entries(ENUMS)) if (allowed.has(value[key])) result[key] = value[key];
    if (typeof value.code === 'string') result.code = CODES.has(value.code) ? value.code : 'unknown_error';
    if (typeof value.reason === 'string' && CODES.has(value.reason)) result.reason = value.reason;
    return result;
  }
  function safeEvent(value) {
    if (!value || typeof value !== 'object') return null;
    const at = timestamp(value.at);
    if (at === null) return null;
    return {seq: timestamp(value.seq) || 0, at, phase: PHASES.has(value.phase) ? value.phase : 'unknown', details: details(value.details)};
  }
  const isFailure = event => event.phase === 'error' || event.phase.endsWith('.error') || event.details.ok === false || !!event.details.code || event.details.status === 'failed' || event.details.status === 'error';

  function createDiagnostics({storage, installedVersion = 'unknown', now = Date.now, persistEvery = 500, subscribeEvery = 1000} = {}) {
    let events = [], sequence = 0, lastFailure = null, previousVersion = null, recovered = false;
    let phase = 'idle', since = now(), lastEventAt = since, lastWriteAt = null;
    let storageState = storage ? 'loading' : 'memory', dirty = false, loading = true, timer = null, ticker = null, writing = null;
    const listeners = new Set();
    const currentVersion = version(installedVersion);
    function payload() {
      return {schema: 1, app: 'black-orb', version: currentVersion, savedAt: now(), sequence,
        current: {phase, since, lastEventAt}, lastFailure, events};
    }
    function trim() {
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
      while (events.length && JSON.stringify(payload()).length > MAX_BYTES) events.shift();
    }
    function snapshot() {
      return clone({schema: 1, app: 'black-orb', version: currentVersion, previousVersion, recovered, capturedAt: now(),
        current: {phase, since, elapsedMs: Math.max(0, now() - since), lastEventAt},
        storage: {state: storageState, lastWriteAt}, lastFailure, events});
    }
    function notify() { for (const listener of listeners) { try { listener(snapshot()); } catch {} } }
    function schedule() {
      if (!storage || loading || timer || writing || !dirty) return;
      timer = setTimeout(() => { timer = null; void flush(); }, persistEvery);
      timer?.unref?.();
    }
    function record(name, value = {}) {
      const at = now(), next = PHASES.has(name) ? name : 'unknown';
      if (!OBSERVATIONS.has(next) && next !== phase) { phase = next; since = at; }
      lastEventAt = at;
      const event = {seq: ++sequence, at, phase: next, details: details(value)};
      events.push(event); if (isFailure(event)) lastFailure = event;
      trim(); dirty = true; schedule(); notify(); return clone(event);
    }
    const ready = (async () => {
      if (!storage) { loading = false; return; }
      try {
        const stored = (await storage.get(KEY))?.[KEY];
        if (stored?.schema === 1 && stored.app === 'black-orb') {
          const older = Array.isArray(stored.events) ? stored.events.slice(-MAX_EVENTS).map(safeEvent).filter(Boolean) : [];
          const base = Math.max(timestamp(stored.sequence) || 0, ...older.map(event => event.seq));
          const early = events.map((event, index) => ({...event, seq: base + index + 1}));
          const earlyFailure = early.filter(isFailure).at(-1);
          events = [...older, ...early]; sequence = base + early.length;
          lastFailure = earlyFailure || safeEvent(stored.lastFailure);
          if (!early.length) {
            phase = PHASES.has(stored.current?.phase) ? stored.current.phase : older.at(-1)?.phase || 'idle';
            since = Math.min(now(), timestamp(stored.current?.since) ?? older.at(-1)?.at ?? now());
            lastEventAt = timestamp(stored.current?.lastEventAt) ?? older.at(-1)?.at ?? now();
          }
          previousVersion = version(stored.version); recovered = older.length > 0 || !!lastFailure;
          lastWriteAt = timestamp(stored.savedAt); trim();
        }
        storageState = 'ready';
      } catch { storageState = 'unavailable'; }
      finally { loading = false; schedule(); notify(); }
    })();
    async function flush() {
      await ready;
      if (timer) { clearTimeout(timer); timer = null; }
      if (!storage) return false;
      if (writing) { await writing; return dirty ? flush() : storageState === 'ready'; }
      if (!dirty) return storageState === 'ready';
      trim(); const value = clone(payload()); dirty = false;
      // Start the API call in a microtask so even a synchronous Chrome API throw
      // cannot finish cleanup before the writing promise has been assigned.
      writing = Promise.resolve().then(() => storage.set({[KEY]: value})).then(
        () => { storageState = 'ready'; lastWriteAt = value.savedAt; return true; },
        () => { storageState = 'error'; return false; }
      ).finally(() => { writing = null; schedule(); notify(); });
      return writing;
    }
    function subscribe(listener) {
      if (typeof listener !== 'function') throw new TypeError('Diagnostics subscriber must be a function.');
      listeners.add(listener); try { listener(snapshot()); } catch {}
      if (!ticker) { ticker = setInterval(notify, subscribeEvery); ticker?.unref?.(); }
      return () => { listeners.delete(listener); if (!listeners.size) { clearInterval(ticker); ticker = null; } };
    }
    return Object.freeze({record, snapshot, subscribe, ready, flush, allowedPhases: Object.freeze([...PHASES]), allowedCodes: Object.freeze([...CODES])});
  }
  if (typeof module !== 'undefined') module.exports = {createDiagnostics, storageKey: KEY, maxEvents: MAX_EVENTS, maxBytes: MAX_BYTES};
  if (!root.BlackOrbDiagnostics) {
    let installedVersion = 'unknown';
    try { installedVersion = root.chrome?.runtime?.getManifest?.().version || 'unknown'; } catch {}
    root.BlackOrbDiagnostics = createDiagnostics({installedVersion});
  }
})(globalThis);
