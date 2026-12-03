"use strict";

(() => {
  const asset = (path) => fetch(new URL(path, document.baseURI)).then((response) => {
    if (!response.ok) throw new Error("Не удалось загрузить публичный файл Digit.");
    return response;
  });
  const data = asset("catalog.json").then((response) => response.json());
  let reader;
  const flang = () => reader ||= import("./flang-reader.js").then((module) => module.readingForPage);
  const read = async (text) => JSON.parse(JSON.stringify((await flang())(text, [])));
  const key = (text) => text.normalize("NFC").toLowerCase().replaceAll("ё", "е").trim().replace(/[.!?]+$/, "").replace(/\s+/gu, " ");
  const short = (text, max) => Array.from(text).slice(0, max).join("");
  const terms = (text) => new Set(key(text).match(/[\p{L}\p{N}]+/gu) || []);
  const origin = "https://courses.digitable.life";
  const nameTerm = "Моё имя";
  const sourceDefault = "Добавлено из диалога";
  const layoutId = "public-browser-v1";
  const version = document.body.dataset.canvasBuild || "";
  const sceneEngine = () => import(`./workspace-scene.js${version ? `?v=${version}` : ""}`);
  const localDialogue = () => import("./dialogue-local.js");
  const unknown = { status: "clarify", reply: "Не нашёл ответ. Попробуй «Найди в курсах …» или «Какие навыки есть?»." };
  const db = new Promise((resolve, reject) => {
    const request = indexedDB.open("digitable-digit-demo", 1);
    request.onupgradeneeded = () => {
      for (const name of ["notes", "dialogue"]) request.result.createObjectStore(name, { keyPath: "id", autoIncrement: true });
    };
    request.onerror = () => reject(new Error("Не удалось открыть хранилище браузера."));
    request.onsuccess = () => resolve(request.result);
  });

  async function store(name, fn, mode = "readonly") {
    const connection = await db;
    return new Promise((resolve, reject) => {
      const transaction = connection.transaction(name, mode);
      const result = fn(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(result.result);
      transaction.onabort = () => reject(new Error("Браузер не смог сохранить или прочитать запись."));
    });
  }

  let worker, sequence = 0;
  const messages = new Map();
  function corpus(action, args = {}) {
    if (!worker) {
      worker = new Worker(new URL("corpus-worker.js", document.baseURI));
      worker.onmessage = ({ data: { id, error, result } }) => {
        const request = messages.get(id);
        if (!request) return;
        messages.delete(id);
        if (error) request.reject(new Error(error)); else request.resolve(result);
      };
      worker.onerror = () => {
        for (const request of messages.values()) request.reject(new Error("Не удалось открыть публичный корпус."));
        messages.clear();
        worker.terminate();
        worker = null;
      };
    }
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      messages.set(id, { resolve, reject });
      worker.postMessage({ id, action, ...args });
    });
  }

  function cardsFor(d, params) {
    const { group = "all", q = "", section = "", track = "", topic = "", offset = 0 } = params;
    const items = d.entries.filter((item) => (group === "all" || group === item.group || (group === "skills" && item.group === "creative"))
      && (!section || section === item.section) && (!track || track === item.track)
      && (!topic || d.cards[item.node].topics?.includes(topic)));
    const tokens = terms(q);
    const ranked = tokens.size ? items.map((item) => {
      const card = d.cards[item.node];
      const score = (target) => [...terms(target)].filter((word) => tokens.has(word)).length;
      return { item, score: (key(item.title).includes(key(q)) ? 18 : 0) + score(item.title) * 7
        + score(item.node) * 3 + score(card.description) * 2 + score(card.category) };
    }).filter((entry) => entry.score).sort((a, b) => b.score - a.score).map((entry) => entry.item) : items;
    return { total: ranked.length, offset: Number(offset), limit: 24, entries: ranked.slice(+offset, +offset + 24).map((item) => d.cards[item.node]) };
  }

  const option = (card) => ({ label: card.title, node: card.node, catalog: true });
  const matchTopic = (d, subject) => {
    const courses = d.entries.filter((item) => item.group === "courses" && d.cards[item.node].description);
    const exact = courses.filter((item) => key(item.title) === subject);
    const hits = exact.length ? exact : courses.filter((item) => item.node.startsWith("course-track:") && key(item.title.split(":")[0]) === subject);
    const unique = new Map(hits.map((item) => [d.cards[item.node].url, d.cards[item.node]]));
    return unique.size === 1 ? unique.values().next().value : null;
  };

  const notes = () => store("notes", (items) => items.getAll());
  const recentTurn = async () => (await store("dialogue", (items) => items.openCursor(null, "prev")))?.value;
  const noteOption = (note) => ({ label: "Источник: " + note.source, node: "definition:" + note.id });
  async function define(term, definition, source) {
    if (!term.trim() || !definition.trim() || term.length > 120 || definition.length > 4000) throw new Error("Укажи название и определение.");
    const note = { term, definition, source, body: `${term} — ${definition}`, flang: null };
    const id = await store("notes", (items) => items.add(note), "readwrite");
    return { status: "saved", definition_id: id, reply: term === nameTerm ? `Запомнил: тебя зовут ${definition}.` : `Сохранил «${term}».`,
      topic: term === nameTerm ? definition : term, options: [noteOption({ ...note, id })] };
  }

  async function findSubject(d, text, explicit, grounding, trace, mode = "definition") {
    const subject = key(text).replace(/^[«"`]+|[»"`]+$/gu, "");
    const knowledge = await localDialogue();
    if (mode === "definition") {
      const memory = (await notes()).reverse();
      const own = memory.find((note) => note.term === nameTerm);
      if (own && key(own.definition) === subject) return { status: "identity", reply: `${own.definition} — твоё имя.`,
        topic: own.definition, options: [noteOption(own)] };
      const found = memory.find((note) => note.term && key(note.term) === subject);
      if (found) return { status: "definition", reply: found.body, topic: found.term, options: [noteOption(found)], understood: ["Вопрос о понятии"] };
      const domain = knowledge.domainDefinition(subject);
      if (domain && (explicit || domain.topic === subject)) return domain;
    }
    const concept = knowledge.courseConcept(subject, grounding, await recentTurn(), mode);
    if (concept?.ambiguous) {
      if (!explicit) return null;
      trace.push({ kind: "context", title: "Значение не уточнено", detail: `«${concept.ambiguous}» имеет несколько значений. Предыдущая реплика не задаёт нужную область.` });
      return { status: "clarify", reply: "Ты про категории в математике или про группы, на которые делят предметы?" };
    }
    if (concept) {
      if (concept.context) trace.push({ kind: "context", title: "Контекст предыдущей реплики",
        detail: `«${concept.context.text}» → ${concept.label} в теории категорий.`, excerpt: concept.context.reply });
      const evidence = await corpus("citation", { path: concept.path, heading: concept.heading, marker: concept.marker });
      if (evidence) return { status: mode === "examples" ? "examples" : "definition", concept: concept.id, topic: concept.label,
        reply: concept.reply, understood: [mode === "examples" ? "Примеры из Courses" : "Объяснение по Courses"],
        source: { label: evidence.title, url: origin + concept.path },
        proof: { title: concept.heading, detail: "Краткое объяснение по этому разделу Courses.", excerpt: short(evidence.text, 1800) } };
      trace.push({ kind: "check", title: "Источник не подтверждён", detail: `Проверяемый фрагмент в разделе «${concept.heading}» отсутствует.` });
    }
    if (mode === "examples") return { status: "clarify", reply: `Не нашёл подтверждённых примеров для «${subject}». Уточни область или найди материалы в Courses.` };
    const card = matchTopic(d, subject);
    if (card) return { status: "evidence", reply: `Описание материала «${card.title}» (не определение термина): ${card.description}`,
      understood: ["Описание из Digitable Courses"], source: { label: "Источник: Digitable Courses", url: card.url }, options: [option(card)] };
    if (!explicit) return null;
    const result = await evidence(subject, true);
    if (!result) trace.push({ kind: "check", title: "Прямое определение не найдено",
      detail: `В локальных заметках и Courses нет подтверждённого определения для «${subject}». Простое совпадение слов не считается ответом.` });
    return result || { status: "clarify", reply: `Для «${subject}» пока нет подтверждённого ответа.`, offer_term: subject };
  }

  async function evidence(query, direct = false) {
    const hit = await corpus("search", { query, direct });
    if (!hit) return null;
    return { status: "evidence", reply: `${direct ? "Определение" : "Фрагмент"} из раздела «${hit.heading}»: ${short(hit.text, 480)}`,
      source: { label: hit.title, url: origin + hit.path }, understood: [direct ? "Прямое определение в Courses" : "Поиск по текстам Courses"],
      proof: { title: hit.heading, detail: `Поисковые слова: ${hit.terms.join(", ")}. ${direct ? "Фрагмент начинается с определения термина." : "Совпадение по словам, не проверка факта."}`,
        excerpt: short(hit.text, 750) } };
  }

  const shapes = { круг: ["circle", true], окружность: ["circle", false], квадрат: ["square", true] };
  const aliases = { навык: "skills", навыки: "skills", инструмент: "tools", инструменты: "tools", утилиту: "tools",
    курс: "courses", курсы: "courses", материал: "courses", материалы: "courses" };
  const operators = { "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => a / b };
  const absolute = (card) => new URL(card.url).pathname;

  const negate = (term) => term.startsWith("не ") ? term.slice(3) : "не " + term;
  const base = (term) => term.replace(/^не /u, "");
  function countermodel(subject, predicate, facts, rules) {
    const names = [...new Set([subject, ...facts.map(([name]) => name)])].sort();
    const predicates = [...new Set([predicate, ...facts.map(([, term]) => term), ...rules.flatMap(([a, b]) => [a, b])].map(base))].sort();
    if (predicates.length > 10 || names.length > 12) return null;
    const bits = new Map(predicates.map((term, i) => [term, 1 << i]));
    const holds = (term, values) => Boolean(values & bits.get(base(term))) !== term.startsWith("не ");
    const model = [];
    for (const name of names) {
      const required = facts.filter(([who]) => who === name).map(([, term]) => term);
      if (name === subject) required.push(negate(predicate));
      let values = 0;
      const limit = 1 << bits.size;
      while (values < limit && !(required.every((term) => holds(term, values))
        && rules.every(([a, b]) => !holds(a, values) || holds(b, values)))) values++;
      if (values === limit) return null;
      model.push({ name, true: predicates.filter((term) => holds(term, values)), false: predicates.filter((term) => !holds(term, values)) });
    }
    return model;
  }

  async function infer(assertion, premises = null, implicit = false) {
    assertion = assertion.trim().replace(/[.!?]+$/u, "");
    const parse = (form) => form.replace(/^\[\d+\]\s+/u, "");
    const atom = /^(не )?([а-яё-]+)\(([а-яё-]+)\)$/iu;
    const rule = /^все ([a-z]): если (не )?([а-яё-]+)\(\1\), то (не )?([а-яё-]+)\(\1\)$/iu;
    const sentences = (await read(assertion)).sentences;
    const status = (reply, options = [], proofGraph = null) => ({ status: "inference", reply, options, proofGraph, understood: ["Проверка по графу · Flang"] });
    const goal = sentences.length === 1 && sentences[0].status === "read" && sentences[0].forms.length === 1 && parse(sentences[0].forms[0]).match(atom);
    if (!goal) return implicit ? null : status("Flang пока не смог разобрать это как утверждение об одном объекте.");
    const accepted = new Map(), rules = [], unread = [], facts = [];
    const fromInput = premises !== null;
    const inputs = fromInput ? Array.isArray(premises)
      ? await Promise.all(premises.map(async (text) => {
        const { sentences } = await read(text);
        return { body: text, sentence: sentences.length === 1 && !text.includes("?") ? sentences[0] : { status: "unread", text } };
      }))
      : premises.includes("?") ? [{ body: premises, sentence: { status: "unread", text: premises } }]
      : (await read(premises)).sentences.map((sentence) => ({ body: sentence.text, sentence }))
      : await notes();
    for (const [index, note] of inputs.entries()) {
      if (!fromInput && note.body.includes("?")) continue;
      for (const sentence of fromInput ? [note.sentence] : note.flang?.sentences || []) {
        if (sentence.status !== "read" || sentence.forms.length !== 1) {
          if (fromInput) unread.push(note.body);
          continue;
        }
        const form = parse(sentence.forms[0]);
        const source = note.id ? { label: `Источник: ${note.source}`, node: `note:${note.id}` } : null;
        const premise = { form, source, text: fromInput ? note.body : sentence.text || form, ...(fromInput ? { inputIndex: index } : {}) };
        const one = form.match(atom), arrow = form.match(rule);
        if (one) facts.push([one[3], (one[1] || "") + one[2]]);
        if (one?.[3] === goal[3]) accepted.set((one[1] || "") + one[2], { initial: premise, arrows: [] });
        if (arrow) rules.push([(arrow[2] || "") + arrow[3], (arrow[4] || "") + arrow[5], premise]);
        if (fromInput && !one && !arrow) unread.push(note.body);
      }
    }
    if (implicit && !accepted.size && !rules.length) return null;
    const hasSubject = Boolean(accepted.size);
    for (let count = 0; count <= rules.length; count += 1) {
      let grew = false;
      for (const [from, to, assumption] of rules) {
        if (accepted.has(from) && !accepted.has(to)) {
          const prior = accepted.get(from);
          accepted.set(to, { initial: prior.initial, arrows: [...prior.arrows, { ...assumption, from, to }] });
          grew = true;
        }
      }
      if (!grew) break;
    }
    const predicate = (goal[1] || "") + goal[2];
    let support = accepted.get(predicate), opposite = accepted.get(negate(predicate));
    const winning = support || opposite;
    if (winning && !(support && opposite)) {
      const contested = [winning.initial.form.split("(")[0], ...winning.arrows.map(({ to }) => to)]
        .find((term) => accepted.has(negate(term)));
      if (contested) {
        support = winning;
        opposite = accepted.get(negate(contested));
      }
    }
    const sources = [...new Map([support, opposite].filter(Boolean).flatMap(({ initial, arrows }) => [initial, ...arrows])
      .map(({ source }) => source).filter(Boolean).map((item) => [item.node, item])).values()];
    const complete = support && opposite ? "conflict" : support ? "proven" : opposite ? "opposite" : "unproven";
    const localContext = fromInput ? { inputs: inputs.map(({ body }) => body) } : {};
    if (fromInput && complete === "unproven") Object.assign(localContext, {
      diagnostic: unread.length ? "Не все посылки разобраны — неизвестные места отмечены."
        : hasSubject ? "Из посылок об объекте нет цепочки правил к требуемому предикату."
        : "Не нашёл исходного утверждения об объекте.",
      counterexample: unread.length ? null : countermodel(goal[3], predicate, facts, rules),
    });
    return status(support && opposite ? "Посылки противоречат друг другу." : support ? `Да, из ${premises ? "посылок" : "записей"} следует: «${assertion}».`
      : opposite ? "Посылки подтверждают обратное." : "Из разобранных посылок это не следует.", sources, {
      verdict: complete, assertion, subject: goal[3], support: support || null, opposite: opposite || null, unread, ...localContext,
    });
  }

  async function languageEvidence(text, d) {
    let grounding, definitions = [];
    if (/[а-яё]/iu.test(text) && window.Az) try {
      const { inspectUtterance } = await import("./utterance-evidence.js");
      definitions = (await notes()).filter((note) => note.term);
      grounding = await inspectUtterance(text, d.entries.map((entry) => ({
        ...entry, source: entry.group === "courses" ? "Digitable Courses" : "Каталог Digit",
      })), definitions.map((note) => ({
        title: note.term, node: `definition:${note.id}`, source: note.source,
      })));
    } catch (error) {
      console.warn("Digit: unavailable language evidence", error);
      grounding = { grammar: "Разбор сейчас недоступен", tokens: [] };
    }
    return { grounding, definitions };
  }

  async function answer(text, d, voice) {
    const { grounding, definitions } = await languageEvidence(text, d);
    const trail = [];
    const { socialTurn, unfinishedVoice } = await localDialogue();
    const social = socialTurn(text, grounding);
    let result = social || await route(text, d, voice, grounding, trail);
    if (result.status === "confirm-voice") return result;
    if (voice && result === unknown && unfinishedVoice(text, grounding)) return { status: "voice-fragment", grounding };
    const targets = new Set(grounding?.tokens.flatMap((token) =>
      token.readings.flatMap((reading) => reading.targets.map((target) => target.node))));
    const personal = new Map(definitions.map((note) => ["definition:" + note.id, note]));
    const candidates = [...targets].filter((node) => personal.has(node)).slice(0, 5).map((node) => ({
      label: personal.get(node).term + " · " + personal.get(node).source, node,
    }));
    if (result === unknown && candidates.length) result = { ...unknown,
      reply: "Не понял вопрос целиком. Нашёл только эти связанные заметки:", options: candidates };
    const { proof, ...reply } = result;
    const decision = [{ kind: "input", title: text, detail: voice ? "Распознанная реплика с микрофона." : "Введённый текст." },
      { kind: "language", title: result.proofGraph ? "Посылки и цель проверены отдельно" : grounding?.grammar || "Без разбора Flang",
        detail: result.proofGraph ? "Цепочка взята из логических форм отдельных предложений Flang, а не из общего разбора всей реплики."
          : [grounding?.detail, grounding ? "Разбор даёт языковые признаки, но сам не выбирает ответ." : "Языковых признаков для этой реплики нет."].filter(Boolean).join(" · ") }];
    if (!trail.length) decision.push({ kind: "intent", title: social?.understood.join(" · ") || "Нет однозначного действия",
      detail: social ? "Сработало правило речевого контакта: по словам и их леммам, независимо от полноты синтаксического дерева."
        : "Ни одно правило диалога или навыка не выбрало действие." });
    decision.push(...trail);
    if (result.source || result.options?.length) decision.push({ kind: "source", title: proof?.title || result.source?.label || "Связанные записи",
      detail: proof?.detail || (result.source ? "Источник выбранной справочной записи." : result.options.map((item) => item.label).join(" · ")),
      excerpt: proof?.excerpt, ref: result.source });
    decision.push({ kind: "result", title: result.status === "clarify" ? "Уточнение или отказ" : "Ответ Digit", detail: result.reply });
    return { ...reply, grounding, decision };
  }

  async function route(text, d, voice, grounding, trace) {
    const q = key(text).replace(/^а /, "");
    if (voice && /^запомни(?:[ :：]|$)/u.test(q)) {
      return { status: "confirm-voice", reply: "Чтобы сохранить запись, проверь текст и нажми «Отправить»." };
    }
    const body = text.trim().replace(/^(?:разбери(?: текст)?|силлогизм|проверь(?: вывод)?|докажи)\s*[:：]\s*/iu, "");
    const saving = /^запомни\s*(?:[：:]|текст(?=\s|[:：]|$))/iu.test(body);
    const syllogism = !saving && body.match(/^([\s\S]+?[.;!])\s*(?:следовательно|значит|вывод)\s*[,：:]?\s*(.+)$/iu);
    if (syllogism) {
      trace.push({ kind: "intent", title: "Проверить силлогизм", detail: "До вывода — посылки текущей реплики; сохранённая база не смешивается с ними." });
      return infer(syllogism[2], syllogism[1]);
    }
    const candidate = !saving && body.match(/^([\s\S]+[.;!])\s*([^.;!?]+\?)$/u);
    if (candidate) {
      const localProof = await infer(candidate[2], candidate[1], true);
      if (localProof) {
        trace.push({ kind: "intent", title: "Проверить вывод из текста", detail: "Flang распознал утверждение в последнем вопросе и посылки перед ним." });
        return localProof;
      }
    }
    if (/^силлогизм(?:[ :：]|$)/u.test(q)) {
      trace.push({ kind: "check", title: "Нужны посылки и вывод", detail: "Раздели посылки точками и начни вывод словом «Следовательно»." });
      return { status: "clarify", reply: "Напиши, например: «Все люди смертны. Сократ — человек. Следовательно, Сократ смертен»." };
    }
    const routes = [
      ["Разбор текста", /^(разбери(?: текст)?|запомни текст)\s*[:：]\s*([\s\S]+)$/iu, async ([, action, body]) => {
        const textReading = await read(body);
        const saved = key(action) === "запомни текст";
        const id = saved ? await store("notes", (items) => items.add({
          body, source: "Заметка с полотна", flang: textReading,
        }), "readwrite") : null;
        const sentences = textReading.sentences;
        const parsed = sentences.filter((item) => item.status === "read").length;
        return { status: "text-reading", textReading, reply: (saved ? "Текст сохранён" : "Текст не сохранён в знания")
          + ". Разобрано предложений: " + parsed + " из " + sentences.length + ".",
        options: saved ? [{ label: "Открыть заметку", node: "note:" + id }] : [] };
      }, text.trim()],
      ["Запись в память", /^запомни\s*[:：]\s*([\s\S]+)$/iu, async ([, value]) => {
        const name = value.match(/^(?:(?:меня зовут|мо[её] имя)\s*(?:[-–—:]\s*)?|я\s*(?:[-–—]\s*)?это\s+)([\p{L} -]{2,80})[.!]?$/iu)
          || value.match(/^([\p{L} -]{2,80}?)\s*[-–—]\s*это я[.!]?$/iu);
        if (name) return define(nameTerm, name[1].trim(), sourceDefault);
        const [title, body] = value.split(/\s+[-–—]\s+/u);
        return title && body ? define(title.trim(), body.trim(), sourceDefault)
          : { status: "clarify", reply: "Напиши «Запомни: понятие — определение» или «Запомни: меня зовут …»." };
      }, text.trim()],
      ["Проверка имени", /^(?:как меня зовут|какое у меня имя|мое имя|что такое я|чье это имя)$/u, async ([question]) => {
        const own = (await notes()).reverse().find((item) => item.term === nameTerm);
        if (!own) return { status: "identity", reply: "Твоего имени я пока не знаю." };
        if (question === "чье это имя") {
          const previous = await recentTurn();
          if (!previous?.topic || key(previous.topic) !== key(own.definition)) return { status: "identity", reply: "О каком имени ты спрашиваешь?" };
        }
        return { status: "identity", reply: `Тебя зовут ${own.definition}.`, topic: own.definition, options: [noteOption(own)] };
      }],
      ["Генерация SVG", /^(?:нарисуй|начерти)(?: мне)? (?:простой |простую )?(круг|окружность|квадрат)$/u, ([, shape]) => ({
        status: "drawing", reply: `Вот ${shape}.`, understood: ["Рисование · SVG"], drawing: { shape: shapes[shape][0], filled: shapes[shape][1] },
      })],
      ["Вычисление", /^(?:посчитай[ :]+)?(-?\d+(?:[.,]\d+)?)\s*([+\-*/×÷])\s*(-?\d+(?:[.,]\d+)?)(?:\s*=)?$/u,
        ([, left, op, right]) => {
          const answer = operators[({ "×": "*", "÷": "/" })[op] || op](Number(left.replace(",", ".")), Number(right.replace(",", ".")));
          return { status: "calculation", reply: Number.isFinite(answer) ? `${left} ${op} ${right} = ${Number(answer.toPrecision(14))}` : "Результат не определён.",
            understood: ["Арифметика"] };
        }],
      ["Поиск по Courses", /^(?:найди|поищи) в (?:курсах|материалах)[ :]+(.+)$/u, async ([, query]) => (await evidence(query)) || { status: "clarify", reply: "В текстах Courses нет совпадений по запросу." }],
      ["Проверка утверждения", /^(?:(?:верно|правда|следует) ли|проверь|докажи)\s*,\s*что (.+)$/u, ([, statement]) => infer(statement)],
      ["Запрос определения", /^(?:что такое|кто такой|кто такая|что за|определение) (.+)$/u,
        ([, subject]) => findSubject(d, subject, true, grounding, trace)],
      ["Запрос определения", /^(.+?) (?:что такое|кто такой|кто такая) (.+)$/u, ([, first, subject]) =>
        first === subject ? findSubject(d, subject, true, grounding, trace) : null],
      ["Запрос определения", /^(.+?)(?:\s*[-–—]\s*|\s+)(?:это|что это)$/u,
        ([, subject]) => findSubject(d, subject, true, grounding, trace)],
      ["Запрос примеров", /^(?:какие бывают|примеры|какие есть) (.+)$/u,
        ([, subject]) => findSubject(d, subject, true, grounding, trace, "examples")],
      ["Запрос примеров", /^какие (.+) бывают$/u,
        ([, subject]) => findSubject(d, subject, true, grounding, trace, "examples")],
      ["Список навыков", /^(?:какие навыки есть|какие навыки|что ты умеешь)$/u, () => ({ status: "catalog", reply: "Навыки и утилиты лежат в каталоге.",
        options: d.groups.map(({ title, node }) => ({ label: title, node })) })],
      ["Поиск по каталогу", /^(?:найди|покажи|открой) ([\p{L}]+)(?:[: ]+(.+))?$/u, ([, word, query = ""]) => {
        const category = aliases[word];
        if (!category) return null;
        const creative = category === "skills" && /рисован|дизайн|иллюстрац/u.test(query);
        const group = creative ? "creative" : category;
        const result = cardsFor(d, { group, q: creative ? "" : query.replace(/^(?:по|для|про) /u, "") });
        return { status: "catalog", reply: result.total ? `Нашёл ${result.total} записей.` : "Совпадений нет.",
          options: [...result.entries.slice(0, 6).map(option), { label: "Открыть раздел", node: `catalog:${group}` }] };
      }],
      ["Открытие навыка", /^(?:открой навык )?[«"`]?([a-z0-9-]+)[»"`]?$/u, ([, name]) => {
        const card = d.cards[`bundled:${name}`];
        return card ? { status: "catalog", reply: `Открываю навык «${card.title}».`, catalog_node: card.node, options: [option(card)] } : null;
      }],
    ];
    for (const [label, pattern, handler, input = q] of routes) {
      const match = input.match(pattern);
      if (match) {
        const result = await handler(match);
        if (result) {
          trace.unshift({ kind: "intent", title: label, detail: match.slice(1).filter(Boolean).join(" · ") || match[0] });
          return result;
        }
      }
    }
    if (/^[\p{L}\p{N}-]+(?: [\p{L}\p{N}-]+){0,3}$/u.test(q)) {
      const direct = await findSubject(d, q, false, grounding, trace);
      if (direct) {
        trace.unshift({ kind: "intent", title: "Точное название понятия", detail: q });
        return direct;
      }
    }
    return unknown;
  }

  async function request(path, body) {
    const url = new URL(path, "https://digit.invalid/");
    const params = Object.fromEntries(url.searchParams);
    const d = await data;
    switch (url.pathname) {
      case "/graph": {
        const [memory, history] = await Promise.all([notes(), store("dialogue", (items) => items.getAll())]);
        return { notes: memory, definitions: memory.filter((note) => note.term).map((note) => ({ ...note, body: note.definition, note_id: note.id })),
          facts: [], skills: [], runs: [], mcp: [], mcp_runs: [], mcp_links: [], flang_ready: true,
          layout_id: layoutId, dialogue: history.slice(-50), catalog_groups: d.groups, course_corpus: d.corpus };
      }
      case "/catalog": {
        if (params.expand === "all") return { entries: d.entries };
        if (!params.node) return cardsFor(d, params);
        const card = d.cards[params.node];
        if (!card) throw new Error("Карточка не найдена.");
        const result = { ...card };
        if (card.guide_file) result.guide = await (await asset(card.guide_file)).text();
        if (card.group === "courses") result.text_sections = await corpus("sections", { path: absolute(card) });
        return result;
      }
      case "/course-text": {
        const card = d.cards[params.node];
        if (card?.group !== "courses") throw new Error("Это не учебный материал.");
        const page = await corpus("section", { path: absolute(card), heading: params.heading, offset: +(params.offset || 0) });
        if (params.flang === "1" && page.passages.length) page.flang = await read(page.passages[0]);
        return { ...page, url: card.url };
      }
      case "/dialogue": {
        const text = body.text.trim();
        if (!text || text.length > 1200) throw new Error("Пустое или слишком длинное сообщение.");
        const { runSceneCommand } = await sceneEngine();
        const doc = typeof body.namespace === "string" && body.namespace.startsWith(layoutId + ":doc:")
          && /^[a-f0-9-]{36}$/u.test(body.namespace.slice(layoutId.length + 5)) ? body.namespace : layoutId;
        const sceneRun = await runSceneCommand(doc, text, { board: body.board, point: body.point, selection: body.selection, choices: body.choices,
          inspect: async (value) => (await languageEvidence(value, d)).grounding });
        if (sceneRun) return sceneRun.result;
        if (doc !== layoutId && /^запомни(?:[ :：]|$)/u.test(key(text))) {
          return { text, status: "clarify", reply: "Чтобы сохранить только в этой копии, выбери «Добавить текст» в меню полотна." };
        }
        const result = { text, ...await answer(text, d, body.voice === true) };
        if (result.status === "confirm-voice" || result.status === "voice-fragment") return result;
        if (doc !== layoutId) return result;
        result.id = await store("dialogue", (items) => items.add(result), "readwrite");
        return result;
      }
      case "/proof-check": {
        const { assertion, inputs } = body;
        if (typeof assertion !== "string" || !assertion.trim() || assertion.length > 1200 || !Array.isArray(inputs)
          || !inputs.length || inputs.length > 32 || inputs.some((item) => typeof item !== "string" || !item.trim() || item.trim().length > 1200)) {
          throw new Error("Нужны утверждение и от 1 до 32 непустых посылок, до 1200 знаков каждая.");
        }
        return infer(assertion, inputs.map((item) => item.trim()));
      }
      case "/define": return define(body.term.trim(), body.definition.trim(), body.source || "Личная заметка");
      case "/remember": {
        const text = body.text.trim();
        if (!text || text.length > 6000) throw new Error("Пустая или слишком длинная заметка.");
        const reading = await read(text);
        const id = await store("notes", (items) => items.add({ body: text, source: body.source || "Личная заметка", flang: reading }), "readwrite");
        return { note_id: id, flang: reading };
      }
      default: throw new Error("В браузерном демо не запускаются команды ОС и MCP.");
    }
  }

  window.digitBrowser = { request, inspect: async (text) => (await languageEvidence(text, await data)).grounding };
})();
