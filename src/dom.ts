// Only literal template strings are parsed as HTML. Values are inserted afterward
// as text/DOM nodes or assigned to a restricted set of non-executable attributes.
export function html(strings: TemplateStringsArray, ...values: unknown[]): DocumentFragment {
  const token = (i: number) => `sv-slot-${i}-end`;
  const source = strings.reduce((s, part, i) => s + part + (i < values.length ? token(i) : ""), "");
  const parsed = new DOMParser().parseFromString(source, "text/html");
  const fragment = document.createDocumentFragment();
  const appendValue = (parent: Node, value: unknown) => {
    if (Array.isArray(value)) { value.forEach(v => appendValue(parent, v)); return; }
    parent.appendChild(value instanceof Node ? value : document.createTextNode(value == null ? "" : String(value)));
  };
  const pattern = /sv-slot-(\d+)-end/g;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (!text.includes("sv-slot-")) return;
      const result = document.createDocumentFragment(); let last = 0;
      for (const match of text.matchAll(pattern)) {
        result.append(document.createTextNode(text.slice(last, match.index)));
        appendValue(result, values[Number(match[1])]); last = match.index! + match[0].length;
      }
      result.append(document.createTextNode(text.slice(last))); node.parentNode!.replaceChild(result, node); return;
    }
    if (node instanceof Element) {
      for (const attribute of Array.from(node.attributes)) {
        if (!attribute.value.includes("sv-slot-")) continue;
        if (!/^(class|value|data-[a-z-]+|aria-[a-z-]+|title|placeholder)$/.test(attribute.name)) throw new Error("Unsupported dynamic attribute");
        const value = attribute.value.replace(pattern, (_m, i) => {
          const v = values[Number(i)];
          if (v instanceof Node || (typeof v === "object" && v !== null)) throw new Error("Attribute values must be text");
          return v == null ? "" : String(v);
        });
        node.setAttribute(attribute.name, value);
      }
    }
    Array.from(node.childNodes).forEach(walk);
  };
  Array.from(parsed.body.childNodes).forEach(n => fragment.append(document.importNode(n, true)));
  Array.from(fragment.childNodes).forEach(walk);
  return fragment;
}
