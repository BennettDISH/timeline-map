// The Forge, run locally (no database, no network): a mind that returns null or bare-string
// entries gets validator errors, never a crash; and the DM's session notes reach the mind as
// plain text, newest session first, within their budget.
//
//   node --test server/test/contract.test.js
const test = require('node:test');
const assert = require('node:assert');
const { validateBatch } = require('../forge/contract');
const { noteText, sessionNotes, NOTES_BUDGET } = require('../forge/notes');

test('a rich note reads as plain text: headings, bullets, paragraphs, entities', () => {
  const t = noteText('<h4>Where everyone is</h4><ul><li><b>The party:</b> on the slipway</li><li>Tommen &amp; Riven</li></ul><p>Morvath &lt;3 the ring</p>');
  assert.strictEqual(t, '## Where everyone is\n\n- The party: on the slipway\n- Tommen & Riven\n\nMorvath <3 the ring');
  assert.strictEqual(noteText('plain line one\nline two'), 'plain line one\nline two');
  assert.strictEqual(noteText(null), '');
});
test('session notes come newest first, a prep marked as no canon, and nothing when there are none', async () => {
  const rows = [
    { name: 'Session 4', start_time: 40, end_time: 49, prep_note: '<p>Elowen tonight</p>', recap_note: '' },
    { name: 'Session 3 — The Lantern Room', start_time: 30, end_time: 39, prep_note: null, recap_note: '<p>Celeste listened</p>' },
  ];
  const db = (r) => ({ query: async (sql, params) => { assert.match(sql, /ORDER BY start_time DESC/); assert.deepStrictEqual(params, [29]); return { rows: r }; } });
  const s = await sessionNotes(29, db(rows));
  assert.ok(s.startsWith("THE DM'S SESSION NOTES"), s);
  assert.ok(s.indexOf('== Session 4 (40–49) ==') < s.indexOf('== Session 3 — The Lantern Room (30–39) =='));
  assert.match(s, /PREP — the DM's plan before it was played \(possibilities, not canon\):\nElowen tonight/);
  assert.match(s, /RECAP — what happened at the table:\nCeleste listened/);
  assert.strictEqual(await sessionNotes(29, db([])), '');
});
test('the notes stay within their budget and say what was left out', async () => {
  const big = `<p>${'x'.repeat(NOTES_BUDGET)}</p>`;
  const db = { query: async () => ({ rows: [
    { name: 'Session 3', start_time: 30, end_time: 39, prep_note: '', recap_note: big },
    { name: 'Session 2', start_time: 20, end_time: 29, prep_note: '', recap_note: '<p>small</p>' },
    { name: 'Session 1', start_time: 10, end_time: 19, prep_note: '', recap_note: '<p>small</p>' },
  ] }) };
  const s = await sessionNotes(29, db);
  assert.match(s, /2 older sessions not shown/);
  assert.match(s, /\[… cut short\]$/);
  assert.ok(!s.includes('Session 2'));
  assert.ok(s.length < NOTES_BUDGET + 400, `${s.length}`);
});

const world = { timeline_min_time: 0, timeline_max_time: 100 };
const shapes = [
  { nodes: ['The Old Mill'] },
  { nodes: [null] },
  { nodes: [{ key: 'a', title: 'A', placements: [null] }] },
  { nodes: [{ key: 'a', title: 'A', facts: ['x'] }] },
  { images: [null] }, { links: [null] }, { asks: [null] }, { maps: [null] }, { eras: [null] }, { backdrops: [null] },
  { enrich: [null] }, { enrich: [{ node: 1, place: [null], facts: ['x'] }] }, { enrich_maps: [null] },
];
test('null and bare-string entries are validator errors, not throws', () => {
  for (const b of shapes) {
    let errs;
    assert.doesNotThrow(() => { errs = validateBatch(b, world); }, JSON.stringify(b));
    assert.ok(errs.length > 0, `should complain about ${JSON.stringify(b)}`);
  }
});
test('a pin size with a decimal is rounded: the column is whole pixels, and a refused one lost the batch', () => {
  const b = { summary: 'ok', nodes: [{ key: 'n1', title: 'A', pin_size: 64.5 }, { key: 'n2', title: 'B', pin_size: 12.2 }, { key: 'n3', title: 'C', pin_size: '80' }, { key: 'n4', title: 'D' }] };
  assert.deepStrictEqual(validateBatch(b, world), []);
  assert.deepStrictEqual(b.nodes.map((n) => n.pin_size), [65, 24, 80, 64]);
});
test('a sound batch still validates clean', () => {
  const b = { summary: 'ok', nodes: [{ key: 'n1', title: 'A place', category: 'place', placements: [{ map: 1, x: 10, y: 10 }] }] };
  assert.deepEqual(validateBatch(b, world), []);
  assert.equal(b.nodes[0].placements.length, 1);
});
test('null is an open end: "from 60 on" stays so, and a null start sets the standing backdrop', () => {
  const b = { summary: 'ok',
    images: [{ key: 'i', kind: 'backdrop', prompt: 'a moor' }],
    nodes: [{ key: 'n1', title: 'A place', pin_size: null,
      placements: [{ map: 1, x: null, y: null, start: 60, end: null }, { map: 1, start: null, end: 60 }, { map: 1, start: null, end: null }],
      facts: [{ body: 'Burned down', start: 60, end: null }] }],
    maps: [{ key: 'm1', title: 'Inside', owner: 'n1', focus_start: null, focus_end: null }, { key: 'm2', title: 'Under', owner: 5, focus_start: null, focus_end: 60 }],
    enrich: [{ node: 7, facts: [{ body: 'Gone', start: 60, end: null }], place: [{ map: 1, start: 60, end: null }] }],
    backdrops: [{ map: 1, image: 'i', start: null, end: null }, { map: 1, image: 'i', start: 60, end: null }],
    eras: [{ name: 'The quiet', start: null, end: null }] };
  assert.deepStrictEqual(validateBatch(b, world), []);
  const span = (o) => [o.start, o.end];
  assert.deepStrictEqual(b.nodes[0].placements.map(span), [[60, null], [null, 60], [null, null]]);
  assert.deepStrictEqual([b.nodes[0].placements[0].x, b.nodes[0].placements[0].y, b.nodes[0].pin_size], [50, 50, 64], 'no spot is the middle, no size the usual one');
  assert.deepStrictEqual([b.nodes[0].facts[0], b.enrich[0].facts[0], b.enrich[0].place[0]].map(span), [[60, null], [60, null], [60, null]]);
  assert.deepStrictEqual(b.maps.map((m) => [m.focus_start, m.focus_end]), [[null, null], [null, 60]]);
  assert.deepStrictEqual(b.backdrops.map(span), [[null, null], [60, null]], 'a null start sets the standing backdrop');
  assert.deepStrictEqual(b.eras.map(span), [[0, 100]], 'an era with no bounds spans the clock');
});
