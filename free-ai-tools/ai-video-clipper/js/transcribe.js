// transcribe.js — Whisper speech-to-text via transformers.js, loaded lazily
// ONLY when the user picks Auto mode (the library is ~1 MB and the model is
// 42-80 MB; both are stated on the page before anything downloads).

let asrPromise = null;
let loadedModelId = null;

export async function loadTranscriber(modelKey, onProgress) {
  const { ASSETS, MODELS } = window.CLIPPER;
  const model = MODELS[modelKey] || MODELS.tiny;
  if (asrPromise && loadedModelId === model.id) return asrPromise;
  loadedModelId = model.id;
  asrPromise = (async () => {
    const tf = await import(/* @vite-ignore */ ASSETS.transformersJS);
    const { pipeline, env } = tf;
    env.allowLocalModels = false;
    if (ASSETS.hfRemoteHost) env.remoteHost = ASSETS.hfRemoteHost;
    if (env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = ASSETS.transformersWasmDir;
      env.backends.onnx.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 2);
    }
    const progress_callback = p => {
      if (!onProgress) return;
      if (p.status === 'progress' && p.file) {
        onProgress({ file: p.file, pct: Math.round(p.progress || 0), loaded: p.loaded, total: p.total });
      } else if (p.status === 'ready') onProgress({ file: '', pct: 100 });
    };
    const make = device => pipeline('automatic-speech-recognition', model.id, {
      dtype: 'q8', device, progress_callback,
    });
    // WebGPU is several times faster where the browser offers it; if the
    // GPU path fails for any reason, fall back to WASM automatically.
    if (typeof navigator !== 'undefined' && navigator.gpu) {
      try { return await make('webgpu'); } catch { /* fall through to WASM */ }
    }
    return make('wasm');
  })();
  return asrPromise;
}

// audio: Float32Array 16kHz mono. Returns { text, words:[{text,start,end}] }.
export async function transcribe(audio, onChunk) {
  const asr = await asrPromise;
  if (!asr) throw new Error('Transcriber not loaded');
  // Note: no `language`/`task` options — the .en Whisper models are
  // English-only and transformers.js rejects those options for them.
  const out = await asr(audio, {
    return_timestamps: 'word',
    chunk_length_s: 30,
    stride_length_s: 5,
  });
  const words = (out.chunks || [])
    .map(c => ({ text: String(c.text || '').trim(), start: c.timestamp?.[0] ?? 0, end: c.timestamp?.[1] ?? 0 }))
    .filter(w => w.text.length && w.end > w.start);
  if (onChunk) onChunk(words.length);
  return { text: out.text || '', words };
}
