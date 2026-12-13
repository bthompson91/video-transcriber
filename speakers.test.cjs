// Node test for Who speaker labelling: docs/speakers.js
// speakerForSpan, plus groupRows from docs/app.js extracted verbatim
// so the merge of diarization turns into sheet rows is the shipped
// code, not a copy.
const fs = require('fs');
const vm = require('vm');
const { speakerForSpan } = require('./docs/speakers.js');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' - ' + detail : ''));
  if (!ok) failures++;
}

// Turns from the prototype run: two synthetic voices, question,
// answer, question.
const turns = [
  { speaker: 0, start: 0.0, end: 4.21 },
  { speaker: 1, start: 4.96, end: 10.9 },
  { speaker: 0, start: 11.79, end: 15.17 },
];
check('span inside turn 0', speakerForSpan(turns, 1, 3) === 0);
check('span inside turn 1', speakerForSpan(turns, 6, 8) === 1);
check('span straddling, bigger overlap wins', speakerForSpan(turns, 4.0, 6.0) === 1);
check('span in silence gap', speakerForSpan(turns, 4.3, 4.7) === null);
check('no turns', speakerForSpan(null, 0, 1) === null && speakerForSpan([], 0, 1) === null);
check('overlapping turns, bigger overlap wins',
  speakerForSpan([{ speaker: 0, start: 0, end: 10 }, { speaker: 1, start: 2, end: 4 }], 1, 5) === 0);

// Extract splitSentences + groupRows verbatim from app.js.
const src = fs.readFileSync(__dirname + '/docs/app.js', 'utf8');
let code = '';
for (const n of ['splitSentences', 'groupRows']) {
  const m = src.match(new RegExp('  function ' + n + '\\('));
  if (!m) throw new Error('function not found: ' + n);
  const start = m.index + 2;
  let i = src.indexOf('{', start), depth = 0, end = -1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  code += src.slice(start, end) + '\n';
}
const sandbox = { window: { VTSpeakers: { speakerForSpan } } };
vm.createContext(sandbox);
vm.runInContext(code + '\nthis.groupRows = groupRows;', sandbox);
const groupRows = sandbox.groupRows;

const chunks = [
  { text: 'Hello, can you tell me about the event?', timestamp: [0, 4.2] },
  { text: 'Yes, the gathering started at nine. Many brethren attended.', timestamp: [4.9, 10.9] },
  { text: 'Thank you, that is very helpful.', timestamp: [11.8, 15.2] },
];

const labelled = groupRows(chunks, 10, turns);
check('who rows count', labelled.length === 3, labelled.length + ' rows');
check('who speakers in order',
  labelled.map((r) => r.whoSpeaker).join(',') === '0,1,0',
  labelled.map((r) => r.whoSpeaker).join(','));
check('who row text unchanged', labelled[1].text === 'Yes, the gathering started at nine. Many brethren attended.');

const plain = groupRows(chunks, 10, null);
check('no who: whoSpeaker null', plain.every((r) => r.whoSpeaker == null));
check('no who: question heuristic kept',
  plain[0].speaker === 'interviewer' && plain[1].speaker === 'interviewee');

// Same speaker, question then statement: with Who there is no row
// break for the question mark alone inside one turn.
const oneTurn = groupRows(
  [{ text: 'Really? Yes really.', timestamp: [0, 4] }], 10,
  [{ speaker: 0, start: 0, end: 4 }]);
check('who: one turn one row', oneTurn.length === 1 && oneTurn[0].whoSpeaker === 0);

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
