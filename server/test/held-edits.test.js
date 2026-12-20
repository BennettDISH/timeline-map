// The workspace's edits on their way to the server (client/src/utils/heldEdits.js): nothing typed is
// lost because the connection was gone for a moment, whatever the DM goes on to meanwhile.
//
//   node --test server/test/held-edits.test.js
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const util = (name) => import(pathToFileURL(path.join(__dirname, '../../client/src/utils', name)).href);
const until = async (ok, what) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail(`never: ${what}`); };

// a server that keeps what it is sent, and can be out of reach
function server() {
  const s = { down: false, stored: {}, calls: [] };
  s.send = async (id, patch, retried) => {
    s.calls.push([id, patch, !!retried]);
    await new Promise((r) => setTimeout(r, 2));
    if (s.down) throw new Error('Network Error');
    s.stored[id] = { ...s.stored[id], ...patch };
  };
  return s;
}

test('a save that did not get through is kept while the DM goes on to another thing', async () => {
  const { heldEdits } = await util('heldEdits.js');
  const s = server();
  const notes = heldEdits({ send: s.send, pause: 5, again: 20 });
  s.down = true;
  notes.edit(1, { dm_note: 'The innkeeper lies' });
  await until(() => notes.stuck(), 'the first save fails');
  notes.edit(2, { dm_note: 'Another map' });
  await until(() => s.calls.some(([id]) => id === 2), 'the second one goes out');
  assert.deepStrictEqual(notes.of(1), { dm_note: 'The innkeeper lies' }, 'still there for its box to show');
  assert.ok(notes.busy() && notes.stuck());
  s.down = false;
  await until(() => !notes.busy(), 'both land once the connection is back');
  assert.deepStrictEqual(s.stored, { 1: { dm_note: 'The innkeeper lies' }, 2: { dm_note: 'Another map' } });
  assert.strictEqual(notes.of(1), null);
});

