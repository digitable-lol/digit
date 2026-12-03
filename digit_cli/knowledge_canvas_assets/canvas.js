"use strict";

(() => {
const browserMode = document.body.dataset.mode === "browser";
if (document.body.dataset.mode !== "server" && !browserMode) return;

const $ = (id) => document.getElementById(id);
const workspace = document.querySelector(".workspace");
const inspector = $("inspector");
const token = document.querySelector("meta[name=digit-canvas-token]")?.content;
const viewport = $("viewport");
const stage = $("stage");
const details = $("details");
const labels = {
  note: "Источник", sentence: "Предложение", fact: "Знание", definition: "Определение", skill: "Навык",
  server: "MCP-сервер", tool: "Инструмент", run: "Запуск", "mcp-run": "Вызов MCP",
  "catalog-group": "Каталог", "catalog-entry": "Справочник", "catalog-section": "Раздел", "catalog-preview": "Справочник",
  "course-evidence": "Полный текст",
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
let activeRun = null;
let pendingTap = null;
const revision = document.body.dataset.canvasBuild || "";
const assetVersion = revision ? `?v=${revision}` : "";
const sceneModule = import(`./workspace-scene.js${assetVersion}`);
const sceneRenderer = import(`./workspace-draw.js${assetVersion}`);
const documentModule = () => import(`./workspace-file.js${assetVersion}`);
const sceneSvg = $("scene-graphic");
const composer = $("point-composer");
const toolMenu = $("tool-menu");
const figureSelection = new Set();
let proofStep = null, proofRunForSelection = null, undoPending = false;
let proofEdit = null, pendingChoice = null, workspaceId = null;
let entryAnchor = null;
const boards = {
  drawing: ["Холст", "Кликни в любом месте", "Нарисуй фигуру, задай вопрос или напиши посылки и вывод."],
  proof: ["Граф доказательства", "Проверь вывод", "Все люди смертны. Сократ — человек. Следовательно, Сократ смертен."],
  sequence: ["Sequence", "Опиши взаимодействие", "Начни с «Нарисуй sequence». Digit спросит участников и порядок сообщений."],
  c4: ["Схема C4", "Опиши архитектуру", "Напиши «Нарисуй C4». Digit спросит уровень, границу и связи."],
};
let scene, board = "drawing", sceneBounds, camera, drawBoard, placeArtifacts, proofOverride;
$("app").hidden = false;

const workspaceKey = () => "digit-open-document:" + graph.layout_id;
function storedWorkspace() {
  try {
    const stored = localStorage.getItem(workspaceKey());
    if (/^[a-f0-9-]{36}$/u.test(stored || "")) return graph.layout_id + ":doc:" + stored;
  } catch { /* Documents still work with browser storage disabled. */ }
  return null;
}

function documentNotes() {
  if (workspaceId) return scene.documentNotes || [];
  const definitions = new Map((graph?.definitions || []).map((note) => [note.note_id, note.term]));
  return (graph?.notes || []).map(({ id, term, body, source }) => ({ body, source, term: term || definitions.get(id) }));
}

function restorePositions() {
  try {
    const saved = JSON.parse(localStorage.getItem("digit-canvas:" + graph.layout_id) || "[]");
    for (const [id, point] of saved) {
      if (Number.isFinite(point.x) && Number.isFinite(point.y)) positions.set(id, point);
    }
  } catch { positions.clear(); }
}

function rememberPosition(node) {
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
    if (b.y < a.y && a.kind.startsWith("catalog-") && b.kind.startsWith("catalog-")) {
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
  view.x = (viewport.clientWidth - box.width * view.scale) / 2 - node.x * view.scale;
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
  if (activeRun) showKnowledge();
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
  if (!inspector.open) inspector.show();
  for (const item of nodes.values()) item.button.setAttribute("aria-pressed", String(item.id === id));
  drawEdges();
  details.replaceChildren(element("span", labels[node.kind], "muted"), element("h3", node.title));
  const entry = node.entry;
  if (node.kind === "note") {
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

function referenceLink(reference) {
  if (!reference?.url?.startsWith("https://")) return null;
  const link = element("a", reference.label, "reply-source");
  link.href = reference.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function languageReadings(grounding) {
  const list = element("ul", "", "decision-reading");
  for (const token of grounding?.tokens || []) {
    const readings = [...new Set(token.readings.map((item) => `${item.lemma} [${item.pos}${item.case === "*" ? "" : `, ${item.case}`}]`))];
    const row = element("li", `${token.word} → ${readings.join("; ") || "нет словарного чтения"}`);
    const support = new Set(token.readings.flatMap((item) => (item.supports || []).map((edge) =>
      `${item.lemma} [${item.case}] ← ${edge.head} → ${edge.dependent} (${edge.role}; дерево ${edge.tree})`)));
    if (support.size) {
      const links = element("ul");
      for (const relation of support) links.append(element("li", relation));
      row.append(links);
    }
    list.append(row);
  }
  return list;
}

function renderRun(turn) {
  const flow = element("article", "", "run-flow");
  flow.dataset.runId = turn.id;
  const analysis = element("details", "", "flow-analysis");
  const summary = element("summary", "Как Digit решил");
  const snippet = Array.from(turn.text);
  summary.append(element("small", `· ${snippet.slice(0, 76).join("")}${snippet.length > 76 ? "…" : ""}`));
  analysis.append(summary);
  const recorded = turn.decision || [];
  const steps = recorded.filter(({ kind }) => kind !== "input" && kind !== "result");
  if (!steps.length && turn.grounding) steps.push({ kind: "language", title: turn.grounding.grammar, detail: turn.grounding.detail });
  if (!recorded.length && turn.understood?.length) steps.push({ kind: "intent", title: turn.understood.join(" · ") });
  if (!recorded.length && turn.source) steps.push({ kind: "source", title: turn.source.label, ref: turn.source });
  if (steps.length) {
    const list = element("ol", "", "flow-steps");
    for (const [index, step] of steps.entries()) {
      const node = element("li", "", "flow-step");
      node.dataset.step = step.kind;
      const title = element("span", `${index + 1} · ${step.kind === "language" ? "Языковой разбор · Flang" : decisionLabels[step.kind]}`, "flow-kicker");
      const value = element("strong", step.title);
      if (step.detail || step.excerpt || step.ref || step.kind === "language" && turn.grounding?.tokens.length) {
        const disclosure = element("details");
        const summary = element("summary");
        summary.append(title, value);
        disclosure.append(summary);
        if (step.detail) disclosure.append(element("p", step.detail, "muted"));
        if (step.kind === "language" && turn.grounding) disclosure.append(languageReadings(turn.grounding));
        const source = referenceLink(step.ref);
        if (source) disclosure.append(source);
        if (step.excerpt) disclosure.append(element("pre", step.excerpt));
        node.append(disclosure);
      } else node.append(title, value);
      list.append(node);
    }
    analysis.append(list);
  } else analysis.append(element("p", "Для этого ответа шаги разбора не записаны.", "muted"));
  if (turn.proofGraph) {
    const certificate = element("div", "", "turn-options");
    for (const path of [turn.proofGraph.support, turn.proofGraph.opposite].filter(Boolean)) {
      certificate.append(element("p", `Посылка: ${path.initial.text} · ${path.initial.form}`));
      for (const rule of path.arrows) certificate.append(element("p", `Правило: ${rule.text} · ${rule.form}`));
    }
    for (const unread of turn.proofGraph.unread) certificate.append(element("p", `Не разобрано: ${unread}`, "muted"));
    analysis.append(certificate);
  }
  const reply = element("section", "", "flow-answer");
  reply.dataset.step = "result";
  reply.append(element("span", "Digit", "flow-kicker"), element("p", turn.reply));
  const certificate = turn.proofGraph;
  if (certificate?.inputs?.length) {
    const sources = element("details", "", "proof-inputs");
    const list = element("ol");
    certificate.inputs.forEach((text, index) => {
      const item = element("li");
      item.append(button(text, () => openProofEdit(index)));
      list.append(item);
    });
    sources.append(element("summary", `Посылки · ${certificate.inputs.length}`), list);
    reply.append(sources);
  }
  if (certificate?.diagnostic) reply.append(element("p", certificate.diagnostic, "muted"));
  if (certificate?.counterexample?.length) {
    const model = element("details", "", "text-reading proof-model");
    const list = element("ul");
    for (const object of certificate.counterexample) {
      list.append(element("li", `${object.name}: ${[...object.true, ...object.false.map((term) => "не " + term)].join(", ")}`));
    }
    model.append(element("summary", "Контрпример: посылки верны, вывод ложен"), list);
    reply.append(model);
  }
  if (turn.textReading?.sentences.length) {
    const reading = element("details", "", "text-reading");
    const sentences = element("ol");
    for (const sentence of turn.textReading.sentences) {
      const item = element("li");
      item.append(element("strong", sentence.text));
      for (const line of [...(sentence.forms || []), ...(sentence.reasons || [])]) item.append(element("p", line, "muted"));
      sentences.append(item);
    }
    reading.append(element("summary", "Предложения и логические формы Flang"), sentences);
    reply.append(reading);
  }
  const actions = element("div", "", "turn-options");
  const status = element("p", "", "feedback");
  status.setAttribute("role", "status");
  if (window.digitCanvasVoice?.speak) actions.append(button("Озвучить", () =>
    window.digitCanvasVoice.speak(turn.reply, (message) => feedback(status, message))));
  if (turn.run_id) actions.append(button("Открыть план навыка", () => openGraphNode(`run:${turn.run_id}`)));
  if (turn.catalog_node && !(turn.options || []).some((option) => option.node === turn.catalog_node)) {
    actions.append(button("Открыть карточку", () => openCatalogEntry(turn.catalog_node, $("graph-feedback"))));
  }
  for (const option of turn.options || []) {
    actions.append(button(option.label, () => option.catalog || option.node.startsWith("catalog:")
      ? openCatalogEntry(option.node, $("graph-feedback")) : openGraphNode(option.node)));
  }
  if (turn.offer_term) {
    actions.append(button("Добавить определение", () => {
      showTab("definition");
      $("definition-term").value = turn.offer_term[0].toLocaleUpperCase("ru") + turn.offer_term.slice(1);
      $("definition-body").focus();
    }));
  }
  if (actions.childElementCount) reply.append(actions, status);
  for (const reference of [turn.source, ...(turn.links || [])]) {
    const link = referenceLink(reference);
    if (link) reply.append(link);
  }
  const choice = element("div", "", "choice-controls");
  choice.id = "choice-controls";
  reply.append(choice);
  const dismiss = button("×", () => { clearChoice(); $("run-graph").hidden = true; });
  dismiss.id = "dismiss-result";
  dismiss.setAttribute("aria-label", "Скрыть ответ");
  flow.append(dismiss, analysis, reply);
  $("run-graph").replaceChildren(flow);
  paintChoice();
}

function paintChoice() {
  const state = pendingChoice;
  const slots = state?.turn.clarification.slots || [];
  const index = slots.findIndex((_, i) => !state.picks[i]);
  const allowed = new Set(index < 0 ? [] : slots[index].ids.filter((id) => !state.picks.includes(id)
    && slots.every((later, i) => i <= index || state.picks[i] || later.ids.some((other) => other !== id))));
  for (const node of sceneSvg.querySelectorAll("[data-object-id]")) {
    const id = node.dataset.objectId;
    node.dataset.choice = state?.picks.includes(id) ? "picked" : allowed.has(id) ? "candidate" : "";
    node.setAttribute("aria-description", node.dataset.choice === "picked" ? "Выбрано для уточнения"
      : allowed.has(id) ? "Кандидат. Нажми Enter, чтобы выбрать" : figureSelection.has(id) ? "Фигура выделена" : "Клик для команды к фигуре");
  }
  const panel = $("choice-controls");
  if (!panel) return;
  panel.replaceChildren();
  if (!state || state.turn.id !== activeRun) return;
  const labels = state.picks.filter(Boolean).map((id) => scene.drawing.objects.find((item) => item.id === id)?.label || id);
  const status = element("p", index < 0 ? `Выбрано: ${labels.join(" → ")}. Проверь и примени.`
    : `${slots[index].label} Кликни подсвеченную фигуру.`, "feedback");
  status.setAttribute("role", "status");
  const controls = element("div", "", "turn-options");
  const confirm = button("Применить выбор", async () => {
    confirm.disabled = true;
    try { await submitWorkspace(state.turn.text, false, state.point, state.selection, state.picks); }
    catch (error) { feedback(status, error.message, true); confirm.disabled = false; }
  });
  confirm.disabled = index >= 0;
  controls.append(confirm, button("Отменить выбор", clearChoice));
  panel.append(status, controls);
}

function clearChoice() {
  if (!pendingChoice) return;
  pendingChoice = null;
  paintChoice();
}

function pickCandidate(id) {
  const state = pendingChoice;
  const node = [...sceneSvg.querySelectorAll("[data-choice=candidate]")].find((item) => item.dataset.objectId === id);
  if (!state || !node) return false;
  state.picks[state.picks.findIndex((pick) => !pick)] = id;
  paintChoice();
  if (state.picks.every(Boolean)) $("choice-controls")?.querySelector("button")?.focus({ preventScroll: true });
  return true;
}

function updateRunSwitch() {
  const picker = $("run-switch");
  const turns = workspaceTurns();
  const placeholder = element("option", "Результаты · " + turns.length);
  placeholder.value = "";
  placeholder.disabled = true;
  picker.replaceChildren(placeholder, ...[...turns].reverse().map((turn) => {
    const option = element("option", `#${turn.id} · ${Array.from(turn.text).slice(0, 60).join("")}`);
    option.value = String(turn.id);
    return option;
  }));
  picker.hidden = !turns.length;
  picker.value = activeRun === null ? "" : String(activeRun);
}
const workspaceTurns = () => [...(workspaceId ? [] : graph.dialogue || []), ...(scene?.history || [])];

function showKnowledge() {
  clearChoice();
  figureSelection.clear();
  board = "knowledge";
  updateUndoControl();
  $("canvas-title").textContent = "Граф знаний";
  $("stage").hidden = false;
  sceneSvg.setAttribute("hidden", "");
  $("scene-empty").hidden = true;
  $("export-scene").hidden = true;
  $("zoom-controls").hidden = false;
  $("counts").hidden = false;
  $("empty").hidden = nodes.size > 0;
  $("knowledge-toggle").textContent = "Вернуться на полотно";
  $("knowledge-toggle").setAttribute("aria-pressed", "true");
  transform();
  viewport.scrollTop = 0;
}

function renderCamera() {
  if (!camera) return;
  sceneSvg.setAttribute("viewBox", `${camera.x} ${camera.y} ${camera.w} ${camera.h}`);
  $("zoom-level").textContent = `${Math.round(viewport.clientWidth / camera.w * 100)}%`;
  positionComposer();
}

function fitBoard(all = false) {
  const bounds = all ? sceneBounds : sceneBounds?.focus;
  if (!bounds || !viewport.clientWidth || !viewport.clientHeight) return;
  const { x, y, w, h } = bounds;
  const result = $("run-graph");
  const reserved = board === "proof" && !result.hidden
    ? Math.max(0, viewport.getBoundingClientRect().bottom - result.getBoundingClientRect().top + 8) : 0;
  const availableHeight = Math.max(1, viewport.clientHeight - reserved);
  const heightScale = availableHeight / h;
  const scale = Math.min(1.25, viewport.clientWidth / w, board === "proof" && !all ? Math.max(.74, heightScale) : heightScale);
  const tw = viewport.clientWidth / scale, th = viewport.clientHeight / scale;
  camera = { x: x + (w - tw) / 2, y: y + Math.max(board === "proof" && !all ? -5 : -Infinity, (h - availableHeight / scale) / 2),
    w: tw, h: th };
  renderCamera();
}

function resizeBoard() {
  if (!camera || !viewport.clientWidth || !viewport.clientHeight) return;
  const height = camera.w * viewport.clientHeight / viewport.clientWidth;
  camera.y += (camera.h - height) / 2;
  camera.h = height;
  renderCamera();
}

function hasBoardContent(kind) {
  return Boolean({ drawing: scene?.drawing.objects.length, sequence: scene?.sequence?.people.length,
    c4: scene?.c4?.title, proof: scene?.proof }[kind]);
}

function updateUndoControl() {
  const control = $("undo-drawing");
  control.hidden = board === "knowledge";
  control.disabled = undoPending || !scene?.drawingUndo?.length;
}

function paintProofStep() {
  for (const related of sceneSvg.querySelectorAll("[data-proof-step]")) {
    related.setAttribute("aria-pressed", String(related.dataset.proofStep === proofStep));
  }
}

function toggleProofStep(key) {
  if (board === "knowledge") return;
  proofStep = key === proofStep ? null : key;
  paintProofStep();
  paintChoice();
  if (key) {
    closeComposer(false);
    $("run-announcement").textContent = proofStep ? "Один шаг подсвечен в трёх представлениях доказательства." : "Подсветка снята.";
  }
}

function showBoard(kind, keepCamera = false) {
  if (!scene || !boards[kind]) return;
  if (workspace.dataset.overview === "true") setOverview(false);
  closeInspector();
  if (board === "knowledge") {
    figureSelection.clear();
    if (entryAnchor?.place || entryAnchor?.selection.length) {
      entryAnchor.place = false;
      entryAnchor.point = null;
      entryAnchor.selection = [];
      $("composer-caption").textContent = "Запрос на полотне";
    }
  }
  keepCamera &&= board !== "knowledge" && Boolean(camera);
  board = kind;
  updateUndoControl();
  const liveIds = new Set(scene.drawing.objects.map(({ id }) => id));
  for (const id of figureSelection) if (!liveIds.has(id)) figureSelection.delete(id);
  const proofRun = proofOverride?.id ?? scene.proofRun;
  if (proofRunForSelection !== proofRun) {
    proofRunForSelection = proofRun;
    proofStep = null;
  }
  const [, empty, hint] = boards[kind];
  $("canvas-title").textContent = workspaceId ? scene.documentTitle : "Полотно Digit";
  $("scene-empty-title").textContent = empty;
  $("scene-empty-hint").textContent = hint;
  $("stage").hidden = true;
  $("empty").hidden = true;
  $("counts").hidden = true;
  sceneSvg.removeAttribute("hidden");
  $("scene-empty").hidden = Object.keys(boards).some(hasBoardContent) || Boolean(proofOverride?.proofGraph);
  $("knowledge-toggle").textContent = "Граф знаний";
  $("knowledge-toggle").setAttribute("aria-pressed", "false");
  const shown = proofOverride ? { ...scene, proof: proofOverride.proofGraph } : scene;
  sceneBounds = drawBoard(sceneSvg, shown, kind, { selected: figureSelection, width: viewport.clientWidth, slots: placeArtifacts(shown) });
  paintProofStep();
  const downloadable = $("export-scene");
  downloadable.hidden = $("scene-empty").hidden === false;
  if (!downloadable.hidden) {
    const copy = sceneSvg.cloneNode(true);
    copy.removeAttribute("id");
    copy.querySelectorAll("[data-selection-outline], [data-proof-highlight]").forEach((outline) => outline.remove());
    const { x, y, w, h } = sceneBounds;
    copy.setAttribute("viewBox", `${x} ${y} ${w} ${h}`);
    copy.setAttribute("width", `${w}`);
    copy.setAttribute("height", `${h}`);
    copy.setAttribute("font-family", "system-ui, sans-serif");
    downloadable.download = "digit-canvas.svg";
    downloadable.href = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(copy));
  }
  if (keepCamera) renderCamera();
  else fitBoard();
}

function showRun(turn, input = null) {
  if (!turn) return;
  clearChoice();
  ++openingCatalog;
  activeRun = turn.id;
  if (turn.clarification && input) {
    const slots = turn.clarification.slots;
    const fixed = slots.map(({ ids }) => ids.length === 1 ? ids[0] : null);
    pendingChoice = { turn, picks: new Set(fixed.filter(Boolean)).size === fixed.filter(Boolean).length ? fixed : fixed.map(() => null), ...input };
  }
  if (turn.proofGraph) {
    proofOverride = scene?.proofRun === String(turn.id) ? null : turn;
    showBoard("proof");
  } else if (turn.view && (board !== turn.view || turn.sceneRun)) showBoard(turn.view, Boolean(turn.placed || board === turn.view && turn.keepView));
  else if (board === "knowledge") showBoard(scene.lastView || "drawing");
  $("run-switch").value = String(turn.id);
  feedback($("graph-feedback"), "");
  renderRun(turn);
  if (turn.view === board && !hasBoardContent(board) && scene.draft?.type === board) {
    $("scene-empty-title").textContent = `Черновик · ${boards[board][0]}`;
    $("scene-empty-hint").textContent = turn.reply;
  }
  $("run-graph").hidden = false;
  if (board === "proof") fitBoard();
  else if (board !== "knowledge") resizeBoard();
  positionComposer();
  $("run-announcement").textContent = `Результат ${turn.id} на полотне: ${turn.reply}`;
  viewport.scrollTop = 0;
}

function openGraphNode(id) {
  const node = nodes.get(id);
  if (!node) return;
  showKnowledge();
  select(id);
  focusNode(node);
}

$("run-switch").addEventListener("change", (event) => {
  toolMenu.open = false;
  showRun(workspaceTurns().find((turn) => String(turn.id) === event.target.value));
});
$("knowledge-toggle").addEventListener("click", () => {
  toolMenu.open = false;
  closeComposer(false);
  if (board === "knowledge") showBoard(scene.lastView || "drawing");
  else setOverview(true);
});
document.addEventListener("pointerdown", (event) => {
  if (toolMenu.open && !toolMenu.contains(event.target)) toolMenu.open = false;
});
$("export-scene").addEventListener("click", () => { toolMenu.open = false; });
$("undo-drawing").addEventListener("click", undoDrawingAction);

async function undoDrawingAction() {
  if (board === "knowledge" || undoPending || !scene?.drawingUndo?.length) return;
  toolMenu.open = false;
  closeComposer();
  undoPending = true;
  updateUndoControl();
  try { await submitWorkspace("Отмени последнее изменение рисунка"); }
  catch (error) { feedback($("graph-feedback"), error.message, true); }
  finally { undoPending = false; updateUndoControl(); }
}
window.addEventListener("resize", () => {
  if (board !== "knowledge") {
    resizeBoard();
    if (scene?.proof || proofOverride) showBoard(board, board !== "proof");
  }
  positionComposer();
});

async function load(id = null, focus = false) {
  const initial = graph === undefined;
  graph = await api("graph");
  if (initial) {
    restorePositions();
    const [{ sceneTransaction, placeArtifacts: layout }, renderer] = await Promise.all([sceneModule, sceneRenderer]);
    drawBoard = renderer.drawWorkspace;
    placeArtifacts = layout;
    workspaceId = storedWorkspace();
    ({ scene } = await sceneTransaction(workspaceId || graph.layout_id));
    if (workspaceId && !scene.documentTitle) {
      workspaceId = null;
      ({ scene } = await sceneTransaction(graph.layout_id));
    }
  }
  if (workspaceId) {
    graph.notes = (scene.documentNotes || []).map((note, i) => ({ ...note, id: "doc-" + (i + 1) }));
    graph.definitions = graph.notes.filter(({ term }) => term).map((note) => ({ ...note, note_id: note.id }));
    for (const field of ["facts", "skills", "runs", "mcp", "mcp_runs", "mcp_links"]) graph[field] = [];
  }
  $("home-document").hidden = !workspaceId;
  for (const id of ["mcp-tab", "definition-tab"]) $(id).disabled = Boolean(workspaceId);
  $("counts").textContent = "Заметок: " + graph.notes.length + " · MCP: " + graph.mcp.length;
  const counts = Object.fromEntries((graph.catalog_groups || []).map((group) => [group.group, group.count]));
  const corpus = graph.course_corpus?.documents || 0;
  $("graph-summary").textContent = `Понятий: ${graph.definitions.length} · Навыков: ${counts.skills || 0}`
    + ` · Утилит: ${counts.tools || 0} · Курсов и материалов: ${counts.courses || 0} · Полных текстов: ${corpus}.`
    + " Выбери раздел, чтобы раскрыть записи.";
  $("flang-hint").textContent = graph.flang_ready ? "Разбор выполняется локально во flang." : "Для разбора нужен запуск с --flang-module.";
  build();
  draw();
  updateRunSwitch();
  $("empty").hidden = board !== "knowledge" || nodes.size > 0;
  if (initial) {
    if (location.hash !== "#graph") {
      showBoard(scene.lastView || "drawing");
      const turns = workspaceTurns();
      const last = turns.find((turn) => String(turn.id) === scene.lastRunId);
      showRun(last || turns.at(-1));
    }
  }
  if (id && nodes.has(id)) {
    showKnowledge();
    select(id);
    if (focus) focusNode(nodes.get(id));
  }
}

viewport.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.target.closest("#empty")) return;
  pendingTap = null;
  toolMenu.open = false;
  if (board !== "knowledge") {
    const object = event.target.closest("#scene-graphic g[role=img], #scene-graphic [data-proof-step], #scene-graphic [data-proof-edit]");
    drag = { scene: true, object, artifact: event.target.closest("[data-workspace-artifact]"), ready: Boolean(camera), pointer: event.pointerId,
      startX: event.clientX, startY: event.clientY, x: camera?.x, y: camera?.y };
    viewport.setPointerCapture(event.pointerId);
    return;
  }
  const id = event.target.closest(".node")?.dataset.id;
  if (!id && inspector.open) closeInspector();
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
  if (drag.scene) {
    if (!drag.ready || !camera) return;
    const unit = camera.w / viewport.clientWidth;
    camera.x = drag.x - dx * unit;
    camera.y = drag.y - dy * unit;
    renderCamera();
    return;
  }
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
  if (event.type === "pointerup" && !finished.moved && !finished.id) {
    const objectId = finished.object?.getAttribute("data-object-id");
    const proofKey = finished.object?.getAttribute("data-proof-step");
    const proofEditIndex = finished.object?.dataset.proofEdit;
    if (!finished.object || objectId || proofKey || proofEditIndex !== undefined) pendingTap = { clientX: event.clientX, clientY: event.clientY, objectId, proofKey,
      proofEditIndex, place: !finished.artifact,
      additive: event.shiftKey || event.pointerType === "touch" && !composer.hidden && figureSelection.size > 0 };
  }
  setTimeout(() => { if (drag === finished) drag = null; });
}
viewport.addEventListener("pointerup", endDrag);
viewport.addEventListener("pointercancel", endDrag);
viewport.addEventListener("click", (event) => {
  if (!pendingTap) return;
  const tap = pendingTap;
  pendingTap = null;
  event.preventDefault();
  // Focus on the trusted click, after the pointer/touch sequence. This also opens the soft keyboard.
  if (tap.objectId) selectFigure(tap.objectId, tap);
  else if (tap.proofEditIndex !== undefined) openProofEdit(Number(tap.proofEditIndex), tap);
  else if (tap.proofKey) toggleProofStep(tap.proofKey);
  else {
    toggleProofStep(null);
    figureSelection.clear();
    paintSelection();
    openComposer("dialogue", tap);
  }
});
viewport.addEventListener("wheel", (event) => {
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  zoomWorkspace(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - rect.x, event.clientY - rect.y);
}, { passive: false });
function zoomWorkspace(factor, x = viewport.clientWidth / 2, y = viewport.clientHeight / 2) {
  if (board === "knowledge") return zoom(factor, x, y);
  if (!camera || !viewport.clientWidth || !viewport.clientHeight) return;
  const newWidth = Math.max(viewport.clientWidth / 4, Math.min(viewport.clientWidth * 14, camera.w / factor));
  const newHeight = newWidth * camera.h / camera.w;
  camera.x += (camera.w - newWidth) * x / viewport.clientWidth;
  camera.y += (camera.h - newHeight) * y / viewport.clientHeight;
  camera.w = newWidth;
  camera.h = newHeight;
  renderCamera();
}
$("zoom-in").addEventListener("click", () => zoomWorkspace(1.2));
$("zoom-out").addEventListener("click", () => zoomWorkspace(1 / 1.2));
$("fit").addEventListener("click", () => { toolMenu.open = false; if (board === "knowledge") fit(); else fitBoard(true); });
function setOverview(overview) {
  if (overview) showKnowledge();
  workspace.dataset.overview = String(overview);
  $("graph-toolbar").hidden = !overview;
  if (graph) {
    build();
    draw();
  }
  history.replaceState(null, "", overview ? "#graph" : location.pathname);
  requestAnimationFrame(() => { if (board === "knowledge") fit(); });
}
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
      closeInspector();
    }
    build();
    draw();
    requestAnimationFrame(fit);
    feedback(status, allExpanded ? `Развёрнуто ${fullCatalog.length} записей. Увеличь масштаб или найди запись через раздел.` : "");
  } catch (error) {
    feedback(status, error.message, true);
  } finally { control.disabled = false; }
});
function closeInspector() {
  const previous = nodes.get(selected);
  selected = null;
  if (inspector.open) inspector.close();
  if (previous) previous.button.setAttribute("aria-pressed", "false");
  details.replaceChildren();
  drawEdges();
}
$("close-inspector").addEventListener("click", closeInspector);

