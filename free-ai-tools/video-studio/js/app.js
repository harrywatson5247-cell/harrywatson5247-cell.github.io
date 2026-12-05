// Photo to Video Studio — UI logic.
// State: an ordered list of slides (photos and short clips), per-slide
// captions and photo durations, global settings (aspect, Ken Burns,
// fades, background music). Two engines share that state:
//   - the Preview: a pure HTML/CSS/JS player (no downloads, instant);
//   - the Export: ffmpeg.wasm via ./ffmpegEngine.js (lazy-loaded only
//     when Export is pressed).
// Files never leave the device in either mode.

import { loadEngine, capabilities, writeInput, probeHasAudio, renderSegment, renderFinal, wrapCaption, deleteFiles } from './ffmpegEngine.js';

const MAX_ITEMS = 12;
const MAX_CLIP_SECONDS = 10;
const ASPECTS = { '9:16': [1080, 1920], '1:1': [1080, 1080], '16:9': [1920, 1080] };
const IMG_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const VID_TYPES = ['video/mp4', 'video/quicktime'];

const $ = id => document.getElementById(id);
const els = {
  drop: $('drop'), fileInput: $('fileInput'), addMsg: $('addMsg'),
  slidesWrap: $('slidesWrap'), emptyMsg: $('emptyMsg'), totalLine: $('totalLine'),
  aspectSel: $('aspectSel'), kbToggle: $('kbToggle'), transToggle: $('transToggle'),
  bgmInput: $('bgmInput'), bgmPick: $('bgmPick'), bgmName: $('bgmName'),
  bgmVol: $('bgmVol'), bgmVolVal: $('bgmVolVal'), bgmRemove: $('bgmRemove'),
  stage: $('stage'), layers: $('layers'), capOverlay: $('capOverlay'),
  playBtn: $('playBtn'), restartBtn: $('restartBtn'), pvBar: $('pvBar'), pvLabel: $('pvLabel'),
  exportBtn: $('exportBtn'), expWrap: $('expWrap'), expBar: $('expBar'),
  expStatus: $('expStatus'), resultWrap: $('resultWrap'), resultVideo: $('resultVideo'),
  downloadBtn: $('downloadBtn'), sizeWarn: $('sizeWarn'),
};

let slides = [];   // {id, kind, file, url, name, caption, dur, clipDur}
let bgm = null;    // {file, url, name}
let bgmAudio = null; // <audio> element for preview
let nextId = 1;
let exporting = false;