test('a pair of bounds is tried again as a pair, with the newest value of each', async () => {
  const { heldEdits } = await util('heldEdits.js');
  const s = server();
  const lives = heldEdits({ send: s.send, together: true, pause: 5, again: 1000 });
  s.down = true;
  lives.edit(7, { start_time: 30 });
  lives.edit(7, { end_time: 40 });
  await until(() => lives.stuck(), 'they fail');
  s.down = false;
  lives.edit(7, { end_time: 45 });
  await until(() => !lives.busy(), 'they land');
  assert.deepStrictEqual(s.calls.at(-1), [7, { start_time: 30, end_time: 45 }, false]);
  // a reversed pair waits for its other half
  lives.edit(7, { start_time: 60 }, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(s.calls.length, 2);
  lives.edit(7, { end_time: 70 });
  await until(() => !lives.busy(), 'the pair lands');
  assert.deepStrictEqual(s.stored[7], { start_time: 60, end_time: 70 });
});

test('an older save never lands on a newer one, and a refused one is dropped', async () => {
  const { heldEdits } = await util('heldEdits.js');
  const answers = [], stored = [], back = [];
  const send = (id, patch) => new Promise((yes, no) => { answers.push({ yes: () => { stored.push(patch.body); yes(); }, no }); });
  const nodes = heldEdits({ send, onRefused: (id, patch) => back.push([id, patch]), pause: 1, again: 5 });
  nodes.edit(1, { body: 'one' });
  await until(() => answers.length === 1, 'the first goes out');
  nodes.edit(1, { body: 'one two' });
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(answers.length, 1, 'the second waits for the first one to be answered');
  answers[0].no(new Error('timeout'));
  await until(() => answers.length === 2, 'the newer text goes, not the older again');
  answers[1].yes();
  await until(() => !nodes.busy(), 'it lands');
  assert.deepStrictEqual(stored, ['one two']);

  nodes.edit(1, { body: 5 });
  await until(() => answers.length === 3, 'a third');
  answers[2].no({ response: { status: 400 } });
  await until(() => !nodes.busy(), 'refused: not tried again');
  assert.deepStrictEqual(back, [[1, { body: 5 }]]);
});

test('the save that finds the sign-in lapsed is kept for after signing in, with all the rest', async () => {
  const { heldEdits, refused } = await util('heldEdits.js');
  const { unsavedItems, unsavedUrl } = await util('unsaved.js');
  let stashed = null, over = true;
  const held = {};
  // the page hears that the session is over before the save itself is answered (services/http.js)
  const send = async () => { if (!over) return; stashed = unsavedItems(held); throw Object.assign(new Error('401'), { response: { status: 401 } }); };
  held.nodes = heldEdits({ send, pause: 1, again: 50 });
  held.lives = heldEdits({ send, together: true, pause: 10000 });
  held.notes = heldEdits({ send, pause: 10000 });
  held.lives.edit(7, { start_time: 30 });
  held.lives.edit(7, { end_time: 40 });
  held.notes.edit(3, { dm_note: 'The plan' });
  held.nodes.edit(1, { body: 'What was just typed' });
  await until(() => stashed, 'the save goes out');
  const all = [{ nodeId: 1, patch: { body: 'What was just typed' } }, { placementId: 7, patch: { start_time: 30, end_time: 40 } }, { mapId: 3, patch: { dm_note: 'The plan' } }];
  assert.deepStrictEqual(stashed, all);
  await until(() => held.nodes.stuck(), 'it is answered');
  assert.deepStrictEqual(unsavedItems(held), all, 'and still there when another call finds the same');
  assert.deepStrictEqual(all.map(unsavedUrl), ['/api/atlas/nodes/1', '/api/atlas/placements/7', '/api/atlas/maps/3']);
  assert.deepStrictEqual([400, 404, 409, 401, 408, 429, 500].map((status) => refused({ response: { status } })), [true, true, true, false, false, false, false]);
  assert.strictEqual(refused(new Error('Network Error')), false);
  over = false;
  held.lives.flush(); held.notes.flush();
  await until(() => !unsavedItems(held).length, 'signed in again, they all land');
});

test('edits put back after signing in again survive a connection that is gone at that moment', async () => {
  const { heldEdits } = await util('heldEdits.js');
  const { unsavedItems, putBack } = await util('unsaved.js');
  const s = server();
  const held = {};
  for (const kind of ['nodes', 'lives', 'notes']) held[kind] = heldEdits({ send: (id, patch) => s.send(`${kind} ${id}`, patch), pause: 1, again: 20 });
  const kept = [{ nodeId: 1, patch: { body: 'Half a page' } }, { nodeId: 2, patch: { title: 'Inn' } }, { placementId: 7, patch: { start_time: 30 } }, { mapId: 3, patch: { dm_note: 'The plan' } }];
  s.down = true;
  assert.strictEqual(putBack([...kept, null, { nodeId: 9 }, { other: 1, patch: {} }], held), 4);
  await until(() => s.calls.length >= 4, 'they all go out');
  assert.deepStrictEqual(unsavedItems(held), kept, 'none of them is lost');
  s.down = false;
  await until(() => !unsavedItems(held).length, 'they land');
  assert.deepStrictEqual(s.stored, { 'nodes 1': { body: 'Half a page' }, 'nodes 2': { title: 'Inn' }, 'lives 7': { start_time: 30 }, 'notes 3': { dm_note: 'The plan' } });
});

test('a session note just saved is in the world at once, so its box is never filled with the older text', async () => {
  const { withNotes } = await util('sessionNote.js');
  const eras = [{ id: 4, name: 'Session 1', prepNote: 'Old plan', recapNote: '' }, { id: 5, name: 'Session 2', prepNote: '', recapNote: '' }];
  assert.deepStrictEqual(withNotes(eras, 4, { recap_note: '<p>They won</p>' }), [{ id: 4, name: 'Session 1', prepNote: 'Old plan', recapNote: '<p>They won</p>' }, eras[1]]);
  assert.deepStrictEqual(withNotes(eras, 5, { name: 'Session two', prep_note: '' }), eras);
  assert.deepStrictEqual(withNotes(undefined, 5, {}), []);
});

test('session notes that could not save are kept with the rest, for a switch of session, a reload or a sign-in', async () => {
  const { heldEdits } = await util('heldEdits.js');
  const { unsavedItems, unsavedUrl, putBack } = await util('unsaved.js');
  const s = server();
  const eras = heldEdits({ send: s.send, pause: 1, again: 20 });
  s.down = true;
  eras.edit(4, { recap_note: '<p>They won</p>' });
  await until(() => eras.stuck(), 'the save fails');
  eras.edit(5, { prep_note: '<p>Next time</p>' }); // on to another session
  assert.deepStrictEqual(eras.of(4), { recap_note: '<p>They won</p>' }, 'the first one shows it still');
  const items = unsavedItems({ eras });
  assert.deepStrictEqual(items, [{ eraId: 4, patch: { recap_note: '<p>They won</p>' } }, { eraId: 5, patch: { prep_note: '<p>Next time</p>' } }]);
  assert.strictEqual(unsavedUrl(items[0]), '/api/atlas/eras/4');
  s.down = false;
  await until(() => !eras.busy(), 'they land by themselves');
  s.stored = {};
  assert.strictEqual(putBack(items, { eras }), 2);
  await until(() => !eras.busy(), 'and when put back');
  assert.deepStrictEqual(s.stored, { 4: { recap_note: '<p>They won</p>' }, 5: { prep_note: '<p>Next time</p>' } });
});

test('a period text is kept from its first letter, though it is sent only when its box is left', async () => {
  const { heldEdits } = await util('heldEdits.js');
  const { unsavedItems, unsavedUrl, putBack } = await util('unsaved.js');
  const s = server();
  const facts = heldEdits({ send: s.send, pause: 1, again: 20 });
  facts.edit(8, { body: 'The gate is sh' }, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual([s.calls.length, facts.of(8)], [0, { body: 'The gate is sh' }]);
  const items = unsavedItems({ facts });
  assert.deepStrictEqual([items, unsavedUrl(items[0])], [[{ factId: 8, patch: { body: 'The gate is sh' } }], '/api/atlas/facts/8']);
  facts.edit(8, { body: 'The gate is shut' }, true);
  assert.strictEqual(await facts.flush(), true);
  assert.deepStrictEqual([s.calls.length, s.stored], [1, { 8: { body: 'The gate is shut' } }]);
  putBack(items, { facts });
  await until(() => !facts.busy(), 'it lands when put back');
  assert.strictEqual(s.stored[8].body, 'The gate is sh');
});

test('an undo that did not get through goes back where it was, for the next Ctrl+Z', async () => {
  const { without, putBackUndo } = await util('undos.js');
  const u = (undoId) => ({ undoId, text: `${undoId}` });
  const before = [u(1), u(2), u(3)];
  assert.deepStrictEqual(putBackUndo(without(before, 3), before, 3), before);
  assert.deepStrictEqual(putBackUndo([...without(before, 2), u(4)], before, 2), [u(1), u(2), u(3), u(4)]);
  assert.deepStrictEqual(putBackUndo([u(3), u(4)], before, 1), [u(1), u(3), u(4)]);
  assert.deepStrictEqual(putBackUndo([u(4)], [], 9), [u(4)], 'one from Recently deleted was never on the list');
  assert.deepStrictEqual(putBackUndo(before, before, 2), before);
});
