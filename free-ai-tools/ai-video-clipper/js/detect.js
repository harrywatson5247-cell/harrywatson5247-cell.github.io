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

// RMS energy per bucket (default 0.25s) from raw mono samples. Working on
// the 16 kHz mono downsample (the same samples Whisper consumes) is ~6x
// less data than native-rate stereo — this is the fast path.
export function energyFromSamples(samples, sampleRate, bucketSec = 0.25) {
  const bucket = Math.floor(sampleRate * bucketSec);
  const n = Math.ceil(samples.length / bucket);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0; const start = i * bucket, end = Math.min(samples.length, start + bucket);
    for (let j = start; j < end; j++) sum += samples[j] * samples[j];
    out[i] = Math.sqrt(sum / Math.max(1, end - start));
  }
  return out;
}

// RMS energy per bucket (default 0.25s). Returns Float32Array of raw RMS.
export function energyCurve(audioBuffer, bucketSec = 0.25) {
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  if (!ch1) return energyFromSamples(ch0, audioBuffer.sampleRate, bucketSec);
  const mono = new Float32Array(ch0.length);
  for (let i = 0; i < ch0.length; i++) mono[i] = (ch0[i] + ch1[i]) / 2;
  return energyFromSamples(mono, audioBuffer.sampleRate, bucketSec);
}

