// reframe.js — smart 9:16 crop that follows the speaker.
// Samples frames across the chosen segment with MediaPipe face detection,
// takes the MEDIAN face-centre X (stable, no jitter — one crop window per
// clip), and falls back to a centre crop when no face is found.

let detectorPromise = null;

export async function loadFaceDetector() {
  if (detectorPromise) return detectorPromise;
  const { ASSETS } = window.CLIPPER;
  detectorPromise = (async () => {
    const vision = await import(/* @vite-ignore */ ASSETS.mediapipeBundle);
    const fileset = await vision.FilesetResolver.forVisionTasks(ASSETS.mediapipeWasmDir);
    return vision.FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: ASSETS.faceModel, delegate: 'CPU' },
      runningMode: 'IMAGE',
      minDetectionConfidence: 0.5,
    });
  })();
  return detectorPromise;
}

// Sample the segment [start,end] of the page's <video>. Returns
// { method: 'face'|'center', cx: 0..1, hits, samples }.
export async function sampleFaceTrack(video, start, end, onProgress) {
  const detector = await loadFaceDetector();
  const canvas = document.createElement('canvas');
  canvas.width = 256; canvas.height = 144;
  const cx2d = canvas.getContext('2d', { willReadFrequently: true });
  const seekTo = t => new Promise((res, rej) => {
    const to = setTimeout(() => rej(new Error('seek timeout')), 4000);
    video.onseeked = () => { clearTimeout(to); res(); };
    video.currentTime = t;
  });
  const centres = [];
  const dur = end - start;
  // Sparse sampling — about 1 frame per second (capped at 45) is plenty for
  // a stable median crop window, and keeps the seeks cheap.
  const n = Math.min(45, Math.max(6, Math.round(dur)));
  const wasPaused = video.paused;
  video.pause();
  for (let i = 0; i < n; i++) {
    const t = start + (dur * (i + 0.5)) / n;
    try { await seekTo(t); } catch { continue; }
    cx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
    try {
      const res = detector.detect(canvas);
      if (res.detections && res.detections.length) {
        // Largest face wins (the speaker, not a bystander).
        let best = null, bestArea = 0;
        for (const d of res.detections) {
          const bb = d.boundingBox;
          const area = bb.width * bb.height;
          if (area > bestArea) { bestArea = area; best = bb; }
        }
        if (best) centres.push((best.originX + best.width / 2) / canvas.width);
      }
    } catch { /* detector hiccup on one frame — keep going */ }
    if (onProgress) onProgress((i + 1) / n);
  }
  if (!wasPaused) video.play().catch(() => {});
  if (centres.length >= Math.max(3, n * 0.2)) {
    centres.sort((a, b) => a - b);
    const median = centres[Math.floor(centres.length / 2)];
    return { method: 'face', cx: +median.toFixed(3), hits: centres.length, samples: n };
  }
  return { method: 'center', cx: 0.5, hits: centres.length, samples: n };
}

// Compute an integer crop rectangle for a target aspect ratio, centred on cx.
export function cropRect(srcW, srcH, ratioW, ratioH, cx = 0.5) {
  const target = ratioW / ratioH;
  const srcRatio = srcW / srcH;
  let w, h;
  if (srcRatio > target) { h = srcH; w = Math.floor(srcH * target); }
  else { w = srcW; h = Math.floor(srcW / target); }
  w -= w % 2; h -= h % 2; // encoders want even dimensions
  let x = Math.round(cx * srcW - w / 2);
  x = Math.max(0, Math.min(srcW - w, x));
  x -= x % 2;
  const y = Math.max(0, Math.floor((srcH - h) / 2)) & ~1;
  return { w, h, x, y };
}
