// FindAnAI Smart AI Clipper — central config.
// All heavy engines load lazily from pinned CDN versions. Nothing here runs
// until the user asks for it. window.CLIPPER_ASSETS may override any URL
// (used for offline testing and future self-hosting).
(function () {
  const A = Object.assign({
    // ffmpeg.wasm 0.12.15 (library + class worker) and single-thread core 0.12.10.
    // The multi-thread core is NOT used: GitHub Pages cannot send the
    // COOP/COEP headers it requires.
    ffmpegLib: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/umd/ffmpeg.js',
    ffmpegWorker: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/umd/814.ffmpeg.js',
    // Note: @ffmpeg/util is deliberately NOT used — its 0.12.2 UMD build is
    // broken in browsers; the two helpers we need are implemented locally.
    ffmpegCoreJS: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js',
    ffmpegCoreWasm: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm',
    // Caption font (DejaVu Sans, bold + regular) — fetched once, written into
    // the ffmpeg virtual FS so libass can render burned-in captions.
    fontBold: 'https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans-Bold.ttf',
    fontRegular: 'https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans.ttf',
    // Speech-to-text (transformers.js v3). Models download once from the
    // Hugging Face hub and are cached by the browser.
    transformersJS: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/+esm',
    transformersWasmDir: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.1/dist/',
    hfRemoteHost: 'https://huggingface.co/',
    // Face detection (MediaPipe tasks-vision).
    mediapipeBundle: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs',
    mediapipeWasmDir: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm',
    faceModel: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
  }, window.CLIPPER_ASSETS || {});

  const MODELS = {
    tiny: { id: 'Xenova/whisper-tiny.en', label: 'Whisper Tiny (fast)', sizeMB: 42 },
    base: { id: 'Xenova/whisper-base.en', label: 'Whisper Base (more accurate)', sizeMB: 80 },
  };

  window.CLIPPER = { ASSETS: A, MODELS };
})();
