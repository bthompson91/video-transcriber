// Speaker-turn lookup for the Who diarization results.
//
// Pure logic, no DOM: given Who's turns ([{speaker, start, end}] in
// seconds) and a transcript unit's time span, pick the speaker who
// overlaps that span the most. Returns null when no turn overlaps,
// so the caller falls back to the question/answer heuristic.
// Loaded as a classic script before app.js; also require()-able so
// speakers.test.cjs exercises the shipped code.
(function (root) {
  function speakerForSpan(turns, start, end) {
    if (!turns || !turns.length) return null;
    let best = null;
    let bestOverlap = 0;
    for (const turn of turns) {
      const overlap = Math.min(end, turn.end) - Math.max(start, turn.start);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = turn.speaker;
      }
    }
    return best;
  }

  root.VTSpeakers = { speakerForSpan };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { speakerForSpan };
  }
})(typeof window !== 'undefined' ? window : globalThis);