// ---------- helpers ----------
function fmtTime(s) {
  s = Math.max(0, Math.round(s));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function slideDur(sl) {
  if (sl.kind === 'image') return sl.dur;
  return Math.min(sl.clipDur || MAX_CLIP_SECONDS, MAX_CLIP_SECONDS);
}
function transitionsOn() { return els.transToggle.checked && slides.length > 1; }
function timeline() {
  // start/end of each slide on the final timeline (fades overlap by 0.5s)
  const trans = transitionsOn();
  const starts = [], ends = [];
  let acc = 0;
  slides.forEach((sl, i) => {
    const start = acc - (trans ? 0.5 * i : 0);
    starts.push(start); ends.push(start + slideDur(sl));
    acc += slideDur(sl);
  });
  return { starts, ends, total: slides.length ? ends[ends.length - 1] : 0, trans };
}
function totalBytes() {
  return slides.reduce((a, s) => a + (s.file.size || 0), 0) + (bgm ? bgm.file.size || 0 : 0);
}
function extOf(file, kind) {
  const m = /\.([a-z0-9]{2,5})$/i.exec(file.name || '');
  if (m) return m[1].toLowerCase();
  if (kind === 'image') return file.type === 'image/png' ? 'png' : file.type === 'image/webp' ? 'webp' : 'jpg';
  return file.type === 'video/quicktime' ? 'mov' : 'mp4';
}

// ---------- intake ----------
function classify(file) {
  if (IMG_TYPES.includes(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name)) return 'image';
  if (VID_TYPES.includes(file.type) || /\.(mp4|mov)$/i.test(file.name)) return 'video';
  return null;
}
function addFiles(fileList) {
  const files = [...fileList];
  let added = 0, skipped = [];
  for (const file of files) {
    const kind = classify(file);
    if (!kind) { skipped.push(file.name + ' (not a JPG/PNG/WebP image or MP4/MOV clip)'); continue; }
    if (slides.length >= MAX_ITEMS) { skipped.push(file.name + ' (12-item limit reached)'); continue; }
    const sl = {
      id: nextId++, kind, file, name: file.name,
      url: URL.createObjectURL(file), caption: '', dur: 3, clipDur: null,
    };
    slides.push(sl); added++;
    if (kind === 'video') {
      const v = document.createElement('video');
      v.preload = 'metadata'; v.muted = true; v.src = sl.url;
      v.onloadedmetadata = () => {
        if (isFinite(v.duration) && v.duration > 0) { sl.clipDur = v.duration; renderSlides(); updateTotals(); }
      };
    }
  }
  els.addMsg.textContent = (added ? `Added ${added} item${added > 1 ? 's' : ''}. ` : '')
    + (skipped.length ? 'Skipped: ' + skipped.join('; ') + '.' : '');
  renderSlides(); updateTotals(); rebuildPreview();
}
els.drop.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => { addFiles(els.fileInput.files); els.fileInput.value = ''; });
['dragenter', 'dragover'].forEach(ev => els.drop.addEventListener(ev, e => { e.preventDefault(); els.drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => els.drop.addEventListener(ev, e => { e.preventDefault(); els.drop.classList.remove('over'); }));
els.drop.addEventListener('drop', e => addFiles(e.dataTransfer.files));

// ---------- slide list ----------
function renderSlides() {
  els.emptyMsg.style.display = slides.length ? 'none' : '';
  els.slidesWrap.innerHTML = slides.map((sl, i) => {
    const thumb = sl.kind === 'image'
      ? `<img src="${sl.url}" alt="">`
      : `<video src="${sl.url}" preload="metadata" muted playsinline></video>`;
    const durCtl = sl.kind === 'image'
      ? `<label>Show for <select data-dur="${sl.id}">${[2, 3, 4, 5].map(d =>
          `<option value="${d}"${d === sl.dur ? ' selected' : ''}>${d}s</option>`).join('')}</select></label>`
      : `<span class="small">${sl.clipDur ? `Clip ${sl.clipDur.toFixed(1)}s — uses first ${slideDur(sl).toFixed(1)}s` : 'Clip — uses up to first 10s'}</span>`;
    return `<div class="st-slide">
      <div class="st-thumb">${thumb}<span class="st-num">${i + 1}</span></div>
      <div class="st-main">
        <div class="st-name" title="${sl.name.replace(/"/g, '&quot;')}">${sl.name}</div>
        <input type="text" data-cap="${sl.id}" maxlength="90" placeholder="Caption for this slide (optional)" value="${sl.caption.replace(/"/g, '&quot;')}">
        <div class="st-row">${durCtl}
          <span class="st-btns">
            <button type="button" data-move="${sl.id}|-1" ${i === 0 ? 'disabled' : ''} aria-label="Move earlier">◀</button>
            <button type="button" data-move="${sl.id}|1" ${i === slides.length - 1 ? 'disabled' : ''} aria-label="Move later">▶</button>
            <button type="button" data-del="${sl.id}" aria-label="Remove slide">✕</button>
          </span>
        </div>
      </div>
    </div>`;
  }).join('');
  els.slidesWrap.querySelectorAll('[data-cap]').forEach(inp => inp.addEventListener('input', () => {
    const sl = slides.find(s => s.id === +inp.dataset.cap); if (sl) { sl.caption = inp.value; refreshCaptionOverlay(); }
  }));
  els.slidesWrap.querySelectorAll('[data-dur]').forEach(sel => sel.addEventListener('change', () => {
    const sl = slides.find(s => s.id === +sel.dataset.dur); if (sl) { sl.dur = +sel.value; updateTotals(); stopPreview(); }
  }));
  els.slidesWrap.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', () => {
    const [id, dir] = b.dataset.move.split('|');
    const i = slides.findIndex(s => s.id === +id); const j = i + (+dir);
    if (i < 0 || j < 0 || j >= slides.length) return;
    [slides[i], slides[j]] = [slides[j], slides[i]];
    renderSlides(); updateTotals(); rebuildPreview();
  }));
  els.slidesWrap.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => {
    const i = slides.findIndex(s => s.id === +b.dataset.del);
    if (i < 0) return;
    URL.revokeObjectURL(slides[i].url); slides.splice(i, 1);
    renderSlides(); updateTotals(); rebuildPreview();
  }));
}
function updateTotals() {
  const { total } = timeline();
  els.totalLine.textContent = slides.length
    ? `${slides.length} item${slides.length > 1 ? 's' : ''} · finished video ≈ ${fmtTime(total)} (${total.toFixed(1)}s)`
    : '';
  const mb = totalBytes() / 1048576;
  els.sizeWarn.textContent = mb > 200
    ? `Heads-up: your files total ${mb.toFixed(0)} MB. Rendering happens on this device, so very large files can be slow or run out of memory — smaller clips work best.`
    : '';
}