const panels = { dialogue: "dialogue-panel", proof: "proof-form", text: "text-form", definition: "definition-form", mcp: "mcp-form" };
const editorFields = { dialogue: "message", proof: "proof-input", text: "note", definition: "definition-term", mcp: "mcp-name" };

function openProofEdit(index, options) {
  const certificate = proofOverride?.proofGraph || scene?.proof;
  if (!certificate?.inputs?.[index]) return;
  proofEdit = { certificate, index, namespace: workspaceId || graph.layout_id };
  $("proof-input").value = certificate.inputs[index];
  openComposer("proof", options);
  $("proof-input").select();
}

function canvasPoint(clientX, clientY) {
  const matrix = sceneSvg.getScreenCTM();
  if (!matrix || !camera || board === "knowledge") return null;
  const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
  return { x: point.x, y: point.y };
}

function paintSelection() {
  for (const element of sceneSvg.querySelectorAll("[data-object-id]")) {
    const selected = figureSelection.has(element.dataset.objectId);
    element.dataset.selected = String(selected);
    element.setAttribute("aria-description", selected ? "Фигура выделена" : "Клик для команды к фигуре");
    element.querySelector("[data-selection-outline]")?.setAttribute("visibility", selected ? "visible" : "hidden");
  }
}

function selectFigure(id, { clientX, clientY, additive = false } = {}) {
  if (board === "knowledge" || !scene?.drawing.objects.some((node) => node.id === id)) return;
  if (pendingChoice) {
    pickCandidate(id);
    return;
  }
  if (!additive) figureSelection.clear();
  if (additive && figureSelection.has(id)) figureSelection.delete(id);
  else figureSelection.add(id);
  paintSelection();
  openComposer("dialogue", { clientX, clientY });
}

