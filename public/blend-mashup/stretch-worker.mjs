import { stretchWsola } from './audio-dsp.mjs';
self.onmessage = ({data}) => {
  try {
    const channels = data.channels.map(buffer => new Float32Array(buffer));
    const result = stretchWsola(channels, data.rate, progress => self.postMessage({type:'progress',progress}));
    self.postMessage({type:'result',channels:result.map(x=>x.buffer)},result.map(x=>x.buffer));
  } catch(error) { self.postMessage({type:'error',message:error.message}); }
};
