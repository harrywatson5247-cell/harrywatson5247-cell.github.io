// app.js — Smart AI Clipper UI orchestration.
// Flow: load a video → (Quick scan | Auto AI analysis) → EVERY qualifying
// moment is listed → export one, several, or all as polished vertical Shorts.

import { decodeAudio, toWhisperAudio, energyFromSamples, sceneCurve, buildCandidates, sentencesFromWords, fmtTime } from './detect.js';
import { loadTranscriber, transcribe } from './transcribe.js';
import { sampleFaceTrack, cropRect } from './reframe.js';
import { loadEngine, exportClip, capabilities } from './ffmpegEngine.js';
import { PRESETS } from './captions.js';

const $ = id => document.getElementById(id);
const state = {
  file: null, url: null, duration: 0, vw: 0, vh: 0,
  audioBuffer: null, audio16: null, energy: null, scenes: null,
  words: null, sentences: null, candidates: [],
  inputName: null, inputWritten: false,
  busy: false, previewEnd: null, previewCand: null,
};

function setStatus(msg, isError) {
  const el = $('status');
  el.textContent = msg || '';
  el.className = 'status' + (isError ? ' err' : '');
}
function logLine(msg) {
  const el = $('log');
  const div = document.createElement('div');
  div.textContent = msg;
  el.prepend(div);
}

// ---------------- file loading ----------------
async function loadFile(file) {
  if (!file) return;
  if (state.url) URL.revokeObjectURL(state.url);
  Object.assign(state, {
    file, url: URL.createObjectURL(file), words: null, sentences: null,
    candidates: [], inputWritten: false, audioBuffer: null, audio16: null,
    energy: null, scenes: null, previewCand: null,
  });
  state.inputName = 'input.' + (file.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '');
  const v = $('preview');
  v.src = state.url;
  await new Promise(res => { v.onloadedmetadata = res; });
  state.duration = v.duration; state.vw = v.videoWidth; state.vh = v.videoHeight;
  $('fileMeta').textContent = `${file.name} — ${fmtTime(state.duration)} long, ${state.vw}×${state.vh}, ${(file.size / 1048576).toFixed(1)} MB`;
  $('step2').style.display = 'block';
  $('manualPanel').style.display = 'block';
  const end = $('mEnd'), start = $('mStart');
  for (const el of [start, end, $('mStartR'), $('mEndR')]) el.max = state.duration.toFixed(1);
  end.value = Math.min(30, state.duration).toFixed(1); $('mEndR').value = end.value;
  start.value = '0'; $('mStartR').value = '0';
  manualLength();
  renderCandidates();
  setStatus('Video loaded. Run a Quick scan, or load the AI model for Auto mode with captions.');
  // Decode audio in the background (needed by both scan paths).
  try {
    state.audioBuffer = await decodeAudio(file);
  } catch {
    state.audioBuffer = null;
    logLine('No usable audio track found — detection will use scene changes only, and captions will not be available.');
  }
}

// ---------------- analysis ----------------
// Fast signals first: energy is measured on the 16 kHz mono downsample and
// scenes are sampled sparsely (~every 2s), so candidate segments exist
// within seconds — before any model download or transcription.
async function ensureEnergyScenes(onProgress) {
  if (!state.energy) {
    if (state.audioBuffer) {
      if (!state.audio16) state.audio16 = await toWhisperAudio(state.audioBuffer);
      state.energy = energyFromSamples(state.audio16, 16000);
    } else state.energy = new Float32Array(Math.ceil(state.duration * 4));
  }
  if (!state.scenes) {
    state.scenes = await sceneCurve($('preview'), state.url, state.duration, onProgress);
  }
}

async function quickScan() {
  if (!state.file || state.busy) return;
  state.busy = true;
  try {
    setStatus('Analyzing audio…');
    await ensureEnergyScenes(p => setStatus(`Scanning scenes… ${Math.round(p * 100)}%`));
    setStatus('Finding strong moments…');
    state.candidates = buildCandidates({
      duration: state.duration, energy: state.energy, scenes: state.scenes,
      words: state.words, sentences: state.sentences,
    });
    renderCandidates();
    setStatus(state.candidates.length
      ? `Found ${state.candidates.length} strong moment${state.candidates.length > 1 ? 's' : ''}.`
      : 'No moments cleared the quality bar in this video. Try the AI analysis, or use Manual mode.');
  } catch (e) { setStatus('Scan failed: ' + e.message, true); }
  state.busy = false;
}

