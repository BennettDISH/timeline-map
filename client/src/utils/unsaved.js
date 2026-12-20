// What the server may not have yet, kind by kind: as one list for the browser to keep while the DM
// signs in again ('atlas_unsaved'), and as the calls a closing page makes.
const KINDS = [
  { kind: 'nodes', key: 'nodeId', path: 'nodes' },
  { kind: 'lives', key: 'placementId', path: 'placements' },
  { kind: 'notes', key: 'mapId', path: 'maps' },
]

// held: { nodes, lives, notes }, each one set of heldEdits
export const unsavedItems = (held) => KINDS.flatMap(({ kind, key }) => (held[kind]?.held() || []).map(([id, patch]) => ({ [key]: id, patch })))
export const unsavedUrl = (item) => { const k = KINDS.find(({ key }) => item[key] != null); return `/api/atlas/${k.path}/${item[k.key]}` }
