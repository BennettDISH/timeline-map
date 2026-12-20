// This session's undos, newest last: Ctrl+Z takes the newest. One is off the list while it is being
// done. If it didn't get through it goes back where it was, so the next Ctrl+Z tries it again; one
// the server refused (put back already, no room for it) would only be refused again.
export const without = (list, undoId) => list.filter((u) => u.undoId !== undoId)
export const putBackUndo = (list, before, undoId) => {
  const at = before.findIndex((u) => u.undoId === undoId)
  if (at < 0 || list.some((u) => u.undoId === undoId)) return list
  const older = new Set(before.slice(0, at).map((u) => u.undoId))
  const i = list.findLastIndex((u) => older.has(u.undoId)) + 1
  return [...list.slice(0, i), before[at], ...list.slice(i)]
}
