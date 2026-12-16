(() => {
  const $ = selector => document.querySelector(selector);
  const trace = [], record = message => { trace.push(message); $('#trace').textContent = trace.slice(-40).join('\n'); };
  const ui = new BlackOrbUI();
  ui.setAppearance(JSON.parse(localStorage.getItem('fixture-style') || '{}'));
  ui.onAppearanceChange=async appearance=>localStorage.setItem('fixture-style',JSON.stringify(appearance));
  ui.$('.privacy').textContent='Preview · microphone off';
  let serial = 0, completed = 0, runFive = false, missing = false;
  const adapter = new BlackOrbAdapter.ChatGPTAdapter();
  function drawComposer(recording = false) {
    $('#composer').innerHTML = recording
      ? '<button type="button" aria-label="Cancel dictation">Cancel dictation</button><button type="button" aria-label="Submit dictation">Submit dictation</button>'
      : '<div id="prompt-textarea" role="textbox" contenteditable="true" aria-label="Message"></div><button type="button" aria-label="Dictate">Dictate</button><button type="button" aria-label="Send" disabled>Send</button>';
    if (recording) {
      $('[aria-label="Cancel dictation"]').onclick = () => { record('native: cancel'); drawComposer(); };
      $('[aria-label="Submit dictation"]').onclick = () => {
        drawComposer(); $('#prompt-textarea').textContent = 'Scripted speech for the local fixture.'; $('[aria-label="Send"]').disabled = false; record('native: transcript ready');
      };
    } else {
      $('[aria-label="Dictate"]').onclick = () => { record('native: dictate'); drawComposer(true); };
      $('[aria-label="Send"]').onclick = () => {
        record('native: send'); $('#prompt-textarea').textContent = ''; $('[aria-label="Send"]').disabled = true;
        const stop = document.createElement('button'); stop.setAttribute('aria-label','Stop generating'); stop.textContent='Stop generating'; $('#composer').append(stop);
        setTimeout(() => {
          const article = document.createElement('article'); const answer = document.createElement('div'); answer.dataset.messageAuthorRole='assistant'; answer.dataset.messageId=`fixture-${++serial}`; answer.textContent=`Fixture answer ${serial}.`;
          const read = document.createElement('button'); read.setAttribute('aria-label','Read aloud'); read.textContent='Read aloud'; article.append(answer,read); $('#replies').append(article); wireAudio(read); stop.remove();
        }, 350);
      };
    }
  }
  function wireAudio(button) {
    button.onclick = () => {
      record('native: play requested');
      const audio = new Audio('/tone.wav');
      audio.onended = () => {
        record('native: audio ended');
        completed++;
        if (runFive && completed === 5) {
          $('#result').textContent='PASS: five scripted turns, five sends, five real media endings.';
          setTimeout(() => loop.stop('paused','Five local test turns passed. Live ChatGPT playback still needs testing.'),100);
        }
      };
      audio.play().catch(error=>record(`audio error: ${error.name}`));
    };
  }
  const microphone = {
    gate:new BlackOrbCore.SilenceGate(5), timer:null,
    async open() { record('fixture: mic open (no device)'); },
    setPause(value) { this.gate.setPause(value,performance.now()); },
    listen(seconds,signal) {
      this.gate=new BlackOrbCore.SilenceGate(seconds);
      return new Promise((resolve,reject)=>{
        const finish=()=>{clearInterval(this.timer);this.timer=null;signal.removeEventListener('abort',abort);this.finish=null;resolve();};
        const abort=()=>{clearInterval(this.timer);this.timer=null;this.finish=null;reject(new DOMException('Stopped','AbortError'));};
        signal.addEventListener('abort',abort,{once:true});this.finish=finish;
        this.timer=setInterval(()=>{
          const now=performance.now(), speech=this.gate.voiceMs<640; const result=this.gate.sample(speech,now);
          ui.meter({level:speech?.4:0,speech,...result});if(result.ready)finish();
        },40);
      });
    },
    finishNow() { if(this.gate.heard)this.finish?.(); },
    stop() { clearInterval(this.timer); this.timer=null; record('fixture: mic off'); }
  };
  const loop=new BlackOrbCore.TurnLoop(adapter,microphone,state=>{ui.state(state);ui.$('.privacy').textContent='Preview · microphone off';record(`state: ${state.state}`);if(state.state==='error')$('#result').textContent=state.detail;});
  const pause=BlackOrbCore.pauseSeconds(localStorage.getItem('fixture-pause')??5);loop.setPause(pause);ui.setPause(pause);
  ui.onPauseChange=value=>{loop.setPause(value);localStorage.setItem('fixture-pause',String(value));};
  ui.onPrimary=()=>{if(loop.task)loop.stop();else loop.start();};ui.onEnd=()=>loop.stop('idle');ui.onSend=()=>loop.finishNow();
  $('#preview').onclick=()=>ui.open();
  $('#run').onclick=()=>{if(loop.task)return;completed=0;runFive=true;$('#result').textContent='Running five scripted turns…';ui.open();loop.start();};
  $('#missing').onclick=()=>{
    loop.stop('idle');missing=!missing;
    document.querySelectorAll('[aria-label="Read aloud"]').forEach(button=>button.hidden=missing);
    $('#result').textContent=missing?'Read Aloud removed from this fixture. Start should fail before the microphone opens.':'Read Aloud restored.';
    ui.open();
  };
  ui.onReplay=()=>loop.start({replay:true});
  drawComposer();document.querySelectorAll('[aria-label="Read aloud"]').forEach(wireAudio);
  // These documentation views use synthetic input and never open a device.
  const scene = new URLSearchParams(location.search).get('scene');
  if (['ready','listening','customize','personal'].includes(scene)) {
    ui.setAppearance({});ui.setPause(5);ui.open();
    ui.$('.primary').blur();
    if(scene==='listening'){
      ui.state({state:'listening',detail:'Take your time. Pause to send your message.'});
      ui.meter({signalReceived:true,speech:false,heard:true,remaining:2.3,progress:.54,level:.46});
      ui.$('.privacy').textContent='Preview · microphone off';
    }
    if(scene==='customize'||scene==='personal'){
      ui.setAppearance({name:'River',color:'Ocean',greeting:'Where shall we begin?'});
      ui.setPause(7.5);
      if(scene==='customize'){ui.$('.customize').click();ui.$('input[name=name]').blur();}
    }
  }
})();
