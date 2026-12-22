import { runInNewContext } from "node:vm";

/** Just enough of a DOM to run the dashboard page's script. */
export interface FakeNode {
  tag: string;
  textContent: string;
  children: FakeNode[];
  attributes: Record<string, string>;
  listeners: Record<string, () => void>;
  style: Record<string, string>;
  hidden?: boolean;
  append(...nodes: FakeNode[]): void;
  replaceChildren(...nodes: FakeNode[]): void;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: () => void): void;
}

function fakeNode(tag: string, texts: string[]): FakeNode {
  let text = "";
  const node: FakeNode = {
    tag,
    children: [],
    attributes: {},
    listeners: {},
    style: {},
    get textContent() {
      return text;
    },
    set textContent(value: string) {
      text = String(value);
      texts.push(text);
    },
    append: (...nodes) => {
      node.children.push(...nodes);
    },
    replaceChildren: (...nodes) => {
      node.children = nodes;
    },
    setAttribute: (name, value) => {
      node.attributes[name] = value;
    },
    addEventListener: (type, listener) => {
      node.listeners[type] = listener;
    },
  };
  return node;
}

/** The node and everything below it. */
export const descendants = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap(descendants)];

/** Runs the script of an exported page; returns every text it set and its elements by id. */
export function runPage(html: string) {
  const texts: string[] = [];
  const nodes = new Map<string, FakeNode>();
  const snapshot = /<script id="snapshot" type="application\/json">(.*?)<\/script>/s.exec(html)?.[1];
  const script = /<script>(.*?)<\/script>/s.exec(html)?.[1] ?? "";
  const byId = (id: string): FakeNode => {
    const node = nodes.get(id) ?? fakeNode("div", texts);
    nodes.set(id, node);
    return node;
  };
  byId("snapshot").textContent = snapshot ?? "null";
  texts.length = 0;
  const document = {
    getElementById: byId,
    createElement: (tag: string) => fakeNode(tag, texts),
    createElementNS: (_: string, tag: string) => fakeNode(tag, texts),
    addEventListener: () => {},
  };
  runInNewContext(script, { document });
  return { texts, byId };
}
