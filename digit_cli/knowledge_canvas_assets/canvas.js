"use strict";

(() => {
const browserMode = document.body.dataset.mode === "browser";
if (document.body.dataset.mode !== "server" && !browserMode) return;

const $ = (id) => document.getElementById(id);
const workspace = document.querySelector(".workspace");
const inspector = $("inspector");
const medium = matchMedia("(min-width: 651px) and (max-width: 1140px)");
const token = document.querySelector("meta[name=digit-canvas-token]")?.content;
const viewport = $("viewport");
const stage = $("stage");
const details = $("details");
const labels = {
  note: "Источник", sentence: "Предложение", fact: "Знание", definition: "Определение", skill: "Навык",
  server: "MCP-сервер", tool: "Инструмент", run: "Запуск", "mcp-run": "Вызов MCP",
  "catalog-group": "Каталог", "catalog-entry": "Справочник", "catalog-section": "Раздел", "catalog-preview": "Справочник",
  "course-evidence": "Полный текст",
  decision: "Шаг решения",
};
const decisionLabels = { input: "Реплика", language: "Языковой разбор", intent: "Намерение",
  context: "Контекст", check: "Проверка", source: "Основание", result: "Результат" };
const outcomes = {
  preview: "Предпросмотр", pending: "Ожидает результата", applied: "Выполнен",
  done: "Выполнен", error: "Ошибка", active: "Действует", candidate: "Предложено",
  superseded: "Заменено", read: "Разобрано", unread: "Не разобрано",
  nominal: "Без утверждения", skipped: "Пропущено", long: "Слишком длинное",
};
const box = { width: 198, height: 70 };
const view = { x: 32, y: 30, scale: 1 };
const positions = new Map();
let graph;
let nodes = new Map();
let edges = [];
let selected = null;
let drag = null;
let catalogEntry = null;
let catalogPage = null;
let fullCatalog = null;
let allExpanded = false;
let textBranch = null;
let openingCatalog = 0;
let activeDecision = null;
$("app").hidden = false;

function restorePositions() {
  try {
    const saved = JSON.parse(localStorage.getItem("digit-canvas:" + graph.layout_id) || "[]");
    for (const [id, point] of saved) {
      if (Number.isFinite(point.x) && Number.isFinite(point.y)) positions.set(id, point);
    }
  } catch { positions.clear(); }
}

function rememberPosition(node) {
  if (node.kind === "decision") return;
  positions.set(node.id, { x: node.x, y: node.y });
  try {
    localStorage.setItem("digit-canvas:" + graph.layout_id, JSON.stringify([...positions]));
  } catch { /* Drawing still works when browser storage is disabled. */ }
}

async function api(path, body) {
  if (browserMode) return window.digitBrowser.request(path, body);
  const headers = { "X-Digit-Canvas": token };
  const options = { headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    options.method = "POST";
    options.body = JSON.stringify(body);
  }
  const response = await fetch("/api/" + path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function element(tag, value = "", className = "") {
  const el = document.createElement(tag);
  el.textContent = value;
  el.className = className;
  return el;
}

const toolId = (server, name) => "tool:" + server + ":" + name;

function build() {
  nodes = new Map();
  edges = [];
  function add(id, kind, title, entry, x, y) {
    const position = positions.get(id) || { x, y };
    nodes.set(id, { id, kind, title, entry, ...position });
  }
  const edge = (from, to) => edges.push({ from, to });
  if (activeDecision) {
    const steps = activeDecision.turn.decision;
    const columns = Math.min(3, Math.max(1, Math.floor((viewport.clientWidth - 36) / 230)));
    for (const [index, step] of steps.entries()) {
      const row = Math.floor(index / columns);
      const column = row % 2 ? columns - 1 - index % columns : index % columns;
      add(`decision:${index}`, "decision", step.title, { ...step, index }, column * 242, row * 104);
      if (index) edge(`decision:${index - 1}`, `decision:${index}`);
    }
    workspace.style.setProperty("--decision-height", `${steps.length * 104 + 56}px`);
    return;
  }
  const facts = new Map();
  let noteY = 0;
  for (const note of graph.notes) {
    const noteId = "note:" + note.id;
    const sentences = note.flang?.sentences || [];
    const related = graph.facts.filter((fact) => fact.note_id === note.id);
    const definitions = (graph.definitions || []).filter((definition) => definition.note_id === note.id);
    add(noteId, "note", note.source, note, 0, noteY);
    sentences.forEach((sentence, i) => {
      const id = noteId + ":" + sentence.number;
      add(id, "sentence", sentence.text, { ...sentence, source: note.source }, 244, noteY + i * 92);
      edge(noteId, id);
    });
    related.forEach((fact, i) => {
      const id = "fact:" + fact.id;
      add(id, "fact", fact.alias + " → " + fact.project, fact, 488, noteY + i * 92);
      edge(noteId, id);
      if (fact.state === "active") facts.set(fact.alias, id);
    });
    definitions.forEach((definition, i) => {
      const id = "definition:" + definition.id;
      add(id, "definition", definition.term, { ...definition, source: note.source }, 488, noteY + (related.length + i) * 92);
      edge(noteId, id);
    });
    noteY += Math.max(1, sentences.length, related.length + definitions.length) * 92 + 25;
  }
  for (const [index, skill] of graph.skills.entries()) {
    const id = "skill:" + skill.id;
    add(id, "skill", skill.phrase, skill, 732, index * 92);
    if (facts.has(skill.alias)) edge(facts.get(skill.alias), id);
    edge(id, "task:add");
  }
  if (graph.skills.length) {
    add("task:add", "tool", graph.task_tool.name, { builtin: true, ...graph.task_tool }, 976, 0);
  }
  for (const [index, run] of graph.runs.entries()) {
    const id = "run:" + run.run_id;
    add(id, "run", "#" + run.run_id + " · " + outcomes[run.status], run, 1220, index * 92);
    edge("skill:" + run.skill_id, id);
  }
  let serverY = Math.max(noteY + 45, 154);
  let runY = serverY;
  for (const server of graph.mcp) {
    const serverId = "server:" + server.id;
    add(serverId, "server", server.name, server, 0, serverY);
    server.catalog.forEach((tool, i) => {
      const id = toolId(server.id, tool.name);
      add(id, "tool", tool.title || tool.name, { ...tool, server }, 244, serverY + i * 92);
      edge(serverId, id);
    });
    for (const run of graph.mcp_runs.filter((item) => item.connection_id === server.id)) {
      const id = "mcp-run:" + run.id;
      add(id, "mcp-run", run.tool + " · " + outcomes[run.outcome], run, 488, runY);
      edge(toolId(server.id, run.tool), id);
      runY += 92;
    }
    serverY += Math.max(1, server.catalog.length) * 92 + 28;
    runY = Math.max(runY, serverY);
  }
  for (const link of graph.mcp_links) {
    edge("note:" + link.note_id, toolId(link.connection_id, link.tool));
  }
  (graph.catalog_groups || []).forEach((group, index) => {
    add(group.node, "catalog-group", group.title, group, index * 244, -110);
  });
  const overview = workspace.dataset.overview === "true";
  let sectionIndex = 0;
  if (overview) {
    for (const group of graph.catalog_groups || []) {
      if (group.sections.length <= 1) continue;
      for (const section of group.sections) {
        const id = group.node + ":section:" + section.title;
        add(id, "catalog-section", section.title, { group: group.group, section: section.title, count: section.count, node: id },
          (sectionIndex % 7) * 244, -220 - Math.floor(sectionIndex / 7) * 96);
        edge(group.node, id);
        sectionIndex += 1;
      }
    }
  }
  if (catalogEntry) {
    const root = nodes.get("catalog:" + catalogEntry.group);
    const onPage = overview && (allExpanded ? fullCatalog?.some((item) => item.node === catalogEntry.node)
      : catalogPage?.items.some((item) => item.node === catalogEntry.node));
    if (root && !onPage) {
      add(catalogEntry.node, "catalog-entry", catalogEntry.title, catalogEntry,
        overview ? 7 * 244 : root.x, overview ? -110 : root.y - 100);
      edge(root.id, catalogEntry.node);
    }
  }
  if (overview && allExpanded && fullCatalog) {
    const rootEdge = (item) => {
      const root = "catalog:" + item.group;
      const section = root + ":section:" + item.section;
      return nodes.has(section) ? section : root;
    };
    const entries = [...fullCatalog].sort((a, b) => a.group.localeCompare(b.group) || a.section.localeCompare(b.section));
    const top = -234 - Math.max(1, Math.ceil(sectionIndex / 7)) * 96;
    const cols = Math.max(7, Math.ceil(Math.sqrt(entries.length * 96 / 244)));
    for (const [index, card] of entries.entries()) {
      const opened = catalogEntry?.node === card.node;
      add(card.node, opened ? "catalog-entry" : "catalog-preview", card.title, opened ? catalogEntry : card,
        (index % cols) * 244, top - Math.floor(index / cols) * 96);
      edge(card.track || rootEdge(card), card.node);
    }
  }
  if (overview && !allExpanded && catalogPage) {
    if (catalogPage.anchorEntry && !nodes.has(catalogPage.anchor)) {
      add(catalogPage.anchor, "catalog-entry", catalogPage.anchorEntry.title, catalogPage.anchorEntry, 6 * 244, -110);
      edge("catalog:" + catalogPage.anchorEntry.group, catalogPage.anchor);
    }
    const top = -234 - Math.max(1, Math.ceil(sectionIndex / 7)) * 96;
    catalogPage.items.forEach((card, index) => {
      const opened = catalogEntry?.node === card.node;
      add(card.node, opened ? "catalog-entry" : "catalog-preview", card.title, opened ? catalogEntry : card,
        (index % 6) * 244, top - Math.floor(index / 6) * 96);
      edge(catalogPage.anchor, card.node);
    });
  }
  if (catalogEntry && nodes.has(catalogEntry.node)) {
    for (const related of catalogEntry.related || []) {
      if (nodes.has(related.node) && related.node !== "catalog:" + catalogEntry.group
          && (!overview || related.node !== catalogPage?.anchor)) edge(catalogEntry.node, related.node);
    }
  }
  if (textBranch && nodes.has(textBranch.node)) {
    const root = nodes.get(textBranch.node);
    const right = Math.max(...[...nodes.values()].map((item) => item.x)) + 244;
    textBranch.text_sections.forEach((section, index) => {
      const id = courseSectionId(textBranch.node, index);
      add(id, "course-evidence", section.title, { ...section, parent: textBranch.node },
        right + (index % 4) * 244, root.y + Math.floor(index / 4) * 96);
      edge(root.id, id);
    });
  }
}

function drawEdges() {
  const list = [];
  for (const { from, to } of edges) {
    const a = nodes.get(from);
    const b = nodes.get(to);
    if (!a || !b) continue;
    const x1 = a.x + box.width;
    const y1 = a.y + box.height / 2;
    const y2 = b.y + box.height / 2;
    const bend = Math.max(30, Math.abs(b.x - x1) / 2);
    const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
    line.dataset.from = from;
    line.dataset.to = to;
    if (a.kind === "decision") {
      line.classList.add("decision-edge");
      line.setAttribute("marker-end", "url(#decision-arrow)");
      if (a.y === b.y) {
        const backwards = b.x < a.x;
        line.setAttribute("d", `M ${backwards ? a.x : x1} ${y1} L ${backwards ? b.x + box.width + 3 : b.x - 3} ${y2}`);
      } else {
        const x = a.x + box.width / 2, nextX = b.x + box.width / 2;
        line.setAttribute("d", `M ${x} ${a.y + box.height} L ${x} ${a.y + box.height + 16} L ${nextX} ${b.y - 3}`);
      }
    } else if (b.y < a.y && a.kind.startsWith("catalog-") && b.kind.startsWith("catalog-")) {
      const start = a.x + box.width / 2;
      const end = b.x + box.width / 2;
      const middle = (a.y + b.y + box.height) / 2;
      line.setAttribute("d", `M ${start} ${a.y} C ${start} ${middle}, ${end} ${middle}, ${end} ${b.y + box.height}`);
    } else {
      line.setAttribute("d", "M " + x1 + " " + y1 + " C " + (x1 + bend) + " " + y1 + ", " + (b.x - bend) + " " + y2 + ", " + b.x + " " + y2);
    }
    if (from === selected || to === selected) line.classList.add("focused");
    list.push(line);
  }
  $("edge-lines").replaceChildren(...list);
}

function moveNode(node) {
  node.button.style.left = node.x + "px";
  node.button.style.top = node.y + "px";
}

function draw() {
  const container = $("nodes");
  container.replaceChildren();
  for (const node of nodes.values()) {
    const button = element("button", "", "node");
    button.type = "button";
    button.dataset.id = node.id;
    button.dataset.kind = node.kind;
    button.setAttribute("aria-pressed", String(node.id === selected));
    let caption = labels[node.kind];
    if (node.kind === "decision") {
      button.dataset.step = node.entry.kind;
      caption = `${node.entry.index + 1} · ${decisionLabels[node.entry.kind]}`;
    }
    if (node.kind === "catalog-group" || node.kind === "catalog-section") caption += " · " + node.entry.count;
    if (node.kind === "sentence") {
      button.dataset.reading = node.entry.status;
      caption = outcomes[node.entry.status] || caption;
    }
    button.append(element("small", caption), element("strong", node.title));
    button.addEventListener("click", (event) => {
      if (event.detail === 0 || !drag?.moved) select(node.id);
    });
    button.addEventListener("keydown", (event) => {
      const direction = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] }[event.key];
      if (!direction || !event.altKey) return;
      event.preventDefault();
      node.x += direction[0];
      node.y += direction[1];
      rememberPosition(node);
      moveNode(node);
      drawEdges();
    });
    node.button = button;
    moveNode(node);
    container.append(button);
  }
  drawEdges();
}

function transform() {
  stage.style.transform = "translate(" + view.x + "px," + view.y + "px) scale(" + view.scale + ")";
  $("zoom-level").textContent = Math.round(view.scale * 100) + "%";
}

function fit() {
  const items = [...nodes.values()];
  if (!items.length) return;
  const left = Math.min(...items.map((node) => node.x));
  const top = Math.min(...items.map((node) => node.y));
  const right = Math.max(...items.map((node) => node.x + box.width));
  const bottom = Math.max(...items.map((node) => node.y + box.height));
  view.scale = Math.min(1, Math.max(.001, Math.min(
    (viewport.clientWidth - 64) / (right - left),
    (viewport.clientHeight - 80) / (bottom - top),
  )));
  view.x = Math.max(25, (viewport.clientWidth - (right - left) * view.scale) / 2) - left * view.scale;
  view.y = 25 - top * view.scale;
  transform();
}

function focusNode(node) {
  view.scale = Math.max(.78, view.scale);
  const drawer = medium.matches && workspace.dataset.selected === "true" ? inspector.offsetWidth + 12 : 0;
  view.x = (Math.max(180, viewport.clientWidth - drawer) - box.width * view.scale) / 2 - node.x * view.scale;
  view.y = (viewport.clientHeight - box.height * view.scale) / 2 - node.y * view.scale;
  transform();
}

function zoom(multiplier, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
  const scale = Math.min(2, Math.max(Math.min(.05, view.scale), view.scale * multiplier));
  const ratio = scale / view.scale;
  view.x = x - (x - view.x) * ratio;
  view.y = y - (y - view.y) * ratio;
  view.scale = scale;
  transform();
}

function jsonView(value) {
  return element("pre", JSON.stringify(value, null, 2));
}

function panelText(text, className = "muted") {
  details.append(element("p", text, className));
}

function feedback(target, message, error = false) {
  target.textContent = message;
  target.dataset.error = String(error);
}

function button(text, fn) {
  const control = element("button", text);
  control.type = "button";
  control.addEventListener("click", fn);
  return control;
}

async function openCatalogEntry(id, errorTarget) {
  if (activeDecision) closeDecision(false);
  const request = ++openingCatalog;
  if (id.startsWith("catalog:")) {
    select(id);
    if (nodes.has(id)) focusNode(nodes.get(id));
    return;
  }
  try {
    const entry = await api("catalog?" + new URLSearchParams({ node: id }));
    if (request !== openingCatalog || !errorTarget.isConnected) return;
    catalogEntry = entry;
    build();
    draw();
    select(id);
    if (nodes.has(id)) focusNode(nodes.get(id));
  } catch (error) {
    if (request === openingCatalog && errorTarget.isConnected) feedback(errorTarget, error.message, true);
  }
}

function renderCatalogGroup(entry) {
  const form = element("form");
  const label = element("label", "Поиск по разделу");
  label.htmlFor = "catalog-query";
  const input = element("input");
  input.id = "catalog-query";
  input.name = "query";
  input.type = "search";
  input.maxLength = 160;
  const submit = element("button", "Найти");
  submit.type = "submit";
  const status = element("p", "", "feedback");
  status.setAttribute("role", "status");
  const list = element("div", "", "sentence-list");
  const pagination = element("div", "", "canvas-actions");
  form.append(label, input, submit, status);
  details.append(form, list, pagination);
  let latest = 0;

  async function loadPage(query, offset = 0) {
    const current = ++latest;
    try {
      const params = { group: entry.group, q: query, offset, section: entry.section || "", track: entry.track || "",
        topic: entry.topic || "" };
      const page = await api("catalog?" + new URLSearchParams(params));
      if (latest !== current || !list.isConnected) return;
      status.textContent = page.total ? `Записи ${page.offset + 1}–${page.offset + page.entries.length} из ${page.total}`
        : "Нет записей по запросу.";
      if (!entry.count && !page.total && !query && entry.group === "courses") {
        status.textContent = "Сначала обнови индекс: digit knowledge sync-courses.";
      }
      list.replaceChildren();
      pagination.replaceChildren();
      for (const item of page.entries) {
        const row = button(item.title, () => openCatalogEntry(item.node, status));
        if (item.category) row.append(element("small", item.category));
        list.append(row);
      }
      if (offset > 0) pagination.append(button("Назад", () => loadPage(query, Math.max(0, offset - page.limit))));
      if (offset + page.limit < page.total) pagination.append(button("Дальше", () => loadPage(query, offset + page.limit)));
      if (workspace.dataset.overview === "true") {
        if (!allExpanded) {
          catalogPage = { anchor: entry.node, items: page.entries, anchorEntry: entry.track ? entry : null };
          build();
          draw();
        }
        const first = nodes.get(page.entries[0]?.node);
        if (first) {
          list.prepend(button("Показать эту страницу на полотне", () => {
            focusNode(first);
            first.button.focus({ preventScroll: true });
          }));
        }
        if (!allExpanded) requestAnimationFrame(fit);
      }
      list.scrollTop = 0;
    } catch (error) {
      if (latest === current && status.isConnected) feedback(status, error.message, true);
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    loadPage(input.value.trim());
  });
  loadPage("");
}

function renderCatalogEntry(entry) {
  panelText(entry.category);
  if (entry.description) panelText(entry.description);
  if (entry.url) {
    const link = element("a", entry.group === "tools" ? "Открыть утилиту" : "Открыть материал", "reply-source");
    link.href = entry.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    details.append(link);
  }
  if (entry.group === "courses" && entry.description) {
    details.append(button("Разобрать фрагмент в графе", () => {
      showTab("text");
      $("source").value = entry.url.slice(0, 160);
      $("note").value = entry.description;
      $("note").focus();
    }));
  }
  if (entry.track_size > 0) {
    details.append(button("Главы трека · " + entry.track_size, () => {
      details.replaceChildren(element("span", "Главы трека", "muted"), element("h3", entry.title));
      renderCatalogGroup({ ...entry, track: entry.node, count: entry.track_size });
    }));
  }
  if (entry.text_sections?.length) {
    details.append(button("Полный текст · разделы на графе", () => {
      textBranch = entry;
      build();
      draw();
      const first = courseSectionId(entry.node, 0);
      select(first);
      focusNode(nodes.get(first));
    }));
  }
  if (entry.topics?.length) {
    const topics = element("details");
    const list = element("div", "", "turn-options");
    for (const topic of entry.topics) list.append(button(topic, () => {
      details.replaceChildren(element("span", "Тег из разметки портала", "muted"), element("h3", topic));
      renderCatalogGroup({ group: "courses", topic, count: 1, node: entry.node });
    }));
    topics.append(element("summary", "Темы материала · разметка портала"), list);
    details.append(topics);
  }
  const errors = element("p", "", "feedback");
  errors.setAttribute("role", "status");
  details.append(errors);
  const related = [{ node: "catalog:" + entry.group, title: "К разделу" }, ...(entry.related || [])];
  for (const item of related) details.append(button(item.title, () => openCatalogEntry(item.node, errors)));
  if (entry.guide) {
    const disclosure = element("details");
    disclosure.append(element("summary", "Инструкция навыка · SKILL.md"), element("pre", entry.guide));
    details.append(disclosure);
  }
}

const courseSectionId = (parent, index) => "course-evidence:" + parent + ":" + index;

function renderCourseSection(entry) {
  const body = element("div", "", "turn-options");
  const status = element("p", "", "feedback");
  status.setAttribute("role", "status");
  details.append(body, status);
  async function show(offset = 0, flang = false) {
    try {
      const page = await api("course-text?" + new URLSearchParams({ node: entry.parent, heading: entry.title, offset,
        flang: flang ? "1" : "0" }));
      if (!body.isConnected) return;
      const original = element("a", "Оригинал на Courses", "reply-source");
      original.href = page.url;
      original.target = "_blank";
      original.rel = "noopener noreferrer";
      body.replaceChildren(original, ...page.passages.map((passage) => element("pre", passage)));
      if (graph.flang_ready && page.passages.length) {
        body.append(button("Разобрать первый фрагмент во Flang", () => show(offset, true)));
      }
      if (page.flang || page.flang_error) {
        const sentences = page.flang?.sentences || [];
        body.append(element("p", page.flang_error || `Flang разобрал ${sentences.filter((s) => s.status === "read").length} из ${sentences.length} предложений.`, "muted"));
        for (const sentence of sentences) {
          const item = element("details");
          item.append(element("summary", (outcomes[sentence.status] || sentence.status) + ": " + sentence.text));
          for (const line of [...(sentence.forms || []), ...(sentence.reasons || [])]) item.append(element("p", line));
          body.append(item);
        }
      }
      if (page.offset) body.append(button("Предыдущие фрагменты", () => show(Math.max(0, page.offset - page.limit))));
      if (page.more) body.append(button("Следующие фрагменты", () => show(page.offset + page.limit)));
    } catch (error) {
      if (status.isConnected) feedback(status, error.message, true);
    }
  }
  show();
}

function reportAction(form, handler) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector("button[type=submit]");
    const status = form.querySelector(".feedback");
    submit.disabled = true;
    feedback(status, "В работе…");
    try {
      await handler(Object.fromEntries(new FormData(form)), status);
    } catch (error) {
      feedback(status, error.message, true);
    } finally {
      submit.disabled = false;
    }
  });
}

