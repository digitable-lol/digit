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

function proofTarget(group, key, title, x, y, width, height) {
  group.setAttribute("data-proof-step", key);
  group.setAttribute("role", "button");
  group.setAttribute("aria-label", title);
  group.setAttribute("aria-pressed", "false");
  group.setAttribute("tabindex", "0");
  group.prepend(svg("rect", { x, y, width, height, rx: 4, fill: "none", "data-proof-highlight": "", "pointer-events": "all" }));
}

function eulerInclusion(parent, left, top, width, from, to, key) {
  const diagram = svg("g", { "data-euler-inclusion": key });
  const cx = left + 52, cy = top + 44;
  diagram.append(svg("rect", { x: left, y: top, width, height: 85, rx: 5, fill: "#071018", stroke: colors.line }));
  if (from === to) {
    diagram.append(svg("circle", { cx, cy, r: 28, fill: "#25446a", stroke: colors.blue }));
    label(diagram, from, cx, cy + 4, { size: 12 });
    label(diagram, "одно множество", left + 93, cy + 4, { anchor: "start", color: colors.muted, size: 11 });
  } else {
    const impossible = from === `U ∖ ${to}` || to === `U ∖ ${from}`;
    if (impossible) {
      label(diagram, "∅", cx, cy + 6, { size: 22, color: colors.orange });
      label(diagram, "левая часть пуста", left + 93, cy + 4, { anchor: "start", color: colors.muted, size: 11 });
    } else {
      const negative = (term) => term.startsWith("U ∖ ");
      const excludedX = left + width - 27;
      const complement = negative(to);
      if (complement) {
        diagram.append(svg("rect", { x: left + 1, y: top + 1, width: width - 2, height: 83, rx: 5, fill: "#172d46" }));
        diagram.append(svg("circle", { cx: excludedX, cy, r: 15, fill: "#071018", stroke: colors.blue }));
        label(diagram, to.slice(4), excludedX, cy + 4, { size: 12, color: colors.blue });
      } else {
        diagram.append(svg("circle", { cx, cy, r: 33, fill: "#172d46", stroke: colors.blue, "data-euler-region": "outer" }));
      }
      diagram.append(svg("circle", { cx, cy: complement ? cy : cy + 9, r: 17, fill: "#285760", stroke: colors.accent, "data-euler-region": "inner" }));
      label(diagram, from, cx, cy + (complement ? 4 : 13), { size: negative(from) ? 9 : 12, color: colors.accent });
      label(diagram, to, complement ? left + width / 2 : cx, complement ? top + 16 : cy - 14, { size: 12, color: colors.blue });
      label(diagram, complement ? "вне исключённого круга" : "внутри внешнего круга", left + 93, cy + 4,
        { anchor: "start", color: colors.muted, size: 11, width: Math.floor((width - 100 - (complement ? 42 : 0)) / 6) });
    }
  }
  label(diagram, "U", left + 8, top + 14, { anchor: "start", size: 11, color: colors.muted });
  proofTarget(diagram, key, `Круги Эйлера: ${from} включено в ${to}`, left + 1, top + 1, width - 2, 83);
  diagram.append(diagram.firstChild);
  parent.append(diagram);
}

function categoryObject(parent, value, x, y) {
  const box = accessibleGroup(`Объект категории: ${value}`, { "data-category-object": value });
  const face = `M ${x} ${y} h 67 v 30 h -67 z`;
  box.append(
    svg("path", { d: `M ${x} ${y} l 5 -5 h 67 l -5 5 z`, fill: "#233b51", stroke: colors.line }),
    svg("path", { d: `M ${x + 67} ${y} l 5 -5 v 30 l -5 5 z`, fill: "#152735", stroke: colors.line }),
    svg("path", { d: face, fill: "#0a1926", stroke: colors.blue }),
  );
  label(box, value, x + 33, y + 20, { size: 13, width: 12 });
  parent.append(box);
}

