import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useParams, useNavigate } from 'react-router'
import shareService from '../services/shareService'
import MapPlane, { embedded, toPlanePct } from '../components/MapPlane'
import { PinBody, pinClass } from '../components/Pin'
import { Compass } from '../components/TopBar'
import { useDialog } from '../components/Modal'
// Enter or Space on a link-like control acts like a click
const keyAct = (fn) => (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn() } }
// a moment at or past canon is simply now (viewT null); only the past is a scrubbed moment
const toViewT = (t, tl) => (t >= (tl?.current ?? t) ? null : t)
import EraScrub from '../components/EraScrub'
import AudioClip from '../components/AudioClip'
import PartyTrail, { trailSteps } from '../components/PartyTrail'
import { useFlag } from '../hooks/prefs'
import SpeakerButton from '../components/SpeakerButton'
import { getAudio, cue, loadStock } from '../audio'
import { chosenSound } from '../audio/names'
import { levelOf, rampTo } from '../audio/elementBed'
import Regions, { regionIdAt, styleOf } from '../components/Regions'
import MentionText from '../components/MentionText'
import { momentLabel, sessionOf, sessionColor, sessionLabel, stepTag, partyNeighbors, latestSession } from '../utils/moment'
import { isPresent, pickCovering } from '../utils/timeline'
import { CATS, MARKABLE, cat } from '../utils/categories'
import '../styles/atlas.scss'

// Inside another site's page (Spellforge's table frame), not a tab of its own
const inFrame = () => { try { return window.self !== window.top } catch (e) { return true } }

// The dead-link screen: ONLY when the token itself is unknown (or a mangled /p/ URL). A map
// that is hidden, gone or not built yet is a different thing — the link still works.
export function DeadLink() {
  return (
    <div className="atlas pview">
      <div className="deadlink">
        <div style={{ fontSize: '2rem' }}>🗺️</div>
        <h3>This link isn't active</h3>
        <p>Ask your DM for a fresh share link.</p>
      </div>
    </div>
  )
}

