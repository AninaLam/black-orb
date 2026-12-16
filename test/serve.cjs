const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
function silentWav(){
  const length=8000,buffer=Buffer.alloc(44+length);buffer.write('RIFF');buffer.writeUInt32LE(36+length,4);buffer.write('WAVEfmt ',8);buffer.writeUInt32LE(16,16);buffer.writeUInt16LE(1,20);buffer.writeUInt16LE(1,22);buffer.writeUInt32LE(16000,24);buffer.writeUInt32LE(32000,28);buffer.writeUInt16LE(2,32);buffer.writeUInt16LE(16,34);buffer.write('data',36);buffer.writeUInt32LE(length,40);return buffer;
}
const server=http.createServer((req,res)=>{
  let pathname;try{pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname);}catch{res.writeHead(400).end();return;}
  if(pathname==='/tone.wav'){res.writeHead(200,{'Content-Type':'audio/wav','Cache-Control':'no-store'});res.end(silentWav());return;}
  const relative=pathname==='/'?'test/fixture.html':pathname.slice(1);const file=path.resolve(root,relative);
  if(!file.startsWith(root+path.sep)||!/^\/(extension|test)\//.test('/'+relative)){res.writeHead(404).end();return;}
  fs.readFile(file,(err,data)=>{
    if(err){res.writeHead(404).end();return;}
    const type={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.png':'image/png'}[path.extname(file)]||'text/plain';
    res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self'; img-src 'self' data:; object-src 'none'"});res.end(data);
  });
});
server.listen(Number(process.env.ORB_PREVIEW_PORT||0),'127.0.0.1',()=>console.log(`Black Orb local fixture: http://127.0.0.1:${server.address().port}/`));