function positionComposer() {
  if (composer.hidden || !entryAnchor) return;
  const rect = viewport.getBoundingClientRect(), root = workspace.getBoundingClientRect();
  const marker = $("placement-point");
  let x = rect.left + rect.width * entryAnchor.fx, y = rect.top + rect.height * entryAnchor.fy;
  if (entryAnchor.place && !entryAnchor.point) entryAnchor.point = canvasPoint(x, y);
  const project = entryAnchor.point && board !== "knowledge" && sceneSvg.getScreenCTM();
  if (project) {
    const position = new DOMPoint(entryAnchor.point.x, entryAnchor.point.y).matrixTransform(project);
    x = position.x;
    y = position.y;
  }
  marker.hidden = !project || x < rect.left || x > rect.right || y < rect.top || y > rect.bottom;
  marker.style.left = `${x - rect.left}px`;
  marker.style.top = `${y - rect.top}px`;
  const visual = window.visualViewport;
  const bottom = Math.min(rect.bottom, visual ? visual.offsetTop + visual.height : rect.bottom);
  const width = composer.offsetWidth, height = composer.offsetHeight;
  const preferredTop = y + 13 + height <= bottom - 8 ? y + 13 : y - height - 13;
  const left = Math.max(rect.left + 8, Math.min(rect.right - width - 8, x - Math.min(20, width / 2)));
  const top = Math.max(rect.top + 6, Math.min(Math.max(rect.top + 6, bottom - height - 8), preferredTop));
  composer.style.left = `${left - root.left}px`;
  composer.style.top = `${top - root.top}px`;
}

