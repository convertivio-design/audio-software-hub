export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const tempoRate = (sourceBpm, targetBpm) => sourceBpm > 0 && targetBpm > 0 ? targetBpm / sourceBpm : 1;
export const projectDuration = (edits, rates) => Math.max(0, ...['a','b'].map(id => edits[id].position + (edits[id].end - edits[id].start) / (rates[id] || 1)));
export const crossfadeGains = position => [Math.cos(clamp(position, 0, 1) * Math.PI / 2), Math.sin(clamp(position, 0, 1) * Math.PI / 2)];
export const dbToGain = db => Math.pow(10, db / 20);
export const sourceAtProjectTime = (time, edit, rate = 1) => edit.start + (time - edit.position) * rate;
export const projectAtSourceTime = (time, edit, rate = 1) => edit.position + (time - edit.start) / rate;
// Detection is an estimate. Matching must use values the listener has
// confirmed, without inferring either track's tempo from the other.
export const canMatchBpm = (a, b) => [a, b].every(track =>
  track?.bpmConfirmed && Number.isFinite(track.bpm) && track.bpm >= 40 && track.bpm <= 220);
// Keep the browser upload path and tests on the same reduced stereo-energy input.
export function makeTempoEnvelope(buffer) {
  const step = Math.max(1, Math.floor(buffer.sampleRate / 200));
  const channels = Array.from({length:buffer.numberOfChannels}, (_, c) => buffer.getChannelData(c));
  const samples = new Float32Array(Math.ceil(buffer.length / step));
  for (let i = 0; i < samples.length; i++) {
    let energy = 0, count = 0;
    for (let j = i * step; j < Math.min(buffer.length, (i + 1) * step); j += 4) {
      for (const channel of channels) { const x = channel[j] || 0; energy += x * x; count++; }
    }
    samples[i] = Math.sqrt(energy / Math.max(1, count));
  }
  return {samples, sampleRate:buffer.sampleRate / step};
}
export function estimateBpm(buffer) {
  const data = buffer.getChannelData(0), rate = buffer.sampleRate;
  const hop = Math.max(1, Math.round(rate / 200));
  const count = Math.ceil(data.length / hop);
  if (count < 400) return { bpm: 0, confidence: 0, firstBeat: 0 };
  const energy = new Float32Array(count), onset = new Float32Array(count);
  for (let j = 0; j < count; j++) {
    let sum = 0;
    const end = Math.min(data.length, (j + 1) * hop);
    for (let i = j * hop; i < end; i += 2) sum += data[i] * data[i];
    energy[j] = Math.sqrt(sum / Math.max(1, Math.ceil((end - j * hop) / 2)));
  }
  let max = 0;
  for (let j = 1; j < count; j++) { onset[j] = Math.max(0, energy[j] - energy[j - 1]); max = Math.max(max, onset[j]); }
  if (max < 1e-5) return { bpm: 0, confidence: 0, firstBeat: 0 };
  const frameRate = rate / hop;
  let best = {score: 0, lag: 0}, runner = 0;
  for (let lag = Math.floor(frameRate * 60 / 180); lag <= Math.ceil(frameRate * 60 / 60); lag++) {
    let dot = 0, normA = 0, normB = 0;
    for (let i = lag; i < count; i++) { const x = onset[i], y = onset[i-lag]; dot += x*y; normA += x*x; normB += y*y; }
    const score = dot / (Math.sqrt(normA * normB) || 1);
    if (score > best.score) { runner = best.score; best = {score, lag}; }
    else runner = Math.max(runner, score);
  }
  if (best.score < .08) return { bpm: 0, confidence: best.score, firstBeat: 0 };
  // A strong two-beat autocorrelation can outrank the actual beat when a
  // repeated kick pattern or pitched accompaniment emphasizes alternate beats.
  // Prefer the subdivision only when it has substantial direct onset support.
  const originalScore=best.score;
  const half=Math.round(best.lag/2);
  if(half>=Math.floor(frameRate*60/180)){
    for(let candidate=Math.max(1,half-1);candidate<=half+1;candidate++){
      let dot=0,a=0,b=0;
      for(let i=candidate;i<count;i++){const x=onset[i],y=onset[i-candidate];dot+=x*y;a+=x*x;b+=y*y;}
      const score=dot/(Math.sqrt(a*b)||1);
      if(score>=originalScore*.6&&(best.score===originalScore||score>best.score))best={score,lag:candidate};
    }
  }
  // Parabolic interpolation retains fractional BPM instead of rounding to an integer.
  const scoreAt = lag => { let dot=0, a=0, b=0; for(let i=lag;i<count;i++){const x=onset[i],y=onset[i-lag];dot+=x*y;a+=x*x;b+=y*y;}return dot/(Math.sqrt(a*b)||1); };
  const left = scoreAt(best.lag-1), right = scoreAt(best.lag+1);
  const delta = clamp(.5 * (left-right) / (left-2*best.score+right || 1), -.5, .5);
  let beatFrames = best.lag + delta;
  // One 200 Hz frame at a single beat is roughly one BPM. Correlating eight
  // beats apart gives a finer measurement without changing the tempo octave.
  const multiple = 8, expected = beatFrames * multiple;
  const low = Math.max(1, Math.ceil(expected*.985)), high = Math.floor(expected*1.015);
  let longLag = low, longScore = -1;
  for(let lag=low;lag<=high;lag++){
    const score=scoreAt(lag);
    if(score>longScore){longScore=score;longLag=lag;}
  }
  if(longScore>best.score*.35 && longLag>low && longLag<high){
    const l=scoreAt(longLag-1),r=scoreAt(longLag+1);
    const correction=clamp(.5*(l-r)/(l-2*longScore+r||1),-.5,.5);
    beatFrames=(longLag+correction)/multiple;
  }
  const bpm = 60 * frameRate / beatFrames;
  const period = 60 / bpm, bins = Math.max(1, Math.round(period * frameRate));
  const histogram = new Float64Array(bins);
  let phaseStart=0;
  while(phaseStart<count && onset[phaseStart]<=max*.005)phaseStart++;
  const phaseEnd=Math.min(count,phaseStart+Math.round(frameRate*24));
  let earlyMax=0;
  for(let j=phaseStart;j<phaseEnd;j++)earlyMax=Math.max(earlyMax,onset[j]);
  for(let j=phaseStart;j<phaseEnd;j++)if(onset[j]>max*.005){
    const phase=((j/frameRate)%period)/period*bins;
    const center=Math.round(phase)%bins;
    for(let k=-2;k<=2;k++)histogram[(center+k+bins)%bins]+=onset[j]*(3-Math.abs(k));
  }
  let phase=0;
  for(let j=1;j<bins;j++)if(histogram[j]>histogram[phase])phase=j;
  const phaseTime=phase/bins*period > period-.05 ? 0 : phase/bins*period;
  let firstBeat=phaseTime;
  if(energy[0]>earlyMax*.5)firstBeat=0;
  else for(let j=Math.max(1,phaseStart);j<count;j++){
    if(onset[j]<Math.max(max*.005,earlyMax*.18))continue;
    const time=j/frameRate,offset=((time-phaseTime+period/2)%period+period)%period-period/2;
    if(Math.abs(offset)<.05){firstBeat=time;break;}
  }
  return { bpm: Math.round(bpm*10)/10, confidence: Math.round(best.score*100)/100, firstBeat };
}

