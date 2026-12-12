// The keys of the window (merged.md 7). By `code`, so that the layout of the keyboard does not matter.
// Standard keys of Windows are not taken. No DOM.

/** `[action, argument]` of a key press anywhere in the window, or `null`. */
export function shortcut({ code, ctrlKey, altKey, shiftKey, metaKey }) {
  if (metaKey || shiftKey) return null;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(code)?.[1];
  if (ctrlKey) {
    if (altKey) return null;
    if (code === 'KeyW') return ['hide'];
    if (code === 'KeyF') return ['search'];
    return digit >= 1 && digit <= 6 ? ['filter', digit - 1] : null;
  }
  // Not the number pad: Alt with it types a character by its code.
  if (altKey) return code === 'Digit1' ? ['attention'] : null;
  if (code === 'F5') return ['check'];
  if (code === 'Escape') return ['escape'];
  return null;
}

/** What the live region says of the verdict, and when: a minute that passed is not news. */
export function announcement(card) {
  return {
    key: `${card.level} ${card.word} ${card.text.replace(/\d+/g, '')}`,
    text: `${card.word}. ${card.text}`,
    urgent: card.level === 'stall' || card.level === 'dead',
  };
}
