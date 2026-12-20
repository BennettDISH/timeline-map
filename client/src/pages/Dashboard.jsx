import React, { useState, useEffect, useMemo, useRef, useId } from 'react'
import { plural, entries } from '../utils/format'
import { worldsLine } from '../utils/allowance'
import { Link, useNavigate, useLocation } from 'react-router'
import { errText } from '../services/http'
import Modal from '../components/Modal'
import TopBar, { Compass } from '../components/TopBar'
import worldService from '../services/worldService'
import atlasService from '../services/atlasService'
import '../styles/shell.scss'
import '../styles/dashboard.scss'

// golden-angle hue spread: every world without art gets its own stable tint
const hue = (id) => Math.floor((id * 137.508) % 360)

// A world's face: its root-map backdrop (or newest art), else a tinted plate
// with a watermark rose and the world's initial.
function Cover({ world, big = false }) {
  if (world.coverUrl) {
    return <div className="cover" style={{ backgroundImage: `url(${world.coverUrl})` }} />
  }
  const h = hue(world.id)
  return (
    <div className="cover ph" style={{ background: `linear-gradient(150deg, hsl(${h} 24% 17%), hsl(${(h + 45) % 360} 20% 10%))` }}>
      <Compass size={big ? 130 : 90} className="ph-rose" />
      <span className="ph-initial">{(world.name || '·').trim().charAt(0).toUpperCase()}</span>
    </div>
  )
}

function WorldMeta({ w }) {
  return (
    <div className="wmeta">
      {plural(w.mapCount ?? 0, 'map')} · {entries(w.nodeCount ?? 0)} · {plural(w.imageCount ?? 0, 'image')}
    </div>
  )
}

function WorldBadges({ w }) {
  const tl = w.timeline
  if (!w.shared && !tl?.enabled) return null
  return (
    <div className="wbadges">
      {tl?.enabled && <span className="badge" title="Canon — the moment players see">🕓 {tl.current} {tl.unit}</span>}
      {w.shared && <span className="badge" title="Players can see this world through its share link">🔗 Share link on</span>}
    </div>
  )
}

