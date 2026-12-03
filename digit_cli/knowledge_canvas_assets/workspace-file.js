// The .digit document format contains data only, never executable actions or credentials.
export const documentLimit = 2 * 1024 * 1024;
const format = "digitable.canvas";
const shapeKinds = new Set(["circle", "square", "outline"]);
const elementKinds = new Set(["person", "system", "container", "component"]);
const invalid = (field) => { throw new Error(`Не удалось открыть .digit: проверь поле «${field}».`); };
const string = (value, max, field, optional = false) => typeof value === "string" && value.length <= max
  && (optional || value.trim()) ? value : invalid(field);
const integer = (value, min, max, field) => Number.isInteger(value) && value >= min && value <= max ? value : invalid(field);
const items = (value, max, field) => Array.isArray(value) && value.length <= max ? value : invalid(field);
const unique = (values, field) => { if (new Set(values).size !== values.length) invalid(field); };
const fold = (value) => value.normalize("NFC").trim().toLocaleLowerCase("ru").replaceAll("ё", "е").replace(/\s+/gu, " ");

function drawing(value) {
  const objects = items(value?.objects, 100, "фигуры").map((object) => {
    if (!object || typeof object.id !== "string" || !/^o[1-9]\d{0,7}$/u.test(object.id) || !shapeKinds.has(object.kind)) invalid("фигура");
    const { id, kind } = object;
    return { id, kind, ordinal: integer(object.ordinal, 1, 100, "номер фигуры"),
      label: string(object.label, 48, "имя фигуры"), x: integer(object.x, -100000, 100000, "координата X"),
      y: integer(object.y, -100000, 100000, "координата Y"),
      ...(object.radius === undefined ? {} : { radius: integer(object.radius, 12, 144, "радиус") }) };
  });
  unique(objects.map(({ id }) => id), "идентификаторы фигур");
  unique(objects.map(({ label }) => fold(label)), "имена фигур");
  unique(objects.map(({ kind, ordinal }) => kind + ":" + ordinal), "номера фигур");
  const ids = new Set(objects.map(({ id }) => id));
  const edges = items(value.edges, 4950, "связи фигур").map((edge) => {
    if (!edge || edge.from === edge.to || !ids.has(edge.from) || !ids.has(edge.to)) invalid("связь фигуры");
    return { from: edge.from, to: edge.to };
  });
  unique(edges.map(({ from, to }) => [from, to].sort().join(":")), "повторяющиеся связи");
  const focus = Array.isArray(value.focus) ? value.focus.filter((id) => ids.has(id)).slice(-2) : [];
  return { objects, edges, focus };
}

function links(value, count) {
  return items(value, 40, "стрелки схемы").map((edge) => ({
    from: integer(edge?.from, 0, count - 1, "начало стрелки"),
    to: integer(edge?.to, 0, count - 1, "конец стрелки"),
    label: string(edge?.label, 128, "подпись стрелки"),
  }));
}

function sequence(value) {
  if (value === null) return null;
  const people = items(value?.people, 8, "участники").map((name) => string(name, 128, "имя участника"));
  if (people.length < 2) invalid("участники sequence");
  unique(people.map(fold), "имена участников");
  return { people, edges: links(value.edges, people.length) };
}

function c4(value) {
  if (value === null) return null;
  const level = integer(value?.level, 1, 3, "уровень C4");
  const objects = items(value.objects, 16, "элементы C4").map((item) => {
    if (!item || !elementKinds.has(item.kind)) invalid("тип элемента C4");
    if ((item.kind === "container" && level < 2) || (item.kind === "component" && level < 3)) invalid("уровень элемента C4");
    return { kind: item.kind, label: string(item.label, 128, "элемент C4"), ...(item.scope === true ? { scope: true } : {}) };
  });
  unique(objects.map(({ label }) => fold(label)), "имена C4");
  return { level, title: string(value.title, 128, "название C4"), objects, edges: links(value.edges, objects.length) };
}

function proof(value) {
  if (value === null) return null;
  const inputs = items(value?.inputs, 32, "посылки").map((text) => string(text, 1200, "посылка"));
  if (!inputs.length) invalid("посылки");
  return { assertion: string(value.assertion, 1200, "вывод"), inputs };
}

export function readDocument(value) {
  if (value?.format !== format || value.version !== 1) invalid("формат или версия");
  const notes = items(value.notes, 200, "заметки").map((item) => ({
    body: string(item?.body, 6000, "заметка"), source: string(item?.source, 256, "источник"),
    ...(item.term === undefined ? {} : { term: string(item.term, 120, "название понятия") }),
  }));
  return { format, version: 1, title: string(value.title, 160, "название"),
    drawing: drawing(value.drawing), sequence: sequence(value.sequence), c4: c4(value.c4),
    proof: proof(value.proof), notes };
}

export function writeDocument(scene, title, notes) {
  const certificate = scene.proof;
  const witness = certificate?.inputs?.length ? certificate.inputs : [...new Set(
    [certificate?.support, certificate?.opposite].filter(Boolean).flatMap(({ initial, arrows }) =>
      [initial, ...arrows].map(({ text }) => text)))];
  return readDocument({ format, version: 1, title, drawing: scene.drawing, sequence: scene.sequence,
    c4: scene.c4?.title ? scene.c4 : null,
    proof: witness.length ? { inputs: witness, assertion: certificate.assertion } : scene.proofInput || null,
    notes: notes.map(({ source, body, term }) => ({ source, body, ...(term ? { term } : {}) })),
  });
}