function inspectTool(entry) {
  if (entry.builtin) {
    panelText(entry.description);
    details.append(jsonView(entry.inputs));
    panelText("Подтверждение в терминале через " + entry.confirmed_by);
    return;
  }
  panelText(entry.server.name + " · " + entry.name);
  if (entry.description) panelText(entry.description);
  const disclosure = element("details");
  disclosure.append(element("summary", "Схема входных данных"), jsonView(entry.inputSchema));
  details.append(disclosure);

  const linkForm = element("form");
  const noteLabel = element("label", "Связать с заметкой");
  noteLabel.htmlFor = "link-note";
  const noteSelect = element("select");
  noteSelect.id = "link-note";
  noteSelect.name = "note";
  for (const note of graph.notes) {
    const option = element("option", note.source + " (#" + note.id + ")");
    option.value = String(note.id);
    noteSelect.append(option);
  }
  if (noteSelect.options.length) {
    const linkSubmit = element("button", "Добавить связь");
    linkSubmit.type = "submit";
    linkForm.append(noteLabel, noteSelect, linkSubmit, element("p", "", "feedback"));
    details.append(linkForm);
    reportAction(linkForm, async (fields, status) => {
      await api("link", { note: Number(fields.note), connection: entry.server.id, tool: entry.name });
      await load();
      feedback(status, "Связь добавлена.");
    });
  }
  const form = element("form");
  const label = element("label", "Аргументы JSON");
  label.htmlFor = "tool-arguments";
  const input = element("textarea", "{}");
  input.id = "tool-arguments";
  input.name = "arguments";
  input.rows = 3;
  input.required = true;
  const submit = element("button", "Запустить инструмент", "primary");
  submit.type = "submit";
  form.append(label, input, submit, element("p", "", "feedback"));
  details.append(form);
  reportAction(form, async (fields, status) => {
    let args;
    try { args = JSON.parse(fields.arguments); }
    catch { throw new Error("Проверь синтаксис JSON."); }
    if (!window.confirm("Вызвать " + entry.name + " на сервере «" + entry.server.name + "»?")) {
      feedback(status, "Вызов отменён.");
      return;
    }
    const run = await api("call", { connection: entry.server.id, tool: entry.name, arguments: args, confirmed: true });
    await load("mcp-run:" + run.id, true);
  });
}

