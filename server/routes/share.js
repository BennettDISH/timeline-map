const express = require('express');
const { rateLimit } = require('fleet-kit/server');
const pool = require('../config/database');
const { resolveImageUrl } = require('../utils/imageUrl');
const { CATEGORIES } = require('../lib/vocab');
const { mentionIds, mentionsForPlayers, plainMentions } = require('../lib/mentions');
const { stockBedOf } = require('../lib/stockBeds');
const room = require('../lib/room');
const router = express.Router();

// The public Player View API (UX-REDESIGN Phase 4's "shareable link"). No auth — the token in
// the URL is the capability, minted and revoked by the world owner in the Atlas Share popover.
// Everything is filtered SERVER-SIDE: DM-only nodes and placements never leave the database,
// and while the timeline is enabled neither does anything outside the current moment. The
// DM-side "Player" toggle is just a preview of what these routes actually enforce.

const wrap = require('../lib/route').wrap('share');

const notFound = (res) => res.status(404).json({ message: 'Not found' });

async function worldOf(token) {
  if (!token || token.length < 10) return null;
  const r = await pool.query(
    `SELECT id, name, root_map_id, timeline_enabled, timeline_current_time, timeline_time_unit, spotlight_node_id, sound_cues
     FROM worlds WHERE share_token = $1`, [token]);
  const w = r.rows[0] || null;
  if (w) w.pending = await pendingForge(w.id);
  return w;
}

// A PENDING Forge batch is the DM's preview, not the players' to see. Until Keep, everything
// a batch wrote is held back here: the maps it built (even interiors hung on shared nodes),
// the links, timed backdrops and facts it added, and — on existing things — the art, body
// and standing backdrop it changed are served as they were before. Unmake then removes it
// without players ever having seen it.
async function pendingForge(worldId) {
  const rows = (await pool.query(`SELECT created FROM forge_batches WHERE world_id = $1 AND status = 'pending'`, [worldId])).rows;
  const p = { maps: new Set(), links: new Set(), backdrops: new Set(), facts: new Set(), nodeArt: new Map(), nodeBody: new Set(), mapArt: new Map(), imagePath: new Map() };
  const imgIds = new Set();
  for (const { created: c } of rows) {
    if (!c) continue;
    for (const id of c.maps || []) p.maps.add(id);
    for (const id of c.links || []) p.links.add(id);
    for (const id of c.backdrops || []) p.backdrops.add(id);
    for (const id of c.facts || []) p.facts.add(id);
    for (const e of c.enrichedImages || []) { p.nodeArt.set(e.node, { image: e.prevImage ?? null, pin: e.prevPin || 'chip' }); if (e.prevImage != null) imgIds.add(e.prevImage); }
    for (const e of c.enrichedBodies || []) p.nodeBody.add(typeof e === 'number' ? e : e.node);
    for (const m of c.mapBases || []) { p.mapArt.set(m.map, m.prev ?? null); if (m.prev != null) imgIds.add(m.prev); }
  }
  if (imgIds.size) {
    for (const r of (await pool.query('SELECT id, file_path FROM images WHERE id = ANY($1::int[])', [[...imgIds]])).rows) p.imagePath.set(r.id, r.file_path);
  }
  return p;
}
// the art an existing thing showed before a pending batch touched it (null = none)
const priorArt = (p, prevId) => (prevId != null ? p.imagePath.get(prevId) || null : null);

// The moment players see. Default: the canon moment (the world clock). A ?t= request is
// honored ONLY when it is ≤ canon AND falls inside a player_visible era — the DM decides
// which stretches of the past are open; the future never leaves the database.
const NEVER = -2147483648; // a clock with no canon shows nothing timed: fail closed, never open
async function allowedTime(w, tRaw) {
  if (!w.timeline_enabled) return null;
  const canon = w.timeline_current_time;
  if (canon == null) return NEVER;
  const t = parseInt(tRaw, 10);
  // a moment the clock's column can't hold is no moment at all (Postgres would refuse it)
  if (!Number.isFinite(t) || t >= canon || t < NEVER) return canon;
  const r = await pool.query(
    'SELECT 1 FROM eras WHERE world_id=$1 AND player_visible AND start_time <= $2 AND end_time >= $2 LIMIT 1',
    [w.id, t]);
  return r.rows.length ? t : canon;
}

// Presence filter fragment — a placement exists now if its lifespan is unbounded or spans $N.
// ($N::int IS NULL collapses the whole clause when the timeline is off.)
const PRESENT = (n) =>
  `($${n}::int IS NULL OR ((p.start_time IS NULL OR p.start_time <= $${n}) AND (p.end_time IS NULL OR p.end_time >= $${n})))`;

