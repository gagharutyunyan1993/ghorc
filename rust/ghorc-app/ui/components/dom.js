// Elements are built node by node: text of the service goes into `textContent` only (A16).
/** `el('div', {class: 'x', role: 'row'}, child, 'text')`; `null` children are skipped. */
export function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== null && value !== undefined) node.setAttribute(name, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

export function svg(tag, attributes) {
  // The namespace comes from the empty <svg> of index.html.
  const node = document.createElementNS(document.getElementById('svg-ns').namespaceURI, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

/** Calls `build` only when `data` differs from the last call: the DOM of an unchanged part stays. */
export function keyed(host, build) {
  let shown = null;
  return (data) => {
    const next = JSON.stringify(data);
    if (next === shown) return;
    shown = next;
    const hadFocus = host.contains(document.activeElement) && document.activeElement.tagName === 'BUTTON';
    host.replaceChildren(...build(data).filter(Boolean));
    if (hadFocus) host.querySelector('button')?.focus();
  };
}
