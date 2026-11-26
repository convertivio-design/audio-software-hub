import {clamp} from './audio-dsp.mjs';

export function beatAnchorInEdit(track,edit){
  const period=60/track.bpm,first=track.firstBeat||0;
  return clamp(first+Math.ceil((edit.start-first)/period-1e-6)*period,edit.start,edit.end);
}

export function rulerTickSeconds(span,width,bar){
  const minTickSeconds=span*76/Math.max(1,width);
  return bar*4*Math.pow(2,Math.max(0,Math.ceil(Math.log2(minTickSeconds/(bar*4)))));
}

export function clipEdgeThreshold(clipDuration,timelineSpan,canvasWidth,pointerType){
  const targetPixels=pointerType==='touch'?22:12;
  return Math.min(clipDuration/3,Math.max(.08,timelineSpan/Math.max(1,canvasWidth)*targetPixels));
}

export function clipDragMode(time,start,end,fadeInTime,fadeOutTime,threshold,onFadeStrip){
  const nearFadeIn=Math.abs(time-fadeInTime)<threshold;
  const nearFadeOut=Math.abs(time-fadeOutTime)<threshold;
  if(onFadeStrip&&(nearFadeIn||nearFadeOut)){
    return nearFadeIn&&(!nearFadeOut||Math.abs(time-fadeInTime)<=Math.abs(time-fadeOutTime))?'fadeIn':'fadeOut';
  }
  if(Math.abs(time-start)<threshold)return 'start';
  if(Math.abs(time-end)<threshold)return 'end';
  return 'move';
}

export function chooseStartingPassage(buffer,bpm,firstBeat,bars=16){
  const duration=buffer.duration,bar=240/(bpm||120),length=Math.min(duration,bars*bar);
  if(duration<=length+.5)return {start:0,end:duration,anchor:Math.min(duration,firstBeat||0)};
  const channels=Array.from({length:buffer.numberOfChannels||1},(_,c)=>buffer.getChannelData(c));
  const sampleRate=buffer.sampleRate,phase=((firstBeat||0)%bar+bar)%bar;
  let best=0,bestEnergy=-1;
  // Inspect the whole source. The former 90-second cutoff silently excluded
  // later sections from the automatic passage choice.
  const last=Math.max(0,Math.floor((duration-length-phase)/(bar*2)));
  for(let i=0;i<=last;i++){
    const anchor=phase+i*bar*2;
    if(anchor+length>duration)continue;
    let energy=0,count=0;
    const from=Math.floor(anchor*sampleRate),to=Math.floor((anchor+length)*sampleRate),step=Math.max(1,Math.floor((to-from)/1500));
    for(let j=from;j<to;j+=step)for(const channel of channels){
      for(let k=0;k<4;k++){const x=channel[Math.min(to-1,j+Math.floor(k*step/4))]||0;energy+=x*x;count++;}
    }
    const average=energy/Math.max(1,count);
    if(average>bestEnergy){bestEnergy=average;best=anchor;}
  }
  return {start:best,end:Math.min(duration,best+length),anchor:best};
}

export function overlappingPassage(edits,rates,length){
  const start=Math.max(0,edits.a.position,edits.b.position);
  const end=Math.min(...['a','b'].map(id=>edits[id].position+(edits[id].end-edits[id].start)/(rates[id]||1)),start+length);
  return end-start>.2?{start,end}:null;
}

export function clipOverlap(edits,durations){
  const start=Math.max(edits.a.position,edits.b.position);
  const end=Math.min(edits.a.position+durations.a,edits.b.position+durations.b);
  return end>start?{start,end}:null;
}

export function envelopeAt(time,edit,duration,barSeconds){
  const start=edit.position,end=start+duration;
  const fadeIn=Math.max(.018,(edit.fadeIn||0)*barSeconds);
  const fadeOut=Math.max(.018,(edit.fadeOut||0)*barSeconds);
  return clamp(Math.min((time-start)/fadeIn,(end-time)/fadeOut,1),0,1);
}
