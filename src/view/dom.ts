type Child = Node | string | null | undefined | false;
type Attributes = Record<string, string | boolean | ((event: Event) => void) | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  return build(document.createElement(tag), attributes, children);
}

// A Design System element: frontier-stack, frontier-row, frontier-badge and the rest.
export function ds(tag: `frontier-${string}`, attributes: Attributes = {}, ...children: (Child | Child[])[]): HTMLElement {
  return build(document.createElement(tag), attributes, children);
}

function build<E extends HTMLElement>(element: E, attributes: Attributes, children: (Child | Child[])[]): E {
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') element.addEventListener(name.replace(/^on/, '').toLowerCase(), value);
    else if (value === true) element.setAttribute(name, '');
    else element.setAttribute(name, value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    element.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return element;
}

// What a control says in the Surface's info bar: its name, then what it does, in one sentence.
export function info(title: string, description: string): Record<string, string> {
  return { 'data-info-title': title, 'data-info': description };
}
