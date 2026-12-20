// The Player View in the past, on the real server.js over a Postgres in memory (PGlite): no way in
// it offers dead-ends, and the DM's lantern never points at a place a node only stands in at
// another time (todo tmwx32gm5, 12-07). Nothing leaves this machine, and nothing here reads the
// production fixture (share-live.test.js does that, and isn't run here).
//
//   node --test server/test/share-past.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

Object.assign(process.env, {
  PORT: '0', NODE_ENV: 'test', DATABASE_URL: '', JWT_SECRET: 'atlas-share-past-test', SESSION_SECRET: 'atlas-share-past-test',
  AUTH_SERVICE_URL: '', SSO_CLIENT_ID: '', SSO_CLIENT_SECRET: '', APP_BASE_URL: '', BUG_WIDGET_KEY: '', EMBED_ORIGINS: '',
  GUEST_CLEANUP_ENABLED: 'false', ADMIN_CENTRAL_USER_IDS: '',
  R2_ACCOUNT_ID: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '', R2_PUBLIC_URL: '', R2_LEGACY_PUBLIC_URLS: '',
});
globalThis.fetch = async () => { throw new Error('no network in this test'); };

const DIST = path.join(__dirname, '..', '..', 'client', 'dist', 'index.html');
const SHELL = '<!doctype html><html><head><title>x</title></head><body><div id="root"></div></body></html>';
const TOKEN = 'share-past-test-token';

// Canon is 10, and all of 0-10 is open to players. On the World Map (10):
//   the Old Tower (20) stood until 3 (it burned in Session 2), and its inside is map 21;
//   the Inn (30) always stands, inside it map 31;
//   the Old Cemetery (50) always stands, inside it map 51.
// The Relic (40) is hidden in the Inn now (a DM-only spot) and shows in the Cemetery from 12 on.
// The Lantern Room (70) is a place whose pin starts at 12 and
// owns map 71, so nothing about it exists now.
const SEED = `
  INSERT INTO users (id, username, email, password_hash, central_user_id, is_guest) VALUES (1, 'dm', NULL, 'x', 9001, false);
  INSERT INTO worlds (id, name, created_by, timeline_enabled, timeline_current_time, share_token)
    VALUES (10, 'Vel Harrow', 1, true, 10, '${TOKEN}');
  INSERT INTO eras (world_id, name, start_time, end_time, player_visible) VALUES (10, 'The story so far', 0, 10, true);
  INSERT INTO maps (id, title, world_id, created_by) VALUES (10, 'World Map', 10, 1);
  UPDATE worlds SET root_map_id = 10 WHERE id = 10;
  INSERT INTO nodes (id, world_id, title, category, visibility, created_by) VALUES
    (20, 10, 'Old Tower', 'place', 'shared', 1),
    (30, 10, 'Inn', 'place', 'shared', 1),
    (40, 10, 'Relic', 'item', 'shared', 1),
    (50, 10, 'Old Cemetery', 'place', 'shared', 1),
    (70, 10, 'Lantern Room', 'place', 'shared', 1);
  INSERT INTO maps (id, title, world_id, created_by, owner_node_id) VALUES
    (21, 'Old Tower', 10, 1, 20), (31, 'Inn', 10, 1, 30), (51, 'Old Cemetery', 10, 1, 50), (71, 'Lantern Room', 10, 1, 70);
  UPDATE nodes SET interior_map_id = id + 1 WHERE id IN (20, 30, 50, 70);
  INSERT INTO placements (id, node_id, map_id, start_time, end_time, visibility) VALUES
    (20, 20, 10, NULL, 3, 'shared'),
    (30, 30, 10, NULL, NULL, 'shared'),
    (41, 40, 31, NULL, NULL, 'dm'),
    (42, 40, 51, 12, NULL, 'shared'),
    (50, 50, 10, NULL, NULL, 'shared'),
    (70, 70, 10, 12, NULL, 'shared');
  ${['users', 'worlds', 'maps', 'nodes', 'placements', 'eras'].map((t) => `SELECT setval(pg_get_serial_sequence('${t}', 'id'), 100);`).join('\n  ')}`;

let db, pool, base, server, send, madeDist;
test.before(async () => {
  const kit = await import('fleet-kit/test/security'); // before the app, so it sees it listen
  send = kit.send;
  const { createPglite, pglitePool } = await import('fleet-kit/test/pglite');
  db = await createPglite({ name: 'atlas' });
  pool = require('../config/database');
  Object.assign(pool, pglitePool(db));
  pool.connectTx = pool.connect;
  madeDist = !fs.existsSync(DIST);
  if (madeDist) {
    fs.mkdirSync(path.dirname(DIST), { recursive: true });
    fs.writeFileSync(DIST, SHELL);
  }
  require('../server');
  ({ server, base } = await kit.appListening());
  console.log = () => {}; // the request log
  await pool.query(SEED);
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  if (madeDist) {
    fs.rmSync(DIST, { force: true });
    try { fs.rmdirSync(path.dirname(DIST)); } catch { /* it held something else */ }
  }
});

