/* Cappyiano audio engine — rebuilt 2026-12-29.
   Fixes vs monolith: (1) every voice node disconnects onended (monolith: 0
   disconnect calls, unbounded node leak over a concert); (2) lookahead
   scheduler instead of per-note timers (lag/jitter); (3) gain staging +
   bus compressor + limiter + soft-clip ceiling (clipping); (4) warm blend:
   Salamander C5 attack + VCSL Steinway B body at -9 dB through a shared
   low-pass body bus, velocity layers, pedal-aware damper release, hall
   send. No mechanical key/pedal noise, ever. */
'use strict';
const NOTE_NAMES = {C:0,Cs:1,D:2,Ds:3,E:4,F:5,Fs:6,G:7,Gs:8,A:9,As:10,B:11};
function rootMidi(key){ const m=/^([A-G]s?)(\d)$/.exec(key); return 12*(+m[2]+1)+NOTE_NAMES[m[1]]; }
const SAL_ROOTS=['A0','C1','Ds1','Fs1','A1','C2','Ds2','Fs2','A2','C3','Ds3','Fs3','A3','C4','Ds4','Fs4','A4','C5','Ds5','Fs5','A5','C6','Ds6','Fs6','A6','C7','Ds7','Fs7','A7','C8'];
const STW_ROOTS=['As0','C1','D1','E1','Fs1','Gs1','As1','C2','D2','E2','Fs2','Gs2','As2','C3','D3','E3','Fs3','Gs3','As3','C4','D4','E4','Fs4','Gs4','As4','C5','D5','E5','Fs5','Gs5','As5','C6','D6','E6','Fs6','Gs6','As6','C7','D7','E7','Fs7','Gs7'];
function nearestRoot(roots,midi){ let best=roots[0],bd=1e9; for(const r of roots){const d=Math.abs(rootMidi(r)-midi); if(d<bd){bd=d;best=r;}} return best; }
function velocityLayer(v){ return v<0.35?'vl2':(v<0.72?'vl3':'vl4'); } /* VCSL 3 layers */

/* Decode salvaged library format: delta,pitch,dur,handVel[,pedal,unaCorda] */
function decodePiece(d){
  const notes=[]; let t=0; const ts=d.timeScale||100;
  for(const part of (d.data||'').split(';')){ if(!part) continue; const f=part.split(','); t+=+f[0];
    const pd=f.length>4?(+f[4])/127:0, uc=f.length>5?(+f[5])/127:0;
    if(d.velocityScale===127) notes.push({pitch:+f[1],start:t/ts,dur:(+f[2])/ts,hand:Math.floor((+f[3])/1000),vel:((+f[3])%1000)/127,pedal:pd,una:uc});
    else notes.push({pitch:+f[1],start:t/ts,dur:(+f[2])/ts,hand:Math.floor((+f[3])/100),vel:((+f[3])%100)/100,pedal:pd,una:uc});
  }
  const pedals=[]; if(d.pedals){ let ms=0; for(const p of d.pedals.split(';')){ if(!p)continue; const f=p.split(','); ms+=+f[0]; pedals.push([ms/1000,(ms+(+f[1]))/1000]); } }
  /* Pedal-aware sounding end: key release inside a pedal span rings to lift. */
  for(const n of notes){ let end=n.start+n.dur;
    for(const [a,b] of pedals){ if(a>end) break; if(end>=a&&end<=b){ end=b; break; } }
    if(n.pedal>0.5) end=Math.max(end,n.start+Math.min(n.dur*2,4));
    n.end=end; }
  notes.sort((a,b)=>a.start-b.start);
  return {...d,notes,pedals,duration:notes.length?Math.max(...notes.map(n=>n.end)):0};
}