function select(id) {
  const node = nodes.get(id);
  if (!node) return;
  if (node.kind === "catalog-preview") {
    openCatalogEntry(id, $("graph-feedback"));
    return;
  }
  selected = id;
  workspace.dataset.selected = "true";
  $("close-inspector").hidden = false;
  for (const item of nodes.values()) item.button.setAttribute("aria-pressed", String(item.id === id));
  drawEdges();
  details.replaceChildren(element("span", labels[node.kind], "muted"), element("h3", node.title));
  const entry = node.entry;
  if (node.kind === "decision") {
    details.firstChild.textContent = `${entry.index + 1} из ${activeDecision.turn.decision.length} · ${decisionLabels[entry.kind]}`;
    if (entry.detail) panelText(entry.detail);
    if (entry.kind === "language" && activeDecision.turn.grounding) {
      const list = element("ul", "", "decision-reading");
      for (const token of activeDecision.turn.grounding.tokens) {
        const readings = [...new Set(token.readings.map((item) => `${item.lemma} [${item.pos}${item.case === "*" ? "" : `, ${item.case}`}]`))];
        list.append(element("li", `${token.word} → ${readings.join("; ") || "нет словарного чтения"}`));
      }
      details.append(list);
    }
    if (entry.excerpt) details.append(element("pre", entry.excerpt));
    if (entry.ref?.url.startsWith("https://")) {
      const link = element("a", entry.ref.label, "reply-source");
      link.href = entry.ref.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      details.append(link);
    }
    const nav = element("div", "", "turn-options");
    for (const [delta, title] of [[-1, "Предыдущий шаг"], [1, "Следующий шаг"]]) {
      const next = `decision:${entry.index + delta}`;
      if (nodes.has(next)) nav.append(button(title, () => { select(next); nodes.get(next).button.focus(); }));
    }
    details.append(nav);
    if (matchMedia("(max-width: 650px)").matches) inspector.scrollIntoView({ block: "nearest" });
  } else if (node.kind === "note") {
    details.append(element("pre", entry.body));
    if (!entry.flang) { panelText("Для этой заметки нет разбора flang."); return; }
    const list = element("div", "", "sentence-list");
    for (const sentence of entry.flang.sentences) {
      const sentenceId = id + ":" + sentence.number;
      const item = button(sentence.text, () => { select(sentenceId); focusNode(nodes.get(sentenceId)); });
      item.append(element("small", outcomes[sentence.status] || sentence.status));
      list.append(item);
    }
    details.append(list);
  } else if (node.kind === "sentence") {
    panelText(outcomes[entry.status] || entry.status, entry.status === "read" ? "read" : "unread");
    if (entry.forms?.length) details.append(element("pre", entry.forms.join("\n")));
    for (const reason of entry.reasons || []) panelText(reason);
    panelText("Источник: " + entry.source);
  } else if (node.kind === "fact") {
    panelText(outcomes[entry.state]);
    details.append(element("pre", entry.quote));
    if (entry.state === "candidate") {
      const accept = button("Принять правило", async () => {
        accept.disabled = true;
        try { await api("accept", { fact: entry.id }); await load(id); }
        catch (error) { panelText(error.message, "unread"); accept.disabled = false; }
      });
      details.append(accept);
    }
  } else if (node.kind === "definition") {
    details.append(element("pre", entry.body));
    panelText("Источник: " + entry.source);
  } else if (node.kind === "catalog-group" || node.kind === "catalog-section") {
    renderCatalogGroup(entry);
  } else if (node.kind === "catalog-entry") {
    renderCatalogEntry(entry);
  } else if (node.kind === "course-evidence") {
    renderCourseSection(entry);
  } else if (node.kind === "skill") {
    panelText("Проект: " + entry.alias);
    panelText("Инструмент: " + entry.tool);
  } else if (node.kind === "server") {
    panelText(entry.url);
    panelText("Инструментов: " + entry.catalog.length);
    for (const tool of entry.catalog) {
      details.append(button(tool.title || tool.name, () => {
        const nextId = toolId(entry.id, tool.name);
        select(nextId);
        focusNode(nodes.get(nextId));
      }));
    }
  } else if (node.kind === "tool") {
    inspectTool(entry);
  } else {
    const path = node.kind === "mcp-run" ? "mcp-run/" + entry.id : "trace/" + entry.run_id;
    api(path).then((trace) => {
      if (selected !== id) return;
      if (node.kind === "mcp-run") {
        const reply = trace.response?.content?.filter((item) => item.type === "text").map((item) => item.text);
        if (reply?.length) details.append(element("pre", reply.join("\n")));
        else if (trace.response?.message) panelText(trace.response.message);
        const raw = element("details");
        raw.append(element("summary", "Аргументы и полный ответ"), jsonView(trace));
        details.append(raw);
      } else {
        details.append(jsonView(trace));
      }
    }).catch((error) => { if (selected === id) panelText(error.message, "unread"); });
  }
}

