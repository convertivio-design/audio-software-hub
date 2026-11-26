import {tempoRate, projectDuration, crossfadeGains, clamp, canMatchBpm, makeTempoEnvelope} from './audio-dsp.mjs';
import {chooseStartingPassage, overlappingPassage, clipOverlap, envelopeAt, beatAnchorInEdit, rulerTickSeconds, clipEdgeThreshold, clipDragMode} from './arrangement.mjs';
import {estimateKeyAndTune} from './key-analysis.mjs';
import {auditionWindow,nextCue} from './audition.mjs';
import {makeAuditionBuffer} from './audition-audio.mjs';
const slots = { a: null, b: null };
const uploadGeneration = { a: 0, b: 0 };
const intakeGeneration = { a: 0, b: 0 };
const activeAnalysisWorkers = {a:null,b:null};
let playbackGeneration = 0;
let previewGeneration = 0;
const eqValues = { a: {bass:0, mid:0, treble:0}, b: {bass:0, mid:0, treble:0} };
const trackVolumes = { a:0.7, b:0.7 };
const masterEqValues = { bass:0, mid:0, treble:0 };
let masterVolume = 0.8;
const activeTrackGains = { a:null, b:null };
const activeCrossGains = {a:null,b:null};
const channelState = {a:{mute:false,solo:false},b:{mute:false,solo:false}};
let crossfader = .5;
let bassOwner = 'both';
let passageBars = 16;
const history = [];
const future = [];
const variations = [];
let activeVariation = -1;
let arrangementDrag = null;
let anchorTarget = null;
const lastSourceHandle = {a:0,b:0};
let autoAligned = false;
let transport = {state:'stopped',position:0,startedAt:0,duration:0};
let prepared = {a:null,b:null};
const activeWorkers = {a:null,b:null};
let activeMasterFilters = {};
let activeMasterGain = null;
let activeMeterAnalyser = null;
let exporting = false;
let quickCues={a:null,b:null}, quickPrevious=[], quickPending=false, quickRequest=0;
const bandConfig = { bass: ['lowshelf', 180], mid: ['peaking', 1000], treble: ['highshelf', 5000] };
const activeFilters = { a: {}, b: {} };
const edits = { a: {start:0, end:0, position:0, fadeIn:0, fadeOut:0}, b: {start:0, end:0, position:0, fadeIn:0, fadeOut:0} };
let previewState = null;
let waveDrag = null;
const audioContext = new (window.AudioContext || window.webkitAudioContext)();
let playing = [];
let toastTimer;
let seeking=false;