function closeComposer(restoreFocus = true) {
  if (composer.hidden) return;
  proofEdit = null;
  if (composer.dataset.voice === "true") {
    window.digitCanvasVoice?.cancel();
    window.digitLiveVoice?.stop();
  }
  composer.hidden = true;
  entryAnchor = null;
  $("placement-point").hidden = true;
  if (restoreFocus) viewport.focus({ preventScroll: true });
}

function openComposer(tab = "dialogue", { clientX, clientY, place = false, voice = false } = {}) {
  clearChoice();
  if (tab !== "proof") proofEdit = null;
  const rect = viewport.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = clientX ?? rect.left + rect.width / 2, y = clientY ?? rect.top + rect.height * .44;
  if (composer.dataset.voice === "true" && !voice) {
    window.digitCanvasVoice?.cancel();
    window.digitLiveVoice?.stop();
  }
  composer.dataset.voice = String(voice);
  const selection = tab === "dialogue" && board !== "knowledge" ? [...figureSelection] : [];
  entryAnchor = { fx: (x - rect.left) / rect.width, fy: (y - rect.top) / rect.height,
    place: place && board !== "knowledge", point: place ? canvasPoint(x, y) : null, selection };
  for (const [name, id] of Object.entries(panels)) {
    $(id).hidden = name !== tab;
  }
  const selectionTitle = selection.length === 1 ? scene?.drawing.objects.find(({ id }) => id === selection[0])?.label
    : selection.length ? `Выделено фигур: ${selection.length}` : null;
  $("composer-caption").textContent = { dialogue: selectionTitle || (entryAnchor.place ? "Запрос в этой точке" : "Запрос на полотне"),
    proof: "Изменить посылку", text: "Добавить текст", definition: "Добавить понятие", mcp: "Подключить MCP" }[tab];
  toolMenu.open = false;
  composer.hidden = false;
  positionComposer();
  if (!voice) $(editorFields[tab]).focus({ preventScroll: true });
}
const showTab = (tab) => openComposer(tab);
for (const tab of Object.keys(panels)) $(tab + "-tab")?.addEventListener("click", () => openComposer(tab));
$("close-composer").addEventListener("click", () => closeComposer());
$("voice-tab").addEventListener("click", () => openComposer("dialogue", { voice: true }));
window.visualViewport?.addEventListener("resize", positionComposer);
new ResizeObserver(positionComposer).observe(composer);
new ResizeObserver(() => { if (board === "proof") fitBoard(); }).observe($("run-graph"));
$("add-first").addEventListener("click", () => openComposer("text"));
document.addEventListener("keydown", (event) => {
  const editing = event.target.closest("input, textarea, select, [contenteditable=true]");
  if (!event.isComposing && !editing && !event.repeat && !event.altKey && !event.shiftKey
    && (event.metaKey || event.ctrlKey) && (event.code === "KeyZ" || event.key.toLowerCase() === "z") && board !== "knowledge") {
    event.preventDefault();
    undoDrawingAction();
    return;
  }
  if (event.key === "Escape") {
    if (!composer.hidden) closeComposer();
    else if (inspector.open) closeInspector();
    else if (toolMenu.open) toolMenu.open = false;
    else if (pendingChoice) clearChoice();
    else toggleProofStep(null);
  }
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || editing) return;
  const edit = event.target.closest("[data-proof-edit]");
  if ((event.key === "Enter" || event.key === " ") && edit) {
    event.preventDefault();
    const box = edit.getBoundingClientRect();
    openProofEdit(Number(edit.dataset.proofEdit), { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 });
    return;
  }
  const proofTarget = event.target.closest("[data-proof-step]");
  if ((event.key === "Enter" || event.key === " ") && proofTarget) {
    event.preventDefault();
    toggleProofStep(proofTarget.dataset.proofStep);
    return;
  }
  const figure = event.target.closest("[data-object-id]");
  if (event.key === "Enter" && figure) {
    event.preventDefault();
    const rect = figure.getBoundingClientRect();
    selectFigure(figure.dataset.objectId, { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, additive: event.shiftKey });
    return;
  }
  if (event.key === "/" || event.key === "Enter" && event.target === viewport) {
    event.preventDefault();
    openComposer();
  }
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
  const anchor = entryAnchor;
  await initialized;
  const turn = await submitWorkspace(fields.text, false, anchor?.point, anchor?.selection);
  if ($("message").value === fields.text) $("message").value = "";
  feedback(status, "");
  if (entryAnchor === anchor && composer.dataset.voice !== "true") {
    if (turn.status === "clarify" && turn.view && !turn.clarification) $("message").focus({ preventScroll: true });
    else closeComposer();
  }
});