// WSOLA: align each input grain to the audible overlap, then overlap-add with a
// normalized Hann window. All channels use one offset to preserve stereo phase.
export function stretchWsola(channels, rate, onProgress = () => {}) {
  if (!(rate > 0) || !channels.length) throw new Error('Invalid stretch input');
  if (Math.abs(rate - 1) < 1e-6) return channels.map(ch => ch.slice());
  const length = channels[0].length, outLength = Math.max(1, Math.ceil(length / rate));
  const grain = 2048, hop = 1024, search = 192;
  const out = channels.map(() => new Float32Array(outLength)), weight = new Float32Array(outLength);
  const window = Float32Array.from({length:grain}, (_,i) => .5 - .5*Math.cos(2*Math.PI*(i+.5)/grain));
  let previous = 0;
  for (let outputPos = 0; outputPos < outLength; outputPos += hop) {
    let sourcePos = Math.round(outputPos * rate);
    if (outputPos) {
      const low = Math.max(previous + 1, sourcePos - search), high = Math.min(length - 1, sourcePos + search);
      let best = -Infinity, bestPos = sourcePos;
      for (let candidate = low; candidate <= high; candidate += 4) {
        let dot = 0, a = 0, b = 0;
        for (let j = 32; j < grain-hop-32 && outputPos+j < outLength && candidate+j < length; j += 16) {
          for(let c=0;c<channels.length;c++){
            const existing = out[c][outputPos+j] / (weight[outputPos+j] || 1);
            const incoming = channels[c][candidate+j];
            dot += existing*incoming; a += existing*existing; b += incoming*incoming;
          }
        }
        const score = dot / (Math.sqrt(a*b) || 1);
        if (score > best) {best=score;bestPos=candidate;}
      }
      sourcePos = bestPos;
    }
    previous = sourcePos;
    const available = Math.min(grain, outLength-outputPos, length-sourcePos);
    for (let j=0;j<available;j++) {
      const w=window[j], index=outputPos+j;
      weight[index]+=w;
      for(let c=0;c<channels.length;c++)out[c][index]+=channels[c][sourcePos+j]*w;
    }
    if (outputPos % (hop*128) === 0) onProgress(outputPos/outLength);
  }
  for(let i=0;i<outLength;i++)for(let c=0;c<channels.length;c++)out[c][i]/=weight[i]||1;
  onProgress(1);
  return out;
}