// ---------- settings ----------
function aspectDims() { return ASPECTS[els.aspectSel.value] || ASPECTS['9:16']; }
els.aspectSel.addEventListener('change', () => { layoutStage(); stopPreview(); });
els.kbToggle.addEventListener('change', () => stopPreview());
els.transToggle.addEventListener('change', () => { updateTotals(); stopPreview(); });
els.bgmPick.addEventListener('click', () => els.bgmInput.click());
els.bgmInput.addEventListener('change', () => {
  const f = els.bgmInput.files[0]; els.bgmInput.value = '';
  if (!f) return;
  if (!/^(audio\/|\.(mp3|m4a|wav)$)/i.test(f.type + ' ' + f.name)) {
    els.bgmName.textContent = 'That file does not look like audio (MP3, M4A or WAV) — not added.';
    return;
  }
  if (bgm) URL.revokeObjectURL(bgm.url);
  bgm = { file: f, url: URL.createObjectURL(f), name: f.name };
  els.bgmName.textContent = f.name;
  els.bgmRemove.style.display = '';
  if (bgmAudio) { bgmAudio.pause(); bgmAudio = null; }
  updateTotals();
});
els.bgmRemove.addEventListener('click', () => {
  if (bgm) URL.revokeObjectURL(bgm.url);
  bgm = null; els.bgmName.textContent = 'No music added — the video keeps the clips’ own sound.';
  els.bgmRemove.style.display = 'none';
  if (bgmAudio) { bgmAudio.pause(); bgmAudio = null; }
  updateTotals();
});
els.bgmVol.addEventListener('input', () => {
  els.bgmVolVal.textContent = els.bgmVol.value + '%';
  if (bgmAudio) bgmAudio.volume = els.bgmVol.value / 100;
});

// ---------- preview ----------
const pv = { playing: false, t: 0, raf: 0, lastTs: 0, active: -1, kbAnims: new Map() };
function layoutStage() {
  const [W, H] = aspectDims();
  const ratio = W / H;
  els.stage.style.aspectRatio = W + ' / ' + H;
  els.stage.style.width = 'min(100%, ' + (58 * ratio).toFixed(2) + 'vh)';
  els.capOverlay.style.fontSize = Math.max(13, els.stage.clientWidth * 0.047) + 'px';
}
window.addEventListener('resize', () => { els.capOverlay.style.fontSize = Math.max(13, els.stage.clientWidth * 0.047) + 'px'; });

