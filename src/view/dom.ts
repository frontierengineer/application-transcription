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

// Each panel's icon, as contributions.json draws it on a 24-unit grid; the
// Design System sizes and strokes an svg with no width or height of its own.
export const paths = {
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  decoding: 'M3 17.5a9 9 0 0 1 18 0M12 17.5l4-6',
  history: 'M12 8v4l3 2M3.05 11a9 9 0 1 1 .5 4M3 4v7h7',
} as const;

export function icon(name: keyof typeof paths): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(namespace, 'path');
  shape.setAttribute('d', paths[name]);
  svg.append(shape);
  return svg;
}

// What a control says in the Surface's info bar: its name, then what it does, in one sentence.
export function info(title: string, description: string): Record<string, string> {
  return { 'data-info-title': title, 'data-info': description };
}
