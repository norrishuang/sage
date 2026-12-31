// The part of the browser DOM the Workbench pages use. Text stays in text nodes, as in a browser,
// so markup in data can only ever show up as text.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export class Text {
  constructor(value) { this.value = String(value); }
  get textContent() { return this.value; }
  remove() { this.parent?.childNodes.splice(this.parent.childNodes.indexOf(this), 1); }
}

export class Element {
  constructor(tag) {
    Object.assign(this, { tag, attributes: {}, childNodes: [], listeners: {}, hidden: false, disabled: false, value: '', checked: false });
  }
  get childElementCount() { return this.childNodes.filter(node => node instanceof Element).length; }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (['hidden', 'checked', 'open', 'disabled'].includes(name)) this[name] = true;
    if (name === 'value') this.value = String(value);
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  removeEventListener() {}
  append(...nodes) {
    for (const node of nodes) {
      const child = node instanceof Element || node instanceof Text ? node : new Text(node);
      child.parent?.childNodes.splice(child.parent.childNodes.indexOf(child), 1);
      child.parent = this;
      this.childNodes.push(child);
    }
  }
  prepend(...nodes) { this.replaceChildren(...nodes, ...this.childNodes); }
  replaceChildren(...nodes) {
    for (const node of this.childNodes) node.parent = undefined;
    this.childNodes = [];
    this.append(...nodes);
  }
  replaceWith(node) {
    node.parent = this.parent;
    this.parent.childNodes[this.parent.childNodes.indexOf(this)] = node;
  }
  remove() { this.parent?.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = undefined; }
  get isConnected() { return true; }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(...(value === '' ? [] : [value])); }
  all(match) {
    const test = typeof match === 'string' ? node => node.tag === match : match;
    return this.childNodes.filter(node => node instanceof Element).flatMap(node => [...(test(node) ? [node] : []), ...node.all(test)]);
  }
  querySelector(selector) { return this.all(node => selector.split(', ').includes(node.tag))[0] ?? null; }
  focus() {}
  scrollIntoView() { this.scrolled = true; }
  fire(name, event = {}) { return this.listeners[name]?.({ preventDefault() {}, target: this, ...event }); }
}

export function installDocument(extra = {}) {
  globalThis.document = {
    createElement: tag => new Element(tag),
    createElementNS: (namespaceURI, tag) => Object.assign(new Element(tag), { namespaceURI }),
    createTextNode: value => new Text(value),
    addEventListener() {},
    ...extra
  };
}

const shown = node => !node || (!node.hidden && shown(node.parent));
export const action = (page, name) => page.all(node => node.attributes['data-action'] === name && shown(node));
export const named = (page, name) => page.all(node => node.attributes.name === name);
export const click = node => node.fire('click');

export async function until(check, message = 'The page did not reach the expected state') {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(message);
}
