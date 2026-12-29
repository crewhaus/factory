/**
 * One panel beside the page at a time: the inspector or the assistant. Opening one closes
 * the other first, which puts focus back where that one was opened from, so what opens next
 * knows where to return it. No DOM; nothing runs at import.
 */

let held = null;

/**
 * Take the place beside the page for `name`; whatever holds it under another name is
 * closed. Returns what gives the place up again.
 */
export function takeSide(name, close) {
  if (held !== null && held.name !== name) {
    const other = held;
    held = null;
    other.close();
  }
  const mine = { name, close };
  held = mine;
  return () => {
    if (held === mine) held = null;
  };
}
