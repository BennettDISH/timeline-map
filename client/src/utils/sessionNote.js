// The columns of an era's two notes, as the API spells them and as the world holds them.
export const COL = { prep: 'prep_note', recap: 'recap_note' }
export const FIELD = { prep: 'prepNote', recap: 'recapNote' }

// The eras with a note just saved already in them. The box reloads whenever the stored text is not
// the one it holds, so until the world was read again after a save it went back to the older text
// for a moment, and the caret to the start: what was typed next landed at the front of the note.
export const withNotes = (eras, id, patch) => (eras || []).map((e) => {
  if (e.id !== id) return e
  const next = { ...e }
  for (const t of Object.keys(COL)) if (COL[t] in patch) next[FIELD[t]] = patch[COL[t]]
  return next
})
