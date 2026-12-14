// NVIDIA Parakeet TDT 0.6B v3 (CC-BY 4.0), optional transcription
// engine alongside Whisper. English and 24 other European
// languages only - no Tagalog, no Japanese - so it never replaces
// Whisper here, it is a faster option for English interviews.
//
// ONNX export: istupakov/parakeet-tdt-0.6b-v3-onnx (int8), three
// graphs: nemo128.onnx (waveform -> 128-band log-mel),
// encoder-model.int8.onnx (~652 MB, mel -> 1024-dim frames, one
// every 80 ms), decoder_joint-model.int8.onnx (~18 MB, one TDT
// step: 8193 token logits with <blk> last, then 5 duration
// logits for 0-4 frames). vocab.txt is SentencePiece pieces with
// the word-start marker. Total first-use download about 670 MB,
// kept in the Cache API afterwards where available.
//
// Decoding is greedy TDT, mirroring onnx-asr: per encoder frame
// the joint returns token + duration logits; a non-blank argmax
// token is emitted and the prediction-net state advances, the
// argmax duration moves the frame pointer, and a zero duration
// on a blank (or 10 tokens on one frame) steps one frame. Long
// audio is cut into <=25 s pieces at the quietest 100 ms of each
// piece's last 5 s, so words are not split mid-syllable.
//
// Runs on ONNX Runtime Web, WASM execution provider. GitHub Pages
// sends no cross-origin isolation headers, so there is no
// SharedArrayBuffer and WASM runs single-threaded; that is the
// main speed limit in the browser. The ort object is injected so
// the same code can be exercised under Node with
// onnxruntime-node for testing.

const BASE = 'https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/main/';
const FILES = {
  preprocessor: 'nemo128.onnx',
  encoder: 'encoder-model.int8.onnx',
  decoder: 'decoder_joint-model.int8.onnx',
  vocab: 'vocab.txt',
};
const FRAME_SECONDS = 0.08; // 10 ms hop x 8x subsampling
const BLANK = 8192;
const MAX_TOKENS_PER_STEP = 10;
const SAMPLE_RATE = 16000;

async function fetchCached(url, onProgress, label) {
  let cache = null;
  try {
    if (typeof caches !== 'undefined') cache = await caches.open('parakeet-tdt-v3');
  } catch (e) { cache = null; }
  if (cache) {
    const hit = await cache.match(url);
    if (hit) return new Uint8Array(await hit.arrayBuffer());
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error('Parakeet download failed (' + res.status + ') for ' + label);
  const total = Number(res.headers.get('content-length')) || 0;
  let buf;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (onProgress && total) {
        onProgress('Downloading Parakeet ' + label + '... ' +
          Math.round((got / total) * 100) + '% (' +
          Math.round(got / 1048576) + ' of ' + Math.round(total / 1048576) + ' MB)');
      }
    }
    buf = new Uint8Array(got);
    let off = 0;
    for (const p of parts) { buf.set(p, off); off += p.length; }
  } else {
    buf = new Uint8Array(await res.arrayBuffer());
  }
  if (cache) {
    try { await cache.put(url, new Response(buf)); } catch (e) { /* quota etc: carry on uncached */ }
  }
  return buf;
}

// loadParakeet(ort, onProgress, readFile) -> model handle.
// readFile(name) may return a Uint8Array/string for tests under
// Node; in the browser files come from Hugging Face + Cache API.
export async function loadParakeet(ort, onProgress, readFile) {
  const get = async (name, label) => {
    if (readFile) return readFile(name);
    return fetchCached(BASE + name, onProgress, label);
  };
  if (onProgress) onProgress('Downloading the Parakeet model (~670 MB, one-time)...');
  const vocabRaw = await get(FILES.vocab, 'vocabulary');
  const vocabText = typeof vocabRaw === 'string'
    ? vocabRaw : new TextDecoder().decode(vocabRaw);
  // vocab.txt lines are "<piece> <id>"; the piece itself never
  // contains a space (word starts are the marker character).
  const vocab = vocabText.split('\n')
    .map((l) => l.replace(/\r$/, '').split(' ')[0]);
  while (vocab.length && vocab[vocab.length - 1] === '') vocab.pop();
  const opts = { executionProviders: ['wasm'] };
  const preBytes = await get(FILES.preprocessor, 'preprocessor');
  const preprocessor = await ort.InferenceSession.create(preBytes, opts);
  const encBytes = await get(FILES.encoder, 'encoder');
  if (onProgress) onProgress('Loading the Parakeet encoder...');
  const encoder = await ort.InferenceSession.create(encBytes, opts);
  const decBytes = await get(FILES.decoder, 'decoder');
  const decoder = await ort.InferenceSession.create(decBytes, opts);
  return { ort, preprocessor, encoder, decoder, vocab };
}

