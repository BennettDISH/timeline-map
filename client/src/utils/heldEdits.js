// a refused save (400/409: the server said what was wrong) is not retried; a blip is. A session that
// ended (401), a slow answer (408) and too many calls at once (429) say nothing about the edit
export const refused = (e) => { const s = e?.response?.status; return s >= 400 && s < 500 && ![401, 408, 429].includes(s) }

// Edits on their way to the server, one patch per thing (an entry, a pin's lifespan, a map's notes). What is
// typed goes out after a pause, one request at a time for each thing, so an older one never lands
// on a newer, and it is kept until the server has it: a save that didn't get through is tried again
// under anything typed since, whatever else is edited meanwhile. Only a save the server refuses for
// what it is gets dropped, and onRefused brings the stored value back.
//   send(id, patch, retried) → a promise
//   together: fields that only make sense as a pair (a start and an end) are tried again together
export function heldEdits({ send, onSent = () => {}, onRefused = () => {}, together = false, pause = 500, again = 5000 }) {
  const typed = new Map(), failed = new Map(), sending = new Map() // id → patch
  const turns = new Map() // id → the request under way
  let pauseTimer = null, againTimer = null

  const keep = (id, patch) => { // under anything typed since
    const newer = typed.get(id) || {}
    const left = Object.entries(patch).filter(([k]) => !(k in newer))
    if (left.length) failed.set(id, { ...failed.get(id), ...Object.fromEntries(left) })
    clearTimeout(againTimer)
    againTimer = setTimeout(() => { for (const f of [...failed.keys()]) push(f, failed, true) }, again)
  }
  const put = async (id, patch, retried) => {
    sending.set(id, patch)
    let answer, err = null
    try { answer = await send(id, patch, retried) } catch (e) { err = e || new Error('not sent') }
    sending.delete(id); turns.delete(id)
    if (!err) { onSent(id, patch, answer); return true }
    if (refused(err)) onRefused(id, patch, err); else keep(id, patch)
    return false
  }
  const push = (id, from, retried = false) => {
    const before = turns.get(id)
    if (before) return before.then(() => push(id, from, retried))
    if (!from.has(id)) return Promise.resolve(true)
    let patch = from.get(id)
    from.delete(id)
    if (together && from === typed && failed.has(id)) { patch = { ...failed.get(id), ...patch }; failed.delete(id) }
    const turn = put(id, patch, retried)
    turns.set(id, turn)
    return turn
  }

  // everything typed goes now; resolves once it is answered, true when the server took it all
  const flush = () => {
    clearTimeout(pauseTimer)
    return Promise.all([...new Set([...typed.keys(), ...turns.keys()])].map((id) => push(id, typed))).then((r) => r.every(Boolean))
  }
  // hold: not sent until the next edit of it (or a flush): the DM is mid-way through
  const edit = (id, patch, hold = false) => {
    const f = failed.get(id) // a newer edit of a field beats its older value
    if (f) { for (const k of Object.keys(patch)) delete f[k]; if (!Object.keys(f).length) failed.delete(id) }
    for (const other of [...typed.keys()]) if (other !== id) push(other, typed) // on to something else: the last one goes now
    typed.set(id, { ...typed.get(id), ...patch })
    clearTimeout(pauseTimer)
    if (!hold) pauseTimer = setTimeout(flush, pause)
  }
  // what the server may not have yet, newest value of each field: one thing's, or everything's
  const of = (id) => (sending.has(id) || failed.has(id) || typed.has(id) ? { ...sending.get(id), ...failed.get(id), ...typed.get(id) } : null)
  const held = () => [...new Set([...sending.keys(), ...failed.keys(), ...typed.keys()])].map((id) => [id, of(id)])
  return { edit, flush, of, held, busy: () => held().length > 0, stuck: () => failed.size > 0 }
}
