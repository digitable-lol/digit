"""Read with the local Flang playground, then trace a small fragment of its logic."""

from __future__ import annotations

import json
import re
import subprocess
from collections import defaultdict, deque
from dataclasses import dataclass
from pathlib import Path


_WORD = r"[а-яё][а-яё-]{0,59}"
_NAMES = re.compile(r"[А-ЯЁ][а-яё-]{1,59}")
_NOUNS = {
    "планета": ("планеты", "жен"), "звезда": ("звёзды", "жен"), "спутник": ("спутники", "муж"),
    "комета": ("кометы", "жен"), "астероид": ("астероиды", "муж"),
}
_ASTRO_WORD = "|".join(_NOUNS)
_TYPE = re.compile(rf"(?:это )?(?:наш[ае]? )?({_ASTRO_WORD})(?:, третья от солнца)?[.]?", re.IGNORECASE)
_EARTH_TYPE = re.compile(r"третья (планета) от солнца[.]?", re.IGNORECASE)
_ATOM = re.compile(rf"(не )?({_WORD})\(({_WORD})\)")
_RULE = re.compile(rf"все ([a-z]): если (не )?({_WORD})\(\1\), то (не )?({_WORD})\(\1\)")


def read_batch(module: Path, texts: list[str], rows: list[str]) -> list[dict]:
    if any(len(text) > 6000 for text in texts):
        raise ValueError("Разбор Flang в прототипе принимает до 6000 знаков на заметку.")
    bridge = """
        import { readFileSync } from 'node:fs';
        import { pathToFileURL } from 'node:url';
        const { readingForPage } = await import(pathToFileURL(process.argv[1]).href);
        const { texts, rows } = JSON.parse(readFileSync(0, 'utf8'));
        process.stdout.write(JSON.stringify(texts.map(text => readingForPage(text, rows))));
    """
    result = subprocess.run(
        ["node", "--input-type=module", "-e", bridge, str(module.resolve(strict=True))],
        input=json.dumps({"texts": texts, "rows": rows}, ensure_ascii=False),
        capture_output=True, encoding="utf-8", timeout=15, check=False,
    )
    if result.returncode:
        raise ValueError(f"Flang: {result.stderr.strip()[:500]}")
    return json.loads(result.stdout)


def lexicon(definitions: list[dict]) -> list[str]:
    """Explicitly saved single-word names supplement Flang's built-in lexicon."""
    rows = [f"{form} {lemma} сущ им {number} {gender} - неод"
            for lemma, (plural, gender) in _NOUNS.items()
            for form, number in ((lemma, "ед"), (plural, "мн"))]
    for item in definitions:
        title = item["term"]
        if _NAMES.fullmatch(title) and title.casefold() not in _NOUNS:
            name = title.casefold().replace("ё", "е")
            rows.append(f"{name} {name} сущ им ед - - неод имя")
    return list(dict.fromkeys(rows))


def definition_claim(item: dict) -> str:
    """Read the definition itself, or a narrowly recognized type from its opening."""
    body = item["body"].strip()
    if kind := _TYPE.fullmatch(body) or _EARTH_TYPE.fullmatch(body):
        # E.g. «это наша планета, третья от Солнца» entails «планета».
        return f"{item['term']} — {kind[1].casefold()}."
    return f"{item['term']} — {body}"


@dataclass(frozen=True)
class Source:
    node: str
    name: str
    quote: str
    premise_index: int | None = None


@dataclass(frozen=True)
class Literal:
    predicate: str
    name: str
    negative: bool

    def opposite(self) -> Literal:
        return Literal(self.predicate, self.name, not self.negative)


def _form(text: str) -> str:
    return re.sub(r"^\[\d+\]\s+", "", text).casefold().replace("ё", "е")


def _atom(form: str) -> Literal | None:
    if match := _ATOM.fullmatch(_form(form)):
        return Literal(match[2], match[3], bool(match[1]))
    return None


def _predicate(literal: Literal) -> str:
    return ("не " if literal.negative else "") + literal.predicate