function toast(message) {
  const el = document.querySelector('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3000);
}
function setBusy(id, busy) {
  const card = document.querySelector('[data-track="'+id+'"]');
  card.querySelector('.track-state').textContent = busy ? 'Analyzing…' : slots[id] ? 'Analyzed' : '';
  card.classList.toggle('busy', busy);
}
function analyzeBpmAsync(buffer,id){
  return new Promise((resolve,reject)=>{
    const worker=new Worker('./analysis-worker.mjs',{type:'module'});
    activeAnalysisWorkers[id]={worker,reject};
    worker.onerror=event=>{worker.terminate();activeAnalysisWorkers[id]=null;reject(new Error('BPM analysis failed: '+event.message));};
    worker.onmessage=event=>{worker.terminate();activeAnalysisWorkers[id]=null;event.data.error?reject(new Error(event.data.error)):resolve(event.data);};
    const {samples,sampleRate}=makeTempoEnvelope(buffer);
    worker.postMessage({samples:samples.buffer,sampleRate},[samples.buffer]);
  });
}
async function decodeFile(file,id,request) {
  if(file.size>300*1024*1024)throw new Error('This audio file is too large. Choose a file under 300 MB.');
  const bytes=await file.arrayBuffer();
  if(request!==intakeGeneration[id])throw new Error('Analysis superseded');
  let buffer;
  try{buffer=await audioContext.decodeAudioData(bytes);}
  catch{throw new Error('This audio file could not be decoded. Try another format.');}
  if(!buffer.length||!buffer.duration)throw new Error('This audio file contains no playable audio.');
  if(request!==intakeGeneration[id])throw new Error('Analysis superseded');
  if(buffer.length*buffer.numberOfChannels*4>224*1024*1024)throw new Error('This track is too long for Blend. Try a shorter file.');
  return buffer;
}
async function finishTrackAnalysis(track,id,request){
  // Give the decoded selection a chance to paint and become playable first.
  await new Promise(resolve=>setTimeout(resolve,0));
  if(request!==uploadGeneration[id])return;
  try{
    Object.assign(track,estimateKeyAndTune(track.buffer));
    const beat=await analyzeBpmAsync(track.buffer,id);
    if(request!==uploadGeneration[id])return;
    if(!track.manualBpm){track.bpm=beat.bpm;track.bpmConfidence=beat.confidence;track.bpmConfirmed=false;}
    if(!track.manualBeat)track.firstBeat=beat.firstBeat;
    if(!track.manualBarStart&&track.bpm)track.barStart=beatAnchorInEdit(track,edits[id]);
    const untouched=Object.keys(track.initialEdit).every(key=>edits[id][key]===track.initialEdit[key]);
    if(untouched&&!track.used&&!track.manualBeat&&transport.state==='stopped')initWaveEditor(id);
    setStats(id,track);updateReadiness();
  }catch(error){
    if(request!==uploadGeneration[id])return;
    console.error(error);
    setStats(id,track);
    if(!track.bpm)toast('Tempo analysis failed. You can enter BPM manually.');
    updateReadiness();
  }
}
function setStats(id,track){
  const card=document.querySelector('[data-track="'+id+'"]');
  card.querySelector('.file-name').textContent=track.file.name;
  card.querySelector('.file-name').title=track.file.name;
  card.querySelector('.file-hint').textContent=formatTime(track.buffer.duration)+' · '+(track.file.type.split('/')[1]||'audio').toUpperCase();
  card.querySelector('.key-value').textContent=track.key;
  card.querySelector('.bpm-input').value=track.bpm||'';
  card.querySelector('.beat-input').value=track.firstBeat.toFixed(2);
  card.querySelector('.beat-input').max=track.buffer.duration.toFixed(2);
  card.querySelector('.bpm-input').title=track.bpmConfirmed?'BPM confirmed by you.':track.bpmConfidence<.7?'BPM estimate is uncertain. Preview the track, then confirm or correct it.':'Estimated BPM. Preview the track, then confirm or correct it.';
  card.querySelector('.tune-value').textContent=(track.tune>0?'+':'')+track.tune+'¢';
  card.querySelector('.tune-value').title='Estimated pitch offset only. Audio is not automatically retuned.';
  card.querySelector('.bpm-note').textContent=track.bpmConfirmed?(track.manualBpm?'Manual BPM':'Confirmed by you'):track.bpm?(track.bpmConfidence<.7?'Uncertain estimate · listen and confirm':'Estimate · listen and confirm'):'No tempo found · enter BPM';
  card.querySelector('.track-state').textContent=track.bpm?(track.bpmConfirmed?'BPM confirmed':'Check BPM'):'Set BPM';card.classList.remove('busy');
  card.querySelector('.bpm-confirm').disabled=!track.bpm||track.bpmConfirmed;
  refreshBpmSteps(id);
}
function refreshBpmSteps(id){const card=document.querySelector('[data-track="'+id+'"]'),bpm=slots[id]?.bpm||0;card.querySelector('.bpm-half').disabled=!(bpm/2>=40);card.querySelector('.bpm-double').disabled=!(bpm*2<=220&&bpm>0);}
function formatTime(seconds){seconds=Math.max(0,seconds||0);const m=Math.floor(seconds/60),s=Math.floor(seconds%60);return m+':'+String(s).padStart(2,'0');}
function detailedTime(seconds){const value=Math.abs(seconds);return (seconds<0?'−':'')+formatTime(value)+(value%1).toFixed(1).slice(1);}
function barSeconds(id='a'){const bpm=slots[id]?.bpm||slots.a?.bpm||120;return 240/bpm;}
function passageSeconds(){return passageBars*barSeconds('a');}
function passageBounds(){
  if(!slots.a||!slots.b)return null;
  return overlappingPassage(edits,getPlaybackPlan().rates,passageSeconds());
}
function suggestedWindow(track,bars=16){
  return chooseStartingPassage(track.buffer,track.bpm,track.firstBeat,bars);
}
function waveRow(id){return document.querySelector('[data-wave="'+id+'"]');}
function setPositionControl(id,position){
  const row=waveRow(id),slider=row.querySelector('.position-range');
  const span=Math.ceil(slots[id]?.buffer.duration||30);
  slider.min=Math.min(-span,Math.floor(position));
  slider.max=Math.max(span,Math.ceil(position));
  slider.value=position;
  row.querySelector('.position-value').textContent=position.toFixed(2)+'s';
}
function renderWave(id){
  const track=slots[id], row=waveRow(id), canvas=row.querySelector('.wave-canvas'), ctx=canvas.getContext('2d');
  const w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight),dpr=Math.min(2,window.devicePixelRatio||1);
  const pixelWidth=Math.max(1,Math.round(w*dpr)),pixelHeight=Math.max(1,Math.round(h*dpr));
  if(canvas.width!==pixelWidth)canvas.width=pixelWidth;
  if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
  ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);ctx.fillStyle='#050505';ctx.fillRect(0,0,w,h);
  canvas.classList.toggle('is-empty',!track);
  canvas.setAttribute('role',track?'group':'button');
  canvas.setAttribute('aria-label',track?(id==='a'?'Track 1':'Track 2')+' source waveform. Drag white handles to trim, or drag the selection to another part of the track. Arrow keys move the end; Shift and arrow keys move the start.':'Choose a track to view its waveform');
  if(!track){
    const label='Choose a track to view waveform';
    ctx.font='13px system-ui, sans-serif';ctx.textBaseline='middle';
    const textWidth=ctx.measureText(label).width,boxWidth=Math.min(w-24,textWidth+48),boxHeight=36,boxX=(w-boxWidth)/2,boxY=(h-boxHeight)/2;
    ctx.fillStyle='#0b0b0b';ctx.fillRect(boxX,boxY,boxWidth,boxHeight);
    ctx.strokeStyle='#383838';ctx.lineWidth=1;ctx.strokeRect(boxX+.5,boxY+.5,boxWidth-1,boxHeight-1);
    ctx.textAlign='left';ctx.fillStyle='#999';ctx.fillText('+',boxX+13,h/2);
    ctx.fillStyle='#bdbdbd';ctx.fillText(label,boxX+31,h/2);return;
  }
  const channels=Array.from({length:track.buffer.numberOfChannels},(_,c)=>track.buffer.getChannelData(c)),duration=track.buffer.duration,start=edits[id].start,end=edits[id].end;
  if(!duration||!channels[0]?.length)return;
  const peaks=new Float32Array(Math.ceil(w));let maxPeak=0;
  for(let x=0;x<peaks.length;x++){
    const from=Math.floor(x/peaks.length*channels[0].length),to=Math.max(from+1,Math.min(channels[0].length,Math.floor((x+1)/peaks.length*channels[0].length)));
    const stride=Math.max(1,Math.ceil((to-from)/120));let peak=0;
    for(let i=from;i<to;i+=stride)for(const channel of channels)peak=Math.max(peak,Math.abs(channel[i]));
    peaks[x]=peak;if(peak>maxPeak)maxPeak=peak;
  }
  ctx.strokeStyle='#fff';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(0,h/2+.5);ctx.lineTo(w,h/2+.5);ctx.strokeStyle='#333';ctx.stroke();
  if(maxPeak<0.00001){ctx.fillStyle='#999';ctx.font='11px sans-serif';ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText('No audible waveform detected',w/2,h/2);}
  else{
    ctx.strokeStyle='#fff';
    for(let x=0;x<peaks.length;x++){
      const amp=Math.max(1,peaks[x]/maxPeak*(h*.43)),time=(x+.5)/peaks.length*duration;
      ctx.globalAlpha=(time>=start&&time<=end)?0.95:0.34;
      ctx.beginPath();ctx.moveTo(x+.5,h/2-amp);ctx.lineTo(x+.5,h/2+amp);ctx.stroke();
    }
  }
  ctx.globalAlpha=1;
  for(const edge of [start,end]){
    const x=Math.max(4,Math.min(w-4,edge/duration*w));ctx.fillStyle='#fff';
    ctx.fillRect(x-3,3,6,h-6);ctx.fillRect(x-6,3,12,2);ctx.fillRect(x-6,h-5,12,2);
  }
  const meta=row.querySelector('.trim-label');meta.textContent=formatTime(start)+' — '+formatTime(end);
  row.querySelector('.wave-name').textContent=(id==='a'?'Track 1':'Track 2')+' · '+track.file.name;
  row.querySelectorAll('.wave-play,.wave-stop,.wave-delete,.position-range,.select-passage').forEach(el=>el.disabled=false);
  row.querySelector('.select-full').disabled=start<=.01&&end>=duration-.01;
}
function timelineRange(){
  const rates=getPlaybackPlan().rates;
  const active=['a','b'].filter(id=>slots[id]);
  const min=Math.min(0,...active.map(id=>edits[id].position));
  const max=Math.max(passageSeconds(),...active.map(id=>edits[id].position+(edits[id].end-edits[id].start)/(rates[id]||1)))+barSeconds('a')*1.2;
  return {min,max,span:Math.max(1,max-min)};
}
function renderArrangement(){
  const range=timelineRange(),rates=getPlaybackPlan().rates,bar=barSeconds('a');
  const ruler=document.querySelector('#arrangement-ruler');
  ruler.replaceChildren();
  const tick=rulerTickSeconds(range.span,ruler.clientWidth,bar);
  for(let index=Math.ceil(range.min/tick);index*tick<=range.max;index++){
    const time=index*tick;
    const marker=document.createElement('span');marker.style.left=((time-range.min)/range.span*100)+'%';marker.textContent=time<0?'−'+formatTime(-time):formatTime(time);ruler.append(marker);
  }
  for(const id of ['a','b']){
    const row=document.querySelector('[data-arrangement="'+id+'"]'),canvas=row.querySelector('canvas'),ctx=canvas.getContext('2d');
    const w=Math.max(1,canvas.clientWidth),h=Math.max(1,canvas.clientHeight),dpr=Math.min(2,window.devicePixelRatio||1);
    if(canvas.width!==Math.round(w*dpr))canvas.width=Math.round(w*dpr);
    if(canvas.height!==Math.round(h*dpr))canvas.height=Math.round(h*dpr);
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);ctx.fillStyle='#111719';ctx.fillRect(0,0,w,h);
    const track=slots[id],edit=edits[id],rate=rates[id]||1;
    row.querySelector('.arrangement-name').textContent=track?track.file.name:(id==='a'?'First track':'Second track');
    row.classList.toggle('is-empty',!track);
    row.querySelectorAll('button').forEach(button=>button.disabled=!track);
    canvas.tabIndex=track?0:-1;
    if(track){row.querySelector('.previous-phrase').disabled=edit.start<=.01;row.querySelector('.next-phrase').disabled=edit.end>=track.buffer.duration-.01;}
    row.querySelector('.source-label').textContent=track?(edit.start<=.01&&edit.end>=track.buffer.duration-.01?'Full track ':'Source ')+formatTime(edit.start)+'–'+formatTime(edit.end):'Choose a track';
    row.querySelector('.placement-label').textContent=track?'Mix '+detailedTime(edit.position):'—';
    for(let t=Math.ceil(range.min/bar)*bar;t<=range.max;t+=bar){
      const x=(t-range.min)/range.span*w;ctx.strokeStyle=(Math.round(t/bar)%4===0)?'#394c50':'#263235';ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(x+.5,0);ctx.lineTo(x+.5,h);ctx.stroke();
    }
    if(!track)continue;
    const startX=(edit.position-range.min)/range.span*w,endX=(edit.position+(edit.end-edit.start)/rate-range.min)/range.span*w;
    ctx.fillStyle=id==='a'?'#165b60':'#76501e';ctx.fillRect(startX,4,Math.max(2,endX-startX),h-8);
    const channels=Array.from({length:track.buffer.numberOfChannels},(_,c)=>track.buffer.getChannelData(c)),sampleRate=track.buffer.sampleRate,color=id==='a'?'#79e3d8':'#ffca82';
    ctx.strokeStyle=color;ctx.lineWidth=1;ctx.beginPath();
    for(let x=Math.max(0,Math.floor(startX));x<Math.min(w,Math.ceil(endX));x++){
      const time=range.min+(x+.5)/w*range.span,sourceTime=edit.start+(time-edit.position)*rate;
      const from=Math.max(0,Math.floor(sourceTime*sampleRate)),to=Math.min(channels[0].length,Math.floor((sourceTime+range.span/w*rate)*sampleRate));
      let peak=0;for(let i=from;i<to;i+=Math.max(1,Math.ceil((to-from)/60)))for(const channel of channels)peak=Math.max(peak,Math.abs(channel[i]));
      const amplitude=Math.max(1,Math.min(1,peak)*h*.42);ctx.moveTo(x+.5,h/2-amplitude);ctx.lineTo(x+.5,h/2+amplitude);
    }
    ctx.stroke();
    if(edit.fadeIn||edit.fadeOut){
      ctx.strokeStyle='#ffffffb5';ctx.lineWidth=2;ctx.beginPath();
      for(let x=Math.max(0,Math.floor(startX));x<=Math.min(w,Math.ceil(endX));x+=3){
        const time=range.min+x/w*range.span,gain=clipEnvelopeAt(time,edit,(edit.end-edit.start)/rate),y=h-6-gain*13;
        if(x===Math.max(0,Math.floor(startX)))ctx.moveTo(x,y);else ctx.lineTo(x,y);
      }
      ctx.stroke();
    }
    ctx.fillStyle=color;ctx.fillRect(startX,4,3,h-8);ctx.fillRect(endX-3,4,3,h-8);
    const fadeInX=(edit.position+Math.min(edit.fadeIn*bar,(edit.end-edit.start)/rate)-range.min)/range.span*w;
    const fadeOutX=(edit.position+Math.max(0,(edit.end-edit.start)/rate-edit.fadeOut*bar)-range.min)/range.span*w;
    ctx.fillStyle='#fff';ctx.fillRect(fadeInX-4,15,8,8);ctx.fillRect(fadeOutX-4,15,8,8);
    ctx.font='9px sans-serif';ctx.textBaseline='top';ctx.fillText('IN',fadeInX+5,14);ctx.fillText('OUT',fadeOutX-27,14);
    const anchor=track.barStart??edit.start,anchorX=(edit.position+(anchor-edit.start)/rate-range.min)/range.span*w;
    if(anchorX>=0&&anchorX<=w){ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(anchorX,0);ctx.lineTo(anchorX,12);ctx.stroke();ctx.fillStyle='#fff';ctx.beginPath();ctx.moveTo(anchorX-4,0);ctx.lineTo(anchorX+4,0);ctx.lineTo(anchorX,7);ctx.fill();}
  }
  const bounds=passageBounds();
  for(const overlay of document.querySelectorAll('.arrangement-overlap')){
    overlay.style.display=bounds?'block':'none';
    if(bounds){overlay.style.left=((bounds.start-range.min)/range.span*100)+'%';overlay.style.width=((bounds.end-bounds.start)/range.span*100)+'%';}
  }
  document.querySelector('#passage-readout').textContent=bounds?'Audition '+formatTime(bounds.start)+'–'+formatTime(bounds.end):'Choose overlapping passages';
  document.querySelector('#arrangement-status').textContent=anchorTarget?'Click Track '+(anchorTarget==='a'?'1':'2')+' where a bar begins':slots.a&&slots.b?'Ready to mix':slots.a||slots.b?'Add one more track':'Add two tracks to start';
  document.querySelector('#play-passage').disabled=!bounds||transport.state==='loading';
  document.querySelector('#align-bars').disabled=!canMatchBpm(slots.a,slots.b);
  updatePlayhead(range);
}
function updatePlayhead(range=timelineRange()){
  const percent=(currentPosition()-range.min)/range.span*100;
  for(const line of document.querySelectorAll('.arrangement-playhead')){line.style.left=percent+'%';line.style.opacity=slots.a||slots.b?String(percent>=0&&percent<=100?1:0):'0';}
}
function setPreviewButtons(){for(const id of ['a','b']){const active=previewState?.id===id&&!previewState.paused;waveRow(id).querySelector('.wave-play').textContent=active?'Pause preview':'Preview clip';document.querySelector('[data-track="'+id+'"] .quick-preview').textContent=active?'Pause':'Preview';}}
function makeEqChain(source,id,context=audioContext,output=context.destination,register=true,settings=null){
  const eq=settings?.eq[id]||eqValues[id],volume=settings?.volumes[id]??trackVolumes[id],enabled=settings?.enabled[id]??channelEnable(id),fadePosition=settings?.crossfader??crossfader;
  const filters={};let previous=source;
  for(const band of ['bass','mid','treble']){
    const [type,frequency]=bandConfig[band],filter=context.createBiquadFilter();
    filter.type=type;filter.frequency.value=frequency;if(band==='mid')filter.Q.value=.8;
    filter.gain.value=eq[band];previous.connect(filter);previous=filter;filters[band]=filter;
  }
  const bassFilter=context.createBiquadFilter();bassFilter.type='lowshelf';bassFilter.frequency.value=160;
  bassFilter.gain.value=0;
  previous.connect(bassFilter);previous=bassFilter;
  const volumeGain=context.createGain(),fadeGain=context.createGain(),crossGain=context.createGain();
  volumeGain.gain.value=volume*enabled;fadeGain.gain.value=1;crossGain.gain.value=crossfadeGains(fadePosition)[id==='a'?0:1];
  previous.connect(volumeGain);volumeGain.connect(fadeGain);fadeGain.connect(crossGain);crossGain.connect(output);
  if(context===audioContext&&register){activeFilters[id]=filters;activeTrackGains[id]=volumeGain;activeCrossGains[id]=crossGain;}
  return {filters,bassFilter,volumeGain,fadeGain,crossGain};
}
function scheduleBassReduction(param,id,owner,editSnapshot,info,windowStart,windowEnd,when,loop=false){
  const overlap=clipOverlap(editSnapshot,{a:info.a.duration,b:info.b.duration});
  const reduce=owner!=='both'&&owner!==id&&overlap;
  param.cancelScheduledValues(0);
  if(!reduce){param.setValueAtTime(0,when);return;}
  if(loop){param.setValueAtTime(windowStart>=overlap.start-.01&&windowEnd<=overlap.end+.01?-9:0,when);return;}
  const transition=Math.min(.03,(overlap.end-overlap.start)/3);
  param.setValueAtTime(windowStart>=overlap.start&&windowStart<overlap.end?-9:0,when);
  if(overlap.start>windowStart&&overlap.start<windowEnd){
    const start=when+overlap.start-windowStart;
    param.setValueAtTime(0,start);param.linearRampToValueAtTime(-9,start+transition);
  }
  if(overlap.end>windowStart&&overlap.end<windowEnd){
    const end=when+overlap.end-windowStart;
    param.setValueAtTime(-9,end-transition);param.linearRampToValueAtTime(0,end);
  }
}
function makeMasterChain(context=audioContext,destination=context.destination,settings=null){
  const eq=settings?.masterEq||masterEqValues,volume=settings?.masterVolume??masterVolume;
  const input=context.createGain();let previous=input;const filters={};
  for(const band of ['bass','mid','treble']){
    const [type,frequency]=bandConfig[band],filter=context.createBiquadFilter();
    filter.type=type;filter.frequency.value=frequency;if(band==='mid')filter.Q.value=.8;
    filter.gain.value=eq[band];previous.connect(filter);previous=filter;filters[band]=filter;
  }
  const gain=context.createGain();gain.gain.value=volume;previous.connect(gain);
  const compressor=context.createDynamicsCompressor();
  compressor.threshold.value=-3;compressor.knee.value=5;compressor.ratio.value=8;compressor.attack.value=.003;compressor.release.value=.16;
  const analyser=context.createAnalyser();analyser.fftSize=1024;
  gain.connect(compressor);compressor.connect(analyser);analyser.connect(destination);
  if(context===audioContext){activeMasterFilters=filters;activeMasterGain=gain;activeMeterAnalyser=analyser;}
  return input;
}
function clipEnvelopeAt(time,edit,duration){
  return envelopeAt(time,edit,duration,edit.barSeconds||barSeconds('a'));
}
function scheduleClipEnvelope(param,when,from,to,edit,duration){
  const start=edit.position,end=start+duration;
  const fadeIn=Math.max(.018,(edit.fadeIn||0)*(edit.barSeconds||barSeconds('a')));
  const fadeOut=Math.max(.018,(edit.fadeOut||0)*(edit.barSeconds||barSeconds('a')));
  const crossing=(fadeIn*end+fadeOut*start)/(fadeIn+fadeOut);
  const stops=[to,start+fadeIn,end-fadeOut,crossing].filter(t=>t>from+.0001&&t<=to).sort((a,b)=>a-b);
  param.cancelScheduledValues(0);param.setValueAtTime(clipEnvelopeAt(from,edit,duration),when);
  for(const time of stops)param.linearRampToValueAtTime(clipEnvelopeAt(time,edit,duration),when+time-from);
}
function fadeStop(item,duration=.025){
  if(!item?.source)return;
  const now=audioContext.currentTime,param=item.fadeGain?.gain;
  if(param){
    if(typeof param.cancelAndHoldAtTime==='function')param.cancelAndHoldAtTime(now);
    else{const value=param.value;param.cancelScheduledValues(now);param.setValueAtTime(value,now);}
    param.linearRampToValueAtTime(0,now+duration);
  }
  try{item.source.stop(now+duration+.003);}catch{}
}
function stopPreview(){
  previewGeneration++;
  if(transport.state!=='playing')clearPreviewGraph();
  if(previewState?.source)fadeStop(previewState,.02);
  if(previewState?.output){const output=previewState.output;setTimeout(()=>output.disconnect(),50);}
  previewState=null;setPreviewButtons();
}
function clearPreviewGraph(){
  activeFilters.a={};activeFilters.b={};
  activeTrackGains.a=null;activeTrackGains.b=null;
  activeCrossGains.a=null;activeCrossGains.b=null;
  activeMasterFilters={};activeMasterGain=null;activeMeterAnalyser=null;
}
async function togglePreview(id){
  if(!slots[id])return;
  slots[id].used=true;
  if(slots.a&&slots.b&&(!slots.a.bpm||!slots.b.bpm))document.querySelector('#match-bpm').checked=false;
  if(transport.state==='playing')pauseMashup();
  else if(transport.state==='loading')stopMashup();
  if(previewState?.id===id&&!previewState.paused){
    const state=previewState,now=audioContext.currentTime;
    state.elapsed=Math.min(state.duration,state.elapsed+Math.max(0,now-state.startedAt));
    state.paused=true;fadeStop(state,.02);if(state.output){const output=state.output;setTimeout(()=>output.disconnect(),50);state.output=null;}clearPreviewGraph();state.source=null;state.fadeGain=null;setPreviewButtons();return;
  }
  if(previewState&&previewState.id!==id)stopPreview();
  const request=++previewGeneration;
  try{await audioContext.resume();}catch(error){if(request===previewGeneration)toast(error.message||'Audio preview could not start.');return;}
  if(request!==previewGeneration)return;
  const edit=edits[id],rate=getPlaybackPlan().rates[id]||1;
  let info;
  try{info=await prepareTrack(id,rate,slots[id],{...edit});}catch(error){if(request===previewGeneration)toast(error.message||'Track preview unavailable.');return;}
  if(request!==previewGeneration)return;
  const elapsed=previewState?.id===id?previewState.elapsed:0,remaining=info.duration-elapsed;
  if(remaining<=.03){previewState={id,elapsed:0,paused:true,source:null,fadeGain:null};setPreviewButtons();return;}
  const source=audioContext.createBufferSource();source.buffer=info.buffer;
  const audition=snapshotSettings();audition.enabled[id]=1;audition.crossfader=id==='a'?0:1;audition.bassOwner='both';
  const masterInput=makeMasterChain(audioContext,audioContext.destination,audition);
  const chain=makeEqChain(source,id,audioContext,masterInput,true,audition);
  activeCrossGains[id]=null;
  const startAt=audioContext.currentTime+.015; scheduleClipEnvelope(chain.fadeGain.gain,startAt,edit.position+elapsed,edit.position+info.duration,edit,info.duration);
  const state={id,source,fadeGain:chain.fadeGain,output:chain.crossGain,elapsed,duration:info.duration,startedAt:startAt,paused:false};previewState=state;
  source.onended=()=>{if(previewState===state&&!state.paused){stopPreview();}};
  source.start(startAt,info.sourceStart+elapsed,remaining);setPreviewButtons();
}
function initWaveEditor(id){
  const track=slots[id];
  edits[id]={start:0,end:track.buffer.duration,position:0,fadeIn:0,fadeOut:0};track.barStart=track.firstBeat||0;track.manualBarStart=false;
  for(const edge of ['in','out']){const control=document.querySelector('#fade-'+edge+'-'+id);control.value=0;control.nextElementSibling.textContent='0 bars';}
  updateFadeSummary();
  setPositionControl(id,0);renderWave(id);renderArrangement();
}
async function upload(id,file){
  if(!file)return;
  const intake=++intakeGeneration[id],card=document.querySelector('[data-track="'+id+'"]');
  card.dataset.loading='true';
  card.querySelector('.track-state').textContent=slots[id]?'Reading replacement…':'Reading track…';
  let buffer;
  try{buffer=await decodeFile(file,id,intake);}
  catch(error){
    if(intake!==intakeGeneration[id])return;
    delete card.dataset.loading;
    if(slots[id]){setStats(id,slots[id]);toast('Replacement not loaded. Your current track is safe. '+error.message);}
    else{card.classList.add('has-error');card.querySelector('.track-state').textContent='Could not read';card.querySelector('.file-hint').textContent=error.message;toast(error.message);}
    updateReadiness();return;
  }
  if(intake!==intakeGeneration[id])return;
  delete card.dataset.loading;
  resetChannelFlags(id);resetQuick();
  const request=++uploadGeneration[id];autoAligned=false;history.length=0;future.length=0;variations.length=0;activeVariation=-1;renderVariations();updateHistoryButtons();
  if(activeAnalysisWorkers[id]){activeAnalysisWorkers[id].worker.terminate();activeAnalysisWorkers[id].reject(new Error('Analysis superseded'));activeAnalysisWorkers[id]=null;}
  invalidatePrepared(id);stopMashup();setBusy(id,true);card.classList.remove('show-controls','loaded','has-error');card.querySelector('.track-more').textContent='Tone controls';card.querySelector('.track-more').setAttribute('aria-expanded','false');card.querySelector('.file-name').textContent=file.name;card.querySelector('.bpm-input').value='';card.querySelector('.beat-input').value='';card.querySelectorAll('.key-value,.tune-value').forEach(el=>el.textContent='—');
    const track={file,buffer,bpm:0,bpmConfirmed:false,firstBeat:0,bpmConfidence:0,key:'Analyzing…',root:null,mode:null,confidence:0,tune:0,used:false};
    slots[id]=track;initWaveEditor(id);track.initialEdit={...edits[id]};
    card.classList.add('loaded');card.querySelector('.file-hint').textContent=formatTime(buffer.duration)+' · Ready to preview';
    card.querySelector('.track-state').textContent='Analyzing…';
    updateReadiness();finishTrackAnalysis(track,id,request);

}
document.querySelectorAll('.wave-row').forEach(row=>{
  const id=row.dataset.wave,canvas=row.querySelector('.wave-canvas');
  canvas.addEventListener('click',event=>{
    if(!slots[id]){document.querySelector('#file-'+id).click();return;}
    if(performance.now()-lastSourceHandle[id]<350)return;
    const track=slots[id],edit=edits[id],length=edit.end-edit.start;
    const rect=canvas.getBoundingClientRect(),clicked=clamp((event.clientX-rect.left)/rect.width,0,1)*track.buffer.duration;
    const bar=barSeconds(id),beat=track.firstBeat||0;
    const desired=clamp(clicked-length/2,0,Math.max(0,track.buffer.duration-length));
    const snapped=beat+Math.round((desired-beat)/bar)*bar;
    const start=clamp(snapped,0,Math.max(0,track.buffer.duration-length));
    if(Math.abs(start-edit.start)<.01)return;
    const anchorOffset=(track.barStart??edit.start)-edit.start;
    remember();edit.start=start;edit.end=start+length;track.barStart=clamp(start+anchorOffset,start,edit.end);commitWaveEdit(id);
  });
  canvas.addEventListener('keydown',event=>{
    if(!slots[id]&&(event.key==='Enter'||event.key===' ')){event.preventDefault();document.querySelector('#file-'+id).click();}
  });
  canvas.addEventListener('pointerdown',event=>{
    if(!slots[id])return;
    const rect=canvas.getBoundingClientRect(),x=event.clientX-rect.left-canvas.clientLeft,w=canvas.clientWidth,duration=slots[id].buffer.duration,edit=edits[id];
    const handlePixels=event.pointerType==='touch'?24:18;
    const startX=edit.start/duration*w,endX=edit.end/duration*w,nearStart=Math.abs(x-startX)<=handlePixels,nearEnd=Math.abs(x-endX)<=handlePixels;
    const time=clamp(x/w,0,1)*duration;
    if(!nearStart&&!nearEnd&&(time<edit.start||time>edit.end))return;
    lastSourceHandle[id]=performance.now();
    remember();
    event.preventDefault();canvas.setPointerCapture(event.pointerId);
    waveDrag={id,edge:nearStart||nearEnd?(nearStart&&(!nearEnd||Math.abs(x-startX)<=Math.abs(x-endX))?'start':'end'):'move',originTime:time,originStart:edit.start,originEnd:edit.end,originBarStart:slots[id].barStart,anchorOffset:(slots[id].barStart??edit.start)-edit.start};
    if(waveDrag.edge!=='move')updateWaveEdge(id,time);
  });
  canvas.addEventListener('pointermove',event=>{
    const rect=canvas.getBoundingClientRect(),x=event.clientX-rect.left-canvas.clientLeft,w=canvas.clientWidth;
    if(waveDrag?.id===id&&slots[id])updateWaveEdge(id,Math.max(0,Math.min(1,x/w))*slots[id].buffer.duration);
    else if(slots[id]){const edit=edits[id],duration=slots[id].buffer.duration,time=clamp(x/w,0,1)*duration;canvas.style.cursor=Math.min(Math.abs(x-edit.start/duration*w),Math.abs(x-edit.end/duration*w))<=18?'ew-resize':time>=edit.start&&time<=edit.end?'grab':'crosshair';}
  });
  canvas.addEventListener('pointerup',()=>{if(waveDrag?.id===id){lastSourceHandle[id]=performance.now();waveDrag=null;commitWaveEdit(id);}});
  canvas.addEventListener('pointercancel',()=>{if(waveDrag?.id===id){edits[id].start=waveDrag.originStart;edits[id].end=waveDrag.originEnd;slots[id].barStart=waveDrag.originBarStart;lastSourceHandle[id]=performance.now();waveDrag=null;history.pop();updateHistoryButtons();renderWave(id);renderArrangement();}});
  canvas.addEventListener('keydown',event=>{
    if(!slots[id]||!['ArrowLeft','ArrowRight'].includes(event.key))return;
    event.preventDefault();remember();const edge=event.shiftKey?'start':'end',step=Math.max(.1,slots[id].buffer.duration/100),direction=event.key==='ArrowLeft'?-1:1;
    waveDrag={id,edge};updateWaveEdge(id,edits[id][edge]+direction*step);waveDrag=null;commitWaveEdit(id);
  });
  row.querySelector('.wave-play').addEventListener('click',()=>togglePreview(id));
  row.querySelector('.select-passage').addEventListener('click',()=>{
    if(!slots[id])return;
    const window=suggestedWindow(slots[id],passageBars);remember();
    edits[id].start=window.start;edits[id].end=window.end;slots[id].barStart=window.anchor;slots[id].manualBarStart=false;
    commitWaveEdit(id);renderWave(id);
  });
  row.querySelector('.select-full').addEventListener('click',()=>{
    if(!slots[id])return;
    remember();edits[id].start=0;edits[id].end=slots[id].buffer.duration;slots[id].barStart=slots[id].firstBeat||0;slots[id].manualBarStart=false;
    commitWaveEdit(id);renderWave(id);
  });
  row.querySelector('.wave-stop').addEventListener('click',()=>{if(previewState?.id===id)stopPreview();});
  row.querySelector('.wave-delete').addEventListener('click',()=>{
    deleteTrack(id);
    const card=document.querySelector('[data-track="'+id+'"]');card.classList.remove('show-controls');
    card.querySelector('.track-more').textContent='Tone controls';card.querySelector('.track-more').setAttribute('aria-expanded','false');
  });
  row.querySelector('.position-range').addEventListener('input',event=>{edits[id].position=Number(event.target.value);if(id==='b')autoAligned=false;row.querySelector('.position-value').textContent=edits[id].position.toFixed(2)+'s';});
  row.querySelector('.position-range').addEventListener('change',()=>{restartAtCurrentPosition();updateReadiness();});
});
function updateWaveEdge(id,time){const edit=edits[id],minGap=Math.min(.25,slots[id].buffer.duration*.1);if(waveDrag?.edge==='start')edit.start=Math.max(0,Math.min(time,edit.end-minGap));else if(waveDrag?.edge==='end')edit.end=Math.min(slots[id].buffer.duration,Math.max(time,edit.start+minGap));else if(waveDrag?.edge==='move'){const length=waveDrag.originEnd-waveDrag.originStart,start=clamp(waveDrag.originStart+time-waveDrag.originTime,0,Math.max(0,slots[id].buffer.duration-length));edit.start=start;edit.end=start+length;slots[id].barStart=clamp(start+waveDrag.anchorOffset,start,edit.end);}if(previewState?.id===id)stopPreview();renderWave(id);}
function commitWaveEdit(id,{restart=true}={}){if(previewState?.id===id)stopPreview();if(slots[id])slots[id].barStart=!slots[id].manualBarStart&&slots[id].bpm?beatAnchorInEdit(slots[id],edits[id]):clamp(slots[id].barStart??edits[id].start,edits[id].start,edits[id].end);invalidatePrepared(id);if(autoAligned)applyBeatAlignment();if(restart)restartAtCurrentPosition();updateReadiness();}
function deleteTrack(id){resetQuick();intakeGeneration[id]++;delete document.querySelector(`[data-track=${id}]`).dataset.loading;resetChannelFlags(id);uploadGeneration[id]++;autoAligned=false;history.length=0;future.length=0;variations.length=0;activeVariation=-1;renderVariations();updateHistoryButtons();if(activeAnalysisWorkers[id]){activeAnalysisWorkers[id].worker.terminate();activeAnalysisWorkers[id].reject(new Error('Analysis superseded'));activeAnalysisWorkers[id]=null;}invalidatePrepared(id);stopMashup();slots[id]=null;const card=document.querySelector('[data-track="'+id+'"]'),row=waveRow(id);card.querySelector('.file-name').textContent=id==='a'?'Choose first track':'Choose second track';card.querySelector('.file-hint').textContent='Drop audio here';card.querySelectorAll('.key-value,.tune-value').forEach(el=>el.textContent='—');card.querySelector('.bpm-input').value='';card.querySelector('.beat-input').value='';card.querySelector('.track-state').textContent='';card.classList.remove('busy','loaded','has-error','show-controls');card.querySelector('.track-more').textContent='Tone controls';card.querySelector('.track-more').setAttribute('aria-expanded','false');const fileInput=card.querySelector('#file-'+id);fileInput.value='';row.querySelectorAll('.wave-play,.wave-stop,.wave-delete,.position-range,.select-passage,.select-full').forEach(el=>el.disabled=true);row.querySelector('.wave-name').textContent=id==='a'?'Track 1':'Track 2';row.querySelector('.position-range').value='0';row.querySelector('.position-value').textContent='0:00';row.querySelector('.trim-label').textContent='0:00 — 0:00';edits[id]={start:0,end:0,position:0,fadeIn:0,fadeOut:0};renderWave(id);updateReadiness();}
renderWave('a');renderWave('b');renderArrangement();
const redrawWaves=()=>{renderWave('a');renderWave('b');renderArrangement();};
if('ResizeObserver' in window){const waveResizeObserver=new ResizeObserver(redrawWaves);document.querySelectorAll('.wave-canvas').forEach(canvas=>waveResizeObserver.observe(canvas));}
else window.addEventListener('resize',redrawWaves);
if('ResizeObserver' in window){const arrangementResizeObserver=new ResizeObserver(renderArrangement);document.querySelectorAll('.arrangement-canvas').forEach(canvas=>arrangementResizeObserver.observe(canvas));}
function snapBar(time,event){if(event.altKey)return time;const bar=barSeconds('a'),nearest=Math.round(time/bar)*bar;return Math.abs(time-nearest)<bar*.14?nearest:time;}
function shiftPhrase(id,direction){
  if(!slots[id])return;
  const edit=edits[id],length=edit.end-edit.start,delta=direction*passageBars*barSeconds(id);
  const start=clamp(edit.start+delta,0,Math.max(0,slots[id].buffer.duration-length));
  if(Math.abs(start-edit.start)<.01)return;
  const anchorOffset=(slots[id].barStart??edit.start)-edit.start;
  remember();edit.end=start+length;edit.start=start;slots[id].barStart=clamp(start+anchorOffset,start,edit.end);
  commitWaveEdit(id);
}
function alignBarStarts(){
  if(!slots.a||!slots.b)return;
  remember();autoAligned=false;
  const rates=getPlaybackPlan().rates;
  const aTime=edits.a.position+((slots.a.barStart??edits.a.start)-edits.a.start)/(rates.a||1);
  const bOffset=((slots.b.barStart??edits.b.start)-edits.b.start)/(rates.b||1);
  edits.b.position=aTime-bOffset;
  setPositionControl('b',edits.b.position);
  restartAtCurrentPosition();updateReadiness();
}
document.querySelectorAll('.arrangement-row').forEach(row=>{
  const id=row.dataset.arrangement,canvas=row.querySelector('canvas');
  row.querySelector('.previous-phrase').addEventListener('click',()=>shiftPhrase(id,-1));
  row.querySelector('.next-phrase').addEventListener('click',()=>shiftPhrase(id,1));
  row.querySelector('.set-anchor').addEventListener('click',()=>{
    anchorTarget=anchorTarget===id?null:id;
    document.querySelectorAll('.set-anchor').forEach(button=>button.setAttribute('aria-pressed',String(button===row.querySelector('.set-anchor')&&anchorTarget===id)));
    renderArrangement();
  });
  canvas.addEventListener('pointerdown',event=>{
    if(!slots[id])return;
    const rect=canvas.getBoundingClientRect(),range=timelineRange(),time=range.min+(event.clientX-rect.left)/rect.width*range.span;
    const edit=edits[id],rate=getPlaybackPlan().rates[id]||1,clipEnd=edit.position+(edit.end-edit.start)/rate;
    if(anchorTarget===id){
      if(time>=edit.position&&time<=clipEnd){remember();slots[id].used=true;slots[id].barStart=clamp(edit.start+(time-edit.position)*rate,edit.start,edit.end);slots[id].manualBarStart=true;renderArrangement();}
      anchorTarget=null;row.querySelector('.set-anchor').setAttribute('aria-pressed','false');renderArrangement();return;
    }
    if(time<edit.position-.05||time>clipEnd+.05)return;
    const edgeThreshold=clipEdgeThreshold(clipEnd-edit.position,range.span,rect.width,event.pointerType);
    const fadeInTime=edit.position+Math.min(edit.fadeIn*barSeconds('a'),clipEnd-edit.position);
    const fadeOutTime=clipEnd-Math.min(edit.fadeOut*barSeconds('a'),clipEnd-edit.position);
    const topHandle=event.clientY-rect.top>=8&&event.clientY-rect.top<=34;
    const mode=clipDragMode(time,edit.position,clipEnd,fadeInTime,fadeOutTime,edgeThreshold,topHandle);
    arrangementDrag={id,mode,startX:event.clientX,startTime:time,span:range.span,original:{...edit},changed:false};canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove',event=>{
    if(arrangementDrag?.id!==id){
      if(slots[id]){
        const rect=canvas.getBoundingClientRect(),range=timelineRange(),time=range.min+(event.clientX-rect.left)/rect.width*range.span,edit=edits[id],rate=getPlaybackPlan().rates[id]||1,clipEnd=edit.position+(edit.end-edit.start)/rate,threshold=range.span/rect.width*12;
        canvas.style.cursor=Math.abs(time-edit.position)<threshold||Math.abs(time-clipEnd)<threshold?'ew-resize':time>edit.position&&time<clipEnd?'grab':'default';
      }
      return;
    }
    const drag=arrangementDrag,delta=(event.clientX-drag.startX)/canvas.clientWidth*drag.span;
    if(!drag.changed&&Math.abs(event.clientX-drag.startX)<3)return;
    if(!drag.changed){remember();drag.changed=true;}
    const edit=edits[id],source=drag.original,rate=getPlaybackPlan().rates[id]||1;
    if(drag.mode==='move')edit.position=snapBar(source.position+delta,event);
    else if(drag.mode==='fadeIn'||drag.mode==='fadeOut'){
      const direction=drag.mode==='fadeIn'?1:-1;
      edit[drag.mode]=clamp(Math.round(source[drag.mode]+direction*delta/barSeconds('a')),0,8);
      const control=document.querySelector('#fade-'+(drag.mode==='fadeIn'?'in':'out')+'-'+id);
      control.value=edit[drag.mode];control.nextElementSibling.textContent=edit[drag.mode]+' bars';updateFadeSummary();
    }
    else if(drag.mode==='start'){
      const next=snapBar(source.position+delta,event),limited=clamp(next,source.position-source.start/rate,source.position+(source.end-source.start)/rate-.1);
      edit.start=source.start+(limited-source.position)*rate;edit.position=limited;
    }else{
      const next=snapBar(source.position+(source.end-source.start)/rate+delta,event);
      edit.end=clamp(source.start+(next-source.position)*rate,source.start+.1,slots[id].buffer.duration);
    }
    renderArrangement();
  });
  const finishDrag=()=>{
    if(arrangementDrag?.id!==id)return;
    const drag=arrangementDrag;arrangementDrag=null;
    if(!drag.changed){
      const duration=projectDuration(edits,getPlaybackPlan().rates),seek=clamp(drag.startTime,0,duration);
      if(transport.state==='playing')playMashup(seek);
      else{transport.position=seek;transport.duration=duration;transport.state='paused';updateTransportUi();}
      return;
    }
    if(drag.mode==='move'||drag.mode==='start'||drag.mode==='end')autoAligned=false;
    setPositionControl(id,edits[id].position);
    if(drag.mode==='start'||drag.mode==='end')commitWaveEdit(id);else{restartAtCurrentPosition();updateReadiness();}
  };
  canvas.addEventListener('pointerup',finishDrag);
  canvas.addEventListener('pointercancel',()=>{
    if(arrangementDrag?.id!==id)return;
    if(arrangementDrag.changed){Object.assign(edits[id],arrangementDrag.original);for(const edge of ['in','out']){const control=document.querySelector('#fade-'+edge+'-'+id);control.value=edits[id][edge==='in'?'fadeIn':'fadeOut'];control.nextElementSibling.textContent=control.value+' bars';}updateFadeSummary();history.pop();updateHistoryButtons();renderArrangement();}
    arrangementDrag=null;
  });
  canvas.addEventListener('keydown',event=>{
    if(slots[id]&&anchorTarget===id&&['Enter',' '].includes(event.key)){
      event.preventDefault();remember();
      const rate=getPlaybackPlan().rates[id]||1,edit=edits[id];
      slots[id].used=true;slots[id].barStart=clamp(edit.start+(currentPosition()-edit.position)*rate,edit.start,edit.end);slots[id].manualBarStart=true;
      anchorTarget=null;row.querySelector('.set-anchor').setAttribute('aria-pressed','false');renderArrangement();return;
    }
    if(!slots[id]||!['ArrowLeft','ArrowRight'].includes(event.key))return;
    event.preventDefault();remember();edits[id].position+=event.key==='ArrowRight'?barSeconds('a'):-barSeconds('a');
    setPositionControl(id,edits[id].position);
    restartAtCurrentPosition();updateReadiness();
  });
});
document.querySelector('#align-bars').addEventListener('click',alignBarStarts);
document.querySelector('#phrase-bars').addEventListener('change',event=>{
  if(passageBars===Number(event.target.value))return;
  remember();
  passageBars=Number(event.target.value);
  document.querySelectorAll('.select-passage').forEach(button=>button.textContent='Select '+passageBars+' bars');
  restartAtCurrentPosition();updateReadiness();
});
document.querySelector('#play-passage').addEventListener('click',()=>{
  const bounds=passageBounds();if(!bounds){toast('Choose overlapping passages first.');return;}
  document.querySelector('#loop-start').value=bounds.start.toFixed(2);document.querySelector('#loop-end').value=bounds.end.toFixed(2);
  document.querySelector('#loop-toggle').checked=true;playMashup(bounds.start);
});
document.querySelector('#bass-owner').addEventListener('change',event=>{
  bassOwner=event.target.value;restartAtCurrentPosition();updateReadiness();
});
document.querySelectorAll('.mix-choices input').forEach(control=>{
  control.addEventListener('input',()=>{const id=control.id.slice(-1),edge=control.id.includes('fade-in')?'fadeIn':'fadeOut';edits[id][edge]=Number(control.value);control.nextElementSibling.textContent=control.value+' bars';updateFadeSummary();});
  control.addEventListener('change',()=>{restartAtCurrentPosition();updateReadiness();});
});
document.querySelector('#undo-edit').addEventListener('click',undo);
document.querySelector('#redo-edit').addEventListener('click',redo);
document.querySelector('#save-variation').addEventListener('click',()=>{
  if(!slots.a||!slots.b)return;
  variations.push(captureState());activeVariation=variations.length-1;renderVariations();
});
window.addEventListener('keydown',event=>{
  if(!(event.metaKey||event.ctrlKey)||event.key.toLowerCase()!=='z')return;
  if(event.target instanceof HTMLElement&&(event.target.isContentEditable||['INPUT','TEXTAREA'].includes(event.target.tagName)))return;
  event.preventDefault();event.shiftKey?redo():undo();
});
document.querySelectorAll('.eq-control input,#crossfader,#bass-owner,.mix-choices input,#match-bpm,.position-range').forEach(control=>{
  control.addEventListener('pointerdown',()=>remember());
  control.addEventListener('keydown',event=>{if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown',' '].includes(event.key))remember();});
});
document.querySelectorAll('.track').forEach(card=>{
  const id=card.dataset.track, input=card.querySelector('#file-'+card.dataset.track);
  const number=id==='a'?1:2;
  card.querySelector('.remove-track').setAttribute('aria-label','Remove track '+number);
  card.querySelector('.bpm-input').setAttribute('aria-label','Track '+number+' BPM');
  card.querySelector('.beat-input').setAttribute('aria-label','Track '+number+' first beat in seconds');
  card.querySelector('.remove-track').addEventListener('click',()=>deleteTrack(id));
  card.querySelector('.quick-preview').addEventListener('click',()=>togglePreview(id));
  card.querySelector('.track-more').addEventListener('click',event=>{
    const open=card.classList.toggle('show-controls');event.target.setAttribute('aria-expanded',String(open));event.target.textContent=open?'Hide tone controls':'Tone controls';
  });
  input.addEventListener('change',()=>{const file=input.files[0];input.value='';upload(id,file);});
  const zone=card.querySelector('.upload-zone');
  for(const [className,factor] of [['bpm-half',.5],['bpm-double',2]])card.querySelector('.'+className).addEventListener('click',()=>{
    if(!slots[id])return;
    const field=card.querySelector('.bpm-input');field.value=(slots[id].bpm*factor).toFixed(1);field.dispatchEvent(new Event('change'));
  });
  zone.addEventListener('dragover',e=>{e.preventDefault();zone.classList.add('dragging');});
  zone.addEventListener('dragleave',()=>zone.classList.remove('dragging'));
  zone.addEventListener('drop',e=>{e.preventDefault();zone.classList.remove('dragging');upload(id,e.dataTransfer.files[0]);});
  card.querySelector('.bpm-input').addEventListener('change',event=>{if(!slots[id])return;const bpm=Number(event.target.value);if(!(bpm>=40&&bpm<=220)){event.target.value=slots[id].bpm||'';toast('BPM must be between 40 and 220.');return;}remember();slots[id].bpm=bpm;slots[id].bpmConfirmed=true;slots[id].manualBpm=true;if(!slots[id].manualBarStart)slots[id].barStart=beatAnchorInEdit(slots[id],edits[id]);setStats(id,slots[id]);stopPreview();invalidatePrepared('b');if(autoAligned)applyBeatAlignment();restartAtCurrentPosition();updateReadiness();});
  card.querySelector('.bpm-confirm').addEventListener('click',()=>{if(!slots[id]?.bpm)return;remember();slots[id].bpmConfirmed=true;setStats(id,slots[id]);updateReadiness();});
  card.querySelector('.beat-input').addEventListener('change',event=>{if(!slots[id])return;const beat=Number(event.target.value);if(!(beat>=0&&beat<=slots[id].buffer.duration)){event.target.value=slots[id].firstBeat.toFixed(2);toast('First beat must be inside the track.');return;}remember();slots[id].firstBeat=beat;slots[id].manualBeat=true;slots[id].manualBarStart=false;if(slots[id].bpm)slots[id].barStart=beatAnchorInEdit(slots[id],edits[id]);else slots[id].barStart=clamp(beat,edits[id].start,edits[id].end);if(autoAligned){applyBeatAlignment();restartAtCurrentPosition();updateReadiness();}else renderArrangement();});
  for(const type of ['mute','solo'])card.querySelector('.'+type+'-button').addEventListener('click',event=>{remember();channelState[id][type]=!channelState[id][type];event.target.setAttribute('aria-pressed',String(channelState[id][type]));updateChannelGains();});
  card.querySelector('.reset-button').addEventListener('click',()=>{remember();for(const control of card.querySelectorAll('.eq-control input')){control.value=control.dataset.band==='volume'?'70':'0';control.dispatchEvent(new Event('input',{bubbles:true}));}for(const type of ['mute','solo']){channelState[id][type]=false;card.querySelector('.'+type+'-button').setAttribute('aria-pressed','false');}updateChannelGains();});
  card.querySelectorAll('.eq-control input').forEach(control=>{
    const band=control.dataset.band,dial=control.closest('.eq-control').querySelector('.dial'),value=control.closest('.eq-control').querySelector('.eq-value');
    const refresh=()=>{
      const amount=Number(control.value),now=audioContext.currentTime;
      if(band==='volume'){
        trackVolumes[id]=amount/100;
        updateChannelGains();
        value.textContent=amount+'%';
      }else{
        eqValues[id][band]=amount;
        if(activeFilters[id][band])activeFilters[id][band].gain.setTargetAtTime(amount,now,.025);
        value.textContent=(amount>0?'+':'')+amount+' dB';
      }
      const min=Number(control.min),max=Number(control.max);
      control.setAttribute('aria-valuetext',value.textContent);
      dial.style.setProperty('--angle',((amount-min)/(max-min)*270-135)+'deg');
    };
    control.addEventListener('input',refresh);
    dial.addEventListener('dblclick',event=>{event.preventDefault();control.value=control.dataset.default??(band==='volume'?'70':'0');control.dispatchEvent(new Event('input',{bubbles:true}));});
    refresh();
  });
});
document.addEventListener('dragover',event=>{
  if(event.dataTransfer?.types?.includes('Files'))event.preventDefault();
});
document.addEventListener('drop',event=>{
  if(event.target.closest('.upload-zone'))return;
  const file=event.dataTransfer?.files?.[0];
  if(!file)return;
  event.preventDefault();
  const id=!slots.a?'a':!slots.b?'b':null;
  if(id)upload(id,file);
  else toast('Drop on Track 1 or Track 2 to replace it.');
});

document.querySelectorAll('[data-master-band]').forEach(control=>{
  const band=control.dataset.masterBand,dial=control.closest('.eq-control').querySelector('.dial'),value=control.closest('.eq-control').querySelector('.eq-value');
  const refresh=()=>{
    const amount=Number(control.value),now=audioContext.currentTime;
    if(band==='volume'){
      masterVolume=amount/100;
      if(activeMasterGain)activeMasterGain.gain.setTargetAtTime(masterVolume,now,.025);
      value.textContent=amount+'%';
    }else{
      masterEqValues[band]=amount;
      if(activeMasterFilters[band])activeMasterFilters[band].gain.setTargetAtTime(amount,now,.025);
      value.textContent=(amount>0?'+':'')+amount+' dB';
    }
    const min=Number(control.min),max=Number(control.max);
    control.setAttribute('aria-valuetext',value.textContent);
    dial.style.setProperty('--angle',((amount-min)/(max-min)*270-135)+'deg');
  };
  control.addEventListener('input',refresh);
  dial.addEventListener('dblclick',event=>{event.preventDefault();control.value=control.dataset.default??(band==='volume'?'80':'0');control.dispatchEvent(new Event('input',{bubbles:true}));});
  refresh();
});
function resetChannelFlags(id){
  for(const type of ['mute','solo']){channelState[id][type]=false;document.querySelector('[data-track="'+id+'"] .'+type+'-button').setAttribute('aria-pressed','false');}
}
function channelEnable(id){return !channelState[id].mute && (!channelState.a.solo&&!channelState.b.solo||channelState[id].solo)?1:0;}
function updateChannelGains(){const now=audioContext.currentTime;for(const id of ['a','b']){if(activeTrackGains[id])activeTrackGains[id].gain.setTargetAtTime(trackVolumes[id]*(previewState?.id===id&&transport.state!=='playing'?1:channelEnable(id)),now,.025);}}
function snapshotSettings(){return {eq:{a:{...eqValues.a},b:{...eqValues.b}},volumes:{...trackVolumes},enabled:{a:channelEnable('a'),b:channelEnable('b')},masterEq:{...masterEqValues},masterVolume,crossfader,bassOwner};}
function captureState(){return {edits:{a:{...edits.a},b:{...edits.b}},tracks:{a:slots.a?{bpm:slots.a.bpm,bpmConfirmed:!!slots.a.bpmConfirmed,firstBeat:slots.a.firstBeat,barStart:slots.a.barStart,manualBpm:!!slots.a.manualBpm,manualBeat:!!slots.a.manualBeat,manualBarStart:!!slots.a.manualBarStart}:null,b:slots.b?{bpm:slots.b.bpm,bpmConfirmed:!!slots.b.bpmConfirmed,firstBeat:slots.b.firstBeat,barStart:slots.b.barStart,manualBpm:!!slots.b.manualBpm,manualBeat:!!slots.b.manualBeat,manualBarStart:!!slots.b.manualBarStart}:null},phraseBars:passageBars,quickCues:{...quickCues},autoAligned,bassOwner,crossfader,matchBpm:document.querySelector('#match-bpm').checked,eq:{a:{...eqValues.a},b:{...eqValues.b}},volumes:{...trackVolumes},channel:{a:{...channelState.a},b:{...channelState.b}},masterEq:{...masterEqValues},masterVolume};}
function updateHistoryButtons(){document.querySelector('#undo-edit').disabled=!history.length;document.querySelector('#redo-edit').disabled=!future.length;}
function updateFadeSummary(){const count=['a','b'].reduce((sum,id)=>sum+Number(edits[id].fadeIn>0)+Number(edits[id].fadeOut>0),0);document.querySelector('.fade-details summary').textContent=count?'Entrances and exits · '+count+' set':'Entrances and exits';}
function remember(){history.push(captureState());if(history.length>60)history.shift();future.length=0;activeVariation=-1;renderVariations();updateHistoryButtons();}
function renderVariations(){
  const list=document.querySelector('#variations');list.replaceChildren();
  variations.forEach((take,index)=>{
    const chip=document.createElement('span');chip.className='variation-chip';
    const button=document.createElement('button');button.type='button';button.textContent='Take '+(index+1);button.setAttribute('aria-pressed',String(index===activeVariation));
    button.addEventListener('click',()=>{
      if(index===activeVariation)return;
      remember();restoreState(take,{restart:false});activeVariation=index;renderVariations();
      playQuick();
    });
    const remove=document.createElement('button');remove.type='button';remove.className='remove-take';remove.textContent='×';remove.setAttribute('aria-label','Remove Take '+(index+1));
    remove.addEventListener('click',()=>{variations.splice(index,1);if(activeVariation===index)activeVariation=-1;else if(activeVariation>index)activeVariation--;renderVariations();});
    chip.append(button,remove);list.append(chip);
  });
}
function restoreState(state,{restart=true}={}){
  stopPreview();
  for(const id of ['a','b']){
    Object.assign(edits[id],state.edits[id]);if(slots[id]&&state.tracks[id])Object.assign(slots[id],state.tracks[id]);
    const card=document.querySelector('[data-track="'+id+'"]');
    if(slots[id])setStats(id,slots[id]);
    for(const [band,amount] of Object.entries({...state.eq[id],volume:Math.round(state.volumes[id]*100)})){
      const control=card.querySelector('[data-band="'+band+'"]');control.value=amount;control.dispatchEvent(new Event('input'));
    }
    for(const type of ['mute','solo']){channelState[id][type]=state.channel[id][type];card.querySelector('.'+type+'-button').setAttribute('aria-pressed',String(channelState[id][type]));}
    setPositionControl(id,edits[id].position);
    for(const edge of ['in','out']){const control=document.querySelector('#fade-'+edge+'-'+id);control.value=edits[id][edge==='in'?'fadeIn':'fadeOut'];control.nextElementSibling.textContent=control.value+' bars';}
    renderWave(id);invalidatePrepared(id);
  }
  quickCues={...state.quickCues};quickPrevious=[];
  passageBars=state.phraseBars;document.querySelector('#phrase-bars').value=passageBars;
  document.querySelectorAll('.select-passage').forEach(button=>button.textContent='Select '+passageBars+' bars');
  updateFadeSummary();
  bassOwner=state.bassOwner;document.querySelector('#bass-owner').value=bassOwner;
  crossfader=state.crossfader;document.querySelector('#crossfader').value=Math.round(crossfader*100);document.querySelector('#crossfader').dispatchEvent(new Event('input'));
  document.querySelector('#match-bpm').checked=state.matchBpm;
  for(const [band,amount] of Object.entries({...state.masterEq,volume:Math.round(state.masterVolume*100)})){
    const control=document.querySelector('[data-master-band="'+band+'"]');control.value=amount;control.dispatchEvent(new Event('input'));
  }
  updateChannelGains();autoAligned=!!state.autoAligned;if(restart)restartAtCurrentPosition();updateReadiness();
}
function undo(){if(!history.length)return;future.push(captureState());restoreState(history.pop());activeVariation=-1;renderVariations();updateHistoryButtons();}
function redo(){if(!future.length)return;history.push(captureState());restoreState(future.pop());activeVariation=-1;renderVariations();updateHistoryButtons();}
function getPlaybackPlan(){
  const a=slots.a,b=slots.b,enabled=document.querySelector('#match-bpm').checked;
  if(!enabled||!canMatchBpm(a,b))return {target:null,rates:{a:1,b:1}};
  const target=a.bpm;
  const rate=tempoRate(b.bpm,target);
  return rate>=.85&&rate<=1.15?{target,rates:{a:1,b:rate}}:{target:null,rates:{a:1,b:1}};
}
function updateReadiness(){
  const ready=!!(slots.a&&slots.b),button=document.querySelector('#make-button'),exportButton=document.querySelector('#export-button');
  const matchToggle=document.querySelector('#match-bpm'),matchedBpm=document.querySelector('#matched-bpm');
  const loaded=Number(!!slots.a)+Number(!!slots.b);
  const workspace=document.querySelector('.workspace');
  workspace.classList.toggle('is-empty',!loaded);
  workspace.classList.toggle('is-ready',ready);
  document.querySelector('.finish-panel').hidden=!ready;
  document.querySelector('.advanced-mix').hidden=!loaded;
  document.querySelector('.edit-playground').hidden=!loaded;
  document.querySelector('#phrase-bars').disabled=!loaded;
  document.querySelector('#loop-toggle').disabled=!passageBounds();
  for(const id of ['a','b']){
    const card=document.querySelector('[data-track="'+id+'"]');
    card.querySelector('.browse').textContent=slots[id]?'Replace':card.classList.contains('has-error')?'Retry':'Browse';
    card.querySelector('.solo-button').disabled=!ready;
  }
  const hasBpm=ready&&canMatchBpm(slots.a,slots.b);
  if(!hasBpm)matchToggle.checked=false;
  if(hasBpm&&matchToggle.checked){
    const stretchRate=slots.a.bpm/slots.b.bpm;
    if(stretchRate<.85||stretchRate>1.15){matchToggle.checked=false;toast('Tempo gap exceeds the current matching range. Playing at original tempos.');}
  }
  const plan=getPlaybackPlan(),duration=ready?projectDuration(edits,plan.rates):0;
  const playable=ready&&duration>.001;
  button.disabled=!playable;exportButton.disabled=!playable||exporting;
  document.querySelector('#save-variation').disabled=!ready;
  document.querySelector('#align-beats').disabled=!hasBpm;
  document.querySelector('#seek-range').disabled=!playable;
  document.querySelector('#bass-owner').disabled=!ready;
  document.querySelectorAll('.mix-choices input').forEach(input=>input.disabled=!ready);
  if(ready){document.querySelector('#seek-range').max=duration.toFixed(2);}
  if(ready){const startInput=document.querySelector('#loop-start'),endInput=document.querySelector('#loop-end');startInput.max=duration.toFixed(2);endInput.max=duration.toFixed(2);if(Number(endInput.value)>duration)endInput.value=duration.toFixed(2);}
  matchToggle.disabled=!hasBpm;
  matchedBpm.textContent=hasBpm?(matchToggle.checked?slots.a.bpm.toFixed(1)+' BPM':'Off'):'BPM —';
  if(!ready){
    const loaded=Number(!!slots.a)+Number(!!slots.b);
    document.querySelector('#match-title').textContent=loaded?'Add one more track':'Add two tracks to begin';
    document.querySelector('#match-caption').textContent='';
    updateTransportUi();
    document.querySelector('#export-length').textContent='—';
    renderArrangement();
    return;
  }
  const a=slots.a,b=slots.b;
  const keyText='Estimated keys: '+a.key+' / '+b.key;
  const ratio=hasBpm?a.bpm/b.bpm:1,unsupported=ratio<.85||ratio>1.15;
  const tempoChange=(plan.rates.b-1)*100;
  const playbackText=unsupported&&!plan.target?'Tempo gap exceeds the current ±15% range':plan.target?'Track 2 tempo '+(tempoChange>=0?'+':'')+tempoChange.toFixed(1)+'% to '+plan.target.toFixed(1)+' BPM':'Playing at original tempos';
  document.querySelector('#match-title').textContent=!playable?'Move a clip onto the timeline':unsupported?'Check the tempo pairing':'Ready to audition';
  document.querySelector('#match-caption').textContent=keyText+' · '+playbackText+'. Check by ear.';
  updateTransportUi();
  const exportScope=document.querySelector('#export-scope').value;
  const range=exportScope==='passage'?passageBounds():duration>.001?{start:0,end:duration}:null;
  document.querySelector('#export-length').textContent=range?formatTime(range.end-range.start):'No overlap';
  exportButton.disabled=exportButton.disabled||!range;
  renderArrangement();
}
function invalidatePrepared(id){
  prepared[id]=null;
  if(activeWorkers[id]){activeWorkers[id].worker.terminate();activeWorkers[id].reject(new Error('Audio preparation was superseded'));activeWorkers[id]=null;}
}
function assertMemoryBudget(tracks,editSnapshot,plan,exportingNow=false,renderDuration=null,loop=null){
  const sourceBytes=['a','b'].reduce((sum,id)=>sum+tracks[id].buffer.length*tracks[id].buffer.numberOfChannels*4,0);
  const stretchBytes=['a','b'].reduce((sum,id)=>sum+(Math.abs(plan.rates[id]-1)>1e-4?(editSnapshot[id].end-editSnapshot[id].start)*tracks[id].buffer.sampleRate*tracks[id].buffer.numberOfChannels*12:0),0);
  const renderBytes=exportingNow?(renderDuration??projectDuration(editSnapshot,plan.rates))*44100*12:0;
  const loopBytes=loop?(loop.end-loop.start)*audioContext.sampleRate*2*4*2:0;
  if(sourceBytes+stretchBytes+renderBytes+loopBytes>750*1024*1024)throw new Error('This mix may exceed browser memory. Trim the tracks or disable Match BPM.');
}
async function prepareTrack(id,rate,track=slots[id],edit={...edits[id]},dedicated=false){
  if(Math.abs(rate-1)<1e-4)return {buffer:track.buffer,sourceStart:edit.start,duration:edit.end-edit.start};
  if(rate<.85||rate>1.15)throw new Error('Tempo difference exceeds the reliable ±15% stretch range. Disable Match BPM or choose a closer track.');
  const key=[uploadGeneration[id],edit.start,edit.end,rate.toFixed(6)].join(':');
  if(!dedicated&&prepared[id]?.key===key)return prepared[id].promise;
  if(!dedicated)invalidatePrepared(id);
  const promise=new Promise((resolve,reject)=>{
    const worker=new Worker('./stretch-worker.mjs',{type:'module'});
    if(!dedicated)activeWorkers[id]={worker,reject};
    const fail=error=>{
      worker.terminate();
      if(activeWorkers[id]?.worker===worker)activeWorkers[id]=null;
      reject(error);
    };
    worker.onerror=event=>fail(new Error('Tempo processor failed: '+event.message));
    worker.onmessage=event=>{
      if(event.data.type==='error'){fail(new Error(event.data.message));return;}
      if(event.data.type==='result'){
        try{
          const samples=event.data.channels.map(x=>new Float32Array(x));
          const buffer=audioContext.createBuffer(samples.length,samples[0].length,track.buffer.sampleRate);
          samples.forEach((x,c)=>buffer.copyToChannel(x,c));
          worker.terminate();if(activeWorkers[id]?.worker===worker)activeWorkers[id]=null;
          resolve({buffer,sourceStart:0,duration:buffer.duration});
        }catch(error){fail(error);}
      }
    };
    try{
      const start=Math.floor(edit.start*track.buffer.sampleRate),end=Math.ceil(edit.end*track.buffer.sampleRate);
      const channels=Array.from({length:track.buffer.numberOfChannels},(_,c)=>track.buffer.getChannelData(c).slice(start,end).buffer);
      worker.postMessage({channels,rate},channels);
    }catch(error){fail(error);}
  });
  if(!dedicated)prepared[id]={key,promise};
  promise.catch(()=>{if(prepared[id]?.promise===promise)prepared[id]=null;});
  return promise;
}
function currentPosition(){
  if(transport.state!=='playing')return transport.position;
  const elapsed=Math.max(0,audioContext.currentTime-transport.startedAt);
  if(transport.loop){const {start,end}=transport.loop,first=end-transport.position;return elapsed<first?transport.position+elapsed:start+(elapsed-first)%(end-start);}
  return Math.min(transport.duration,transport.position+elapsed);
}
function haltAudio(){
  quickRequest++;quickPending=false;
  playbackGeneration++;
  const now=audioContext.currentTime;
  if(transport.root){const root=transport.root;root.gain.cancelScheduledValues(now);root.gain.setValueAtTime(root.gain.value,now);root.gain.linearRampToValueAtTime(0,now+.018);setTimeout(()=>root.disconnect(),50);}
  for(const item of playing)try{item.source.stop(now+.022);}catch{}
  playing=[];
  activeFilters.a={};activeFilters.b={};activeTrackGains.a=null;activeTrackGains.b=null;
  activeCrossGains.a=null;activeCrossGains.b=null;activeMasterFilters={};activeMasterGain=null;activeMeterAnalyser=null;
  if(transport.timer){clearInterval(transport.timer);transport.timer=null;}
}
function updateTransportUi(){
  const duration=slots.a&&slots.b?projectDuration(edits,getPlaybackPlan().rates):0;
  const state=transport.state,loading=state==='loading',playingNow=state==='playing';
  const button=document.querySelector('#make-button');
  button.disabled=duration<=.001||loading||(playingNow&&!transport.quick);
  button.setAttribute('aria-busy',String(loading));
  document.querySelector('#pause-button').disabled=!playingNow;
  document.querySelector('#stop-button').disabled=state==='stopped';
  document.querySelector('#button-label').textContent=loading?'Preparing…':playingNow&&!transport.quick?'Playing':state==='paused'&&!transport.quick?'Resume':'Play full mix';
  document.querySelector('#play-passage').disabled=!passageBounds()||loading;
  const seek=document.querySelector('#seek-range');
  seek.disabled=duration<=.001||loading||!!transport.quick;
  seek.max=duration.toFixed(2);
  if(!seeking)seek.value=clamp(currentPosition(),0,duration);
  const displayedPosition=seeking?Number(seek.value):currentPosition();
  seek.setAttribute('aria-valuetext',formatTime(displayedPosition)+' of '+formatTime(duration));
  document.querySelector('#time-readout').textContent=formatTime(displayedPosition)+' / '+formatTime(duration);
  updatePlayhead();
  updateQuickUi();
}
function stopMashup(){
  seeking=false;
  haltAudio();for(const id of ['a','b'])if(activeWorkers[id])invalidatePrepared(id);stopPreview();transport={state:'stopped',position:0,startedAt:0,duration:0};updateTransportUi();
}
function pauseMashup(){
  if(transport.state!=='playing')return;
  const position=currentPosition(),{duration,loop,quick}=transport;haltAudio();transport={state:'paused',position,startedAt:0,duration,loop,quick};updateTransportUi();
}
function loopBounds(duration){
  if(!document.querySelector('#loop-toggle').checked)return null;
  const start=Number(document.querySelector('#loop-start').value),end=Math.min(Number(document.querySelector('#loop-end').value),duration);
  if(!(start>=0&&end>start&&end<=duration&&end-start<=240))throw new Error('Loop must be within the mix and at most 240 seconds long.');
  return {start,end};
}
function quickWindow(cues=quickCues){
  if(!slots.a||!slots.b)return null;
  const tempo=getPlaybackPlan();
  return {...auditionWindow(slots,tempo,cues),...tempo};
}
function updateQuickUi(){
  const window=quickWindow(),ready=window?.duration>.1;
  const active=transport.quick&&transport.state==='playing';
  document.querySelector('#quick-tools').hidden=!ready;
  const play=document.querySelector('#quick-play');play.disabled=!ready||quickPending||transport.state==='loading';
  play.textContent=quickPending?'Preparing…':active?'Pause passage':'Play passage';
  document.querySelector('#quick-stop').disabled=!(quickPending||transport.quick&&transport.state!=='stopped');
  document.querySelector('#quick-next').disabled=!ready||quickPending;
  document.querySelector('#quick-prev').disabled=!quickPrevious.length||quickPending;
  document.querySelector('#quick-export').disabled=!ready||exporting||quickPending;
  const cues=document.querySelector('#quick-cues');cues.hidden=!ready;
  const status=document.querySelector('#quick-status');
  const text=!ready?'Add two playable tracks. Your audio stays in this browser.':(window.target?'Matched to '+window.target.toFixed(1)+' BPM':'Original tempos')+' · '+window.duration.toFixed(1)+' s'+(active?' · Looping':'');
  if(status.textContent!==text)status.textContent=text;
  if(ready){const label=['a','b'].map((id,i)=>`0${i+1} from ${window.edits[id].start.toFixed(2)} s`).join('  /  ');if(cues.textContent!==label)cues.textContent=label;}
}
async function prepareQuick(window,tracks,dedicated=false){
  const frames=Math.max(1,Math.floor(window.duration*audioContext.sampleRate));
  assertMemoryBudget(tracks,window.edits,window,false,null,{start:0,end:frames/audioContext.sampleRate});
  return Promise.all(['a','b'].map(async id=>{
    const info=await prepareTrack(id,window.rates[id],tracks[id],window.edits[id],dedicated);
    return makeAuditionBuffer(audioContext,info,frames);
  }));
}
function routeQuick(context,destination,buffers,settings,when,offset,loop){
  const input=makeMasterChain(context,destination,settings);
  return buffers.map((buffer,i)=>{
    const id=i?'b':'a',source=context.createBufferSource();
    source.buffer=buffer;source.loop=loop;
    const chain=makeEqChain(source,id,context,input,loop,settings);
    if(settings.bassOwner!=='both'&&settings.bassOwner!==id)chain.bassFilter.gain.value=-9;
    source.start(when,offset);return {source};
  });
}
async function playQuick(cues=quickCues,{commit=null,resume=false}={}){
  const window=quickWindow(cues);if(!(window?.duration>.1))return;
  const tracks={...slots},request=++quickRequest;
  quickPending=true;updateQuickUi();
  try{
    await audioContext.resume();if(request!==quickRequest)return;
    const buffers=await prepareQuick(window,tracks);
    if(request!==quickRequest||tracks.a!==slots.a||tracks.b!==slots.b)return;
    const duration=buffers[0].duration,when=audioContext.currentTime+.012;
    const position=resume?Math.min(currentPosition(),duration-.001):transport.quick&&transport.state==='playing'?(currentPosition()+.012)%duration:0;
    haltAudio();stopPreview();
    if(commit)commit();
    slots.a.used=true;slots.b.used=true;
    quickCues={a:window.edits.a.start,b:window.edits.b.start};
    const root=audioContext.createGain();root.gain.setValueAtTime(0,when);root.gain.linearRampToValueAtTime(1,when+.012);root.connect(audioContext.destination);
    playing=routeQuick(audioContext,root,buffers,snapshotSettings(),when,position,true);
    transport={state:'playing',quick:true,position,startedAt:when,duration,loop:{start:0,end:duration},root,timer:setInterval(updateTransportUi,100)};
    updateTransportUi();
  }catch(error){if(request===quickRequest){quickPending=false;updateQuickUi();toast(error.message||'Could not prepare this passage.');}}
}
function changeQuick(previous){
  const window=quickWindow();if(!window||quickPending)return;
  const current={a:window.edits.a.start,b:window.edits.b.start};
  const id=document.querySelector('#quick-lock').value==='a'?'b':'a';
  const cues=previous?quickPrevious.at(-1):{...current,[id]:nextCue(slots[id],current[id],window.duration,window.rates[id],!!window.target)};
  if(!cues)return;
  if(cues.a===current.a&&cues.b===current.b){toast('This track is too short for another full passage.');return;}
  playQuick(cues,{commit:()=>{if(!previous)remember();if(previous)quickPrevious.pop();else{quickPrevious.push(current);if(quickPrevious.length>40)quickPrevious.shift();}}});
}
function resetQuick(){quickCues={a:null,b:null};quickPrevious=[];}
function makeLoopBuffer(info,edit,loop,context){
  const rate=context.sampleRate,frames=Math.max(1,Math.round((loop.end-loop.start)*rate));
  const result=context.createBuffer(Math.min(2,info.buffer.numberOfChannels),frames,rate);
  const sourceRate=info.buffer.sampleRate;
  const output=Array.from({length:result.numberOfChannels},(_,c)=>result.getChannelData(c));
  const input=Array.from({length:result.numberOfChannels},(_,c)=>info.buffer.getChannelData(c));
  const bar=edit.barSeconds||barSeconds('a'),fadeIn=Math.max(.018,(edit.fadeIn||0)*bar),fadeOut=Math.max(.018,(edit.fadeOut||0)*bar),clipEnd=edit.position+info.duration;
  for(let i=0;i<frames;i++){
    const projectTime=loop.start+i/rate,sourceSeconds=projectTime-edit.position+info.sourceStart;
    if(sourceSeconds<info.sourceStart||sourceSeconds>=info.sourceStart+info.duration)continue;
    const index=sourceSeconds*sourceRate,left=Math.floor(index),fraction=index-left;
    const gain=clamp(Math.min((projectTime-edit.position)/fadeIn,(clipEnd-projectTime)/fadeOut,1),0,1);
    for(let c=0;c<result.numberOfChannels;c++)output[c][i]=((input[c][left]||0)*(1-fraction)+(input[c][left+1]||0)*fraction)*gain;
  }
  for(let c=0;c<result.numberOfChannels;c++){
    const fade=Math.min(256,Math.floor(frames/4));
    for(let i=0;i<fade;i++){output[c][i]*=i/fade;output[c][frames-1-i]*=i/fade;}
  }
  return result;
}
function scheduleTrack(context,id,info,edit,windowStart,windowEnd,clockStart,input,registerSource=true){
  const clipStart=edit.position,clipEnd=clipStart+info.duration;
  const from=Math.max(windowStart,clipStart),to=Math.min(windowEnd,clipEnd);
  if(to-from<=.001)return null;
  const source=context.createBufferSource();source.buffer=info.buffer;
  const fadeGain=context.createGain(),edgeGain=context.createGain();source.connect(fadeGain);fadeGain.connect(edgeGain);edgeGain.connect(input);
  const when=clockStart+from-windowStart,duration=to-from,offset=info.sourceStart+from-clipStart;
  scheduleClipEnvelope(fadeGain.gain,when,from,to,edit,info.duration);
  const edge=Math.min(.006,duration/4),enter=from<=windowStart+.001,exit=to>=windowEnd-.001;
  edgeGain.gain.setValueAtTime(enter?0:1,when);
  if(enter)edgeGain.gain.linearRampToValueAtTime(1,when+edge);
  if(exit){edgeGain.gain.setValueAtTime(1,when+duration-edge);edgeGain.gain.linearRampToValueAtTime(0,when+duration);}
  source.start(when,offset,duration);
  const item={source,fadeGain};
  if(registerSource)playing.push(item);
  return item;
}
async function playMashup(requestedPosition=null){
  if(!slots.a||!slots.b)return;
  slots.a.used=true;slots.b.used=true;
  if(!slots.a.bpm||!slots.b.bpm){document.querySelector('#match-bpm').checked=false;updateReadiness();}
  const position=requestedPosition??(transport.state==='paused'?transport.position:0);
  haltAudio();stopPreview();const request=playbackGeneration;
  transport={state:'loading',position,startedAt:0,duration:0,loop:null};updateTransportUi();
  try{
    await audioContext.resume();if(request!==playbackGeneration)return;
    const plan=getPlaybackPlan(),trackSnapshot={...slots},editSnapshot={a:{...edits.a,barSeconds:barSeconds('a')},b:{...edits.b,barSeconds:barSeconds('a')}};
    const duration=projectDuration(editSnapshot,plan.rates),loop=loopBounds(duration);
    assertMemoryBudget(trackSnapshot,editSnapshot,plan,false,null,loop);
    const info={};
    for(const id of ['a','b'])info[id]=await prepareTrack(id,plan.rates[id],trackSnapshot[id],editSnapshot[id]);
    if(request!==playbackGeneration)return;
    const when=audioContext.currentTime+.04;
    const stopGain=audioContext.createGain();stopGain.connect(audioContext.destination);transport.root=stopGain;
    const mixInput=makeMasterChain(audioContext,stopGain);
    const inputs={},chains={};
    for(const id of ['a','b']){inputs[id]=audioContext.createGain();chains[id]=makeEqChain(inputs[id],id,audioContext,mixInput);}
    if(loop){
      const startPosition=position>=loop.start&&position<loop.end?position:loop.start;
      for(const id of ['a','b']){
        scheduleBassReduction(chains[id].bassFilter.gain,id,bassOwner,editSnapshot,info,loop.start,loop.end,when,true);
        const source=audioContext.createBufferSource();source.buffer=makeLoopBuffer(info[id],editSnapshot[id],loop,audioContext);source.loop=true;source.connect(inputs[id]);
        source.start(when,startPosition-loop.start);
        playing.push({source,fadeGain:stopGain});
      }
      transport={state:'playing',position:startPosition,startedAt:when,duration,loop,root:stopGain};
    }else{
      const startPosition=clamp(position,0,duration);
      for(const id of ['a','b']){scheduleBassReduction(chains[id].bassFilter.gain,id,bassOwner,editSnapshot,info,startPosition,duration,when);scheduleTrack(audioContext,id,info[id],editSnapshot[id],startPosition,duration,when,inputs[id]);}
      transport={state:'playing',position:startPosition,startedAt:when,duration,loop:null,root:stopGain};
    }
    transport.timer=setInterval(()=>{
      if(transport.state!=='playing')return;
      if(!transport.loop&&currentPosition()>=transport.duration){haltAudio();transport={state:'stopped',position:0,startedAt:0,duration:0,loop:null};}
      updateTransportUi();
    },100);
    updateTransportUi();
  }catch(error){if(request!==playbackGeneration)return;console.error(error);haltAudio();transport={state:'stopped',position:0,startedAt:0,duration:0};updateTransportUi();toast(error.message||'Playback could not start.');}
}
function setPassageLoop(){
  const bounds=passageBounds(),toggle=document.querySelector('#loop-toggle');
  if(!toggle.checked)return;
  if(!bounds){toggle.checked=false;return;}
  document.querySelector('#loop-start').value=bounds.start.toFixed(2);
  document.querySelector('#loop-end').value=bounds.end.toFixed(2);
}
function restartAtCurrentPosition(){
  stopPreview();
  if(transport.quick){if(transport.state==='playing')playQuick();else updateQuickUi();return;}
  if(quickPending){quickRequest++;quickPending=false;}
  setPassageLoop();
  if(transport.state==='playing'||transport.state==='loading'){const position=currentPosition();playMashup(position);}
  else if(transport.state==='paused'){transport.duration=projectDuration(edits,getPlaybackPlan().rates);transport.position=clamp(transport.position,0,transport.duration);updateTransportUi();}
}
function encodeWav(audioBuffer){
  const channels=2,frames=audioBuffer.length,bytesPerSample=2,dataSize=frames*channels*bytesPerSample;
  const arrayBuffer=new ArrayBuffer(44+dataSize),view=new DataView(arrayBuffer);
  const writeString=(offset,value)=>{for(let i=0;i<value.length;i++)view.setUint8(offset+i,value.charCodeAt(i));};
  writeString(0,'RIFF');view.setUint32(4,36+dataSize,true);writeString(8,'WAVE');writeString(12,'fmt ');
  view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,channels,true);
  view.setUint32(24,audioBuffer.sampleRate,true);view.setUint32(28,audioBuffer.sampleRate*channels*bytesPerSample,true);
  view.setUint16(32,channels*bytesPerSample,true);view.setUint16(34,16,true);writeString(36,'data');view.setUint32(40,dataSize,true);
  const left=audioBuffer.getChannelData(0),right=audioBuffer.numberOfChannels>1?audioBuffer.getChannelData(1):left;let offset=44;
  for(let i=0;i<frames;i++){
    const leftSample=Math.max(-1,Math.min(1,left[i])),rightSample=Math.max(-1,Math.min(1,right[i]));
    view.setInt16(offset,leftSample<0?leftSample*32768:leftSample*32767,true);
    view.setInt16(offset+2,rightSample<0?rightSample*32768:rightSample*32767,true);offset+=4;
  }
  return new Blob([arrayBuffer],{type:'audio/wav'});
}
async function exportWav(quick=false){
  if(!slots.a||!slots.b||exporting)return;
  const Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext;
  if(!Offline){toast('WAV export is not supported in this browser.');return;}
  exporting=true;updateReadiness();
  const status=document.querySelector('#export-status');status.textContent='Rendering WAV…';
  const quickMessage=document.querySelector('#quick-export-status');
  if(quick)quickMessage.textContent='Rendering passage…';
  try{
    if(quick){
      const window=quickWindow(),tracks={...slots},settings=snapshotSettings();
      const buffers=await prepareQuick(window,tracks,true);
      const offline=new Offline(2,buffers[0].length,buffers[0].sampleRate);
      routeQuick(offline,offline.destination,buffers,settings,0,0,false);
      const rendered=await offline.startRendering();
      if(tracks.a!==slots.a||tracks.b!==slots.b)throw new Error('Tracks changed during export. Export again.');
      downloadWav(rendered,'blend-passage.wav');
      quickMessage.textContent=status.textContent='Exported blend-passage.wav';
      return;
    }
    const plan=getPlaybackPlan(),tracks={...slots},editSnapshot={a:{...edits.a,barSeconds:barSeconds('a')},b:{...edits.b,barSeconds:barSeconds('a')}},settings=snapshotSettings();
    const scope=document.querySelector('#export-scope').value;
    const selection=scope==='passage'?passageBounds():{start:0,end:projectDuration(editSnapshot,plan.rates)};
    if(!selection)throw new Error('Choose overlapping passages before exporting.');
    const arrangementDuration=selection.end-selection.start,duration=arrangementDuration+.04;
    assertMemoryBudget(tracks,editSnapshot,plan,true,duration);
    if(arrangementDuration>10*60)throw new Error('Export is limited to 10 minutes. Trim the tracks and try again.');
    const info={};for(const id of ['a','b'])info[id]=await prepareTrack(id,plan.rates[id],tracks[id],editSnapshot[id],true);
    if(tracks.a!==slots.a||tracks.b!==slots.b)throw new Error('Tracks changed during export. Export again.');
    const sampleRate=44100,frames=Math.max(1,Math.ceil(duration*sampleRate)),offline=new Offline(2,frames,sampleRate);
    const mixInput=makeMasterChain(offline,offline.destination,settings);
    for(const id of ['a','b']){
      const input=offline.createGain(),chain=makeEqChain(input,id,offline,mixInput,false,settings);
      scheduleBassReduction(chain.bassFilter.gain,id,settings.bassOwner,editSnapshot,info,selection.start,selection.end,0);
      scheduleTrack(offline,id,info[id],editSnapshot[id],selection.start,selection.end,0,input,false);
    }
    const rendered=await offline.startRendering();
    if(tracks.a!==slots.a||tracks.b!==slots.b)throw new Error('Tracks changed during export. Export again.');
    downloadWav(rendered,'blend-mashup.wav');status.textContent='Exported blend-mashup.wav';
  }catch(error){console.error(error);status.textContent=error.message||'Export failed. Try a shorter selection.';if(quick)quickMessage.textContent=status.textContent;toast(status.textContent);}
  finally{exporting=false;updateReadiness();}
}
function downloadWav(buffer,name){
  const url=URL.createObjectURL(encodeWav(buffer)),link=document.createElement('a');
  link.href=url;link.download=name;document.body.append(link);link.click();link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}
document.querySelector('#match-bpm').addEventListener('change',()=>{resetQuick();stopPreview();invalidatePrepared('b');updateReadiness();if(autoAligned)applyBeatAlignment();restartAtCurrentPosition();});
document.querySelector('#crossfader').addEventListener('input',event=>{crossfader=Number(event.target.value)/100;const gains=crossfadeGains(crossfader),now=audioContext.currentTime;for(const [index,id] of ['a','b'].entries())if(activeCrossGains[id])activeCrossGains[id].gain.setTargetAtTime(gains[index],now,.025);});
function applyBeatAlignment(){
  if(!slots.a||!slots.b)return;
  const plan=getPlaybackPlan();
  const nearestBeat=id=>slots[id].firstBeat+Math.round((edits[id].start-slots[id].firstBeat)/(60/slots[id].bpm))*(60/slots[id].bpm);
  const aBeat=(nearestBeat('a')-edits.a.start)/(plan.rates.a||1)+edits.a.position;
  const bBeat=(nearestBeat('b')-edits.b.start)/(plan.rates.b||1);
  const position=aBeat-bBeat;
  edits.b.position=position;
  setPositionControl('b',position);
}
document.querySelector('#align-beats').addEventListener('click',()=>{remember();autoAligned=true;applyBeatAlignment();restartAtCurrentPosition();updateReadiness();});
document.querySelector('#pause-button').addEventListener('click',pauseMashup);
document.querySelector('#seek-range').addEventListener('input',()=>{seeking=true;updateTransportUi();});
document.querySelector('#seek-range').addEventListener('change',event=>{seeking=false;const position=Number(event.target.value);if(transport.state==='playing')playMashup(position);else{transport.position=position;transport.duration=projectDuration(edits,getPlaybackPlan().rates);transport.state='paused';updateTransportUi();}});
document.querySelector('#loop-toggle').addEventListener('change',()=>{setPassageLoop();restartAtCurrentPosition();});
document.querySelectorAll('#loop-start,#loop-end').forEach(input=>input.addEventListener('change',restartAtCurrentPosition));
document.querySelector('#make-button').addEventListener('click',()=>{if(transport.state!=='paused'||transport.quick)document.querySelector('#loop-toggle').checked=false;playMashup(transport.quick?0:null);});
document.querySelector('#stop-button').addEventListener('click',stopMashup);
document.querySelector('#export-button').addEventListener('click',()=>exportWav());
document.querySelector('#quick-play').addEventListener('click',()=>transport.quick&&transport.state==='playing'?pauseMashup():playQuick(quickCues,{resume:transport.quick&&transport.state==='paused'}));
document.querySelector('#quick-stop').addEventListener('click',stopMashup);
document.querySelector('#quick-next').addEventListener('click',()=>changeQuick(false));
document.querySelector('#quick-prev').addEventListener('click',()=>changeQuick(true));
document.querySelector('#quick-export').addEventListener('click',()=>exportWav(true));
document.querySelector('#quick-lock').addEventListener('change',event=>{document.querySelector('#quick-next').textContent='Try another part of '+(event.target.value==='a'?'02':'01');});
document.querySelector('#export-scope').addEventListener('change',updateReadiness);

const meterSamples=new Float32Array(1024);
function updateOutputMeter(){
  const meter=document.querySelector('.output-meter'),bar=document.querySelector('#output-meter-bar'),readout=document.querySelector('#output-level');
  let peak=0;
  if(activeMeterAnalyser){activeMeterAnalyser.getFloatTimeDomainData(meterSamples);for(const sample of meterSamples)peak=Math.max(peak,Math.abs(sample));}
  const db=peak>0?clamp(20*Math.log10(peak),-60,0):-60;
  bar.style.width=Math.min(100,(db+60)/60*100)+'%';
  readout.textContent=peak<.001?'−∞ dB':Math.round(db)+' dB';
  meter.setAttribute('aria-valuenow',String(Math.round(db)));
}
const meterTimer=setInterval(updateOutputMeter,100);
updateReadiness();

if(location.hostname==='localhost'||location.hostname==='127.0.0.1'){
  window.__blendDiagnostics=()=>({transport:transport.state,audioContext:audioContext.state,
    position:currentPosition(),projectBpm:getPlaybackPlan().target,
    detectedBpm:{a:slots.a?.bpm||0,b:slots.b?.bpm||0},
    stretchRates:getPlaybackPlan().rates,offsets:{a:edits.a.position,b:edits.b.position},
    activeSources:playing.length,prepared:{a:!!prepared.a,b:!!prepared.b}});
}
window.addEventListener('beforeunload',()=>{clearInterval(meterTimer);haltAudio();for(const id of ['a','b']){
  if(activeWorkers[id])activeWorkers[id].worker.terminate();
  if(activeAnalysisWorkers[id])activeAnalysisWorkers[id].worker.terminate();
}audioContext.close();});
