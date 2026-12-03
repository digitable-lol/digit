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
  const noteOption = (note) => ({ label: "Источник: " + note.source, node: "definition:" + note.id });
  async function define(term, definition, source) {
    if (!term.trim() || !definition.trim() || term.length > 120 || definition.length > 4000) throw new Error("Укажи название и определение.");
    const note = { term, definition, source, body: `${term} — ${definition}`, flang: null };
    const id = await store("notes", (items) => items.add(note), "readwrite");
    return { status: "saved", definition_id: id, reply: term === nameTerm ? `Запомнил: тебя зовут ${definition}.` : `Сохранил «${term}».`,
      topic: term === nameTerm ? definition : term, options: [noteOption({ ...note, id })] };
  }

  async function findSubject(d, text, explicit) {
    const subject = key(text).replace(/^[«"`]+|[»"`]+$/gu, "");
    const memory = (await notes()).reverse();
    const own = memory.find((note) => note.term === nameTerm);
    if (own && key(own.definition) === subject) return { status: "identity", reply: `${own.definition} — твоё имя.`,
      topic: own.definition, options: [noteOption(own)] };
    const found = memory.find((note) => note.term && key(note.term) === subject);
    if (found) return { status: "definition", reply: found.body, topic: found.term, options: [noteOption(found)], understood: ["Вопрос о понятии"] };
    const domain = (await localDialogue()).domainDefinition(subject);
    if (domain && (explicit || domain.topic === subject)) return domain;
    const card = matchTopic(d, subject);
    if (card) return { status: "definition", reply: `Из курса «${card.title}»: ${card.description}`,
      understood: ["Описание из Digitable Courses"], source: { label: "Источник: Digitable Courses", url: card.url }, options: [option(card)] };
    if (!explicit) return null;
    return (await evidence(subject)) || { status: "definition", reply: `Для «${subject}» пока нет подтверждённого ответа.`, offer_term: subject };
  }

  async function evidence(query) {
    const hit = await corpus("search", { query });
    if (!hit) return null;
    return { status: "evidence", reply: `Фрагмент из раздела «${hit.heading}»: ${short(hit.text, 480)}`,
      source: { label: hit.title, url: origin + hit.path }, understood: ["Поиск по текстам Courses"] };
  }

  const shapes = { круг: ["circle", true], окружность: ["circle", false], квадрат: ["square", true] };
  const aliases = { навык: "skills", навыки: "skills", инструмент: "tools", инструменты: "tools", утилиту: "tools",
    курс: "courses", курсы: "courses", материал: "courses", материалы: "courses" };
  const operators = { "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => a / b };
  const absolute = (card) => new URL(card.url).pathname;

  async function infer(assertion) {
    const parse = (form) => form.replace(/^\[\d+\]\s+/u, "");
    const atom = /^(не )?([а-яё-]+)\(([а-яё-]+)\)$/iu;
    const rule = /^все ([a-z]): если (не )?([а-яё-]+)\(\1\), то (не )?([а-яё-]+)\(\1\)$/iu;
    const sentences = (await read(assertion)).sentences;
    const status = (reply, options = []) => ({ status: "inference", reply, options, understood: ["Проверка по графу · Flang"] });
    const goal = sentences.length === 1 && sentences[0].status === "read" && parse(sentences[0].forms[0] || "").match(atom);
    if (!goal) return status("Flang пока не смог разобрать это как утверждение об одном объекте.");
    const accepted = new Map(), rules = [];
    for (const note of await notes()) {
      if (note.body.includes("?")) continue;
      for (const sentence of note.flang?.sentences || []) {
        if (sentence.status !== "read" || sentence.forms.length !== 1) continue;
        const form = parse(sentence.forms[0]);
        const source = { label: `Источник: ${note.source}`, node: `note:${note.id}` };
        const one = form.match(atom), arrow = form.match(rule);
        if (one?.[3] === goal[3]) accepted.set((one[1] || "") + one[2], [source]);
        if (arrow) rules.push([(arrow[2] || "") + arrow[3], (arrow[4] || "") + arrow[5], source]);
      }
    }
    for (let count = 0; count <= rules.length; count += 1) {
      let grew = false;
      for (const [from, to, source] of rules) {
        if (accepted.has(from) && !accepted.has(to)) {
          accepted.set(to, [...accepted.get(from), source]);
          grew = true;
        }
      }
      if (!grew) break;
    }
    const support = accepted.get((goal[1] || "") + goal[2]), opposite = accepted.get((goal[1] ? "" : "не ") + goal[2]);
    const sources = [...new Map([...(support || []), ...(opposite || [])].map((item) => [item.node, item])).values()];
    return status(support && opposite ? "Посылки противоречат друг другу." : support ? `Да, из записей следует: «${assertion}».`
      : opposite ? "Записи подтверждают обратное." : "Из сохранённых посылок это не следует.", sources);
  }

  async function answer(text, d, voice) {
    const result = await route(text, d, voice);
    if (result.status === "confirm-voice") return result;
    if (!/[а-яё]/iu.test(text) || !window.Az) return result;
    try {
      const { inspectUtterance } = await import("./utterance-evidence.js");
      const definitions = (await notes()).filter((note) => note.term);
      const grounding = await inspectUtterance(text, d.entries.map((entry) => ({
        ...entry, source: entry.group === "courses" ? "Digitable Courses" : "Каталог Digit",
      })), definitions.map((note) => ({
        title: note.term, node: `definition:${note.id}`, source: note.source,
      })));
      const { socialTurn, unfinishedVoice } = await localDialogue();
      const social = result.status === "clarify" && socialTurn(text, grounding);
      if (social) return { ...social, grounding };
      if (voice && result.status === "clarify" && unfinishedVoice(text, grounding)) {
        return { status: "voice-fragment", grounding };
      }
      const targets = new Set(grounding?.tokens.flatMap((token) =>
        token.readings.flatMap((reading) => reading.targets.map((target) => target.node))));
      const personal = new Map(definitions.map((note) => ["definition:" + note.id, note]));
      const candidates = [...targets].filter((node) => personal.has(node)).slice(0, 5).map((node) => ({
        label: personal.get(node).term + " · " + personal.get(node).source, node,
      }));
      return { ...result, grounding, ...(result.status === "clarify" && candidates.length ? {
        reply: "Не понял вопрос целиком. Нашёл только эти связанные заметки:",
        options: candidates,
      } : {}) };
    } catch (error) {
      console.warn("Digit: unavailable language evidence", error);
      return { ...result, grounding: { grammar: "Разбор сейчас недоступен", tokens: [] } };
    }
  }

  async function route(text, d, voice) {
    const q = key(text).replace(/^а /, "");
    if (voice && /^запомни(?:[ :：]|$)/u.test(q)) {
      return { status: "confirm-voice", reply: "Чтобы сохранить запись, проверь текст и нажми «Отправить»." };
    }
    const routes = [
      [/^запомни\s*[:：]\s*([\s\S]+)$/iu, async ([, value]) => {
        const name = value.match(/^(?:(?:меня зовут|мо[её] имя)\s*(?:[-–—:]\s*)?|я\s*(?:[-–—]\s*)?это\s+)([\p{L} -]{2,80})[.!]?$/iu)
          || value.match(/^([\p{L} -]{2,80}?)\s*[-–—]\s*это я[.!]?$/iu);
        if (name) return define(nameTerm, name[1].trim(), sourceDefault);
        const [title, body] = value.split(/\s+[-–—]\s+/u);
        return title && body ? define(title.trim(), body.trim(), sourceDefault)
          : { status: "clarify", reply: "Напиши «Запомни: понятие — определение» или «Запомни: меня зовут …»." };
      }, text.trim()],
      [/^(?:как меня зовут|какое у меня имя|мое имя|что такое я|чье это имя)$/u, async ([question]) => {
        const own = (await notes()).reverse().find((item) => item.term === nameTerm);
        if (!own) return { status: "identity", reply: "Твоего имени я пока не знаю." };
        if (question === "чье это имя") {
          const previous = (await store("dialogue", (items) => items.getAll())).at(-1);
          if (!previous?.topic || key(previous.topic) !== key(own.definition)) return { status: "identity", reply: "О каком имени ты спрашиваешь?" };
        }
        return { status: "identity", reply: `Тебя зовут ${own.definition}.`, topic: own.definition, options: [noteOption(own)] };
      }],
      [/^(?:нарисуй|начерти)(?: мне)? (?:простой |простую )?(круг|окружность|квадрат)$/u, ([, shape]) => ({
        status: "drawing", reply: `Вот ${shape}.`, understood: ["Рисование · SVG"], drawing: { shape: shapes[shape][0], filled: shapes[shape][1] },
      })],
      [/^(?:посчитай[ :]+)?(-?\d+(?:[.,]\d+)?)\s*([+\-*/×÷])\s*(-?\d+(?:[.,]\d+)?)(?:\s*=)?$/u,
        ([, left, op, right]) => {
          const answer = operators[({ "×": "*", "÷": "/" })[op] || op](Number(left.replace(",", ".")), Number(right.replace(",", ".")));
          return { status: "calculation", reply: Number.isFinite(answer) ? `${left} ${op} ${right} = ${Number(answer.toPrecision(14))}` : "Результат не определён.",
            understood: ["Арифметика"] };
        }],
      [/^(?:найди|поищи) в (?:курсах|материалах)[ :]+(.+)$/u, async ([, query]) => (await evidence(query)) || unknown],
      [/^(?:верно|правда|следует) ли\s*,\s*что (.+)$/u, ([, statement]) => infer(statement)],
      [/^(?:что такое|кто такой|кто такая|что за) (.+)$/u, ([, subject]) => findSubject(d, subject, true)],
      [/^(.+?) (?:что такое|кто такой|кто такая) (.+)$/u, ([, first, subject]) =>
        first === subject ? findSubject(d, subject, true) : null],
      [/^(.+?)(?:\s*[-–—]\s*|\s+)(?:это|что это)$/u, ([, subject]) => findSubject(d, subject, true)],
      [/^(?:какие навыки есть|какие навыки|что ты умеешь)$/u, () => ({ status: "catalog", reply: "Навыки и утилиты лежат в каталоге.",
        options: d.groups.map(({ title, node }) => ({ label: title, node })) })],
      [/^(?:найди|покажи|открой) ([\p{L}]+)(?:[: ]+(.+))?$/u, ([, word, query = ""]) => {
        const category = aliases[word];
        if (!category) return null;
        const creative = category === "skills" && /рисован|дизайн|иллюстрац/u.test(query);
        const group = creative ? "creative" : category;
        const result = cardsFor(d, { group, q: creative ? "" : query.replace(/^(?:по|для|про) /u, "") });
        return { status: "catalog", reply: result.total ? `Нашёл ${result.total} записей.` : "Совпадений нет.",
          options: [...result.entries.slice(0, 6).map(option), { label: "Открыть раздел", node: `catalog:${group}` }] };
      }],
      [/^(?:открой навык )?[«"`]?([a-z0-9-]+)[»"`]?$/u, ([, name]) => {
        const card = d.cards[`bundled:${name}`];
        return card ? { status: "catalog", reply: `Открываю навык «${card.title}».`, catalog_node: card.node, options: [option(card)] } : null;
      }],
    ];
    for (const [pattern, handler, input = q] of routes) {
      const match = input.match(pattern);
      if (match) {
        const result = await handler(match);
        if (result) return result;
      }
    }
    if (/^[\p{L}\p{N}-]+(?: [\p{L}\p{N}-]+){0,3}$/u.test(q)) {
      const direct = await findSubject(d, q, false);
      if (direct) return direct;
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
          layout_id: "public-browser-v1", dialogue: history.slice(-50), catalog_groups: d.groups, course_corpus: d.corpus };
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
        const result = { text, ...await answer(text, d, body.voice === true) };
        if (result.status === "confirm-voice" || result.status === "voice-fragment") return result;
        result.id = await store("dialogue", (items) => items.add(result), "readwrite");
        return result;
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

  window.digitBrowser = { request };
})();
