'use strict';
/* YouTube hub shell + concert player. Anime episodes are YouTube videos
   (embedded/linked only when a real youtubeId exists); this app never
   pretends to contain the anime. */
const $=s=>document.querySelector(s);
const engine=new PianoEngine({base:''});
let queue=[],queueIdx=-1,current=null,pausedAt=0;
const player=new Player(engine,ev=>{
  if(ev.type==='tick'){ const p=ev.duration?100*ev.position/ev.duration:0;
    $('#progress').style.width=p+'%';
    $('#time').textContent=fmt(ev.position)+' / '+fmt(ev.duration);
    const peak=engine.peakLevel();
    $('#peak').textContent=peak>0.001?('peak '+(20*Math.log10(peak)).toFixed(1)+' dBFS'):''; }
  if(ev.type==='ended'){ if(queueIdx+1<queue.length) playSong(queue[++queueIdx]); else setPlayBtn('Play'); }
});
function fmt(s){ s=Math.max(0,Math.floor(s)); return Math.floor(s/60)+':'+String(s%60).padStart(2,'0'); }
function setPlayBtn(t){ $('#btn-play').textContent=t; }
async function fetchJson(u){ const r=await fetch(u); if(!r.ok) throw new Error(u+' '+r.status); return r.json(); }

async function playSong(id){
  const raw=await fetchJson('songs/'+id+'.json');
  current=decodePiece(raw); pausedAt=0;
  $('#player').hidden=false;
  $('#now-title').textContent=current.title;
  $('#now-meta').textContent=current.composer+' · '+current.badge+' · sheet association pending (quarantined)';
  setPlayBtn('Loading…');
  await player.play(current); setPlayBtn('Pause');
}
$('#btn-play').onclick=async()=>{
  if(!current) return;
  if(player.playing){ player.pause(); pausedAt=player.offset; setPlayBtn('Play'); }
  else { await player.play(current,pausedAt); setPlayBtn('Pause'); }
};
$('#btn-stop').onclick=()=>{ player.stop(); queue=[]; pausedAt=0; setPlayBtn('Play'); };

function renderEpisodes(data){
  $('#episode-list').innerHTML=data.episodes.map(ep=>{
    const watch=ep.youtubeId
      ? `<iframe src="https://www.youtube-nocookie.com/embed/${ep.youtubeId}" title="Episode ${ep.n} on YouTube" allowfullscreen loading="lazy"></iframe>
         <p><a href="https://www.youtube.com/watch?v=${ep.youtubeId}">Watch on YouTube</a></p>`
      : `<p><em>${ep.status==='in-production'?'In production — coming to YouTube.':'Planned for YouTube.'}</em></p>`;
    return `<article class="card"><h3>Ep ${ep.n} · ${ep.title}</h3><p>${ep.glimpse}</p>${watch}</article>`;
  }).join('');
}
function renderConcerts(data,byId){
  $('#concert-list').innerHTML=data.concerts.map(c=>`
    <article class="card"><h3>${c.title}</h3>
    <p>${c.pieces.map(id=>byId[id]?byId[id].title:id).join(' → ')}</p>
    ${c.missing.length?`<p>Still to ingest: ${c.missing.join(', ')} (never padded).</p>`:''}
    <button data-concert="${c.id}">Play concert</button></article>`).join('');
  document.querySelectorAll('[data-concert]').forEach(b=>b.onclick=()=>{
    const c=data.concerts.find(x=>x.id===b.dataset.concert);
    queue=c.pieces.slice(); queueIdx=0; playSong(queue[0]);
  });
}
function renderSongs(songs,filter=''){
  const f=filter.toLowerCase();
  $('#song-list').innerHTML=songs
    .filter(s=>!f||(s.title+' '+s.composer).toLowerCase().includes(f))
    .map(s=>`<div class="song"><div><strong>${s.title}</strong>
      <small>${s.composer} · ${s.notes} notes · ${s.accuracy==='approximate'?'APPROXIMATE transcription':s.accuracy}${s.gate_status==='QUARANTINED'?' · sheet association pending':''}</small></div>
      <button data-song="${s.id}">Play</button></div>`).join('');
  document.querySelectorAll('[data-song]').forEach(b=>b.onclick=()=>{ queue=[b.dataset.song]; queueIdx=0; playSong(b.dataset.song); });
}
(async()=>{
  const [episodes,concerts,manifest]=await Promise.all([
    fetchJson('episodes.json'),fetchJson('concerts.json'),fetchJson('library-manifest.json')]);
  const songs=manifest.songs;
  renderEpisodes(episodes);
  renderConcerts(concerts,Object.fromEntries(songs.map(s=>[s.id,s])));
  renderSongs(songs);
  $('#search').oninput=e=>renderSongs(songs,e.target.value);
})().catch(e=>{ document.querySelector('main').insertAdjacentHTML('beforeend',
  '<p role="alert">Failed to load: '+e.message+'</p>'); });
