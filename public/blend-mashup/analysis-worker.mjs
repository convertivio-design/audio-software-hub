import {estimateBpm} from './audio-dsp.mjs';
self.onmessage=({data})=>{
  try{const samples=new Float32Array(data.samples);self.postMessage(estimateBpm({sampleRate:data.sampleRate,getChannelData:()=>samples}));}
  catch(error){self.postMessage({error:error.message});}
};
