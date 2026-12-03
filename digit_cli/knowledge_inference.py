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


def check(reading: dict, premises: list[tuple[dict, Source]]) -> tuple[str, list[Source], str]:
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
    roots: dict[Literal, Source] = {}
    for parsed, source in premises:
        for line in parsed["sentences"]:
            if line["status"] != "read" or len(line["forms"]) != 1:
                continue
            form = line["forms"][0]
            cited = Source(source.node, source.name, source.quote or line["text"])
            if (literal := _atom(form)) and literal.name == target.name:
                roots.setdefault(literal, cited)
            elif rule := _RULE.fullmatch(_form(form)):
                key = Literal(rule[3], target.name, bool(rule[2]))
                value = Literal(rule[5], target.name, bool(rule[4]))
                rules[key].append((value, cited))

    steps: dict[Literal, tuple[Literal | None, Source]] = {item: (None, src) for item, src in roots.items()}
    queue = deque(roots)
    while queue:
        item = queue.popleft()
        for inferred, source in rules[item]:
            if inferred not in steps:
                steps[inferred] = (item, source)
                queue.append(inferred)

    def path(item: Literal) -> tuple[list[Source], Literal | None]:
        sources = []
        contested = None
        while item is not None:
            if item.opposite() in steps:
                contested = item
            item, source = steps[item]
            sources.append(source)
        return list(reversed(sources)), contested

    for item, verdict in ((target, "yes"), (target.opposite(), "no")):
        if item in steps:
            sources, contested = path(item)
            if contested is not None:
                return "conflict", sources + path(contested.opposite())[0], ""
            return verdict, sources, ""
    return "unknown", [], ""