// The allowed envelope: every moment a player may stand at — the player-visible eras clipped
// to canon, plus canon itself. null when the clock is off (everything is present).
async function allowedIntervals(w) {
  if (!w.timeline_enabled) return null;
  const canon = w.timeline_current_time ?? NEVER;
  const rows = (await pool.query(
    'SELECT start_time s, end_time e FROM eras WHERE world_id=$1 AND player_visible AND start_time <= $2',
    [w.id, canon])).rows;
  const ivs = rows.map((r) => [r.s, Math.min(r.e, canon)]).filter(([a, b]) => a <= b);
  ivs.push([canon, canon]);
  ivs.sort((a, b) => a[0] - b[0]);
  return ivs;
}
// SQL: a placement's lifespan meets ANY allowed interval ([s,e] meets [a,b] iff s<=b AND e>=a);
// the params go at $from, two per interval (b, a). TRUE when the clock is off.
const MEETS = (ivs, from, a = 'p') => (ivs
  ? ivs.map((_, i) => `((${a}.start_time IS NULL OR ${a}.start_time <= $${from + i * 2}) AND (${a}.end_time IS NULL OR ${a}.end_time >= $${from + i * 2 + 1}))`).join(' OR ')
  : 'TRUE');
const meetsArgs = (ivs) => (ivs ? ivs.flatMap(([a, b]) => [b, a]) : []);
// Snap a lifespan onto the envelope so no moment inside a hidden stretch leaves the server:
// a start moves up to the first allowed moment at or after it, an end down to the last
// allowed moment at or before it; anything before the first open moment or after canon is null.
const snapStart = (s, ivs) => {
  if (s == null || s < ivs[0][0]) return null;
  for (const [a, b] of ivs) { if (s < a) return a; if (s <= b) return s; }
  return null;
};
const snapEnd = (e, ivs) => {
  const canon = ivs[ivs.length - 1][1];
  if (e == null || e > canon) return null;
  let out = null;
  for (const [a, b] of ivs) { if (e >= a) out = Math.min(e, b); }
  return out;
};

// Which of these nodes may a player know exist? One that is placed (not DM-only) somewhere
// alive inside the allowed envelope on a map the player can walk to, or that owns an
// interior the player can walk to. Ids are sequential and guessable — this is the rule that
// keeps the future, DM-placed things and hidden branches out of node detail and Threads.
async function reachableIds(nodeIds, w, t) {
  const ok = new Set();
  if (!nodeIds.length) return ok;
  const ivs = await allowedIntervals(w);
  const rows = (await pool.query(
    `SELECT DISTINCT p.node_id, p.map_id FROM placements p
     WHERE p.node_id = ANY($1::int[]) AND p.visibility != 'dm' AND (${MEETS(ivs, 2)})`,
    [nodeIds, ...meetsArgs(ivs)])).rows;
  const mapOk = new Map();
  const walk = async (mapId) => {
    if (!mapOk.has(mapId)) mapOk.set(mapId, !!(await walkUp(mapId, w, t)));
    return mapOk.get(mapId);
  };
  for (const r of rows) if (!ok.has(r.node_id) && (await walk(r.map_id))) ok.add(r.node_id);
  // a map the node OWNS: a door that only leads into a room is not known by that room
  const interiors = (await pool.query(
    'SELECT owner_node_id AS id, id AS map_id FROM maps WHERE owner_node_id = ANY($1::int[]) ORDER BY id', [nodeIds])).rows;
  for (const r of interiors) if (!ok.has(r.id) && (await walk(r.map_id))) ok.add(r.id);
  return ok;
}
// one canonical spelling per id: '60.0' and '6e1' are not ids, so nothing downstream ever sees a
// value that Number() accepted and Postgres would not
const intId = (v) => { const n = /^[1-9]\d{0,9}$/.test(String(v)) ? Number(v) : NaN; return Number.isInteger(n) && n <= 2147483647 ? n : null; };

// A map the Player View can open from a moment t: reachable at t, and at canon too, since the
// page loads every map at canon (one windowed fetch, scrubbed locally). A way in offered only at
// a past moment (a place whose pin ended) would dead-end on "This place isn't on your map", so
// Go inside and go there never offer one (todo tmwx32gm5, 12-07).
async function opensFrom(mapId, w, t) {
  if (!(await walkUp(mapId, w, t))) return false;
  const canon = await allowedTime(w, null);
  return t === canon || Boolean(await walkUp(mapId, w, canon));
}

