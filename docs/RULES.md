# The Atlas — the rules

The design spec: the model and every rule the code enforces, by area. `CLAUDE.md` at the root
holds the working notes (commands, the local stack, the file map and the key invariants). When
behaviour changes, update this file in the same commit; where it and the code disagree, decide
which is wrong before changing either.

## Sign-in, accounts and image storage
- Sign-in and the session are fleet-kit's (`server/config/auth.js`, vendored as
  `server/vendor/fleet-kit-1.0.18.tgz`; the server `require`s its CommonJS build). SSO is built
  server-side (no VITE_ client vars; configured only when URL + client id + secret all exist):
  `/api/auth/sso/login?next=&prompt=login` keeps the OAuth state in an httpOnly cookie of the
  server's own, Waypoint comes back to `/auth/callback` (the address it has registered), and the
  server exchanges the code, sets the session and sends the browser on to `next`; a failure goes
  to `/login?error=<code>`, which holds the sign-in page. **The session is an httpOnly
  `__Host-atlas_session` cookie**: 30 days, renewed once a day while in use (`/me`, which every
  page load asks), read against the account's row on every request; never a token the page can
  read. The Atlas's own password form (`/api/auth/login`, behind `?local`) sets the
  same cookie. **Making an account is Waypoint's own sign-up form**: the top bar's "Create
  account", the sign-in page's "Create an account" and the `?local` form's link all go to
  `/api/auth/sso/login?prompt=create`, which comes straight back signed in, with no recovery-code
  screen. The Atlas's own sign-up form, its recovery-code screen and `POST /api/auth/register` were
  retired on 2026-11-16 (the kit's own sign-up stays off: `register: false` in `config/auth.js`);
  without Waypoint (the dev mode) there is no sign-up and the bar offers none. Authentication context in `client/src/utils/AuthContext.jsx`.
  **Admin is a Waypoint identity**: `ADMIN_CENTRAL_USER_IDS` (unset = central id 1, Bennett;
  explicitly empty = nobody; guests never) — the kit's `isAdmin`, read on every check; the
  local `users.role` grants nothing. The admin's tools are all at `/admin` (the browse of
  everything, the Railway switches read-only, the database check); the server decides the page
  before it goes out (signed out → sign in and back, anyone else → a plain 403 "This page is for
  the site admin.") and refuses every `/api/admin` call to a non-admin (403). **View as**
  (fleet-kit's `viewAs`, `config/auth.js`): the Accounts tab on `/admin` has a "View as" button by
  every account but an admin's, which shows the Atlas the way that account sees it, read-only, for
  30 minutes or until Exit in the red bar at the top (`/api/auth/view-as.js`, on every page but
  the Player View). Every write is refused while it is on (403, `code: 'viewing_as'`), the
  Forge's and the voices' paid calls among them, and the two GETs that write on a world's first
  open make nothing then (the world map, `routes/atlas.js`; the mind, `routes/forge.js`). The admin
  pages and `/api/admin` refuse it. The page keeps the admin's own remembered account and last
  map: while viewing it neither reads nor writes them (`authService.isViewing`).
  `server/test/view-as.test.js`. `/me` and every
  sign-in return `{role: 'admin'|'dm', isAdmin, isGuest}`. Sign-out POSTs `{}` (a `null` JSON body is a 400 before the route)
  and bumps `token_version`, which ends the session on every device; a sign-out the server could
  not do leaves this browser signed in and says so. `clearLocalSession` in `http.js` also
  forgets the last map and current world. A 5xx/429/network blip on the first `/me` keeps the
  session (cached user, or a retry screen). Sign-in and sign-up are `submitting`, the initial
  check is `initializing` — the login card never unmounts mid-request. Guards bounce with
  `replace` + `state.from` (SSO: the server's `next`). Every write under `/api` must come from the
  Atlas's own pages (`sameOriginWrites`, by `Sec-Fetch-Site`), except the Player View's
  `/api/share`, which reads no session. Until 2026-10 the session was a JWT (`{ userId, tv }`)
  in localStorage (`auth_token`): a page that still holds one hands it over once with its first
  `/me` and is moved onto the cookie with the end it had (the `legacy` reader in
  `server/config/auth.js`), and a revoked one is refused as before. The local e2e stack signs its
  DM in with that format too (`e2e/local.mjs`, `e2e/stubs.cjs`), so the reader goes when they
  move to the cookie.
  Guests (`users.is_guest`, from Waypoint) are named "Guest" in the menu and warned before
  sign-out; the app's guest is browser-bound (made through Waypoint's proxy, so the browser
  never holds a Waypoint session to claim it from). A guest nobody has seen for
  `GUEST_RETENTION_DAYS` (30 — the same setting and window Waypoint prunes its guests by) is
  removed with its worlds and their R2 objects: `lib/guests.js`, a minute after boot and then
  daily, one sweeper at a time (advisory lock), and only after asking Waypoint which of them
  may go (fleet-kit's `checkGuests`, `POST /api/auth/proxy/guests`: a guest that claimed its
  account stays and stops being a guest, and nobody is removed while Waypoint does not answer);
  "seen" is `users.last_seen_at`, stamped on every sign-in and on the daily renewal of a session
  in use (`server/config/auth.js`). The kit tells Waypoint a guest is still here at that renewal
  too (`POST /proxy/seen`): the sliding session means a guest never signs in through Waypoint
  again, and Waypoint prunes a guest by its sign-ins, so without it Waypoint would drop an
  active guest 30 days after it was made. `GUEST_CLEANUP_ENABLED=false` turns the sweep off.
  **A first Waypoint sign-in always gets a fresh local row**: an older row is never adopted by
  its email, since Waypoint never verifies an address and anyone could have claimed another
  person's worlds that way (B092). A row from before Waypoint is linked by hand.
- Images upload to Cloudflare R2 (`R2_*` env vars); `resolveImageUrl` (utils/imageUrl.js) passes
  absolute R2 URLs through and prefixes relative paths; `/api/images/upload` takes the upload (base64 JSON; `/api/images-base64/upload` is its older alias).
  **Images live on R2 only**: a row keeps the object key and the URL, never the bytes. With R2 off an
  upload and a Forge painting answer 503 before anything is charged or painted. The sample world's art
  ships as files in `client/public/sample/`.

## Database
**Production holds a real campaign** (Bennett's world 29: DM notes, R2 art, the Forge bible, a
share link in use). The data is NOT disposable: migrations are additive (`ADD COLUMN IF NOT
EXISTS`), never a recreate, and anything destructive gets a snapshot first (`tombstones`, or an
export like `~/atlas-backups/`). Undo and world clone both insert from ONE column list per
table (`NODE_COLS`/`MAP_COLS`/`MIND_COLS` in `atlas.js`); add every new content column there.
Clones own their art and audio: with R2 on, every image, voice line and ambience is copied under
`worlds/<newId>/` (`copyObject`), so clearing a line or an ambience in the copy (which deletes its
object) never touches the source, nor the source's in the copy; a line or an ambience that can't be
copied (R2 off, an address that is not the bucket's, or no object there) is left out of the copy.
The copy spends what it adds to storage from the day's upload allowance, in KB, before anything is
copied: its images by their rows' `file_size`, its lines and ambiences by the size the bucket gives
(`objectSize`, a HEAD each, the rows keep only the address), so copying never stores audio free
(Bennett's call, 2026-11-18); over what is left it is the allowance's 429 with nothing made. Folders (their
nesting and what is filed in them), the lantern and the mind travel too. **Storage first, rows
second**: the copy takes its world id from the sequence up front, copies every object in storage
(six at a time) BEFORE its database transaction opens, and the transaction then only inserts rows,
so a big world never holds a transaction (its locks and its connection) open across hundreds of R2
calls. A copy that fails partway takes back the objects it already copied and gives the day's
upload allowance back (`server/test/world-copy.test.js`). Copying is API-only
(`POST /api/atlas/worlds/clone`): the Dashboard starts newcomers from the sample template, and
there is no "copy my world" button (Bennett's call, 2026-11-16). A world with a
pending Forge batch is not copied (409) until its cards are kept or unmade: a copy carries no
cards, so their work would land there as kept work its players see at once.
**An account holds at most 50 worlds** (`MAX_WORLDS` in `lib/route.js`), made or copied: the 51st
is a 400 that says so. `GET /api/worlds` sends `limit: {count, max}`, and the Dashboard says "You
have 42 of 50 worlds." from 40 on, and at 50 what it means.
**A world holds at most** (`server/lib/room.js`) 5,000 entries, 1,000 maps, 10,000 pins, 10,000
threads, 5,000 period texts, 500 eras, 500 folders and 2,000 period backdrops. Every path that adds
one counts: the editor's routes, the Archive's folders, a player's marker (which says only "This
world is full — ask your DM to make room"), a Forge batch (counted before any painting is spent:
"Nothing was changed: this world holds …") and ✦ Paint's period art, and an undo (a restore that
would take a kind past its most is a 409, and the tombstone waits for room; a kind that did not
grow never refuses one, so a world already past a most can still undo). A copy carries a world
that already fits. Past the most an add is a 400: "This world holds 5,000 entries, the most a
world can — delete some to make room". From 80% the DM hears it: the world payload's `room`
(`{what, count, max}` of the fullest kind, else null) and the reply to any add that leaves the
world that full (`room` beside the new id, heard by `services/http.js` as `atlas:room`) drive a
gold chip beside the save chip ("4,012 of 5,000 entries"; at the most "Full: 5,000 entries"),
its full sentence on hover. The counts are read before the add, so two adds racing for the last
place may both land: a bound, not an exact count. Images are counted by the day's upload
allowance instead (the spend guard). A world keeps its newest 500 tombstones (`TOMBSTONES_KEPT`):
Recently deleted shows 100 and Ctrl/⌘+Z reaches 30, so add-and-delete can't pile up a day of
snapshots (`server/test/world-room.test.js`).
Live tables (the 16 `schema.sql` creates; production held the first 15 as of 2026-09-26):
`users`, `worlds`, `image_folders`, `images`, `maps`, `nodes`, `placements`, `links`, `node_facts`,
`eras`, `map_backdrops`, `world_minds`, `mind_messages`, `forge_batches`, `tombstones`, and
`spend_counters` (the spend guard, below). The legacy tables (`events` and friends) are gone.

## Development Guidelines
- Follow existing SCSS styling patterns in `client/src/styles/`. `atlas.scss` (the workspace and
  the Player View) is only an index of `styles/atlas/_*.scss`, one partial per surface (controls,
  shell, dialogs, rail, plane, regions, timebar, inspector, reader, player, phones, forge,
  audio, access) in cascade order: a rule belongs in its surface's partial, and an override that
  must win across surfaces goes in a later one (`_phones`, `_access`). Scoping is by root class
  only (`.atlas`, `.shell`): once a sheet is loaded it applies everywhere, so every rule names
  its root. Moving rules between partials can change which one wins: check the compiled CSS
  holds the same rules, then load the live pages with the old and the new stylesheet and
  compare every element's computed style — a static order check missed a `flex` shorthand
  beating `flex-basis` and two classes on one element, and the page comparison caught both
- **One look per job** (C090, Bennett's picks): a pressed toggle, a close ✕ and a section label
  are the `toggle-on`, `close-x` and `section-label` mixins in `styles/_looks.scss` — include the
  mixin, never draw a new one. A primary action is `.btn.primary`; `.tool.on` means only a tool
  that is pressed right now (Add entry while placing, Outline while drawing, Map ▾ while open).
  Exceptions on purpose: the drawing HUD's teal, the category dots, the 🎭 era toggle, and the
  Dashboard/Archive's gold ◆ labels and primary buttons (their own theme)
- Use the service layer in `client/src/services/` — do NOT create raw axios instances in components
- Timeline invariant (min < max, current clamped into range) is enforced server-side in the
  Atlas world PATCH — keep it that way for any new write path
- The top-level `ErrorBoundary` resets on a URL change via `resetKey` (App.jsx `RoutedBoundary`);
  never key it on the pathname — that remounts the whole page on every map hop.
- **One click does one thing**: MapPlane ignores gestures that start within 400 ms of a
  press inside any dialog/popover (a module-level timestamp) and honours a double-click only
  when both presses began on the viewport; while placing or outlining, Enter/Space on a
  focused button activate the button, never the map action. Paid generation is guarded
  twice (ambience: `ambBusy` + a per-map 409). Voice reports `enabled` only with R2
  (`storage`), and a saved voice the current provider does not list is named as such with
  Say it disabled.
- **Every delete is undoable**: facts, links, eras and timed backdrops leave tombstones
  (kinds `fact`/`link`/`era`/`backdrop`, restored by `POST /undo/:id` with their original
  ids) and their ✕ buttons show the ↩ Undo toast. That toast is its own (`undoToast`, 9 s,
  hover or focus holds it) and sits beside any message, never replaced by one; every
  destructive act goes through `undoable(text, { undoId } | { undo })`. Server-side undos
  stack for the session (`undos`): Ctrl/⌘+Z, when not typing, takes back the newest whether
  its toast is up or not. Switching worlds empties that stack and drops the toast: Ctrl/⌘+Z
  never reaches into the world left behind. Undoing a pin whose entry or map is gone since is a
  409 ("Put the entry and its map back first, then undo again") and the tombstone stays, as for
  a fact or a thread whose entry is gone. Map ▾ → 🗑 Recently deleted lists the world's tombstones of the last
  24 hours, named server-side (`GET /worlds/:id/tombstones`), each with ↩ Undo — across
  reloads. Removing a base backdrop, a node's image or an outline (or redrawing one) is a
  LOCAL undo that lives only as long as its toast. Breaking the
  share link (Regenerate / Turn off) takes two clicks and the toast says what happened.
- **One Party per world** is enforced by the API (409 on a second `party` node, an undo's too) and the
  inspector (the ⚑ dot hides once a Party exists; leaving `party` asks first). At campaign
  length: timebar ticks group per SESSION when the pitch drops under 8px, era bands print
  `S12` past five bands (each band on the players' bar prints the longest name its rendered
  width holds: the whole name, the name before its subtitle, S12, then S12 or 12 with less
  padding, else none; `utils/eraBand.js`), the trail breaks between visits,
  session colours cycle only over the newest eight (older go grey), the legend counts
  things not placements, and the Party's editor shows its footstep first with the other
  periods folded. **A clock never set stores NULLs** (schema defaults dropped; legacy
  0/100/50/years rows cleared once): enabling it starts the table convention — footsteps,
  0–9, canon 0 — and "＋ Next session" opens Session 1 at 10–19.
- **The server stays up**: `database.js` never exits on a pool error; transactions use
  `pool.connectTx()` (an error listener + a release that discards a broken client). First-run
  setup holds an advisory lock. SSO profile sync skips a username/email another row holds
  (never a 500). Share map ids are parsed once (`intId`) and a player marker lands in one
  statement.
- **Autosave contract** (`AtlasWorkspace.jsx`): every write goes through `track()` so the
  header chip is honest. What is typed is held until the server has it: entries, lifespans,
  map notes, session notes and period texts are each one set of `heldEdits` (`utils/heldEdits.js`),
  one patch per thing. A patch goes out after a pause, or at once when the DM goes on to
  something else (`flushAll` on unmount and before navigation), one request at a time for each
  thing, so an older one never lands on a newer. A save that didn't get through is never
  dropped: it waits under anything typed since and is retried every 5 s, and the chip stays on
  "Not saved" until it lands. The boxes show what is held over what the server sent. `pagehide`
  sends everything held, a save under way included, with keepalive fetches. A dead session
  (`atlas:auth-expired` from `http.js`) stashes the same list in `localStorage.atlas_unsaved`
  (`utils/unsaved.js`) and the next visit to that world puts it back as held edits;
  `authenticateToken` slides the session
  with an `X-Refreshed-Token` header that `http.js` adopts only when it is a LATER token for
  the same account (`adoptToken`), and every signed-in answer is `Cache-Control: no-store` and
  never a 304: a browser hands a stored response's headers back on a 304, so a cached refresh
  from days ago came back expired and signed the DM out again on every sign-in (2026-09-29). Local node state is camelCase
  (`localPatchNode` translates API keys), so a saved `dm_note` is what the reseeded inspector
  shows. Reveal (`PATCH /nodes/:id {reveal:true}`) merges note into body ON THE SERVER. Map
  loads carry a sequence number; a stale reply never lands. Create buttons ignore re-entry
  (`once`), and `POST /nodes/:id/interior` claims the interior atomically.

## Sharing (Player View)
- The DM mints a share link in the Atlas Share popover → `/p/:token` (public route, no account).
- `worlds.share_token` is the whole capability; regenerate rotates it, delete revokes it.
- **The lantern** (`worlds.spotlight_node_id`): `spotlightTrail` in `share.js` resolves it at
  CANON by walking down the way players walk up (`walkUp` through visible, present
  placements — a lit node placed both inside a hidden branch and on the root is reached
  through the root); every step is player-visible, and a secret lit node stops the trail
  one step short. Only its spots alive at canon count: one that stands only in another time
  (its future place) lights nothing (12-07). `POST /worlds/:id/spotlight` returns that trail.
- **Ways in from the past**: the Player View loads every map at canon, so Go inside (a sheet's
  `hasInterior`) and go there (`/locate`) only offer a map that opens at canon as well as at
  the moment asked (`opensFrom` in `share.js`); a place whose pin ended offers neither (12-07).
- **Templates**: `worlds.is_template` (set by hand on sample worlds; no UI) makes a world
  clonable by any signed-in user, DM-only content included; cloning is capped at 50 owned
  worlds. The sample keep can be rebuilt from `server/test/sample-world.json` with
  `node server/scripts/seed-sample.js`.
- `server/routes/share.js` is the public read-only API. **All secrecy is enforced there,
  server-side**: DM-only nodes/placements and out-of-time placements never leave the DB; links
  are pruned when either end is hidden; deep links into hidden/future branches 404 via the
  owner-chain walk (`walkUp`). A map BESIDE another (its owner leads elsewhere) also needs a
  door players can see — a visible, present placement of a visible node leading there, on a map
  they can reach (`doorInto`) — so a hidden door keeps its room hidden; the crumb stays the
  map's home chain (`crumbOut` drops the door before it leaves), and the lantern walks through
  the door. The DM-side 🎭 Player posture IS the Player View — an iframe of
  the share link at the current map — so it can never drift from these rules (no share link:
  it says so and offers to create one).
- **Node detail follows the same rule as maps** (`reachableIds`): `/nodes/:id` and its
  Threads name a node only when it (or an interior it owns) stands on a map that passes
  `walkUp`, through a non-DM placement alive inside the allowed envelope (the player-visible
  eras clipped to canon, plus canon). Being 'shared' alone is not enough — ids are guessable.
  Windowed lifespans, backdrops, the party trail and a map's focus window (in the one-moment
  form too; none when no part of it is allowed) are SNAPPED onto that envelope
  (`snapStart`/`snapEnd`), so no moment inside hidden history leaves the server. A clock with no canon fails closed (`NEVER`). Malformed ids 404.
- Image ids are checked to belong to the world on every write (`imageInWorld` in
  `atlas.js`); R2 URLs are public, so this is what keeps one account's art out of another's.
- **Every node is born DM-only** — manual ones (＋ Add node, right-click, ◌ Outline; POST
  `/maps/:mapId/nodes` inserts `visibility='dm'`) exactly like Forge-born ones. Revealing is
  always a deliberate act. The one exception is a player's own marker (forced 'player').
- The internal bug-tracker widget is injected server-side (the SPA fallback in `server.js`)
  on every page except `/p/*`; its key comes from `BUG_WIDGET_KEY` and is not in the bundle.
  Ctrl+Shift+B opens it. The 🎭 posture's frame is a `/p` page with no widget, so the workspace
  hands that chord up from the frame on every load (`forwardBugKey`: a cancelable copy on its
  own window, and the frame's key is held back only when the widget took it) — otherwise the
  browser's bookmarks bar gets it.
- The build goes out through fleet-kit's `buildFiles` (`server.js`, held by the security set's
  `build` check): the hashed files under `/assets` are kept a year (immutable) and a missing one
  is a 404; the other built files (sounds, icon, `pane-quiet.js`) are asked about on each load;
  the page (`/`, `/index.html` and every client route, from the SPA fallback in `lib/spa.js`) is
  `no-store`, so a tab coming back after a deploy never names bundles that are gone. A file-like
  path the build doesn't have stays the JSON 404.
- `/api/share` has its own rate-limit bucket (the whole table shares one venue IP and the
  Player View polls every 45s).
- **The embed contract**: Spellforge's Map tab frames `/p/*` in an iframe. Only `/p` and
  `/p/*` may be framed, and only by the origins in `EMBED_ORIGINS` (comma-separated; default
  Spellforge's railway.app name, `spellforge.bennettdishman.com` at the games' front door,
  and `spellforge-next.up.railway.app`, the Spellforge rebuild's test site) — a /p-only helmet CSP sets `frame-ancestors` and drops XFO; every
  other path keeps `frame-ancestors 'self'` + `SAMEORIGIN` (`server/lib/security.js`). A
  Spellforge domain change means updating `EMBED_ORIGINS`; an Atlas domain change means
  updating Spellforge's `MAP_SHARE_RE` (it takes `atlas.bennettdishman.com` too). The
  local suite (`server/test/embed.test.js`) and the API suite assert the headers. Framed (`embedded` in MapPlane.jsx):
  map moves REPLACE history entries, a plain wheel scrolls the host page (Ctrl/⌘+wheel
  zooms), and a pan ends on `lostpointercapture`. The Player View fetches `/world` and the
  map in parallel; the DM pages are lazy chunks so `/p` never downloads them.

## Timeline semantics
- The DM's scrubber is a local LENS (never auto-saved); players see the CANON moment
  (`timeline_current_time`), which moves only via the explicit "Set canon" button — or when the
  DM confirms a clock range that leaves canon outside it: the ⚙ panel holds such a range with a
  warning until "Save and move canon", the server clamps canon into it, and the toast says where
  players now are. The ⚙ panel (Edit only) saves as it goes like the rest of the workspace — a
  box when it is left (Enter leaves it, Esc puts it back), a button at once — so closing it
  never loses an edit (`closeTl` blurs the focused box first: React runs no onBlur for a box
  it removes). Saving the range/unit never sends canon; switching
  the clock back on keeps the world's stored range, unit and canon unless it never had one;
  disabling it asks first (players would see every moment). A blank moment box anywhere
  means "no change", never 0. The world PATCH rejects null/non-integer clock fields (400).
- Maps may declare a FOCUS PERIOD (`maps.focus_start/focus_end`): inside that map the DM
  scrubber's track zooms to that window (⤢ expands). It is a magnifier on the ONE world
  clock — never a second clock; the lens and canon stay world-level. A lens outside the window
  widens the bar rather than pinning the thumb to an edge (`lensOut`), and the widening latches
  until ⤡, which brings the lens inside the period.
- Nodes carry a `pin` style: 'chip' (icon + name) or 'image' — the node's art drawn
  directly on the map (frameless, PNG transparency respected), for both DM and players.
- **Outlines**: a placement may carry a `shape` (JSONB, 3–200 `[x,y]` points in % of the
  plane), a `shape_kind` preset ('area' = fill + stroke, a wash that fades with size;
  'button' = stroke + grow + glow + pop) and `shape_style` (JSONB toggles overriding the
  preset: fill, stroke, grow, glow, pop — 'pop' clips the SAME backdrop to the outline and
  lifts it 5% with a shadow under the pointer; no second image). The DM traces a feature of the art
  (◌ Outline in the toolbar, the right-click menu, or the inspector's "On this map") and
  that region becomes the node's button for DM and players (`components/Regions.jsx`, SVG
  over the plane; click reads, double-click enters). **An outlined placement draws no pin**:
  its name floats at the anchor (`x/y`) on hover, when selected, when labels are always on,
  and always on touch screens. Regions stack smallest-on-top so a house inside a district
  stays clickable; pins always float above regions. Validated in `atlas.js`
  (`cleanShape`/`shapeKind`/`cleanStyle`), sent by `share.js`, kept by world copies and undo.
- Map colour language: DM-only things are FAINT (opacity .45), never a colour of their own;
  things not present at the lens moment get a dashed PURPLE edge and the timebar's ⏳
  toggle hides them (local preference); a player's marker is dashed green; the lantern
  glows gold.
- `nodes.dm_note` is the SECRET half of a node: never selected by `share.js`, never fed to
  the Forge painter, shown only in the inspector + view-posture reader. **`maps.dm_note` and
  `nodes.stance` follow the same rule** — never selected by `share.js` (the API suite asserts
  all three stay home). The body is the
  public face; the inspector's "Reveal" button merges note → body. The mind is ordered to
  write secrets there and to keep image prompts to the innocent surface.
- `node_facts` are timed description overrides (same resolution rule as backdrops): the
  Colosseum reads as gladiators in 200, tourists in 2026. Resolved client-side in the
  reader, server-side in `share.js` (`?t=` on the node endpoint) for players. A blank
  period never overrides the base text, and "＋ Story for a period" starts as the text
  players read at that moment.
- `map_backdrops` are timed art overrides: the active backdrop at moment t is the row
  covering t with the latest start (base `maps.image_id` otherwise). Resolved client-side
  for the DM lens, server-side in `share.js` for players.
- The table convention: the clock counts **footsteps**, ten per session; each session is
  an era named `Session N` of ten footsteps, each starting right after the last session's end
  (10–19, 20–29 … when untouched), and "＋ Next session" in the timeline config
  appends the next era and grows the timeline to it, so the latest session is always the
  end of the clock. Every clock label reads era-relative via `utils/moment.js`
  ("Session 3 · footstep 7"). "The Party" node (category `party`, one per world) carries a
  placement + fact per footstep, following the players. On any map its PAST footsteps draw
  as a trail (`components/PartyTrail.jsx`: ghost prints, older fainter, colored per session
  via `SESSION_COLORS`, joined by a dotted path); the live footstep is the pin itself with
  a session-colored ring and an `S3·7` tag. The DM timebar shows a clickable tick per
  footstep (`GET /worlds/:id/trail`) — click sets the lens and jumps to that footstep's map.
  The trail crosses maps in TEXT, not markers: the Party's reader/sheet says "◂ From …" and
  "Then on to … ▸" with links (`partyNeighbors` in `utils/moment.js`); players get the
  world-wide `partyTrail` in the windowed share payload, reachable maps only. (The
  "⚑ The party is at …" chip was removed on 2026-09-25 as clutter.)
  The ghost-print trail is OFF until asked for: 👣 on the timebar (beside ⏳) in the workspace,
  and the Player View's own 👣 Footprints beside ✍ Mark the map (shown only on a map with a
  print; `trailSteps` in PartyTrail.jsx) — each a local preference (`atlas_prints`, `atlas_pv_prints`).
  **A session is an era NAMED "Session N"** (`sessionNum` in `utils/moment.js`): tags, tick
  titles, colours and labels number from the name, never from the era's position; where
  eras overlap, a session era wins, else the narrowest (`momentLabel`, `sessionOf`).
  **The party moves by footsteps**: right-click → "👣 The party moves here" (or the Party's
  inspector "Next footstep here", or placing the Party) ends the live footstep at the lens
  moment and POSTs a new placement with `start_time` (the placements POST accepts
  `start_time`/`end_time`), which lasts until the next footstep recorded, if any
  (`nextFootstep`, `utils/timeline.js`), growing the clock if needed; the lens and selection follow. With
  the clock off, one party pin (the latest footstep) and no prints. "＋ Next session" shows
  only in footstep worlds (or where a Session era exists), follows the last SESSION era and
  numbers past the highest. A placement of a shared node can be hidden on ONE map
  (`placements.visibility`, the inspector's "Hidden on this map"); it draws faint with 🔒.
  Setting the lantern returns the resolved player trail so the toast says what players see.
- A spoken line is never overwritten: `POST /nodes/:id/line` refuses (409) while one exists;
  clear it first.
- Double-clicking a pin only ENTERS an existing interior; interiors are created on purpose
  from the inspector, never as a side effect.
- Every era carries the DM's session notes, `eras.prep_note` and `recap_note` (DM-only: share.js
  names the era columns it sends, and never these; the Forge reads them, see The Forge). The Session notes box under the map
  tree (`components/atlas/SessionNotes.jsx`) shows the era under the lens (a pick from its list
  holds until the lens moves into another era), opening on Prep for an era not yet played and
  Recap after; it saves on a pause or on leaving the box, never adopts an outside change over a
  draft being typed or sent, and ⤢ opens it wide. A note is rich text (B, I, heading, bullets,
  numbered) stored as HTML that `utils/richNote.js` cleans on load, paste and save: a short list
  of tags, no attributes, loose text in paragraphs; a plain-text note reads with its capitals as
  headings, `· ` lines as bullets and `12 · ` footsteps in bold. The workspace's shortcuts (`/`,
  `N`, Ctrl+Z) treat a contentEditable target as typing. Undo, world copies and the Forge's Unmake of a
  dropped era carry the notes.
- **Loose ends** (🧵 under the session notes, `components/atlas/LooseEnds.jsx`, with or without
  the clock) is a world setting, off until the DM turns it on in Map ▾ → This world → 🧵 Loose
  ends (`worlds.loose_ends`, sent as the world's `looseEnds`, kept by a world copy). It lists the entries that have not come up for a spell the DM picks (a week, 2 weeks, a
  month, 3 months; 2 weeks until changed), oldest first. An entry comes up when it is edited
  (`nodes.updated_at`, which a period text's add or edit also stamps), gains a period text, a
  thread or a placement, is @-mentioned in another entry's description, DM note or period text in
  the same world (that entry's `updated_at` stands in for when it was written; its own mention of
  itself, the Party's text and a player's marker do not count), or is named in a session's prep or recap (the whole
  title in any case, not inside a longer word, three letters at least; that era's `created_at`
  stands in for when it was played). The Party is never listed, and with the clock on neither is
  an entry whose every placement ended before canon. `GET /worlds/:id/loose-ends` sends every entry with its `lastUp`
  and the database's `now` (the timestamps carry no zone; ages are read against the same clock);
  `server/lib/looseEnds.js` holds the rule. "Go" shows the entry like a search hit; "Not now"
  sets it aside in this browser (`atlas_loose_<world>`) until it comes up again or stays quiet for
  another spell. A phone lands on the map with the rail shut: ☰ opens it (the editor folds), and a
  move to another map or "Go" shuts it again; nothing about it is remembered.
- `eras` are named periods; ones marked `player_visible` let players scrub that stretch of
  the PAST in the Player View (`?t=` on the share map/locate endpoints). `allowedTime` in
  `share.js` enforces the rule server-side: a requested moment outside a revealed era, or
  past canon, silently resolves to canon. The workspace 🎭 posture shows this through the
  framed Player View. `allowedTime` does not clip eras to the clock, so a revealed era before
  the clock's start stays scrubbable for players while the DM timebar can't draw it and the
  lens can't reach it: the ⚙ panel flags every era the clock doesn't cover and offers "Grow
  the clock to …" (growing never moves canon).

**Releases:** v1.0.0 was tagged 2026-08-20 with the founding vision implemented end-to-end;
everything since is polish, the 2026-09-26 cleanup (`docs/cleanup/`) and the wish-shelf in
`docs/ROADMAP.md`.

## Player markers (live, trust-based)
- A share-link holder can drop a marker on the Player View: POST `/:token/maps/:mapId/nodes`
  in `share.js`, visibility FORCED to `'player'`, live for the whole table immediately.
  The server holds the boundary anonymously: `walkUp` gate (no hidden branches), inputs
  length-capped, a 16 KB body limit mounted ahead of the global parser + 40/hr IP limiter + soft 200/world cap
  (and the world's own most of entries and pins, Database), and it
  can never forge a `shared`/`dm` tier. `nodes.author` is a self-typed signature — surfaced
  as "a player's marker, signed …", never as verified attribution.
- The same marker sent again within the hour (same map, spot, name, text, kind and player) is the
  one already there: its first answer was lost, so the POST answers with it and adds nothing.
- **A player's @-mention lands as the name it shows** (2026-11-16): the marker's title and text go
  through `plainMentions` before they are stored, so a marker never carries a jump link into the
  DM's world and never brings an entry up in Loose ends. A marker saved before then that still
  holds one is left as it is, and Loose ends ignores every marker's text.
- The DM sees `'player'` nodes as dashed green pins; the inspector offers to claim (re-visibility)
  or delete (with undo) them.

## The Forge (per-world AI mind — optional harness)
- One mind per world (Gemini text + Nano Banana `gemini-2.5-flash-image` images), reachable
  only from the DM workspace's ✦ Forge panel (edit posture). **Entirely inert without
  `GEMINI_API_KEY`** (or with `FORGE_ENABLED=0`): every `/api/forge` route except `/status`
  404s and nothing calls out. Model IDs override via `FORGE_TEXT_MODEL`/`FORGE_IMAGE_MODEL`.
- Server: `server/forge/` — `gemini.js` (fetch-only REST client), `contract.js` (the ONLY
  batch write path: validator clamps/rejects, then one transaction; images painted +
  R2-uploaded first with rollback cleanup; the image picker's ✦ Paint routes in `forge.js`
  are direct DM acts outside any batch), `mind.js` (rulebook + per-turn world digest from
  the DB + `world_minds` lore/style + `mind_messages` tail). Routes in
  `server/routes/forge.js` (auth + ownsWorld + 120/hr limiter + the spend guard; one chat turn
  per world at a time — a second gets 409).
- New nodes and placements are **born DM-only**, and **nothing a PENDING batch wrote reaches
  players before Keep**: `share.js` loads the world's pending batches once per request
  (`pendingForge`, on `w.pending`) and hides their maps (even an interior hung on a shared
  node), links, timed backdrops and facts, and serves the previous art / body / standing
  backdrop of existing things they touched. The DM-side Player toggle does not preview
  this. Batches are grouped in a `forge_batches` row — "Keep" retires the card, "Unmake"
  removes what the batch made, and ONLY that: it refuses (409 `blocked`) while hand-made
  placements, footsteps or markers stand inside the batch's maps or the DM hung spaces on
  its nodes; keeps paintings used elsewhere (the style anchor counts unless the batch set
  it — `created.anchorSet`); reverts a granted move only if its map still exists.
  The mind never sets visibility itself (it may only ASK to `reveal`); **revealing a DM-only
  node (atlas PATCH visibility dm → shared/player) also lifts its DM-only placements to shared** —
  forge-born placements would otherwise keep a "revealed" node invisible to players. A node that
  players already see (👁 Players pressed again, a marker kept as canon) lifts nothing, so a
  placement hidden on one map stays hidden.
- **Asks (permission-gated skills)**: the mind may request privileged acts on EXISTING
  things — `move` (reposition/carry a placement, incl. onto a new interior), `edit`
  (overwrite title/body/category/dm_note), `drop_era`, `reveal`. They're stored on the
  batch (`asks`/`asks_state`/`asks_undo`) and execute ONLY via the card's Allow button
  (`POST /batches/:id/allow`; Refuse/Keep lapse them). Allowed asks record undo state,
  so Unmake reverts them along with the creations. An ask whose target is gone reads
  "✕ … no longer possible" on the card (`asksLive`), and Allow reports what it skipped.
- Art style lock: `world_minds.art_style` (written spec — the mind drafts it when empty)
  + the style ANCHOR (`style_image_id`, the first painting by default) passed as a Nano
  Banana reference image into every later generation. Image prompts describe content only,
  never style. **Everything the mind runs on is DM-editable** in the panel's ⚙ partition
  (PATCH `/worlds/:id/mind`): art style, anchor (swap to any world image / clear), the
  mind's lore memory, `gen_size` (small/medium/large — how big a "fill out" runs), and the
  CAMPAIGN BIBLE (`world_minds.bible`, ≤100k chars, paste or .md upload) — the DM's own
  document, sent as canon in every turn's grounding; asking the mind in chat to build from the bible constructs
  the world from it in successive keep/unmake-able batches.
- The contract also ENRICHES existing nodes (`enrich`: facts, extra placements, and a body
  that only ever fills an EMPTY one — unmake nulls exactly those). A backdrop entry with
  null start SETS a map's standing image (unmake restores what it replaced); dawn-pinned
  single-instant lifespans ({start:0,end:0} for "always") normalize to open-ended. Chat
  sends the DM's standing context (current map + selected node, server-verified) every turn.
- **No modes.** The panel is one conversation: the mind reads intent from the words plus
  the standing context (current map + selected node, sent in FULL detail — body, notes,
  stance, facts, threads — and shown as a chip on the composer). Questions → say only;
  "paint X" → images + `enrich.image` / `backdrops`; "build/fill" → creation; a session
  RECAP → dated `lore_append` + `enrich.dm_note_append` / `stance` + `enrich_maps`
  (map-note appends) + asks (`reveal`, `move`, `edit` incl. `dm_note`) + new nodes only
  for new things. Batch cards thread under the reply that made them
  (`mind_messages.batch_id`). Messages up to 12k chars; caps 8 images / 60 nodes / 40 asks.
  The image picker's ✦ Paint button remains the precise one-click paint path.
- Contract bookkeeping records WHAT the batch wrote (`wrote`) next to what it replaced
  (`prev`); Unmake reverts a field only while it still holds exactly that (compare-and-set),
  newest write first (the granted asks, then the batch's own), so a thing written on twice goes all the way back,
  so the DM's later edits survive, and the mind's message for the batch gets an "↩ Unmade"
  line. A failed apply is stored as "⚠ Nothing was changed: …" and writes no lore. The DM's
  message is stored BEFORE the model call, so a failed turn keeps it. Messages over 12,000
  characters are refused (400), never trimmed. The mind reads the whole bible (≤100k), the
  DM's session notes (`forge/notes.js`: plain text, newest session first, 30k characters, a
  count of older sessions left out — a recap is worked like a recap told to it, the session
  named in lore instead of TODAY; a prep is the plan and never written into the world unless the
  DM says it happened) and the latest 20k of lore; the lore PATCH keeps the newest 20k. Edit asks show their proposed
  words on the card. A `move` ask carries an outline along (or clears it across maps).
  The rulebook speaks the world's own clock unit and knows the one `party` node. The
  digest sends each node's `vis` ('dm' | 'player'; revealed nodes unmarked, player markers
  with `author` and ruled non-canon), the Party as ONE entry (live footstep + count),
  placements with x/y and DM-only marks, and orders everything newest-first with the
  current map's things first; truncation is counted in `note`/`linksNote`/`placementsNote`
  and surfaced to the DM (`digestNote`). A turn appends lore IN SQL (`RIGHT(... || $1,
  20000)`) and fills `art_style` only when still empty at write time, so a "Save the
  mind" during the turn survives. The validator turns null/bare-string entries into
  errors, never a throw.

## The spend guard (daily caps on paid calls)
- `server/lib/spend.js`. Every paid call is counted per account per UTC day in `spend_counters`
  (a row per day, kind and user; user 0 is everyone together), so a restart or a deploy never
  resets it. Kinds: `forge` — a chat turn is one use and each painting one more (spent when the
  reply proposes them; a proposal wanting more than is left changes nothing and its applyError
  says how many are left), ✦ Paint on an entry or a map is one; `voice` — a line or an ambience
  is one; `upload` — an image upload spends its size (counted in KB; the settings are MB), and a
  world copy spends the sum of the source's image sizes (it copies every object), so R2 (or
  Postgres without it) cannot be filled by one account, a stream of guests, or copy-delete-copy
  past the 50-worlds cap. Listing
  voices, Keep/Unmake/Allow and the panel's reads are free.
- Caps by env (whole numbers, a typo keeps the default): `FORGE_DAILY_CAP` 40 per account,
  `FORGE_DAILY_CAP_GUEST` 5 per guest, `FORGE_DAILY_CEILING` 150 for everyone together;
  `VOICE_DAILY_CAP` 20, `VOICE_DAILY_CAP_GUEST` 3, `VOICE_DAILY_CEILING` 100; `UPLOAD_DAILY_CAP`
  250 MB, `UPLOAD_DAILY_CAP_GUEST` 25 MB, `UPLOAD_DAILY_CEILING` 2000 MB. A cap of 0 shuts the
  feature for that group. Admins (`isAdmin`) are never capped and never spend the ceiling; their
  use is still counted on their own row. The defaults are a guess (a heavy turn with a full bible
  is tens of cents, a painting about 4 cents).
- **A heads-up before the cap** (`client/src/utils/allowance.js`; each `/status` sends the signed-in
  account's own `allowance`, guests' too): under the Forge's message box "N of 40 left today" from
  about 80% used, and as soon as one message may cost more than what is left (`perMessage`: the turn
  plus `CAPS.images` paintings, so a guest's 5 warns from the start); under Say it in the editor's
  voice section "N of 20 left today", always; under the image picker's upload button and under the
  Archive's "Upload images" what is left of the day's uploads, from about 80% used
  (`GET /api/images/allowance`, read again after each batch). The count is this account's `limit - used`; `left` also
  holds everyone's ceiling, which gets its own words with no number. An admin sees neither. Both read
  today's again after anything that can spend a use.
- A refused call is a **429** with one sentence that says when the uses come back (midnight UTC),
  checked after every 400/404/409 so a refused input never spends, and before the provider is
  called. The spend is an upsert that only adds while it stays under the cap, inside one
  transaction with the ceiling row, so two calls racing for the last use never both get it. A call
  counts when it is made, whether or not the provider then delivers. `/api/forge/status` and
  `/api/voice/status` carry `allowance` ({limit, used, left, resetsAt}; limit and left null for
  an admin), and the mind is told how many paintings are left on every turn (in the turn's message,
  never the system prompt, so its long stable part stays cacheable). The per-IP limiters (120 an
  hour) stay as the backstop and now answer with a sentence too.

## Voice (optional harness, three providers)
- `server/voice/providers.js` chooses who speaks: `VOICE_PROVIDER` if pinned, else the
  first key present — Gemini (`gemini-2.5-flash-tts`, PCM wrapped as WAV server-side),
  OpenAI (`gpt-4o-mini-tts`), ElevenLabs (`server/voice/elevenlabs.js`). Gemini/OpenAI
  are STEERABLE: `nodes.voice_style` (a written description) shapes every line. Ambience
  (sound generation) is ElevenLabs-only. `server/routes/voice.js` is auth + ownsWorld and
  inert with no key (or `VOICE_ENABLED=0`); `/status` reports provider/steerable/ambience
  so the inspector adapts. Audio lands in R2 (`worlds/<id>/voice-*`, `ambience-*`).
- Nodes: `voice_id`/`voice_name`/`voice_style` + one `voice_line`/`voice_url`. Maps:
  `ambience_prompt`/`ambience_url` (≤22s loop). Clearing a line or an ambience deletes its
  R2 object (`keyFromUrl`). `POST /nodes/:id/line` accepts `voice_style` so the style shown
  in the box is the one used. Model overrides: `VOICE_TTS_MODEL_GEMINI`,
  `VOICE_TTS_MODEL_OPENAI`, `VOICE_TTS_MODEL_ELEVENLABS` (one per provider). Player View: a visible node's line plays
  on its sheet. Voice lines play through `components/AudioClip.jsx` (themed; the native controls
  ignore the palette). The Player View's ambience is described under Sound (Player View) below.
  helmet's CSP carries `media-src 'self' blob: https:` — without it the browser renders the
  player but refuses to load R2 audio.
- Player View navigation: a persistent ⬆ back button on every interior, crumbs kept
  visible (scrolling) on phones, and ◎ on pins, list rows and an outlined place's name is a
  single-tap "go inside", a 36px target on touch screens (the name's ◎ by an invisible square,
  so its label does not grow).
- **The Player View never strands a player**: only an unknown TOKEN shows "This link isn't
  active" (`DeadLink`, also the `/p/*` route); a hidden/missing/unbuilt map shows "This
  place isn't on your map" with ⬆ back; a failed first load or failed navigation shows a
  retry, never the previous map under the new URL. Every load and sheet fetch carries a
  request counter, so late replies never repaint an older map or reopen an older sheet.
  The map is always fetched at canon with `window=1`; a remembered past moment the world
  no longer allows drops back to now. The open sheet refetches on every poll. `/p/` pages
  never call `/auth/me` and `http.js` never redirects off them. `walkUp` tries EVERY
  visible present placement of an owner, `hasInterior` is sent only when the interior is
  enterable, and `/locate` falls back to the latest revealed moment the node stood
  somewhere (`{mapId, t}` — the era bar moves there). Windowed backdrops carry `rank`
  (the DM's latest-start-then-newest rule on unclamped starts). Node categories come from
  one list: `server/lib/vocab.js` (mirrored by `MARKABLE` in `utils/categories.js`).

## Sound (Player View)
- `client/src/audio/` is the games' shared player (`audio.js`, copied between the games): one
  AudioContext, three buses (sfx, music, ambience) into a master and a soft limiter, remembered
  mute and levels (`atlas_audio_prefs`), crossfaded beds. Nothing sounds before the page's first
  tap or key (the browsers' rule); a bed asked for before that starts then. A name with no file
  is silence, never an error.
- **Silent until the DM chooses** (`chosenSound` in `audio/names.js`): a map plays nothing and a
  world has no cues until the DM says so. A silent page shows no speaker, opens no AudioContext and
  fetches no sound file. Only the DM's own session sets these: `PATCH /maps/:id` and
  `PATCH /worlds/:id`, 404 for another account, 401 signed out; a share link only reads them.
- A map's ambience is one of two things, chosen in the map panel. **Its own**: the one the DM made
  (`maps.ambience_url`, above) plays in an `<audio>` element (its host sends no CORS headers Web
  Audio could read), faded in and out and held to the same mute and levels. **A stock bed**: one of
  seven (wilds, forest, town, sea, dungeon, mountain, storm) picked from the library, played in Web
  Audio, and moving between maps crossfades. A pick is `maps.ambience_prompt = 'stock:amb.forest'`
  with `ambience_url` NULL (`server/lib/stockBeds.js`), so it is no file to anything that handles
  one, a world copy and Undo keep it, and the DM's own prompt box never shows the mark. Its own
  file wins: a pick on such a map is a 409, and only its ✕ removes it, since it cost a generation.
  Players get a bed by name (`ambienceBed`) and never a prompt.
- Previews (▶ in the library, `components/atlas/SoundLibrary.jsx`) play on the DM's page only: one
  `<audio>` element, nothing saved or sent, stopped when the panel closes or the map changes. The
  Player View has no preview path.
- The player's own switches stay theirs, on their device: `atlas_pv_amb` ('on' until someone turns
  it off) and the speaker button in the Player View's top bar, which holds Mute and only what is
  here: Play ambience and the Ambience level with an ambience, the Effects level with cues.
- **Cues** are a world setting (`worlds.sound_cues`, off, kept by a world copy), turned on in the
  map panel: `ui.reveal` when a pin newly appears on the map being looked at (the DM revealed it,
  or the clock moved on; not on opening a map, not while scrubbing), `ui.scrub` for each step of
  the era bar, `ui.era` on crossing into another era, `ui.now` for ⦿ Now.
- Before 2026-11 every map without its own ambience played a bed guessed from its name. That is
  gone: such a map is silent until the DM picks a bed, and every world's cues start off.
- The files are on the games' media bucket (`https://media.bennettdishmanmedia.com/atlas/audio/…`,
  hashed and immutable), named in `client/public/audio/manifest.json`; the CSP's `connect-src`
  names that one host (`server/lib/security.js`). Sources, prompts and the steps to make more:
  `CREDITS.md` and `tools/sounds/`. The DM workspace makes no sound of its own.

## Cleanup list
`docs/cleanup/` holds the verified punch list from the 2026-09-26 audit — start at its
`README.md`. The first pass (every control clicked on the live site, all code read) left 326
items in WP-01..WP-20; a second pass that hunted one bug class at a time added 75 in
WP-21..WP-28. An item is ticked in its package file with the commit that fixed it (C065 was a
data chore instead: exported, then dropped) once the live suites (`bash e2e/watch.sh`) pass on
that deploy. 400 of 401 are done. The open one (P112), the small judgment calls that still hold
and the two areas no pass tested are in `docs/ROADMAP.md`.

## Image rules
- Uploads: the BYTES decide the type (PNG/JPEG/GIF/WebP magic numbers; an SVG or a text file
  called .png is refused with the formats named), names are clamped to 255, a folder can ride
  along (`folder_id`, checked against the world), and a failed insert deletes the R2 object it
  just wrote. The upload route has its own 14 MB JSON limit (base64 is 4/3 of the file); a
  too-big body is a plain 413 sentence. Past every refusal, an upload spends the day's upload
  allowance (The spend guard, kind `upload`): over it, a 429 sentence and nothing is stored.
- Lists: `limit` 1–200 and `offset` whole, ids canonical, else 400; search matches `\`, `%`
  and `_` literally (ILIKE with ESCAPE). PUT /images/:id builds SET from the keys sent:
  `original_name` renames, `alt_text` '' or null clears the caption. PUT/DELETE
  /images/bulk `{ids[, folder_id]}` move or delete up to 500 of your own images at once.
- Folders: one name per level, the top level included (409), never blank; a folder
  deletes WITH its subfolders (cascade) and every image inside returns to Unsorted.
- The Archive says when a load failed (world list, folders, images) with Retry, never a
  false empty state; a world that is not the account's shows "isn't in your atlas". Upload
  feedback names each file that was skipped or failed and why; progress is the real transfer.
  The lightbox renames and captions; Esc there closes only the top layer.
- The workspace picker says what it is for (art for X / backdrop for Y / art from a moment),
  marks the current image, pages and searches the whole archive, validates before sending,
  sits above the dialog that opened it, and ✦ Paint from the period picker ADDS a timed
  backdrop (`start_time` on the forge route) instead of replacing the base art. The backdrop
  controls say which art is on screen (a period's, or the base) and change that one.
- Stock: an entry's art picker (only that one) offers the stock library under a **Stock**
  heading, Tokens or Portraits, filtered by the same search, with its credit line under it
  (`GET /api/images/stock`, signed in). Picking one is `POST /api/images/stock {world_id, name}`:
  only a name in `server/stock/library.json`, only into the caller's own world (else 400 / 404,
  before anything is fetched). The picture is fetched from the games' media bucket and must
  hash to the 8 hex in its own name (else 502, nothing stored or spent); it then spends the
  upload allowance like an upload and lands as an ordinary image of that world
  (`worlds/<id>/stock-<name>-<hash>.webp`, named "<Title> (stock)", captioned with the credit),
  so the Archive, clone and delete treat it like any other. The name is the same for every
  pick of the same picture, so a second pick hands back the first copy (nothing fetched, put or
  spent), and a key is only ever written with those exact bytes. A stock **token** also turns
  the entry's pin into the image (the inspector's "Pin: icon + name" turns it back).
- `utils/images.js` (`usesOf`, `describeUse`, `ACCEPT`) is the one vocabulary for an image's
  uses: base art of N maps · art for N timed periods · art of N nodes · the Forge's anchor.

## Map surface rules
- A clean tap on empty space deselects; a pan never does. A thread, a search hit or a
  footstep tick SHOWS the thing: its pin is selected and framed (`focusAt` on MapPlane;
  `/locate?map=` prefers a placement on the current map and names `interiorMapId`); ◎ is
  the explicit way inside.
- Outlines: the name anchor sits on the shape (the centroid, moved on every redraw); a
  SELECTED outline drags in Edit (its shape rides along); a new outline starts as the
  remembered kind, an existing one as its own; toggles store only what differs from the
  kind's preset (a kind change resets them); removing an outline clears kind and style
  too; right-click while tracing undoes a corner. An outline in progress, an open dialog
  and the legend's filter end with the map or the posture they were started in — nothing
  is traced or saved from View/Player or onto another map. No outline tools on lists.
- The legend's category filter applies only where the legend shows (a map with two or
  more kinds); it resets per map. Pins sharing a spot fan out in a ring (`stackOffsets`);
  the selected pin sits above its neighbours; only the primary mouse button drags, and a
  right-click on a pin opens that pin's own menu.
- A place never stands inside its own interior or any map it owns (400), and a door never
  stands on the map it leads to (400); the tree files a self-owned or
  cyclic space under Unplaced; an ancestor of the open map cannot fold (the caret says so).
- **Doors**: rooms need not nest. "↪ Lead to another map…" in the editor (an entry that leads
  nowhere yet) opens a picker: "＋ New map beside “X”" makes a map with the SAME owner and tree
  filing as the map the entry stands on (`POST /nodes/:id/interior {beside_map_id}`; never beside
  the world map), so tree and crumb show it as a sibling; or any existing map
  (`PUT /nodes/:id/leads-to {map_id}`; 409 while it leads elsewhere, 400 onto a map it stands
  on). The editor reads "◎ Go there ▸" with "Leads to “X” — a map of its own"; its ✕ only lets
  go (`DELETE /nodes/:id/interior` answers `{kept}`; a local undo re-links). A door never renames
  its map, its delete takes no map (impact `leadsElsewhere`), and its world copy follows. A map
  beside another (`map.beside` in the payload) is removed on its own: "✕ Remove this map" in its
  map panel → `DELETE /maps/:id` (tombstone kind 'interior' with `leads:false`). Every removal
  snapshots the other entries that led in (`doorsIn`, counted in the impact) and undo points them
  back; a node delete snapshots EVERY map it owns (`sideMaps`) and the map it only led to
  (`leadsTo`). The maps filed under a removed one in the tree come back under it too (`filedIn`),
  unless filed elsewhere since. The Forge digest sends a door's target as `leadsTo`, not `interiorMap`.
  The tree remounts per world (folds are per world). Its thumbnail follows the backdrop.
- The tree has its own filing, apart from the nodes that link maps (`maps.is_main`,
  `maps.tree_parent_id`): a ⚓ main map stands at the top beside the world map; a map filed
  under another sits there whatever node owns it (drag a row onto another, or right-click →
  File under…). Filed beats main beats the owner node's map. The server refuses filing under
  itself or under its own filed descendants; the client also hides anything shown beneath it.
  Filing never touches the breadcrumb, Go inside or the share view. Clone remaps the filing.
  Dragging to a row's top/bottom edge places before/after it (`maps.tree_order`, set per
  sibling set by POST /worlds/:id/tree-order; unordered maps follow A–Z). Before/after a top
  makes the map a main map. The world map's right-click offers only "Sort what's under it A–Z".
- SVG filters on regions are in user units of the 0–100 viewBox (a 5px blur is 5% of the
  plane): glow is ~0.35 units; the pop's shadow sits on a wrapper OUTSIDE the clipped group.

## Vocabulary (one word for one thing, in every string players or the DM read)
- **map** — every map: the root, an interior, a list-view map. Never "space", "place" (for a
  map), "plane". "interior map" is the adjective form ("＋ Interior map"); entering one is "◎ Go inside".
  An entry that leads to a map of its own is a door in the code and "leads to" in UI text
  ("↪ Lead to another map…", "＋ New map beside “X”", "◎ Go there").
- **entry** — a node, in UI text ("＋ Add entry", "Find an entry…", "Who can see this entry").
  The code keeps `node`. A player's own entry is a **marker**. **pin** is the drawn thing on
  the map; an outlined entry is an **outline** (the code's `shape`/`region`), whose drawn
  edge is the **Edge** toggle.
- **thread** — a link, everywhere (editor, reader, sheet, Forge cards). **description** — the
  body; **period text** — a timed description. **image** — never "art" or "pieces" in the
  Archive (the page's own name stays "the Archive"). **backdrop** — a map's image.
- **canon** — the players' moment, in DM copy; **now** — the same moment, in player copy.
- **lantern** — the DM's pointer to one entry ("🔦 Light the lantern here" / "Put the lantern
  out"; the code's `spotlight`). **trail** and **footprints** are the party's only.
- **editor** — the right-hand panel (the code's `Inspector`). **share link** — the one link.
- Copy rule: short and factual, no scene-setting; a control's label says what it does;
  names in curly quotes (“X”); a one-sentence flash has no trailing period; "…" not "...";
  sentence case; ＋ in buttons.

## Inspector rules
- Links are THREADS and they are public: players see a thread (label included) between two
  things they can both see. The editor says so; one thread per pair (a second is a 409),
  ordered by id, manageable (label, remove) from either end.
- Reveal lands where players read: when a period text covers CANON, the note is appended
  to THAT period (the reply carries `factId`), else to the description. The button names its
  target.
- The description box warns when a period text hides it: with the clock on, a line under the box
  names the period text covering the lens moment and the one covering canon, and says changes to
  the description won't show there (`descriptionWarning` in `utils/timeline.js`). A blank period,
  a period elsewhere on the clock, no periods or the clock off: no line. It is words only: what
  resolves, what players read and what is saved stay as they are.
- A name follows its owner while it still matches: an interior named after its node is
  renamed with the node, and the default root map ('<world> — World Map') follows a world
  rename. A space or root the DM named on purpose keeps its own name.
- A player's marker (`visibility='player'`) shows a marker bar — Keep as canon / Hide /
  Delete — and neither visibility button lit. A just-dropped node opens with its title
  focused and selected; the editor scrolls to the top for each newly selected thing.
- Pickers say what they left out ("Already on this map: …", "Already threaded: …") and
  show a loading line, never an empty-state lie.
- **@-mentions**: typing @ in a description, a DM note or a period text opens a picker of the
  world's entries under the box (`components/atlas/Mentions.jsx`: names starting with the search
  first, ↑ ↓, Enter or Tab, Esc). A pick writes `@[Name](node:12)` where the @ was, and with the
  clock on `@[Name](node:12@37)`: the lens moment it was written at, kept out of sight (the chips
  under the box mark it 🕓, their tooltip names it; editing the text changes or drops it). A
  mention is a jump link, and counts as the entry coming up in Loose ends; it makes no thread. In
  a description or a period text the picker offers "🧵 Also thread them" (off until ticked, remembered in this browser as `atlas_mention_thread`), which
  threads the two entries too if they are not already. The DM notes never offer it, since a
  thread would show players what the note keeps. The chips under each box and
  the reader (`components/MentionText.jsx`) go to the entry; one with a moment moves the lens
  there first and shows the entry where it stood then (`GET /nodes/:id/locate?t=` puts the
  placement standing at that moment first: the Party's footstep then). The text keeps the name
  as written: a rename does not rewrite it. In a world copy a mention names the copy's own entry
  (`mentionsMoved`). `utils/mentions.js` and `server/lib/mentions.js`
  hold the one pattern.
- Players read mentions through `share.js`: one of an entry the threads' rule lets them know
  exists stays a mention without its moment (its link opens that entry's sheet: right there when
  its pin is on the map, else on the map ⌖ would go to), and any other is its bare name, so neither an id nor a moment of a hidden entry leaves the server. The
  painter reads a mention as its name. A hand-typed mention (a player's marker saved before
  2026-11-16 can hold one; one saved since holds plain names, Player markers) of an
  id no entry can have, past what Postgres holds, is never looked up: players read its name.

## API conventions
- Request bodies and query strings are snake_case (`node_id`, `start_time`, `shape_kind`);
  JSON out is camelCase (`nodeId`, `startTime`). The upload body is the one exception
  (`imageData`/`originalName` beside `world_id`) and the spotlight accepts the older `nodeId`.
- Envelopes name what they carry: `{ world }`, `{ worlds }`, `{ maps }`, `{ nodes }`,
  `{ image }`, `{ images, total }`; a bare act answers `{ ok: true }` (plus an `undoId` when
  it can be undone) or `{ id }`. The world's timeline is always
  `{ enabled, min, max, current, unit }` (`current` is canon).
- Statuses: 400 with one plain sentence for input the server refuses; 404 for anything that
  is not the caller's (never a 403 hint that it exists); 409 for a duplicate; 401 for every
  dead session (no, bad, expired or revoked token, deleted user) — the client ends the
  session on that status alone; 403 only for a live session without permission (admin); 429
  for a rate limit or a spent daily allowance (the spend guard), with a sentence.
- Every router takes `wrap`, `ownsWorld` and `notFound` from `server/lib/route.js`.
- The DM's map payload (`GET /maps/:id`) sends a node's long text (body, DM note, voice line
  and style) once, on its first placement — the Party stands once per footstep; its other
  placements leave those keys out, and `withNodeText` (`utils/mapPayload.js`, applied in
  `atlasService.getMap`) copies them across, so every reader of `p.node` sees the whole node.

## Input rules (server-side, `server/lib/validate.js`)
- Every write route cleans its body first: text is clamped to its column (titles 255, era
  names 120, the clock unit 50, link labels 255, bodies and notes 20k), moments are whole
  numbers, enums are checked (category, visibility, stance, pin, view), positions are
  clamped onto the plane, and a bad value is a 400 with a plain sentence — never a Postgres
  error dressed as 'Server error'. A blank node title stores as 'Untitled'.
- A text longer than its field holds (descriptions, notes and period texts 20,000 characters,
  the bible 100,000, the art style 4,000) keeps its beginning, and the answer says so
  (`cut: {field, max}`, `cutNote`): the editor tells the DM the rest was not saved (`atlas:cut`
  from `http.js`). Never a cut without a word. The Forge's own memory keeps its newest 20,000 by design.
- Ranges are ordered: a lifespan, focus period, era, period text or backdrop whose end is
  before its start is refused, and a PATCH of one bound is judged against the STORED other
  bound. The client HOLDS a reversed pair instead of sending it (a hint under the inputs,
  `periodBlur` / `setLifespan` in AtlasWorkspace) and never retries a refused (4xx) save:
  the stored value comes back (`refused()` in `utils/heldEdits.js`; a 401, 408 or 429 says
  nothing about the edit and is no refusal).
- Ids have one spelling: `router.param` answers 404 for `60.0`, `abc`, `-1` in every router.
  A map opened under the wrong world redirects to its own (the map payload carries `worldId`).
- One world-name rule on every path (create, rename, clone): text of 1–255 characters, unique
  among your worlds (409 otherwise).
- The DM reads one sentence per failure: `errText(e, fallback)` in `services/http.js` shows
  the server's own 4xx message, the caller's fallback for a 5xx, and adds "check your
  connection" when nothing answered; every service rejects with the same (axios) error.
  Forge and voice routes log the raw provider error and answer with `err.userMessage` or a
  generic line — provider JSON, SQL and dev-speak never reach the DM.
- A world that fails to load shows a Try-again panel (a 404 sends the DM to the dashboard
  with a notice); a space that is gone (404) shows 'This space no longer exists' with a way
  to the world map, and no editor chrome is armed until a map is loaded.

## Known gaps
- Mobile is view-only BY DESIGN (Bennett: editing happens on a PC; only player/viewing
  surfaces need to be mobile-first)
- Everything still unbuilt or open (the "later" shelf, guests becoming real accounts, P112,
  the never-tested areas) is in `docs/ROADMAP.md` — add new items there, one line each
