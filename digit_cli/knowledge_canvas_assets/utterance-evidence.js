// OpenCorpora supplies inflections; Flang keeps ambiguity and binds readings to graph nodes.
const pos = { NOUN: "существительное", ADJF: "прилагательное", ADJS: "прилагательное",
  COMP: "прилагательное", VERB: "глагол", INFN: "глагол", PRTF: "причастие", PRTS: "причастие",
  GRND: "деепричастие", NUMR: "числительное", ADVB: "наречие", NPRO: "местоимение",
  PRED: "предикатив", PREP: "предлог", CONJ: "союз", PRCL: "частица", INTJ: "междометие" };
const cases = { nomn: "им", gent: "род", gen1: "род", gen2: "род", datv: "дат",
  accs: "вин", acc2: "вин", ablt: "тв", loct: "предл", loc1: "предл", loc2: "предл", voct: "зв" };
const genders = { masc: "м", femn: "ж", neut: "с" };
const numbers = { sing: "ед", plur: "мн" };
const persons = { "1per": "1", "2per": "2", "3per": "3" };
const tenses = { pres: "наст", past: "прош", futr: "буд" };
const marks = { INFN: "инф", ADJS: "кратк", PRTS: "кратк", COMP: "сравн", impr: "повел",
  tran: "перех", pssv: "страд", Fixd: "неизм", Apro: "мест", Anph: "анаф", Abbr: "сокр",
  Name: "имя", Surn: "фамилия", Patr: "отчество", Geox: "место", Orgn: "организация" };
const topical = new Set(["NOUN", "ADJF", "ADJS", "VERB", "INFN", "PRTF", "PRTS"]);
const canon = (s) => s.normalize("NFC").toLowerCase().replaceAll("ё", "е");
const words = (s) => canon(s).match(/[а-я]+(?:-[а-я]+)*/gu) || [];
function parses(word) {
  return window.Az.Morph(word, { parsers: ["Dictionary"] }).flatMap((parse) => {
    const tag = parse.tag;
    if (!pos[tag.POST] || !parse.normalize) return [];
    const lemma = canon(parse.normalize().word);
    if (!/^[а-я]+(?:-[а-я]+)*$/u.test(lemma)) return [];
    const flags = Object.entries(marks).filter(([mark]) => tag[mark] || tag.POST === mark)
      .map(([, flag]) => flag).join(",") || "*";
    return [{ lemma, content: topical.has(tag.POST), line: [word, lemma, pos[tag.POST], cases[tag.CAse] || "*",
      genders[tag.GNdr] || "*", numbers[tag.NMbr] || "*", persons[tag.PErs] || "*", tenses[tag.TEns] || "*",
      flags, "словарь"].join(" ") }];
  });
}

let resources, catalogIndex;
const load = () => resources ||= Promise.all([
  new Promise((resolve, reject) => {
    window.Az.Morph.init(new URL("./morphology/dicts", document.baseURI).href, (error) => error ? reject(error) : resolve());
  }),
  import("./flang-utterance.js"),
]).then(([, module]) => module);

function indexTopics(entries) {
  const index = new Map(), cache = new Map();
  for (const { title, node, source } of entries) {
    for (const word of words(title)) {
      if (!cache.has(word)) cache.set(word, [...new Set(parses(word).filter((p) => p.content).map((p) => p.lemma))]);
      for (const lemma of cache.get(word)) {
        if (!index.has(lemma)) index.set(lemma, new Map());
        const bucket = index.get(lemma);
        if (bucket.size < 12) bucket.set(node, { лемма: lemma, ключ: node, источник: source });
      }
    }
  }
  return index;
}

export async function inspectUtterance(text, catalog, definitions) {
  const tokens = words(text);
  if (!tokens.length) return null;
  if (tokens.length > 32) return { grammar: "Для языкового разбора раздели текст на короткие предложения", tokens: [] };
  const query = new Set(tokens);
  const { svidetelstvaRepliki, kontekstnyeOporyRepliki } = await load();
  catalogIndex ||= indexTopics(catalog);
  const local = indexTopics(definitions);
  const features = new Set(), bindings = new Map();
  for (const word of query) {
    for (const p of parses(word)) {
      features.add(p.line);
      if (!p.content) continue;
      for (const index of [local, catalogIndex]) {
        for (const [node, record] of index.get(p.lemma) || []) bindings.set(`${p.lemma}:${node}`, record);
      }
    }
  }
  const result = svidetelstvaRepliki(text, [...features].join("\n"), [...bindings.values()], 2);
  const context = typeof kontekstnyeOporyRepliki === "function" ? kontekstnyeOporyRepliki(result) : [];
  const supports = (reading, i) => (context[i] || []).filter((item) => item.чтение === reading)
    .map(({ дерево, связь }) => ({ tree: Number(дерево), role: связь.роль,
      head: result.слова.find((item) => item.слово.место === связь.главное)?.слово.слово || "",
      dependent: result.слова.find((item) => item.слово.место === связь.зависимое)?.слово.слово || "" }));
  return { grammar: result.разбор.variant, detail: result.разбор.fields?.причина || "",
    tokens: result.слова.map(({ слово, чтения }, i) => ({ word: слово.слово, negated: Boolean(слово.отрицание),
      readings: чтения.map((reading) => ({
        lemma: reading.чтение.лемма, pos: reading.чтение.часть, case: reading.чтение.падеж,
        targets: reading.опоры.map((o) => ({ node: o.ключ, source: o.источник })),
        supports: supports(reading, i),
      })) })) };
}
