// A change the editor shows at once and saves after. When the save fails, the fields it touched go
// back to what they were, except one that was changed again since.
export const unshown = (row, shown, was) => {
  const back = Object.keys(shown).filter((k) => row[k] === shown[k])
  return back.length ? { ...row, ...Object.fromEntries(back.map((k) => [k, was[k]])) } : row
}