// Walk a map up its owner chain to the world root. Returns the breadcrumb (root → here) when
// every step is player-visible RIGHT NOW, else null. This is what makes deep links safe: a map
// inside a hidden or not-yet-existing branch is unreachable no matter how you got its id.
// An owner placed in several spots is reachable through ANY of them the player can stand on:
// each visible present placement is tried in turn (oldest first), so a pin the player can see
// never offers an interior the API then refuses.
// A map BESIDE another (its owner leads elsewhere: the room next door, made from a door) is a
// room the owner's pin never opens, so it is reachable only through a door players can see as
// well: a visible, present placement of a visible entry leading there, standing on a map they
// can reach (reachableMaps). A hidden door keeps its room hidden, as it did when rooms nested
// inside doors. The crumb is still the map's home (owner) chain; the step is marked `beside`
// for the lantern, and crumbOut drops the mark before a crumb leaves the server.
async function walkUp(mapId, w, t, seen = new Set()) {
  if (!mapId || seen.has(mapId)) return null;
  seen.add(mapId);
  const m = (await pool.query(
    'SELECT id, title, world_id, owner_node_id FROM maps WHERE id = $1', [mapId])).rows[0];
  if (!m || m.world_id !== w.id) return null;
  if (w.pending && w.pending.maps.has(m.id)) return null; // built by a pending Forge batch: not yet
  const here = { mapId: m.id, title: m.title };
  if (!m.owner_node_id) return m.id === w.root_map_id ? [here] : null;
  const owner = (await pool.query('SELECT visibility, interior_map_id FROM nodes WHERE id = $1', [m.owner_node_id])).rows[0];
  if (!owner || owner.visibility === 'dm') return null;
  if (owner.interior_map_id !== m.id) {
    if (!(await reachableMaps(w, t)).inn.has(m.id)) return null;
    here.beside = true;
  }
  const ups = (await pool.query(
    `SELECT p.map_id FROM placements p
     WHERE p.node_id = $1 AND p.visibility != 'dm' AND ${PRESENT(2)}
     ORDER BY p.id`, [m.owner_node_id, t])).rows;
  for (const up of ups) {
    const chain = await walkUp(up.map_id, w, t, new Set(seen));
    if (chain) return [...chain, here];
  }
  return null;
}
// Every map players can reach at moment t, found FORWARD from the world map in one pass per ring:
// a map joins once its (visible) owner stands visibly on a map already in, and a map beside
// another also once a visible door into it stands visibly on a map already in. Searching back
// from a room instead walks every route through a maze of doors, which grows without bound when
// the maze's way in is hidden; this is linear in the maps, and doors that only lead to each
// other never vouch for each other. `parent` and `via` record what let each map in (always a map
// that joined earlier), so a walk down them ends. Only maps beside another ask for it, so a
// world without doors never runs it; it is worked out once per request and moment.
async function reachableMaps(w, t) {
  const key = String(t);
  if (!w.reach) w.reach = new Map();
  if (w.reach.has(key)) return w.reach.get(key);
  const maps = (await pool.query(
    `SELECT m.id, m.owner_node_id AS owner, o.visibility AS ovis, o.interior_map_id AS oint
     FROM maps m LEFT JOIN nodes o ON o.id = m.owner_node_id WHERE m.world_id = $1 ORDER BY m.id`, [w.id])).rows;
  const stands = (await pool.query(
    `SELECT p.node_id, p.map_id, n.visibility AS nvis, n.interior_map_id AS leads FROM placements p
     JOIN nodes n ON n.id = p.node_id WHERE n.world_id = $1 AND p.visibility != 'dm' AND ${PRESENT(2)}
     ORDER BY p.id`, [w.id, t])).rows;
  const standsOn = new Map(), doorsInto = new Map();
  for (const s of stands) {
    if (!standsOn.has(s.node_id)) standsOn.set(s.node_id, []);
    standsOn.get(s.node_id).push(s.map_id);
    if (s.leads != null && s.nvis !== 'dm') {
      if (!doorsInto.has(s.leads)) doorsInto.set(s.leads, []);
      doorsInto.get(s.leads).push({ nodeId: s.node_id, mapId: s.map_id });
    }
  }
  const pending = (id) => !!(w.pending && w.pending.maps.has(id));
  const inn = new Set(), parent = new Map(), via = new Map();
  if (w.root_map_id && !pending(w.root_map_id)) inn.add(w.root_map_id);
  for (let grew = true; grew;) {
    grew = false;
    for (const m of maps) {
      if (inn.has(m.id) || !m.owner || !m.ovis || m.ovis === 'dm' || pending(m.id)) continue;
      const up = (standsOn.get(m.owner) || []).find((id) => inn.has(id));
      if (up == null) continue;
      const door = m.oint === m.id ? null : (doorsInto.get(m.id) || []).find((d) => inn.has(d.mapId));
      if (m.oint !== m.id && !door) continue;
      inn.add(m.id);
      parent.set(m.id, { nodeId: m.owner, mapId: up });
      if (door) via.set(m.id, door);
      grew = true;
    }
  }
  const r = { inn, parent, via };
  w.reach.set(key, r);
  return r;
}
const crumbOut = (chain) => chain.map(({ mapId, title }) => ({ mapId, title }));

