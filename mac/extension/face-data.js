(function(root) {
  'use strict';
  const size = value => {try{return Object.getOwnPropertyDescriptor(ArrayBuffer.prototype,'byteLength').get.call(value);}catch{return -1;}};
  class SpeechBuffer {
    constructor() { this.parts=[]; this.frames=0; this.pcmFrames=0; this.bytes=0; this.sequence=0; }
    append(data) {
      if (data.seq !== this.sequence || data.originalOffset !== this.frames || data.pcm16Offset !== this.pcmFrames) throw new Error('The captured voice arrived out of order.');
      if (!Number.isInteger(data.originalRate) || data.originalRate < 8000 || data.originalRate > 96000 || ![1,2].includes(data.channels)) throw new Error('The captured voice format is unsupported.');
      if (this.rate && (this.rate !== data.originalRate || this.channels !== data.channels)) throw new Error('The voice format changed during the answer.');
      if (!Array.isArray(data.original) || data.original.length !== data.channels || !Number.isInteger(data.originalFrames) || data.originalFrames <= 0 || data.originalFrames > 96000) throw new Error('Invalid captured voice block.');
      const pcmBytes=size(data.pcm16);
      if(data.original.some(buffer=>size(buffer)!==data.originalFrames*4) || pcmBytes<0 || pcmBytes%2 || pcmBytes>2*(Math.ceil(data.originalFrames*16000/data.originalRate)+2)) throw new Error('Invalid captured voice buffers.');
      const samples = data.original.map(buffer => new Float32Array(buffer));
      if (samples.some(channel => channel.length !== data.originalFrames || channel.some(v=>!Number.isFinite(v)))) throw new Error('Invalid captured voice samples.');
      const pcm = new Int16Array(data.pcm16);
      const bytes = samples.reduce((n,c)=>n+c.byteLength,0) + pcm.byteLength;
      if ((this.frames + data.originalFrames) / data.originalRate > 900 || this.bytes + bytes > 268435456) throw new Error('This Face preview has reached its voice buffer limit. The full written answer remains in the chat; use Orb for longer replies.');
      this.rate=data.originalRate; this.channels=data.channels; this.frames+=data.originalFrames; this.pcmFrames+=pcm.length; this.bytes+=bytes; this.sequence++;
      this.parts.push({samples,pcm});
    }
    seal(done) {
      if (!this.frames || done.originalFrames !== this.frames || done.pcm16Frames !== this.pcmFrames || Math.abs(this.frames/this.rate-this.pcmFrames/16000) > .05) throw new Error('Face did not receive a complete voice recording.');
      const channels = Array.from({length:this.channels},()=>new Float32Array(this.frames));
      const pcm = new Int16Array(this.pcmFrames); let o=0,p=0;
      for (const part of this.parts) {part.samples.forEach((s,c)=>channels[c].set(s,o));pcm.set(part.pcm,p);o+=part.samples[0].length;p+=part.pcm.length;}
      this.parts=[];
      return {channels,pcm,rate:this.rate,duration:this.frames/this.rate};
    }
  }
  function segments(pcm, {alignFrames = false} = {}) {
    const list=[]; let start=0;
    while (start<pcm.length) {
      let end=Math.min(pcm.length,start+30*16000);
      if (end<pcm.length) {
        // Prefer a quiet boundary in the final five seconds; never discard samples.
        if (alignFrames) {
          // 16 kHz / 25 fps = 640 samples per video frame. Only intermediate
          // cuts align; the final segment retains its exact partial frame.
          for (let cut=end-640;cut>=start+25*16000;cut-=640) {
            let energy=0;for(let i=cut-512;i<cut+512;i++)energy+=pcm[i]*pcm[i];
            if (Math.sqrt(energy/1024)<330) {end=cut;break;}
          }
        } else {
          for (let pos=end-1024;pos>=start+25*16000;pos-=512) {
            let energy=0;for(let i=pos;i<pos+1024;i++)energy+=pcm[i]*pcm[i];
            if (Math.sqrt(energy/1024)<330) {end=pos+512;break;}
          }
        }
      }
      list.push({start,end}); start=end;
    }
    return list;
  }
  const api={SpeechBuffer,segments};root.BlackOrbFaceData=api;if(typeof module!=='undefined')module.exports=api;
})(globalThis);
