// Semantic classes of lexemes, not a list of whole utterances.
const classes = {
  contact: new Set(["привет", "здравствовать", "здравствуйте", "здравствуй"]),
  positiveWish: new Set(["добрый", "хороший"]),
  period: new Set(["утро", "день", "вечер"]),
  condition: new Set(["дело", "жизнь", "настроение", "самочувствие"]),
};
const words = (text) => text.toLowerCase().replaceAll("ё", "е").match(/[а-я]+/gu) || [];
const readings = (token, raw) => new Set([raw, ...(token?.readings || []).map((reading) => reading.lemma)]);
const has = (values, set) => [...values].some((value) => set.has(value));

export function socialTurn(text, grounding) {
  const raw = words(text);
  if (!raw.length || raw.length > 5 || /[«»"“”]/u.test(text) || raw.includes("не")) return null;
  if (raw.length === 1 && raw[0] === "нет") return {
    status: "social", understood: ["Отрицание"], reply: "Понял. Скажи, что нужно уточнить.",
  };
  const forms = raw.map((word, i) => readings(grounding?.tokens[i], word));
  const opening = has(forms[0], classes.contact) ? 1
    : forms.length >= 2 && has(forms[0], classes.positiveWish) && has(forms[1], classes.period) ? 2 : 0;
  const rest = forms.slice(opening);
  const asksState = rest.length >= 2 && rest.length <= 3 && rest[0].has("как")
    && rest.slice(1).some((value) => has(value, classes.condition))
    && rest.slice(1).every((value) => has(value, classes.condition) || value.has("ты") || value.has("твой"));
  if (asksState) return {
    status: "social", understood: [...(opening ? ["Приветствие"] : []), "Вопрос о состоянии"],
    reply: (opening ? "Привет! " : "") + "Я на связи. Что разберём?",
  };
  if (opening && rest.length === 0) return {
    status: "social", understood: ["Приветствие"], reply: "Привет! Чем помочь?",
  };
  return null;
}

export function unfinishedVoice(text, grounding) {
  const tokens = grounding?.tokens || [];
  const raw = words(text);
  if (!raw.length || raw.at(-1) === "не") return true;
  const unfinished = new Set(["предлог", "союз", "частица", "прил", "мест", "нареч"]);
  const last = tokens.at(-1)?.readings || [];
  if (last.length && last.every(({ pos }) => pos === "предлог" || pos === "союз" || pos === "частица")) return true;
  return raw.length <= 2 && tokens.length > 0 && tokens.every(({ readings: variants }) =>
    variants.length && variants.every(({ pos }) => unfinished.has(pos)));
}

const leadSource = "https://courses.digitable.life/post/engineering-leadership/00-overview/";
const roles = [
  { term: "тимлид", aliases: ["team lead"], approximate: true,
    text: "Тимлид — лидер инженерной команды. В одних компаниях он отвечает за технические решения, в других — за людей и результат, а иногда совмещает обе роли." },
  { term: "руководитель", aliases: [], approximate: false,
    text: "Руководитель организует работу команды и отвечает за её результат. В инженерной команде это обычно включает распределение работы, развитие людей и снятие препятствий; техническое лидерство может быть отдельной ролью." },
];
const compact = (value) => value.toLowerCase().replaceAll("ё", "е").replace(/[^\p{L}]/gu, "");

function distance(a, b) {
  let row = [...Array(b.length + 1).keys()];
  for (const [i, left] of [...a].entries()) {
    const next = [i + 1];
    for (const [j, right] of [...b].entries()) {
      next.push(Math.min(row[j + 1] + 1, next[j] + 1, row[j] + Number(left !== right)));
    }
    row = next;
  }
  return row.at(-1);
}

export function domainDefinition(subject) {
  const candidate = compact(subject);
  if (!candidate.length || candidate.length > 30) return null;
  const exact = roles.find((item) => [item.term, ...item.aliases].some((value) => compact(value) === candidate));
  const approximate = !exact && words(subject).length <= 3 ? roles.filter((item) => item.approximate
    && candidate.length >= 6 && candidate[0] === item.term[0] && distance(candidate, item.term) <= 2) : [];
  const role = exact || (approximate.length === 1 ? approximate[0] : null);
  if (!role) return null;
  return { status: "definition", topic: role.term,
    reply: exact ? role.text : `Похоже, ты спрашиваешь про «${role.term}». ${role.text}`,
    source: { label: "Источник: курс об инженерном лидерстве", url: leadSource },
    understood: [exact ? "Определение из Courses" : "Похожий термин из Courses"] };
}

const categoryPage = "/post/mathematics/09-category-theory-basics/";
// Small, source-bound knowledge index. Answers are edited summaries, not quotes.
const concepts = [
  { id: "category-theory", label: "Теория категорий", names: ["теория категорий"],
    definition: [categoryPage, "Мини-итог", "Категория — объекты, стрелки",
      "Теория категорий изучает объекты и морфизмы между ними, то есть стрелки, которые можно составлять. Она сравнивает разные структуры через общие свойства их стрелок и композиции."] },
  { id: "category", label: "Категория", names: ["категория", "категория в теории категорий"],
    bareContext: ["category-theory", "category"],
    definition: [categoryPage, "Определение категории", "Категория C состоит из:",
      "Категория — это объекты, стрелки (морфизмы) между ними, правило композиции и тождественная стрелка для каждого объекта. Композиция ассоциативна, а тождественные стрелки при композиции ничего не меняют."],
    examples: [categoryPage, "Восемь категорий, из которых надо собрать интуицию", "| Set | множества | функции |",
      "Примеры категорий: Set — множества и функции; Rel — множества и отношения; Vect — векторные пространства и линейные отображения; Type — типы и чистые функции. Это примеры, а не исчерпывающий список."] },
  { id: "theory", label: "Теория", names: ["теория"],
    definition: ["/post/logic/11-scientific-and-engineering-reasoning/", "8. Гипотеза у Челпанова и современная оговорка", "а развитая система объяснений",
      "В научном смысле теория — согласованная система объяснений и моделей, которая опирается на свидетельства и может уточняться. Например, она связывает наблюдения и помогает получать проверяемые выводы."] },
  { id: "turing", label: "Алан Тьюринг", names: ["тьюринг", "алан тьюринг"],
    definition: ["/post/computer-science/01-what-is-computation/", "Машина Тьюринга: минимальная модель, которая может всё", "Тьюринг буквально анализировал",
      "Алан Тьюринг — математик и один из основателей теории вычислений. Он предложил модель вычислительной машины, чтобы точно описать, какие задачи в принципе может решить алгоритм."] },
  { id: "mathematics", label: "Математика", names: ["математика"],
    definition: ["/post/mathematics/00-overview/", "Что мы понимаем под «математикой для программиста»", "Discrete Mathematics",
      "Математика изучает числа, формы, структуры и закономерности и обосновывает выводы доказательствами. В треке для программистов упор на дискретную математику, теорию вычислений, линейную алгебру и вероятность."] },
];

export function courseConcept(subject, grounding, previous, mode) {
  const raw = words(subject);
  if (!raw.length) return null;
  const tokens = (grounding?.tokens || []).slice(-raw.length);
  const forms = raw.map((word, i) => readings(words(tokens[i]?.word || "")[0] === word ? tokens[i] : null, word));
  const matches = (name) => {
    const alias = words(name);
    return alias.length === forms.length && alias.every((word, i) => forms[i].has(word));
  };
  const concept = concepts.find(({ names }) => names.some(matches));
  if (!concept) return null;
  const context = concept.bareContext && raw.length === 1;
  if (context && !concept.bareContext.includes(previous?.concept)) return { ambiguous: concept.label };
  if (!concept[mode]) return null;
  const [path, heading, marker, reply] = concept[mode];
  return { id: concept.id, label: concept.label, path, heading, marker, reply, context: context ? previous : null };
}
