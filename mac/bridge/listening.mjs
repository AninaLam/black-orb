import WebSocket from 'ws';

/** Reuses the native renderer's generated listening motion; never animates a still image. */
export class NativeListeningFeed {
  constructor({rendererURL,token,nativeID,now=Date.now,onEvent=()=>{},WebSocketClass=WebSocket}) {
    const url=new URL('/native/frames',rendererURL);url.protocol='ws:';
    this.url=url;this.token=token;this.nativeID=nativeID;this.now=now;this.onEvent=onEvent;this.WebSocket=WebSocketClass;
    this.enabled=false;this.locked=false;this.closed=false;this.sequence=0;this.latest=null;this.connected=false;this.attempts=0;
  }
  event(phase,code){this.onEvent({phase,...(code?{code}:{})});}
  start() {
    if(this.closed)return;
    this.enabled=true;
    if(!this.socket)this.connect();else this.sendState();
  }
  connect() {
    if(this.closed||this.socket)return;
    this.attempts++;this.error=null;this.event('listener_connecting');
    const socket=this.socket=new this.WebSocket(this.url,{headers:{authorization:`Bearer ${this.token}`,'x-face-session':this.nativeID},
      handshakeTimeout:5000,maxPayload:3*1024*1024,perMessageDeflate:false});
    socket.on('open',()=>{if(this.socket!==socket||this.closed)return;this.connected=true;this.attempts=0;this.event('listener_connected');this.sendState();});
    socket.on('message',raw=>{
      if(this.socket!==socket||this.closed||!this.enabled||this.locked)return;
      let value;try{value=JSON.parse(raw.toString());}catch{return;}
      if(value.type!=='listener_frames')return;
      if(!Array.isArray(value.frames)||!value.frames.length||value.frames.length>10||value.frames.some(frame=>typeof frame!=='string'||frame.length>250000||!frame.startsWith('/9j/')||!/^[A-Za-z0-9+/]+={0,2}$/.test(frame))){
        this.error='invalid_listener_frames';this.event('listener_error',this.error);return;
      }
      this.error=null;this.latest={frames:value.frames,transition:value.transition===true,receivedAt:this.now()};this.sequence++;
      if(this.sequence===1)this.event('listener_first_frames');
    });
    socket.on('error',()=>{if(this.socket===socket){this.error='listener_connection_failed';this.event('listener_error',this.error);}});
    socket.on('close',()=>{
      if(this.socket!==socket)return;
      this.socket=null;this.connected=false;this.latest=null;
      if(!this.closed){this.event('listener_disconnected');if(this.attempts<3)this.retry=setTimeout(()=>this.connect(),1000);}
    });
  }
  sendState() {
    if(!this.connected||this.socket?.readyState!==1)return;
    // No microphone or camera is forwarded by this feature; use the native quiet listening profile.
    this.socket.send(JSON.stringify({type:'partner_enabled',voice:false,camera:false}));
    this.socket.send(JSON.stringify({type:'partner_playback',playing:this.locked||!this.enabled}));
  }
  setEnabled(value) {
    if(value){this.start();return;}
    this.enabled=false;this.latest=null;this.sendState();this.event('listener_disabled');
  }
  setLocked(value) {
    if(this.locked===value)return;
    this.locked=value;this.latest=null;this.sendState();this.event(value?'listener_held':'listener_resumed');
  }
  status(includeFrames=false) {
    const ageMs=this.latest?Math.max(0,this.now()-this.latest.receivedAt):null;
    const state=this.closed?'closed':!this.enabled?'disabled':this.locked?'held':!this.connected?'connecting':this.error?'error':!this.latest||ageMs>3000?'waiting':'listening';
    return {state,enabled:this.enabled,connected:this.connected,locked:this.locked,sequence:this.sequence,
      framesPerSecond:27,ageMs,transition:this.latest?.transition===true,
      ...(this.error?{error:this.error}:{}),...(includeFrames?{frames:state==='listening'?this.latest.frames:[]}:{} )};
  }
  close() {
    this.closed=true;this.enabled=false;this.latest=null;clearTimeout(this.retry);
    const socket=this.socket;this.socket=null;this.connected=false;
    // No native control message after closure: the owning session DELETE handles its worker.
    socket?.terminate();this.event('listener_closed');
  }
}