// ---------- scene changes ----------
// Sparse sampling: one frame every ~2s onto a small 160x90 canvas, counting
// strong frame-to-frame changes per second. Uses the page's <video> element.
export async function sceneCurve(video, url, duration, onProgress) {
  const canvas = document.createElement('canvas');
  canvas.width = 160; canvas.height = 90;
  const cx = canvas.getContext('2d', { willReadFrequently: true });
  const step = Math.max(2, Math.floor(duration / 300)); // ~2s steps, at most ~300 samples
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

// ---------- hook analysis (v2) ----------
// Transparent text signals on a spoken line. Nothing here is a black box:
// every point maps to a chip the UI can show the user.
const CURIOSITY_WORDS = ['secret', 'never', 'stop', 'mistake', 'nobody', 'everybody', 'truth', 'shocking', 'surprising', 'actually', 'finally', 'warning', 'dangerous', 'banned', 'free', 'proven', 'guaranteed', 'biggest', 'worst', 'best', 'first', 'last', 'only', 'real', 'fake', 'hidden', 'reason', 'happens', 'changed', 'everything', 'nothing', 'always', 'exactly', 'suddenly', 'watch', 'listen', 'look', 'imagine'];
const EMOTION_WORDS = ['love', 'hate', 'amazing', 'incredible', 'crazy', 'insane', 'scared', 'afraid', 'angry', 'happy', 'sad', 'funny', 'hilarious', 'unbelievable', 'beautiful', 'terrible', 'horrible', 'painful', 'embarrassing', 'proud', 'shocked'];
const QUESTION_START = /^(what|why|how|when|where|who|which|did|do|does|can|could|is|are|was|were|have|has|would|should)\b/i;

export function analyseHookLine(text) {
  const t = (text || '').trim();
  const lower = ' ' + t.toLowerCase().replace(/[^a-z0-9' ]/g, ' ') + ' ';
  const has = w => lower.includes(' ' + w + ' ') || lower.includes(' ' + w + "'s ");
  const chips = [];
  let score = 0;
  if (/\?\s*$/.test(t) || QUESTION_START.test(t)) { score += 0.30; chips.push('Question hook'); }
  if (/\d/.test(t)) { score += 0.22; chips.push('Number or statistic'); }
  const foundCur = CURIOSITY_WORDS.filter(has);
  if (foundCur.length) {
    score += Math.min(0.30, 0.16 + 0.07 * (foundCur.length - 1));
    chips.push('Curiosity words: ' + foundCur.slice(0, 2).map(w => '"' + w + '"').join(', '));
  }
  const foundEmo = EMOTION_WORDS.filter(has);
  if (foundEmo.length) {
    score += Math.min(0.18, 0.10 + 0.04 * (foundEmo.length - 1));
    chips.push('Emotional wording');
  }
  if (/\b(you|your|you're)\b/i.test(t)) { score += 0.08; chips.push('Speaks directly to the viewer'); }
  const wc = t.split(/\s+/).filter(Boolean).length;
  if (wc > 0 && wc <= 9) { score += 0.07; chips.push('Short, punchy opening'); }
  return { score: Math.min(1, score), chips };
}

// Clean a spoken line into a usable clip title.
export function makeTitle(sentenceText) {
  let t = (sentenceText || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (t.length > 62) {
    const cut = t.slice(0, 62);
    const sp = cut.lastIndexOf(' ');
    t = (sp > 30 ? cut.slice(0, sp) : cut).replace(/[\s,;:]+$/, '') + '…';
  }
  return t;
}

const STOPWORDS = new Set(('the a an and or but if then else of at by for with about into over after before to from in on is are was were be been being have has had do does did will would can could should may might must shall this that these those i you he she it we they them his her its our their my your me him us as so than too very just not no yes im ive dont cant wont youre lets get got one two go going like really know think thing things way ways make made take see look want need say said says tell told much many also back even still gonna wanna yeah okay right well now').split(' '));

// Hashtag suggestions: most-repeated meaningful words in the segment.
export function extractHashtags(words, start, end, max = 5) {
  const freq = new Map();
  for (const w of words) {
    if (w.start < start || w.start >= end) continue;
    const clean = w.text.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (clean.length < 4 || STOPWORDS.has(clean) || /^\d+$/.test(clean)) continue;
    freq.set(clean, (freq.get(clean) || 0) + 1);
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, max)
    .map(([w]) => '#' + w.charAt(0).toUpperCase() + w.slice(1));
}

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

  const clamp01 = v => Math.max(0, Math.min(1, v));
  const silenceThresh = Math.max(0.012, e50 * 0.4);

  return final.map((c, idx) => {
    const dur = c.end - c.start;
    const reasons = [];
    const chips = [];
    // energy share
    let eSum = 0, n = 0;
    for (let t = c.start; t < c.end; t += 1) { eSum += eSec[Math.min(secs - 1, Math.floor(t))]; n++; }
    const eMean = n ? eSum / n : 0;
    if (eMean > e50 * 1.6) reasons.push('High-energy audio — excitement, emphasis or laughter');
    else if (eMean > e50 * 1.25) reasons.push('Above-average audio energy');
    // emphasis spikes + silence share inside the window
    let spikes = 0, silentSecs = 0;
    for (let t = Math.floor(c.start); t < Math.min(secs, c.end); t++) {
      if (eSec[t] >= e95) spikes++;
      if (eSec[t] < silenceThresh) silentSecs++;
    }
    const silenceRatio = n ? silentSecs / n : 0;
    if (spikes >= 3) chips.push(`Speaker emphasis — ${spikes} volume spikes`);
    let cuts = 0;
    for (let t = Math.floor(c.start); t < Math.min(secs, c.end); t++) cuts += scenes[t] || 0;
    if (cuts >= 8) reasons.push(`Visually busy — about ${cuts} scene changes`);

    let hook = null, wpm = 0, title = '', hashtags = [];
    let hookScore = null, speechScore = null;
    if (words) {
      const inWin = words.filter(w => w.start >= c.start && w.start < c.end);
      wpm = Math.round(inWin.length / (dur / 60));
      if (wpm >= 150) reasons.push(`Fast, dense speech (${wpm} words/min)`);
      else if (wpm >= 105) reasons.push(`Steady speech (${wpm} words/min)`);
      else if (inWin.length) reasons.push(`Clear speech (${wpm} words/min)`);
      speechScore = Math.round(100 * clamp01(wpm / 170));
      const first = sentences.find(s => s.start >= c.start - 0.01 && s.start < c.start + 6) ||
                    sentences.find(s => s.end > c.start && s.start < c.end);
      if (first) {
        hook = first.text;
        if (/\?\s*$/.test(first.text) || /^(what|why|how|did|do|can|is|are)\b/i.test(first.text)) reasons.push('Opens with a question — a natural hook');
        else if (/\d/.test(first.text)) reasons.push('Opens with a specific number or fact');
        else if (HOOK_WORDS.some(h => first.text.toLowerCase().includes(h))) reasons.push('Opens with a high-curiosity line');
        else reasons.push('Strong opening line');
        // Hook score: opening-line text signals + a loud opening burst
        // (laughter / applause / emphasis in the first seconds).
        const ha = analyseHookLine(first.text);
        hookScore = ha.score;
        chips.push(...ha.chips);
        let openMax = 0;
        for (let t = Math.floor(c.start); t < Math.min(secs, c.start + 6); t++) openMax = Math.max(openMax, eSec[t]);
        if (openMax >= e95 * 0.92) {
          hookScore = Math.min(1, hookScore + 0.15);
          chips.push('Loud opening burst — laughter, applause or emphasis');
        }
        hookScore = Math.round(100 * hookScore);
      }
      // Auto title: the strongest spoken line in the segment.
      const inSents = sentences.filter(s => s.end > c.start && s.start < c.end);
      let bestSent = first, bestHs = -1;
      for (const s of inSents) {
        const hs = analyseHookLine(s.text).score;
        if (hs > bestHs) { bestHs = hs; bestSent = s; }
      }
      if (bestSent) title = makeTitle(bestSent.text);
      hashtags = extractHashtags(words, c.start, c.end);
    }
    if (!reasons.length) reasons.push('Balanced energy and pacing');
    // Pacing: scene-change rate + how little dead air the window holds.
    const cutsPerMin = cuts / Math.max(1, dur / 60);
    const pacing = Math.round(100 * (0.5 * clamp01(cutsPerMin / 10) + 0.5 * (1 - silenceRatio)));
    const breakdown = {
      total: Math.round(c.score * 100),
      hook: hookScore,
      energy: Math.round(100 * clamp01(eMean / e95)),
      speech: speechScore,
      pacing,
    };
    return {
      id: idx + 1, start: +c.start.toFixed(2), end: +c.end.toFixed(2),
      duration: +dur.toFixed(1), score: +c.score.toFixed(2),
      hook, reasons, wpm, breakdown,
      chips: [...new Set(chips)].slice(0, 4),
      title, hashtags,
    };
  });
}

export function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
