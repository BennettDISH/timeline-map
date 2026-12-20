// The Forge API: the DM's doorway to their world's mind. The whole feature is a harness —
// without GEMINI_API_KEY (or with FORGE_ENABLED=0) every route except /status answers 404
// and nothing here ever runs, calls out, or writes. All routes require auth and are scoped
// to worlds the caller owns; nothing Forge-related is ever reachable from the share link.

const express = require('express');
const { rateLimit } = require('fleet-kit/server');
const pool = require('../config/database');
const { idParam, whole, cutOf, cutNote } = require('../lib/validate');
const { wrap: wrapWith, ownsWorld } = require('../lib/route');
const { authenticateToken } = require('../middleware/auth');
const { resolveImageUrl } = require('../utils/imageUrl');
const { plainMentions } = require('../lib/mentions');
const { enabled } = require('../forge/gemini');
const { converse, ensureMind } = require('../forge/mind');
const { discardBatch, allowAsks, paintAndStore, CAPS } = require('../forge/contract');
const spend = require('../lib/spend');
const room = require('../lib/room');
const { refuseWithoutStorage } = require('../lib/storeImage');
const router = express.Router();

router.use(authenticateToken);

// `allowance` is today's Forge spend for this account (lib/spend.js); a database blip leaves it
// out rather than switch the panel off. `perMessage` is the most one message can use: the turn,
// and one for each painting a proposal may hold.
router.get('/status', async (req, res) => {
  const allowance = await spend.allowance(req.user, 'forge').catch(() => null);
  res.json({ enabled: enabled(), allowance, perMessage: 1 + CAPS.images });
});

// The harness switch: everything below simply does not exist when the Forge is off.
router.use((req, res, next) => (enabled() ? next() : res.status(404).json({ message: 'Route not found' })));

// Generations call a paid API — keep an honest ceiling well above table use. The money itself
// is capped per account per day by the spend guard (a turn and each painting count one).
router.use(rateLimit({ windowMs: 60 * 60 * 1000, max: 120, message: 'Too many Forge requests from here — try again in an hour' }));

// the raw error (provider JSON, SQL, a stack) goes to the log; the DM gets one plain sentence
const wrap = wrapWith('forge', 'The Forge hit a problem — try again');
router.param('worldId', idParam);
router.param('id', idParam);