async function autoAnalyze() {
  if (!state.file || state.busy) return;
  if (!state.audioBuffer) { setStatus('This video has no audio track to transcribe. Use a Quick scan or Manual mode.', true); return; }
  state.busy = true;
  const modelKey = $('modelSel').value;
  const model = window.CLIPPER.MODELS[modelKey];
  try {
    // Stage 1 — fast signals first: candidates appear before any download.
    setStatus('Analyzing audio…');
    await ensureEnergyScenes(p => setStatus(`Scanning scenes… ${Math.round(p * 100)}%`));
    setStatus('Finding strong moments…');
    const fast = buildCandidates({
      duration: state.duration, energy: state.energy, scenes: state.scenes,
      words: null, sentences: null,
    });
    state.candidates = fast;
    renderCandidates();
    // Stage 2 — Whisper transcribes ONLY the candidate segments, not the
    // whole video. That is the single biggest speedup in Auto mode.
    setStatus(`Downloading the ${model.label} model (~${model.sizeMB} MB, one time — your browser caches it)…`);
    await loadTranscriber(modelKey, p => {
      if (p.total) setStatus(`Downloading model… ${p.file} ${p.pct}%`);
    });
    if (!state.audio16) state.audio16 = await toWhisperAudio(state.audioBuffer);
    let words = [];
    if (fast.length) {
      for (let k = 0; k < fast.length; k++) {
        const c = fast[k];
        setStatus(`Transcribing the best moments… ${k + 1} of ${fast.length}`);
        const slice = state.audio16.slice(Math.floor(c.start * 16000), Math.ceil(c.end * 16000));
        const { words: segWords } = await transcribe(slice);
        for (const w of segWords) words.push({ text: w.text, start: w.start + c.start, end: w.end + c.start });
      }
    } else {
      setStatus('No fast candidates — transcribing the whole video as a fallback…');
      const { words: allWords } = await transcribe(state.audio16);
      words = allWords;
    }
    words.sort((a, b) => a.start - b.start);
    state.words = words;
    state.sentences = sentencesFromWords(words);
    logLine(`Transcript ready: ${words.length} words (candidate segments only).`);
    setStatus('Scoring hooks and building your Shorts list…');
    state.candidates = buildCandidates({
      duration: state.duration, energy: state.energy, scenes: state.scenes,
      words: state.words, sentences: state.sentences,
    });
    renderCandidates();
    setStatus(state.candidates.length
      ? `AI analysis complete — ${state.candidates.length} candidate Short${state.candidates.length > 1 ? 's' : ''} found.`
      : 'AI analysis complete, but no segment cleared the quality bar. Manual mode can still cut any part you choose.');
  } catch (e) {
    setStatus('AI analysis failed: ' + e.message + ' — Quick scan and Manual mode still work.', true);
  }
  state.busy = false;
}

