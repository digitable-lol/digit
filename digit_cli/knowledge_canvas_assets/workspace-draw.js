const ns = "http://www.w3.org/2000/svg";
const colors = { text: "#f5f7fa", muted: "#9baab8", panel: "#101c27", line: "#56718a", accent: "#00e5e5", violet: "#c1a8ff", blue: "#86baff", orange: "#ffc184" };

const svg = (tag, attrs = {}, text = "") => {
  const node = document.createElementNS(ns, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  if (text) node.textContent = text;
  return node;
};
const cut = (text, max) => Array.from(text).length <= max ? text : Array.from(text).slice(0, max - 1).join("") + "…";
function label(parent, text, x, y, { size = 14, color = colors.text, width = 24, anchor = "middle" } = {}) {
  const node = svg("text", { x, y, fill: color, "text-anchor": anchor, "font-size": size }, cut(text, width));
  if (node.textContent !== text) node.append(svg("title", {}, text));
  parent.append(node);
}
function accessibleGroup(text, attrs = {}) {
  const group = svg("g", { ...attrs, role: "img", "aria-label": text });
  group.append(svg("title", {}, text));
  return group;
}
function line(parent, x1, y1, x2, y2, attrs = {}) {
  parent.append(svg("line", { x1, y1, x2, y2, stroke: colors.line, "stroke-width": 2, ...attrs }));
}
function bounds(nodes, width, height, padding = 44) {
  if (!nodes.length) return { x: -180, y: -120, w: 360, h: 240 };
  const x = Math.min(...nodes.map((node) => node.x)) - width / 2 - padding;
  const y = Math.min(...nodes.map((node) => node.y)) - height / 2 - padding;
  return { x, y, w: Math.max(...nodes.map((node) => node.x)) + width / 2 + padding - x,
    h: Math.max(...nodes.map((node) => node.y)) + height / 2 + padding - y };
}
function endpoints(from, to, rx, ry) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const t = Math.min(0.5, 1 / Math.max(Math.abs(dx) / rx, Math.abs(dy) / ry, 1));
  return [from.x + dx * t, from.y + dy * t, to.x - dx * t, to.y - dy * t];
}

const radius = (object) => Number.isFinite(object.radius) ? object.radius : 40;

function drawingEnds(from, to) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const param = (object) => (radius(object) + 2.5) / (object.kind === "square" ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy));
  const f = param(from), t = param(to);
  return f + t < 1 ? [from.x + dx * f, from.y + dy * f, to.x - dx * t, to.y - dy * t] : null;
}

function drawing(parent, model, selected) {
  const byId = new Map(model.objects.map((object) => [object.id, object]));
  for (const edge of model.edges) {
    const from = byId.get(edge.from), to = byId.get(edge.to);
    if (!from || !to) continue;
    const group = accessibleGroup(`Связь: ${from.label} — ${to.label}`, { "data-from": from.id, "data-to": to.id });
    const ends = drawingEnds(from, to);
    if (ends) line(group, ...ends, { stroke: colors.accent });
    parent.append(group);
  }
  for (const object of model.objects) {
    const { x, y, kind } = object, r = radius(object);
    const group = accessibleGroup(object.label, { "data-object-id": object.id, "data-shape": kind, "data-x": x, "data-y": y, "data-radius": r,
      "data-selected": String(selected.has(object.id)), tabindex: 0 });
    const fill = kind === "outline" ? "none" : kind === "square" ? "#464270" : "#075d63";
    const style = { fill, stroke: kind === "square" ? colors.violet : colors.accent, "stroke-width": 2.5 };
    group.append(kind === "square" ? svg("rect", { x: x - r, y: y - r, width: 2 * r, height: 2 * r, rx: 1, ...style })
      : svg("circle", { cx: x, cy: y, r, ...style, "pointer-events": "all" }));
    group.append(svg("path", { d: `M ${x - r - 6} ${y - r - 6} h ${2 * r + 12} v ${2 * r + 12} h ${-2 * r - 12} z`,
      fill: "none", stroke: colors.accent, "stroke-dasharray": "4 4", "pointer-events": "none", "data-selection-outline": "",
      visibility: selected.has(object.id) ? "visible" : "hidden" }));
    label(group, object.label, x, y + r + 20);
    parent.append(group);
  }
  const max = Math.max(40, ...model.objects.map(radius));
  return bounds(model.objects, 2 * max + 20, 2 * max + 65);
}

