(() => {
  'use strict';
  const icons = {
    mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="5" width="3" height="14" rx="1"/><rect x="14" y="5" width="3" height="14" rx="1"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>'
  };
  class OrbUI {
    constructor() {
      this.host = document.createElement('div'); this.host.id = 'black-orb-extension';
      this.root = this.host.attachShadow({mode: 'closed'});
      this.root.innerHTML = `<style>
        :host{all:initial;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1b1c1a;line-height:1.5;color-scheme:light}
        *{box-sizing:border-box}[hidden]{display:none!important}button,input{font:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.42}
        button:focus-visible,input:focus-visible{outline:3px solid #609b85;outline-offset:5px}svg{width:21px;height:21px;display:block}
        .launch{position:fixed;right:28px;bottom:27px;z-index:2147483600;display:flex;align-items:center;gap:10px;padding:12px 18px 12px 13px;background:#f7f7f2;color:#20211e;border:1px solid #d9dbd3;border-radius:40px;box-shadow:0 5px 24px #00000012;font-size:13px;font-weight:550;letter-spacing:.01em}
        .dot{width:21px;height:21px;border-radius:50%;background:radial-gradient(circle at 36% 28%,#454640 0,#12130f 46%,#010201 80%)}
        .panel[hidden]{display:none}.panel{position:fixed;inset:0;z-index:2147483601;overflow:auto;display:flex;flex-direction:column;background:radial-gradient(ellipse at 50% 39%,#fff 0,#f8f8f3 52%,#f0f1eb 100%);min-height:100dvh}
        header{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:30px 40px}
        .wordmark{font-size:13px;letter-spacing:.2em;font-weight:650}.tagline{font-size:12px;color:#777b71;letter-spacing:.015em;margin-top:3px}
        .close{display:grid;place-items:center;border:1px solid #dedfd7;background:#ffffff65;border-radius:50%;width:42px;height:42px;color:#6b7065}
        .body{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:8px 24px 34px;min-height:590px}
        .eyebrow{display:flex;align-items:center;gap:7px;font-size:11px;letter-spacing:.16em;color:#74796d;text-transform:uppercase;margin-bottom:32px}
        .light{width:5px;height:5px;border-radius:50%;background:#a3aa9a}.panel[data-state=listening] .light{background:#63957c;box-shadow:0 0 0 4px #63957c15}
        .diagnostics{width:min(510px,100%);margin-top:18px;font-size:11px;color:#6e7667}.diagnostics summary{cursor:pointer;text-align:center}.diagnostics pre{white-space:pre-wrap;overflow:auto;max-height:210px;padding:12px;background:#ffffff80;border-radius:10px;font-size:10px}.diagnostics button,.replay{font-size:11px;color:#626d56;background:none;border:0;padding:10px;cursor:pointer}.diagnostics-tools{display:flex;justify-content:center}.phase-age{text-align:center;font-variant-numeric:tabular-nums;margin:6px 0}
        .orb-stage{position:relative;width:290px;height:290px;display:grid;place-items:center;margin-bottom:30px;--level:0;--progress:0}
        .orbit{position:absolute;inset:2px;border:1px solid #cbd0c51f;border-radius:50%;transition:opacity .4s;opacity:.5}
        .orbit::after{content:"";position:absolute;inset:14px;border:1px solid #cbd0c538;border-radius:50%}
        .orb{width:224px;height:224px;border-radius:49.5% 50.5% 50% 50%;background:radial-gradient(ellipse at 34% 22%,#4a4c45 0%,#292b25 16%,#10120e 43%,#030502 72%,#10120d 100%);box-shadow:inset -9px -12px 21px #0009,inset 1px 2px 4px #f1f9dc21,0 30px 32px -25px #18200a75,0 6px 7px #0000000a;transform:scale(calc(1 + var(--level) * .045));transition:transform .16s ease-out;position:relative}
        .orb::before{content:"";position:absolute;inset:1px;border-radius:50%;background:radial-gradient(ellipse at 38% 16%,#fff2,transparent 43%);opacity:.65}
        .orb::after{content:"";position:absolute;left:20%;right:20%;bottom:-32px;height:9px;border-radius:50%;background:#292e1e18;filter:blur(7px)}
        .panel[data-state=thinking] .orb,.panel[data-state=loading] .orb{animation:breathe 4s ease-in-out infinite}
        .panel[data-state=speaking] .orb{animation:speaking 2.6s ease-in-out infinite}
        .panel[data-state=listening] .orbit{opacity:1;border-color:#9aa98b38;transform:scale(calc(1 + var(--level) * .055))}
        .count-ring{position:absolute;inset:0;border-radius:50%;background:conic-gradient(from 0deg,#9eae91 calc(var(--progress)*1turn),transparent 0);mask:radial-gradient(transparent 69.2%,#000 69.7%,#000 70%,transparent 70.5%);opacity:0;transition:opacity .2s}
        .panel[data-state=listening] .count-ring{opacity:.8}
        h1{margin:0;text-align:center;font-size:30px;font-weight:440;line-height:1.3;letter-spacing:-.045em}
        .detail{margin:10px 0 0;text-align:center;max-width:510px;min-height:44px;font-size:14px;color:#787d71;line-height:1.65}
        .panel[data-state=error] .detail{color:#875b45}.meter-copy{font-size:11px;letter-spacing:.025em;color:#849079;height:20px;margin-top:3px}
        .mic-status{width:min(300px,80vw);margin:14px 0 0;text-align:center}.mic-level{height:5px;background:#d9dfd0;border-radius:5px;overflow:hidden}.mic-level-fill{display:block;height:100%;width:0;background:#638c73;transition:width .08s linear}.mic-caption{font-size:11px;color:#737d69;margin:6px 0 0;min-height:18px}.mic-device{font-size:10px;color:#8a9181;margin:3px 0 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mic-status[data-signal=missing] .mic-caption{color:#875b45}.controls{display:flex;gap:12px;align-items:center;margin-top:25px}
        .primary{height:50px;min-width:145px;display:flex;justify-content:center;align-items:center;gap:10px;border:1px solid #1f241c;background:#23271f;color:#fff;border-radius:28px;padding:0 23px;font-size:13px;font-weight:500;box-shadow:0 4px 9px #28301d13}
        .secondary{height:50px;padding:0 22px;border:1px solid #d8ddd0;background:transparent;color:#525b48;border-radius:28px;font-size:13px}
        .send{font-size:12px;color:#777e6d;border:0;background:none;padding:12px;margin-top:5px;min-height:42px}
        .settings{width:min(390px,100%);margin-top:25px;padding:23px 25px 18px;border:1px solid #dce0d4;border-radius:19px;background:#ffffff55}
        .setting-label{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#4f5847;gap:12px}.setting-label output{font-variant-numeric:tabular-nums;font-weight:600;color:#303c25}
        input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:4px;border-radius:9px;background:#d9dfd0;margin:22px 0 12px;cursor:pointer;accent-color:#576c45}
        input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:17px;height:17px;background:#5c704b;border-radius:50%;border:3px solid #fbfcf8;box-shadow:0 0 0 1px #5c704b55}
        .range-ends{display:flex;justify-content:space-between;font-size:10px;color:#8b9280}.setting-note{margin:13px 0 0;color:#8a9181;font-size:10px;text-align:center}
        footer{display:flex;justify-content:space-between;padding:0 40px 25px;color:#94998d;font-size:10px;letter-spacing:.025em;gap:18px}
        @keyframes breathe{50%{transform:scale(.965);filter:brightness(1.14)}}@keyframes speaking{0%,100%{transform:scale(1);border-radius:49.5% 50.5% 50% 50%}35%{transform:scale(1.025);border-radius:48% 52% 49% 51%}70%{transform:scale(.985);border-radius:51% 49% 52% 48%}}
        @media(max-width:600px){header{padding:22px}.body{min-height:550px;padding-bottom:24px}.orb-stage{width:245px;height:245px;margin-bottom:26px}.orb{width:193px;height:193px}.eyebrow{margin-bottom:20px}h1{font-size:27px}footer{padding:0 22px 20px;flex-wrap:wrap}.settings{margin-top:15px}.tagline{font-size:11px}}
        @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
        :host{--accent:#576c45;--ink:radial-gradient(ellipse at 34% 22%,#4a4c45,#292b25 16%,#10120e 43%,#030502 72%)}
        .orb,.mini,.dot{background:var(--ink)}.orb img{display:block;border-radius:50%;width:100%;height:100%;object-fit:cover}
        .customize,.pick,.remove,.reset,.cancel,.save{font-size:13px;border:1px solid #d2d7cc;border-radius:24px;padding:10px 16px;background:transparent;color:#30392d;cursor:pointer}
        .customize{margin-left:auto}.panel{font-size:16px}.mode,h1{overflow-wrap:anywhere;max-width:min(92vw,510px)}
        dialog{width:min(430px,93vw);padding:30px;border:1px solid #d8ddcf;border-radius:24px;color:#20251e;background:#fafbf6;box-shadow:0 20px 70px #15210e29;font-size:14px}
        dialog::backdrop{background:#141b1550;backdrop-filter:blur(5px)}
        dialog h2{font-size:26px;font-weight:500;letter-spacing:-.04em;margin:12px 0 18px}
        dialog label,legend{display:block;font-size:13px;font-weight:500}
        dialog input:not([type]){display:block;width:100%;margin:6px 0 16px;padding:10px 12px;background:#fff;border:1px solid #d2d7cc;border-radius:10px;color:#161915;font-size:15px}
        fieldset{border:0;margin:0 0 16px;padding:0}legend{padding:0}
        .colors,.actions,.photo-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.colors{margin-top:7px}
        .colors button{display:flex;align-items:center;gap:6px;padding:6px 9px;background:transparent;border:1px solid transparent;border-radius:22px;color:#464e41;font-size:12px}
        .colors button[aria-pressed=true]{border-color:#60695c;background:#fff}.colors i,.mini{display:block;width:17px;height:17px;border-radius:50%}
        .mini{width:46px;height:46px;background-size:cover}.pick{position:relative;overflow:hidden}.pick input{position:absolute;inset:0;opacity:0;width:100%;cursor:pointer}.pick:focus-within{outline:2px solid #609b85}
        dialog p{font-size:12px;color:#626b5b;margin:10px 0 18px}.form-error{color:#9a3c24}.form-error:empty{display:none}
        .reset,.remove{border:none;padding-inline:6px}.reset{margin-right:auto}.save{background:#242b21;color:white}
        .mic-level-fill,input[type=range]::-webkit-slider-thumb{background:var(--accent)}
        .orb-stage{width:min(290px,70vw,32dvh);height:auto;aspect-ratio:1;flex-shrink:0;margin-bottom:clamp(12px,3vh,30px)}
        .orb{width:77%;height:77%}.body{min-height:min-content;flex:1 0 auto;padding-bottom:20px}
        .settings{margin-top:12px;padding:15px 22px}.controls{margin-top:15px}.detail{min-height:22px}
        .eyebrow{margin-bottom:14px}.meter-copy:empty{height:0}.diagnostics{margin-top:12px}
        header{padding:20px 30px}footer{padding:0 30px 16px;color:#646b5e}
        .setting-note,.range-ends,.mic-device,.detail,.mic-caption,.tagline,.meter-copy,.eyebrow{color:#606959}
        @media(max-height:820px){header{padding:12px 22px}.orb-stage{width:min(210px,27dvh)}.body{padding:0 16px 12px}.mic-status{margin-top:5px}.controls{margin-top:9px}.settings{padding:10px 20px;margin-top:4px}.setting-note{margin-top:6px}.diagnostics{margin-top:6px}.detail{margin-top:4px}.send{padding:6px;min-height:27px}footer{padding-bottom:10px}}
        @media(max-width:480px){.tagline{display:none}header{padding:12px 15px;gap:8px}.primary,.secondary{min-width:auto;padding-inline:16px}.customize{padding-inline:12px}dialog{padding:22px}.controls{gap:8px}footer{padding-inline:16px}}
      </style>
      <button class="launch" aria-label="Open voice orb"><span class="dot" aria-hidden="true"></span><span class="launch-label">Voice orb</span></button>
      <section class="panel" hidden role="dialog" aria-modal="true" aria-labelledby="orb-title" data-state="idle">
        <header><div><div class="wordmark">BLACK ORB</div><div class="tagline">Hands-free conversation</div></div><button class="customize">Customize</button><button class="close" aria-label="End and close voice orb">${icons.close}</button></header>
        <div class="body"><div class="eyebrow"><span class="light"></span><span class="mode">Ready when you are</span></div>
          <div class="orb-stage" aria-hidden="true"><div class="orbit"></div><div class="count-ring"></div><div class="orb"><img hidden alt=""></div></div>
          <h1 id="orb-title">What’s on your mind?</h1><p class="detail" role="status" aria-live="polite">Speak naturally. Your message sends after a pause.</p><div class="meter-copy" aria-hidden="true"></div><div class="mic-status" hidden><div class="mic-level" role="meter" aria-label="Microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="mic-level-fill"></span></div><p class="mic-caption" role="status" aria-live="polite">Waiting for your voice</p><p class="mic-device"></p></div>
          <div class="controls"><button class="primary">${icons.mic}<span>Start talking</span></button><button class="secondary" hidden>End</button></div>
          <button class="send" hidden>Send this turn now</button><button class="replay">Replay last reply · microphone off</button>
          <div class="settings"><div class="setting-label"><label for="pause-slider">Pause before sending</label><output for="pause-slider">5 seconds</output></div><input id="pause-slider" type="range" min="1" max="15" step="0.5" value="5" aria-valuetext="5 seconds"><div class="range-ends"><span>1 second</span><span>15 seconds</span></div><p class="setting-note">Change it whenever you like. Your choice stays saved.</p></div>
        <details class="diagnostics"><summary>Connection details</summary><p class="phase-age"></p><div class="diagnostics-tools"><button class="refresh-diagnostics">Refresh details</button><button class="copy-diagnostics">Copy diagnostics</button></div><pre class="diagnostic-output">No diagnostics yet.</pre></details></div><footer><span class="privacy">Microphone off</span><span>Uses this chat’s Dictate &amp; Read Aloud</span></footer>
      </section>
      <dialog aria-labelledby="personalize-title">
        <form>
          <div class="wordmark">BLACK ORB</div>
          <h2 id="personalize-title">Make it yours</h2>
          <label>Display name<input name="name" maxlength="30" placeholder="ChatGPT" autocomplete="off"></label>
          <label>Welcome message<input name="greeting" maxlength="64" placeholder="What’s on your mind?" autocomplete="off"></label>
          <fieldset><legend>Orb color</legend><div class="colors"></div></fieldset>
          <div class="photo-row"><span class="mini"></span><label class="pick">Choose picture<input type="file" accept="image/jpeg,image/png,image/webp"></label><button class="remove" type="button">Remove</button></div>
          <p>Optional. A square crop stays in this Chrome profile. A picture moves with the orb, without lip-sync.</p>
          <p class="form-error" role="alert"></p>
          <div class="actions"><button type="button" class="reset">Reset</button><button type="button" class="cancel">Cancel</button><button class="save">Save changes</button></div>
        </form>
      </dialog>`;
      document.documentElement.appendChild(this.host);
      this.$ = selector => this.root.querySelector(selector);
      this.$('.launch').onclick = () => this.open();
      this.$('.close').onclick = () => this.close();
      this.$('.primary').onclick = () => this.onPrimary?.();
      this.$('.secondary').onclick = () => this.onEnd?.();
      this.$('.send').onclick = () => this.onSend?.();
      this.$('.replay').onclick = () => this.onReplay?.();
      this.$('.refresh-diagnostics').onclick = () => this.onDiagnosticsRefresh?.();
      this.$('.copy-diagnostics').onclick = () => this.onDiagnosticsCopy?.();
      this.setupAppearance();
      this.$('#pause-slider').oninput = event => { this.setPause(event.target.value); this.onPauseChange?.(Number(event.target.value)); };
      this.$('.panel').addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.close(); }
        if (event.key !== 'Tab') return;
        const focusable = [...this.root.querySelectorAll('.panel button,.panel input,.panel summary')].filter(el=>!el.hidden&&!el.disabled&&el.getClientRects().length);
        const current = this.root.activeElement;
        if (event.shiftKey && current === focusable[0]) { event.preventDefault(); focusable.at(-1).focus(); }
        else if (!event.shiftKey && current === focusable.at(-1)) { event.preventDefault(); focusable[0].focus(); }
      });
    }
    setAppearance(value) {
      const theme = this.appearance = BlackOrbAppearance.normalize(value);
      this.host.style.setProperty('--ink',this.gradient(theme.color));
      this.host.style.setProperty('--accent',BlackOrbAppearance.palettes[theme.color][4]);
      const img=this.$('.orb img');
      if(theme.photo) img.src=theme.photo; else img.removeAttribute('src');
      img.hidden=!theme.photo;
      this.updateTitle();
    }
    gradient(color) {
      const [a,b,c,d]=BlackOrbAppearance.palettes[color];
      return `radial-gradient(ellipse at 34% 22%,${a},${b} 16%,${c} 43%,${d} 72%)`;
    }
    updateTitle() {
      const name=this.appearance.name || 'ChatGPT';
      const state=this.currentState || 'idle';
      const titles={idle:this.appearance.greeting || 'What’s on your mind?',checking:'Getting ready',starting:'One moment',listening:'Listening',transcribing:'Transcribing',sending:'Sending',thinking:name+' is thinking',loading:'Getting the audio ready',speaking:name+' is speaking',settling:'Your turn',stopping:'Stopping voice',paused:'Paused',error:'Voice paused'};
      this.$('h1').textContent=titles[state] || state;
      this.$('.mode').textContent=name;
    }
    setupAppearance() {
      this.setAppearance({});
      const dialog=this.$('dialog'), form=this.$('form'), field=n=>form.elements.namedItem(n);
      const picker=this.$('input[type=file]'), error=this.$('.form-error');
      let draft, revision=0;
      const render=()=>{
        for(const button of this.root.querySelectorAll('.colors button'))
          button.setAttribute('aria-pressed',String(button.textContent===draft.color));
        this.$('.mini').style.backgroundImage=draft.photo?'url("'+draft.photo+'")':this.gradient(draft.color);
        this.$('.remove').hidden=!draft.photo;
      };
      const reset=value=>{
        revision++;draft={...value};field('name').value=draft.name;field('greeting').value=draft.greeting;
        picker.value='';error.textContent='';this.$('.save').disabled=false;render();
      };
      for(const color of Object.keys(BlackOrbAppearance.palettes)){
        const button=document.createElement('button'), swatch=document.createElement('i');
        button.type='button';swatch.style.background=this.gradient(color);button.append(swatch,color);
        button.onclick=()=>{draft.color=color;render();};this.$('.colors').append(button);
      }
      this.$('.customize').onclick=()=>{reset(this.appearance);dialog.showModal();};
      this.$('.cancel').onclick=()=>dialog.close();
      this.$('.reset').onclick=()=>reset(BlackOrbAppearance.normalize());
      this.$('.remove').onclick=()=>{revision++;draft.photo='';picker.value='';this.$('.save').disabled=false;render();};
      picker.onchange=async()=>{
        if(!picker.files.length)return;
        const id=++revision;this.$('.save').disabled=true;error.textContent='';
        try{const photo=await BlackOrbAppearance.portrait(picker.files[0]);if(revision===id){draft.photo=photo;render();}}
        catch{if(revision===id)error.textContent='Choose a readable JPEG, PNG or WebP up to 8 MB.';}
        finally{if(revision===id)this.$('.save').disabled=false;}
      };
      form.onsubmit=async event=>{
        event.preventDefault();
        if(this.$('.save').disabled)return;
        const next=BlackOrbAppearance.normalize({...draft,name:field('name').value,greeting:field('greeting').value});
        this.$('.save').disabled=true;
        try{await this.onAppearanceChange(next);this.setAppearance(next);dialog.close();}
        catch{error.textContent='Could not save. Try a smaller picture or refresh the tab.';}
        finally{this.$('.save').disabled=false;}
      };
      dialog.onclose=()=>{revision++;picker.value='';};
    }
    diagnostics(snapshot) {
      this.diagnosticSnapshot=snapshot;
      this.$('.phase-age').textContent=`v${snapshot.version} · ${snapshot.current.phase} · ${Math.floor(snapshot.current.elapsedMs/1000)}s`;
      this.$('.diagnostic-output').textContent=JSON.stringify({version:snapshot.version,current:snapshot.current,lastFailure:snapshot.lastFailure,events:snapshot.events},null,2);
    }
    diagnosticReport() {return JSON.stringify({client:this.diagnosticSnapshot},null,2);}
    open() { this.previousFocus = document.activeElement; this.$('.panel').hidden = false; this.$('.launch').hidden = true; this.$('.primary').focus(); }
    close() { this.onEnd?.(); this.$('.panel').hidden = true; this.$('.launch').hidden = false; this.previousFocus?.focus(); }
    setPause(value) { const seconds = BlackOrbCore.pauseSeconds(value); this.$('#pause-slider').value = seconds; this.$('output').textContent = `${seconds} ${seconds===1?'second':'seconds'}`; this.$('#pause-slider').setAttribute('aria-valuetext', this.$('output').textContent); }
    state({state, detail, requiresReload = false, pendingTranscript = false}) {
      this.currentState = state; this.$('.panel').dataset.state = state;
      this.$('.mic-status').hidden = state !== 'listening';
      this.updateTitle();
      this.$('.detail').textContent = detail || 'Speak naturally. Your message sends after a pause.';
      const running = !['idle','paused','error'].includes(state);
      this.$('.customize').disabled=running;
      this.$('.primary').innerHTML = (running?icons.pause:icons.mic) + `<span>${running?'Pause':state==='idle'?'Start talking':'Start again'}</span>`;
      this.$('.primary').disabled = state === 'stopping' || requiresReload;
      this.$('.replay').disabled = running || requiresReload;
      this.$('.secondary').hidden = !running && state === 'idle';
      this.$('.secondary').disabled = state === 'stopping';
      this.$('.send').hidden = state !== 'listening';
      this.$('.privacy').textContent = requiresReload ? (pendingTranscript ? 'Transcript unresolved · reload this tab' : 'Voice state unconfirmed · reload this tab') : state === 'stopping' ? 'Waiting for ChatGPT’s voice to stop' : ['starting','listening'].includes(state) ? 'Microphone on · your turn' : 'Microphone off';
      const launchLabel = requiresReload ? 'Check voice' : state === 'stopping' ? 'Stopping voice…' : 'Voice orb';
      this.$('.launch-label').textContent = launchLabel;
      this.$('.launch').setAttribute('aria-label', launchLabel === 'Voice orb' ? 'Open voice orb' : launchLabel);
      if (state !== 'listening') this.meter({level:0,progress:0,heard:false});
    }
    meter(sample) {
      this.$('.mic-device').hidden = true;
      const level = Math.round(Math.max(0, Math.min(1, Number(sample.level) || 0)) * 100);
      const signal = sample.noSignal ? 'missing' : sample.speech ? 'voice' : sample.signalReceived ? 'received' : 'waiting';
      this.$('.mic-status').dataset.signal = signal;
      this.$('.mic-level').setAttribute('aria-valuenow', String(level));
      this.$('.mic-level-fill').style.width = level + '%';
      const caption = sample.noSignal ? 'No microphone signal. Check your input after changing headphones.' : sample.speech ? 'Voice detected' : sample.heard ? 'Taking a breath…' : sample.signalReceived ? 'Sound is reaching the microphone' : 'Waiting for your voice';
      if (this.$('.mic-caption').textContent !== caption) this.$('.mic-caption').textContent = caption;
      this.$('.orb-stage').style.setProperty('--level', sample.level || 0);
      this.$('.orb-stage').style.setProperty('--progress', sample.progress || 0);
      this.$('.meter-copy').textContent = sample.heard && !sample.speech && sample.progress > .12 ? `Sending after ${Math.ceil(sample.remaining)} seconds of quiet` : '';
      this.$('.send').disabled = !sample.heard;
    }
  }
  globalThis.BlackOrbUI = OrbUI;
})();