function argmax(data, start, count) {
  let best = start;
  let bestVal = data[start];
  for (let i = start + 1; i < start + count; i++) {
    if (data[i] > bestVal) { bestVal = data[i]; best = i; }
  }
  return best - start;
}

// Cut points: pieces of at most 25 s, cut at the quietest 100 ms
// window in the last 5 s of each piece.
export function chunkBounds(audio) {
  const maxLen = 25 * SAMPLE_RATE;
  const searchLen = 5 * SAMPLE_RATE;
  const win = Math.round(0.1 * SAMPLE_RATE);
  const bounds = [];
  let start = 0;
  while (audio.length - start > maxLen) {
    const hardEnd = start + maxLen;
    let bestAt = hardEnd - win;
    let bestEnergy = Infinity;
    for (let at = hardEnd - searchLen; at + win <= hardEnd; at += win) {
      let e = 0;
      for (let i = at; i < at + win; i += 16) e += audio[i] * audio[i];
      if (e < bestEnergy) { bestEnergy = e; bestAt = at; }
    }
    bounds.push([start, bestAt + win]);
    start = bestAt + win;
  }
  bounds.push([start, audio.length]);
  return bounds;
}

async function transcribePiece(model, audio) {
  const { ort, preprocessor, encoder, decoder } = model;
  // Preprocessor: waveform -> log-mel features. Tensor names vary
  // by export, so take them from the session.
  const preIn = {};
  for (const name of preprocessor.inputNames) {
    if (/len/i.test(name)) {
      preIn[name] = new ort.Tensor('int64', BigInt64Array.from([BigInt(audio.length)]), [1]);
    } else {
      preIn[name] = new ort.Tensor('float32', audio, [1, audio.length]);
    }
  }
  const preOut = await preprocessor.run(preIn);
  let features = null;
  let featuresLen = null;
  for (const name of preprocessor.outputNames) {
    const t = preOut[name];
    if (t.dims.length === 3) features = t;
    else if (/len/i.test(name)) featuresLen = t;
  }
  if (!features) throw new Error('Parakeet preprocessor returned no features.');
  const frames = features.dims[2];
  const encIn = {};
  for (const name of encoder.inputNames) {
    if (/len/i.test(name)) {
      const len = featuresLen ? Number(featuresLen.data[0]) : frames;
      encIn[name] = new ort.Tensor('int64', BigInt64Array.from([BigInt(len)]), [1]);
    } else {
      encIn[name] = features;
    }
  }
  const encOut = await encoder.run(encIn);
  let encoded = null;
  let encodedLen = null;
  for (const name of encoder.outputNames) {
    const t = encOut[name];
    if (t.dims.length === 3) encoded = t;
    else if (/len/i.test(name)) encodedLen = Number(t.data[0]);
  }
  if (!encoded) throw new Error('Parakeet encoder returned no frames.');
  // encoded: [1, 1024, T]
  const dim = encoded.dims[1];
  const totalFrames = encoded.dims[2];
  const usable = Math.min(totalFrames, encodedLen || totalFrames);
  const encData = encoded.data;

  const tokens = []; // {id, frame, dur}
  let state1 = new ort.Tensor('float32', new Float32Array(2 * 640), [2, 1, 640]);
  let state2 = new ort.Tensor('float32', new Float32Array(2 * 640), [2, 1, 640]);
  let prevToken = BLANK;
  let frame = 0;
  let tokensThisFrame = 0;
  // Hard cap so a pathological loop can never hang the worker.
  let steps = 0;
  const maxSteps = usable * (MAX_TOKENS_PER_STEP + 2) + 100;
  while (frame < usable && steps++ < maxSteps) {
    const frameData = new Float32Array(dim);
    for (let d = 0; d < dim; d++) frameData[d] = encData[d * totalFrames + frame];
    const feeds = {};
    for (const name of decoder.inputNames) {
      if (name === 'encoder_outputs') {
        feeds[name] = new ort.Tensor('float32', frameData, [1, dim, 1]);
      } else if (name === 'targets') {
        feeds[name] = new ort.Tensor('int32', Int32Array.from([prevToken]), [1, 1]);
      } else if (name === 'target_length') {
        feeds[name] = new ort.Tensor('int32', Int32Array.from([1]), [1]);
      } else if (name === 'input_states_1') {
        feeds[name] = state1;
      } else if (name === 'input_states_2') {
        feeds[name] = state2;
      }
    }
    const out = await decoder.run(feeds);
    let logits = null;
    for (const name of decoder.outputNames) {
      const t = out[name];
      if (t.data.length >= BLANK + 1 + 5) logits = t.data;
      else if (name === 'output_states_1') state1 = t;
      else if (name === 'output_states_2') state2 = t;
    }
    if (!logits) throw new Error('Parakeet decoder returned no logits.');
    const token = argmax(logits, 0, BLANK + 1);
    const dur = argmax(logits, BLANK + 1, 5);
    if (token !== BLANK) {
      tokens.push({ id: token, frame, dur });
      prevToken = token;
      tokensThisFrame++;
    }
    if (dur > 0) {
      frame += dur;
      tokensThisFrame = 0;
    } else if (token === BLANK || tokensThisFrame >= MAX_TOKENS_PER_STEP) {
      frame += 1;
      tokensThisFrame = 0;
    }
  }
  return tokens;
}