// The read-only Player View behind a share link (/p/:token). Everything secret or
// not-yet-happened is already filtered by the server; this page just draws what it's given.
// Mobile-first: players hold phones at the table — the map plane pans and pinch-zooms, and
// pins sit on the same point of the map art as on the DM's screen. It re-fetches on a slow
// poll and on tab focus so the world updates when the DM advances the clock or reveals
// something. Only the reply for the map the player is looking at NOW is ever painted; a
// flaky network keeps the last good view of the SAME map and says so.
function PlayerView() {
  const { token, mapId } = useParams()
  const navigateRaw = useNavigate()
  // inside Spellforge's frame every map move REPLACES the entry: the host's Back button
  // stays the host's, and a removed frame leaves no dead entries behind
  const navigate = (to, opts) => navigateRaw(to, { ...(opts || {}), replace: embedded || !!opts?.replace })

  const [world, setWorld] = useState(null)
  const [data, setData] = useState(null) // { map, placements, links, breadcrumb }
  const [detail, setDetail] = useState(null) // opened node { node, links, backlinks }
  const [dead, setDead] = useState(false) // the token is unknown: the link really is dead
  const [ambErr, setAmbErr] = useState(false) // the ambience would not play (blocked, or the audio is gone)
  const [lost, setLost] = useState(null) // { mapId }: this map is not on the player's map (hidden, gone, not built yet)
  const [loadErr, setLoadErr] = useState(null) // { target }: the last fetch for that map failed (network, 500)
  const [stale, setStale] = useState(false) // last refresh failed (network hiccup)
  const [flash, setFlash] = useState(null) // { kind, text }: a brief word about what just happened
  const [viewT, setViewT] = useState(null) // a moment in the revealed past (null = now/canon)
  const [marking, setMarking] = useState(false) // armed: next map tap drops a marker
  const [hovId, setHovId] = useState(null) // the outlined place under the pointer (its name floats up)
  const [markForm, setMarkForm] = useState(null) // { x, y } while the little form is open
  const [markBusy, setMarkBusy] = useState(false)
  const [markErr, setMarkErr] = useState('')
  const [help, setHelp] = useState(false)
  useEffect(() => {
    const key = (e) => { if (e.key !== 'Escape') return; if (help) setHelp(false); else if (detail) setDetail(null) }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [help, detail])
  const viewTRef = useRef(null); viewTRef.current = viewT
  const detailRef = useRef(null); detailRef.current = detail
  const worldRef = useRef(null)
  const ambRef = useRef(null)
  const helpRef = useRef(null)
  const loadSeq = useRef(0) // only the reply for the map the player is looking at now is painted
  const nodeSeq = useRef(0) // the last pin tapped owns the sheet
  const sheetWait = useRef(0) // sheet requests still on their way
  const sheetNext = useRef(null) // a mention's entry on another map: its sheet opens as that map does
  // the DM's ambience, once they chose one: this device can turn it off. Inside another site (Spellforge's table frame)
  // it starts off, a setting of its own, until the speaker turns it on (todo tmxo9kpvf)
  const embedded = inFrame()
  const [ambOn, setAmbOn] = useFlag(embedded ? 'atlas_pv_amb_framed' : 'atlas_pv_amb', !embedded)
  const [printsOn, setPrintsOn] = useFlag('atlas_pv_prints', false) // 👣 where the party has been: off until asked for
  const audio = getAudio()
  // Only what the DM chose sounds here. A map starts silent, and so do the cues: a silent page opens
  // no sound and fetches no file. `ambienceUrl` is the DM's own, in the <audio> element below; `bed`
  // a stock bed they picked, crossfaded as the player moves between maps. Nothing sounds until the
  // tap or key on this page while that map's sound is here, never on a map change alone (todo tmxo9kpvf; his table
  // 12-14: the map shown changed from afar, by the poll, and on a page tapped earlier its ambience started by
  // itself, "audio started playing that I had not played"). Once the person has started it here it carries on
  // as they move between maps, until they turn it off.
  const { url: ambienceUrl, bed, cues: cuesOn, any: soundChosen } = chosenSound(data?.map, world)
  const stockChosen = !!bed || cuesOn
  const [sounding, setSounding] = useState(false)
  const soundingRef = useRef(false); soundingRef.current = sounding
  useEffect(() => { if (!ambOn) setSounding(false) }, [ambOn])
  // the speaker's Play ambience is the person's own choice: on, it sounds at once
  const playAmbience = (on) => { setAmbOn(on); setSounding(on) }
  useEffect(() => { if (stockChosen) loadStock() }, [stockChosen])
  useEffect(() => { audio.bed('ambience', ambOn && sounding && !ambienceUrl ? bed : null, 2.4) }, [audio, ambOn, sounding, ambienceUrl, bed])
  // a stock bed waits for this page's own tap or key
  useEffect(() => {
    if (!ambOn || ambienceUrl || !bed || sounding) return undefined
    const tap = () => { audio.unlock(); setSounding(true) }
    document.addEventListener('pointerdown', tap, true)
    document.addEventListener('keydown', tap, true)
    return () => { document.removeEventListener('pointerdown', tap, true); document.removeEventListener('keydown', tap, true) }
  }, [audio, ambOn, ambienceUrl, bed, sounding])
  // the DM's own ambience: in on this page's tap or key (at once only when it carries on from the map before), out
  // as the map closes
  const fading = useRef(null)
  useEffect(() => {
    const a = ambRef.current
    if (!a || !ambOn || !ambienceUrl) return undefined
    let off = false
    const start = () => {
      if (off) return
      fading.current = null // a fade-out still running (the same element moving to another map) is cancelled
      if (!a.paused) { rampTo(a, levelOf(audio.prefs), 1800); return }
      a.volume = 0
      a.play().then(() => { if (!off) { rampTo(a, levelOf(audio.prefs), 1800); setAmbErr(false); setSounding(true) } }).catch(() => setAmbErr(true))
    }
    if (soundingRef.current) start()
    document.addEventListener('pointerdown', start, true)
    document.addEventListener('keydown', start, true)
    return () => {
      off = true
      document.removeEventListener('pointerdown', start, true)
      document.removeEventListener('keydown', start, true)
      const token = {}
      fading.current = token
      rampTo(a, 0, 600, () => { if (fading.current === token) a.pause() })
    }
  }, [audio, ambOn, ambienceUrl, mapId])
  // mute and the levels reach the DM's ambience at once
  const ambLevels = (p) => { const a = ambRef.current; if (a && !a.paused) rampTo(a, levelOf(p), 150) }
  // With the DM's cues on: a new pin on this map (the DM revealed it, or the clock moved on) gets a
  // soft cue — not on opening a map, and not while the player is scrubbing, which has its own sounds
  const revealed = useRef({ mapId: null, viewT: null, ids: null })
  useEffect(() => {
    if (!data?.map || !world) return
    const tl = world.timeline
    const at = viewT != null ? viewT : (tl?.current ?? 0)
    const ids = new Set((data.placements || []).filter((p) => p.node?.category !== 'party' && (!tl?.enabled || isPresent(p, at))).map((p) => p.id))
    const prev = revealed.current
    if (prev.ids && prev.mapId === data.map.id && prev.viewT === viewT) {
      if (cuesOn) for (const id of ids) if (!prev.ids.has(id)) { cue('ui.reveal'); break }
    }
    revealed.current = { mapId: data.map.id, viewT, ids }
  }, [data, world, viewT, cuesOn])
  // the era bar: a tick for every step, a bell on crossing into another era, a rush back to now
  const lastEra = useRef(null)
  const eraAt = (t) => (world?.eras || []).find((e) => t >= e.start && t <= e.end)?.name ?? null
  const moveTo = (t) => {
    if (t == null) { if (cuesOn) cue('ui.now'); lastEra.current = null } else {
      const era = eraAt(t)
      if (cuesOn) { if (era !== lastEra.current) cue('ui.era'); else cue('ui.scrub', { throttleMs: 60 }) }
      lastEra.current = era
    }
    setViewT(t)
  }
  const say = (text, kind = 'err') => setFlash({ kind, text })

  // The sheet: one request counter, so a reply that lands after a navigation, a close or a
  // later tap can never reopen an older sheet over the one the player asked for.
  // sheetWait counts the requests still on their way, so the background refresh never takes
  // over a tap the player just made (it would bump the counter and throw the tap's answer away).
  const fetchSheet = useCallback((nodeId, t, onFail) => {
    const seq = ++nodeSeq.current
    sheetWait.current++
    return shareService.getNode(token, nodeId, t)
      .then((d) => { if (seq === nodeSeq.current) setDetail(d) })
      .catch((e) => { if (seq === nodeSeq.current) onFail?.(e) })
      .finally(() => { sheetWait.current-- })
  }, [token])

  // ONE windowed fetch per map: the payload carries everything visible at any revealed
  // moment (lifespans clamped server-side), so scrubbing filters locally with zero
  // round trips. The map is fetched at canon whatever the era bar says — the envelope
  // already covers every allowed moment, so looking at the past never walks a map that
  // did not exist yet.
  const load = useCallback(() => {
    const seq = ++loadSeq.current
    // when the URL already names the map, both requests go out at once — a tap into a
    // building never waits a whole round trip for /world first
    const early = mapId ? shareService.getMap(token, mapId, null).catch((e) => ({ failed: e })) : null
    return shareService.getWorld(token)
      .then((w) => {
        if (seq !== loadSeq.current) return
        setWorld(w); setDead(false)
        // a remembered past moment the world no longer allows (its era hidden, canon pulled
        // back) drops to now — the server already resolves it there silently
        const vt = viewTRef.current
        if (vt != null) {
          const tl = w.timeline
          const ok = tl?.enabled && tl.current != null && vt < tl.current && (w.eras || []).some((e) => vt >= e.start && vt <= e.end)
          if (!ok) { setViewT(null); say("Back to now — that stretch of the past isn't open any more", 'info') }
        }
        const target = mapId || w.rootMapId
        return (early ? early.then((d) => { if (d?.failed) throw d.failed; return d }) : shareService.getMap(token, target, null))
          .then((d) => {
            if (seq !== loadSeq.current) return
            if (String(d?.map?.id) !== String(target)) return // never another map under this URL
            setData(d); setStale(false); setLost(null); setLoadErr(null)
            // an open sheet keeps up with the DM (a reveal, a rewrite); one hidden again closes
            const open = detailRef.current?.node?.id
            if (open && !sheetWait.current) fetchSheet(open, viewTRef.current, (e) => { if (e?.response?.status === 404) { setDetail(null); say('That is no longer on your map', 'info') } })
          })
          .catch((e) => {
            if (seq !== loadSeq.current) return
            if (e?.response?.status === 404) { setLost({ mapId: target }); return } // this place, not the link
            setStale(true); setLoadErr({ target })
          })
      })
      .catch((e) => {
        if (seq !== loadSeq.current) return
        const s = e?.response?.status
        if (s === 404 || s === 410) { setDead(true); return } // the link itself is dead
        setStale(true); setLoadErr({ target: mapId || null })
      })
  }, [token, mapId, fetchSheet])

  useEffect(() => {
    nodeSeq.current++ // a sheet asked for on the previous map never opens on this one
    setDetail(null); setLost(null); setLoadErr(null); setMarking(false); setMarkForm(null); setHelp(false)
    load()
    const next = sheetNext.current
    sheetNext.current = null
    if (next != null) fetchSheet(next, viewTRef.current, () => say("Couldn't load that — tap it again."))
  }, [load])

  // Keep the view current without the player doing anything.
  useEffect(() => {
    const iv = setInterval(() => { if (document.visibilityState === 'visible') load() }, 45000)
    const onVis = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVis) }
  }, [load])

  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => setFlash(null), 4000)
    return () => clearTimeout(t)
  }, [flash])
  useEffect(() => { document.title = world?.name ? `${world.name} — map` : 'Fantasy Map Timeline' }, [world?.name])
  // the current crumb stays in view on phones, where the trail scrolls sideways
  useEffect(() => { document.querySelector('.pview .crumbs .here')?.scrollIntoView?.({ inline: 'end', block: 'nearest' }) }, [data?.map?.id])
  useEffect(() => {
    if (!help) return
    const close = (e) => { if (helpRef.current && !helpRef.current.contains(e.target)) setHelp(false) }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [help])

  const openNode = (nodeId) => fetchSheet(nodeId, viewT, () => say("Couldn't load that — tap it again."))
  // an open sheet keeps up with the era bar — debounced, since live scrubbing streams moments
  useEffect(() => {
    if (!detail?.node?.id) return
    const id = detail.node.id
    // a 404 is no failure: that entry isn't on the player's map at this moment, so its sheet (still
    // the other moment's text) closes; only a real failure keeps the last sheet, and says so
    const timer = setTimeout(() => fetchSheet(id, viewT, (e) => {
      if (e?.response?.status === 404) { setDetail(null); say('That is not on your map at this moment', 'info') }
      else say("Couldn't refresh — showing the last thing we saw.")
    }), 300)
    return () => clearTimeout(timer)
  }, [viewT]) // eslint-disable-line
  const here = (id) => String(id) === String(mapId || world?.rootMapId)
  const goMap = (id) => { if (here(id)) load(); else navigate(`/p/${token}/m/${id}`) } // the URL already open refetches instead of a no-op
  // ⌖ "go there": where it stands now — or, if it only stood somewhere in the revealed past,
  // the era bar moves to that moment (the server says which) and the map follows
  const goTo = (nodeId, go = goMap) =>
    shareService.locateNode(token, nodeId, viewT)
      .then(({ mapId: target, t }) => {
        if (t != null && t !== viewT) {
          setViewT(t)
          say(`Looking back to ${momentLabel(t, world?.eras || [], world?.timeline?.unit)} — that is when it was there`, 'info')
        }
        if (target) go(target, t ?? viewT)
      })
      .catch((e) => say(e?.response?.status === 404 ? 'Not on any map at this moment' : "Couldn't find where that is — try again."))
  // a mention opens its entry: the sheet right here when its pin is on this map, else on the map
  // ⌖ would go to, as that map opens
  const openMention = (nodeId) => {
    if (shownPlacements.some((p) => p.node.id === nodeId)) return openNode(nodeId)
    return goTo(nodeId, (target, t) => {
      if (t !== viewT) setDetail(null) // an open sheet follows the era bar, and would land over this one
      if (here(target)) fetchSheet(nodeId, t, () => say("Couldn't load that — tap it again."))
      else { sheetNext.current = nodeId; navigate(`/p/${token}/m/${target}`) }
    })
  }
  const enter = (node) => { if (node.hasInterior) goMap(node.interiorMapId) }
  // a tap on an outlined region (resolved under the pointer — see Regions.jsx)
  const regionAt = (e) => { const id = regionIdAt(e); return id == null ? null : ((data?.placements || []).find((p) => p.id === id) || null) }
  // a clean tap on the map: a region opens its sheet, empty map closes the open one — a drag never does
  const onRegionTap = (e) => { const p = regionAt(e); if (p) openNode(p.node.id); else setDetail(null) }

  const onMarkClick = (e) => {
    if (!marking || !worldRef.current) return
    setMarkErr('')
    setMarkForm(toPlanePct(e, worldRef.current))
    setMarking(false)
  }
  const submitMarker = async (title, body, category, author) => {
    setMarkBusy(true); setMarkErr('')
    try {
      try { localStorage.setItem('atlas_marker_name', author || '') } catch (err) { /* ignore */ }
      await shareService.addMarker(token, mapId || world.rootMapId, {
        title, body, category, author, x: markForm.x, y: markForm.y,
      })
      setMarkForm(null)
      say('Placed — everyone at the table sees it', 'ok')
      load() // live for everyone; the rest of the table catches it on their next poll
    } catch (err) {
      // the form stays open with the words, and says why it did not land
      const s = err?.response?.status
      setMarkErr(s === 429 ? 'Too many markers from this table for now — try again in a while'
        : (err?.response?.data?.message || "Couldn't place it — check your connection and try again"))
    }
    setMarkBusy(false)
  }

  if (dead) return <DeadLink />
  if (lost) {
    return (
      <div className="atlas pview">
        <div className="deadlink">
          <div style={{ fontSize: '2rem' }}>🌫️</div>
          <h3>This place isn't on your map</h3>
          <p>It may be hidden, not built yet, or gone.{world?.name ? ` Your link to ${world.name} still works.` : ''}</p>
          <button className="btn primary" onClick={() => navigate(`/p/${token}`)}>⬆ Back to the map</button>
        </div>
      </div>
    )
  }
  if (!world || !data) {
    return (
      <div className="atlas pview">
        {loadErr ? (
          <div className="deadlink">
            <div style={{ fontSize: '2rem' }}>📡</div>
            <h3>Couldn't reach the map</h3>
            <p>Check your connection, then try again.</p>
            <button className="btn primary" onClick={() => load()}>Try again</button>
          </div>
        ) : <div className="loading" style={{ gridRow: '1 / 3' }}>Loading…</div>}
      </div>
    )
  }
  const target = mapId || world.rootMapId
  if (loadErr && String(data.map?.id) !== String(target)) {
    // a navigation whose fetch failed: the previous map is never shown under the new URL
    return (
      <div className="atlas pview">
        <div className="deadlink">
          <div style={{ fontSize: '2rem' }}>📡</div>
          <h3>Couldn't open that place</h3>
          <p>Check your connection, then try again.</p>
          <div className="mrow" style={{ justifyContent: 'center' }}>
            <button className="tool" onClick={() => navigate(`/p/${token}/m/${data.map.id}`)}>⬆ Back to {data.map.title}</button>
            <button className="btn primary" onClick={() => load()}>Try again</button>
          </div>
        </div>
      </div>
    )
  }

  const tl = world.timeline
  const map = data.map
  const isList = map?.view === 'list'
  const shownAt = viewT != null ? viewT : (tl?.current ?? 0) // the moment on screen: a scrubbed past moment, else now
  const present = (p) => !tl?.enabled || isPresent(p, shownAt)
  const shownPlacements = (data.placements || []).filter(present)
  const trail = data.spotlight || [] // the DM's lantern: root -> ... -> the node they mean
  const trailIds = new Set(trail.map((t) => t.nodeId))
  // the server's `rank` (latest start, then newest, judged before the starts were snapped)
  // decides between paintings, exactly as the DM's lens does
  const backdropUrl = (tl?.enabled && pickCovering(data.backdrops, shownAt)?.url) || map?.backdropUrl
  const hasParty = (data.placements || []).some((p) => p.node.category === 'party')
  const hasPrints = tl?.enabled && trailSteps(data.placements, shownAt).prints.length > 0

  return (
    <div className="atlas pview">
      <div className="top" role="banner">
        <h1 className="sr-only">{map?.title ? `${map.title} — ${world.name}` : world.name}</h1>
        <span className="brand"><Compass size={18} className="brandrose" /> {world.name}</span>
        <div className="crumbs">
          {(data.breadcrumb || []).map((b, i, arr) => (
            <React.Fragment key={b.mapId}>
              {i > 0 && <span className="sep">▸</span>}
              {i === arr.length - 1
                ? <span className="here">{b.title}</span>
                : <a role="button" tabIndex={0} onClick={() => navigate(`/p/${token}/m/${b.mapId}`)} onKeyDown={keyAct(() => navigate(`/p/${token}/m/${b.mapId}`))}>{b.title}</a>}
            </React.Fragment>
          ))}
        </div>
        {stale && <span className="stalechip" role="status" title="Couldn't refresh — showing the last thing we saw">offline · last update shown</span>}
        {tl?.enabled && (
          <span className="nowchip" title={viewT != null ? 'Viewing the past — ⦿ Now returns to the present' : 'Now — the current moment, set by your DM'}>
            🕓 {viewT != null ? `${momentLabel(viewT, world.eras, tl.unit)} · the past` : momentLabel(tl.current, world.eras, tl.unit)}
          </span>
        )}
        {soundChosen && <SpeakerButton hasAmbience={!!ambienceUrl || !!bed} hasCues={cuesOn} ambience={ambOn} onAmbience={playAmbience} onLevels={ambLevels} trouble={ambErr} />}
        {ambienceUrl && <audio ref={ambRef} loop preload="none" src={ambienceUrl} />}
      </div>

      <div className="main">
        <div className="pcol" role="main">
        {trail.length > 0 && (
          <div className="dmtrail" title="Follow the lit path — your DM points the way">
            <span className="deye">🔦</span><span className="dlabel">Your DM points to:</span>
            {trail.map((s, i) => (
              <React.Fragment key={s.nodeId}>
                {i > 0 && <span className="sep">▸</span>}
                <a className={`${s.mapId === map?.id ? 'here' : ''} ${i === trail.length - 1 ? 'last' : ''}`} role="button" tabIndex={0}
                  title={s.mapId === map?.id ? 'Read about it' : 'Go to that map'}
                  onKeyDown={keyAct(() => { if (s.mapId !== map?.id) navigate(`/p/${token}/m/${s.mapId}`); else openNode(s.nodeId) })}
                  onClick={() => { if (s.mapId !== map?.id) navigate(`/p/${token}/m/${s.mapId}`); else openNode(s.nodeId) }}>{s.title}</a>
              </React.Fragment>
            ))}
          </div>
        )}
        <div className={`stage ${marking ? 'marking' : ''}`}>
          {(data.breadcrumb || []).length > 1 && (
            <button className="tool backbtn" title="Back up one level"
              onClick={() => navigate(`/p/${token}/m/${data.breadcrumb[data.breadcrumb.length - 2].mapId}`)}>
              ⬆ {data.breadcrumb[data.breadcrumb.length - 2].title}
            </button>
          )}
          {!isList ? (
            <MapPlane
              mapKey={mapId || 'root'}
              backdropUrl={backdropUrl}
              worldRef={worldRef}
              onWorldClick={marking ? onMarkClick : onRegionTap}
              onWorldDoubleClick={(e) => { if (marking) return false; const p = regionAt(e); if (!p) return false; enter(p.node); return true }}
              dblZoom={!marking}
            >
              {printsOn && (
                <PartyTrail placements={data.placements} t={shownAt} eras={world.eras} unit={tl?.unit}
                  onStep={(st) => { if (tl?.current == null || st <= tl.current) moveTo(toViewT(st, tl)) }} />
              )}
              <Regions inert={marking} hoverId={hovId} onHover={setHovId} backdropUrl={backdropUrl} onEnter={(it) => enter(it.node)} onSelect={(it) => openNode(it.node.id)}
                items={shownPlacements.filter((p) => p.shape && p.node.category !== 'party').map((p) => ({
                  id: p.id, pts: p.shape, style: styleOf(p), x: p.x, y: p.y, title: p.node.title, node: p.node, hasInterior: p.node.hasInterior, selected: detail?.node?.id === p.node.id,
                  cls: `${detail?.node?.id === p.node.id ? 'sel' : ''} ${trailIds.has(p.node.id) ? 'spot' : ''}`,
                }))}
 />
              {shownPlacements.filter((p) => !p.shape || p.node.category === 'party').map((p) => (
                <div key={p.id}
                  className={pinClass(p, { selected: detail?.node?.id === p.node.id, marker: p.node.player, extra: trailIds.has(p.node.id) ? 'spot' : '' })}
                  style={{ left: `${p.x}%`, top: `${p.y}%`, ...(p.node.category === 'party' ? { '--sc': sessionColor(sessionOf(p.start ?? shownAt, world.eras)?.idx ?? 0, latestSession(world.eras)) } : {}) }}
                  title={p.node.category === 'party' && tl?.enabled ? (() => { const so = sessionOf(p.start ?? shownAt, world.eras); return so ? sessionLabel(so, tl.unit) : undefined })() : undefined}
                  role="button" tabIndex={0} aria-label={`${p.node.title}${p.node.hasInterior ? ' (has an interior)' : ''}`}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openNode(p.node.id) } }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => { e.stopPropagation(); openNode(p.node.id) }}
                  onDoubleClick={(e) => { e.stopPropagation(); enter(p.node) }}>
                  {p.node.player && <span className="psig" title={p.node.author ? `A player's marker, signed “${p.node.author}”` : 'A player marked this'}>✍</span>}
                  <PinBody node={p.node} />
                  {p.node.hasInterior && (
                    <button className="enter" title="Go inside" aria-label="Go inside"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => { e.stopPropagation(); enter(p.node) }}>◎</button>
                  )}
                  {p.node.category === 'party' && tl?.enabled && (() => { const so = sessionOf(p.start ?? shownAt, world.eras); return so ? <span className="stag">{stepTag(so)}</span> : null })()}
                </div>
              ))}
            </MapPlane>
          ) : (
            <div className="listview">
              {shownPlacements.map((p) => (
                <div key={p.id} className={`lsrow ${detail?.node?.id === p.node.id ? 'on' : ''} ${trailIds.has(p.node.id) ? 'spot' : ''}`}
                  role="button" tabIndex={0} aria-label={p.node.title} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openNode(p.node.id) } }}
                  onClick={() => openNode(p.node.id)}
                  onDoubleClick={() => enter(p.node)}>
                  <span className="ic" style={{ background: cat(p.node.category).c }}>{cat(p.node.category).i}</span>
                  <div className="lsbody"><div className="lstitle">{p.node.title}</div></div>
                  {p.node.hasInterior && (
                    <button className="enter" title="Go inside" aria-label="Go inside"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => { e.stopPropagation(); enter(p.node) }}>◎</button>
                  )}
                </div>
              ))}
              {shownPlacements.length === 0 && (
                <div className="empty-map static">
                  <div style={{ fontSize: '2rem' }}>🌫️</div>
                  <div>Nothing known here{tl?.enabled ? ' — yet' : ''}.</div>
                </div>
              )}
            </div>
          )}
          {!isList && shownPlacements.length === 0 && !backdropUrl && (
            <div className="empty-map">
              <div style={{ fontSize: '2rem' }}>🌫️</div>
              <div>Nothing known here{tl?.enabled ? ' — yet' : ''}.</div>
            </div>
          )}
          {!isList && (
            <div className="mapbtns">
              <button className={`tool markbtn ${marking ? 'on' : ''}`}
                title={marking ? 'Tap the map to drop your marker — tap here to cancel' : 'Add your own marker to the map'}
                onClick={() => { setMarking((v) => !v); setDetail(null) }}>
                {marking ? '✕ Cancel' : '✍ Mark the map'}
              </button>
              {hasPrints && (
                <button className={`tool printsbtn${printsOn ? ' shown' : ''}`} aria-pressed={printsOn}
                  title={printsOn ? 'Hide where the party has been' : 'Show where the party has been on this map'}
                  onClick={() => setPrintsOn((v) => !v)}>👣 Footprints</button>
              )}
            </div>
          )}
          {marking && <div className="markhint">Tap the map where you want your marker.</div>}
          <div className="helpwrap" ref={helpRef}>
            <button className="tool round" title="What the map's marks mean" aria-label="What the map's marks mean" aria-expanded={help} onClick={() => setHelp((v) => !v)}>?</button>
            {help && (
              <div className="apop helppop">
                <div><b>Tap a pin</b> or an outlined place to read about it · <b>drag</b> to look around · <b>pinch or scroll</b> to zoom</div>
                <div><b>◎</b> goes inside that place · <b>⬆</b> at the top goes back out</div>
                {hasParty && <div><b>⚑ The party</b> is you · <b>S3·7</b> means session 3, footstep 7 · <b>👣 Footprints</b> shows where you have been — tap a print to look back at that moment</div>}
                {tl?.enabled && <div><b>The bar at the bottom</b> looks back through the parts of the past your DM has opened · <b>⦿ Now</b> returns to the present</div>}
                <div><b>🔦 Gold glow</b> = your DM is pointing the way · <b>✍ dashed green</b> = a marker someone at the table left</div>
                <div><b>✍ Mark the map</b> leaves your own marker — everyone sees it at once</div>
              </div>
            )}
          </div>
        </div>
        {tl?.enabled && (
          <EraScrub tl={tl} eras={world.eras || []} value={viewT} onChange={moveTo} />
        )}
        </div>

        {markForm && (
          <MarkerForm busy={markBusy} err={markErr} onClose={() => setMarkForm(null)} onSubmit={submitMarker} />
        )}

        {detail && (
          <div className="sheet" onClick={(e) => e.stopPropagation()}>
            <button className="sclose" aria-label="Close" onClick={() => setDetail(null)}>✕</button>
            {detail.node.imageUrl && <div className="shero"><img src={detail.node.imageUrl} alt="" /></div>}
            <div className="sinner">
              <div className="shead">
                <span className="ic" style={{ background: cat(detail.node.category).c }}>{cat(detail.node.category).i}</span>
                <h3>{detail.node.title}</h3>
                <span className="scat">{cat(detail.node.category).label}</span>
              </div>
              {detail.node.player && (
                <div className="sby">✍ a player's marker{detail.node.author ? `, signed “${detail.node.author}”` : ''}</div>
              )}
              {detail.node.body && <p className="sbody"><MentionText text={detail.node.body} onGo={(id) => openMention(id)} /></p>}
              {detail.node.voiceUrl && (
                <div className="svoice">
                  <div className="rk">Voice line</div>
                  <AudioClip src={detail.node.voiceUrl} />
                  {detail.node.voiceLine && <span className="sline">“{detail.node.voiceLine}”</span>}
                </div>
              )}
              {detail.node.category === 'party' && tl?.enabled && (() => {
                const { prev, next } = partyNeighbors(data.partyTrail, shownAt)
                const lab = (st) => { const so = sessionOf(st.start ?? shownAt, world.eras); return so ? ` · ${stepTag(so)}` : '' }
                if (!prev && !next) return null
                return (
                  <div className="rtrail">
                    {prev && <a role="button" tabIndex={0} onClick={() => { if (prev.start != null) setViewT(toViewT(prev.start, tl)); goMap(prev.mapId) }} onKeyDown={keyAct(() => { if (prev.start != null) setViewT(toViewT(prev.start, tl)); goMap(prev.mapId) })}>◂ From {prev.mapTitle}{lab(prev)}</a>}
                    {next && <a role="button" tabIndex={0} onClick={() => { if (next.start != null) setViewT(toViewT(next.start, tl)); goMap(next.mapId) }} onKeyDown={keyAct(() => { if (next.start != null) setViewT(toViewT(next.start, tl)); goMap(next.mapId) })}>Then on to {next.mapTitle}{lab(next)} ▸</a>}
                  </div>
                )
              })()}
              {detail.node.hasInterior && (
                <button className="btn primary sgo" onClick={() => enter(detail.node)}>◎ Go inside</button>
              )}
              {detail.links.length > 0 && (
                <>
                  <div className="rk">Threads</div>
                  <div className="links">
                    {detail.links.map((l) => (
                      <div key={`out${l.id}`} className="lrow out">
                        <span className="ic sic" style={{ background: cat(l.otherCategory).c }}>{cat(l.otherCategory).i}</span>
                        <span className="lgo" role="button" tabIndex={0} onClick={() => openNode(l.otherId)} onKeyDown={keyAct(() => openNode(l.otherId))}>
                          {l.otherTitle}{l.label ? ` — ${l.label}` : ''}
                        </span>
                        <button className="tool" onClick={() => goTo(l.otherId)} title="Go there" aria-label="Go there">⌖</button>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {detail.backlinks.length > 0 && (
                <>
                  <div className="rk">Mentioned by</div>
                  <div className="links">
                    {detail.backlinks.map((l) => (
                      <div key={`in${l.id}`} className="lrow in">
                        <span className="ic sic" style={{ background: cat(l.otherCategory).c }}>{cat(l.otherCategory).i}</span>
                        <span className="lgo" role="button" tabIndex={0} onClick={() => openNode(l.otherId)} onKeyDown={keyAct(() => openNode(l.otherId))} title={`“${l.otherTitle}” refers here${l.label ? `: ${l.label}` : ''}`}>
                          <span className="ldir">←</span>{l.otherTitle}{l.label ? ` — ${l.label}` : ''}
                        </span>
                        <button className="tool" onClick={() => goTo(l.otherId)} title="Go there" aria-label="Go there">⌖</button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {flash && <div className={`aflash ${flash.kind}`}>{flash.text}</div>}
      </div>
    </div>
  )
}

// The little form a marker is born from: name it, note it, sign it. Return places it; a
// failure says why and keeps the words; a double-click can never cancel it.
function MarkerForm({ busy, err, onClose, onSubmit }) {
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [category, setCategory] = useState('note')
  const [author, setAuthor] = useState(() => {
    try { return localStorage.getItem('atlas_marker_name') || '' } catch (e) { return '' }
  })
  const openedAt = useRef(Date.now())
  const downOnBack = useRef(false)
  const box = useRef(null)
  useDialog(box, onClose)
  const submit = (e) => {
    e.preventDefault()
    if (busy) return
    if (title.trim()) onSubmit(title.trim(), body.trim(), category, author.trim())
  }
  return (
    <div className="modal-back"
      onPointerDown={(e) => { downOnBack.current = e.target === e.currentTarget }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBack.current && Date.now() - openedAt.current > 400) onClose() }}>
      <form ref={box} className="modal mform" role="dialog" aria-modal="true" aria-label="Mark the map" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="modal-head"><h4>Mark the map</h4><button type="button" onClick={onClose} aria-label="Close" data-close>✕</button></div>
        <input className="nsearch" autoFocus maxLength={80} placeholder="What is here?"
          value={title} onChange={(e) => setTitle(e.target.value)} />
        <div className="mcats">
          {MARKABLE.map((k) => (
            <button key={k} type="button" className={`cdot ${category === k ? 'on' : ''}`} title={CATS[k].label} aria-label={CATS[k].label} aria-pressed={category === k}
              style={{ background: CATS[k].c }} onClick={() => setCategory(k)}>{CATS[k].i}</button>
          ))}
          <span className="mcatname">{cat(category).label}</span>
        </div>
        <textarea className="mnotearea" rows="3" maxLength={500} placeholder="What do you know about it? (optional)"
          value={body} onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(e) } }} />
        <input className="nsearch" maxLength={40} placeholder="Sign your name (optional)"
          value={author} onChange={(e) => setAuthor(e.target.value)} />
        {err && <div className="merr">⚠ {err}</div>}
        <div className="mrow">
          <button type="button" className="tool" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary placebtn" disabled={busy || !title.trim()}>
            {busy ? 'Placing…' : 'Place marker (everyone sees it)'}
          </button>
        </div>
      </form>
    </div>
  )
}

export default PlayerView