function putProof(draft, certificate, turnId) {
  draft.proof = certificate;
  draft.proofRun = String(turnId);
  draft.lastView = "proof";
  draft.proofInput = null;
  placeArtifacts(draft);
}

reportAction($("proof-form"), async (fields) => {
  const pending = proofEdit;
  if (!pending) throw new Error("Сначала выбери посылку.");
  const text = fields.text.trim();
  if (!text) throw new Error("Посылка не может быть пустой.");
  const inputs = pending.certificate.inputs.map((item, index) => index === pending.index ? text : item);
  const result = await api("proof-check", { assertion: pending.certificate.assertion, inputs });
  if (!result.proofGraph) throw new Error(result.reply);
  if (pending !== proofEdit || pending.namespace !== (workspaceId || graph.layout_id)) return;
  const { sceneTransaction, sceneTurn } = await sceneModule;
  const next = await sceneTransaction(pending.namespace, (draft) => {
    const turn = sceneTurn(draft, { ...result, view: "proof", trace: [{ kind: "context", title: `Посылка ${pending.index + 1} изменена`,
      detail: pending.certificate.inputs[pending.index] + " → " + text }] }, `Пересчёт: ${text}`);
    putProof(draft, result.proofGraph, turn.id);
    return turn;
  });
  if (pending.namespace !== (workspaceId || graph.layout_id)) return;
  scene = next.scene;
  updateRunSwitch();
  closeComposer();
  showRun(next.result);
});

