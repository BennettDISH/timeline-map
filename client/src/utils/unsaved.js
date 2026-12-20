// What the server may not have yet, kind by kind: as one list for the browser to keep while the DM
// signs in again ('atlas_unsaved'), and as the calls a closing page makes.
const KINDS = [
  { kind: 'nodes', key: 'nodeId', path: 'nodes' },
  { kind: 'lives', key: 'placementId', path: 'placements' },
  { kind: 'notes', key: 'mapId', path: 'maps' },
  { kind: 'eras', key: 'eraId', path: 'eras' },
  { kind: 'facts', key: 'factId', path: 'facts' },
]

// held: { nodes, lives, notes, eras, facts }, each one set of heldEdits
export const unsavedItems = (held) => KINDS.flatMap(({ kind, key }) => (held[kind]?.held() || []).map(([id, patch]) => ({ [key]: id, patch })))
export const unsavedUrl = (item) => { const k = KINDS.find(({ key }) => item[key] != null); return `/api/atlas/${k.path}/${item[k.key]}` }

// After signing in again: each kept edit is an edit on its way once more, held and tried again like
// any other, so a connection that is gone at that moment loses nothing. Returns how many there were.
export function putBack(items, held) {
  let n = 0
  for (const it of items || []) {
    const k = KINDS.find(({ key }) => it?.[key] != null)
    if (!k || !held[k.kind] || !it.patch) continue
    held[k.kind].edit(it[k.key], it.patch)
    n += 1
  }
  for (const h of Object.values(held)) h.flush()
  return n
}