function renderDrawing(drawing) {
  if (!["circle", "square"].includes(drawing?.shape) || typeof drawing.filled !== "boolean") return null;
  const square = drawing.shape === "square";
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 128 128");
  svg.setAttribute("width", "128");
  svg.setAttribute("height", "128");
  svg.setAttribute("role", "img");
  const title = document.createElementNS(namespace, "title");
  title.textContent = square ? "Квадрат" : drawing.filled ? "Круг" : "Окружность";
  const shape = document.createElementNS(namespace, square ? "rect" : "circle");
  const geometry = square ? { x: 16, y: 16, width: 96, height: 96 } : { cx: 64, cy: 64, r: 48 };
  for (const [key, value] of Object.entries({ ...geometry, stroke: "#00858a", "stroke-width": 3,
    fill: drawing.filled ? "#00e5e5" : "none" })) shape.setAttribute(key, value);
  svg.append(title, shape);
  const link = element("a", "Скачать SVG", "reply-source");
  link.download = square ? "digit-square.svg" : drawing.filled ? "digit-circle.svg" : "digit-outline.svg";
  link.href = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
  const preview = element("div");
  preview.append(svg, link);
  return preview;
}

function showDecision(turn, opener) {
  if (!activeDecision) activeDecision = { baseView: { ...view }, baseSelection: selected };
  Object.assign(activeDecision, { turn, opener });
  $("close-inspector").click();
  workspace.dataset.trace = "true";
  $("canvas-title").textContent = "Как Digit решил";
  $("exit-decision").hidden = false;
  $("decision-summary").hidden = false;
  build();
  draw();
  fit();
  nodes.get("decision:0")?.button.focus({ preventScroll: true });
  if (matchMedia("(max-width: 650px)").matches) $("canvas-title").scrollIntoView({ block: "start" });
}