// The DM's lantern: the chain of steps from the world root down to the spotlit node —
// kingdom, village, hut, npc — each step's pin glowing on the map it sits on. Resolved at
// CANON (a player scrubbing the past doesn't move the DM's "now"). The way down is found
// the way players walk it (walkUp through visible, present placements — a lit node placed
// both inside a hidden branch and on the root is reached through the root), so every step
// on the way is one players may see; only the lit node itself can be secret, and then the
// trail stops one step short of it. Only its spots alive at canon count: one in another time (a
// place it stands from Session 5 on) is never lit, so a node secret now and nowhere else at canon
// lights the way to its secret spot, and one that stands only in another time lights nothing
// (his call, 12-07: point at nothing rather than the future place).
async function spotlightTrail(w) {
  if (!w.spotlight_node_id) return [];
  const canon = w.timeline_enabled ? w.timeline_current_time : null;
  const n = (await pool.query(
    'SELECT id, title, category, visibility FROM nodes WHERE id = $1 AND world_id = $2', [w.spotlight_node_id, w.id])).rows[0];
  if (!n) return [];
  // the lit node's own spots, the ones players could stand on first: visible and alive at canon
  const spots = (await pool.query(
    `SELECT map_id, visibility, start_time, end_time FROM placements WHERE node_id = $1
     ORDER BY (visibility = 'dm') ASC,
       (($2::int IS NULL) OR ((start_time IS NULL OR start_time <= $2::int) AND (end_time IS NULL OR end_time >= $2::int))) DESC, id`,
    [n.id, canon])).rows;
  const step = async (nodeId, mapId) => {
    const o = (await pool.query('SELECT id, title, category FROM nodes WHERE id = $1', [nodeId])).rows[0];
    return o ? { nodeId: o.id, title: o.title, category: o.category, mapId } : null;
  };
  // the way down to a map as reachableMaps found it: through the door that let a map beside
  // another in, else its owner on the map above (each joined earlier, so the walk ends)
  const pathTo = async (reach, mapId) => {
    if (mapId === w.root_map_id) return [];
    const how = reach.via.get(mapId) || reach.parent.get(mapId);
    const before = how && (await pathTo(reach, how.mapId));
    const last = before && (await step(how.nodeId, how.mapId));
    return last ? [...before, last] : null;
  };
  // the pins to follow from the root down a chain: each map's owner on the map above it, except
  // into a map beside another, where the way in is a door (and the way to that door before it)
  const stepsDown = async (chain) => {
    let out = [];
    for (let i = 1; i < chain.length; i++) {
      if (chain[i].beside) { out = await pathTo(await reachableMaps(w, canon), chain[i].mapId); if (!out) return null; continue; }
      const id = (await pool.query('SELECT owner_node_id FROM maps WHERE id = $1', [chain[i].mapId])).rows[0]?.owner_node_id;
      const s = id && (await step(id, chain[i - 1].mapId));
      if (!s) return null;
      out.push(s);
    }
    return out;
  };
  for (const p of spots) {
    const alive = canon == null || ((p.start_time == null || p.start_time <= canon) && (p.end_time == null || p.end_time >= canon));
    if (!alive) continue;
    const chain = await walkUp(p.map_id, w, canon);
    if (!chain) continue;
    const out = await stepsDown(chain);
    if (!out) return [];
    if (n.visibility !== 'dm' && p.visibility !== 'dm') out.push({ nodeId: n.id, title: n.title, category: n.category, mapId: p.map_id });
    return out;
  }
  return [];
}

// GET /:token/world — name, where to start, what time it is, and the eras players may scrub (no min/max: the revealed eras are their whole range).
router.get('/:token/world', wrap(async (req, res) => {
  const w = await worldOf(req.params.token);
  if (!w) return notFound(res);
  let eras = [];
  if (w.timeline_enabled) {
    eras = (await pool.query(
      `SELECT id, name, start_time, end_time FROM eras
       WHERE world_id = $1 AND player_visible AND start_time <= $2 ORDER BY start_time, id`,
      [w.id, w.timeline_current_time])).rows
      .map((e) => ({ id: e.id, name: e.name, start: e.start_time, end: Math.min(e.end_time, w.timeline_current_time) }));
  }
  res.json({ world: {
    name: w.name, rootMapId: w.root_map_id,
    soundCues: !!w.sound_cues,
    timeline: { enabled: w.timeline_enabled, current: w.timeline_current_time, unit: w.timeline_time_unit },
    eras,
  } });
}));