async function submitWorkspace(text, voice = false, point = null, selection = [], choices = []) {
  await initialized;
  if (!scene) throw new Error("Холст не открыт.");
  const { runSceneCommand, sceneTransaction } = await sceneModule;
  const namespace = workspaceId || graph.layout_id;
  const localRun = browserMode ? null : await runSceneCommand(namespace, text, { board, point, selection, choices, current: scene });
  const turn = localRun?.result || { text,
    ...await api(!browserMode && workspaceId ? "document-dialogue" : "dialogue", { text, voice, board, point, selection, choices, namespace }) };
  if (namespace !== (workspaceId || graph.layout_id)) return turn;
  if (turn.sceneRun) {
    scene = localRun?.scene || (await sceneTransaction(namespace)).scene;
    updateRunSwitch();
    showRun(turn, { point, selection });
    return turn;
  }
  if (["confirm-voice", "voice-fragment"].includes(turn.status)) return turn;
  const next = await sceneTransaction(namespace, (draft) => {
    if (namespace !== graph.layout_id) {
      const { id, ...result } = turn;
      draft.history = [...draft.history.slice(-49), { ...result, id: `s${draft.next++}` }];
      draft.lastRunId = draft.history.at(-1).id;
      if (turn.proofGraph) putProof(draft, turn.proofGraph, draft.lastRunId);
      return draft.history.at(-1);
    }
    draft.lastRunId = String(turn.id);
    if (turn.proofGraph) putProof(draft, turn.proofGraph, turn.id);
    return turn;
  });
  scene = next.scene;
  await load();
  showRun(next.result);
  return next.result;
}