class PianoEngine{
  constructor(opts={}){ this.base=opts.base||''; this.ctx=null; this.buffers=new Map();
    this.voices=new Set(); this.maxVoices=opts.maxVoices||48; this.volume=opts.volume??0.85;
    this.stats={created:0,disconnected:0,stolen:0,peak:0}; }
  ensureCtx(){
    if(this.ctx) return this.ctx;
    const AC=globalThis.AudioContext||globalThis.webkitAudioContext;
    const ctx=new AC({latencyHint:0.05}); this.ctx=ctx;
    /* Persistent graph, built once: pianoBus -> comp -> limiter -> softclip
       -> master -> analyser -> destination. Hall is a parallel send. */
    this.pianoBus=ctx.createGain(); this.pianoBus.gain.value=0.75;
    const comp=ctx.createDynamicsCompressor();
    comp.threshold.value=-18; comp.knee.value=18; comp.ratio.value=3; comp.attack.value=0.004; comp.release.value=0.24;
    const limiter=ctx.createDynamicsCompressor();
    limiter.threshold.value=-3; limiter.knee.value=0; limiter.ratio.value=20; limiter.attack.value=0.002; limiter.release.value=0.12;
    const clip=ctx.createWaveShaper(); const curve=new Float32Array(1024);
    for(let i=0;i<1024;i++){ const x=i/512-1; curve[i]=Math.tanh(1.15*x)/Math.tanh(1.15); } /* ceiling < 0 dBFS */
    clip.curve=curve; clip.oversample='2x';
    this.master=ctx.createGain(); this.master.gain.value=this.volume;
    this.analyser=ctx.createAnalyser(); this.analyser.fftSize=2048;
    this.pianoBus.connect(comp); comp.connect(limiter); limiter.connect(clip);
    clip.connect(this.master); this.master.connect(this.analyser); this.analyser.connect(ctx.destination);
    /* Warm body bus: Steinway layer only, low-passed so it adds weight, not a second hammer. */
    this.bodyBus=ctx.createGain(); this.bodyBus.gain.value=1;
    const bodyLP=ctx.createBiquadFilter(); bodyLP.type='lowpass'; bodyLP.frequency.value=5500; bodyLP.Q.value=0.4;
    const bodyShelf=ctx.createBiquadFilter(); bodyShelf.type='lowshelf'; bodyShelf.frequency.value=140; bodyShelf.gain.value=1.5;
    const bodyHP=ctx.createBiquadFilter(); bodyHP.type='highpass'; bodyHP.frequency.value=55;
    this.bodyBus.connect(bodyLP); bodyLP.connect(bodyShelf); bodyShelf.connect(bodyHP); bodyHP.connect(this.pianoBus);
    /* Hall send: generated stereo IR, wet low-passed, -13.5 dB class level. */
    const conv=ctx.createConvolver(); conv.buffer=this.makeIR(2.8,2.6);
    const wetLP=ctx.createBiquadFilter(); wetLP.type='lowpass'; wetLP.frequency.value=4200;
    this.hallSend=ctx.createGain(); this.hallSend.gain.value=0.21;
    const wet=ctx.createGain(); wet.gain.value=1;
    this.pianoBus.connect(this.hallSend); this.hallSend.connect(conv); conv.connect(wetLP); wetLP.connect(wet); wet.connect(comp);
    return ctx;
  }
  makeIR(seconds,decay){ const ctx=this.ctx,len=Math.floor(ctx.sampleRate*seconds);
    const buf=ctx.createBuffer(2,len,ctx.sampleRate);
    for(let ch=0;ch<2;ch++){ const d=buf.getChannelData(ch); let lp=0;
      for(let i=0;i<len;i++){ const n=(Math.random()*2-1)*Math.pow(1-i/len,decay);
        lp+=0.32*(n-lp); d[i]=lp*0.9; } } return buf; }
  sampleUrl(bank,key){ return `${this.base}samples/${bank}/${key}.m4a`; }
  /* GitHub Pages transport: snapshot pushes are UTF-8-only, so the Pages
     build ships samples as base64 text chunks grouped by bank+octave and
     sets __SAMPLE_TRANSPORT='chunks'. Only chunks a piece needs load. */
  loadChunk(bank,key){
    const chunk=bank+'-'+key.match(/(\d)/)[1];
    this.chunkPromises=this.chunkPromises||new Map();
    if(!this.chunkPromises.has(chunk)){
      this.chunkPromises.set(chunk,new Promise((resolve,reject)=>{
        const el=document.createElement('script');
        el.src=`${this.base}samples-data/${chunk}.js`;
        el.onload=resolve; el.onerror=()=>reject(new Error('sample chunk '+chunk));
        document.head.appendChild(el);
      }));
    }
    return this.chunkPromises.get(chunk);
  }
  async loadBuffer(bank,key){
    const id=bank+'/'+key; if(this.buffers.has(id)) return this.buffers.get(id);
    let bytes;
    if(globalThis.__SAMPLE_TRANSPORT==='chunks'){
      await this.loadChunk(bank,key);
      const b64=(globalThis.__SAMPLE_DATA||{})[id];
      if(!b64) throw new Error('sample '+id+' missing from chunk');
      const bin=atob(b64); bytes=new Uint8Array(bin.length);
      for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
      bytes=bytes.buffer;
    }else{
      const res=await fetch(this.sampleUrl(bank,key)); if(!res.ok) throw new Error('sample '+id+' '+res.status);
      bytes=await res.arrayBuffer();
    }
    const buf=await this.ctx.decodeAudioData(bytes);
    this.buffers.set(id,buf); return buf;
  }
  /* Preload only roots/layers this piece actually uses — first note never
     waits on the whole bank, and decode jank happens before playback. */
  async preload(piece,horizonSec=30){
    this.ensureCtx(); const first=new Map(),rest=new Map();
    for(const n of piece.notes){ const bucket=n.start<horizonSec?first:rest;
      bucket.set('salamander/'+nearestRoot(SAL_ROOTS,n.pitch),1);
      bucket.set('steinway/'+nearestRoot(STW_ROOTS,n.pitch)+'_'+velocityLayer(n.vel),1); }
    const load=id=>{ const [bank,key]=id.split('/'); return this.loadBuffer(bank,key); };
    /* Only the opening window blocks first sound; the rest streams in
       behind playback (noteOn already skips a not-yet-loaded layer). */
    const background=[...rest.keys()].filter(id=>!first.has(id)).map(id=>load(id).catch(()=>{}));
    this.backgroundLoad=Promise.all(background);
    await Promise.all([...first.keys()].map(load)); return first.size;
  }
  noteOn(n,when){
    const ctx=this.ctx;
    if(this.voices.size>=this.maxVoices) this.stealOldest(when);
    const poly=1/Math.sqrt(Math.max(1,this.voices.size/8)); /* headroom as texture thickens */
    const velGain=Math.pow(0.15+0.85*Math.min(1,n.vel),1.6)*0.14*poly;
    const voice={nodes:[],started:when,pitch:n.pitch,ended:false};
    const layers=[
      {bank:'salamander',key:nearestRoot(SAL_ROOTS,n.pitch),gain:velGain,dest:this.pianoBus},
      {bank:'steinway',key:nearestRoot(STW_ROOTS,n.pitch)+'_'+velocityLayer(n.vel),gain:velGain*0.35,dest:this.bodyBus}];
    let pending=0;
    for(const L of layers){
      const buf=this.buffers.get(L.bank+'/'+L.key); if(!buf) continue;
      const src=ctx.createBufferSource(); src.buffer=buf;
      src.playbackRate.value=Math.pow(2,(n.pitch-rootMidi(L.key.split('_')[0]))/12);
      const g=ctx.createGain(); g.gain.value=L.gain;
      if(n.una>0.5) g.gain.value*=0.7; /* una corda: softer, no mechanics */
      src.connect(g); g.connect(L.dest);
      voice.nodes.push(src,g); this.stats.created+=2; pending++;
      const releaseAt=Math.max(when+0.05,n.endAbs??when+n.dur);
      const rel=n.pitch<48?0.28:0.16; /* damper fall, register-scaled */
      g.gain.setValueAtTime(L.gain,Math.max(when,releaseAt-rel));
      g.gain.exponentialRampToValueAtTime(0.0001,releaseAt+rel);
      src.onended=()=>{ src.disconnect(); g.disconnect(); this.stats.disconnected+=2;
        if(--pending===0){ voice.ended=true; this.voices.delete(voice); } };
      src.start(when); src.stop(releaseAt+rel+0.05);
    }
    if(pending) this.voices.add(voice);
    return voice;
  }
  stealOldest(when){ let oldest=null; for(const v of this.voices) if(!oldest||v.started<oldest.started) oldest=v;
    if(oldest){ this.stats.stolen++; for(const node of oldest.nodes){ try{node.stop&&node.stop(when+0.03);}catch(e){} } } }
  stopAll(){ const now=this.ctx?this.ctx.currentTime:0;
    for(const v of [...this.voices]) for(const node of v.nodes){ try{node.stop&&node.stop(now+0.03);}catch(e){} } }
  peakLevel(){ if(!this.analyser) return 0; const a=new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(a); let p=0; for(const x of a) p=Math.max(p,Math.abs(x));
    this.stats.peak=Math.max(this.stats.peak,p); return p; }
}

