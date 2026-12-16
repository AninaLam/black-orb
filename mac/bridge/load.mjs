import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

/** Admission only: never stop or change other applications. Unknown load refuses a lease. */
export async function probeMacLoad({signal, timeout = 3000} = {}) {
  try {
    const [processes, gpu] = await Promise.all([
      exec('/bin/ps', ['-axo', '%cpu,comm'], {signal, timeout, maxBuffer: 1024 * 1024}),
      exec('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-l'], {signal, timeout, maxBuffer: 4 * 1024 * 1024}),
    ]);
    const blenderCPU = processes.stdout.split('\n').filter(line => /\/Blender(?:\s|$)/i.test(line))
      .map(line => Number(line.trim().split(/\s+/)[0])).filter(Number.isFinite);
    const matches = [...gpu.stdout.matchAll(/"Device Utilization %"\s*=\s*(\d+)/g)].map(match => Number(match[1]));
    if (!matches.length) return {busy: true, reason: 'load_unknown'};
    const gpuPercent = Math.max(...matches);
    const blenderBusy = blenderCPU.some(value => value >= 5);
    return {busy: blenderBusy || gpuPercent >= 65, reason: blenderBusy ? 'blender_busy' : gpuPercent >= 65 ? 'gpu_busy' : 'ready', gpuPercent, blenderProcesses: blenderCPU.length};
  } catch { return {busy: true, reason: 'load_unknown'}; }
}