// ---------------- candidate UI ----------------
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function scoreBar(label, val) {
  const v = val == null ? null : Math.max(0, Math.min(100, Math.round(val)));
  return `<div class="sb-row"><span class="sb-lab">${label}</span>` +
    `<span class="sb-track">${v == null ? '' : `<span class="sb-fill" style="width:${v}%"></span>`}</span>` +
    `<span class="sb-val">${v == null ? 'needs Auto mode' : v + '/100'}</span></div>`;
}
function renderCandidates() {
  const wrap = $('candList');
  wrap.innerHTML = '';
  $('candSection').style.display = state.candidates.length ? 'block' : 'none';
  $('candCount').textContent = state.candidates.length;
  state.candidates.forEach((c, i) => {
    const b = c.breakdown || { total: Math.round(c.score * 100), hook: null, energy: null, speech: null, pacing: null };
    const card = document.createElement('div');
    card.className = 'card cand';
    card.innerHTML = `
      <div class="cand-head">
        <label class="cand-check"><input type="checkbox" class="candSel" data-i="${i}" checked> <strong>#${c.id}</strong></label>
        <span class="badge">${fmtTime(c.start)} – ${fmtTime(c.end)}</span>
        <span class="badge blue">${c.duration}s</span>
        <span class="badge">Viral score ${b.total}/100</span>
        <span class="chip" id="chip-${i}">ready</span>
      </div>
      ${c.hook ? `<p class="hook">“${esc(c.hook)}”</p>` : '<p class="hook dim">No clear speech hook — picked on energy and visuals.</p>'}
      ${(c.chips && c.chips.length) ? `<div class="chiprow">${c.chips.map(ch => `<span class="tag">${esc(ch)}</span>`).join('')}</div>` : ''}
      <div class="breakdown">
        ${scoreBar('Hook strength', b.hook)}
        ${scoreBar('Energy', b.energy)}
        ${scoreBar('Speech density', b.speech)}
        ${scoreBar('Pacing', b.pacing)}
      </div>
      <p class="reasons">${c.reasons.map(r => '• ' + esc(r)).join('<br>')}</p>
      <label class="fld">Clip title — burned onto the video (editable)
        <input type="text" class="candTitle" data-i="${i}" maxlength="70" value="${esc(c.title || '')}" placeholder="No clear spoken line — type your own title">
      </label>
      <label class="fld">Suggested hashtags for your post (editable)
        <input type="text" class="candTags" data-i="${i}" value="${esc((c.hashtags || []).join(' '))}" placeholder="Run Auto mode for hashtag suggestions">
      </label>
      <div class="prog" id="prog-${i}" style="display:none"><div class="bar"></div></div>
      <p>
        <button class="btn ghost small-btn" data-act="preview" data-i="${i}">▶ Preview segment</button>
        <button class="btn small-btn" data-act="export" data-i="${i}">Export this Short</button>
        <span class="dlslot" id="dl-${i}"></span>
      </p>`;
    wrap.appendChild(card);
  });
}

// In-page segment preview: plays exactly the candidate's range in the main
// player and LOOPS it, so the user sees the clip they are choosing before
// exporting. Clicking the same card's button again stops it.
function refreshPreviewButtons() {
  document.querySelectorAll('button[data-act="preview"]').forEach(b => {
    b.textContent = +b.dataset.i === state.previewCand ? '⏸ Stop preview' : '▶ Preview segment';
  });
}
function stopPreview() {
  state.previewCand = null;
  const v = $('preview');
  if (v) v.pause();
  refreshPreviewButtons();
}
function previewCandidate(i) {
  if (state.previewCand === i) { stopPreview(); return; }
  const c = state.candidates[i];
  if (!c) return;
  const v = $('preview');
  state.previewCand = i;
  v.currentTime = c.start;
  v.play().catch(() => {});
  refreshPreviewButtons();
}

// ---------------- export ----------------
function currentSettings() {
  return {
    captions: $('optCaptions').checked,
    preset: $('presetSel').value,
    reframe: $('optReframe').checked,
    trimSilence: $('optSilence').checked,
    titleOverlay: $('optTitle') ? $('optTitle').checked : true,
  };
}

