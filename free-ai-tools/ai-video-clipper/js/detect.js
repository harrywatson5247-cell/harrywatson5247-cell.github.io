// detect.js — find EVERY strong moment in the video (not just the best one).
//
// Signals, all computed on-device:
//  (a) audio energy — RMS loudness per 0.25s bucket from the decoded audio.
//      Excitement, laughter, applause and emphasis live in the loud parts.
//  (b) speech — Whisper word timestamps (when the user loads the AI model):
//      speech density, sentence boundaries and hook-line detection.
//  (c) scene changes — cheap frame-difference sampling on a tiny canvas.
//
// Candidates are windows grown to sentence boundaries around score peaks,
// kept only if they clear an absolute quality threshold (never padded with
// weak segments), de-duplicated and capped at 10.

// ---------- audio ----------
export async function decodeAudio(file) {
  const buf = await file.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  try {
    const audio = await ctx.decodeAudioData(buf);
    return audio; // AudioBuffer (native sample rate)
  } finally { ctx.close(); }
}

// Resample an AudioBuffer to 16 kHz mono Float32 (what Whisper expects).
export async function toWhisperAudio(audioBuffer) {
  const len = Math.ceil(audioBuffer.duration * 16000);
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  return rendered.getChannelData(0);
}

// RMS energy per bucket (default 0.25s). Returns Float32Array of dB-ish values
// normalised later; here raw RMS.
export function energyCurve(audioBuffer, bucketSec = 0.25) {
  const sr = audioBuffer.sampleRate;
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const bucket = Math.floor(sr * bucketSec);
  const n = Math.ceil(ch0.length / bucket);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0; const start = i * bucket, end = Math.min(ch0.length, start + bucket);
    for (let j = start; j < end; j++) {
      const v = ch1 ? (ch0[j] + ch1[j]) / 2 : ch0[j];
      sum += v * v;
    }
    out[i] = Math.sqrt(sum / Math.max(1, end - start));
  }
  return out;
}

// ---------- scene changes ----------
// Sample frames at `stepSec` intervals onto a 64x36 canvas and count strong
// frame-to-frame changes per second. Uses the page's <video> element.
export async function sceneCurve(video, url, duration, onProgress) {
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 36;
  const cx = canvas.getContext('2d', { willReadFrequently: true });
  const step = Math.max(1, Math.floor(duration / 300)); // at most ~300 samples
  const perSec = new Float32Array(Math.ceil(duration));
  let prev = null;
  const seekTo = t => new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('seek timeout')), 4000);
    video.onseeked = () => { clearTimeout(to); res(); };
    video.currentTime = t;
  });
  let samples = 0;
  for (let t = 0; t < duration; t += step) {
    try { await seekTo(t); } catch { break; }
    cx.drawImage(video, 0, 0, 64, 36);
    const data = cx.getImageData(0, 0, 64, 36).data;
    if (prev) {
      let diff = 0;
      for (let i = 0; i < data.length; i += 16) diff += Math.abs(data[i] - prev[i]);
      const mean = diff / (data.length / 16);
      if (mean > 22) perSec[Math.floor(t)] += 1; // strong change = likely a cut
    }
    prev = data;
    samples++;
    if (onProgress && samples % 10 === 0) onProgress(t / duration);
  }
  video.currentTime = 0;
  return perSec;
}

// ---------- scoring ----------
const HOOK_WORDS = ['how', 'why', 'what', 'secret', 'never', 'stop', 'watch', 'nobody', 'everybody', 'mistake', 'truth', 'free', 'money', 'hack', 'trick', 'first', 'last', 'best', 'worst', 'always', 'imagine', 'listen', 'look'];

export function sentencesFromWords(words) {
  const sents = [];
  let cur = [];
  for (const w of words) {
    cur.push(w);
    const endsSentence = /[.!?…]["']?$/.test(w.text);
    const gapAfter = false; // gaps handled by caller via next word start
    if (endsSentence || cur.length >= 22) { sents.push(cur); cur = []; }
    else if (gapAfter) { sents.push(cur); cur = []; }
  }
  if (cur.length) sents.push(cur);
  // Split over-long runs at >1.1s pauses.
  const out = [];
  for (const s of sents) {
    let group = [s[0]];
    for (let i = 1; i < s.length; i++) {
      if (s[i].start - s[i - 1].end > 1.1 && group.length >= 3) { out.push(group); group = []; }
      group.push(s[i]);
    }
    if (group.length) out.push(group);
  }
  return out.map(g => ({
    start: g[0].start, end: g[g.length - 1].end,
    text: g.map(w => w.text).join(' ').replace(/\s+([,.!?…])/g, '$1').trim(),
    words: g,
  })).filter(s => s.text.length > 0);
}

function percentile(arr, p) {
  const a = Array.from(arr).sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(p * a.length))] || 0;
}