// GET /worlds/:worldId — the panel's state: conversation tail + pending batches.
router.get('/worlds/:worldId', wrap(async (req, res) => {
  const { worldId } = req.params;
  if (!(await ownsWorld(worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  // the site admin viewing as the owner (fleet-kit's View as) only reads: a world with no mind
  // yet shows an empty one, and none is made
  const mind = req.viewAs
    ? (await pool.query('SELECT * FROM world_minds WHERE world_id=$1', [worldId])).rows[0] || {}
    : await ensureMind(worldId);
  const messages = (await pool.query(
    'SELECT role, content, batch_id AS "batchId", created_at FROM mind_messages WHERE world_id=$1 ORDER BY id DESC LIMIT 60', [worldId])).rows.reverse();
  const rows = (await pool.query(
    `SELECT id, summary, created, asks, asks_state, created_at FROM forge_batches WHERE world_id=$1 AND status='pending' ORDER BY id DESC LIMIT 20`,
    [worldId])).rows;
  // plain-word lines for pending asks, with titles resolved so the DM reads names, not ids
  const nids = new Set(), eids = new Set(), mids = new Set();
  for (const b of rows) if (b.asks_state === 'pending') for (const a of (b.asks || [])) {
    if (a.node != null) nids.add(a.node);
    if (a.era != null) eids.add(a.era);
    if (a.map != null) mids.add(a.map);
    if (a.to_map != null) mids.add(a.to_map);
  }
  const nameOf = async (table, ids, col) => { // never a name from another world, whatever id the mind emits
    if (!ids.size) return new Map();
    const r = await pool.query(`SELECT id, ${col} AS t FROM ${table} WHERE id = ANY($1) AND world_id = $2`, [[...ids], req.params.worldId]);
    return new Map(r.rows.map((x) => [x.id, x.t]));
  };
  const nT = await nameOf('nodes', nids, 'title'), eT = await nameOf('eras', eids, 'name'), mT = await nameOf('maps', mids, 'title');
  // an ask whose target has since been deleted (or was never this world's) cannot be done
  const gone = (a) => (a.node != null && !nT.has(a.node)) || (a.era != null && !eT.has(a.era))
    || (a.map != null && !mT.has(a.map)) || (a.to_map != null && !mT.has(a.to_map));
  const askLine = (a) => { const line = askWords(a); return gone(a) ? `✕ ${line} — no longer possible, it is gone` : line; };
  const askWords = (a) => {
    const nn = nT.get(a.node) || `#${a.node}`;
    if (a.op === 'move') return a.to_map != null
      ? `Move “${nn}” onto “${mT.get(a.to_map) || `#${a.to_map}`}”`
      : `Move “${nn}” to a new spot on “${mT.get(a.map) || `#${a.map}`}”`;
    if (a.op === 'edit') {
      // the card shows the proposed words, so Allow never approves text the DM has not read
      const ex = (t) => (t.length > 140 ? `${t.slice(0, 140)}…` : t);
      const parts = [];
      if (a.title != null) parts.push(`rename it “${a.title}”`);
      if (a.category != null) parts.push(`make it a ${a.category}`);
      if (a.body != null) parts.push(`rewrite its description to “${ex(a.body)}”`);
      if (a.dm_note != null) parts.push(`rewrite its DM notes to “${ex(a.dm_note)}”`);
      return `“${nn}”: ${parts.join('; ')}`;
    }
    if (a.op === 'drop_era') return `Remove the era “${eT.get(a.era) || `#${a.era}`}”`;
    if (a.op === 'reveal') return `Reveal “${nn}” to players`;
    return 'Something unrecognized';
  };
  const batches = rows.map((b) => ({
    id: b.id, summary: b.summary,
    counts: Object.fromEntries(Object.entries(b.created || {}).filter(([, v]) => Array.isArray(v) && v.length > 0).map(([k, v]) => [k, v.length])),
    asksState: b.asks_state,
    asksText: b.asks_state === 'pending' ? (b.asks || []).map(askLine) : [],
    asksLive: b.asks_state === 'pending' ? (b.asks || []).filter((a) => !gone(a)).length : 0,
  }));
  let styleImage = null;
  if (mind.style_image_id) {
    const im = (await pool.query('SELECT id, file_path FROM images WHERE id=$1', [mind.style_image_id])).rows[0];
    if (im) styleImage = { id: im.id, url: resolveImageUrl(req, im.file_path) };
  }
  res.json({
    artStyle: mind.art_style || '', lore: mind.lore || '', bible: mind.bible || '',
    genSize: mind.gen_size || 'medium', styleImage,
    messages, batches,
  });
}));

// PATCH /worlds/:worldId/mind — the DM's hands on the mind itself: art style, memory,
// creation size, and the style anchor (an image of this world, or null to let the next
// painting become the anchor). Everything the mind runs on stays inspectable and editable.
router.patch('/worlds/:worldId/mind', wrap(async (req, res) => {
  const { worldId } = req.params;
  if (!(await ownsWorld(worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  await ensureMind(worldId);
  const sets = [], vals = [];
  const b = req.body || {};
  let cut = null; // a text longer than its field holds: the answer says only its beginning was kept
  const upTo = (k, max) => { const kept = b[k].slice(0, max); cut ||= cutOf(k, b[k], kept); return kept; };
  if ('art_style' in b) {
    if (typeof b.art_style !== 'string') return res.status(400).json({ message: 'art_style must be text' });
    b.art_style = b.art_style.trim();
    sets.push(`art_style=$${vals.push(upTo('art_style', 4000))}`);
  }
  if ('lore' in b) {
    if (typeof b.lore !== 'string') return res.status(400).json({ message: 'lore must be text' });
    sets.push(`lore=$${vals.push(b.lore.slice(-20000))}`); // the newest memory is the memory worth keeping
  }
  if ('bible' in b) {
    if (typeof b.bible !== 'string') return res.status(400).json({ message: 'bible must be text' });
    sets.push(`bible=$${vals.push(upTo('bible', 100000))}`);
  }
  if ('gen_size' in b) {
    if (!['small', 'medium', 'large'].includes(b.gen_size)) return res.status(400).json({ message: 'gen_size must be small, medium, or large' });
    sets.push(`gen_size=$${vals.push(b.gen_size)}`);
  }
  if ('style_image_id' in b) {
    if (b.style_image_id === null) sets.push('style_image_id=NULL');
    else {
      const id = Number(b.style_image_id);
      const im = (await pool.query('SELECT id FROM images WHERE id=$1 AND world_id=$2', [id, worldId])).rows[0];
      if (!im) return res.status(400).json({ message: 'That image is not in this world' });
      sets.push(`style_image_id=$${vals.push(id)}`);
    }
  }
  if (sets.length) {
    vals.push(worldId);
    await pool.query(`UPDATE world_minds SET ${sets.join(', ')}, updated_at=CURRENT_TIMESTAMP WHERE world_id=$${vals.length}`, vals);
  }
  res.json({ ok: true, ...cutNote({ cut }) });
}));

// POST /worlds/:worldId/chat — one turn with the mind. May create (staged, DM-only).
// One turn per world at a time: two turns would write memory over each other.
const inFlight = new Set();
router.post('/worlds/:worldId/chat', wrap(async (req, res) => {
  const { worldId } = req.params;
  if (!(await ownsWorld(worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message) return res.status(400).json({ message: 'Say something to the mind' });
  if (message.length > 12000) return res.status(400).json({ message: 'Messages are limited to 12,000 characters — split it in two' });
  if (inFlight.has(worldId)) return res.status(409).json({ message: 'The mind is still working on your last message — wait for its reply' });
  // where the DM is standing — verified against this world, never trusted from the client
  // (ids only: the mind reads the full rows itself)
  const context = {};
  const mapId = Number(req.body?.context?.mapId);
  if (Number.isInteger(mapId)) {
    const m = (await pool.query('SELECT id FROM maps WHERE id=$1 AND world_id=$2', [mapId, worldId])).rows[0];
    if (m) context.mapId = m.id;
  }
  const nodeId = Number(req.body?.context?.nodeId);
  if (Number.isInteger(nodeId)) {
    const n = (await pool.query('SELECT id FROM nodes WHERE id=$1 AND world_id=$2', [nodeId, worldId])).rows[0];
    if (n) context.nodeId = n.id;
  }
  inFlight.add(worldId);
  try {
    if (!(await spend.charge(req, res, 'forge'))) return; // the turn is one use; its paintings are counted when the reply asks for them
    const out = await converse({ worldId: Number(worldId), user: req.user, message, context });
    res.json(out);
  } finally {
    inFlight.delete(worldId);
  }
}));

// Batches: keep (it stays, card goes away) or discard (everything it made is removed).
router.post('/worlds/:worldId/batches/:id/keep', wrap(async (req, res) => {
  if (!(await ownsWorld(req.params.worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  // keeping a batch lapses any still-pending asks — permission is never granted by inaction
  const r = await pool.query(
    `UPDATE forge_batches SET status='kept',
       asks_state = CASE WHEN asks_state='pending' THEN 'refused' ELSE asks_state END
     WHERE id=$1 AND world_id=$2 AND status='pending' RETURNING id`,
    [req.params.id, req.params.worldId]);
  if (!r.rowCount) return res.status(404).json({ message: 'That card was already kept or unmade' });
  res.json({ ok: true });
}));

// The permission gate on a batch's asks: Allow executes them (undo recorded for Unmake),
// Refuse lets them lapse. Either way the batch's creations are untouched.
router.post('/worlds/:worldId/batches/:id/allow', wrap(async (req, res) => {
  if (!(await ownsWorld(req.params.worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  const out = await allowAsks({ worldId: Number(req.params.worldId), batchId: Number(req.params.id) });
  if (!out) return res.status(404).json({ message: 'Those asks were already answered' });
  res.json(out);
}));
router.post('/worlds/:worldId/batches/:id/refuse', wrap(async (req, res) => {
  if (!(await ownsWorld(req.params.worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  const r = await pool.query(
    `UPDATE forge_batches SET asks_state='refused' WHERE id=$1 AND world_id=$2 AND asks_state='pending' RETURNING id`,
    [req.params.id, req.params.worldId]);
  if (!r.rowCount) return res.status(404).json({ message: 'Those asks were already answered' });
  res.json({ ok: true });
}));
router.post('/worlds/:worldId/batches/:id/discard', wrap(async (req, res) => {
  if (!(await ownsWorld(req.params.worldId, req.user.id))) return res.status(404).json({ message: 'World not found' });
  const out = await discardBatch({ worldId: Number(req.params.worldId), batchId: Number(req.params.id) });
  if (!out) return res.status(404).json({ message: 'That card was already kept or unmade' });
  // the DM built on this creation: nothing was touched — the card says what stands in the way
  if (out.blocked) return res.status(409).json({ message: 'Unmake would take things you built on this creation — move them out first', blocked: out.blocked });
  res.json(out);
}));

// POST /nodes/:id/art — paint this node's portrait/token in the world's style and attach it.
router.post('/nodes/:id/art', wrap(async (req, res) => {
  const n = (await pool.query(
    `SELECT n.id, n.world_id, n.title, n.category, n.image_id, LEFT(COALESCE(n.body,''),300) AS body
     FROM nodes n WHERE n.id=$1`, [req.params.id])).rows[0];
  if (!n || !(await ownsWorld(n.world_id, req.user.id))) return res.status(404).json({ message: 'Node not found' });
  const mind = await ensureMind(n.world_id);
  const guidance = typeof req.body?.guidance === 'string' ? req.body.guidance.slice(0, 500) : '';
  const prompt = [`${n.title} (${n.category})`, plainMentions(n.body), guidance].filter(Boolean).join('. '); // a mention paints as its name
  if (refuseWithoutStorage(res)) return; // a painting with nowhere to be kept is never made or charged
  if (!(await spend.charge(req, res, 'forge'))) return;
  const img = await paintAndStore({ worldId: n.world_id, userId: req.user.id, kind: 'art', prompt, artStyle: mind.art_style, name: `${n.title} — art` });
  // Fresh art on a bare node clearly wants to be seen: flip it to an image pin.
  // Replacing existing art keeps whatever pin the DM chose.
  if (n.image_id == null) await pool.query(`UPDATE nodes SET image_id=$1, pin='image', updated_at=CURRENT_TIMESTAMP WHERE id=$2`, [img.id, n.id]);
  else await pool.query('UPDATE nodes SET image_id=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2', [img.id, n.id]);
  res.json({ image: { id: img.id, url: img.url } });
}));

// POST /maps/:id/backdrop — paint this map's backdrop in the world's style and set it.
router.post('/maps/:id/backdrop', wrap(async (req, res) => {
  const m = (await pool.query('SELECT id, world_id, title, image_id FROM maps WHERE id=$1', [req.params.id])).rows[0];
  if (!m || !(await ownsWorld(m.world_id, req.user.id))) return res.status(404).json({ message: 'Map not found' });
  const mind = await ensureMind(m.world_id);
  const guidance = typeof req.body?.guidance === 'string' ? req.body.guidance.slice(0, 500) : '';
  // the painting is seen by players whenever the map is — hidden things must not steer it
  // (the Party's footsteps are not terrain, and a node placed twice is one feature)
  const feats = (await pool.query(
    `SELECT n.title FROM placements p JOIN nodes n ON n.id=p.node_id
     WHERE p.map_id=$1 AND p.visibility != 'dm' AND n.visibility != 'dm' AND n.category <> 'party'
     GROUP BY n.id, n.title ORDER BY MIN(p.id) LIMIT 12`, [m.id])).rows;
  const prompt = [
    `the terrain of "${m.title}"`,
    feats.length ? `with ground for these features (do not label them): ${feats.map((f) => f.title).join(', ')}` : '',
    guidance,
  ].filter(Boolean).join('. ');
  // with a start moment the painting is a PERIOD's art (a new timed backdrop from then on);
  // without one it is the base art
  const start = req.body?.start_time == null ? null : whole(req.body.start_time);
  if (start === undefined) return res.status(400).json({ message: 'A period starts at a whole number on the clock' });
  // a period's art is a new period backdrop: a world that holds the most is told before any painting (lib/room.js)
  const fit = start == null ? null : await room.check(pool, m.world_id, { backdrops: 1 });
  if (fit?.refused) return res.status(400).json({ message: fit.refused });
  if (refuseWithoutStorage(res)) return;
  if (!(await spend.charge(req, res, 'forge'))) return;
  const img = await paintAndStore({ worldId: m.world_id, userId: req.user.id, kind: 'backdrop', prompt: start == null ? prompt : `${prompt}. This is how it looks in a later period`, artStyle: mind.art_style, name: `${m.title} — ${start == null ? 'backdrop' : `from ${start}`}` });
  if (start == null) {
    await pool.query('UPDATE maps SET image_id=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2', [img.id, m.id]);
    return res.json({ image: { id: img.id, url: img.url } });
  }
  const b = (await pool.query('INSERT INTO map_backdrops (map_id, image_id, start_time, end_time) VALUES ($1,$2,$3,NULL) RETURNING id', [m.id, img.id, start])).rows[0];
  res.json({ image: { id: img.id, url: img.url }, backdropId: b.id, start, ...(fit?.near ? { room: fit.near } : {}) });
}));

module.exports = router;
