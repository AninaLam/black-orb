const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const core=require('../extension/core.js');
const source=fs.readFileSync(require.resolve('../extension/adapter.js'),'utf8');

function fixture(){
  let messages=[];
  const document={querySelector:()=>document,querySelectorAll:selector=>selector==='[data-chatgpt-assistant-response][data-final-response]'?messages:[]};
  const context={BlackOrbCore:core,document,location:{pathname:'/c/test'}};
  vm.runInNewContext(source,context);
  const adapter=new context.BlackOrbAdapter.ChatGPTAdapter();
  function response(id,state='complete'){
    const root={getAttribute:name=>name==='data-talvt-turn-state'?state:null};
    return {root,closest:()=>root,getAttribute:name=>name==='data-chatgpt-search-unit-key'?id:null};
  }
  return {adapter,response,set:items=>{messages=items;}};
}

test('modern reply identity survives a DOM replacement and keeps separate turns separate',()=>{
  const f=fixture();f.set([f.response('turn-1:2:assistant')]);
  const baseline=f.adapter.baseline();
  f.set([f.response('turn-1:2:assistant')]);
  assert.ok(baseline.has(f.adapter.replies()[0].id));
  f.set([f.response('turn-1:2:assistant'),f.response('turn-2:2:assistant')]);
  assert.ok(!baseline.has(f.adapter.replies().at(-1).id));
});

test('modern reply completion follows the explicit native turn state',()=>{
  const f=fixture(),streaming=f.response('turn-1:2:assistant','streaming');
  f.set([streaming]);assert.equal(f.adapter.replies()[0].complete,false);
  const finished=f.response('turn-1:2:assistant','complete');
  f.set([finished]);const reply=f.adapter.replies()[0];
  assert.equal(reply.complete,true);assert.equal(reply.root,finished.root);assert.equal(reply.node,finished);
});