function proof(parent, certificate, viewportWidth) {
  const captions = { proven: "Доказано", unproven: "Не выведено из посылок", opposite: "Доказано обратное", conflict: "Противоречие" };
  const accent = { proven: colors.accent, unproven: colors.orange, opposite: colors.orange, conflict: colors.violet }[certificate.verdict];
  const chains = [certificate.support, certificate.opposite].filter(Boolean);
  const w = Math.max(300, Math.min(940, viewportWidth - 28));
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

  let left = 8, panelWidth = w - 16;
  function band(kind, title, tint, x, width, paint) {
    left = x;
    panelWidth = width;
    const group = svg("g", { "data-proof-view": kind, role: "group", "aria-label": title });
    const frame = svg("rect", { x, y, width, rx: 8, fill: colors.panel, stroke: colors.line });
    const top = y;
    group.append(frame);
    parent.append(group);
    y = paragraphs(group, title, x + 12, y + 22, width - 24, { color: tint, size: 15 }) + 8;
    paint(group);
    frame.setAttribute("height", y - top - 4);
    y += 14;
  }
  const row = (parent, text, options = {}) => { y = paragraphs(parent, text, left + 12, y, panelWidth - 24, options); };
  const setOperand = (term) => term.startsWith("U ") ? `(${term})` : term;
  function linkedRows(parent, node, key, title, draw) {
    const top = y - 14;
    draw(node);
    proofTarget(node, key, title, left + 7, top, panelWidth - 14, y - top - 17);
    parent.append(node);
  }
  function editMark(parent, premise, top) {
    if (!Number.isInteger(premise.inputIndex) || !certificate.inputs?.[premise.inputIndex]) return;
    const x = left + panelWidth - 24;
    const group = svg("g", { "data-proof-edit": premise.inputIndex, role: "button", tabindex: 0,
      "aria-label": `Править посылку: ${premise.text}` });
    group.append(svg("circle", { cx: x, cy: top + 8, r: 10, fill: "#101c27", stroke: colors.line }));
    label(group, "✎", x, top + 12, { size: 12, color: colors.accent });
    parent.append(group);
  }

  if (!chains.length) row(parent, "Нет проверенной цепочки: включения и композиция не построены.", { color: colors.muted });
  for (const [branch, path] of chains.entries()) {
    if (chains.length > 1) row(parent, `Ветвь ${branch + 1}`, { color: accent });
    const start = name(path.initial.form.split("(")[0]);
    const end = path.arrows.length ? name(path.arrows.at(-1).to) : start;
    const premiseKey = `${branch}:premise`, resultKey = `${branch}:conclusion`;
    const ruleKey = (index) => `${branch}:rule:${index}`;

    const twoColumns = w >= 650;
    const column = twoColumns ? (w - 28) / 2 : w - 16;
    const top = y;
    band("logic", "Кванторы и предикаты", colors.blue, 8, column, (group) => {
      const premise = accessibleGroup(path.initial.text, { "data-proof-node": `${branch}:0` });
      const startY = y;
      linkedRows(group, premise, premiseKey, `Посылка: ${start.predicate}(a)`, (node) => row(node, `${start.predicate}(a) — посылка`));
      editMark(group, path.initial, startY - 13);
      path.arrows.forEach((rule, index) => {
        const formula = `∀x ∈ U (${name(rule.from).predicate}(x) ⇒ ${name(rule.to).predicate}(x))`;
        const node = accessibleGroup(`Правило ${index + 1}: ${rule.text}`, { "data-proof-rule": formula });
        const ruleY = y;
        linkedRows(group, node, ruleKey(index), `Правило ${index + 1}: ${formula}`, (active) => {
          row(active, `R${index + 1}: ${formula}`);
          row(active, `При x := a: ${name(rule.from).predicate}(a) ⇒ ${name(rule.to).predicate}(a)`, { color: colors.muted, size: 12 });
        });
        editMark(group, rule, ruleY - 13);
      });
      const result = accessibleGroup(`${end.predicate}(a)`, { "data-proof-node": `${branch}:conclusion` });
      linkedRows(group, result, resultKey, `Вывод: ${end.predicate}(a)`, (node) => {
        row(node, `∴ ${end.predicate}(a)${path.arrows.length ? " · modus ponens" : " · из посылки"}`, { color: accent });
      });
    });

    const logicEnd = y;
    if (twoColumns) y = top;
    band("sets", "Множества · круги Эйлера", colors.violet, twoColumns ? 20 + column : 8, column, (group) => {
      row(group, "Aᵢ = { x ∈ U | Pᵢ(x) }; ¬Pᵢ задаёт U ∖ Aᵢ.", { size: 12, color: colors.muted });
      const membership = `a ∈ ${setOperand(start.set)}`;
      linkedRows(group, svg("g"), premiseKey, `Посылка: ${membership}`, (node) => row(node, membership));
      path.arrows.forEach(({ from, to }, index) => {
        const inclusion = `${setOperand(name(from).set)} ⊆ ${setOperand(name(to).set)}`;
        linkedRows(group, svg("g"), ruleKey(index), `Включение: ${inclusion}`, (node) => row(node, inclusion));
      });
      const conclusion = `a ∈ ${setOperand(end.set)}`;
      linkedRows(group, svg("g"), resultKey, `Вывод: ${conclusion}`, (node) => row(node, `∴ ${conclusion}`, { color: accent }));
      path.arrows.forEach(({ from, to }, index) => {
        eulerInclusion(group, left + 12, y - 6, panelWidth - 24, name(from).set, name(to).set, ruleKey(index));
        y += 92;
      });
    });
    y = Math.max(logicEnd, y);

    band("category", "Категория включений · объекты и стрелки", colors.accent, 8, w - 16, (group) => {
      row(group, "Тонкая категория (𝒫(U), ⊆): подмножества — объекты, включения — стрелки.", { size: 13, color: colors.muted });
      const objects = ["{a}", start.set, ...path.arrows.map(({ to }) => name(to).set)];
      const perRow = Math.max(2, Math.floor((w - 40) / 103));
      for (let first = 0; first < objects.length - 1; first += perRow - 1) {
        const items = objects.slice(first, first + perRow);
        const cell = Math.min(148, (w - 40) / items.length);
        items.forEach((value, i) => {
          const x = 20 + i * cell;
          categoryObject(group, value, x, y - 10);
          if (i) {
            const arrowIndex = first + i - 1;
            const arrow = svg("g", { "data-proof-inclusion": arrowIndex });
            const left = x - cell + 73;
            line(arrow, left, y + 6, x - 5, y + 6, { stroke: colors.accent, "marker-end": "url(#scene-arrow)" });
            label(arrow, `i${subscript(arrowIndex)}`, x - (cell - 65) / 2, y + 1, { size: 11 });
            proofTarget(arrow, arrowIndex === 0 ? premiseKey : ruleKey(arrowIndex - 1), `Стрелка: ${items[i - 1]} → ${value}`,
              left - 2, y - 13, x - left - 1, 29);
            group.append(arrow);
          }
        });
        y += 43;
      }
      const composition = path.arrows.length === 0 ? "i₀" : path.arrows.length === 1 ? "i₁ ∘ i₀" : `i${subscript(path.arrows.length)} ∘ … ∘ i₀`;
      const compositeArrow = `${composition} : {a} → ${end.set}`;
      linkedRows(group, svg("g", { "data-proof-composition": "" }), resultKey, `Композиция: ${compositeArrow}`, (node) => {
        row(node, compositeArrow, { color: accent });
        if (path.arrows.length) {
          line(node, 20, y - 7, Math.min(290, w - 24), y - 7,
            { stroke: accent, "stroke-dasharray": "4 3", "marker-end": "url(#scene-arrow)" });
          y += 14;
        }
      });
    });
  }
  if (certificate.unread?.length) row(parent, `Не разобрано посылок: ${certificate.unread.length}`, { color: colors.orange, size: 13 });
  return { x: 0, y: 0, w, h: Math.max(y + 8, 108) };
}