function closeDecision(restoreFocus = true) {
  if (!activeDecision) return;
  const { baseView, baseSelection, opener } = activeDecision;
  activeDecision = null;
  $("close-inspector").click();
  workspace.dataset.trace = "false";
  $("canvas-title").textContent = "Граф знаний";
  $("exit-decision").hidden = true;
  $("decision-summary").hidden = true;
  build();
  draw();
  if (nodes.has(baseSelection)) select(baseSelection);
  Object.assign(view, baseView);
  transform();
  if (restoreFocus && opener?.isConnected) opener.focus();
}

$("exit-decision").addEventListener("click", () => closeDecision());
window.addEventListener("resize", () => { if (activeDecision) { build(); draw(); fit(); } });

function drawDialogue() {
  const history = $("dialogue-history");
  const turns = graph.dialogue || [];
  $("dialogue-empty").hidden = turns.length > 0;
  history.replaceChildren();
  for (const turn of turns) {
    const item = element("article", "", "turn");
    const reply = element("div", "", "digit-reply");
    const brand = element("span", "", "reply-brand");
    const logo = document.createElement("img");
    logo.src = "./digitable-logo.png"; logo.alt = ""; logo.width = logo.height = 15;
    brand.append(logo, document.createTextNode("Digit"));
    reply.append(brand, element("p", turn.reply));
    const drawing = renderDrawing(turn.drawing);
    if (drawing) reply.append(drawing);
    if (turn.understood?.length) {
      const intents = element("ul", "", "turn-intents");
      intents.setAttribute("aria-label", "Digit распознал");
      for (const intent of turn.understood) intents.append(element("li", intent));
      reply.append(intents);
    }
    if (turn.grounding) {
      const trace = element("details");
      const parts = element("ul");
      for (const token of turn.grounding.tokens) {
        const readings = [...new Set(token.readings.map((item) => `${item.lemma} [${item.pos}${item.case === "*" ? "" : `, ${item.case}`}]`))];
        const row = element("li", `${token.word} → ${readings.join("; ") || "нет словарного чтения"}`);
        const edges = new Set(token.readings.flatMap((item) => (item.supports || []).map((support) =>
          `${item.lemma} [${item.case}] ← ${support.head} → ${support.dependent} (${support.role}; дерево ${support.tree})`)));
        if (edges.size) {
          const sources = element("ul");
          for (const edge of edges) sources.append(element("li", edge));
          row.append(sources);
        }
        parts.append(row);
      }
      const status = [turn.grounding.grammar, turn.grounding.detail].filter(Boolean).join(" · ");
      trace.append(element("summary", "Языковой разбор · Flang"), element("p", status), parts);
      reply.append(trace);
    }
    const actions = element("div", "", "turn-options");
    const status = element("p", "", "feedback");
    status.setAttribute("role", "status");
    if (turn.decision?.length) {
      const show = button("Как Digit решил", () => showDecision(turn, show));
      show.classList.add("decision-button");
      actions.append(show);
    }
    if (window.digitCanvasVoice?.speak) {
      actions.append(button("Озвучить", () => window.digitCanvasVoice.speak(turn.reply, (message) => feedback(status, message))));
    }
    if (turn.run_id) {
      actions.append(button("Показать план", () => {
        const id = "run:" + turn.run_id;
        select(id);
        if (nodes.has(id)) focusNode(nodes.get(id));
      }));
    }
    for (const option of turn.options || []) {
      actions.append(button(option.label, () => {
        if (option.catalog) {
          feedback(status, "");
          openCatalogEntry(option.node, status);
          return;
        }
        if (activeDecision) closeDecision(false);
        const node = nodes.get(option.node);
        if (node) { select(node.id); focusNode(node); }
      }));
    }
    if (turn.offer_term) {
      actions.append(button("Добавить определение", () => {
        showTab("definition");
        $("definition-term").value = turn.offer_term[0].toLocaleUpperCase("ru") + turn.offer_term.slice(1);
        $("definition-body").focus();
      }));
    }
    if (actions.childElementCount) reply.append(actions, status);
    for (const reference of [...(turn.source ? [turn.source] : []), ...(turn.links || [])]) {
      if (!reference.url.startsWith("https://")) continue;
      const link = element("a", reference.label, "reply-source");
      link.href = reference.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      reply.append(link);
    }
    item.append(element("p", turn.text, "user-text"), reply);
    history.append(item);
  }
  history.scrollTop = history.scrollHeight;
}