async function exportOne(i, settings) {
  const c = state.candidates[i];
  const chip = $('chip-' + i), bar = document.querySelector(`#prog-${i} .bar`), prog = $('prog-' + i);
  chip.textContent = 'working…'; prog.style.display = 'block'; bar.style.width = '4%';
  const setP = p => { bar.style.width = Math.round(4 + p * 92) + '%'; };
  try {
    await loadEngine(m => { chip.textContent = m; });
    // Smart reframe for this segment.
    let crop = null, method = 'center crop';
    const full = cropRect(state.vw, state.vh, 9, 16, 0.5);
    if (settings.reframe) {
      chip.textContent = 'Tracking the speaker…';
      try {
        const track = await sampleFaceTrack($('preview'), c.start, c.end, () => {});
        const r = cropRect(state.vw, state.vh, 9, 16, track.cx);
        crop = r; method = track.method === 'face' ? `face-tracked crop (${track.hits}/${track.samples} samples)` : 'centre crop (no face found)';
      } catch { crop = full; method = 'centre crop (face detection unavailable)'; }
    } else crop = full;
    chip.textContent = 'Rendering clip…';
    const titleEl = document.querySelector(`.candTitle[data-i="${i}"]`);
    const tagsEl = document.querySelector(`.candTags[data-i="${i}"]`);
    const clipTitle = settings.titleOverlay && titleEl ? titleEl.value.trim() : '';
    const hashtags = tagsEl ? tagsEl.value.trim() : '';
    const res = await exportClip({
      file: state.file, inputName: state.inputName, inputAlreadyWritten: state.inputWritten,
      start: c.start, end: c.end,
      format: { crop, outW: 1080, outH: 1920 },
      words: settings.captions ? state.words : null,
      captionPreset: settings.captions ? settings.preset : null,
      trimSilence: settings.trimSilence,
      title: clipTitle || null,
      onProgress: setP,
      onStatus: m => { chip.textContent = m; },
    });
    state.inputWritten = true;
    bar.style.width = '100%';
    chip.textContent = `done — ${res.meta.duration}s${res.meta.silenceRemoved ? `, ${res.meta.silenceRemoved}s dead air cut` : ''}, ${method}${res.meta.captions ? ', captions burned in' : ''}${clipTitle ? ', title burned in' : ''}`;
    const url = URL.createObjectURL(res.blob);
    $('dl-' + i).innerHTML = `<a class="btn small-btn" href="${url}" download="findanai-short-${c.id}.mp4">⬇ Download Short #${c.id}</a>`;
    addResult(`Short #${c.id} — ${fmtTime(c.start)} to ${fmtTime(c.end)}`, url, res.blob, hashtags);
    return true;
  } catch (e) {
    chip.textContent = 'failed: ' + e.message;
    return false;
  }
}

async function exportBatch(indices) {
  if (state.busy || !indices.length) return;
  stopPreview();
  state.busy = true;
  const settings = currentSettings();
  if (settings.captions && !state.words) {
    setStatus('Captions need a transcript — run the AI analysis first, or untick captions.', true);
    state.busy = false; return;
  }
  let ok = 0;
  for (const i of indices) { if (await exportOne(i, settings)) ok++; }
  setStatus(`Batch finished: ${ok}/${indices.length} Shorts rendered. Download buttons are on each card and in Results below.`);
  state.busy = false;
}

function addResult(title, url, blob, hashtags) {
  const div = document.createElement('div');
  div.className = 'card result';
  div.innerHTML = `<h3>${esc(title)}</h3>
    <video controls playsinline src="${url}" style="width:100%;max-height:420px;background:#000;border-radius:10px"></video>
    <p><a class="btn" href="${url}" download="${title.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.mp4">⬇ Download MP4 (${(blob.size / 1048576).toFixed(1)} MB)</a></p>
    ${hashtags ? `<label class="fld">Hashtags for your post — tap to select, then copy
      <input type="text" readonly value="${esc(hashtags)}" onclick="this.select()"></label>` : ''}`;
  $('results').prepend(div);
  $('resultsSection').style.display = 'block';
}