export function drawWorkspace(parent, scene, kind, { selected = new Set(), width = 780, slots = {} } = {}) {
  parent.replaceChildren();
  parent.setAttribute("aria-label", "Полотно Digit");
  const marker = svg("marker", { id: "scene-arrow", markerWidth: 7, markerHeight: 7, refX: 6, refY: 3, orient: "auto" });
  marker.append(svg("path", { d: "M 0 0 L 6 3 L 0 6 Z", fill: colors.accent }));
  const defs = svg("defs");
  defs.append(marker);
  parent.append(defs);
  const frames = new Map();
  for (const [type, render] of Object.entries({ proof, sequence, c4 })) {
    const slot = slots[type], model = scene[type];
    if (!slot || !model || type === "c4" && !model.title) continue;
    const group = svg("g", { "data-workspace-artifact": type, role: "group",
      "aria-label": { proof: "Граф доказательства", sequence: "Диаграмма последовательности", c4: "Схема C4" }[type] });
    const frame = render(group, model, width);
    group.setAttribute("transform", `translate(${slot.x - frame.x} ${slot.y - frame.y})`);
    parent.append(group);
    frames.set(type, { x: slot.x, y: slot.y, w: frame.w, h: frame.h });
  }
  const drawingFrame = drawing(parent, scene.drawing, selected);
  if (scene.drawing.objects.length || !frames.size) frames.set("drawing", drawingFrame);
  const x = Math.min(...[...frames.values()].map((box) => box.x));
  const y = Math.min(...[...frames.values()].map((box) => box.y));
  const w = Math.max(...[...frames.values()].map((box) => box.x + box.w)) - x;
  const h = Math.max(...[...frames.values()].map((box) => box.y + box.h)) - y;
  return { x, y, w, h, focus: frames.get(kind) || (kind === "drawing" ? drawingFrame : null) };
}