async function load(id = null, focus = false) {
  const initial = graph === undefined;
  graph = await api("graph");
  if (initial) restorePositions();
  $("counts").textContent = "Заметок: " + graph.notes.length + " · MCP: " + graph.mcp.length;
  const counts = Object.fromEntries((graph.catalog_groups || []).map((group) => [group.group, group.count]));
  const corpus = graph.course_corpus?.documents || 0;
  $("graph-summary").textContent = `Понятий: ${graph.definitions.length} · Навыков: ${counts.skills || 0}`
    + ` · Утилит: ${counts.tools || 0} · Курсов и материалов: ${counts.courses || 0} · Полных текстов: ${corpus}.`
    + " Выбери раздел, чтобы раскрыть записи.";
  $("flang-hint").textContent = graph.flang_ready ? "Разбор выполняется локально во flang." : "Для разбора нужен запуск с --flang-module.";
  build();
  draw();
  drawDialogue();
  const empty = !graph.notes.length && !graph.mcp.length && !graph.skills.length && !graph.catalog_groups?.length;
  $("empty").hidden = !empty;
  if (initial) fit();
  if (id && nodes.has(id)) {
    select(id);
    if (focus) focusNode(nodes.get(id));
  }
}

viewport.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  const id = event.target.closest(".node")?.dataset.id;
  const target = id ? nodes.get(id) : view;
  if (!target) return;
  drag = { id, target, handle: id ? target.button : viewport, pointer: event.pointerId,
    startX: event.clientX, startY: event.clientY, x: target.x, y: target.y, moved: false };
  drag.handle.setPointerCapture(event.pointerId);
});
viewport.addEventListener("pointermove", (event) => {
  if (!drag || drag.pointer !== event.pointerId) return;
  const dx = event.clientX - drag.startX;
  const dy = event.clientY - drag.startY;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
  drag.moved = true;
  const scale = drag.id ? view.scale : 1;
  drag.target.x = drag.x + dx / scale;
  drag.target.y = drag.y + dy / scale;
  if (drag.id) {
    moveNode(drag.target);
    drawEdges();
  } else transform();
});
function endDrag(event) {
  if (!drag || drag.pointer !== event.pointerId) return;
  const finished = drag;
  if (finished.id && finished.moved) rememberPosition(finished.target);
  setTimeout(() => { if (drag === finished) drag = null; });
}
viewport.addEventListener("pointerup", endDrag);
viewport.addEventListener("pointercancel", endDrag);
viewport.addEventListener("wheel", (event) => {
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - rect.x, event.clientY - rect.y);
}, { passive: false });
$("zoom-in").addEventListener("click", () => zoom(1.2));
$("zoom-out").addEventListener("click", () => zoom(1 / 1.2));
$("fit").addEventListener("click", fit);
function setOverview(overview) {
  workspace.dataset.overview = String(overview);
  $("graph-overview").setAttribute("aria-pressed", String(overview));
  $("graph-overview").textContent = overview ? "К рабочему виду" : "Весь граф";
  $("graph-summary").hidden = !overview;
  $("expand-all").hidden = !overview;
  if (graph) {
    build();
    draw();
  }
  history.replaceState(null, "", overview ? "#graph" : location.pathname);
  requestAnimationFrame(fit);
}
$("graph-overview").addEventListener("click", () => setOverview(workspace.dataset.overview !== "true"));
$("expand-all").addEventListener("click", async () => {
  const control = $("expand-all");
  const status = $("graph-feedback");
  control.disabled = true;
  try {
    feedback(status, allExpanded ? "" : "Разворачиваю каталог…");
    if (!allExpanded) fullCatalog = (await api("catalog?expand=all")).entries;
    allExpanded = !allExpanded;
    control.textContent = allExpanded ? "Свернуть всё" : "Раскрыть всё";
    control.setAttribute("aria-pressed", String(allExpanded));
    if (!allExpanded) {
      catalogPage = null;
      catalogEntry = null;
      textBranch = null;
      $("close-inspector").click();
    }
    build();
    draw();
    requestAnimationFrame(fit);
    feedback(status, allExpanded ? `Развёрнуто ${fullCatalog.length} записей. Увеличь масштаб или найди запись через раздел.` : "");
  } catch (error) {
    feedback(status, error.message, true);
  } finally { control.disabled = false; }
});
$("close-inspector").addEventListener("click", () => {
  const previous = nodes.get(selected);
  selected = null;
  workspace.dataset.selected = "false";
  $("close-inspector").hidden = true;
  if (previous) previous.button.setAttribute("aria-pressed", "false");
  details.replaceChildren(element("p", "Выбери узел на полотне.", "muted"));
  drawEdges();
});