// ---------------- manual mode ----------------
function manualLength() {
  const s = parseFloat($('mStart').value || 0), e = parseFloat($('mEnd').value || 0);
  const len = Math.max(0, e - s);
  $('mLen').textContent = `Clip length: ${len.toFixed(1)}s` + (len > 90 ? ' — over ~90s usually performs worse as a Short and renders slowly here.' : '');
  return { s, e, len };
}
function syncManual(fromRange) {
  if (fromRange === 's') $('mStart').value = $('mStartR').value;
  if (fromRange === 'e') $('mEnd').value = $('mEndR').value;
  if (fromRange === 'sn') $('mStartR').value = $('mStart').value;
  if (fromRange === 'en') $('mEndR').value = $('mEnd').value;
  manualLength();
}
async function manualExport() {
  if (!state.file || state.busy) return;
  const { s, e, len } = manualLength();
  if (len < 1) { setStatus('Pick a start and end at least 1 second apart.', true); return; }
  state.busy = true; setStatus('Rendering your clip…');
  try {
    await loadEngine(() => {});
    const fmt = document.querySelector('input[name="mfmt"]:checked').value;
    let format;
    if (fmt === 'vertical') format = { crop: cropRect(state.vw, state.vh, 9, 16, parseFloat($('mPos').value)), outW: 1080, outH: 1920 };
    else if (fmt === 'square') format = { crop: cropRect(state.vw, state.vh, 1, 1, parseFloat($('mPos').value)), outW: 1080, outH: 1080 };
    else format = { crop: null, outW: null, outH: null };
    const res = await exportClip({
      file: state.file, inputName: state.inputName, inputAlreadyWritten: state.inputWritten,
      start: s, end: e, format,
      words: null, captionPreset: null, trimSilence: false,
      title: $('mTitle').value.trim() || null,
      onProgress: p => setStatus(`Rendering your clip… ${Math.round(p * 100)}%`),
      onStatus: () => {},
    });
    state.inputWritten = true;
    const url = URL.createObjectURL(res.blob);
    addResult(`Manual clip — ${fmtTime(s)} to ${fmtTime(e)}`, url, res.blob);
    setStatus('Clip ready — see Results below.');
  } catch (err) { setStatus('Render failed: ' + err.message, true); }
  state.busy = false;
}

// ---------------- wiring ----------------
function init() {
  const dz = $('drop'), fi = $('fileInput');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('over'); loadFile(e.dataTransfer.files[0]); });
  fi.addEventListener('change', () => loadFile(fi.files[0]));
  $('preview').addEventListener('timeupdate', e => {
    const v = e.target;
    if (state.previewCand != null) {
      const c = state.candidates[state.previewCand];
      if (c && (v.currentTime >= c.end || v.currentTime < c.start - 0.6)) v.currentTime = c.start;
      return;
    }
    if (state.previewEnd && v.currentTime >= state.previewEnd) { v.pause(); state.previewEnd = null; }
  });
  $('quickBtn').addEventListener('click', quickScan);
  $('autoBtn').addEventListener('click', autoAnalyze);
  $('candList').addEventListener('click', e => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const i = +b.dataset.i;
    if (b.dataset.act === 'preview') previewCandidate(i);
    else exportBatch([i]);
  });
  $('exportSelBtn').addEventListener('click', () => {
    const idx = [...document.querySelectorAll('.candSel:checked')].map(el => +el.dataset.i);
    exportBatch(idx);
  });
  $('exportAllBtn').addEventListener('click', () => exportBatch(state.candidates.map((_, i) => i)));
  for (const id of ['mStart', 'mEnd']) $(id).addEventListener('input', () => syncManual(id === 'mStart' ? 'sn' : 'en'));
  $('mStartR').addEventListener('input', () => syncManual('s'));
  $('mEndR').addEventListener('input', () => syncManual('e'));
  $('setStartBtn').addEventListener('click', () => { $('mStart').value = $('preview').currentTime.toFixed(1); syncManual('sn'); });
  $('setEndBtn').addEventListener('click', () => { $('mEnd').value = $('preview').currentTime.toFixed(1); syncManual('en'); });
  $('manualBtn').addEventListener('click', manualExport);
  document.querySelectorAll('input[name="mfmt"]').forEach(r => r.addEventListener('change', () => {
    $('posRow').style.display = document.querySelector('input[name="mfmt"]:checked').value === 'original' ? 'none' : 'block';
  }));
  // Caption preset names in the select come from the single source of truth.
  const sel = $('presetSel');
  sel.innerHTML = Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${p.label}</option>`).join('');
}

document.addEventListener('DOMContentLoaded', init);

// Hooks for automated testing.
window.ClipperApp = { state, loadFile, quickScan, autoAnalyze, exportBatch, manualExport, fmtTime };
