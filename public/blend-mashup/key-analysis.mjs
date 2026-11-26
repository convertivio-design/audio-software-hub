const notes = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
const majorProfile = [6.35,2.23,3.48,2.33,4.38,4.09,2.52,5.19,2.39,3.66,2.29,2.88];
const minorProfile = [6.33,2.68,3.52,5.38,2.60,3.53,2.54,4.75,3.98,2.69,3.34,3.17];
const keyNames = notes.flatMap((name, root) => [
  {name:name+' major', root, mode:'major'},
  {name:name+' minor', root, mode:'minor'}
]);

function fft(re, im) {
  const n = re.length;
  for (let i=1,j=0;i<n;i++) { let bit=n>>1; for(;j&bit;bit>>=1) j^=bit; j^=bit; if(i<j){[re[i],re[j]]=[re[j],re[i]];[im[i],im[j]]=[im[j],im[i]];} }
  for(let len=2;len<=n;len<<=1){const angle=-2*Math.PI/len, wr0=Math.cos(angle),wi0=Math.sin(angle);for(let i=0;i<n;i+=len){let wr=1,wi=0;for(let j=0;j<len/2;j++){const u=i+j,v=u+len/2,tr=wr*re[v]-wi*im[v],ti=wr*im[v]+wi*re[v];re[v]=re[u]-tr;im[v]=im[u]-ti;re[u]+=tr;im[u]+=ti;const nw=wr*wr0-wi*wi0;wi=wr*wi0+wi*wr0;wr=nw;}}}
}

export function estimateKeyAndTune(buffer) {
  const channels=Array.from({length:buffer.numberOfChannels},(_,c)=>buffer.getChannelData(c));
  const n=4096,chroma=new Array(12).fill(0),cents=[],frameCount=Math.min(80,Math.max(1,Math.floor(buffer.duration)));
  const nyquist=buffer.sampleRate/2,maxStart=Math.max(0,buffer.length-n);
  for(let f=0;f<frameCount;f++){
    const start=Math.floor((frameCount===1?0:f/(frameCount-1))*maxStart),re=new Float64Array(n),im=new Float64Array(n);
    // Pick the strongest channel per frame. Averaging stereo channels can
    // cancel out-of-phase music, while reading only channel 0 misses right-only audio.
    let data=channels[0],strongest=-1;
    for(const channel of channels){
      let energy=0;
      for(let i=start;i<Math.min(channel.length,start+n);i+=16)energy+=(channel[i]||0)**2;
      if(energy>strongest){strongest=energy;data=channel;}
    }
    for(let i=0;i<n;i++){const window=.5-.5*Math.cos(2*Math.PI*i/(n-1));re[i]=(data[start+i]||0)*window;}
    fft(re,im);
    for(let k=3;k<n/2;k++){
      const hz=k*buffer.sampleRate/n;
      if(hz<55||hz>nyquist*.92||hz>2200)continue;
      const mag=Math.hypot(re[k],im[k]);
      if(mag<.00001)continue;
      const midi=69+12*Math.log2(hz/440),nearest=Math.round(midi),pitch=((nearest%12)+12)%12;
      chroma[pitch]+=mag*Math.pow(hz,-.18);
      if(mag>.002)cents.push([(midi-nearest)*100,mag]);
    }
  }
  if(chroma.reduce((sum,value)=>sum+value,0)<1e-8)return {key:'Unknown',root:null,mode:null,confidence:0,tune:0};
  let choice=null,best=-Infinity;
  for(const key of keyNames){const profile=key.mode==='major'?majorProfile:minorProfile;let score=0;for(let i=0;i<12;i++)score+=chroma[(i+key.root)%12]*profile[i];if(score>best){best=score;choice=key;}}
  const total=chroma.reduce((x,y)=>x+y,0)||1,confidence=Math.max(...chroma)/total;
  cents.sort((a,b)=>a[0]-b[0]);let sum=0,tune=0;const totalWeight=cents.reduce((s,x)=>s+x[1],0);
  for(const [c,w] of cents){sum+=w;if(sum>=totalWeight*.5){tune=c;break;}}
  return {key:choice?choice.name:'Unknown',root:choice?.root??0,mode:choice?.mode??'major',confidence,tune:Math.round(tune)};
}