const panels = { dialogue: "dialogue-panel", text: "text-form", definition: "definition-form", mcp: "mcp-form" };
function showTab(tab) {
  if (tab !== "dialogue") {
    if (activeDecision) closeDecision(false);
    window.digitCanvasVoice?.cancel();
    window.digitLiveVoice?.stop();
  }
  if (workspace.dataset.overview === "true") setOverview(false);
  for (const [name, id] of Object.entries(panels)) {
    $(name + "-tab").setAttribute("aria-pressed", String(name === tab));
    $(id).hidden = name !== tab;
  }
  if (tab === "dialogue") $("dialogue-history").scrollTop = $("dialogue-history").scrollHeight;
}
for (const tab of Object.keys(panels)) $(tab + "-tab").addEventListener("click", () => showTab(tab));
$("add-first").addEventListener("click", () => { showTab("text"); $("note").focus(); });
$("greeting-example").addEventListener("click", () => {
  $("message").value = "Привет, как дела?";
  $("message").focus();
});
$("note-example").addEventListener("click", () => {
  $("note").value = "Все люди смертны. Сократ — человек. Незнакомое слово: зумбрик.";
  $("note").focus();
});
$("message").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !$("dialogue-form").querySelector("button").disabled) {
    event.preventDefault();
    $("dialogue-form").requestSubmit();
  }
});

