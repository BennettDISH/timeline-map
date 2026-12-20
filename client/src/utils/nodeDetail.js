// The selected entry's threads and period texts. `nodeId` says whose they are, since they stay up
// until the next entry's arrive.
export const NO_DETAIL = { nodeId: null, out: [], in: [], facts: [] }

// An answer (what the server sent about entry `nodeId`, or null when it did not come) over what is
// shown, while `focusId` is the entry open now. One about another entry came too late: it changes
// nothing. When the open entry's own didn't come, another entry's never stay up as if they were its.
export const withDetail = (shown, focusId, nodeId, d) => {
  if (nodeId !== focusId) return shown
  if (d) return { nodeId: d.node.id, out: d.links, in: d.backlinks, facts: d.facts || [] }
  return shown.nodeId === nodeId ? shown : NO_DETAIL
}
