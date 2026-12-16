const {test}=require('node:test');
const assert=require('node:assert/strict');
const {normalize,portrait}=require('../extension/appearance.js');

test('appearance only accepts known colors and local JPEG data',()=>{
  assert.deepEqual(normalize(null),{name:'',greeting:'',color:'Ink',photo:''});
  for(const photo of ['https://invalid.example/user.png','data:image/svg+xml,<svg/>','blob:example','data:image/jpeg;base64,'+'a'.repeat(600000)]){
    assert.equal(normalize({photo}).photo,'');
  }
  assert.equal(normalize({color:'__proto__'}).color,'Ink');
  assert.equal(normalize({color:'Ocean',name:' River ',greeting:'a'.repeat(120)}).name,'River');
  assert.equal(normalize({greeting:'a'.repeat(120)}).greeting.length,64);
});

test('portrait selection rejects oversized or unsupported files before decoding',async()=>{
  await assert.rejects(portrait({type:'image/jpeg',size:9*1024*1024}),/8 MB/);
  await assert.rejects(portrait({type:'image/svg+xml',size:100}),/JPEG/);
});

test('portrait storage contains the centered crop, with no filename or input bytes',async()=>{
  const ops=[];let closed=false;
  global.createImageBitmap=async()=>({width:900,height:600,close(){closed=true;}});
  global.document={createElement:()=>({getContext:()=>({drawImage:(img,...args)=>ops.push(args)}),toDataURL:type=>'data:'+type+';base64,AAAA'})};
  try {
    const photo=await portrait({type:'image/png',size:300,name:'local-input.png'});
    assert.equal(photo,'data:image/jpeg;base64,AAAA');
    assert.deepEqual(ops,[[150,0,600,600,0,0,448,448]]);
    assert.equal(closed,true);
  } finally {delete global.createImageBitmap;delete global.document;}
});