reportAction($("dialogue-form"), async (fields, status) => {
  const turn = await api("dialogue", { text: fields.text });
  if ($("message").value === fields.text) $("message").value = "";
  const node = turn.run_id ? "run:" + turn.run_id : turn.definition_id ? "definition:" + turn.definition_id : null;
  await load(node, Boolean(node));
  feedback(status, "");
  if (turn.catalog_node) await openCatalogEntry(turn.catalog_node, status);
  if (!$("dialogue-panel").hidden) $("message").focus();
});
window.digitLiveVoice?.connect(async (text) => {
  const turn = await api("dialogue", { text, voice: true });
  if (!["confirm-voice", "voice-fragment"].includes(turn.status)) await load();
  return turn;
});

reportAction($("text-form"), async (fields, status) => {
  const note = await api("remember", { text: fields.text, source: fields.source.trim() || "Заметка с полотна" });
  if (note.status === "dialogue") {
    feedback(status, "");
    await load();
    showTab("dialogue");
    return;
  }
  await load("note:" + note.note_id, true);
  const sentences = note.flang?.sentences || [];
  const read = sentences.filter((sentence) => sentence.status === "read").length;
  feedback(status, "Заметка сохранена. Разобрано предложений: " + read + " из " + sentences.length + ".");
});
reportAction($("definition-form"), async (fields, status) => {
  const saved = await api("define", {
    term: fields.term, definition: fields.definition, source: fields.source.trim() || "Личная заметка",
  });
  await load("definition:" + saved.definition_id, true);
  feedback(status, saved.reply);
});
reportAction($("mcp-form"), async (fields, status) => {
  const server = await api("connect", fields);
  await load("server:" + server.id, true);
  feedback(status, "Подключено инструментов: " + server.catalog.length);
});
load().then(() => {
  if (location.hash === "#graph") setOverview(true);
}).catch((error) => feedback($("dialogue-form").querySelector(".feedback"), error.message, true));
})();
