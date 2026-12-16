(() => {
  'use strict';
  const {check, delay, until, SilenceGate} = BlackOrbCore;
  const visible = el => el && el.isConnected && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const enabled = el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const label = el => (el.getAttribute('aria-label') || el.textContent || '').trim();
  const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const button = (names, root = document) => all('button,[role="menuitem"]', root).find(el => visible(el) && names.includes(label(el).toLowerCase()));
  const trace = (phase, details) => { try { globalThis.BlackOrbDiagnostics?.record(phase, details); } catch {} };
  const fault = (code, message) => Object.assign(new Error(message), {code});
  class ChatGPTAdapter {
    constructor({cancelTimeout = 45000, cancelEvery = 100, cancelIdle = 300} = {}) {
      this.recording = false; this.playback = null; this.ownedMenu = null; this.route = location.pathname;
      this.dictation = null; this.nativePlayback = null; this.cancelTask = null; this.cancelBlocked = null;
      this.cancelTimeout = cancelTimeout; this.cancelEvery = cancelEvery; this.cancelIdle = cancelIdle;
    }
    main() { return document.querySelector('main') || document; }
    composer() { return all('#prompt-textarea,[contenteditable="true"][role="textbox"],textarea[placeholder]').find(visible); }
    draft() { const el = this.composer(); return el ? (el.value ?? el.innerText ?? '').trim() : ''; }
    generationActive() { return !!button(['stop generating', 'stop'], this.main()) || all('[data-testid="stop-button"]').some(visible); }
    replies() {
      const modern = all('[data-chatgpt-assistant-response][data-final-response]', this.main());
      if (modern.length) return modern.map(node => {
        const root = node.closest('[data-talvt-turn-state]');
        return {
          id: node.getAttribute('data-chatgpt-search-unit-key') || node.getAttribute('data-content-search-unit-key') || node,
          node, root: root || node.parentElement,
          complete: root ? root.getAttribute('data-talvt-turn-state') === 'complete' : undefined
        };
      });
      const classic = all('[data-message-author-role="assistant"]', this.main());
      if (classic.length) return classic.map(el => ({
        id: el.getAttribute('data-message-id') || el.closest('[data-turn-id]')?.getAttribute('data-turn-id') || el,
        node: el, root: el.closest('article') || el.closest('[data-testid^="conversation-turn"]') || el.parentElement
      }));
      // New Chat/Work markup: find the smallest ancestor containing the reply's own action menu.
      return all('h4', this.main()).filter(el => /^ChatGPT said:/.test(el.textContent)).map(heading => {
        let node = heading.parentElement;
        while (node.parentElement && node !== this.main() && !node.querySelector('button[aria-label="More actions"]')) node = node.parentElement;
        return {id: node.getAttribute('data-message-id') || node.getAttribute('data-item-id') || node, node, root: node};
      });
    }
    baseline() { return new Set(this.replies().map(reply => reply.id)); }
    assertRoute() {
      if (location.pathname !== this.route && Date.now() < (this.newChatUntil || 0) && /^\/c\//.test(location.pathname)) {
        this.route = location.pathname;
        if (!this.route.includes('/local-chatgpt')) this.newChatUntil = 0;
      }
      if (location.pathname !== this.route) throw fault('route_changed', 'The chat changed. Start again in the conversation you want.');
    }
    async readButton(reply, signal) {
      check(signal);
      let read = button(['read aloud', 'read out loud'], reply.root);
      if (read) return read;
      const menu = button(['more actions', 'more'], reply.root);
      if (!menu) return null;
      menu.click(); this.ownedMenu = menu;
      await delay(200, signal);
      return button(['read aloud', 'read out loud'], document);
    }
    closeMenu() {
      if (this.ownedMenu?.getAttribute('aria-expanded') === 'true') this.ownedMenu.click();
      this.ownedMenu = null;
    }
    async preflightReplay(signal) {
      if(this.cancelTask)await this.cancelTask;check(signal);
      if(this.cancelBlocked)throw new Error(this.cancelBlocked);
      this.route=location.pathname;this.newChatUntil=0;
      if(this.generationActive()||button(['stop dictation','submit dictation','cancel dictation','stop reading aloud','loading audio…','loading audio...'],this.main()))throw new Error('Finish the current recording or reply before replaying.');
      const reply=this.replies().at(-1);
      if(!reply||reply.complete===false)throw new Error('There is no completed reply to replay yet.');
      let readWasEnabled=false;try{readWasEnabled=enabled(await this.readButton(reply,signal));}finally{this.closeMenu();}
      if(!readWasEnabled)throw new Error('This reply has no working Read Aloud button.');
      return reply;
    }
    async preflight(signal) {
      if (this.cancelTask) await this.cancelTask;
      check(signal);
      if (this.cancelBlocked) throw new Error(this.cancelBlocked);
      this.route = location.pathname;
      this.newChatUntil = 0;
      if (!this.composer()) throw new Error('Open a ChatGPT text conversation first.');
      if (this.draft()) throw new Error('There are words in the message box. Send or clear them before starting the orb.');
      if (this.generationActive()) throw new Error('Let the current reply finish before starting the orb.');
      if (!enabled(button(['dictate'], this.main()))) throw new Error('The Dictate button is unavailable in this chat.');
      const reply = this.replies().at(-1);
      if (reply) {
        let read;
        try { read = await this.readButton(reply, signal); } finally { this.closeMenu(); }
        if (!read) throw new Error('Read Aloud isn’t available on this ChatGPT page yet. The orb is ready for ChatGPT’s voice; try again when its Read Aloud control returns.');
      }
    }
    dictationTrace(phase, operation = this.dictation, extra = {}) {
      const now = Date.now();
      if (phase === 'dictation.progress' && operation && now - (operation.lastDiagnosticAt ?? -Infinity) < 1000) return;
      if (operation) operation.lastDiagnosticAt = now;
      const root = operation?.root || this.main();
      trace(phase, {
        hasDraft: !!this.draft(), sendEnabled: !!enabled(button(['send', 'send prompt', 'send message'], root)),
        dictateEnabled: !!enabled(button(['dictate'], root)),
        activeDictationControl: !!button(['stop dictation', 'submit dictation', 'cancel dictation'], root),
        ownedRootConnected: !!root.isConnected, finishing: !!operation?.finishing, cancelClicked: !!operation?.cancelClicked,
        elapsedMs: Math.max(0, now - (operation?.phaseBegan ?? now)), ...extra
      });
    }
    async startDictation(signal) {
      this.assertRoute(); check(signal);
      if (this.draft()) throw fault('unsent_draft', 'The message box contains unsent words. They have been left for you to review.');
      const dictate = button(['dictate'], this.main());
      if (!enabled(dictate)) throw fault('dictation_unavailable', 'ChatGPT’s Dictate control is unavailable.');
      const operation = {root: this.main(), route: location.pathname, seenActive: false, finishing: false, cancelClicked: false, phaseBegan: Date.now()};
      this.dictation = operation; this.recording = true;
      this.dictationTrace('dictation.start', operation);
      dictate.click();
      const timeoutMessage = 'Dictation did not start. Check Chrome’s microphone permission, then try again.';
      try {
        await until(() => {
          const active = button(['stop dictation', 'submit dictation', 'cancel dictation'], operation.root);
          if (active) operation.seenActive = true;
          this.dictationTrace('dictation.progress', operation);
          return active;
        }, {signal, timeout: 15000, message: timeoutMessage});
        this.dictationTrace('dictation.recording', operation);
      } catch (error) {
        if (error.message === timeoutMessage) error.code = 'dictation_start_timeout';
        this.dictationTrace(error.name === 'AbortError' ? 'dictation.interrupted' : 'dictation.error', operation,
          error.name === 'AbortError' ? {reason: 'cancelled'} : {code: error.code || 'unknown_error'});
        throw error;
      }
    }
    async finishDictation(signal) {
      this.assertRoute(); check(signal);
      const finish = button(['stop dictation', 'submit dictation'], this.main());
      if (!enabled(finish)) throw fault('dictation_finish_unavailable', 'The dictation finish control changed. Recording has been cancelled.');
      const operation = this.dictation;
      if (operation) { operation.finishing = true; operation.phaseBegan = Date.now(); }
      this.dictationTrace('dictation.finish', operation, {
        submitControl: label(finish).toLowerCase() === 'submit dictation',
        stopControl: label(finish).toLowerCase() === 'stop dictation'
      });
      finish.click();
      this.dictationTrace('dictation.transcribing', operation);
      let previous = '', stableSince = Date.now();
      const timeoutMessage = 'No complete transcript arrived. Any words ChatGPT recovered are still in the message box; nothing was sent.';
      try {
        await until(() => {
          this.assertRoute();
          const text = this.draft();
          if (text !== previous) { previous = text; stableSince = Date.now(); }
          const recording = button(['stop dictation', 'submit dictation', 'cancel dictation'], this.main());
          this.dictationTrace('dictation.progress', operation, {stableMs: Date.now() - stableSince});
          return !recording && text && Date.now() - stableSince >= 900 && enabled(button(['send', 'send prompt', 'send message'], this.main()));
        }, {signal, timeout: 60000, message: timeoutMessage});
        this.dictationTrace('dictation.complete', operation);
      } catch (error) {
        if (error.message === timeoutMessage) error.code = 'transcript_timeout';
        this.dictationTrace(error.name === 'AbortError' ? 'dictation.interrupted' : 'dictation.error', operation,
          error.name === 'AbortError' ? {reason: 'cancelled'} : {code: error.code || 'unknown_error'});
        throw error;
      }
      this.recording = false; this.dictation = null;
    }
    async send(signal) {
      check(signal); this.assertRoute();
      const send = button(['send', 'send prompt', 'send message'], this.main());
      if (!this.draft() || !enabled(send)) throw new Error('Your transcript is not ready to send. It is still in the message box.');
      const oldRoute = this.route;
      this.newChatUntil = oldRoute === '/' ? Date.now() + 15000 : 0;
      send.click();
      await until(() => {
        this.assertRoute();
        // The site may first use a local conversation ID, then its persisted ID.
        return !this.draft() || this.generationActive();
      }, {signal, timeout: 15000, message: 'ChatGPT did not confirm Send. The orb stopped without trying again, to avoid a duplicate.'});
      this.route = location.pathname;
    }
    async waitReply(baseline, signal) {
      let previous = '', stableSince = Date.now(), candidate = null;
      return until(() => {
        this.assertRoute();
        const reply = this.replies().at(-1);
        if (!reply || baseline.has(reply.id) || reply.complete === false) return false;
        const text = reply.node.textContent?.trim() || '';
        if (candidate !== reply.id || text !== previous || this.generationActive()) {
          candidate = reply.id; previous = text; stableSince = Date.now(); return false;
        }
        const actionsReady = button(['read aloud', 'read out loud', 'more actions', 'copy'], reply.root);
        return text && actionsReady && Date.now() - stableSince >= 1800 ? reply : false;
      }, {signal, timeout: 20 * 60 * 1000, every: 200, message: 'The answer is taking longer than expected. The orb paused; ChatGPT may still be working.'});
    }
    async readAloud(reply, signal, onPlaying, options = {}) {
      this.assertRoute();
      const read = await this.readButton(reply, signal);
      if (!enabled(read)) throw new Error('This reply has no working Read Aloud button. Your written answer is safe in the chat.');
      const token = options.token || crypto.randomUUID();
      const playback = {token, armed: false, started: false, ended: false, error: null, lastEvent: null};
      const handle = event => {
        if (event.source !== window || event.origin !== location.origin) return;
        const data = event.data;
        if (data?.channel !== 'black-orb-media-v1' || data.direction !== 'event' || data.token !== token) return;
        playback.lastEvent = data.event;
        if (data.event === 'armed') playback.armed = true;
        if (data.event === 'playing') { if (this.nativePlayback) this.nativePlayback.seenActive = true; if (!playback.started) onPlaying(); playback.started = true; }
        if (data.event === 'ended') playback.ended = true;
        if (['blocked', 'error', 'pause'].includes(data.event)) playback.error = data.event;
      };
      window.addEventListener('message', handle); this.playback = playback;
      const command = cmd => window.postMessage({channel: 'black-orb-media-v1', direction: 'command', command: cmd, token}, location.origin);
      try {
        command('arm');
        await until(() => playback.armed, {signal, timeout: 2000, message: 'The playback observer is not ready. Reload this ChatGPT tab after installing the extension.'});
        check(signal);
        this.nativePlayback = {control: read, root: reply.root, route: location.pathname, seenActive: false, stopClicked: false};
        read.click(); this.ownedMenu = null;
        await until(() => {
          this.observeNativePlayback();
          if (playback.error) throw new Error('Read Aloud did not play. Try its normal button once, then restart the orb.');
          return playback.started;
        }, {signal, timeout: 45000, message: 'Read Aloud did not expose a playback-start signal. The microphone stays off so it cannot record the answer.'});
        await until(() => {
          this.observeNativePlayback();
          this.assertRoute();
          if (playback.error) throw new Error('Playback was paused or interrupted. The microphone is off. Start again when you are ready.');
          return playback.ended;
        }, {signal, timeout: 2 * 60 * 60 * 1000, every: 120, message: 'Playback did not report an ending. The orb paused with the microphone off.'});
        // Face owns this supplied token until its final PCM seal and cancellation
        // receipt; ordinary Orb playback can release immediately at native end.
        if (!options.token) command('release');
        this.nativePlayback = null;
      } finally {
        window.removeEventListener('message', handle);
        if (this.playback === playback) { if (!playback.ended) command('stop'); this.playback = null; }
      }
    }
    nativeReadControl(operation) {
      const names = ['read aloud', 'read out loud', 'stop reading aloud', 'loading audio…', 'loading audio...'];
      if (visible(operation.control) && names.includes(label(operation.control).toLowerCase())) return operation.control;
      // Stay inside the owned answer; never stop a different answer or an arbitrary audio element.
      return button(names, operation.root);
    }
    observeNativePlayback() {
      if (!this.nativePlayback) return;
      const control = this.nativeReadControl(this.nativePlayback);
      const name = control ? label(control).toLowerCase() : '';
      if (name.startsWith('loading audio') || name === 'stop reading aloud') this.nativePlayback.seenActive = true;
    }
    cancellationFailure({code = 'cleanup_uncertain', pendingTranscript = false} = {}) {
      if (!this.cancelFailure) {
        this.cancelBlocked = pendingTranscript
          ? 'ChatGPT’s recording stopped, but its transcript completion could not be confirmed. Reload this tab before starting again.'
          : 'ChatGPT’s voice could not be confirmed stopped. Reload this tab before starting again.';
        this.cancelFailure = {ok: false, requiresReload: true, nativeUncertain: !pendingTranscript, pendingTranscript, code, message: this.cancelBlocked};
        trace('native.cleanup.error', {code, requiresReload: true, nativeUncertain: !pendingTranscript, pendingTranscript});
      }
      return {...this.cancelFailure};
    }
    async cancelOwned() {
      const dictation = this.dictation, playback = this.nativePlayback;
      if (!dictation && !playback) return {ok: true};
      let dictationIdle = null, nativeDictationIdle = null, playbackIdle = null;
      let transcript = '', transcriptChanged = Date.now();
      const began = Date.now();
      if (dictation) { dictation.phaseBegan = began; this.dictationTrace('dictation.cancel', dictation); }
      while (true) {
        let dictationDone = !dictation, playbackDone = !playback;
        let pendingTranscript = false;
        if ((dictation && dictation.route !== location.pathname) || (playback && playback.route !== location.pathname)) return this.cancellationFailure({code: 'route_changed'});
        if (dictation) {
          const active = button(['stop dictation', 'submit dictation', 'cancel dictation'], dictation.root);
          const cancel = button(['cancel dictation'], dictation.root);
          if (active) dictation.seenActive = true;
          if (enabled(cancel) && !dictation.cancelClicked) { dictation.cancelClicked = true; cancel.click(); }
          const idle = !active && enabled(button(['dictate'], dictation.root));
          if (idle && dictation.root.isConnected && (dictation.seenActive || dictation.cancelClicked)) nativeDictationIdle ??= Date.now();
          else nativeDictationIdle = null;
          let settled = dictation.seenActive || dictation.cancelClicked;
          if (dictation.finishing && !dictation.cancelClicked) {
            const text = this.draft();
            if (text !== transcript) { transcript = text; transcriptChanged = Date.now(); }
            // Dictate can return while its old transcript is still pending. Keep the
            // next turn blocked until that draft is complete, then leave it unsent.
            settled = !!text && Date.now() - transcriptChanged >= 900 && enabled(button(['send', 'send prompt', 'send message'], dictation.root));
            pendingTranscript = !settled;
          }
          this.dictationTrace('dictation.progress', dictation, {pendingTranscript, stableMs: Date.now() - transcriptChanged});
          // An unchanged idle button before delayed startup is not a cancellation receipt.
          if (idle && settled) dictationIdle ??= Date.now();
          else dictationIdle = null;
          dictationDone = dictationIdle !== null && Date.now() - dictationIdle >= this.cancelIdle;
        }
        if (playback) {
          const control = this.nativeReadControl(playback);
          const name = control ? label(control).toLowerCase() : '';
          if (name.startsWith('loading audio') || name === 'stop reading aloud') playback.seenActive = true;
          if (name === 'stop reading aloud' && enabled(control) && !playback.stopClicked) { playback.stopClicked = true; control.click(); }
          const idle = enabled(control) && ['read aloud', 'read out loud'].includes(name) && control.getAttribute('aria-pressed') === 'false';
          if (idle && (playback.seenActive || playback.stopClicked)) playbackIdle ??= Date.now();
          else playbackIdle = null;
          playbackDone = playbackIdle !== null && Date.now() - playbackIdle >= this.cancelIdle;
        }
        if (dictationDone && playbackDone) {
          if (dictation) this.dictationTrace('dictation.cancelled', dictation);
          if (this.dictation === dictation) { this.dictation = null; this.recording = false; }
          if (this.nativePlayback === playback) this.nativePlayback = null;
          return {ok: true};
        }
        if (Date.now() - began >= this.cancelTimeout) {
          const transcriptOnly = pendingTranscript && playbackDone && nativeDictationIdle !== null && Date.now() - nativeDictationIdle >= this.cancelIdle;
          if (dictation) this.dictationTrace('dictation.error', dictation, {code: transcriptOnly ? 'transcript_unconfirmed' : 'native_cleanup_timeout', pendingTranscript: !!transcriptOnly});
          return this.cancellationFailure({code: transcriptOnly ? 'transcript_unconfirmed' : 'native_cleanup_timeout', pendingTranscript: !!transcriptOnly});
        }
        await delay(this.cancelEvery); // deliberately independent of the already-aborted turn
      }
    }
    cancel() {
      if (this.cancelBlocked) return Promise.resolve(this.cancellationFailure());
      if (this.cancelTask) return this.cancelTask;
      this.closeMenu();
      this.observeNativePlayback();
      if (this.playback) window.postMessage({channel: 'black-orb-media-v1', direction: 'command', command: 'stop', token: this.playback.token}, location.origin);
      this.cancelTask = this.cancelOwned().catch(() => this.cancellationFailure()).finally(() => { this.cancelTask = null; });
      return this.cancelTask;
    }
  }
  class Microphone {
    constructor(onMeter = () => {}) { this.onMeter = onMeter; this.gate = new SilenceGate(5); this.stream = null; this.context = null; this.timer = null; this.finish = null; this.epoch = 0; this.measurements = {}; }
    signalInfo(extra = {}) {
      const track = this.track;
      return {...this.measurements, streamActive: !!this.stream?.active, trackEnabled: !!track?.enabled, trackMuted: !!track?.muted,
        trackState: track?.readyState === 'live' ? 'live' : track?.readyState === 'ended' ? 'ended' : 'unknown',
        contextState: this.context?.state || 'closed', ...extra};
    }
    async open(signal) {
      check(signal);
      const epoch = ++this.epoch; this.openPending = true; this.measurements = {signalReceived: false, noSignal: false, signalStatus: 'sampling', sampleTicks: 0, sampleCount: 0};
      trace('mic.open', this.signalInfo());
      let stream, context, source;
      try {
        stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true}, video: false});
        check(signal); if (this.epoch !== epoch) throw new DOMException('Stopped', 'AbortError');
        this.stream = stream; this.track = stream.getAudioTracks()[0];
        if (!this.track || this.track.readyState === 'ended' || !stream.active) throw fault('microphone_track_ended', 'The microphone input is no longer available. Check the input device, then start again.');
        this.inputLabel = typeof this.track.label === 'string' ? this.track.label.slice(0, 120) : '';
        context = this.context = new AudioContext();
        let abortResume;
        try {
          await Promise.race([context.resume(), new Promise((_, reject) => {
            abortResume = () => reject(new DOMException('Stopped', 'AbortError'));
            signal.addEventListener('abort', abortResume, {once: true});
            if (signal.aborted) abortResume();
          })]);
        } finally { if (abortResume) signal.removeEventListener('abort', abortResume); }
        check(signal); if (this.epoch !== epoch) throw new DOMException('Stopped', 'AbortError');
        if (context.state !== 'running') throw fault('microphone_context_interrupted', 'Chrome did not enable the microphone monitor. Start again to retry.');
        source = this.source = context.createMediaStreamSource(stream);
        this.analyser = context.createAnalyser(); this.analyser.fftSize = 2048;
        source.connect(this.analyser); // never connect the microphone to speakers
        this.samples = new Float32Array(this.analyser.fftSize);
        this.noiseFloor = 0.003;
        trace('mic.ready', this.signalInfo({sampleRate: context.sampleRate}));
        this.onMeter({...this.signalInfo(), level: 0, progress: 0, heard: false, speech: false, inputLabel: this.inputLabel});
      } catch (error) {
        const cancelled = signal.aborted || this.epoch !== epoch;
        let reported = cancelled ? new DOMException('Stopped', 'AbortError') : error;
        if (!cancelled) {
          const code = typeof error.code === 'string' ? error.code
            : ['NotAllowedError', 'PermissionDeniedError'].includes(error.name) ? 'microphone_permission_denied'
            : ['NotFoundError', 'DevicesNotFoundError'].includes(error.name) ? 'microphone_not_found'
            : ['NotReadableError', 'TrackStartError', 'OverconstrainedError'].includes(error.name) ? 'microphone_unavailable' : 'microphone_open_failed';
          reported = fault(code, error.message);
          trace('mic.error', this.signalInfo({code, errorName: error.name, signalStatus: 'error'}));
        }
        stream?.getTracks().forEach(track => track.stop()); source?.disconnect(); context?.close().catch(() => {});
        if (this.stream === stream) { this.stream = null; this.track = null; this.inputLabel = ''; }
        if (this.context === context) this.context = null;
        if (this.source === source) this.source = null;
        throw reported;
      } finally { if (this.epoch === epoch) this.openPending = false; }
    }
    setPause(seconds) { this.gate.setPause(seconds, performance.now()); }
    listen(seconds, signal) {
      check(signal); this.gate = new SilenceGate(seconds);
      return new Promise((resolve, reject) => {
        const track = this.track, context = this.context, startedAt = performance.now();
        let closed = false, zeroSince = startedAt, lastSignal = null, lastTrace = startedAt;
        let previousNoSignal = false, signalReceived = false, sampleTicks = 0, sampleCount = 0;
        let previousClock = context?.currentTime || 0;
        const cleanup = () => {
          closed = true; clearInterval(this.timer); this.timer = null; signal.removeEventListener('abort', abort);
          track?.removeEventListener('ended', lifecycle); context?.removeEventListener('statechange', lifecycle);
          this.finish = null; this.cancelListening = null;
        };
        const abort = () => { cleanup(); reject(new DOMException('Stopped', 'AbortError')); };
        const fail = error => {
          if (closed) return;
          const code = typeof error.code === 'string' ? error.code : 'microphone_sampling_failed';
          const reported = fault(code, error.code ? error.message : 'The microphone monitor could not read the input. Start again after checking the input device.');
          trace('mic.error', this.signalInfo({code, errorName: error.name, signalStatus: 'error'}));
          cleanup();
          try { this.onMeter({...this.signalInfo(), level: 0, progress: 0, heard: false, noSignal: false, signalStatus: 'error', inputLabel: this.inputLabel}); } catch {}
          reject(reported);
        };
        const lifecycle = () => {
          if (closed) return;
          if (!this.stream?.active || !track || track.readyState === 'ended') fail(fault('microphone_track_ended', 'The microphone input disconnected. Check the input device, then start again.'));
          else if (context?.state !== 'running') fail(fault('microphone_context_interrupted', 'Chrome interrupted the microphone monitor. Start again to retry.'));
        };
        signal.addEventListener('abort', abort, {once: true});
        this.cancelListening = abort;
        track?.addEventListener('ended', lifecycle); context?.addEventListener('statechange', lifecycle);
        const finish = () => { cleanup(); resolve(); };
        this.finish = () => { if (this.gate.heard) finish(); };
        this.measurements = {signalReceived: false, noSignal: false, signalStatus: 'sampling', sampleTicks: 0, sampleCount: 0, signalAgeMs: 0, zeroSignalMs: 0};
        trace('mic.listening', this.signalInfo());
        lifecycle(); if (closed) return;
        this.timer = setInterval(() => {
          if (closed) return;
          try {
            lifecycle(); if (closed) return;
            this.analyser.getFloatTimeDomainData(this.samples);
            let squares = 0, peak = 0;
            for (const value of this.samples) {
              if (!Number.isFinite(value)) throw fault('microphone_invalid_samples', 'The microphone monitor received invalid input samples. Start again to retry.');
              squares += value * value; peak = Math.max(peak, Math.abs(value));
            }
            const time = performance.now(), rms = Math.sqrt(squares / this.samples.length);
            const noiseFloor = this.noiseFloor, threshold = Math.max(0.009, noiseFloor * 3.2);
            const speech = rms > threshold;
            if (!speech) this.noiseFloor = Math.min(0.025, this.noiseFloor * 0.98 + rms * 0.02);
            const sample = this.gate.sample(speech, time);
            const firstSignal = peak > 0 && !signalReceived;
            if (peak > 0) { signalReceived = true; lastSignal = time; zeroSince = null; }
            else zeroSince ??= time;
            const zeroSignalMs = zeroSince === null ? 0 : Math.max(0, time - zeroSince), noSignal = zeroSignalMs >= 8000;
            sampleTicks++; sampleCount += this.samples.length;
            this.measurements = {rms, peak, threshold, noiseFloor, sampleTicks, sampleCount, signalReceived, noSignal,
              signalAgeMs: Math.max(0, time - (lastSignal ?? startedAt)), zeroSignalMs,
              clockAdvanceMs: Math.max(0, (context.currentTime - previousClock) * 1000), elapsedMs: Math.max(0, time - startedAt),
              signalStatus: noSignal ? 'missing' : signalReceived ? 'received' : 'sampling'};
            previousClock = context.currentTime;
            const meter = {...this.signalInfo(), level: Math.min(1, rms * 15), speech, ...sample};
            if (firstSignal || noSignal !== previousNoSignal || time - lastTrace >= 5000) {
              trace('mic.signal', {...meter, signalTransition: noSignal !== previousNoSignal ? (noSignal ? 'missing' : 'restored') : firstSignal ? 'first' : 'periodic'});
              lastTrace = time;
            }
            previousNoSignal = noSignal; this.onMeter({...meter, inputLabel: this.inputLabel});
            if (sample.ready) finish();
          } catch (error) { fail(error); }
        }, 40);
      });
    }
    finishNow() { this.finish?.(); }
    stop() {
      const hadOwner = !!this.stream || !!this.context || !!this.openPending || !!this.cancelListening;
      this.epoch++; this.openPending = false; this.cancelListening?.();
      clearInterval(this.timer); this.timer = null; this.finish = null;
      this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
      this.track = null; this.inputLabel = '';
      this.source?.disconnect(); this.source = null;
      this.context?.close().catch(() => {}); this.context = null;
      this.measurements = {rms: 0, peak: 0, sampleTicks: 0, sampleCount: 0, signalReceived: false, noSignal: false, signalAgeMs: 0, zeroSignalMs: 0, signalStatus: 'closed'};
      if (hadOwner) trace('mic.closed', this.signalInfo());
      this.onMeter({...this.signalInfo(), level: 0, progress: 0, speech: false, heard: false, inputLabel: ''});
    }
  }
  globalThis.BlackOrbAdapter = {ChatGPTAdapter, Microphone};
})();
