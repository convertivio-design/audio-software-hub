// Slice an already prepared short clip. The same edge envelope is used by
// the live loop and its one-cycle download, at the same sample rate.
export function makeAuditionBuffer(context,info,frames){
  const {buffer,sourceStart,duration}=info;
  const out=context.createBuffer(buffer.numberOfChannels,frames,context.sampleRate);
  const offset=Math.round(sourceStart*buffer.sampleRate);
  const count=Math.min(frames,Math.round(duration*context.sampleRate),buffer.length-offset);
  const edge=Math.min(Math.round(context.sampleRate*.008),Math.floor(count/4));
  for(let c=0;c<buffer.numberOfChannels;c++){
    const output=out.getChannelData(c);
    output.set(buffer.getChannelData(c).subarray(offset,offset+count));
    for(let i=0;i<edge;i++){output[i]*=i/edge;output[count-1-i]*=i/edge;}
  }
  return out;
}
