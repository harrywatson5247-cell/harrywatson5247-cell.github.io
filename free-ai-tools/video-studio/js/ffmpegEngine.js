// ffmpegEngine.js — the Photo to Video Studio's ffmpeg.wasm wrapper
// (single-thread core, same proven pattern as the Smart AI Clipper):
// lazy engine load, capability probe (zoompan / xfade / drawtext), an
// audio-stream probe, per-slide segment renders, and the final join
// (concat or xfade + acrossfade, burned-in captions, background music).
//
// Pipeline shape (validated end-to-end against ffmpeg before shipping):
//   1. every slide is rendered to a normalised segment MP4 — same size,
//      30 fps, yuv420p, AAC stereo audio (the clip's own sound, or
//      silence for photos and silent clips), exact planned duration;
//   2. one final pass joins the segments (concat, or xfade/acrossfade
//      when fade transitions are on), burns captions with drawtext,
//      mixes the optional background music and fades the ends.

let ff = null;
let loadPromise = null;
let caps = null; // {zoompan, xfade, drawtext} once probed
let fontReady = false;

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
  const { ASSETS } = window.STUDIO;
  loadPromise = (async () => {
    onStatus && onStatus('Loading video engine (one-time ~32 MB download)…');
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
    // Probe which optional filters this core build actually ships, so the
    // UI never promises a feature the engine cannot do.
    let logs = '';
    const handler = ({ message }) => { logs += message + '\n'; };
    inst.on('log', handler);
    await inst.exec(['-hide_banner', '-filters']);
    inst.off('log', handler);
    caps = {
      zoompan: /\szoompan\s/.test(logs),
      xfade: /\sxfade\s/.test(logs),
      drawtext: /\sdrawtext\s/.test(logs),
    };
    return ff;
  })();
  return loadPromise;
}

export function capabilities() { return caps; }

async function ensureFont() {
  if (fontReady) return;
  const { ASSETS } = window.STUDIO;
  try { await ff.createDir('fonts'); } catch { /* exists */ }
  await ff.writeFile('fonts/DejaVuSans-Bold.ttf', await fetchFile(ASSETS.fontBold));
  fontReady = true;
}

export async function writeInput(name, file) {
  await ff.writeFile(name, await fetchFile(file));
}

// Does the already-written input file carry an audio stream? Probed with
// a bare `-i` run: ffmpeg prints the stream list to the log, then exits
// non-zero because no output was requested — the log is what we read.
export async function probeHasAudio(name) {
  let logs = '';
  const handler = ({ message }) => { logs += message + '\n'; };
  ff.on('log', handler);
  try { await ff.exec(['-hide_banner', '-i', name]); } catch { /* expected */ }
  ff.off('log', handler);
  return /Stream #\d+:\d+.*Audio:/.test(logs);
}

const ENC = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-c:a', 'aac', '-b:a', '128k'];