// what a player's page asks, with its share link
const get = async (url) => {
  const r = await send(base, `/api/share/${TOKEN}${url}`, { method: 'GET', headers: { 'sec-fetch-site': 'same-origin' } });
  let data = null;
  try { data = JSON.parse(r.body); } catch { data = r.body; }
  return { status: r.status, data };
};
// the page loads every map at canon (no ?t=), so a way in is good only if this answers 200
const opensNow = async (mapId) => (await get(`/maps/${mapId}`)).status === 200;

test('the page can open what it is offered: the Inn and the Cemetery now, never the burned tower', async () => {
  assert.strictEqual(await opensNow(10), true);
  assert.strictEqual(await opensNow(31), true);
  assert.strictEqual(await opensNow(51), true);
  assert.strictEqual(await opensNow(21), false, 'the tower burned in Session 2, so its inside is gone now');
  assert.strictEqual(await opensNow(71), false, 'the Lantern Room does not stand yet');
});

test('looking back to Session 2, the burned tower offers no Go inside, and go there lands on its map', async () => {
  const sheet = await get('/nodes/20?t=2');
  assert.strictEqual(sheet.status, 200, JSON.stringify(sheet.data));
  assert.strictEqual(sheet.data.node.hasInterior, false, 'Go inside would dead-end on "This place isn\'t on your map"');
  assert.strictEqual(sheet.data.node.interiorMapId, null);
  const there = await get('/nodes/20/locate?t=2');
  assert.strictEqual(there.status, 200);
  assert.deepStrictEqual(there.data, { mapId: 10 }, 'where it stood then, a map the page can open');
  assert.strictEqual(await opensNow(there.data.mapId), true);
  // and from now, go there looks back to when it stood, on a map that opens
  const back = await get('/nodes/20/locate');
  assert.deepStrictEqual(back.data, { mapId: 10, t: 3 });
});

test('a place standing then and now still offers its inside in the past', async () => {
  const sheet = await get('/nodes/30?t=2');
  assert.strictEqual(sheet.status, 200);
  assert.strictEqual(sheet.data.node.hasInterior, true);
  assert.strictEqual(sheet.data.node.interiorMapId, 31);
  assert.deepStrictEqual((await get('/nodes/30/locate?t=2')).data, { mapId: 31 });
  assert.deepStrictEqual((await get('/nodes/30/locate')).data, { mapId: 31 });
});

test("every way in a sheet or go there offers, at any open moment, opens on the page", async () => {
  for (const t of [0, 2, 3, 5, 10]) {
    for (const id of [20, 30, 50]) {
      const sheet = await get(`/nodes/${id}?t=${t}`);
      if (sheet.status === 200 && sheet.data.node.hasInterior) assert.strictEqual(await opensNow(sheet.data.node.interiorMapId), true, `node ${id} at ${t}`);
      const there = await get(`/nodes/${id}/locate?t=${t}`);
      if (there.status === 200) assert.strictEqual(await opensNow(there.data.mapId), true, `go there ${id} at ${t}`);
    }
  }
});

const lantern = async () => (await get('/maps/10')).data.spotlight;
test("the Player View gives up on a call that never answers, like the editor's own", () => {
  for (const name of ['http', 'shareService']) {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'services', `${name}.js`), 'utf8');
    assert.match(src, /axios\.create\(\{[^\n]*\btimeout: 20000\b[^\n]*\}\)/, name);
  }
});

test("the DM's lantern never points at a place a node stands in only later", async () => {
  // the Relic: hidden in the Inn now, in the Cemetery from 12 on. The trail goes to the Inn and
  // stops one step short (the spot is secret), and says nothing of the Cemetery
  await pool.query('UPDATE worlds SET spotlight_node_id = 40 WHERE id = 10');
  const trail = await lantern();
  assert.deepStrictEqual(trail.map((s) => s.title), ['Inn']);
  assert.ok(!JSON.stringify(trail).includes('Cemetery'), JSON.stringify(trail));

  // with no spot now at all, it lights nothing
  await pool.query('DELETE FROM placements WHERE id = 41');
  assert.deepStrictEqual(await lantern(), []);
  // a place that stands only later lights nothing either
  await pool.query('UPDATE worlds SET spotlight_node_id = 70 WHERE id = 10');
  assert.deepStrictEqual(await lantern(), []);

  // and a visible spot now still lights the whole way, the node itself included
  await pool.query("INSERT INTO placements (node_id, map_id, visibility) VALUES (40, 31, 'shared')");
  await pool.query('UPDATE worlds SET spotlight_node_id = 40 WHERE id = 10');
  assert.deepStrictEqual((await lantern()).map((s) => s.title), ['Inn', 'Relic']);
  await pool.query('UPDATE worlds SET spotlight_node_id = NULL WHERE id = 10');
});
