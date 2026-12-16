const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const core=require('../extension/core.js');
const source=fs.readFileSync(require.resolve('../extension/content.js'),'utf8');

function setup({pause=5,lock=true,pending=false}={}){
  const state={writes:[],preflights:0,events:{},windowEvents:{}};
  class UI{
    constructor(){state.ui=this;}
    setPause(value){this.pause=value;}
    state(value){this.last=value;}
    $(){return {};}
  }
  class Adapter{
    async preflight(signal){
      state.preflights++;
      if(pending)return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Stopped','AbortError')),{once:true}));
      throw new Error('Fixture stops before microphone capture');
    }
    cancel(){}
    assertRoute(){}
  }
  class Microphone{setPause(){} stop(){}}
  const document={hidden:false,getElementById:()=>null,addEventListener:(name,fn)=>state.events[name]=fn};
  vm.runInNewContext(source,{
    BlackOrbUI:UI,BlackOrbAdapter:{ChatGPTAdapter:Adapter,Microphone},BlackOrbCore:core,
    document,location:{pathname:'/c/fixture'},window:{addEventListener:(name,fn)=>state.windowEvents[name]=fn},
    navigator:{locks:{request:async(name,options,callback)=>{state.lock={name,options};return callback(lock?{}:null);}}},
    chrome:{storage:{local:{get:async()=>({pauseSeconds:pause}),set:async value=>state.writes.push(JSON.parse(JSON.stringify(value)))}}},
    setTimeout,clearTimeout,setInterval:fn=>{state.routeCheck=fn;return 1;}
  });
  return {...state,document,state};
}

test('the extension restores and saves the pause through Chrome local storage',async()=>{
  const {state}=setup({pause:7.5});
  await core.delay(0);
  assert.equal(state.ui.pause,7.5);
  state.ui.onPauseChange(8);
  await core.delay(150);
  assert.deepEqual(state.writes,[{pauseSeconds:8}]);
});

test('another tab owning the voice lock prevents microphone preflight',async()=>{
  const {state}=setup({lock:false});
  await state.ui.onPrimary();
  assert.equal(state.preflights,0);
  assert.equal(state.ui.last.state,'error');
  assert.match(state.ui.last.detail,/another ChatGPT tab/);
});

test('hiding the tab aborts a running loop and requires another deliberate Start',async()=>{
  const {state,document}=setup({pending:true});
  const task=state.ui.onPrimary();
  while(!state.preflights)await core.delay(1);
  document.hidden=true;state.events.visibilitychange();
  await task;
  assert.equal(state.ui.last.state,'paused');
  document.hidden=false;state.events.visibilitychange();
  await core.delay(0);
  assert.equal(state.preflights,1);
});
