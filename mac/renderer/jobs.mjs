import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const remux = promisify(execFile);
import { randomBytes } from 'node:crypto';

// A single reply owns one encoder and one audiovisual timeline. Audio packets
// only feed that timeline; they never allocate successor movies or media URLs.
export function createUtteranceJobs({ open, current, log = () => {}, now = Date.now }) {
  const jobs = new Map();
  const live = job => current(job.ctx) && !job.abort.signal.aborted && !job.failed && now() - job.created < 25 * 60000;
  function remove(job) {
    if (!jobs.has(job.id)) return;
    jobs.delete(job.id); job.abort.abort();
    Promise.resolve(job.remote?.cancel()).catch(() => {});
    job.done?.finally(() => fs.rmSync(job.directory, {recursive: true, force: true})).catch(() => {});
  }
  const sweep = setInterval(() => {
    for (const job of jobs.values()) if (!live(job)) remove(job);
  }, 5000); sweep.unref();
  function get(id, ctx) {
    const job = jobs.get(id);
    if (!job || job.ctx !== ctx || !live(job)) throw Object.assign(new Error('Utterance ended'), {status: 409});
    job.touched = now(); return job;
  }
  return {
    async start(id, ctx) {
      if (jobs.size) throw Object.assign(new Error('An utterance is already open'), {status: 429});
      const job = {id, key: randomBytes(32).toString('hex'), ctx, created: now(), touched: now(),
        abort: new AbortController(), directory: fs.mkdtempSync(path.join(os.tmpdir(), 'orb-utterance-')),
        finished: false, sealed: false, sequence: 0, seconds: 0};
      jobs.set(id, job);
      try {
        job.remote = await open(id, ctx.portrait, job.abort.signal);
        if (!live(job)) throw new Error('Utterance cancelled');
        job.done = job.remote.render(job.directory).then(() => {
          if (!job.sealed) throw new Error('Stream ended before speech finished');
          const manifest = path.join(job.directory, 'index.m3u8');
          if (!fs.existsSync(manifest) || !fs.readFileSync(manifest, 'utf8').includes('#EXT-X-ENDLIST')) throw new Error('Incomplete stream');
          log({event: 'utterance-rendered', seconds: job.seconds, elapsedMs: now() - job.created});
        }).catch(error => {
          job.failed = true;
          log({event: 'utterance-failed', code: error.name});
        }).finally(() => { job.finished = true; job.touched = now(); });
        return {id};
      } catch (error) { remove(job); if (!job.done) fs.rmSync(job.directory, {recursive: true, force: true}); throw error; }
    },
    async append(id, ctx, audio, sequence) {
      const job = get(id, ctx);
      if (job.sealed || !Number.isSafeInteger(sequence) || sequence < 0) throw Object.assign(new Error('Invalid audio sequence'), {status: 409});
      // The GPU also verifies sequence + digest, so a lost acknowledgement can
      // be retried without repeating a word or resetting motion state.
      const receipt = await job.remote.append(audio, sequence);
      if (!live(job)) throw Object.assign(new Error('Utterance ended'), {status: 409});
      job.sequence = receipt.sequence; job.seconds = receipt.seconds;
      job.touched = now(); return receipt;
    },
    async finish(id, ctx) {
      const job = get(id, ctx);
      job.sealed = true;
      try { return await job.remote.finish(); }
      catch (error) { job.failed = true; throw error; }
    },
    async playable(id, ctx, signal) {
      const job = get(id, ctx), until = now() + 30000;
      while (live(job) && !signal.aborted && now() < until) {
        const manifest = path.join(job.directory, 'index.m3u8');
        const text = fs.existsSync(manifest) ? fs.readFileSync(manifest, 'utf8') : '';
        const seconds = [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((n, m) => n + Number(m[1]), 0);
        if (seconds >= 1.2 || (seconds > 0 && text.includes('#EXT-X-ENDLIST'))) {
          log({event: 'utterance-playable', bufferedSeconds: seconds, elapsedMs: now() - job.created});
          return {media: `/media/${job.key}/index.m3u8`, session: ctx.id, portrait: ctx.portrait};
        }
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      throw Object.assign(new Error('Continuous face unavailable'), {status: 503});
    },
    async pictureBlock(id, ctx, index, signal) {
      const job = get(id, ctx);
      if (!Number.isSafeInteger(index) || index < 0 || index >= 750) throw Object.assign(new Error('Invalid picture block'), {status: 400});
      const file = path.join(job.directory, `segment${index}.ts`);
      // HLS publishes complete 10-frame blocks by atomic rename. A request can
      // expire while the voice is still generating the next sentence.
      const until = now() + 900;
      while (!fs.existsSync(file)) {
        if (!live(job) || signal.aborted || job.finished || now() >= until) return null;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (job.lastBlock?.index === index) return job.lastBlock.bytes;
      if (job.remuxing) return null;
      job.remuxing = true;
      try {
        // Copy the original H.264 packets into a video-only MP4 for AVAssetReader.
        // No second video encode, rescaling or audio playback is involved.
        const {stdout} = await remux('ffmpeg', ['-nostdin','-v','error','-i',file,
          '-map','0:v:0','-c:v','copy','-an','-f','mp4','-movflags',
          'empty_moov+frag_keyframe+default_base_moof','pipe:1'],
          {encoding:'buffer', maxBuffer:4 * 1024 * 1024, timeout:2500, signal:job.abort.signal});
        if (!live(job) || signal.aborted) return null;
        job.lastBlock = {index, bytes:stdout};
        return stdout;
      } finally { job.remuxing = false; }
    },
    cancel(id, ctx) { const job = jobs.get(id); if (job?.ctx === ctx) remove(job); },
    serve(req, res) {
      const match = /^\/media\/([a-f0-9]{64})\/(index\.m3u8|segment\d+\.ts)$/.exec(new URL(req.url, 'http://localhost').pathname);
      if (!match) return false;
      const job = [...jobs.values()].find(j => j.key === match[1]);
      if (!job) return false;
      if (!live(job)) { res.writeHead(404); res.end(); return true; }
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return true; }
      job.touched = now();
      const file = path.join(job.directory, match[2]);
      if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return true; }
      let data = fs.readFileSync(file);
      if (match[2].endsWith('.m3u8')) data = Buffer.from(data.toString()
        .replace(/^#EXT-X-TARGETDURATION:0$/m, '#EXT-X-TARGETDURATION:1')
        .replace('#EXTM3U', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES'));
      res.writeHead(200, {'content-type': match[2].endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'content-length': data.length, 'cache-control': 'no-store'}); res.end(data); return true;
    },
    close(ctx) { for (const job of jobs.values()) if (job.ctx === ctx) remove(job); },
    shutdown() { clearInterval(sweep); for (const job of jobs.values()) remove(job); }
  };
}