def _countermodel(target: Literal, facts: list[Literal], rules: list[tuple[str, str]]) -> list[dict] | None:
    """Find a finite model of all supported local premises and the negated goal."""
    names = sorted({target.name, *(fact.name for fact in facts)})
    predicates = sorted({target.predicate, *(fact.predicate for fact in facts),
                         *(term.removeprefix("не ") for pair in rules for term in pair)})
    if len(predicates) > 10 or len(names) > 12:
        return None
    bits = {term: 1 << i for i, term in enumerate(predicates)}

    def holds(term: str, values: int) -> bool:
        return bool(values & bits[term.removeprefix("не ")]) != term.startswith("не ")

    model = []
    for name in names:
        required = [_predicate(fact) for fact in facts if fact.name == name]
        if name == target.name:
            required.append(_predicate(target.opposite()))
        witness = next((values for values in range(1 << len(bits))
                        if all(holds(term, values) for term in required)
                        and all(not holds(left, values) or holds(right, values) for left, right in rules)), None)
        if witness is None:
            return None
        model.append({"name": name, "true": [term for term in predicates if holds(term, witness)],
                      "false": [term for term in predicates if not holds(term, witness)]})
    return model


def check(reading: dict, premises: list[tuple[dict, Source]], *, certificate: dict | None = None,
          require_premise: bool = False) -> tuple[str, list[Source], str]:
    """Forward-chain unary implications for the named subject, with provenance."""
    sentences = reading["sentences"]
    if len(sentences) != 1:
        return "unread", [], "Нужно одно утверждение за раз."
    sentence = sentences[0]
    if sentence["status"] != "read":
        return "unread", [], "; ".join(sentence["reasons"][:2])
    forms = sentence["forms"]
    target = _atom(forms[0]) if len(forms) == 1 else None
    if target is None:
        return "unread", [], "Пока могу проверять только утверждение об одном названном объекте."

    rules = defaultdict(list)
    roots: dict[Literal, tuple[Source, str]] = {}
    unread = []
    facts, implications = [], []
    for parsed, source in premises:
        for line in parsed["sentences"]:
            if line["status"] != "read" or len(line["forms"]) != 1:
                unread.append(line["text"])
                continue
            form = line["forms"][0]
            cited = Source(source.node, source.name, source.quote or line["text"], source.premise_index)
            if literal := _atom(form):
                facts.append(literal)
                if literal.name == target.name:
                    roots.setdefault(literal, (cited, _form(form)))
            elif rule := _RULE.fullmatch(_form(form)):
                key = Literal(rule[3], target.name, bool(rule[2]))
                value = Literal(rule[5], target.name, bool(rule[4]))
                rules[key].append((value, cited, _form(form)))
                implications.append((_predicate(key), _predicate(value)))
            else:
                unread.append(line["text"])

    if require_premise and not (roots or rules):
        return "unread", [], "В реплике нет подходящих посылок."
    steps: dict[Literal, tuple[Literal | None, Source, str]] = {item: (None, src, form) for item, (src, form) in roots.items()}
    queue = deque(roots)
    while queue:
        item = queue.popleft()
        for inferred, source, form in rules[item]:
            if inferred not in steps:
                steps[inferred] = (item, source, form)
                queue.append(inferred)

    def path(item: Literal) -> tuple[list[Source], Literal | None, dict]:
        sources = []
        arrows = []
        contested = None
        while True:
            if item.opposite() in steps:
                contested = item
            previous, source, form = steps[item]
            sources.append(source)
            data = {"form": form, "text": source.quote}
            if source.premise_index is not None:
                data["inputIndex"] = source.premise_index
            if previous is None:
                return list(reversed(sources)), contested, {"initial": data, "arrows": list(reversed(arrows))}
            arrows.append({**data, "from": _predicate(previous), "to": _predicate(item)})
            item = previous

    if certificate is not None:
        certificate.update(subject=target.name, verdict="unproven", support=None, opposite=None, unread=unread[:20])

    for item, verdict in ((target, "yes"), (target.opposite(), "no")):
        if item in steps:
            sources, contested, witness = path(item)
            if contested is not None:
                contradictory_sources, _, contradictory_witness = path(contested.opposite())
                if certificate is not None:
                    certificate.update(verdict="conflict", support=witness, opposite=contradictory_witness)
                return "conflict", sources + contradictory_sources, ""
            if certificate is not None:
                if verdict == "yes":
                    certificate.update(verdict="proven", support=witness)
                else:
                    certificate.update(verdict="opposite", opposite=witness)
            return verdict, sources, ""
    if certificate is not None and "inputs" in certificate:
        certificate["diagnostic"] = (
            "Не все посылки разобраны — неизвестные места отмечены."
            if unread else f"Из посылок об объекте «{target.name}» нет цепочки правил к требуемому предикату."
            if roots else f"Не нашёл исходного утверждения об объекте «{target.name}»."
        )
        if not unread:
            certificate["counterexample"] = _countermodel(target, facts, implications)
    return "unknown", [], ""
