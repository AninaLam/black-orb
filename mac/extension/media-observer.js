// Runs in the page world solely to observe native playback, including detached Audio objects.
// Face may explicitly claim this exact player before play; Orb only observes events.
// No fetch/XHR interception, account access, or transcript access.
(() => {
  'use strict';
  if (window.__blackOrbMediaObserver) return;
  window.__blackOrbMediaObserver = true;
  const CHANNEL = 'black-orb-media-v1';
  let session = null;
  const originalPlay = HTMLMediaElement.prototype.play;
  function emit(event, extra = {}) {
    if (session) window.postMessage({channel: CHANNEL, direction: 'event', token: session.token, event, ...extra}, location.origin);
  }
  function track(media) {
    if (!session || media instanceof HTMLVideoElement || (session.media && session.media !== media)) return;
    if (session.media === media) return;
    session.media = media;
    const token = session.token;
    for (const name of ['playing', 'ended', 'pause', 'error', 'waiting', 'stalled']) {
      const handler = event => {
        if (session?.token !== token) return;
        if (session.endedEmitted) return;
        if (name === 'pause' && media.ended) return;
        if (name === 'ended') {
          if (event?.target !== media || !event.isTrusted && !media.ended) return;
          session.endedEmitted = true;
        }
        emit(name);
      };
      const capture = name === 'ended';
      media.addEventListener(name, handler, capture);
      session.cleanups.push(() => media.removeEventListener(name, handler, capture));
    }
    const ending=setInterval(()=>{if(session?.token===token&&media.ended&&!session.endedEmitted){session.endedEmitted=true;emit('ended');}},150);ending?.unref?.();
    session.cleanups.push(()=>clearInterval(ending));
  }
  function clear(stop = false) {
    if (!session) return;
    const previous = session; session = null;
    previous.cleanups.forEach(fn => fn());
    if (stop && previous.media && !previous.media.paused) previous.media.pause();
  }
  HTMLMediaElement.prototype.play = function (...args) {
    track(this);
    const token = session?.token;
    const media = this;
    let ready = null;
    try {
      if (session?.media === media && session.faceOwned && session.endedEmitted) {
        ready = Promise.reject(new DOMException('Face capture already ended', 'AbortError'));
      } else if (session && !(media instanceof HTMLVideoElement)) ready = globalThis.BlackOrbFaceCapture?.claim(media, token);
      if (ready && session?.media === media) session.faceOwned = true;
    }
    catch (error) { ready = Promise.reject(error); }
    const result = ready ? Promise.resolve(ready).then(() => {
      if (session?.token !== token || !globalThis.BlackOrbFaceCapture.allowPlay(media, token)) throw new DOMException('Face capture cancelled', 'AbortError');
      return originalPlay.apply(media, args);
    }) : originalPlay.apply(media, args);
    result?.catch(() => { if (session?.token === token && session?.media === this && !session.endedEmitted) emit('blocked'); });
    return result;
  };
  window.addEventListener('message', event => {
    if (event.source !== window || event.origin !== location.origin) return;
    const data = event.data;
    if (!data || data.channel !== CHANNEL || data.direction !== 'command' || typeof data.token !== 'string') return;
    if (data.command === 'arm') {
      clear(); session = {token: data.token, media: null, cleanups: []}; emit('armed');
    } else if (session?.token === data.token && data.command === 'stop') clear(true);
    else if (session?.token === data.token && data.command === 'release') clear();
  });
})();