// Build candidate windows.
// opts: { duration, energy (per 0.25s), scenes (per sec), words|null, sentences|null }
export function buildCandidates(opts) {
  const { duration, energy, scenes, words, sentences } = opts;
  const bucketSec = 0.25;
  const secs = Math.max(1, Math.floor(duration));
  // per-second aggregates
  const eSec = new Float32Array(secs), wSec = new Float32Array(secs);
  for (let i = 0; i < energy.length; i++) eSec[Math.min(secs - 1, Math.floor(i * bucketSec))] += energy[i] * bucketSec * 4;
  for (let i = 0; i < secs; i++) eSec[i] /= 4;
  if (words) for (const w of words) { const s = Math.floor(w.start); if (s < secs) wSec[s]++; }
  const e95 = percentile(eSec, 0.95) || 1;
  const e50 = percentile(eSec, 0.5);
  const wMax = Math.max(4, percentile(wSec, 0.95) || 4);
  const sMax = Math.max(2, percentile(scenes, 0.95) || 2);

  const scoreAt = t => {
    const i = Math.max(0, Math.min(secs - 1, Math.floor(t)));
    const e = Math.min(1, eSec[i] / e95);
    const w = words ? Math.min(1, wSec[i] / wMax) : 0;
    const s = Math.min(1, (scenes[i] || 0) / sMax);
    return words ? 0.45 * e + 0.4 * w + 0.15 * s : 0.8 * e + 0.2 * s;
  };
  const windowScore = (a, b) => {
    let sum = 0, n = 0, peak = 0;
    for (let t = a; t < b; t += 1) { const v = scoreAt(t); sum += v; n++; if (v > peak) peak = v; }
    return n ? 0.75 * (sum / n) + 0.25 * peak : 0;
  };

  // Seed windows: if we have sentences, every sentence start is a seed;
  // otherwise seed every 5 seconds.
  const seeds = [];
  if (sentences && sentences.length) for (const s of sentences) seeds.push(s.start);
  else for (let t = 0; t < duration - 15; t += 5) seeds.push(t);

  const snapStart = t => {
    if (!sentences) return t;
    let best = t, bd = 4;
    for (const s of sentences) { const d = Math.abs(s.start - t); if (d < bd) { bd = d; best = s.start; } }
    return best;
  };
  const snapEnd = t => {
    if (!sentences) return t;
    let best = t, bd = 4;
    for (const s of sentences) { const d = Math.abs(s.end - t); if (d < bd) { bd = d; best = s.end; } }
    return best;
  };

  const raw = [];
  for (const seed of seeds) {
    let start = snapStart(Math.max(0, seed - 1));
    // grow to at least ~28s, at most ~62s
    let end = snapEnd(Math.min(duration, start + 40));
    if (end - start < 26) end = snapEnd(Math.min(duration, start + 45));
    if (end - start > 65) end = snapEnd(start + 58);
    if (end - start < 18) continue;
    if (end > duration) end = duration;
    const score = windowScore(start, end);
    raw.push({ start, end, score });
  }
  // Absolute quality bar: with speech, require a real combined score; without
  // speech, require clearly-above-median energy. Never pad with weak windows.
  const floor = words ? 0.34 : 0.42;
  let kept = raw.filter(c => c.score >= floor);
  kept.sort((a, b) => b.score - a.score);
  // De-duplicate: drop windows overlapping a better one by >45%.
  const final = [];
  for (const c of kept) {
    const overlap = final.some(f => {
      const ov = Math.min(f.end, c.end) - Math.max(f.start, c.start);
      return ov > 0.45 * Math.min(f.end - f.start, c.end - c.start);
    });
    if (!overlap) final.push(c);
    if (final.length >= 10) break;
  }
  final.sort((a, b) => a.start - b.start);

  return final.map((c, idx) => {
    const dur = c.end - c.start;
    const reasons = [];
    // energy share
    let eSum = 0, n = 0;
    for (let t = c.start; t < c.end; t += 1) { eSum += eSec[Math.min(secs - 1, Math.floor(t))]; n++; }
    const eMean = n ? eSum / n : 0;
    if (eMean > e50 * 1.6) reasons.push('High-energy audio — excitement, emphasis or laughter');
    else if (eMean > e50 * 1.25) reasons.push('Above-average audio energy');
    let hook = null, wpm = 0;
    if (words) {
      const inWin = words.filter(w => w.start >= c.start && w.start < c.end);
      wpm = Math.round(inWin.length / (dur / 60));
      if (wpm >= 150) reasons.push(`Fast, dense speech (${wpm} words/min)`);
      else if (wpm >= 105) reasons.push(`Steady speech (${wpm} words/min)`);
      else if (inWin.length) reasons.push(`Clear speech (${wpm} words/min)`);
      const first = sentences.find(s => s.start >= c.start - 0.01 && s.start < c.start + 6) ||
                    sentences.find(s => s.end > c.start && s.start < c.end);
      if (first) {
        hook = first.text;
        if (/\?\s*$/.test(first.text) || /^(what|why|how|did|do|can|is|are)\b/i.test(first.text)) reasons.push('Opens with a question — a natural hook');
        else if (/\d/.test(first.text)) reasons.push('Opens with a specific number or fact');
        else if (HOOK_WORDS.some(h => first.text.toLowerCase().includes(h))) reasons.push('Opens with a high-curiosity line');
        else reasons.push('Strong opening line');
      }
    }
    let cuts = 0;
    for (let t = Math.floor(c.start); t < Math.min(secs, c.end); t++) cuts += scenes[t] || 0;
    if (cuts >= 8) reasons.push(`Visually busy — about ${cuts} scene changes`);
    if (!reasons.length) reasons.push('Balanced energy and pacing');
    return {
      id: idx + 1, start: +c.start.toFixed(2), end: +c.end.toFixed(2),
      duration: +dur.toFixed(1), score: +c.score.toFixed(2),
      hook, reasons, wpm,
    };
  });
}

export function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
