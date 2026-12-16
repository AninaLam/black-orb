(() => {
  'use strict';
  if (document.getElementById('black-orb-extension')) return;
  const ui = new BlackOrbUI();
  const adapter = new BlackOrbAdapter.ChatGPTAdapter();
  const face = typeof BlackOrbFace !== 'undefined' ? new BlackOrbFace(ui) : null;
  let view = 'orb';
  if (face) {
    const preflightReplay = adapter.preflightReplay.bind(adapter), preflight = adapter.preflight.bind(adapter), readAloud = adapter.readAloud.bind(adapter), cancel = adapter.cancel.bind(adapter);
    adapter.preflight = async signal => { await preflight(signal); if (view === 'face') await face.connect(signal); };
    adapter.preflightReplay = async signal => {const reply=await preflightReplay(signal);if(view==='face')await face.connect(signal);return reply;};
    adapter.readAloud = (reply,signal,onPlaying) => view === 'face' ? face.speak(readAloud,reply,signal,onPlaying) : readAloud(reply,signal,onPlaying);
    adapter.cancel = async () => {
      const [nativeResult,faceResult] = await Promise.all([cancel(),face.cancel()]);
      return nativeResult?.ok === false ? nativeResult : faceResult;
    };
  }
  const microphone = new BlackOrbAdapter.Microphone(sample => ui.meter(sample));
  const loop = new BlackOrbCore.TurnLoop(adapter, microphone, state => {ui.state(state);globalThis.BlackOrbDiagnostics?.record(state.state,{view,requiresReload:state.requiresReload,nativeUncertain:state.nativeUncertain,pendingTranscript:state.pendingTranscript,originState:state.originState,reason:state.reason});});
  if(face)face.onFailure=error=>loop.stop('error',error.message,'listening_error');
  globalThis.BlackOrbDiagnostics?.record('boot',{view:'orb'});
  globalThis.BlackOrbDiagnostics?.subscribe(snapshot=>ui.diagnostics?.(snapshot));
  ui.onDiagnosticsRefresh=()=>ui.diagnostics(BlackOrbDiagnostics.snapshot());
  ui.onDiagnosticsCopy=async()=>{try{await navigator.clipboard.writeText(ui.diagnosticReport());ui.$('.copy-diagnostics').textContent='Copied';}catch{ui.$('.copy-diagnostics').textContent='Select the details below to copy';}};
  let starting = false, saveTimer = null;
  const saved = chrome.storage.local.get({pauseSeconds: 5, appearance: {}, view: 'orb'}).then(settings => {
    loop.setPause(settings.pauseSeconds); ui.setPause(loop.pause); ui.setAppearance?.(settings.appearance);
    view = face && settings.view === 'face' ? 'face' : 'orb'; ui.setView?.(view);
  }).catch(() => { loop.setPause(5); ui.setPause(5); });
  ui.onViewChange = next => {
    if (loop.task || starting) return;
    view = face && next === 'face' ? 'face' : 'orb'; ui.setView?.(view);
    chrome.storage.local.set({view}).catch(()=>{});
    if (view === 'face') {
      face.unlock().then(()=>face.ready(new AbortController().signal)).then(()=>ui.faceNote('Start talking or replay a reply to load your portrait.')).catch(error=>ui.faceNote(error.message));
    }
  };
  ui.onAppearanceChange = appearance => chrome.storage.local.set({appearance});
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.appearance) ui.setAppearance(changes.appearance.newValue);
  });
  ui.onPauseChange = seconds => {
    loop.setPause(seconds);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => chrome.storage.local.set({pauseSeconds:loop.pause}).catch(() => {
      ui.$('.setting-note').textContent = 'This pause works now, but Chrome could not save it.';
    }), 120);
  };
  ui.onEnd = () => { starting = false; loop.stop('idle'); };
  ui.onSend = () => loop.finishNow();
  const begin = async replay => {
    if (loop.task || starting) { starting = false; loop.stop(); return; }
    starting = true;
    const unlocked = face && view === 'face' ? face.unlock() : Promise.resolve();
    await saved;
    try { await unlocked; } catch (error) { starting=false; ui.state({state:'error',detail:error.message}); return; }
    if (!starting) return;
    if (!navigator.locks) { starting = false; ui.state({state:'error',detail:'This browser cannot safely coordinate voice across tabs. Use a current Chrome version.'}); return; }
    // One speaking/listening owner across all chatgpt.com tabs in this profile.
    await navigator.locks.request('black-orb-voice-owner', {ifAvailable:true}, async lock => {
      if (!starting) return;
      starting = false;
      if (!lock) { ui.state({state:'error',detail:'The orb is already open in another ChatGPT tab. End that voice session first.'}); return; }
      await loop.start({replay});
    });
  };
  ui.onPrimary=()=>begin(false);
  ui.onReplay=()=>begin(true);
  window.addEventListener('pagehide', () => loop.stop('idle','The page closed. Voice has stopped.','tab_hidden'));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && (loop.task || starting)) {
      starting = false;
      loop.stop('paused','The ChatGPT tab was hidden. Return here and start again.','tab_hidden');
    }
  });
  // Navigation is watched even during listening, when no page wait is running.
  let route = location.pathname;
  setInterval(() => {
    if (location.pathname === route) return;
    route = location.pathname;
    if (loop.task) {
      try { adapter.assertRoute(); }
      catch { loop.stop('paused','The chat changed. Start again in the conversation you want.','route_changed'); }
    }
  }, 250);
})();