function rebuildPreview() {
  stopPreview();
  els.layers.innerHTML = slides.map((sl, i) => {
    const media = sl.kind === 'image'
      ? `<img src="${sl.url}" alt="">`
      : `<video src="${sl.url}" playsinline preload="auto"></video>`;
    return `<div class="st-layer" data-layer="${i}">${media}</div>`;
  }).join('');
  layoutStage();
  paintPreview(0);
}
function layerEls() { return [...els.layers.querySelectorAll('.st-layer')]; }
function startKenBurns(i) {
  if (!els.kbToggle.checked) return;
  const layer = layerEls()[i]; if (!layer) return;
  const img = layer.querySelector('img'); if (!img) return;
  const dur = slideDur(slides[i]) * 1000 + (transitionsOn() ? 500 : 0);
  const from = i % 2 === 0 ? 1 : 1.13, to = i % 2 === 0 ? 1.13 : 1;
  const anim = img.animate(
    [{ transform: `scale(${from})` }, { transform: `scale(${to})` }],
    { duration: dur, easing: 'linear', fill: 'forwards' });
  pv.kbAnims.set(i, anim);
}
function paintPreview(t) {
  const { starts, ends, total, trans } = timeline();
  const layers = layerEls();
  let current = -1;
  layers.forEach((layer, i) => {
    let op = 0;
    if (t >= starts[i] && t <= ends[i]) {
      op = 1;
      if (trans && i > 0 && t < starts[i] + 0.5) op = Math.max(0, (t - starts[i]) / 0.5);
      current = i;
    }
    layer.style.opacity = op.toFixed(3);
    layer.style.zIndex = String(i + 1);
    const v = layer.querySelector('video');
    if (v) {
      if (op > 0 && pv.playing) {
        if (v.paused) { try { v.currentTime = Math.max(0, t - starts[i]); } catch { /* not ready */ } v.play().catch(() => {}); }
      } else if (!v.paused) v.pause();
    }
  });
  if (current !== pv.active) {
    pv.active = current;
    if (current >= 0 && pv.playing) startKenBurns(current);
  }
  // caption of the slide that most recently started
  let capIdx = -1;
  starts.forEach((s, i) => { if (t >= s) capIdx = i; });
  const capText = capIdx >= 0 && t <= ends[capIdx] ? (slides[capIdx].caption || '').trim() : '';
  els.capOverlay.textContent = capText;
  els.capOverlay.style.display = capText ? '' : 'none';
  els.pvBar.style.width = total ? Math.min(100, (t / total) * 100) + '%' : '0%';
  els.pvLabel.textContent = slides.length
    ? `${fmtTime(t)} / ${fmtTime(total)}${current >= 0 ? ' · Slide ' + (current + 1) + ' of ' + slides.length : ''}`
    : 'Add photos or clips to preview your video.';
}
function refreshCaptionOverlay() { paintPreview(pv.t); }
function tick(ts) {
  if (!pv.playing) return;
  const dt = (ts - pv.lastTs) / 1000; pv.lastTs = ts;
  pv.t += dt;
  const { total } = timeline();
  if (pv.t >= total) { stopPreview(); paintPreview(0); return; }
  paintPreview(pv.t);
  pv.raf = requestAnimationFrame(tick);
}
function playPreview() {
  if (!slides.length || pv.playing) return;
  const { total } = timeline();
  if (pv.t >= total) pv.t = 0;
  pv.playing = true; pv.lastTs = performance.now();
  els.playBtn.textContent = '❚❚ Pause';
  if (bgm) {
    if (!bgmAudio) { bgmAudio = new Audio(bgm.url); bgmAudio.loop = true; }
    bgmAudio.volume = els.bgmVol.value / 100;
    try { bgmAudio.currentTime = pv.t % (bgmAudio.duration || pv.t || 1); } catch { /* not ready */ }
    bgmAudio.play().catch(() => {});
  }
  pv.raf = requestAnimationFrame(tick);
}
function stopPreview() {
  pv.playing = false; pv.active = -1;
  cancelAnimationFrame(pv.raf);
  pv.kbAnims.forEach(a => { try { a.cancel(); } catch { /* done */ } });
  pv.kbAnims.clear();
  layerEls().forEach(l => { const v = l.querySelector('video'); if (v && !v.paused) v.pause(); });
  if (bgmAudio) bgmAudio.pause();
  els.playBtn.textContent = '▶ Play preview';
}
els.playBtn.addEventListener('click', () => { pv.playing ? stopPreview() : playPreview(); });
els.restartBtn.addEventListener('click', () => { stopPreview(); pv.t = 0; paintPreview(0); });