// GET /:token/maps/:mapId — the filtered canvas: visible present placements (threads come with a node's sheet).
router.get('/:token/maps/:mapId', wrap(async (req, res) => {
  const w = await worldOf(req.params.token);
  if (!w) return notFound(res);
  const mapId = intId(req.params.mapId);
  if (!mapId) return notFound(res);
  const t = await allowedTime(w, req.query.t);
  const breadcrumb = await walkUp(mapId, w, t);
  if (!breadcrumb) return notFound(res);
  // The Player View always asks windowed (window=1). The one-moment form (?t= without a
  // window) is kept for the API suite, which proves the clamps moment by moment.
  // ?window=1: instead of one resolved moment, return everything visible at ANY allowed
  // moment (the union of player_visible eras clipped to canon, plus canon itself), with
  // lifespans CLAMPED to that envelope — the client then scrubs with zero round trips.
  // Nothing outside the allowed set is ever included, so secrecy still lives here.
  const windowed = req.query.window === '1' && w.timeline_enabled;
  const ivs = windowed ? await allowedIntervals(w) : null;

  const map = (await pool.query(
    'SELECT m.id, m.title, m.view, m.focus_start, m.focus_end, m.ambience_url, m.ambience_prompt, i.file_path AS backdrop_path FROM maps m LEFT JOIN images i ON m.image_id = i.id WHERE m.id = $1',
    [mapId])).rows[0];
  const pend = w.pending;
  // a standing backdrop set by a pending batch is the DM's preview: players get what it replaced
  if (pend.mapArt.has(mapId)) map.backdrop_path = priorArt(pend, pend.mapArt.get(mapId));
  if (w.timeline_enabled && req.query.window !== '1') {
    // history may have redrawn this map: the latest-starting timed backdrop covering the
    // allowed moment wins; none covering it keeps the base art
    const bd = (await pool.query(
      `SELECT i.file_path FROM map_backdrops b JOIN images i ON i.id = b.image_id
       WHERE b.map_id = $1 AND (b.start_time IS NULL OR b.start_time <= $2)
         AND (b.end_time IS NULL OR b.end_time >= $2) AND NOT (b.id = ANY($3::int[]))
       ORDER BY b.start_time DESC NULLS LAST, b.id DESC LIMIT 1`, [mapId, t, [...pend.backdrops]])).rows[0];
    if (bd) map.backdrop_path = bd.file_path;
  }

  let rows;
  if (windowed) {
    // alive during ANY allowed interval (MEETS)
    const conds = MEETS(ivs, 2);
    const args = [mapId, ...meetsArgs(ivs)];
    rows = (await pool.query(
      `SELECT p.id AS placement_id, p.x, p.y, p.start_time, p.end_time, p.shape, p.shape_kind, p.shape_style,
              n.id AS node_id, n.title, n.category, n.interior_map_id, n.pin, n.pin_size, n.author, n.visibility AS nvis,
              i.file_path AS node_image_path
       FROM placements p
       JOIN nodes n ON p.node_id = n.id
       LEFT JOIN images i ON n.image_id = i.id
       WHERE p.map_id = $1 AND p.visibility != 'dm' AND n.visibility != 'dm' AND (${conds})
       ORDER BY p.id`, args)).rows;
  } else {
    rows = (await pool.query(
      `SELECT p.id AS placement_id, p.x, p.y, p.shape, p.shape_kind, p.shape_style,
              n.id AS node_id, n.title, n.category, n.interior_map_id, n.pin, n.pin_size, n.author, n.visibility AS nvis,
              i.file_path AS node_image_path
       FROM placements p
       JOIN nodes n ON p.node_id = n.id
       LEFT JOIN images i ON n.image_id = i.id
       WHERE p.map_id = $1 AND p.visibility != 'dm' AND n.visibility != 'dm' AND ${PRESENT(2)}
       ORDER BY p.id`, [mapId, t])).rows;
  }

  // ◎ is offered only where it leads somewhere: each interior on this map is walked once
  const enterable = new Map();
  for (const r of rows) {
    if (r.interior_map_id == null || enterable.has(r.interior_map_id)) continue;
    enterable.set(r.interior_map_id, !pend.maps.has(r.interior_map_id) && !!(await walkUp(r.interior_map_id, w, t)));
  }
  const placements = rows.map((r) => {
    const art = pend.nodeArt.get(r.node_id); // art a pending batch attached: players see what was there
    const interiorHidden = r.interior_map_id != null && !enterable.get(r.interior_map_id);
    return {
      id: r.placement_id, x: Number(r.x), y: Number(r.y), shape: r.shape || null, shapeKind: r.shape_kind || 'area', shapeStyle: r.shape_style || null,
      // snapped onto the revealed envelope: no moment inside a hidden stretch or past canon leaks
      ...(windowed ? { start: snapStart(r.start_time, ivs), end: snapEnd(r.end_time, ivs) } : {}),
      node: { id: r.node_id, title: r.title, category: r.category, pin: art ? art.pin : r.pin, pinSize: r.pin_size,
              player: r.nvis === 'player', author: r.author,
              hasInterior: !!r.interior_map_id && !interiorHidden, interiorMapId: interiorHidden ? null : r.interior_map_id,
              imageUrl: resolveImageUrl(req, art ? priorArt(pend, art.image) : r.node_image_path) },
    };
  });

  let backdrops;
  if (windowed) {
    const conds = MEETS(ivs, 2, 'b');
    const args = [mapId, ...meetsArgs(ivs), [...pend.backdrops]];
    // `rank` is the DM's tie-break (latest start wins, then the newest row) computed on the
    // UNCLAMPED starts — snapping several early starts onto the same moment must not let
    // the client pick a different painting than the DM sees
    backdrops = (await pool.query(
      `SELECT b.id, b.start_time, b.end_time, i.file_path,
              ROW_NUMBER() OVER (ORDER BY b.start_time DESC NULLS LAST, b.id DESC) AS rank
       FROM map_backdrops b JOIN images i ON i.id = b.image_id
       WHERE b.map_id = $1 AND (${conds}) AND NOT (b.id = ANY($${args.length}::int[]))
       ORDER BY b.start_time NULLS FIRST, b.id`, args)).rows
      .map((b) => ({
        id: b.id, rank: Number(b.rank),
        start: snapStart(b.start_time, ivs), end: snapEnd(b.end_time, ivs),
        url: resolveImageUrl(req, b.file_path),
      }));
  }

  // The party's footsteps across the whole world, so a player's view can say where they
  // are at any allowed moment and where they went after leaving this map. Same interval
  // envelope as everything else; only maps the player may reach are included.
  let partyTrail;
  if (windowed) {
    const conds = MEETS(ivs, 2);
    const args = [w.id, ...meetsArgs(ivs)];
    const rows = (await pool.query(
      `SELECT p.id, p.map_id, m.title, m.owner_node_id, p.start_time, p.end_time
       FROM placements p JOIN nodes n ON n.id = p.node_id JOIN maps m ON m.id = p.map_id
       WHERE n.world_id = $1 AND n.category = 'party' AND n.visibility != 'dm' AND p.visibility != 'dm'
         AND (${conds}) ORDER BY p.start_time NULLS FIRST, p.id`, args)).rows;
    const reachable = new Map();
    partyTrail = [];
    for (const r of rows) {
      if (!reachable.has(r.map_id)) {
        const chain = await walkUp(r.map_id, w, t);
        reachable.set(r.map_id, !!chain);
        if (chain) for (const c of chain) reachable.set(c.mapId, true); // every map on the way up is reachable too
      }
      if (!reachable.get(r.map_id)) continue;
      partyTrail.push({
        id: r.id, mapId: r.map_id, mapTitle: r.title, interior: !!r.owner_node_id,
        start: snapStart(r.start_time, ivs), end: snapEnd(r.end_time, ivs),
      });
    }
  }

  // a focus window is a DM tool; players only get the part of it they may stand in, snapped onto
  // the revealed envelope like every other moment, in both forms (none when no part is allowed)
  let focus = [map.focus_start, map.focus_end];
  if (w.timeline_enabled) {
    const env = ivs || await allowedIntervals(w);
    const fs = snapStart(map.focus_start, env), fe = snapEnd(map.focus_end, env);
    focus = fs != null && fe != null && fs > fe ? [null, null] : [fs, fe];
  }
  res.json({
    map: { id: map.id, title: map.title, view: map.view,
           focusStart: focus[0], focusEnd: focus[1],
           // what the DM chose for this map: their own file, or a stock bed by name (a typed prompt stays home)
           ambienceUrl: map.ambience_url || null, ambienceBed: stockBedOf(map),
           backdropUrl: resolveImageUrl(req, map.backdrop_path) },
    ...(windowed ? { backdrops, partyTrail } : {}),
    placements, breadcrumb: crumbOut(breadcrumb),
    spotlight: await spotlightTrail(w),
  });
}));

