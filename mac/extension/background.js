/* Credentials stay in the extension service worker; page messages cannot choose a host. */
'use strict';
importScripts('private-config.js');
const FACE_BASE = 'http://127.0.0.1:17634';
const SAFE_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const FACE_PATH = /^\/(?:health|session|listening|playback|diagnostics|utterance(?:\/[a-zA-Z0-9_-]{1,80}(?:\/(?:audio|finish|playable|video|picture\/\d+))?)?)$/;
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'black-orb-face-request') return;
  (async () => {
    const url = new URL(sender.url || 'about:blank');
    if (sender.id !== chrome.runtime.id || !sender.tab || url.origin !== 'https://chatgpt.com') throw new Error('Face is only available to this extension in ChatGPT.');
    const pairing = globalThis.BLACK_ORB_PAIRING;
    if (!pairing?.token) throw new Error('Face is not paired with this Mac yet. Orb is ready to use.');
    const {path, method = 'GET', session, body, pcm, sequence} = message;
    if (!FACE_PATH.test(path) || !['GET','POST','DELETE'].includes(method) || (session && !SAFE_ID.test(session))) throw new Error('Invalid Face request.');
    if (pcm && (typeof pcm !== 'string' || pcm.length > 1500000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(pcm))) throw new Error('Invalid audio chunk.');
    const headers = {Authorization: `Bearer ${pairing.token}`};
    if (session) headers['X-Orb-Session'] = session;
    let payload;
    if (pcm) {
      payload = Uint8Array.from(atob(pcm), c => c.charCodeAt(0));
      headers['Content-Type'] = 'application/octet-stream';
      if (!Number.isInteger(sequence) || sequence < 0) throw new Error('Invalid audio sequence.');
      headers['X-Audio-Sequence'] = String(sequence);
    } else if (body !== undefined) {
      payload = JSON.stringify(body); headers['Content-Type'] = 'application/json';
      if (payload.length > 4096) throw new Error('Face request is too large.');
    }
    // Claim: up to 8s settling + 10s native admission + 5s exact-lease cleanup.
    const timeout = path === '/session' && method === 'POST' ? 25000 : 20000;
    const response = await fetch(FACE_BASE + path, {method, headers, body:payload, signal:AbortSignal.timeout(timeout), credentials:'omit', redirect:'error', cache:'no-store'});
    if (!response.ok) {
      const details = await response.json().catch(() => ({}));
      const messages = {gpu_busy:'The Mac’s GPU stayed busy during the short wait. Orb is ready for now.',blender_busy:'Blender is using the Mac. Orb is ready while it finishes.',load_unknown:'The Mac’s load could not be checked safely. Orb is ready.',admission_timeout:'The Mac did not finish the Face readiness check in time. Orb is ready.',occupied:'Face is already in another conversation or finishing cleanup.',portrait_not_registered:'Check your portrait file and restart the Face helper.',renderer_unreachable:'The Mac Face service is not responding. Orb is ready.',warming:'The Mac is still waking Face. Try again in a moment.'};
      throw Object.assign(new Error(messages[details.error] || details.message || details.error || `Face bridge returned ${response.status}.`),{code:details.error});
    }
    if (response.status === 202) return await response.json();
    if (/\/(?:picture\/\d+|video)$/.test(path)) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 24 * 1024 * 1024) throw new Error('Face video block is too large.');
      let binary = ''; for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return {base64:btoa(binary), mime:'video/mp4'};
    }
    return response.status === 204 ? {} : await response.json();
  })().then(data => respond({ok:true,data}), error => respond({ok:false,error:error.message,code:error.code}));
  return true;
});
