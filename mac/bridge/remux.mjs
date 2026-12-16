import { spawn } from 'node:child_process';

/** Copies H.264 packets; never synthesizes speech or runs a video/GPU encoder. */
export function remuxVideo(input, {signal, executable = 'ffmpeg', timeoutMs = 10000} = {}) {
  return new Promise((resolve,reject) => {
    const child = spawn(executable, ['-nostdin','-v','error','-i','pipe:0','-map','0:v:0','-c:v','copy','-an',
      '-f','mp4','-movflags','empty_moov+frag_keyframe+default_base_moof','pipe:1'], {stdio:['pipe','pipe','pipe']});
    const chunks = []; let total = 0, finished = false;
    const done = error => {
      if (finished) return;
      finished = true; clearTimeout(timer); signal?.removeEventListener('abort',abort);
      if (error) {child.kill('SIGKILL');reject(error);} else resolve(Buffer.concat(chunks));
    };
    const abort = () => done(Error('remux_cancelled'));
    const timer = setTimeout(() => done(Error('remux_timeout')), timeoutMs);
    signal?.addEventListener('abort',abort,{once:true});
    child.on('error',() => done(Error('remux_unavailable')));
    child.stdout.on('data',chunk => {total += chunk.length;if(total>64*1024*1024)done(Error('remux_too_large'));else chunks.push(chunk);});
    child.stderr.resume(); // Never log input content, credentials, or subprocess diagnostics.
    child.stdin.on('error',()=>{});
    child.on('close',code => done(code === 0 && total ? null : Error('remux_failed')));
    if (signal?.aborted) abort(); else child.stdin.end(input);
  });
}