// Render one slide to a normalised segment file.
// slide: {kind:'image'|'video', inputName, dur, hasAudio}
// opts:  {W, H, kenBurns (bool), kbDir ('in'|'out')}
export async function renderSegment(slide, segName, opts, onProgress) {
  const { W, H } = opts;
  const d = slide.dur;
  const args = [];
  let graph;
  if (slide.kind === 'image') {
    // input 0 = the image, input 1 = generated silence
    if (opts.kenBurns && caps.zoompan) {
      const frames = Math.max(2, Math.round(d * 30));
      const step = (0.30 / (frames - 1)).toFixed(6);
      const z = opts.kbDir === 'out'
        ? `max(1.30-${step}*on,1)`
        : `min(1+${step}*on,1.30)`;
      graph = `[0:v]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=30,format=yuv420p[v]`;
      args.push('-i', slide.inputName);
    } else {
      graph = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,format=yuv420p[v]`;
      args.push('-loop', '1', '-framerate', '30', '-i', slide.inputName);
    }
    args.push('-f', 'lavfi', '-i', 'anullsrc=cl=stereo:r=48000',
      '-filter_complex', graph, '-map', '[v]', '-map', '1:a', '-t', String(d), ...ENC, segName);
  } else {
    const vchain = `trim=duration=${d},setpts=PTS-STARTPTS,scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=30,setsar=1,format=yuv420p`;
    if (slide.hasAudio) {
      graph = `[0:v]${vchain}[v];[0:a]atrim=duration=${d},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[a]`;
      args.push('-i', slide.inputName, '-filter_complex', graph, '-map', '[v]', '-map', '[a]', ...ENC, segName);
    } else {
      graph = `[0:v]${vchain}[v]`;
      args.push('-i', slide.inputName, '-f', 'lavfi', '-i', 'anullsrc=cl=stereo:r=48000',
        '-filter_complex', graph, '-map', '[v]', '-map', '1:a', '-t', String(d), ...ENC, segName);
    }
  }
  const prog = ({ progress }) => { if (onProgress) onProgress(Math.min(1, Math.max(0, progress || 0))); };
  ff.on('progress', prog);
  const rc = await ff.exec(args);
  ff.off('progress', prog);
  if (rc !== 0) throw new Error('Slide render failed (engine exit ' + rc + ')');
}

// Wrap caption text to the lines drawtext will render. ~0.55*fontsize is a
// fair average glyph width for DejaVu Sans Bold; cap at 3 lines.
export function wrapCaption(text, W, H) {
  const fs = Math.round(Math.min(W, H) * 0.047);
  const perLine = Math.max(10, Math.floor(W / (fs * 0.55)));
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > perLine && cur) { lines.push(cur); cur = w; }
    else cur = (cur + ' ' + w).trim();
    if (lines.length === 3) break;
  }
  if (cur && lines.length < 3) lines.push(cur);
  if (lines.length === 3) {
    // signal truncation if words were dropped
    const used = lines.join(' ').split(' ').length;
    if (used < words.length) lines[2] = lines[2].replace(/…?$/, '') + '…';
  }
  return { lines, fs };
}

// Join the segments into the finished video.
// plan: {segs:[names], durs:[s], W, H, transitions:bool,
//        captions:[{text, start, end}] (final-timeline seconds),
//        bgmName|null, bgmVolume (0..1), total}
export async function renderFinal(plan, onProgress) {
  const n = plan.segs.length;
  const args = [];
  plan.segs.forEach(s => args.push('-i', s));
  if (plan.bgmName) args.push('-stream_loop', '-1', '-i', plan.bgmName);
  const parts = [];
  const TD = 0.5; // transition duration
  // ---- video chain
  let vlabel = '[0:v]';
  if (n > 1 && plan.transitions && caps.xfade) {
    let acc = plan.durs[0];
    for (let k = 1; k < n; k++) {
      const out = `[x${k}]`;
      const offset = +(acc - TD).toFixed(3);
      parts.push(`${vlabel}[${k}:v]xfade=transition=fade:duration=${TD}:offset=${offset}${out}`);
      acc = acc + plan.durs[k] - TD;
      vlabel = out;
    }
  } else if (n > 1) {
    const labels = plan.segs.map((_, i) => `[${i}:v]`).join('');
    parts.push(`${labels}concat=n=${n}:v=1:a=0[xn]`);
    vlabel = '[xn]';
  }
  const total = plan.total;
  const vf = [`fade=t=in:st=0:d=0.4`, `fade=t=out:st=${Math.max(0, total - 0.5).toFixed(2)}:d=0.5`];
  const fs = Math.round(Math.min(plan.W, plan.H) * 0.047);
  const margin = Math.round(plan.H * 0.055);
  if (caps.drawtext) {
    for (let i = 0; i < plan.captions.length; i++) {
      const c = plan.captions[i];
      if (!c.text) continue;
      await ensureFont();
      await ff.writeFile(c.file, new TextEncoder().encode(c.text));
      vf.push(`drawtext=fontfile=fonts/DejaVuSans-Bold.ttf:textfile=${c.file}:fontsize=${fs}:fontcolor=white:borderw=2:bordercolor=black@0.6:box=1:boxcolor=black@0.45:boxborderw=18:x=(w-text_w)/2:y=h-th-${margin}:enable='between(t,${c.start.toFixed(2)},${c.end.toFixed(2)})'`);
    }
  }
  vf.push('format=yuv420p');
  parts.push(`${vlabel}${vf.join(',')}[vout]`);
  // ---- audio chain
  let alabel;
  if (n > 1 && plan.transitions && caps.xfade) {
    alabel = '[0:a]';
    for (let k = 1; k < n; k++) {
      const out = `[af${k}]`;
      parts.push(`${alabel}[${k}:a]acrossfade=d=${TD}${out}`);
      alabel = out;
    }
  } else if (n > 1) {
    const labels = plan.segs.map((_, i) => `[${i}:a]`).join('');
    parts.push(`${labels}concat=n=${n}:v=0:a=1[acn]`);
    alabel = '[acn]';
  } else {
    alabel = '[0:a]';
  }
  if (plan.bgmName) {
    const bi = n; // bgm input index
    parts.push(`[${bi}:a]volume=${plan.bgmVolume.toFixed(2)},aresample=48000,aformat=channel_layouts=stereo[bgm]`);
    parts.push(`${alabel}[bgm]amix=inputs=2:duration=first:normalize=0,atrim=0:${total.toFixed(2)},afade=t=out:st=${Math.max(0, total - 1.2).toFixed(2)}:d=1.2[aout]`);
  } else {
    parts.push(`${alabel}afade=t=out:st=${Math.max(0, total - 1.2).toFixed(2)}:d=1.2,aresample=48000,aformat=channel_layouts=stereo[aout]`);
  }
  args.push('-filter_complex', parts.join(';'), '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '21', '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart', 'studio_out.mp4');
  const prog = ({ progress }) => { if (onProgress) onProgress(Math.min(1, Math.max(0, progress || 0))); };
  ff.on('progress', prog);
  const rc = await ff.exec(args);
  ff.off('progress', prog);
  // caption text files are single-use; clean them up
  for (const c of plan.captions) { if (c.file) { try { await ff.deleteFile(c.file); } catch { /* gone */ } } }
  if (rc !== 0) throw new Error('Final render failed (engine exit ' + rc + ')');
  const data = await ff.readFile('studio_out.mp4');
  try { await ff.deleteFile('studio_out.mp4'); } catch { /* gone */ }
  return new Blob([data.buffer], { type: 'video/mp4' });
}

export async function deleteFiles(names) {
  for (const nm of names) { try { await ff.deleteFile(nm); } catch { /* gone */ } }
}