// POST /:token/maps/:mapId/nodes — a player drops a marker. Live for everyone, on
// purpose: Bennett trusts his table. The server still holds the line — visibility is
// FORCED to 'player', inputs are capped, hidden branches reject writes (walkUp at
// canon), and both an IP rate limit and a per-world marker cap bound the blast radius.
const markLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 40 });
// the 16 KB body limit for this router is mounted in server.js, ahead of the global parser
const MARK_CATS = CATEGORIES;
// The most player markers a world keeps on its maps; the DM's Share panel counts toward it
// (GET /api/atlas/worlds/:id sends playerMarkers), so it is never the players who find out first.
const PLAYER_MARKER_CAP = 200;
// only markers still on a map count: ones the DM took off a map are not "on the map"
async function playerMarkerCount(worldId) {
  const r = (await pool.query(
    `SELECT COUNT(*) FROM nodes n WHERE n.world_id=$1 AND n.visibility='player'
       AND EXISTS (SELECT 1 FROM placements p WHERE p.node_id = n.id)`, [worldId])).rows[0];
  return parseInt(r.count, 10);
}
const MARKERS_FULL = `This world holds ${PLAYER_MARKER_CAP} player markers, the most it can — ask your DM to clear some away`;
// the most entries or pins a whole world holds (lib/room.js) counts markers too
const WORLD_FULL = 'This world is full — ask your DM to make room';
router.post('/:token/maps/:mapId/nodes', markLimiter, wrap(async (req, res) => {
  const w = await worldOf(req.params.token);
  if (!w) return notFound(res);
  const mapId = intId(req.params.mapId);
  if (!mapId) return notFound(res);
  const t = await allowedTime(w, null); // markers land at canon reachability
  if (!(await walkUp(mapId, w, t))) return notFound(res);
  // A player's @-mention is only their words: it lands as the name it shows, so a marker never
  // jumps into the DM's world and never brings an entry up in the Loose ends list.
  const title = plainMentions(String(req.body.title || '')).trim().slice(0, 80);
  if (!title) return res.status(400).json({ message: 'A marker needs a name' });
  const body = plainMentions(String(req.body.body || '')).trim().slice(0, 500) || null;
  const author = String(req.body.author || '').trim().slice(0, 40) || null;
  const category = MARK_CATS.includes(req.body.category) ? req.body.category : 'note';
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 50); // 0 is a valid edge coord
  const x = Math.max(0, Math.min(100, num(req.body.x)));
  const y = Math.max(0, Math.min(100, num(req.body.y)));
  // the same marker again, in the same spot within the hour: its first answer was lost on the way
  // (the sheet kept the words and the player pressed again), so it is that marker, not another
  const sent = (await pool.query(
    `SELECT n.id FROM nodes n JOIN placements p ON p.node_id = n.id
     WHERE n.world_id=$1 AND n.visibility='player' AND n.title=$2 AND n.body IS NOT DISTINCT FROM $3 AND n.category=$4
       AND n.author IS NOT DISTINCT FROM $5 AND p.map_id=$6 AND p.x=$7 AND p.y=$8
       AND n.created_at > CURRENT_TIMESTAMP - INTERVAL '1 hour' LIMIT 1`,
    [w.id, title, body, category, author, mapId, x, y])).rows[0];
  if (sent) return res.status(201).json({ nodeId: sent.id });
  if ((await playerMarkerCount(w.id)) >= PLAYER_MARKER_CAP) return res.status(400).json({ message: MARKERS_FULL });
  if ((await room.check(pool, w.id, { nodes: 1, placements: 1 })).refused) return res.status(400).json({ message: WORLD_FULL });
  // one statement: the node and its placement land together or not at all
  const n = (await pool.query(
    `WITH n AS (INSERT INTO nodes (world_id, title, body, category, visibility, author) VALUES ($1,$2,$3,$4,'player',$5) RETURNING id)
     INSERT INTO placements (node_id, map_id, x, y) SELECT id, $6, $7, $8 FROM n RETURNING node_id AS id`,
    [w.id, title, body, category, author, mapId, x, y])).rows[0];
  res.status(201).json({ nodeId: n.id });
}));

