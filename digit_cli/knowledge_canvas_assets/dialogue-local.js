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
