// FindAnAI Photo to Video Studio — central config.
// All heavy engines load lazily from pinned CDN versions, only when the
// visitor presses Export. window.STUDIO_ASSETS may override any URL
// (used for offline testing and future self-hosting).
(function () {
  const A = Object.assign({
    // ffmpeg.wasm 0.12.15 (library + class worker) and single-thread core
    // 0.12.10 — the same proven engine as the Smart AI Clipper. The
    // multi-thread core is NOT used: GitHub Pages cannot send the
    // COOP/COEP headers it requires.
    ffmpegLib: 'https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/umd/ffmpeg.js',
    // Note: @ffmpeg/util is deliberately NOT used — its 0.12.2 UMD build is
    // broken in browsers; the two helpers we need are implemented locally
    // in ffmpegEngine.js.
    ffmpegCoreJS: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js',
    ffmpegCoreWasm: 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm',
    // Caption font (DejaVu Sans Bold) — fetched once at export, written
    // into the ffmpeg virtual FS so drawtext can burn in the captions.
    fontBold: 'https://cdn.jsdelivr.net/npm/dejavu-fonts-ttf@2.37.3/ttf/DejaVuSans-Bold.ttf',
  }, window.STUDIO_ASSETS || {});

  window.STUDIO = { ASSETS: A };
})();
