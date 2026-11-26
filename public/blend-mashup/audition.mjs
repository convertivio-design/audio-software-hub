const ids=['a','b'];
export function auditionWindow(tracks,plan,cues,bars=8){
  const timed=!!plan.target,length=timed?bars*240/plan.target:12;
  const starts=Object.fromEntries(ids.map(id=>{
    const anchor=timed?(tracks[id].barStart??tracks[id].firstBeat??0):0;
    const end=tracks[id].buffer.duration;
    return [id,Math.max(0,Math.min(cues[id]??anchor,Math.max(0,end-.25)))];
  }));
  const duration=Math.min(length,...ids.map(id=>(tracks[id].buffer.duration-starts[id])/plan.rates[id]));
  const edits=Object.fromEntries(ids.map(id=>[id,{start:starts[id],end:starts[id]+duration*plan.rates[id],position:0,fadeIn:0,fadeOut:0}]));
  return {duration,edits};
}
export function nextCue(track,start,duration,rate,timed){
  const span=duration*rate,base=timed?(track.barStart??track.firstBeat??0):0;
  const bar=timed?240/track.bpm:0;
  const step=timed?Math.max(bar,Math.round(span/bar)*bar):span;
  return start+step+span<=track.buffer.duration+1e-8?start+step:base;
}
