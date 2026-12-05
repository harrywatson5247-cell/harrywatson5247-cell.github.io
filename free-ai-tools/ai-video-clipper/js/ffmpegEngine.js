// ffmpegEngine.js — the ffmpeg.wasm (single-thread core) wrapper:
// lazy engine load, capability probe (which filters this core ships),
// silence detection, and the full export pipeline (trim → optional silence
// cuts → crop/reframe → scale → fades → loudness → optional caption burn →
// optional title overlay).

import { buildASS, keepRangesFromSilences, remapWords } from './captions.js';

let ff = null;
let loadPromise = null;
let caps = null; // {ass, drawtext, loudnorm} once probed
let fontsReady = false;

// Minimal local replacements for @ffmpeg/util (its 0.12.2 UMD build throws
// "exports is not defined" in browsers, so we do not depend on it).
async function toBlobURL(url, type) {
  // Retried: large CDN downloads (the 32 MB core) occasionally drop a
  // connection on flaky networks; a fresh attempt almost always succeeds.
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error('Failed to fetch ' + url);
      const blob = await resp.blob();
      return URL.createObjectURL(new Blob([blob], { type }));
    } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 800 * (attempt + 1))); }
  }
  throw lastErr;
}
async function fetchFile(input) {
  if (typeof input === 'string') {
    const resp = await fetch(input);
    if (!resp.ok) throw new Error('Failed to fetch ' + input);
    return new Uint8Array(await resp.arrayBuffer());
  }
  if (input instanceof Blob) return new Uint8Array(await input.arrayBuffer());
  return input;
}

async function loadScriptOnce(src) {
  if ([...document.scripts].some(s => s.src === src)) return;
  await new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('Failed to load ' + src));
    document.head.appendChild(s);
  });
}

export async function loadEngine(onStatus) {
  if (ff) return ff;
  if (loadPromise) return loadPromise;
  const { ASSETS } = window.CLIPPER;
  loadPromise = (async () => {
    onStatus && onStatus('Loading video engine (one-time download)…');
    await loadScriptOnce(ASSETS.ffmpegLib);
    const { FFmpeg } = window.FFmpegWASM;
    const inst = new FFmpeg();
    await inst.load({
      // No classWorkerURL: the library locates its worker chunk next to the
      // ffmpeg.js script itself (they ship side by side in dist/umd).
      coreURL: await toBlobURL(ASSETS.ffmpegCoreJS, 'text/javascript'),
      wasmURL: await toBlobURL(ASSETS.ffmpegCoreWasm, 'application/wasm'),
    });
    ff = inst;
    // Probe which optional filters this core build actually ships, so the UI
    // never promises a feature the engine cannot do.
    let logs = '';
    const handler = ({ message }) => { logs += message + '\n'; };
    inst.on('log', handler);
    await inst.exec(['-hide_banner', '-filters']);
    inst.off('log', handler);
    caps = {
      ass: /\sass\s/.test(logs),
      drawtext: /\sdrawtext\s/.test(logs),
      loudnorm: /\sloudnorm\s/.test(logs),
    };
    return ff;
  })();
  return loadPromise;
}

export function capabilities() { return caps; }

async function ensureFonts() {
  if (fontsReady) return;
  const { ASSETS } = window.CLIPPER;
  try { await ff.createDir('fonts'); } catch { /* exists */ }
  await ff.writeFile('fonts/DejaVuSans-Bold.ttf', await fetchFile(ASSETS.fontBold));
  await ff.writeFile('fonts/DejaVuSans.ttf', await fetchFile(ASSETS.fontRegular));
  fontsReady = true;
}

// Run silencedetect over [start,end] of the already-written input file.
// Returns [{start,end}] in SEGMENT-relative seconds.
export async function detectSilences(inputName, start, dur, minDur = 1.2) {
  let logs = '';
  const handler = ({ message }) => { logs += message + '\n'; };
  ff.on('log', handler);
  await ff.exec(['-ss', String(start), '-i', inputName, '-t', String(dur),
    '-vn', '-af', `silencedetect=noise=-45dB:d=${minDur}`, '-f', 'null', '-']);
  ff.off('log', handler);
  const silences = [];
  let cur = null;
  for (const line of logs.split('\n')) {
    let m = line.match(/silence_start:\s*([\d.]+)/);
    if (m) cur = { start: parseFloat(m[1]), end: dur };
    m = line.match(/silence_end:\s*([\d.]+)/);
    if (m && cur) { cur.end = parseFloat(m[1]); silences.push(cur); cur = null; }
  }
  if (cur) silences.push(cur);
  return silences.filter(s => s.end - s.start > 0.05);
}

