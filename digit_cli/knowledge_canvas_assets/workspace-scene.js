// Deterministic workspace commands. Objects have stable IDs; history is not the scene.
const emptyDrawing = () => ({ objects: [], edges: [], focus: [] });
export const blankScene = () => ({ next: 1, drawing: emptyDrawing(), sequence: null, c4: null, proof: null, draft: null, history: [] });
export const shapes = {
  circle: { label: "Круг", forms: ["круг", "круга", "кругу", "кругом", "круге"] },
  square: { label: "Квадрат", forms: ["квадрат", "квадрата", "квадрату", "квадратом", "квадрате"] },
  outline: { label: "Окружность", forms: ["окружность", "окружности", "окружностью"] },
};
const clean = (text) => text.normalize("NFC").trim().replace(/[.!?]+$/u, "").trim();
const key = (text) => clean(text).toLocaleLowerCase("ru").replaceAll("ё", "е").replace(/\s+/gu, " ");
const shapeOf = (word, grounding) => {
  const readings = (grounding?.tokens || []).filter((token) => key(token.word) === word)
    .flatMap((token) => token.readings.filter(({ pos }) => pos === "сущ").map(({ lemma }) => lemma));
  return Object.keys(shapes).find((kind) => shapes[kind].forms.some((form) => form === word || readings.includes(form)));
};
const id = (scene) => `o${scene.next++}`;
const plain = (value) => clean(value).replace(/^[«"']+|[»"']+$/gu, "").trim();
const capped = (value) => Array.from(value).length <= 64 && value;

const reply = (view, text, trace, status = "scene") => ({ status, view, reply: text, trace });
const clarify = (view, text, why) => reply(view, text, [{ kind: "check", title: "Нужно уточнение", detail: why }], "clarify");
const step = (kind, title, detail) => ({ kind, title, detail });
export const radiusOf = (object) => Number.isFinite(object.radius) ? Math.min(144, Math.max(12, object.radius)) : 40;
const artifactKinds = ["proof", "sequence", "c4"];
export function placeArtifacts(scene) {
  const widths = { proof: scene.proof ? 940 : 0, sequence: scene.sequence ? scene.sequence.people.length * 195 + 40 : 0,
    c4: scene.c4?.title ? 780 : 0 };
  const slots = scene.artifactSlots ||= {};
  const drawing = scene.drawing.objects;
  for (const kind of artifactKinds) {
    if (!widths[kind] || slots[kind]) continue;
    const right = Math.max(...drawing.map((object) => object.x + radiusOf(object) + 32),
      ...Object.values(slots).map(({ x, width }) => x + width));
    slots[kind] = { x: Number.isFinite(right) ? right + 56 : 0,
      y: Math.min(0, ...drawing.map((object) => object.y - radiusOf(object))), width: widths[kind] };
  }
  return slots;
}

const editSize = /^(?:сделай(?: (.+?))? (больше|крупнее|меньше|мельче)|(увеличь|уменьши)(?: (.+?))?)(?: на (\d{1,3})\s*%)?$/u;
const editPosition = /^(?:перемести|подвинь|сдвинь|передвинь)(?: (.+?))? (правее|левее|выше|ниже|вправо|влево|вверх|вниз)(?: на (\d{1,3})(?: (?:единиц[уы]?|пиксел(?:ей|я|ь)))?)?$/u;
const contextualTarget = /^(?:ее|ее же|его|эту фигуру|этот объект|выбранную фигуру)$/u;
const undoCommand = /^(?:отмени|отменить)(?: последнее (?:действие|изменение)(?: рисунка)?)?$/u;
const renameCommand = /^(?:назови|переименуй)(?:\s|$)/u;
const undoLimit = 30;

function selectedObjects(drawing, selection) {
  if (!Array.isArray(selection) || !selection.length) return null;
  return [...new Set(selection)].map((value) => ({ object: drawing.objects.find((node) => node.id === value) }));
}

function reference(drawing, text, grounding) {
  const phrase = key(plain(text));
  const named = drawing.objects.find((object) => key(object.label) === phrase);
  if (named) return { object: named };
  const ref = phrase.match(/^([а-я]+)(?:\s*#?\s*(\d{1,3}))?$/u);
  const kind = ref && shapeOf(ref[1], grounding);
  const matching = kind ? drawing.objects.filter((object) => object.kind === kind && (!ref[2] || object.ordinal === Number(ref[2]))) : [];
  if (matching.length === 1) return { object: matching[0] };
  return { options: matching, error: matching.length ? `Какой именно? На холсте есть: ${matching.map(({ label }) => label).join(", ")}. Выбери на полотне или укажи номер.`
    : `Не вижу на холсте фигуру «${text}».` };
}

const candidates = (ref) => ref.object ? [ref.object] : ref.options || [];
function bind(ref, id) {
  if (!id) return ref;
  const object = candidates(ref).find((item) => item.id === id);
  return object ? { object } : { error: "Выбор больше не подходит. Укажи фигуру заново." };
}
function askFigures(message, detail, refs, labels) {
  const result = clarify("drawing", message, detail);
  const slots = refs.map((ref, i) => ({ label: labels[i], ids: candidates(ref).map(({ id }) => id) }));
  if (slots.every(({ ids }) => ids.length) && (slots.length === 1 || new Set(slots.flatMap(({ ids }) => ids)).size > 1)) {
    result.clarification = { slots };
  }
  return result;
}

function contextFigure(objects, selection) {
  const selected = selectedObjects({ objects }, selection)?.map(({ object }) => object).filter(Boolean);
  return selected?.length === 1 ? { object: selected[0] } : { options: selected?.length ? selected : objects };
}

function connectionPair(drawing, input, grounding) {
  if (!input) return null;
  const separators = /«[^»]*»|"[^"]*"|\s+(?:и|с)\s+/gu;
  const splits = [...input.matchAll(separators)].filter((item) => item[0].startsWith(" "))
    .map((item) => [input.slice(0, item.index), input.slice(item.index + item[0].length)]);
  const resolved = splits.filter((pair) => pair.every((part) => reference(drawing, part, grounding).object));
  return resolved.length === 1 ? resolved[0] : splits.length === 1 ? splits[0] : null;
}

function renameDrawing(drawing, text, grounding, selection, choice) {
  const command = clean(text).replace(/^(?:(?:а|теперь|и)\s+)*(?:назови|переименуй)\s*/iu, "");
  const contextual = command.match(/^(?:(?:этот|эту|эту же|выбранный|выбранную)\s+([а-яё]+)|е[её]|его)\s+(.+)$/iu);
  const quotedName = /^(?:«[^»]+»|"[^"]+")$/u.test(command);
  const explicit = !contextual && !quotedName && command.match(/^(?:«([^»]+)»|"([^"]+)"|(.+?))\s+(?:в|как)\s+(.+)$/iu);
  const numbered = !contextual && command.match(/^([а-яё]+\s*#?\s*\d{1,3})\s+(.+)$/iu);
  const target = explicit ? explicit[1] || explicit[2] || explicit[3] : numbered?.[1];
  const name = plain(explicit?.[4] || numbered?.[2] || contextual?.[2] || command);
  const descriptor = contextual?.[1] && shapeOf(key(contextual[1]), grounding);
  const candidate = target ? reference(drawing, target, grounding) : contextFigure(drawing.objects, selection);
  if (!candidate.object && descriptor && candidate.options) candidate.options = candidate.options.filter(({ kind }) => kind === descriptor);
  const ref = bind(candidate, choice);
  if (!ref.object) return askFigures(ref.error || "Выдели одну фигуру, затем напиши «Назови её API».",
    "Для переименования нужна одна фигура.", [ref], ["Какую фигуру назвать?"]);
  const object = ref.object;
  if (descriptor && object.kind !== descriptor) return clarify("drawing", `Выделен «${object.label}», но команда указывает на другую фигуру.`, "Имя не изменено.");
  const normalized = key(name);
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._/#()\u002d]{0,47}$/u.test(name)) {
    return clarify("drawing", "Введи имя до 48 знаков. Например, «Назови этот квадрат API».", "Имя пустое или содержит неподдерживаемые символы.");
  }
  if (name === object.label) return reply("drawing", `Фигура уже называется «${name}».`, [step("result", "Имя осталось прежним", object.id)]);
  if (drawing.objects.some((node) => node.id !== object.id && key(node.label) === normalized)) {
    return clarify("drawing", `Имя «${name}» уже занято другой фигурой.`, "Каждое имя на рисунке должно быть однозначным.");
  }
  const generic = normalized.match(/^([а-я]+)(?:\s*#?\s*(\d{1,3}))?$/u);
  if ((generic && shapeOf(generic[1], grounding)) || contextualTarget.test(normalized) || normalized === "их") {
    return clarify("drawing", `«${name}» уже используется как стандартное обращение. Выбери другое имя.`, "Виды фигур, автоматические номера и местоимения зарезервированы.");
  }
  const previous = object.label;
  object.label = name;
  return { ...reply("drawing", `Переименовал «${previous}» в «${name}».`, [
    step("context", previous, target ? "Фигура найдена по имени или номеру." : "Использована выделенная фигура."),
    step("result", name, `Идентификатор ${object.id}, координаты и связи не изменились.`),
  ]), keepView: true };
}

function undoDrawing(scene) {
  const previous = scene.drawingUndo?.pop();
  if (!previous) return clarify("drawing", "На рисунке пока нечего отменять.", "Нет сохранённых изменений рисунка.");
  scene.drawing = previous.drawing;
  return { ...reply("drawing", `Отменил: «${previous.command}».`, [
    step("intent", "Отменить последнее изменение рисунка", previous.command),
    step("result", "Рисунок восстановлен", "Остальные виды полотна и журнал запросов не менялись."),
  ]), undo: true, keepView: true };
}

function separatePoint(drawing, start, dx, dy) {
  let { x, y } = start;
  while (drawing.objects.some((node) => Math.abs(node.x - x) < radiusOf(node) + 72 && Math.abs(node.y - y) < radiusOf(node) + 60)) { x += dx; y += dy; }
  return { x, y };
}

function newShape(scene, name, direction, anchor, grounding, point = null, choice) {
  const d = scene.drawing, kind = shapeOf(name, grounding);
  if (!kind) return clarify("drawing", "Пока могу нарисовать круг, квадрат или окружность.", `Неизвестный вид фигуры: «${name}».`);
  if (d.objects.length >= 100) return clarify("drawing", "На холсте уже 100 фигур.", "Достигнут лимит фигур текущего холста.");
  const shifts = { справа: [168, 0], слева: [-168, 0], выше: [0, -150], над: [0, -150], ниже: [0, 150], под: [0, 150] };
  const [dx, dy] = shifts[direction] || [168, 0];
  const tapped = !anchor && Number.isFinite(point?.x) && Number.isFinite(point?.y)
    && Math.abs(point.x) <= 100000 && Math.abs(point.y) <= 100000;
  const base = anchor ? bind(reference(d, anchor, grounding), choice) : { object: tapped ? null : d.objects.at(-1) };
  if (base.error) return askFigures(base.error, "Опорная фигура не определена однозначно; холст не изменён.", [base], ["Относительно какой фигуры?"]);
  const position = tapped ? { x: Math.round(point.x), y: Math.round(point.y) }
    : base.object ? separatePoint(d, { x: base.object.x + dx, y: base.object.y + dy }, dx, dy) : { x: 0, y: 0 };
  if (Math.abs(position.x) > 100000 || Math.abs(position.y) > 100000) {
    return clarify("drawing", "Точка выходит за границы полотна. Выбери другое место.", "Фигура не добавлена.");
  }
  const ordinal = 1 + d.objects.filter((node) => node.kind === kind).length;
  const object = { id: id(scene), kind, ordinal, label: `${shapes[kind].label} ${ordinal}`, ...position };
  d.objects.push(object);
  const prior = base.object?.id || (tapped && d.focus.at(-1));
  d.focus = prior ? [prior, object.id] : [object.id];
  return { ...reply("drawing", base.object ? `Добавил «${object.label}» ${direction || "справа"} от «${base.object.label}».`
    : tapped ? `Поставил «${object.label}» в выбранной точке.` : `Добавил «${object.label}».`, [
    step("intent", "Создать фигуру", shapes[kind].label),
    ...(base.object ? [step("context", `Опора: ${base.object.label}`, `Выбран объект ${base.object.id}; направление — ${direction || "справа"}.`)] : []),
    ...(tapped ? [step("context", "Точка на холсте", `Выбранные координаты: ${position.x}, ${position.y}.`)] : []),
    step("result", object.label, `Объект ${object.id}, координаты (${position.x}, ${position.y}).`),
  ]), placed: tapped };
}

function connectDrawing(scene, pair, grounding, selection, choices) {
  const d = scene.drawing;
  const selected = !pair && selectedObjects(d, selection);
  let refs = pair ? pair.map((part) => reference(d, part, grounding))
    : selected || d.focus.map((value) => ({ object: d.objects.find((node) => node.id === value) }));
  if (!pair && (refs.length !== 2 || refs.some(({ object }) => !object))) {
    const subset = selected?.map(({ object }) => object).filter(Boolean) || [];
    refs = subset.length === 1 ? [{ object: subset[0] }, { options: d.objects.filter((node) => node !== subset[0]) }]
      : Array.from({ length: 2 }, () => ({ options: subset.length ? subset : d.objects }));
    if (!choices.length) return askFigures("Какие две фигуры соединить? Например: «Соедини круг 1 и квадрат 1».",
      "Нужны два однозначно определённых объекта; связи не изменены.", refs, ["Первая фигура", "Вторая фигура"]);
  }
  refs = refs.map((ref, i) => bind(ref, choices[i]));
  const error = refs.find((ref) => ref.error)?.error;
  if (error || refs.length !== 2 || refs.some((ref) => !ref.object)) return askFigures(error || "Какие две фигуры соединить? Например: «Соедини круг 1 и квадрат 1».",
    "Нужны два однозначно определённых объекта; связи не изменены.", refs, ["Первая фигура", "Вторая фигура"]);
  const [a, b] = refs.map((ref) => ref.object);
  if (a.id === b.id) return clarify("drawing", "Укажи две разные фигуры.", `Обе ссылки указывают на ${a.label}.`);
  const exists = d.edges.some(({ from, to }) => (from === a.id && to === b.id) || (from === b.id && to === a.id));
  if (!exists) d.edges.push({ from: a.id, to: b.id });
  d.focus = [a.id, b.id];
  return reply("drawing", exists ? "Эти фигуры уже соединены." : `Соединил «${a.label}» и «${b.label}».`, [
    step("intent", "Соединить фигуры", "Добавление связи между существующими объектами."),
    step("context", `${a.label} → ${b.label}`, choices.length ? "Пара подтверждена кликами на полотне." : pair ? "Фигуры найдены по именам и номерам."
      : selected ? "«Их» — две выделенные фигуры." : "«Их» — пара объектов из последней операции на холсте."),
    step("result", exists ? "Связь уже есть" : "Связь сохранена", `${a.id} → ${b.id}`),
  ]);
}

function editDrawing(scene, size, move, grounding, selection, choice) {
  const d = scene.drawing;
  const target = size ? size[1] || size[4] : move[1];
  const explicit = target && !contextualTarget.test(target);
  const ref = bind(explicit ? reference(d, target, grounding) : contextFigure(d.objects, selection), choice);
  if (!ref.object) {
    return askFigures(ref.error || "Выдели одну фигуру или укажи её имя с номером.", "Холст не изменён: для команды нужно выбрать одну фигуру.",
      [ref], ["Какую фигуру изменить?"]);
  }
  const object = ref.object;
  const context = step("context", object.label, choice ? "Фигура подтверждена на полотне."
    : explicit ? "Фигура найдена по имени." : "Команда ссылается на выделенную фигуру.");
  if (size) {
    const positive = size[2] ? ["больше", "крупнее"].includes(size[2]) : size[3] === "увеличь";
    const before = radiusOf(object);
    const magnitude = size[5] ? Number(size[5]) : 25;
    if (!magnitude || magnitude > (positive ? 200 : 90)) return clarify("drawing", "Укажи процент от 1 до 200 для увеличения или от 1 до 90 для уменьшения.", "Размер не изменён.");
    const after = radiusOf({ radius: Math.round(before * (1 + (positive ? 1 : -1) * magnitude / 100)) });
    if (after === before) return clarify("drawing", "Укажи больший шаг или другое направление изменения размера.", "Размер уже на пределе или шаг меньше единицы холста.");
    object.radius = after;
    return { ...reply("drawing", `Сделал «${object.label}» ${positive ? "больше" : "меньше"}.`, [
      context, step("intent", "Изменить размер", `Относительное изменение: ${positive ? "+" : "−"}${magnitude}%.`),
      step("result", "Размер изменён", `Габарит: ${2 * before} → ${2 * object.radius}. Центр и связи сохранены.`),
    ]), keepView: true };
  }
  const shifts = { правее: [1, 0], вправо: [1, 0], левее: [-1, 0], влево: [-1, 0], выше: [0, -1], вверх: [0, -1], ниже: [0, 1], вниз: [0, 1] };
  const [dx, dy] = shifts[move[2]];
  const gap = move[3] ? Number(move[3]) : 64;
  const x = object.x + dx * gap, y = object.y + dy * gap;
  if (!gap || Math.abs(x) > 100000 || Math.abs(y) > 100000) return clarify("drawing", "Такое смещение выходит за пределы холста.", "Координаты не изменены.");
  const from = `(${object.x}, ${object.y})`;
  Object.assign(object, { x, y });
  return { ...reply("drawing", `Переместил «${object.label}» ${move[2]}.`, [
    context, step("intent", "Сдвинуть фигуру", `Направление: ${move[2]}, шаг: ${gap}.`),
    step("result", "Координаты изменены", `${from} → (${x}, ${y}). Связи сохранены.`),
  ]), keepView: true };
}

const diagramType = /^(?:(?:нарисуй|создай|построй|начерти)(?: мне)?\s+)?(?:диаграмму\s+)?(sequence(?: diagram)?|диаграмм[ауы] последовательности|последовательность|c4(?: c[123])?|c[- ]?level|с4(?: с[123])?|контекстную диаграмму)$/iu;
const diagramExample = "Клиент → API: запрос (можно несколько строк)";
const c4Kinds = { человек: "person", система: "system", контейнер: "container", компонент: "component" };
const c4Levels = { 1: "системный контекст", 2: "контейнеры", 3: "компоненты" };
const unlead = (q) => q.replace(/^(?:(?:а|теперь|и) )+/u, "");
const diagramRequest = (text) => {
  const q = unlead(key(text));
  return q.match(diagramType) || q.replace(/\s+(?:для|про)\s+.+$/u, "").match(diagramType);
};

function links(text) {
  return text.split(/[;\n]+/u).filter((line) => line.trim()).map((line) => {
    const match = line.match(/^\s*(.+?)\s*(?:→|->)\s*([^:]+?)\s*(?::\s*(.+))?\s*$/u);
    return match && [plain(match[1]), plain(match[2]), plain(match[3] || "")];
  });
}

function addLinks(view, model, input) {
  const items = links(input);
  const names = view === "sequence" ? model.people : model.objects.map(({ label }) => label);
  const index = new Map(names.map((name, i) => [key(name), i]));
  if (!items.length || items.some((item) => !item || key(item[0]) === key(item[1]) && view !== "sequence"
    || !index.has(key(item[0])) || !index.has(key(item[1])) || !capped(item[2]))) return clarify(view,
    `Укажи две известные ${view === "sequence" ? "стороны" : "сущности"} и подпись связи: «${view === "sequence" ? diagramExample : "Клиент → Портал: открывает"}».`,
    "Ни одна связь из этой реплики не добавлена: адресаты или подпись не определены.");
  if (model.edges.length + items.length > 40) return clarify(view, "На этой схеме помещается до 40 связей.", "Новые связи не добавлены.");
  for (const [from, to, label] of items) model.edges.push({ from: index.get(key(from)), to: index.get(key(to)), label });
  return reply(view, `Добавил связей: ${items.length}.`, [step("intent", "Добавить связи", items.map(([a, b, label]) => `${a} → ${b}: ${label}`).join("\n")),
    step("context", "Существующие участники", names.join(", "))]);
}

export function isSceneCommand(text, scene, board) {
  const q = unlead(key(text));
  return Boolean(diagramRequest(text)) || undoCommand.test(q) || renameCommand.test(q) || editSize.test(q) || editPosition.test(q) || /^(?:нарисуй|начерти|добавь|соедини|свяжи)(?:\s|$)/u.test(q)
    || /^(?:участники|уровень|название|элементы|сообщения|связи)\s*:/u.test(q)
    || Boolean((scene?.draft || ["sequence", "c4"].includes(board)) && (/→|->/u.test(text) || /^(?:участвуют|участники) /u.test(q)
      || /^(?:[cс]?[123]|первый уровень|второй уровень|третий уровень|отмени схему)$/u.test(q)));
}

export function executeScene(scene, text, grounding = null, board = null, point = null, selection = null, choices = []) {
  const q = unlead(key(text));
  if (undoCommand.test(q)) return !board || board === "drawing" || q.endsWith("рисунка") ? undoDrawing(scene) : null;
  if (renameCommand.test(q)) return renameDrawing(scene.drawing, text, grounding, selection, choices[0]);
  const size = q.match(editSize), move = q.match(editPosition);
  if (size || move) return editDrawing(scene, size, move, grounding, selection, choices[0]);
  if (q === "отмени схему" && scene.draft) {
    const { type } = scene.draft;
    scene.draft = null;
    return reply(type, "Уточнение остановлено. Нарисованное не удалено.", [step("result", "Остановлено", "Другие объекты холста не менялись.")]);
  }
  const diagram = diagramRequest(text);
  if (diagram) {
    const type = /^(?:sequence|диаграмм|последовательность)/u.test(diagram[1]) ? "sequence" : "c4";
    if (scene.draft?.type !== type) scene.draft = { type };
    if (type === "sequence") {
      if (scene.sequence?.people.length) return reply(type, `Sequence открыта. Участники: ${scene.sequence.people.join(", ")}. Каким сообщением продолжить?`, [step("context", "Существующая схема", "Участники и порядок уже сохранены.")]);
      return clarify(type, "Кто участвует? Напиши, например: «Участники: Клиент, API, База».", "Для sequence сначала нужны участники, затем сообщения по порядку.");
    }
    if (scene.c4?.level) return reply(type, `Открыл C${scene.c4.level}. Какие элементы или связи добавить?`, [step("context", "Существующая схема C4", scene.c4.title)]);
    const level = Number(diagram[1].match(/[cс]([123])$/u)?.[1] || 0);
    if (level) scene.c4 = { level, title: "", objects: [], edges: [] };
    return clarify(type, level ? `Что показать на C${level}? Напиши «Название: …».` : "Какой уровень C4? 1 — контекст системы, 2 — контейнеры, 3 — компоненты.",
      "У C4 глубина определяет границы схемы и допустимые типы элементов.");
  }
  const [field, ...parts] = clean(text).split(":");
  const value = parts.join(":").trim();
  const target = scene.draft?.type || (["sequence", "c4"].includes(board) ? board : null);
  if (target === "sequence") {
    const naturalPeople = clean(text).match(/^(?:участники|участвуют)\s+(.+)$/iu)?.[1];
    if (key(field) === "участники" || naturalPeople) {
      const names = (naturalPeople || value).split(/\s*[,;]\s*|\s+и\s+/iu).map(plain).filter(Boolean);
      if (names.length < 2 || names.length > 8 || names.some((name) => !capped(name)) || new Set(names.map(key)).size !== names.length) {
        return clarify(target, "Укажи от 2 до 8 разных участников через запятую.", "Нужны разные имена для линий жизни.");
      }
      if (scene.sequence?.edges.length) return clarify(target, "Участники уже участвуют в сообщениях; продолжи существующую схему.", "Замена участников могла бы оборвать сохранённые связи.");
      scene.sequence = { people: names, edges: [] };
      return reply(target, `Участники на холсте. Какое сообщение первое? Например: «${names[0]} → ${names[1]}: запрос».`, [step("intent", "Создать линии жизни", names.join(" · "))]);
    }
    if (/→|->/u.test(text)) return scene.sequence ? addLinks(target, scene.sequence, key(field) === "сообщения" ? value : text)
      : clarify(target, "Сначала перечисли участников: «Участники: Клиент, API».", "Отправитель и получатель пока не объявлены.");
  }
  if (target === "c4") {
    const level = q.match(/^(?:уровень\s*:\s*)?[cс]?([123])$/u)?.[1] ||
      { "первый уровень": "1", "второй уровень": "2", "третий уровень": "3" }[q];
    if (level) {
      if (scene.c4?.title && scene.c4.level !== Number(level)) return clarify(target, "Уровень текущей схемы уже задан.", "Смена уровня изменила бы смысл существующих элементов.");
      scene.c4 ||= { level: Number(level), title: "", objects: [], edges: [] };
      if (!scene.c4.title) scene.c4.level = Number(level);
      return clarify(target, `C${level} — ${c4Levels[level]}. Укажи «Название: …» для ${level === "3" ? "контейнера" : "системы"}.`, "Без границы неясно, какие элементы находятся внутри.");
    }
    const c4 = scene.c4;
    if (c4 && key(field) === "название" && capped(value)) {
      c4.title = value;
      const kinds = ["человек", "система", ...(c4.level === 1 ? [] : ["контейнер"]), ...(c4.level === 3 ? ["компонент"] : [])];
      if (c4.level === 1 && !c4.objects.some((node) => node.scope)) c4.objects.unshift({ label: value, kind: "system", scope: true });
      else if (c4.level === 1) c4.objects.find((node) => node.scope).label = value;
      return reply(target, `Граница «${value}» задана. Добавь элементы: «Элементы: ${kinds[0]} Клиент; ${kinds.at(-1)} API».`, [step("context", `C${c4.level} · ${c4Levels[c4.level]}`, value)]);
    }
    if (c4?.title && key(field) === "элементы") {
      const parsed = value.split(/\s*;\s*/u).map((part) => part.match(/^(человек|система|контейнер|компонент)\s+(.+)$/iu));
      const minLevel = { person: 1, system: 1, container: 2, component: 3 };
      const used = new Set(c4.objects.map(({ label }) => key(label)));
      const nodes = [];
      for (const item of parsed) {
        const label = item && plain(item[2]);
        const kind = item && c4Kinds[key(item[1])];
        if (!capped(label || "") || minLevel[kind] > c4.level || used.has(key(label)) || c4.objects.length + nodes.length >= 16) {
          return clarify(target, "Проверь вид элемента, уникальность имени и уровень C4.", "Элементы этой команды не добавлены.");
        }
        used.add(key(label));
        nodes.push({ label, kind });
      }
      c4.objects.push(...nodes);
      return reply(target, "Элементы добавлены. Кто с кем связан и зачем? Например: «Клиент → API: отправляет запрос».",
        [step("context", `Уровень C${c4.level}`, c4.title), step("intent", "Добавить элементы", nodes.map(({ label }) => label).join(", "))]);
    }
    if (/→|->/u.test(text)) return c4?.title ? addLinks(target, c4, key(field) === "связи" ? value : text)
      : clarify(target, "Сначала выбери уровень C4, задай название и добавь элементы.", "Связи можно сделать только между уже определёнными элементами.");
  }
  const draw = q.match(/^(?:нарисуй|начерти|добавь)(?: мне)? (?:простой |простую )?(.+)$/u);
  if (draw) {
    const positionFirst = draw[1].match(/^(справа|слева|выше|ниже|над|под)(?: от)? (.+?) ([а-я]+)$/u);
    if (positionFirst) return newShape(scene, positionFirst[3], positionFirst[1], positionFirst[2], grounding, null, choices[0]);
    const shapeFirst = draw[1].match(/^([а-я]+) (справа|слева|выше|ниже|над|под)(?: от)? (.+)$/u);
    if (shapeFirst) return newShape(scene, shapeFirst[1], shapeFirst[2], shapeFirst[3], grounding, null, choices[0]);
    if (shapeOf(draw[1], grounding)) return newShape(scene, draw[1], null, null, grounding, point);
    if (/^(?:справа|слева|выше|ниже|над|под)\s|\s(?:справа|слева|выше|ниже|над|под)\s/u.test(draw[1])) {
      return clarify("drawing", "Укажи вид фигуры и существующую опору: «Нарисуй справа от круга квадрат».", "Пространственная команда разобрана не полностью.");
    }
  }
  const link = q.match(/^(?:соедини|свяжи)(?: (.+))?$/u);
  if (link) {
    if (link[1] === "их" || !link[1]) return connectDrawing(scene, null, grounding, selection, choices);
    const pair = connectionPair(scene.drawing, link[1], grounding);
    if (pair?.length === 2) return connectDrawing(scene, pair, grounding, null, choices);
    return clarify("drawing", "Какие фигуры соединить? Например: «Соедини их» или «Соедини круг 1 и квадрат 1».", "Пара фигур не задана.");
  }
  return null;
}

const stateKey = "active";
let database;
function db() {
  return database ||= new Promise((resolve, reject) => {
    const request = indexedDB.open("digitable-digit-workspace", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("scenes");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("Не удалось открыть хранилище холста."));
  });
}

// Transaction includes the read and mutation so two tabs cannot overwrite one another.
export async function sceneTransaction(namespace, update = null) {
  const connection = await db();
  return new Promise((resolve, reject) => {
    const tx = connection.transaction("scenes", update ? "readwrite" : "readonly");
    const store = tx.objectStore("scenes");
    const key = `${stateKey}:${namespace}`;
    const read = store.get(key);
    let scene, result, failure;
    read.onsuccess = () => {
      try {
        scene = read.result || blankScene();
        result = update?.(scene);
        if (result) store.put(scene, key);
      } catch (error) { failure = error; tx.abort(); }
    };
    tx.oncomplete = () => resolve({ scene, result });
    tx.onabort = () => reject(failure || new Error("Изменение не сохранено на холсте."));
  });
}

export function sceneTurn(scene, result, text, grounding) {
  const turn = { ...result, id: `s${scene.next++}`, text, grounding, sceneRun: true,
    decision: [...(grounding ? [step("language", grounding.grammar, grounding.detail)] : []), ...(result.trace || [])] };
  scene.history = [...scene.history.slice(-49), turn];
  scene.lastRunId = turn.id;
  return turn;
}

export async function runSceneCommand(namespace, text, { board, point, selection, choices, inspect, current } = {}) {
  const state = current || (await sceneTransaction(namespace)).scene;
  if (!isSceneCommand(text, state, board)) return null;
  const grounding = undoCommand.test(unlead(key(text))) ? null : await inspect?.(text);
  const next = await sceneTransaction(namespace, (draft) => {
    const before = structuredClone(draft.drawing);
    const result = executeScene(draft, text, grounding, board, point, selection, Array.isArray(choices) ? choices : []);
    if (!result) return null;
    if (result.view === "drawing" && result.status === "scene" && !result.undo &&
      (JSON.stringify(before.objects) !== JSON.stringify(draft.drawing.objects) || JSON.stringify(before.edges) !== JSON.stringify(draft.drawing.edges))) {
      draft.drawingUndo = [...(draft.drawingUndo || []).slice(1 - undoLimit), { drawing: before, command: text }];
    }
    draft.lastView = result.view;
    placeArtifacts(draft);
    return sceneTurn(draft, result, text, grounding);
  });
  return next.result ? next : null;
}