// ---------- export ----------
function setProgress(frac, text) {
  els.expBar.style.width = Math.round(frac * 100) + '%';
  if (text) els.expStatus.textContent = text;
}
els.exportBtn.addEventListener('click', async () => {
  if (exporting) return;
  if (!slides.length) { els.expWrap.style.display = ''; setProgress(0, 'Add at least one photo or clip first.'); return; }
  exporting = true;
  stopPreview();
  els.exportBtn.disabled = true;
  els.resultWrap.style.display = 'none';
  els.expWrap.style.display = '';
  setProgress(0, 'Starting…');
  const cleanup = [];
  try {
    await loadEngine(t => setProgress(0.02, t));
    const caps = capabilities() || {};
    const [W, H] = aspectDims();
    const wantTrans = els.transToggle.checked;
    const useTrans = wantTrans && slides.length > 1 && !!caps.xfade;
    if (wantTrans && slides.length > 1 && !caps.xfade) {
      setProgress(0.03, 'This browser’s engine has no fade filter — exporting with straight cuts instead.');
      await new Promise(r => setTimeout(r, 1200));
    }
    const wantCaps = slides.some(s => s.caption.trim());
    if (wantCaps && !caps.drawtext) {
      setProgress(0.03, 'This browser’s engine cannot burn captions — exporting without them.');
      await new Promise(r => setTimeout(r, 1200));
    }
    // write inputs + probe clip audio
    const jobs = [];
    for (let i = 0; i < slides.length; i++) {
      const sl = slides[i];
      const inputName = `in_${i}.${extOf(sl.file, sl.kind)}`;
      setProgress(0.04, `Preparing ${i + 1} of ${slides.length}: ${sl.name}`);
      await writeInput(inputName, sl.file);
      cleanup.push(inputName);
      let hasAudio = false;
      if (sl.kind === 'video') hasAudio = await probeHasAudio(inputName);
      jobs.push({ kind: sl.kind, inputName, dur: slideDur(sl), hasAudio });
    }
    // render segments (first 70% of the bar)
    const segNames = [];
    for (let i = 0; i < jobs.length; i++) {
      const seg = `seg_${i}.mp4`; segNames.push(seg); cleanup.push(seg);
      await renderSegment(jobs[i], seg,
        { W, H, kenBurns: els.kbToggle.checked, kbDir: i % 2 === 0 ? 'in' : 'out' },
        f => setProgress(0.05 + 0.65 * ((i + f) / jobs.length),
          `Building slide ${i + 1} of ${jobs.length}…`));
    }
    // final timeline + caption windows
    const starts = [], ends = [];
    let acc = 0;
    jobs.forEach((j, i) => {
      const st = acc - (useTrans ? 0.5 * i : 0);
      starts.push(st); ends.push(st + j.dur); acc += j.dur;
    });
    const total = ends[ends.length - 1];
    const captions = [];
    slides.forEach((sl, i) => {
      const text = sl.caption.trim();
      if (!text || !caps.drawtext) return;
      const { lines } = wrapCaption(text, W, H);
      captions.push({ text: lines.join('\n'), file: `cap_${i}.txt`, start: Math.max(0, starts[i]), end: Math.min(total, ends[i]) });
    });
    let bgmName = null;
    if (bgm) {
      bgmName = 'bgm_in.' + extOf(bgm.file, 'audio');
      await writeInput(bgmName, bgm.file);
      cleanup.push(bgmName);
    }
    setProgress(0.72, 'Joining everything into your video…');
    const blob = await renderFinal({
      segs: segNames, durs: jobs.map(j => j.dur), W, H,
      transitions: useTrans, captions, bgmName,
      bgmVolume: els.bgmVol.value / 100, total,
    }, f => setProgress(0.72 + 0.27 * f, 'Joining everything into your video…'));
    setProgress(1, 'Done — your video is ready below.');
    const url = URL.createObjectURL(blob);
    els.resultVideo.src = url;
    els.downloadBtn.href = url;
    els.resultWrap.style.display = '';
    els.resultWrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (err) {
    setProgress(0, 'Something went wrong: ' + (err && err.message ? err.message : err)
      + ' — your files are untouched. Try fewer/smaller files, or a desktop browser.');
  } finally {
    if (cleanup.length) { try { await deleteFiles(cleanup); } catch { /* best effort */ } }
    exporting = false;
    els.exportBtn.disabled = false;
  }
});

// ---------- init ----------
renderSlides(); updateTotals(); rebuildPreview();