function sequence(parent, model) {
  const { people, edges } = model;
  const w = Math.max(1, people.length) * 195, h = 104 + edges.length * 52;
  const getX = (i) => 97.5 + 195 * i;
  people.forEach((name, i) => {
    const x = getX(i);
    const group = accessibleGroup(`Участник: ${name}`, { "data-participant": name });
    group.append(svg("rect", { x: x - 83, y: 12, width: 166, height: 40, rx: 8, fill: colors.panel, stroke: colors.blue }));
    label(group, name, x, 37);
    line(group, x, 52, x, h, { "stroke-dasharray": "5 6" });
    parent.append(group);
  });
  edges.forEach(({ from, to, label: text }, index) => {
    const x1 = getX(from), x2 = getX(to), y = 93 + index * 52;
    const group = accessibleGroup(`${index + 1}. ${people[from]} → ${people[to]}: ${text}`, { "data-message": index + 1 });
    if (from === to) {
      group.append(svg("path", { d: `M ${x1} ${y} h 44 v 19 h -44`, stroke: colors.accent, fill: "none", "marker-end": "url(#scene-arrow)" }));
    } else line(group, x1, y, x2, y, { stroke: colors.accent, "marker-end": "url(#scene-arrow)" });
    label(group, `${index + 1} · ${text}`, (x1 + x2) / 2, y - 8, { width: Math.min(55, Math.max(17, Math.floor(Math.abs(x1 - x2) / 8))) });
    parent.append(group);
  });
  return { x: -20, y: -12, w: w + 40, h: h + 40 };
}

const typeLabels = { person: "Человек", system: "Система", container: "Контейнер", component: "Компонент" };
function c4(parent, model) {
  const isInside = ({ kind }) => model.level === 2 && kind === "container" || model.level === 3 && kind === "component";
  let inside = 0, outside = 0;
  const points = model.objects.map((node) => {
    const local = isInside(node);
    const n = local ? inside++ : outside++;
    return { ...node, x: (n % 3) * 225, y: model.level === 1 ? Math.floor(n / 3) * 115 : local ? 160 + Math.floor(n / 3) * 115 : -Math.floor(n / 3) * 115 };
  });
  if (model.level > 1 && model.title) {
    const frame = bounds(points.filter(isInside), 168, 68, 26);
    if (!inside) Object.assign(frame, { x: -105, y: 110, w: 660, h: 100 });
    parent.append(svg("rect", { x: frame.x, y: frame.y - 22, width: Math.max(frame.w, 210), height: frame.h + 22,
      rx: 10, fill: "none", stroke: colors.blue, "stroke-dasharray": "6 6" }));
    label(parent, model.title, frame.x + 12, frame.y - 4, { anchor: "start", color: colors.blue, width: 42 });
  }
  for (const { from, to, label: text } of model.edges) {
    const a = points[from], b = points[to];
    if (!a || !b) continue;
    const group = accessibleGroup(`${a.label} → ${b.label}: ${text}`, { "data-relationship": text });
    line(group, ...endpoints(a, b, 86, 35), { stroke: colors.accent, "marker-end": "url(#scene-arrow)" });
    label(group, text, (a.x + b.x) / 2, (a.y + b.y) / 2 - 8, { width: 17, size: 12 });
    parent.append(group);
  }
  for (const node of points) {
    const { x, y, kind } = node;
    const group = accessibleGroup(`${typeLabels[kind]}: ${node.label}`, { "data-element": node.label });
    group.append(svg("rect", { x: x - 84, y: y - 33, width: 168, height: 66, rx: kind === "person" ? 22 : 8,
      fill: colors.panel, stroke: node.scope ? colors.accent : isInside(node) ? colors.blue : colors.muted }));
    label(group, node.label, x, y - 2, { width: 20 });
    label(group, typeLabels[kind], x, y + 18, { color: colors.muted, size: 12 });
    parent.append(group);
  }
  const frame = bounds(points, 170, 72);
  if (model.level > 1 && model.title && !inside) frame.h = Math.max(frame.h, 250 - frame.y);
  return frame;
}

