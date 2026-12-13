// Desert Ant Labs worker: Clear (speech enhancement) and Who
// (speaker diarization), both opt-in and off by default.
//
// A classic worker, not a module worker: LiteRT.js loads its Wasm
// runtime with importScripts in a worker (a script tag on the main
// thread), and module workers have neither. The model packages
// themselves are ES modules, pulled in with dynamic import() from
// esm.sh, which rewrites their bare imports (@desert-ant-labs/core,
// @litertjs/core) and serves the 46 MB Wasm cores. The models
// download from Hugging Face on first use and are cached by the SDK
// in the site's private storage. No API key: Desert Ant allows
// building and testing without one; a production app needs a free
// key from platform.desertant.com.
//
// Messages in:
//   { id, type: 'clear', audio }  48 kHz mono Float32Array
//   { id, type: 'who', audio }    48 kHz mono Float32Array
// Messages out:
//   { id, ok: true, audio } / { id, ok: true, turns }
//   { id, ok: false, stage: 'load' | 'run', error }
//   { id, progress: '...' }
// A 'load' failure lets the page retry on the main thread; a 'run'
// failure is reported and transcription continues without the model.
'use strict';

var CLEAR_URL = 'https://esm.sh/@desert-ant-labs/clear@6.1.0';
var WHO_URL = 'https://esm.sh/@desert-ant-labs/who@6.1.0';

var clearPromise = null;
var whoPromise = null;

function progressPoster(id, label) {
  return function (fraction) {
    if (typeof fraction === 'number' && fraction >= 0 && fraction <= 1) {
      self.postMessage({ id: id, progress: label + ' ' + Math.round(fraction * 100) + '%' });
    }
  };
}

function loadClear(id) {
  if (!clearPromise) {
    clearPromise = import(CLEAR_URL).then(function (mod) {
      return mod.Clear.load({ onProgress: progressPoster(id, 'Downloading the Clear model...') });
    });
    clearPromise.catch(function () { clearPromise = null; });
  }
  return clearPromise;
}

function loadWho(id) {
  if (!whoPromise) {
    whoPromise = import(WHO_URL).then(function (mod) {
      return mod.Who.load({ onProgress: progressPoster(id, 'Downloading the Who model...') });
    });
    whoPromise.catch(function () { whoPromise = null; });
  }
  return whoPromise;
}

self.onmessage = async function (event) {
  var msg = (event && event.data) || {};
  var id = msg.id;
  var stage = 'load';
  try {
    if (msg.type === 'clear') {
      var clear = await loadClear(id);
      stage = 'run';
      var result = await clear.enhance(msg.audio, 48000);
      var out = result.samples || (result.channels && result.channels[0]);
      if (!out) throw new Error('Clear returned no audio.');
      // Same length as the input, 48 kHz mono, so row timings and
      // the video stay in sync. Transferred, not copied.
      self.postMessage({ id: id, ok: true, audio: out }, [out.buffer]);
    } else if (msg.type === 'who') {
      var who = await loadWho(id);
      stage = 'run';
      var diar = await who.diarize({ samples: msg.audio, sampleRate: 48000 });
      // Drop speakers under 5% of the speech: a laugh or a jingle
      // can get a number of its own. The rest renumber by first
      // appearance.
      if (typeof diar.keepingSpeakers === 'function') {
        diar = diar.keepingSpeakers({ minimumShare: 0.05 });
      }
      var turns = (diar.turns || []).map(function (t) {
        return { speaker: t.speaker, start: t.start, end: t.end };
      });
      self.postMessage({ id: id, ok: true, turns: turns });
    } else {
      self.postMessage({ id: id, ok: false, stage: 'run', error: 'Unknown message type.' });
    }
  } catch (e) {
    self.postMessage({ id: id, ok: false, stage: stage, error: String((e && e.message) || e) });
  }
};
