import {timingSafeEqual} from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";
import { createUtteranceJobs } from "./jobs.mjs";
import { faceHealth, faceSession, validFaceID } from "./native-contract.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export function createRenderer({python, portrait, token}) {
  const supportedPortraits = ['local-portrait'];
  const portraitExists = id => supportedPortraits.includes(id) && fs.existsSync(portrait);
  const allowedHosts = new Set(['127.0.0.1','localhost']);
  let nativePeer = null;
  let child, ready = false, owner = null, generation = 0;
  let retirement = null, lastClosedOwner = null, shuttingDown = false;
  const waiting = new Map();
  const authorized = supplied => {
    const actual=Buffer.from(supplied || ""), expected=Buffer.from(`Bearer ${token}`);
    return actual.length===expected.length && timingSafeEqual(actual,expected);
  };
  const log = value => {
    const kind = value.event || value.type;
    if (['ready','worker-exit','worker-released','worker-spawn-error','error'].includes(kind)) console.log('Face:',kind);
  };

  function send(value) {
    if (!child || !child.stdin.writable) throw Error("Local face is not running");
    if (child.stdin.writableLength > 8 * 1024 * 1024) throw Error("Local face input fell behind");
    child.stdin.write(JSON.stringify(value) + "\n");
  }
  function warm() {
    if (retirement || shuttingDown) throw Object.assign(Error("closing"), {status: 409});
    if (child) return;
    const serial = ++generation;
    ready = false;
    const process = child = spawn(python, ["-u", path.join(here, "worker.py")], {
      env: {
        ...globalThis.process.env, LOCAL_FACE_PORTRAIT:portrait, LOCAL_FACE_REACTIONS:'1',
        LOCAL_FACE_GUIDANCE:'1.8', LOCAL_FACE_NFE:'10', LOCAL_FACE_OUTPUT_SIZE:'512',
        LOCAL_FACE_CRF:'12', LOCAL_FACE_SEED:'7', LOCAL_FACE_REANCHOR_SECONDS:'8',
        LOCAL_FACE_REANCHOR_BLEND_SECONDS:'0.8', LOCAL_FACE_HANDOFF_BLEND_SECONDS:'0.32',
        LOCAL_FACE_LISTENING_MOTION_SCALE:'0.9', LOCAL_FACE_TRUE_SILENCE:'1', LOCAL_FACE_HOLD_MOTION:'1',
        HF_HUB_OFFLINE:'1', TRANSFORMERS_OFFLINE:'1', PYTHONDONTWRITEBYTECODE:'1',
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    process.stdin.on("error", () => log({event:"worker-input-closed"}));
    createInterface({input: process.stdout}).on("line", line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (serial !== generation) return;
      if (event.type === "listener_frames") {
        if (nativePeer?.readyState === 1 && nativePeer.bufferedAmount < 2 * 1024 * 1024) nativePeer.send(JSON.stringify(event));
        return;
      }
      if (event.type === "ready") {
        ready = true;
      }
      if (["done", "cancelled", "error"].includes(event.type)) {
        const pending = waiting.get(event.id);
        waiting.delete(event.id);
        if (event.type === "error") pending?.reject(Error(event.reason));
        else pending?.resolve(event);
      }
      log(event);
    });
    process.on("error", error => log({event: "worker-spawn-error", reason: error.message}));
    process.on("exit", (code, signal) => {
      if (child === process) { child = null; ready = false; }
      for (const [id,pending] of waiting) if (pending.generation === serial) {
        pending.reject(Error("Local face worker ended"));waiting.delete(id);
      }
      log({event: "worker-exit", code, signal});
      if (retirement?.worker === process) finishRelease(retirement);
    });
  }
  function finishRelease(record) {
    if (retirement !== record) return;
    if (child === record.worker) { child = null; ready = false; }
    if (owner === record.owner) {
      if (owner) lastClosedOwner = owner.id;
      owner = null;
    }
    clearTimeout(record.stopTimer);
    retirement = null;
    record.resolve({state: "closed", confirmed: true});
    log({event: "worker-released"});
  }
  function beginRelease() {
    if (retirement) { requestWorkerStop(retirement); return retirement; }
    const record = {owner, worker: child, completion: null, resolve: null};
    record.completion = new Promise(resolve => { record.resolve = resolve; });
    retirement = record; // Reserve ownership before closing jobs or signalling the child.
    nativePeer?.close();nativePeer = null;
    ready = false;
    generation++;
    if (record.owner) jobs.close(record.owner);
    const previous = record.worker;
    if (!previous || previous.pid == null || previous.exitCode != null || previous.signalCode != null) {
      finishRelease(record); // No OS worker exists, or its exit has already been observed.
    } else {
      requestWorkerStop(record);
      // kill() is only a signal receipt. Keep child and owner until the exit handler runs.
    }
    return record;
  }
  function requestWorkerStop(record) {
    if (record.stopRequested || !record.worker) return;
    // EOF lets Python finish a frame and release its multiprocessing resources.
    // Bound that grace period when the model is still starting or blocked.
    record.stopRequested = true;
    record.stopTimer = setTimeout(() => {
      if (retirement === record) record.worker.kill("SIGTERM");
    }, 2500);
    record.stopTimer.unref();
    record.worker.stdin.end();
  }
  async function release() {
    const record = beginRelease();
    let timer;
    try {
      return await Promise.race([record.completion, new Promise(resolve => {
        timer = setTimeout(() => resolve({state: "closing", confirmed: false}), 4000);
      })]);
    } finally { clearTimeout(timer); }
  }
  const jobs = createUtteranceJobs({
    current: ctx => ctx === owner && !!child && !retirement,
    log,
    open: async id => {
      if (!ready) throw Error("Local face is still warming");
      let sequence = 0, seconds = 0;
      return {
        render(directory) {
          return new Promise((resolve, reject) => {
            waiting.set(id, {resolve, reject, generation});
            send({type: "start", id, directory});
          });
        },
        async append(audio, index) {
          if (index !== sequence || !audio.length || audio.length % 2 || audio.length > 32000 * 45) throw Error("Invalid speech sequence");
          send({type: "audio", id, pcm: audio.toString("base64")});
          seconds += audio.length / 32000;
          return {sequence: ++sequence, seconds};
        },
        async finish() { send({type: "finish", id}); return {ok: true}; },
        async cancel() { if (child) send({type: "cancel", id}); },
      };
    },
  });
  function json(res, status, body) {
    if (res.destroyed) return;
    res.writeHead(status, {"content-type": "application/json", "cache-control": "no-store"});
    res.end(JSON.stringify(body));
  }
  const gateway = http.createServer(async (req, res) => {
    let host;
    try { host = new URL(`http://${req.headers.host || "invalid"}`).hostname.toLowerCase(); }
    catch { return json(res,400,{error:"invalid_host"}); }
    if (!allowedHosts.has(host)) return json(res, 403, {error: "local_only"});
    if (!authorized(req.headers.authorization)) return json(res, 401, {error: "unauthorized"});
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (req.method === "GET" && pathname.startsWith("/media/")) {
      if (jobs.serve(req, res)) return;
      return json(res, 404, {error: "media_ended"});
    }
    try {
      if (pathname === "/health") return json(res, 200, {...faceHealth(ready),occupied:!!owner || !!retirement,cleanupPending:!!retirement,portraits:supportedPortraits.filter(portraitExists)});
      if (shuttingDown) return json(res, 503, {error: "service_stopping"});
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 32000 * 45) return json(res, 413, {error: "body_too_large"});
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const ident = req.headers["x-face-session"];
      if (pathname === "/session") {
        if (req.method === "POST") {
          const input = JSON.parse(body);
          if (retirement) return json(res, 409, {error: "closing"});
          if (owner && owner.id !== ident) return json(res, 409, {error: "occupied"});
          if (!validFaceID(ident) || input.sessionId !== ident || !supportedPortraits.includes(input.portrait)) return json(res, 400, {error: "invalid_session"});
          if (!portraitExists(input.portrait)) return json(res, 400, {error: "portrait_missing"});
          if (owner && owner.portrait!==input.portrait) return json(res,409,{error:"portrait_in_use"});
          if (!owner) owner = {id: ident, portrait: input.portrait, touched: Date.now()};
          warm();
        } else if (!owner || owner.id !== ident) {
          if (req.method === "DELETE" && lastClosedOwner === ident) return json(res, 200, {state: "closed", confirmed: true});
          return json(res, 409, {error: "not_owner"});
        }
        if (req.method === "DELETE") {
          const receipt = await release();
          return json(res, receipt.confirmed ? 200 : 202, receipt);
        }
        if (retirement) return json(res, 200, {state: "closing", confirmed: false, portrait: owner.portrait});
        owner.touched = Date.now();
        return json(res, req.method === "POST" ? 202 : 200, faceSession(ready,owner));
      }
      if (!owner || owner.id !== ident) return json(res, 409, {error: "not_owner"});
      if (retirement) return json(res, 409, {error: "closing"});
      owner.touched = Date.now();
      if (pathname === "/utterance" && req.method === "POST") {
        const {id, pictureBlocks} = JSON.parse(body);
        if (!validFaceID(id)) return json(res, 400, {error: "invalid_utterance"});
        const result = await jobs.start(id, owner);
        return json(res, 201, pictureBlocks === 1 ? {...result, pictureBlocks: 1} : result);
      }
      const block = /^\/utterance\/([a-f0-9-]{36})\/picture\/(\d{1,3})$/i.exec(pathname);
      if (block && req.method === "GET") {
        const abort = new AbortController();
        res.on("close", () => abort.abort());
        const bytes = await jobs.pictureBlock(block[1], owner, Number(block[2]), abort.signal);
        if (res.destroyed) return;
        if (!bytes) { res.writeHead(204, {"cache-control":"no-store"}); return res.end(); }
        res.writeHead(200, {"content-type":"video/mp4", "content-length":bytes.length, "cache-control":"no-store"});
        return res.end(bytes);
      }
      const match = /^\/utterance\/([a-f0-9-]{36})(?:\/(audio|finish|playable))?$/i.exec(pathname);
      if (!match) return json(res, 404, {error: "not_found"});
      const [, id, action] = match;
      if (!action && req.method === "DELETE") { jobs.cancel(id, owner); return json(res, 200, {ok: true}); }
      if (action === "audio" && req.method === "POST") return json(res, 200, await jobs.append(id, owner, body, Number(req.headers["x-audio-sequence"])));
      if (action === "finish" && req.method === "POST") return json(res, 200, await jobs.finish(id, owner));
      if (action === "playable" && req.method === "GET") {
        const abort = new AbortController();
        res.on("close", () => abort.abort());
        return json(res, 200, await jobs.playable(id, owner, abort.signal));
      }
      return json(res, 405, {error: "method"});
    } catch (error) { json(res, error.status || 503, {error: error.message}); }
  });
  const nativeSockets = new WebSocketServer({noServer:true,maxPayload:8192});
  gateway.on("upgrade",(request,socket,head)=>{
    if (request.url!=="/native/frames" || !authorized(request.headers.authorization) || !owner || retirement || shuttingDown || request.headers["x-face-session"]!==owner.id || nativePeer?.readyState===1) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");return;
    }
    nativeSockets.handleUpgrade(request,socket,head,peer=>{
      nativePeer=peer;
      peer.on("message",raw=>{
        try {
          const value=JSON.parse(raw.toString());
          if (!["partner_audio","partner_enabled","partner_playback"].includes(value.type)) return;
          if (owner && ready && nativePeer===peer) {owner.touched=Date.now();send(value);}
        } catch {peer.close();}
      });
      peer.on("error",()=>peer.close());
      peer.on("close",()=>{if(nativePeer===peer)nativePeer=null;});
    });
  });
  const sweep = setInterval(() => {
    if (owner && !retirement && Date.now() - owner.touched > 65000) {
      void release();
    }
  }, 5000);
  sweep.unref();
  async function close() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweep);
    const stopping = release();
    jobs.shutdown();
    await stopping;
    gateway.close();
    nativeSockets.close();
    if (retirement) await retirement.completion;
  }
  return {gateway, close};
}