async function switchWorkspace(namespace) {
  const { sceneTransaction } = await sceneModule;
  const next = await sceneTransaction(namespace || graph.layout_id);
  workspaceId = namespace;
  scene = next.scene;
  try {
    if (namespace) localStorage.setItem(workspaceKey(), namespace.slice(graph.layout_id.length + 5));
    else localStorage.removeItem(workspaceKey());
  } catch { /* The original file can still be reopened. */ }
  closeComposer(false);
  closeInspector();
  clearChoice();
  proofEdit = null;
  proofOverride = null;
  proofStep = null;
  figureSelection.clear();
  activeRun = null;
  $("run-graph").hidden = true;
  $("run-graph").replaceChildren();
  await load();
  showBoard(scene.lastView || "drawing");
  showRun(workspaceTurns().find((turn) => String(turn.id) === scene.lastRunId));
}

$("save-document").addEventListener("click", async () => {
  toolMenu.open = false;
  try {
    await initialized;
    const { writeDocument, documentLimit } = await documentModule();
    const title = scene.documentTitle || "Полотно Digit";
    const doc = writeDocument(proofOverride?.proofGraph ? { ...scene, proof: proofOverride.proofGraph } : scene, title, documentNotes());
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
    if (blob.size > documentLimit) throw new Error("Полотно занимает больше 2 МБ.");
    const url = URL.createObjectURL(blob);
    const link = element("a");
    link.href = url;
    link.download = (title.replace(/[\/\\:*?"<>|\p{Cc}]/gu, "-").slice(0, 100) || "canvas") + ".digit";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    feedback($("graph-feedback"), "Файл содержит полотно и заметки, без истории и ключей.");
  } catch (error) { feedback($("graph-feedback"), error.message, true); }
});

$("open-document").addEventListener("click", () => { toolMenu.open = false; $("document-file").click(); });
$("home-document").addEventListener("click", async () => {
  toolMenu.open = false;
  try { await switchWorkspace(null); } catch (error) { feedback($("graph-feedback"), error.message, true); }
});
$("document-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const control = $("open-document");
  control.disabled = true;
  try {
    await initialized;
    const { documentLimit, readDocument } = await documentModule();
    if (file.size > documentLimit) throw new Error("Файл .digit больше 2 МБ.");
    let data;
    try { data = JSON.parse(await file.text()); } catch { throw new Error("Файл .digit не содержит корректный JSON."); }
    const doc = readDocument(data);
    const namespace = graph.layout_id + ":doc:" + crypto.randomUUID();
    const result = doc.proof ? await api("proof-check", doc.proof) : null;
    const { sceneTransaction, sceneTurn } = await sceneModule;
    await sceneTransaction(namespace, (draft) => {
      Object.assign(draft, { drawing: doc.drawing, sequence: doc.sequence, c4: doc.c4, documentTitle: doc.title,
        documentNotes: doc.notes, proofInput: doc.proof, next: Math.max(0, ...doc.drawing.objects.map(({ id }) => Number(id.slice(1)))) + 1 });
      if (result?.proofGraph) {
        const turn = sceneTurn(draft, { ...result, view: "proof" }, "Доказательство открыто из файла");
        putProof(draft, result.proofGraph, turn.id);
      }
      return true;
    });
    await switchWorkspace(namespace);
    feedback($("graph-feedback"), result && !result.proofGraph ? "Копия открыта. " + result.reply
      : "Копия открыта. Основное полотно не изменено.");
  } catch (error) { feedback($("graph-feedback"), error.message, true); }
  finally { control.disabled = false; }
});

window.digitLiveVoice?.connect((text) => submitWorkspace(text, true, null, board !== "knowledge" ? [...figureSelection] : []));

reportAction($("text-form"), async (fields, status) => {
  if (workspaceId) {
    const body = fields.text.trim();
    if (!body) throw new Error("Заметка не может быть пустой.");
    const namespace = workspaceId;
    const { sceneTransaction } = await sceneModule;
    const next = await sceneTransaction(namespace, (draft) => {
      if (draft.documentNotes.length >= 200) throw new Error("В документе уже 200 заметок.");
      draft.documentNotes.push({ body, source: fields.source.trim() || "Заметка с полотна" });
      return draft.documentNotes.length;
    });
    if (namespace !== workspaceId) return;
    scene = next.scene;
    closeComposer(false);
    await load("note:doc-" + next.result, true);
    feedback($("graph-feedback"), "Заметка сохранена только в открытом документе.");
    return;
  }
  const note = await api("remember", { text: fields.text, source: fields.source.trim() || "Заметка с полотна" });
  if (note.status === "dialogue") {
    feedback(status, "");
    await load();
    showRun(graph.dialogue?.at(-1));
    showTab("dialogue");
    return;
  }
  await load("note:" + note.note_id, true);
  const sentences = note.flang?.sentences || [];
  const read = sentences.filter((sentence) => sentence.status === "read").length;
  closeComposer(false);
  feedback($("graph-feedback"), "Заметка сохранена. Разобрано предложений: " + read + " из " + sentences.length + ".");
});
reportAction($("definition-form"), async (fields, status) => {
  const saved = await api("define", {
    term: fields.term, definition: fields.definition, source: fields.source.trim() || "Личная заметка",
  });
  await load("definition:" + saved.definition_id, true);
  closeComposer(false);
  feedback($("graph-feedback"), saved.reply);
});
reportAction($("mcp-form"), async (fields, status) => {
  const server = await api("connect", fields);
  await load("server:" + server.id, true);
  closeComposer(false);
  feedback($("graph-feedback"), "Подключено инструментов: " + server.catalog.length);
});
const initialized = load().then(() => {
  $("voice-tab").hidden = $("voice-controls").hidden && $("live-voice").hidden;
  if (location.hash === "#graph") setOverview(true);
}).catch((error) => feedback($("graph-feedback"), error.message, true));
})();