// GET /:token/nodes/:id — the inspector, links pruned to what the player may know exists.
router.get('/:token/nodes/:id', wrap(async (req, res) => {
  const w = await worldOf(req.params.token);
  if (!w) return notFound(res);
  const id = intId(req.params.id);
  if (!id) return notFound(res);
  const t = await allowedTime(w, req.query.t);
  const n = (await pool.query(
    `SELECT n.id, n.title, n.body, n.category, n.interior_map_id, n.author, n.visibility AS nvis, n.voice_line, n.voice_url, i.file_path AS img
     FROM nodes n LEFT JOIN images i ON n.image_id = i.id
     WHERE n.id = $1 AND n.world_id = $2 AND n.visibility != 'dm'`, [id, w.id])).rows[0];
  if (!n) return notFound(res);
  // being 'shared' is not enough: the node must stand somewhere the player can reach at an
  // allowed moment (or own such a place) — the future, DM-placed things and hidden branches 404
  if (!(await reachableIds([n.id], w, t)).has(n.id)) return notFound(res);
  // what a pending Forge batch wrote onto this node is not here yet
  const pend = w.pending;
  if (pend.nodeBody.has(n.id)) n.body = null;
  const art = pend.nodeArt.get(n.id);
  if (art) n.img = priorArt(pend, art.image);
  const interiorHidden = n.interior_map_id != null && (pend.maps.has(n.interior_map_id) || !(await opensFrom(n.interior_map_id, w, t)));
  if (w.timeline_enabled) {
    // the story as it reads AT the allowed moment; other eras' text stays home (a blank
    // period is no story yet — the base text stands until the DM writes it)
    const fact = (await pool.query(
      `SELECT body FROM node_facts
       WHERE node_id = $1 AND body <> '' AND (start_time IS NULL OR start_time <= $2)
         AND (end_time IS NULL OR end_time >= $2) AND NOT (id = ANY($3::int[]))
       ORDER BY start_time DESC NULLS LAST, id DESC LIMIT 1`, [n.id, t, [...pend.facts]])).rows[0];
    if (fact) n.body = fact.body;
  }
  // @-mentions: one of an entry the player may know exists (the threads' rule, below) stays a
  // mention without its moment; any other is its name, so no id or moment of a hidden thing leaves
  // (one naming an id no entry can have, which only a hand-typed mention holds, is its name too)
  const named = mentionIds(n.body);
  const shared = named.length
    ? (await pool.query(`SELECT id FROM nodes WHERE id = ANY($1::int[]) AND world_id = $2 AND visibility != 'dm'`, [named, w.id])).rows.map((r) => r.id)
    : [];
  n.body = mentionsForPlayers(n.body, await reachableIds(shared, w, t));

  const linkSql = (dir) => `
    SELECT l.id, l.label, l.${dir === 'out' ? 'to' : 'from'}_node_id AS other, n2.title, n2.category AS other_cat
    FROM links l JOIN nodes n2 ON l.${dir === 'out' ? 'to' : 'from'}_node_id = n2.id
    WHERE l.${dir === 'out' ? 'from' : 'to'}_node_id = $1 AND n2.visibility != 'dm' AND NOT (l.id = ANY($2::int[]))
    ORDER BY l.id`;
  let out = (await pool.query(linkSql('out'), [n.id, [...pend.links]])).rows;
  let back = (await pool.query(linkSql('in'), [n.id, [...pend.links]])).rows;
  // Threads name only what the player may know exists — same rule as the node itself
  const known = await reachableIds([...new Set([...out, ...back].map((l) => l.other))], w, t);
  out = out.filter((l) => known.has(l.other));
  back = back.filter((l) => known.has(l.other));
  const shape = (l, dir) => ({ id: l.id, dir, label: l.label, otherId: l.other, otherTitle: l.title, otherCategory: l.other_cat });

  res.json({
    node: { id: n.id, title: n.title, body: n.body, category: n.category,
            player: n.nvis === 'player', author: n.author,
            hasInterior: !!n.interior_map_id && !interiorHidden, interiorMapId: interiorHidden ? null : n.interior_map_id,
            voiceLine: n.voice_line || null, voiceUrl: n.voice_url || null,
            imageUrl: resolveImageUrl(req, n.img) },
    links: out.map((l) => shape(l, 'out')), backlinks: back.map((l) => shape(l, 'in')),
  });
}));