function Dashboard() {
  const navigate = useNavigate()
  const [worlds, setWorlds] = useState(null) // null while loading
  const [limit, setLimit] = useState(null) // { count, max }: how many worlds this account holds of the most
  const [modal, setModal] = useState(null) // {kind:'create'|'edit'|'delete', world?}
  const [menuId, setMenuId] = useState(null)
  const [flash, setFlash] = useState(null) // {kind:'ok'|'err', text}
  const [busy, setBusy] = useState(false)
  const [templates, setTemplates] = useState([]) // clonable sample worlds
  const [loadError, setLoadError] = useState(null) // the list could not be fetched — never the first-run empty state

  useEffect(() => {
    document.title = 'Your worlds · Fantasy Map Timeline'
    return () => { document.title = 'Fantasy Map Timeline' }
  }, [])

  const load = () => {
    setLoadError(null)
    return worldService.getWorlds()
      .then((r) => { setWorlds(r.worlds || []); setLimit(r.limit || null) })
      .catch((e) => { setWorlds(null); setLoadError(errText(e, "Couldn't load your worlds")) })
  }
  useEffect(() => { load(); atlasService.getTemplates().then(setTemplates).catch(() => {}) }, [])
  // a world that could not be opened sends its reader here with a word about why
  const location = useLocation()
  useEffect(() => {
    const notice = location.state?.notice
    if (notice) { setFlash({ kind: 'info', text: notice }); window.history.replaceState({}, '') }
  }, []) // eslint-disable-line

  // close any open card menu on outside click
  useEffect(() => {
    if (menuId == null) return
    const close = () => setMenuId(null)
    const key = (e) => { if (e.key === 'Escape') setMenuId(null) }
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key) }
  }, [menuId])

  useEffect(() => {
    if (!flash) return
    const t = setTimeout(() => setFlash(null), 3500)
    return () => clearTimeout(t)
  }, [flash])

  // one memory of "where you left off": the last map opened (what "/" resumes too)
  const last = worldService.getLastLocation()
  const stored = last ? { id: Number(last.worldId) } : null
  const featured = useMemo(
    () => (worlds && worlds.length ? worlds.find((w) => w.id === stored?.id) || worlds[0] : null),
    [worlds] // eslint-disable-line
  )
  const rest = useMemo(() => (worlds || []).filter((w) => w.id !== featured?.id), [worlds, featured])
  const held = worldsLine(limit) // the heads-up before the most worlds an account holds

  const open = (w) => navigate(`/w/${w.id}`)

  const createWorld = async (name, description, sampleId) => {
    setBusy(true)
    try {
      let w
      if (sampleId) {
        // begin from the sample: a deep clone the newcomer can safely break
        const r = await atlasService.cloneWorld(sampleId, name, description || '') // theirs, even if empty
        w = { id: r.worldId, name }
      } else {
        const r = await worldService.createWorld({ name, description: description || null })
        w = r.world
      }
      setModal(null)
      open(w) // straight onto the canvas — the Atlas ensures a root map
    } catch (e) {
      setFlash({ kind: 'err', text: errText(e, "Couldn't create the world") })
    } finally { setBusy(false) }
  }

  const saveWorld = async (world, name, description) => {
    setBusy(true)
    try {
      await atlasService.patchWorld(world.id, { name, description })
      setWorlds((ws) => ws.map((w) => (w.id === world.id ? { ...w, name, description } : w)))
      setModal(null)
    } catch (e) {
      setFlash({ kind: 'err', text: errText(e, "Couldn't save the changes") })
    } finally { setBusy(false) }
  }

  const deleteWorld = async (world) => {
    setBusy(true)
    try {
      await worldService.deleteWorld(world.id)
      worldService.clearLastLocation(world.id)
      setWorlds((ws) => ws.filter((w) => w.id !== world.id))
      setLimit((l) => l && { ...l, count: Math.max(0, l.count - 1) })
      setModal(null)
      setFlash({ kind: 'ok', text: `“${world.name}” deleted` })
    } catch (e) {
      setFlash({ kind: 'err', text: errText(e, "Couldn't delete the world") })
    } finally { setBusy(false) }
  }

  const cardMenu = (w) => (
    <div className="cardmenu" onPointerDown={(e) => e.stopPropagation()}>
      <button
        className="dots"
        title="World options"
        aria-haspopup="menu" aria-expanded={menuId === w.id}
        onClick={(e) => { e.stopPropagation(); setMenuId(menuId === w.id ? null : w.id) }}
      >⋯</button>
      {menuId === w.id && (
        <div className="menupop">
          <button onClick={(e) => { e.stopPropagation(); setMenuId(null); setModal({ kind: 'edit', world: w }) }}>Edit details</button>
          <Link to={`/worlds/${w.id}/images`} onClick={(e) => e.stopPropagation()}>Open the Archive</Link>
          <button className="dngr" onClick={(e) => { e.stopPropagation(); setMenuId(null); setModal({ kind: 'delete', world: w }) }}>Delete world…</button>
        </div>
      )}
    </div>
  )

  return (
    <div className="shell dash">
      <TopBar />

      <main className="dashmain">
        {worlds === null && loadError && (
          <div className="voidstate">
            <Compass size={92} className="void-rose" />
            <h2>Couldn't load your worlds</h2>
            <p>{loadError}. They are still there — the list just didn't arrive.</p>
            <button className="sbtn primary" onClick={load}>Try again</button>
          </div>
        )}
        {worlds === null && !loadError && (
          <>
            <div className="skel featured-skel" />
            <div className="wgrid">
              <div className="skel card-skel" /><div className="skel card-skel" /><div className="skel card-skel" />
            </div>
          </>
        )}

        {worlds !== null && worlds.length === 0 && (
          <div className="voidstate">
            <Compass size={92} className="void-rose" />
            <h2>No worlds yet</h2>
            <p>{templates.length ? 'Start from the sample world or create a blank one, then add the places, people and secrets your party will find.' : 'Create a world, then add the places, people and secrets your party will find.'}</p>
            <button className="sbtn primary" onClick={() => setModal({ kind: 'create' })}>Create a world</button>
          </div>
        )}

        {featured && (
          <section
            className="featured"
            role="button"
            tabIndex={0}
            onClick={() => open(featured)}
            onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(featured) } }}
          >
            <Cover world={featured} big />
            <div className="fscrim" />
            <div className="fbody">
              <span className="kicker">{stored?.id === featured.id ? 'Last opened' : 'Last edited'}</span>
              <h2 className="fname">{featured.name}</h2>
              {featured.description && <p className="fdesc">{featured.description}</p>}
              <WorldMeta w={featured} />
              <WorldBadges w={featured} />
              <div className="fcta" onClick={(e) => e.stopPropagation()}>
                <button className="sbtn primary" onClick={() => open(featured)}>Open the Atlas ▸</button>
                <Link className="sbtn" to={`/worlds/${featured.id}/images`}>The Archive</Link>
              </div>
            </div>
            {cardMenu(featured)}
          </section>
        )}

        {worlds !== null && worlds.length > 0 && (
          <section className="shelf">
            <h3 className="kicker rule">{rest.length ? 'All your worlds' : 'New world'}</h3>
            {held && <p className={`dlimit${held.warn ? ' warn' : ''}`} role="status">{held.text}</p>}
            <div className="wgrid">
              {rest.map((w) => (
                <article
                  key={w.id}
                  className="wcard"
                  role="button"
                  tabIndex={0}
                  onClick={() => open(w)}
                  onKeyDown={(e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(w) } }}
                >
                  <Cover world={w} />
                  <div className="wbody">
                    <h4 className="wname">{w.name}</h4>
                    <p className={`wdesc ${w.description ? '' : 'muted'}`}>{w.description || 'No description yet'}</p>
                    <WorldMeta w={w} />
                    <WorldBadges w={w} />
                  </div>
                  {cardMenu(w)}
                </article>
              ))}
              <button className="wcard ghostcard" onClick={() => setModal({ kind: 'create' })}>
                <Compass size={46} className="g-rose" />
                <span className="gtitle">New world</span>
                <span className="gsub">Start with a blank map</span>
              </button>
            </div>
          </section>
        )}
      </main>

      {modal?.kind === 'create' && (
        <CreateModal busy={busy} onClose={() => setModal(null)} onSubmit={createWorld}
          templates={templates} defaultSample={worlds !== null && worlds.length === 0} />
      )}
      {modal?.kind === 'edit' && (
        <EditModal busy={busy} world={modal.world} onClose={() => setModal(null)} onSubmit={saveWorld} />
      )}
      {modal?.kind === 'delete' && (
        <DeleteModal busy={busy} world={modal.world} onClose={() => setModal(null)} onConfirm={deleteWorld} />
      )}

      {flash && <div className={`flash ${flash.kind === 'err' ? 'err' : ''}`} role={flash.kind === 'err' ? 'alert' : 'status'}>{flash.text}</div>}
    </div>
  )
}

