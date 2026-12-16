(function(root) {
  'use strict';
  const MAX_CLIP_BYTES = 32 * 1024 * 1024;
  const TOLERANCE = 0.045;
  const fault = (code, message) => Object.assign(new Error(message), {code});
  const cancelled = () => new DOMException('Stopped', 'AbortError');

  // Read only declared boxes. A coincidental "avcC" inside compressed data is
  // never a codec description. The browser remains the final media validator.
  function inspectMP4(input) {
    let bytes;
    if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    else {
      try {Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get.call(input);}
      catch {throw fault('timeline_invalid_media', 'Invalid Face video buffer.');}
      bytes = new Uint8Array(input);
    }
    if (!bytes.length || bytes.length > MAX_CLIP_BYTES) throw fault('timeline_invalid_media', 'Invalid Face video size.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bad = () => {throw fault('timeline_invalid_media', 'The Face video has an invalid MP4 structure.');};
    const text = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    let budget = 10000;
    function boxes(start, end) {
      const result = [];
      while (start < end) {
        if (--budget < 0 || end - start < 8) bad();
        let size = view.getUint32(start), header = 8;
        const type = text(start + 4);
        if (size === 1) {
          if (end - start < 16 || view.getUint32(start + 8) !== 0) bad();
          size = view.getUint32(start + 12); header = 16;
        } else if (size === 0) size = end - start;
        if (size < header || size > end - start) bad();
        result.push({type, start, data: start + header, end: start + size}); start += size;
      }
      return result;
    }
    const only = (list, type) => {const found = list.filter(box => box.type === type); if (found.length !== 1) bad(); return found[0];};
    const children = box => boxes(box.data, box.end);
    const top = boxes(0, bytes.length), ftyp = only(top, 'ftyp'), moov = only(top, 'moov');
    if (ftyp.end - ftyp.data < 8 || ftyp.start > moov.start || !top.some(box => box.type === 'moof' && box.start >= moov.end) || !top.some(box => box.type === 'mdat' && box.end > box.data)) bad();
    const movie = children(moov); only(movie, 'mvex');
    const track = only(movie, 'trak'), mdia = only(children(track), 'mdia');
    const media = children(mdia), handler = only(media, 'hdlr');
    if (handler.end - handler.data < 12 || text(handler.data + 8) !== 'vide') bad();
    const stbl = only(children(only(media, 'minf')), 'stbl'), stsd = only(children(stbl), 'stsd');
    if (stsd.end - stsd.data < 8 || view.getUint32(stsd.data) !== 0 || view.getUint32(stsd.data + 4) !== 1) bad();
    const entries = boxes(stsd.data + 8, stsd.end);
    if (entries.length !== 1 || !['avc1', 'avc3'].includes(entries[0].type)) bad();
    const entry = entries[0];
    if (entry.end - entry.data < 78) bad();
    const width = view.getUint16(entry.data + 24), height = view.getUint16(entry.data + 26);
    if (!width || !height || width > 8192 || height > 8192) bad();
    const config = only(boxes(entry.data + 78, entry.end), 'avcC');
    if (config.end - config.data < 7 || config.end - config.data > 65536) bad();
    const c = bytes.subarray(config.data, config.end);
    if (c[0] !== 1 || (c[4] & 0xfc) !== 0xfc || (c[4] & 3) === 2 || (c[5] & 0xe0) !== 0xe0) bad();
    let offset = 6;
    function parameterSets(count, kind) {
      if (!count) bad();
      for (let i = 0; i < count; i++) {
        if (offset + 2 > c.length) bad();
        const size = c[offset] * 256 + c[offset + 1]; offset += 2;
        if (size < (kind === 7 ? 4 : 2) || size > c.length - offset || (c[offset] & 31) !== kind) bad();
        if (kind === 7 && (c[offset + 1] !== c[1] || c[offset + 2] !== c[2] || c[offset + 3] !== c[3])) bad();
        offset += size;
      }
    }
    parameterSets(c[5] & 31, 7);
    if (offset >= c.length) bad();
    parameterSets(c[offset++], 8);
    if (offset < c.length) {
      if (![100,110,122,144,244,44,83,86,118,128,138,139,134,135].includes(c[1]) || c.length - offset < 4 || (c[offset] & 0xfc) !== 0xfc || (c[offset + 1] & 0xf8) !== 0xf8 || (c[offset + 2] & 0xf8) !== 0xf8) bad();
      offset += 3; const count = c[offset++]; if (count) parameterSets(count, 13);
    }
    if (offset !== c.length) bad();
    const hex = value => value.toString(16).padStart(2, '0');
    return {codec: entry.type + '.' + [c[1], c[2], c[3]].map(hex).join(''), width, height,
      signature: `${width}x${height}:` + Array.from(c, hex).join('')};
  }

  class FaceTimeline {
    constructor(video, signal) {
      this.video = video; this.signal = signal; this.controller = new AbortController();
      this.queue = Promise.resolve(); this.cursor = 0; this.clips = []; this.pendingBytes = 0;
      this.disposed = false; this.finished = false; this.finishing = false; this.failure = null;
      this.onAbort = () => this.dispose();
      signal?.addEventListener('abort', this.onAbort, {once:true});
      if (signal?.aborted) this.dispose();
    }
    static inspectMP4(input) {return inspectMP4(input);}
    static codecFromMP4(input) {return inspectMP4(input).codec;}
    get retainedBytes() {return this.clips.reduce((total, clip) => total + clip.bytes, 0);}
    get byteLength() {return this.retainedBytes + this.pendingBytes;}
    get bufferedEnd() {
      if (this.disposed) return 0;
      try {const ranges = this.sourceBuffer?.buffered; return ranges?.length ? ranges.end(ranges.length - 1) : 0;}
      catch {return 0;}
    }
    isBuffered(time) {
      if (!Number.isFinite(time) || time < 0 || this.disposed) return false;
      try {
        const ranges = this.sourceBuffer?.buffered;
        for (let i = 0; i < (ranges?.length || 0); i++) if (ranges.start(i) <= time && time < ranges.end(i)) return true;
      } catch {}
      return false;
    }
    check() {if (this.failure) throw this.failure; if (this.disposed || this.controller.signal.aborted) throw cancelled();}
    fail(error) {
      if (!this.failure && !this.disposed) this.failure = error;
      this.controller.abort(); return this.failure || cancelled();
    }
    wait(promise) {
      this.check();
      return new Promise((resolve, reject) => {
        const signal = this.controller.signal;
        const abort = () => reject(this.failure || cancelled());
        signal.addEventListener('abort', abort, {once:true});
        Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
    }
    enqueue(operation) {
      const task = this.queue.then(async () => {this.check(); try {return await operation();} catch (error) {throw this.fail(error);}});
      this.queue = task.catch(() => {});
      try {return this.wait(task);} catch (error) {return Promise.reject(error);}
    }
    async open(info) {
      if (this.mediaSource) return;
      const MediaSource = root.MediaSource;
      const mime = `video/mp4; codecs="${info.codec}"`;
      if (!MediaSource?.isTypeSupported?.(mime)) throw fault('timeline_unsupported', 'Chrome cannot play this Face video format.');
      const media = this.mediaSource = new MediaSource();
      this.info = info;
      this.onClose = () => {if (!this.disposed) this.fail(fault('timeline_closed', 'The Face picture timeline closed.'));};
      this.onMediaError = () => this.fail(fault('timeline_media_error', 'The Face picture could not be decoded.'));
      media.addEventListener('sourceclose', this.onClose); this.video.addEventListener('error', this.onMediaError);
      await this.eventOperation(media, 'sourceopen', () => {
        this.url = URL.createObjectURL(media); this.video.src = this.url;
        this.video.muted = true; this.video.load();
      }, 15000);
      this.check();
      this.sourceBuffer = media.addSourceBuffer(mime); this.sourceBuffer.mode = 'sequence';
    }
    eventOperation(target, success, invoke, timeoutMs = 15000) {
      this.check();
      return new Promise((resolve, reject) => {
        const signal = this.controller.signal;
        let settled = false;
        const finish = reason => {
          if (settled) return; settled = true; clearTimeout(timer);
          target.removeEventListener(success, done); target.removeEventListener('error', error); target.removeEventListener('abort', aborted);
          signal.removeEventListener('abort', cancelledOperation);
          reason ? reject(reason) : resolve();
        };
        const done = () => finish();
        const error = () => finish(fault('timeline_append_error', 'The Face picture data could not be appended.'));
        const aborted = () => finish(fault('timeline_operation_aborted', 'The Face picture operation was interrupted.'));
        const cancelledOperation = () => finish(this.failure || cancelled());
        const timer = setTimeout(() => finish(fault('timeline_timeout', 'The Face picture timeline did not respond.')), timeoutMs);
        target.addEventListener(success, done); target.addEventListener('error', error); target.addEventListener('abort', aborted);
        signal.addEventListener('abort', cancelledOperation, {once:true});
        try {invoke();} catch (caught) {finish(caught);}
      });
    }
    append(blob, expectedDuration) {
      if (this.finishing || this.finished) return Promise.reject(fault('timeline_finished', 'The Face picture timeline is already finished.'));
      if (!Number.isFinite(expectedDuration) || expectedDuration <= 0 || expectedDuration > 32 || !Number.isSafeInteger(blob?.size) || blob.size <= 0 || blob.size > MAX_CLIP_BYTES || typeof blob.arrayBuffer !== 'function') return Promise.reject(fault('timeline_invalid_media', 'Invalid Face picture segment.'));
      this.pendingBytes += blob.size;
      return this.enqueue(async () => {
        const data = await this.wait(blob.arrayBuffer()); this.check();
        if (data.byteLength !== blob.size) throw fault('timeline_invalid_media', 'The Face picture segment changed size.');
        const info = inspectMP4(data);
        if (this.info && (info.codec !== this.info.codec || info.signature !== this.info.signature)) throw fault('timeline_incompatible_codec', 'The Face picture format changed between segments.');
        await this.open(info); this.check();
        await this.eventOperation(this.sourceBuffer, 'updateend', () => this.sourceBuffer.appendBuffer(data)); this.check();
        const expectedEnd = this.cursor + expectedDuration, actualEnd = this.bufferedEnd;
        if (Math.abs(actualEnd - expectedEnd) >= TOLERANCE || actualEnd <= this.cursor) throw fault('timeline_duration_mismatch', 'The Face picture did not match its speech timeline.');
        const ranges = this.sourceBuffer.buffered;
        let covered = this.cursor;
        for (let i = 0; i < ranges.length; i++) {
          if (ranges.end(i) <= covered) continue;
          if (ranges.start(i) - covered > 0.005) break;
          covered = ranges.end(i);
        }
        if (actualEnd - covered > 0.005) throw fault('timeline_gap', 'The Face picture has a gap between segments.');
        this.clips.push({start:this.cursor, end:actualEnd, bytes:blob.size}); this.cursor = expectedEnd;
        return {start:expectedEnd - expectedDuration, end:actualEnd, codec:info.codec};
      }).finally(() => {this.pendingBytes -= blob.size;});
    }
    trim(beforeSeconds) {
      if (!Number.isFinite(beforeSeconds) || beforeSeconds < 0) return Promise.reject(fault('timeline_invalid_trim', 'Invalid Face picture trim position.'));
      return this.enqueue(async () => {
        if (!this.sourceBuffer) return;
        const completed = this.clips.filter(clip => clip.end <= beforeSeconds);
        if (!completed.length) return;
        const end = completed[completed.length - 1].end;
        await this.eventOperation(this.sourceBuffer, 'updateend', () => this.sourceBuffer.remove(0, end)); this.check();
        const ranges = this.sourceBuffer.buffered;
        this.clips = this.clips.filter(clip => clip.end > end || Array.from({length:ranges.length}, (_, i) => i).some(i => ranges.start(i) < clip.end - 0.005 && ranges.end(i) > clip.start + 0.005));
        if (this.finished && this.mediaSource.readyState === 'open') this.mediaSource.endOfStream();
      });
    }
    finish() {
      if (this.finishTask) return this.finishTask;
      this.finishing = true;
      this.finishTask = this.enqueue(async () => {
        if (!this.sourceBuffer || this.mediaSource.readyState !== 'open' || this.sourceBuffer.updating) throw fault('timeline_not_ready', 'The Face picture timeline is not ready to finish.');
        this.mediaSource.endOfStream(); this.finished = true;
      });
      return this.finishTask;
    }
    dispose() {
      if (this.disposed) return;
      this.disposed = true; this.controller.abort();
      this.signal?.removeEventListener('abort', this.onAbort);
      this.mediaSource?.removeEventListener('sourceclose', this.onClose);
      this.video.removeEventListener('error', this.onMediaError);
      try {if (this.sourceBuffer?.updating && this.mediaSource?.readyState === 'open') this.sourceBuffer.abort();} catch {}
      const ownsVideo = this.url && (this.video.getAttribute?.('src') ?? this.video.src) === this.url;
      if (ownsVideo) {this.video.pause(); this.video.removeAttribute('src');}
      if (this.url) URL.revokeObjectURL(this.url);
      this.clips = [];
    }
  }
  root.BlackOrbFaceTimeline = FaceTimeline;
  if (typeof module !== 'undefined') module.exports = FaceTimeline;
})(globalThis);