// GET /:token/nodes/:id/locate — where "go there" goes: the node's interior, else the first
// visible present placement. 404 when the node exists nowhere the player can see right now.
router.get('/:token/nodes/:id/locate', wrap(async (req, res) => {
  const w = await worldOf(req.params.token);
  if (!w) return notFound(res);
  const id = intId(req.params.id);
  if (!id) return notFound(res);
  const t = await allowedTime(w, req.query.t);
  const n = (await pool.query(
    `SELECT n.interior_map_id, (SELECT owner_node_id FROM maps WHERE id = n.interior_map_id) = n.id AS owns
     FROM nodes n WHERE n.id = $1 AND n.world_id = $2 AND n.visibility != 'dm'`,
    [id, w.id])).rows[0];
  if (!n) return notFound(res);
  // a place is its interior; a door is where it stands (its room is one tap further, ◎)
  if (n.interior_map_id && n.owns && (await opensFrom(n.interior_map_id, w, t))) return res.json({ mapId: n.interior_map_id });
  const ps = (await pool.query(
    `SELECT p.map_id FROM placements p
     WHERE p.node_id = $1 AND p.visibility != 'dm' AND ${PRESENT(2)}
     ORDER BY p.id`, [id, t])).rows;
  for (const p of ps) if (await opensFrom(p.map_id, w, t)) return res.json({ mapId: p.map_id });
  // not here at this moment: the latest revealed moment when it stood somewhere reachable —
  // "go there" then means "look back to when it was there" (the reply carries that moment)
  const ivs = await allowedIntervals(w);
  if (ivs) {
    const rows = (await pool.query(
      `SELECT p.map_id, p.end_time FROM placements p
       WHERE p.node_id = $1 AND p.visibility != 'dm' AND (${MEETS(ivs, 2)})
       ORDER BY p.end_time DESC NULLS FIRST, p.id DESC`, [id, ...meetsArgs(ivs)])).rows;
    for (const r of rows) {
      const at = snapEnd(r.end_time, ivs);
      if (at == null || at === t) continue;
      if (await opensFrom(r.map_id, w, at)) return res.json({ mapId: r.map_id, t: at });
    }
  }
  return notFound(res);
}));

module.exports = router;
module.exports.spotlightTrail = spotlightTrail;
module.exports.pendingForge = pendingForge;
module.exports.PLAYER_MARKER_CAP = PLAYER_MARKER_CAP;
module.exports.playerMarkerCount = playerMarkerCount;
module.exports.MARKERS_FULL = MARKERS_FULL;
