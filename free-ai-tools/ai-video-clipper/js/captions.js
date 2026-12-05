// captions.js — turn Whisper word timestamps into styled, burned-in ASS
// subtitles, and remap caption timing when silence cuts shift the timeline.
// Pure logic (no DOM), so it can be unit-tested in Node.
//
// Word input format: [{ text, start, end }] with times in seconds relative to
// the CLIP start (already trimmed to the exported segment).

export function assColor(hex) {
  // '#7C3AED' -> '&H00ED3A7C' (ASS colours are &HAABBGGRR)
  const h = hex.replace('#', '');
  const r = h.slice(0, 2), g = h.slice(2, 4), b = h.slice(4, 6);
  return `&H00${b}${g}${r}`.toUpperCase();
}

export function assTime(sec) {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec - Math.floor(sec)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function esc(text) {
  // Braces are ASS control characters; strip them from caption text.
  return String(text).replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

// Group words into caption lines of at most `maxWords` words / `maxDur` seconds.
export function chunkWords(words, maxWords = 4, maxDur = 2.8) {
  const chunks = [];
  let cur = [];
  for (const w of words) {
    if (cur.length && (cur.length >= maxWords || w.end - cur[0].start > maxDur)) {
      chunks.push(cur); cur = [];
    }
    cur.push(w);
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// Render a chunk's words as one or two visual lines (\N), highlighting word i.
function chunkText(chunk, highlightIdx, hlColor, baseColor) {
  const parts = chunk.map((w, i) => {
    const t = esc(w.text);
    return i === highlightIdx ? `{\\c${hlColor}}${t}{\\c${baseColor}}` : t;
  });
  // Split into two lines near the middle word if the line gets long.
  const plain = chunk.map(w => esc(w.text)).join(' ');
  if (plain.length > 24 && chunk.length > 2) {
    const mid = Math.ceil(parts.length / 2);
    return parts.slice(0, mid).join(' ') + '\\N' + parts.slice(mid).join(' ');
  }
  return parts.join(' ');
}

export const PRESETS = {
  pop: {
    label: 'Bold Pop',
    font: 'DejaVu Sans', bold: true, size: 86,
    primary: '#FFFFFF', highlight: '#FFD500', outline: '#000000',
    outlineW: 8, shadow: 2, marginV: 300, box: false, wordHighlight: true, scalePop: false,
  },
  karaoke: {
    label: 'Karaoke Highlight',
    font: 'DejaVu Sans', bold: true, size: 80,
    primary: '#FFFFFF', highlight: '#B79CFF', outline: '#1B1035',
    outlineW: 7, shadow: 2, marginV: 300, box: false, wordHighlight: true, scalePop: true,
  },
  clean: {
    label: 'Clean White',
    font: 'DejaVu Sans', bold: false, size: 62,
    primary: '#FFFFFF', highlight: '#FFFFFF', outline: '#000000',
    outlineW: 4, shadow: 1, marginV: 240, box: false, wordHighlight: false, scalePop: false,
  },
};

// Build a complete ASS document for a 1080x1920 canvas.
// words: clip-relative [{text,start,end}]. Returns ASS file text.
export function buildASS(words, presetKey) {
  const p = PRESETS[presetKey] || PRESETS.pop;
  const primary = assColor(p.primary);
  const hl = assColor(p.highlight);
  const outline = assColor(p.outline);
  const style = [
    'Style: Cap', p.font, p.size, primary, primary, outline, '&H96000000',
    p.bold ? -1 : 0, 0, 0, 0, 100, 100, 0, 0, 1, p.outlineW, p.shadow, 2, 70, 70, p.marginV, 1,
  ].join(',');
  const lines = [
    '[Script Info]',
    'Title: FindAnAI Smart AI Clipper captions',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const chunks = chunkWords(words);
  for (const chunk of chunks) {
    if (!p.wordHighlight) {
      const text = chunk.map(w => esc(w.text)).join(' ');
      lines.push(`Dialogue: 0,${assTime(chunk[0].start)},${assTime(chunk[chunk.length - 1].end)},Cap,,0,0,0,,${text}`);
    } else {
      for (let i = 0; i < chunk.length; i++) {
        const start = chunk[i].start;
        const end = chunk[i + 1] ? chunk[i + 1].start : chunk[chunk.length - 1].end;
        let text = chunkText(chunk, i, hl, primary);
        if (p.scalePop) {
          // Enlarge the active word slightly for the karaoke pop effect.
          const parts = chunk.map((w, j) => {
            const t = esc(w.text);
            if (j !== i) return t;
            return `{\\c${hl}\\fscx118\\fscy118}${t}{\\r}`;
          });
          const plain = chunk.map(w => esc(w.text)).join(' ');
          if (plain.length > 24 && chunk.length > 2) {
            const mid = Math.ceil(parts.length / 2);
            text = parts.slice(0, mid).join(' ') + '\\N' + parts.slice(mid).join(' ');
          } else text = parts.join(' ');
        }
        lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Cap,,0,0,0,,${text}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

// ---- Silence-cut time remapping -------------------------------------------
// keepRanges: sorted, non-overlapping [[start,end],...] in SEGMENT-relative
// seconds (the parts of the clip that survive). Returns a function mapping an
// old timestamp to its position on the new (shortened) timeline, or null if
// the timestamp falls inside a removed gap.
export function makeTimeMapper(keepRanges) {
  const segs = [];
  let acc = 0;
  for (const [s, e] of keepRanges) {
    segs.push({ s, e, out: acc });
    acc += e - s;
  }
  const total = acc;
  function map(t) {
    for (const seg of segs) {
      if (t >= seg.s && t <= seg.e) return seg.out + (t - seg.s);
      if (t < seg.s) return seg.out; // inside the gap before this segment: snap to its start
    }
    return total;
  }
  return { map, total };
}

// Remap word timings through silence cuts; drop words that collapse.
export function remapWords(words, keepRanges) {
  const { map } = makeTimeMapper(keepRanges);
  const out = [];
  for (const w of words) {
    const s = map(w.start), e = map(w.end);
    if (e - s >= 0.05) out.push({ text: w.text, start: s, end: e });
  }
  return out;
}

// Compute keep-ranges from detected silences inside a segment.
// silences: [{start,end}] segment-relative. Silences longer than `minLen`
// are shrunk to `keepPad` seconds of quiet (split across both edges).
export function keepRangesFromSilences(segDur, silences, minLen = 1.2, keepPad = 0.3) {
  const cuts = silences
    .filter(s => s.end - s.start > minLen)
    .map(s => [s.start + keepPad / 2, s.end - keepPad / 2])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  if (!cuts.length) return { ranges: [[0, segDur]], removed: 0 };
  const ranges = [];
  let cursor = 0, removed = 0;
  for (const [s, e] of cuts) {
    if (s > cursor) ranges.push([cursor, s]);
    removed += e - Math.max(s, cursor);
    cursor = Math.max(cursor, e);
  }
  if (cursor < segDur) ranges.push([cursor, segDur]);
  return { ranges: ranges.filter(([s, e]) => e - s > 0.05), removed };
}