// Tokens -> words with times. SentencePiece pieces: a leading
// word-start marker begins a new word; punctuation pieces attach
// to the word before them.
export function tokensToWords(tokens, vocab, offsetSeconds) {
  const words = [];
  let cur = null;
  for (const tok of tokens) {
    const piece = vocab[tok.id] || '';
    if (!piece || piece.startsWith('<')) continue;
    const start = offsetSeconds + tok.frame * FRAME_SECONDS;
    const end = offsetSeconds + (tok.frame + Math.max(1, tok.dur)) * FRAME_SECONDS;
    if (piece.startsWith('▁')) {
      if (cur) words.push(cur);
      cur = { text: piece.slice(1), start, end };
    } else if (cur) {
      cur.text += piece;
      cur.end = Math.max(cur.end, end);
    } else {
      cur = { text: piece, start, end };
    }
  }
  if (cur) words.push(cur);
  return words.filter((w) => w.text.trim());
}

// Words -> sentence chunks in the Whisper chunk shape the page
// already groups into rows: {text, timestamp: [start, end]}.
// A chunk ends at sentence punctuation or a pause of 0.8 s+, so
// row grouping (pause breaks, interval, speaker change) behaves
// the same as with Whisper.
export function wordsToChunks(words) {
  const chunks = [];
  let cur = null;
  for (const w of words) {
    if (!cur) {
      cur = { text: w.text, start: w.start, end: w.end };
      continue;
    }
    const pause = w.start - cur.end >= 0.8;
    if (pause) {
      chunks.push(cur);
      cur = { text: w.text, start: w.start, end: w.end };
      continue;
    }
    cur.text += ' ' + w.text;
    cur.end = Math.max(cur.end, w.end);
    if (/[.?!]$/.test(w.text)) {
      chunks.push(cur);
      cur = null;
    }
  }
  if (cur) chunks.push(cur);
  return chunks.map((c) => ({
    text: c.text.trim(),
    timestamp: [Math.round(c.start * 100) / 100, Math.round(c.end * 100) / 100],
  })).filter((c) => c.text);
}

// transcribeParakeet(model, audio16k, onProgress)
//   -> { text, chunks } in the same shape as the Whisper path.
export async function transcribeParakeet(model, audio, onProgress) {
  const bounds = chunkBounds(audio);
  const allWords = [];
  for (let i = 0; i < bounds.length; i++) {
    const [s, e] = bounds[i];
    if (onProgress && bounds.length > 1) {
      onProgress('Transcribing with Parakeet... piece ' + (i + 1) + ' of ' + bounds.length);
    }
    const tokens = await transcribePiece(model, audio.slice(s, e));
    allWords.push(...tokensToWords(tokens, model.vocab, s / SAMPLE_RATE));
  }
  const chunks = wordsToChunks(allWords);
  return { text: chunks.map((c) => c.text).join(' '), chunks };
}