function CreateModal({ busy, onClose, onSubmit, templates = [], defaultSample = false }) {
  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')
  const [useSample, setUseSample] = useState(defaultSample && templates.length > 0)
  const id = useId()
  // the sample list may arrive after the dialog opened: the default still holds
  useEffect(() => { if (defaultSample && templates.length) setUseSample(true) }, [defaultSample, templates.length])
  const submit = (e) => {
    e.preventDefault()
    if (name.trim()) onSubmit(name.trim(), desc.trim(), useSample && templates[0] ? templates[0].id : null)
  }
  return (
    <Modal frame="smodal" title="New world" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="fld">
          <label htmlFor={`${id}-name`}>Name</label>
          <input id={`${id}-name`} className="sinput" autoFocus value={name} onChange={(e) => setName(e.target.value)}
            placeholder="The Sunless Reach, Osterra, Vel'Naar…" maxLength={255} />
        </div>
        <div className="fld">
          <label htmlFor={`${id}-desc`}>Description (optional)</label>
          <textarea id={`${id}-desc`} className="stext" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={2000}
            placeholder="What this world is about" />
        </div>
        {templates.length > 0 && (
          <label className="samplerow">
            <input type="checkbox" checked={useSample} onChange={(e) => setUseSample(e.target.checked)} />
            <span><b>Begin from the sample world</b> — a tiny keep that shows every trick. Safe to break.</span>
          </label>
        )}
        <div className="mrow">
          <button type="button" className="sbtn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="sbtn primary" disabled={busy || !name.trim()}>
            {busy ? 'Creating…' : useSample ? 'Create from the sample and open' : 'Create and open'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function EditModal({ busy, world, onClose, onSubmit }) {
  const [name, setName] = useState(world.name)
  const [desc, setDesc] = useState(world.description || '')
  const id = useId()
  const submit = (e) => { e.preventDefault(); if (name.trim()) onSubmit(world, name.trim(), desc.trim() || null) }
  return (
    <Modal frame="smodal" title="Edit world details" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="fld">
          <label htmlFor={`${id}-name`}>Name</label>
          <input id={`${id}-name`} className="sinput" autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={255} />
        </div>
        <div className="fld">
          <label htmlFor={`${id}-desc`}>Description</label>
          <textarea id={`${id}-desc`} className="stext" value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={2000} placeholder="(optional)" />
        </div>
        <div className="mrow">
          <button type="button" className="sbtn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="sbtn primary" disabled={busy || !name.trim()}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </form>
    </Modal>
  )
}

function DeleteModal({ busy, world, onClose, onConfirm }) {
  return (
    <Modal frame="smodal" title={`Delete “${world.name}”?`} onClose={onClose}>
      <p className="mnote">
        This erases the world entirely — {plural(world.mapCount ?? 0, 'map')}, {entries(world.nodeCount ?? 0)} and{' '}
        {plural(world.imageCount ?? 0, 'image')} go with it, and its share link stops working.
      </p>
      <p className="mwarn">There is no way back from this.</p>
      <div className="mrow">
        <button className="sbtn ghost" onClick={onClose}>Keep it</button>
        <button className="sbtn danger" disabled={busy} onClick={() => onConfirm(world)}>
          {busy ? 'Deleting…' : 'Delete the world'}
        </button>
      </div>
    </Modal>
  )
}

export default Dashboard
