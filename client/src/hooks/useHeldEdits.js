import { useRef, useState } from 'react'
import { heldEdits } from '../utils/heldEdits'

// One set of held edits for as long as the page is open; its callbacks are always the last render's.
export function useHeldEdits(options) {
  const latest = useRef(options)
  latest.current = options
  return useState(() => heldEdits({
    ...options,
    send: (...a) => latest.current.send(...a),
    onSent: (...a) => latest.current.onSent?.(...a),
    onRefused: (...a) => latest.current.onRefused?.(...a),
  }))[0]
}
