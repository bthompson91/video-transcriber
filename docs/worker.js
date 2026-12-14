// Video Transcriber worker.
//
// Runs in a module Web Worker so model loading and transcription never
// block the page. Loads transformers.js from the CDN on first use, then
// the chosen multilingual Whisper model (onnx-community/whisper-small or
// whisper-large-v3-turbo), cached by the browser afterwards. WebGPU when the
// device offers it, WASM otherwise. Audio arrives as a Float32Array of
// 16 kHz mono samples.
//
// Translation is a separate local text model, not Whisper: Meta's
// NLLB-200 distilled 600M (Xenova/nllb-200-distilled-600M, ONNX,
// int8 quantized, ~895 MB), loaded from Hugging Face Hub. It takes
// the transcribed Tagalog text and translates it, so it cannot loop
// the way Whisper's translate pass did. It replaced the smaller
// opus-mt-tl-en model, which mangled Taglish and English loanwords
// ("You're a guy.", "birthday boy"). NLLB handles code-switched
// spoken Tagalog correctly.
//
// Messages in:
//   { id, type: 'load', model }
//   { id, type: 'transcribe', audio }  -> timestamped chunks
//   { id, type: 'translate', text }    -> English text for one row
//   { id, type: 'clean', audio }       -> cleaned 48 kHz mono audio
// Messages out:
//   { id, ok: true, ... } / { id, ok: false, error } /
//   { id, progress: 'Downloading... 42%' }
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';
import { cleanAudio48k } from './df3.js';
import { loadParakeet, transcribeParakeet } from './parakeet.js';

let transcriberPromise = null;
let loadedModel = '';
let translatorPromise = null;
let parakeetPromise = null;

// Parakeet TDT 0.6B v3 (NVIDIA, CC-BY 4.0), optional engine for
// English/European-language audio. ONNX Runtime Web is loaded
// from the CDN only when Parakeet is chosen, so Whisper users
// never download it. WASM execution provider: GitHub Pages sends
// no cross-origin isolation headers, so no SharedArrayBuffer and
// WASM is single-threaded. The model itself (~670 MB int8) comes
// from Hugging Face and is kept in the Cache API by parakeet.js.
async function getParakeet(onProgress) {
  if (!parakeetPromise) {
    parakeetPromise = (async () => {
      const ort = await import('https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/dist/ort.wasm.min.mjs');
      ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.0/dist/';
      ort.env.wasm.numThreads = 1;
      return loadParakeet(ort, onProgress);
    })();
    parakeetPromise.catch(() => { parakeetPromise = null; });
  }
  return parakeetPromise;
}

async function pickDevice() {
  try {
    if (typeof navigator !== 'undefined' && navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) return 'webgpu';
    }
  } catch (e) { /* fall through to wasm */ }
  return 'wasm';
}

async function getTranscriber(model, onProgress) {
  if (!transcriberPromise || loadedModel !== model) {
    loadedModel = model;
    transcriberPromise = (async () => {
      const device = await pickDevice();
      const dtype = device === 'webgpu'
        ? { encoder_model: 'fp16', decoder_model_merged: 'q4' }
        : 'q8';
      return pipeline('automatic-speech-recognition', model, {
        device,
        dtype,
        progress_callback: (p) => {
          if (!onProgress) return;
          if (p && p.status === 'progress' && typeof p.progress === 'number') {
            onProgress('Downloading... ' + Math.round(p.progress) + '%');
          } else if (p && p.status === 'done') {
            onProgress('Downloaded.');
          } else if (p && p.status === 'initiate') {
            onProgress('Starting download...');
          }
        },
      });
    })();
  }
  return transcriberPromise;
}