const subscript = (n) => String(n).replace(/\d/g, (digit) => "₀₁₂₃₄₅₆₇₈₉"[digit]);

function paragraphs(parent, text, x, y, width, { size = 14, color = colors.text } = {}) {
  const max = Math.max(12, Math.floor(width / (size * .61)));
  let rest = text;
  while (rest.length) {
    let end = rest.length;
    if (end > max) {
      const gap = rest.lastIndexOf(" ", max);
      end = gap > max / 3 ? gap : max;
    }
    label(parent, rest.slice(0, end), x, y, { size, color, width: end + 2, anchor: "start" });
    rest = rest.slice(end).trimStart();
    y += size + 5;
  }
  return y;
}

function proof(parent, certificate, viewportWidth) {
  const captions = { proven: "Доказано", unproven: "Не выведено из посылок", opposite: "Доказано обратное", conflict: "Противоречие" };
  const accent = { proven: colors.accent, unproven: colors.orange, opposite: colors.orange, conflict: colors.violet }[certificate.verdict];
  const chains = [certificate.support, certificate.opposite].filter(Boolean);
  const w = Math.max(312, Math.min(780, viewportWidth - 32));
  let y = paragraphs(parent, `${captions[certificate.verdict]} · ${certificate.assertion}`, 8, 24, w - 24, { color: accent, size: 16 }) + 8;
  const base = (term) => term.replace(/^не /u, "");
  const terms = new Map();
  const name = (term) => {
    const root = base(term);
    if (!terms.has(root)) terms.set(root, terms.size + 1);
    const index = subscript(terms.get(root));
    return { predicate: `${term === root ? "" : "¬"}P${index}`, set: `${term === root ? "" : "U ∖ "}A${index}` };
  };
  for (const path of chains) {
    name(path.initial.form.split("(")[0]);
    for (const { from, to } of path.arrows) { name(from); name(to); }
  }
  if (chains.length) {
    y = paragraphs(parent, `U — область объектов, a = ${certificate.subject}. ${[...terms].map(([term, i]) => `P${subscript(i)}: ${term}`).join(" · ")}.`,
      8, y, w - 24, { size: 13, color: colors.muted }) + 7;
  }
  if (certificate.verdict === "conflict") y = paragraphs(parent, "Ветви показаны отдельно: у противоречивых посылок нет общей модели.", 8, y, w - 24,
    { size: 13, color: colors.orange }) + 7;

  function band(kind, title, tint, paint) {
    const group = svg("g", { "data-proof-view": kind, role: "group", "aria-label": title });
    const frame = svg("rect", { x: 8, y, width: w - 16, rx: 8, fill: colors.panel, stroke: colors.line });
    const top = y;
    group.append(frame);
    parent.append(group);
    y = paragraphs(group, title, 20, y + 22, w - 40, { color: tint, size: 15 }) + 8;
    paint(group);
    frame.setAttribute("height", y - top - 4);
    y += 14;
  }
  const row = (parent, text, options = {}) => { y = paragraphs(parent, text, 20, y, w - 40, options); };
  const setOperand = (term) => term.startsWith("U ") ? `(${term})` : term;

  if (!chains.length) row(parent, "Нет проверенной цепочки: включения и композиция не построены.", { color: colors.muted });
  for (const [branch, path] of chains.entries()) {
    if (chains.length > 1) row(parent, `Ветвь ${branch + 1}`, { color: accent });
    const start = name(path.initial.form.split("(")[0]);
    const end = path.arrows.length ? name(path.arrows.at(-1).to) : start;

    band("logic", "Кванторы и предикаты", colors.blue, (group) => {
      const premise = accessibleGroup(path.initial.text, { "data-proof-node": `${branch}:0` });
      row(premise, `${start.predicate}(a) — посылка`);
      group.append(premise);
      path.arrows.forEach((rule, index) => {
        const formula = `∀x ∈ U (${name(rule.from).predicate}(x) ⇒ ${name(rule.to).predicate}(x))`;
        const node = accessibleGroup(`Правило ${index + 1}: ${rule.text}`, { "data-proof-rule": formula });
        row(node, `R${index + 1}: ${formula}`);
        row(node, `При x := a: ${name(rule.from).predicate}(a) ⇒ ${name(rule.to).predicate}(a)`, { color: colors.muted, size: 12 });
        group.append(node);
      });
      const result = accessibleGroup(`${end.predicate}(a)`, { "data-proof-node": `${branch}:conclusion` });
      row(result, `∴ ${end.predicate}(a)${path.arrows.length ? " · modus ponens" : " · из посылки"}`, { color: accent });
      group.append(result);
    });

    band("sets", "Теория множеств", colors.violet, (group) => {
      row(group, "Aᵢ = { x ∈ U | Pᵢ(x) }; ¬Pᵢ задаёт U ∖ Aᵢ.", { size: 13, color: colors.muted });
      row(group, `a ∈ ${setOperand(start.set)}`);
      for (const { from, to } of path.arrows) row(group, `${setOperand(name(from).set)} ⊆ ${setOperand(name(to).set)}`);
      row(group, `∴ a ∈ ${setOperand(end.set)}`, { color: accent });
    });

    band("category", "Категория включений", colors.accent, (group) => {
      row(group, "Тонкая категория (𝒫(U), ⊆): подмножества — объекты, включения — стрелки.", { size: 13, color: colors.muted });
      const objects = ["{a}", start.set, ...path.arrows.map(({ to }) => name(to).set)];
      const perRow = Math.max(2, Math.floor((w - 40) / 103));
      for (let first = 0; first < objects.length - 1; first += perRow - 1) {
        const items = objects.slice(first, first + perRow);
        const cell = Math.min(148, (w - 40) / items.length);
        items.forEach((value, i) => {
          const x = 20 + i * cell;
          group.append(svg("rect", { x, y: y - 10, width: 67, height: 32, rx: 5, fill: "#071018", stroke: colors.line }));
          label(group, value, x + 33, y + 10, { size: 13, width: 12 });
          if (i) {
            const arrow = accessibleGroup(`${items[i - 1]} → ${value}`, { "data-proof-inclusion": `${first + i - 1}` });
            line(arrow, x - cell + 68, y + 6, x - 5, y + 6, { stroke: colors.accent, "marker-end": "url(#scene-arrow)" });
            label(arrow, `i${subscript(first + i - 1)}`, x - (cell - 65) / 2, y + 1, { size: 11 });
            group.append(arrow);
          }
        });
        y += 43;
      }
      const composition = path.arrows.length === 0 ? "i₀" : path.arrows.length === 1 ? "i₁ ∘ i₀" : `i${subscript(path.arrows.length)} ∘ … ∘ i₀`;
      row(group, `${composition} : {a} → ${end.set}`, { color: accent });
    });
  }
  if (certificate.unread?.length) row(parent, `Не разобрано посылок: ${certificate.unread.length}`, { color: colors.orange, size: 13 });
  return { x: 0, y: 0, w, h: Math.max(y + 8, 108) };
}

export function drawWorkspace(parent, scene, kind, { selected = new Set(), width = 780 } = {}) {
  parent.replaceChildren();
  const title = { drawing: "Рисунок", sequence: "Диаграмма последовательности", c4: "Схема C4", proof: "Граф доказательства" }[kind];
  parent.setAttribute("aria-label", title);
  const marker = svg("marker", { id: "scene-arrow", markerWidth: 7, markerHeight: 7, refX: 6, refY: 3, orient: "auto" });
  marker.append(svg("path", { d: "M 0 0 L 6 3 L 0 6 Z", fill: colors.accent }));
  const defs = svg("defs");
  defs.append(marker);
  parent.append(defs);
  if (kind === "drawing") return drawing(parent, scene.drawing, selected);
  if (kind === "sequence" && scene.sequence) return sequence(parent, scene.sequence);
  if (kind === "c4" && scene.c4) return c4(parent, scene.c4);
  if (kind === "proof" && scene.proof) return proof(parent, scene.proof, width);
  return { x: -180, y: -120, w: 360, h: 240 };
}