/* Lookahead scheduler: 25 ms timer schedules 0.15 s ahead on the audio
   clock. Note timing never depends on timer jitter (the lag defect). */
class Player{
  constructor(engine,onEvent){ this.engine=engine; this.onEvent=onEvent||(()=>{});
    this.playing=false; this.timer=null; this.piece=null; this.idx=0; this.startAt=0; this.offset=0; }
  async play(piece,offset=0){
    await this.engine.preload(piece); await this.engine.ctx.resume();
    this.stop(false); this.piece=piece; this.offset=offset;
    this.idx=piece.notes.findIndex(n=>n.start>=offset); if(this.idx<0)this.idx=piece.notes.length;
    this.startAt=this.engine.ctx.currentTime+0.08; this.playing=true;
    this.timer=setInterval(()=>this.tick(),25); this.tick();
    this.onEvent({type:'play',piece});
  }
  position(){ return this.playing?this.offset+(this.engine.ctx.currentTime-this.startAt):this.offset; }
  tick(){ if(!this.playing) return; const horizon=this.position()+0.15;
    while(this.idx<this.piece.notes.length&&this.piece.notes[this.idx].start<horizon){
      const n=this.piece.notes[this.idx++];
      const when=this.startAt+(n.start-this.offset);
      this.engine.noteOn({...n,endAbs:this.startAt+(n.end-this.offset)},Math.max(when,this.engine.ctx.currentTime));
    }
    this.onEvent({type:'tick',position:this.position(),duration:this.piece.duration});
    if(this.position()>this.piece.duration+0.5&&this.idx>=this.piece.notes.length){ this.stop(); this.onEvent({type:'ended',piece:this.piece}); }
  }
  pause(){ if(!this.playing) return; this.offset=this.position(); this.stop(false); this.onEvent({type:'pause',position:this.offset}); }
  stop(notify=true){ this.playing=false; if(this.timer)clearInterval(this.timer); this.timer=null;
    this.engine.stopAll(); if(notify) this.onEvent({type:'stop'}); }
}
if(typeof module!=='undefined') module.exports={PianoEngine,Player,decodePiece,nearestRoot,rootMidi,velocityLayer,SAL_ROOTS,STW_ROOTS};