// The translation model lives on Hugging Face Hub
// (Xenova/nllb-200-distilled-600M), loaded by repo id like the
// Whisper models. dtype 'q8' loads the int8 quantized ONNX files
// (encoder ~419 MB + merged decoder ~475 MB, ~895 MB total - the
// q4 files are actually bigger, ~2.3 GB, because NLLB's huge
// embedding matrix barely quantizes). Loaded lazily, only when
// translation is turned on, so the download only happens if the
// user asks for it. Forced to WASM, not WebGPU: WebGPU translation
// crashes in transformers.js (issues #1380, #1518).
async function getTranslator(onProgress) {
  if (!translatorPromise) {
    translatorPromise = (async () => {
      // WASM, not WebGPU: WebGPU translation crashes in
      // transformers.js, and NLLB is a 600M encoder-decoder, so
      // this runs on CPU/WASM by design.
      return pipeline('translation', 'Xenova/nllb-200-distilled-600M', {
        device: 'wasm',
        dtype: 'q8',
        progress_callback: (p) => {
          if (!onProgress) return;
          if (p && p.status === 'progress' && typeof p.progress === 'number') {
            onProgress('Downloading the translation model (~900 MB, one-time)... ' + Math.round(p.progress) + '%');
          } else if (p && p.status === 'done') {
            onProgress('Translation model downloaded.');
          } else if (p && p.status === 'initiate') {
            onProgress('Starting the translation model download...');
          }
        },
      });
    })();
  }
  return translatorPromise;
}

self.onmessage = async (event) => {
  const msg = (event && event.data) || {};
  const id = msg.id;
  try {
    if (msg.type === 'load') {
      if (msg.model === 'parakeet') {
        await getParakeet((text) => self.postMessage({ id, progress: text }));
      } else {
        await getTranscriber(msg.model, (text) => self.postMessage({ id, progress: text }));
      }
      self.postMessage({ id, ok: true });
    } else if (msg.type === 'transcribe' && msg.model === 'parakeet') {
      const model = await getParakeet((text) => self.postMessage({ id, progress: text }));
      const out = await transcribeParakeet(model, msg.audio,
        (text) => self.postMessage({ id, progress: text }));
      self.postMessage({ id, ok: true, text: out.text, chunks: out.chunks });
    } else if (msg.type === 'transcribe') {
      const transcriber = await getTranscriber(msg.model);
      // Language is set to Tagalog, not left to the default.
      // transformers.js defaults the language to English when none
      // is given, and Whisper told the language is English will
      // output English for Tagalog audio - translating on the
      // transcribe pass instead of transcribing it. Setting 'tl'
      // makes the first pass transcribe the Tagalog as Tagalog.
      // The English translation is a separate step (the translate
      // task), not this pass. The task is transcribe, explicitly.
      const out = await transcriber(msg.audio, {
        task: 'transcribe',
        language: 'tl',
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: true,
      });
      self.postMessage({ id, ok: true, text: (out && out.text) || '', chunks: (out && out.chunks) || [] });
    } else if (msg.type === 'translate') {
      const translator = await getTranslator((text) => self.postMessage({ id, progress: text }));
      // A text model, not Whisper: NLLB-200 translates the
      // transcribed Tagalog text to English. No audio, so it cannot
      // loop the way Whisper's translate pass did. NLLB needs the
      // source and target languages on every call: Tagalog is
      // 'tgl_Latn', English is 'eng_Latn'. The translation pipeline
      // returns [{ translation_text: '...' }].
      const out = await translator(msg.text || '', { src_lang: 'tgl_Latn', tgt_lang: 'eng_Latn' });
      let text = '';
      if (Array.isArray(out) && out[0]) {
        text = out[0].translation_text || out[0].text || '';
      } else if (typeof out === 'string') {
        text = out;
      } else if (out && typeof out === 'object') {
        text = out.translation_text || out.text || '';
      }
      self.postMessage({ id, ok: true, text });
    } else if (msg.type === 'clean') {
      // DeepFilterNet 3 cleanup on the ORIGINAL full-rate audio, not
      // on the Whisper feed: denoising before transcription usually
      // makes it worse, so the cleaned audio is a separate
      // deliverable for listening and editing. The returned array
      // is 48 kHz mono, exactly the same length as the input, so it
      // stays in sync with the video. Transferred, not copied.
      const cleaned = await cleanAudio48k(msg.audio, (text) => self.postMessage({ id, progress: text }));
      self.postMessage({ id, ok: true, audio: cleaned }, [cleaned.buffer]);
    } else {
      self.postMessage({ id, ok: false, error: 'Unknown message type.' });
    }
  } catch (e) {
    transcriberPromise = null;
    translatorPromise = null;
    parakeetPromise = null;
    self.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
};
