// Pure-logic tests for docs/parakeet.js (chunking, token->word,
// word->chunk). The model itself is exercised separately; these
// pin the shapes the page's row grouping depends on.
const assert = require('node:assert');

(async () => {
  const { chunkBounds, tokensToWords, wordsToChunks } =
    await import('./docs/parakeet.js');

  // Short audio: one piece.
  assert.deepStrictEqual(chunkBounds(new Float32Array(16000 * 10)),
    [[0, 160000]]);
  // 60 s of silence: pieces <= 25 s, contiguous, covering all.
  const bounds = chunkBounds(new Float32Array(16000 * 60));
  assert.ok(bounds.length >= 3);
  assert.strictEqual(bounds[0][0], 0);
  assert.strictEqual(bounds[bounds.length - 1][1], 16000 * 60);
  for (let i = 0; i < bounds.length; i++) {
    assert.ok(bounds[i][1] - bounds[i][0] <= 25 * 16000);
    if (i) assert.strictEqual(bounds[i][0], bounds[i - 1][1]);
  }

  const vocab = ['<unk>', '▁What', '▁time', '?', '▁It', '▁starts', '.'];
  const words = tokensToWords([
    { id: 1, frame: 0, dur: 2 }, { id: 2, frame: 3, dur: 2 },
    { id: 3, frame: 6, dur: 1 }, { id: 4, frame: 25, dur: 1 },
    { id: 5, frame: 27, dur: 2 }, { id: 6, frame: 30, dur: 1 },
  ], vocab, 0);
  assert.deepStrictEqual(words.map((w) => w.text),
    ['What', 'time?', 'It', 'starts.']);
  assert.strictEqual(words[0].start, 0);
  assert.ok(words[2].start > 1.9 && words[2].start < 2.1);

  // Sentence punctuation and 0.8 s pauses both end chunks; shape
  // matches Whisper chunks ({text, timestamp:[start,end]}).
  const chunks = wordsToChunks(words);
  assert.strictEqual(chunks.length, 2);
  assert.strictEqual(chunks[0].text, 'What time?');
  assert.strictEqual(chunks[1].text, 'It starts.');
  assert.ok(Array.isArray(chunks[0].timestamp));

  console.log('parakeet.test.cjs: all checks pass');
})().catch((e) => { console.error(e); process.exit(1); });