// Build the -filter_complex graph for one export.
// job: { start, dur, keepRanges|null, crop|null|{w,h,x,y}, outW, outH,
//        captionAss|null, title|null, withAudio }
export function buildGraph(job) {
  const parts = [];
  const multi = job.keepRanges && job.keepRanges.length > 1;
  if (multi) {
    job.keepRanges.forEach(([s, e], i) => {
      parts.push(`[0:v]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[v${i}]`);
      parts.push(`[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[a${i}]`);
    });
    const labels = job.keepRanges.map((_, i) => `[v${i}][a${i}]`).join('');
    parts.push(`${labels}concat=n=${job.keepRanges.length}:v=1:a=1[vc][ac]`);
  } else {
    parts.push('[0:v]null[vc]');
    parts.push('[0:a]anull[ac]');
  }
  // video chain
  const vf = [];
  if (job.crop) vf.push(`crop=${job.crop.w}:${job.crop.h}:${job.crop.x}:${job.crop.y}`);
  if (job.outW && job.outH) vf.push(`scale=${job.outW}:${job.outH}`);
  vf.push('setsar=1');
  const total = job.totalDur;
  vf.push(`fade=t=in:st=0:d=0.4`);
  vf.push(`fade=t=out:st=${Math.max(0, total - 0.5).toFixed(2)}:d=0.5`);
  if (job.captionAss) vf.push(`ass=${job.captionAss}:fontsdir=fonts`);
  if (job.title && caps?.drawtext) {
    const t = job.title.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
    vf.push(`drawtext=fontfile=fonts/DejaVuSans-Bold.ttf:text='${t}':fontsize=64:fontcolor=white:borderw=3:bordercolor=black:x=(w-text_w)/2:y=110`);
  }
  vf.push('format=yuv420p');
  parts.push(`[vc]${vf.join(',')}[vout]`);
  // audio chain
  const af = [];
  if (caps?.loudnorm) af.push('loudnorm=I=-14:TP=-1:LRA=11');
  af.push('aformat=sample_rates=48000:channel_layouts=stereo');
  af.push('afade=t=in:st=0:d=0.25');
  af.push(`afade=t=out:st=${Math.max(0, total - 0.5).toFixed(2)}:d=0.5`);
  parts.push(`[ac]${af.join(',')}[aout]`);
  return parts.join(';');
}

// Export one clip. opts: { file, inputName, start, end, format:{outW,outH,crop},
//   words|null (absolute-time words), captionPreset|null, trimSilence:bool,
//   title, onProgress, onStatus }
// Returns { blob, meta }.
export async function exportClip(opts) {
  const inst = await loadEngine(opts.onStatus);
  const segDur = +(opts.end - opts.start).toFixed(3);
  // input is written once per source file by app.js and reused across exports
  if (!opts.inputAlreadyWritten) {
    opts.onStatus && opts.onStatus('Preparing video…');
    await inst.writeFile(opts.inputName, await fetchFile(opts.file));
  }
  let keepRanges = null, removed = 0;
  if (opts.trimSilence) {
    opts.onStatus && opts.onStatus('Finding dead air to trim…');
    try {
      const sil = await detectSilences(opts.inputName, opts.start, segDur, 1.2);
      const res = keepRangesFromSilences(segDur, sil, 1.2, 0.3);
      // Skip dead-air removal when the silence found is negligible (under
      // ~1s and under 5% of the segment): one straight encode is faster
      // and avoids pointless cuts. The main encode is a single
      // filter-graph pass either way — there is no second encode.
      const negligible = res.removed < Math.max(1.0, segDur * 0.05);
      if (!negligible && res.ranges.length > 1) { keepRanges = res.ranges; removed = res.removed; }
    } catch { /* silence trim is best-effort */ }
  }
  const totalDur = keepRanges ? keepRanges.reduce((a, [s, e]) => a + (e - s), 0) : segDur;

  let captionAss = null;
  if (opts.captionPreset && opts.words && caps?.ass) {
    await ensureFonts();
    let words = opts.words
      .filter(w => w.start >= opts.start - 0.01 && w.start < opts.end)
      .map(w => ({ text: w.text, start: w.start - opts.start, end: Math.min(w.end, opts.end) - opts.start }));
    if (keepRanges) words = remapWords(words, keepRanges);
    if (words.length) {
      captionAss = 'cap_' + Math.random().toString(36).slice(2, 8) + '.ass';
      const assText = buildASS(words, opts.captionPreset);
      await inst.writeFile(captionAss, new TextEncoder().encode(assText));
    }
  }
  if (opts.title && caps?.drawtext) await ensureFonts();

  const job = {
    keepRanges, crop: opts.format.crop || null,
    outW: opts.format.outW, outH: opts.format.outH,
    captionAss, title: opts.title || null, totalDur,
  };
  const graph = buildGraph(job);
  const outName = 'out_' + Math.random().toString(36).slice(2, 8) + '.mp4';
  const args = ['-ss', String(opts.start), '-i', opts.inputName, '-t', String(segDur),
    '-filter_complex', graph, '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '21', '-c:a', 'aac', '-b:a', '160k', outName];
  const progHandler = ({ progress }) => {
    if (opts.onProgress) opts.onProgress(Math.min(1, Math.max(0, progress || 0)));
  };
  inst.on('progress', progHandler);
  opts.onStatus && opts.onStatus('Rendering your Short…');
  const rc = await inst.exec(args);
  inst.off('progress', progHandler);
  if (captionAss) { try { await inst.deleteFile(captionAss); } catch {} }
  if (rc !== 0) throw new Error('Render failed (engine exit ' + rc + ')');
  const data = await inst.readFile(outName);
  try { await inst.deleteFile(outName); } catch {}
  const blob = new Blob([data.buffer], { type: 'video/mp4' });
  return {
    blob,
    meta: {
      duration: +totalDur.toFixed(1),
      silenceRemoved: +removed.toFixed(1),
      captions: !!captionAss,
      outW: opts.format.outW, outH: opts.format.outH,
    },
  };
}
