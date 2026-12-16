(() => {
  'use strict';
  globalThis.BlackOrbUI = class FaceUI extends globalThis.BlackOrbUI {
    constructor() {
      super();
      this.$('.orb-stage').insertAdjacentHTML('beforebegin', `
        <style>
          .view-switch {display:flex;gap:4px;padding:4px;border:1px solid #d9ddd1;border-radius:24px;margin-bottom:18px}
          .view-switch button {border:0;border-radius:20px;padding:7px 22px;background:transparent;color:#58654f;font-size:13px}
          .view-switch button[aria-pressed=true] {background:#23271f;color:white}
          .face-stage {display:grid;place-items:center;position:relative;flex-shrink:0;width:min(420px,78vw,38dvh);
            aspect-ratio:1;overflow:hidden;border-radius:24px;margin-bottom:24px;background:radial-gradient(ellipse at top,#49544b,#1d2623);
            color:white;font-size:14px;box-shadow:0 20px 55px #1113}
          .face-stage video,.face-stage canvas {width:100%;height:100%;object-fit:cover;display:block;position:absolute;inset:0}
          .face-note {font-size:13px;color:#596451;min-height:18px;margin:-10px 0 10px;text-align:center;max-width:460px}
          .panel[data-view=face] .eyebrow {margin-bottom:14px}
        </style>
        <div class="view-switch" role="group" aria-label="Conversation view">
          <button data-view="orb" aria-pressed="true">Orb</button>
          <button data-view="face" aria-pressed="false">Face</button>
        </div>
        <div class="face-stage" hidden>
          <span>Local portrait · Apple Silicon</span>
          <canvas class="face-live" width="512" height="512" hidden aria-label="Animated portrait listening"></canvas>
          <video muted playsinline hidden aria-label="Animated portrait speaking"></video>
        </div>
        <p class="face-note" hidden>Start talking or replay a reply to load your portrait.</p>`);
      this.root.querySelectorAll('.view-switch button').forEach(button => {
        button.onclick = () => this.onViewChange?.(button.dataset.view);
      });
      this.setView('orb');
    }
    state(value) {
      super.state(value);
      this.root.querySelectorAll('.view-switch button').forEach(button => {
        button.disabled = this.$('.customize').disabled;
      });
    }
    faceNote(text) { this.$('.face-note').textContent = text; }
    setView(view) {
      this.view = view === 'face' ? 'face' : 'orb';
      this.$('.panel').dataset.view = this.view;
      this.$('.orb-stage').hidden = this.view === 'face';
      this.$('.face-stage').hidden = this.view !== 'face';
      this.$('.face-note').hidden = this.view !== 'face';
      this.root.querySelectorAll('.view-switch button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.view === this.view)));
    }
    listenerFrame(image, transition) {
      const canvas=this.$('.face-live'),context=canvas.getContext('2d');
      if((transition||this.speakerHandoff)&&!canvas.hidden){this.blendFrom=document.createElement('canvas');this.blendFrom.width=512;this.blendFrom.height=512;this.blendFrom.getContext('2d').drawImage(canvas,0,0);this.blendAt=performance.now();}
      this.speakerHandoff=false;canvas.hidden=false;context.globalAlpha=1;context.drawImage(image,0,0,512,512);
      if(this.blendFrom){const alpha=Math.max(0,1-(performance.now()-this.blendAt)/240);context.globalAlpha=alpha;context.drawImage(this.blendFrom,0,0);context.globalAlpha=1;if(!alpha)this.blendFrom=null;}
    }
    holdSpeakerFrame(video) {
      if(video.readyState<2)return;
      const canvas=this.$('.face-live');canvas.getContext('2d').drawImage(video,0,0,512,512);canvas.hidden=false;this.blendFrom=null;this.speakerHandoff=true;
    }
    clearListener() {this.$('.face-live').hidden=true;this.blendFrom=null;this.speakerHandoff=false;}
  };
})();
