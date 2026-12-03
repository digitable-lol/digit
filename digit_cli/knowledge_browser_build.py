"""Build a static demo from the *public* catalog and Courses corpus only."""

import gzip
import json
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

from digit_cli.knowledge_canvas import _WEB
from digit_cli.knowledge_catalog import Catalog
from digit_cli.knowledge_corpus import _CORPUS, corpus_status

_DICTIONARY = (
    "grammemes.json", "gramtab-opencorpora-int.json", "gramtab-opencorpora-ext.json",
    "paradigms.array", "p_t_given_w.intdawg", "suffixes.json", "words.dawg",
    "prediction-suffixes-0.dawg", "prediction-suffixes-1.dawg", "prediction-suffixes-2.dawg",
)


def build_browser(home: Path, target: Path, flang: Path, utterance: Path, morphology: Path, flang_license: Path) -> dict:
    catalog = Catalog(home)
    status = corpus_status(home)
    if not status["documents"] or not flang.is_file():
        raise ValueError("Для веб-сборки нужны импортированный публичный корпус и argue-page.js из Flang.")
    morph_files = ["dist/az.js", "LICENSE", *(f"dicts/{name}" for name in _DICTIONARY)]
    if not (utterance.is_file() and flang_license.is_file() and all((morphology / name).is_file() for name in morph_files)):
        raise ValueError("Нужны модуль Russian utterance evidence, лицензия Flang и распакованный Az.js 0.2.3 с MIT LICENSE.")
    if target.exists() and any(target.iterdir()):
        raise ValueError("Выбери пустой каталог сборки.")
    target.mkdir(parents=True, exist_ok=True)
    for name in ("canvas.js", "canvas.css", "browser-engine.js", "corpus-worker.js", "course-provenance.flang", "utterance-evidence.js"):
        shutil.copyfile(_WEB / name, target / name)
    shutil.copyfile(flang, target / "flang-reader.js")
    shutil.copyfile(utterance, target / "flang-utterance.js")
    shutil.copyfile(flang_license, target / "FLANG-LICENSE.txt")
    (target / "morphology" / "dicts").mkdir(parents=True)
    shutil.copyfile(morphology / "dist/az.js", target / "morphology/az.js")
    shutil.copyfile(morphology / "LICENSE", target / "morphology/LICENSE.txt")
    for name in _DICTIONARY:
        shutil.copyfile(morphology / "dicts" / name, target / "morphology/dicts" / name)
    shutil.copyfile(_WEB / "morphology-notice.txt", target / "morphology/NOTICE.txt")
    markup = (_WEB / "index.html").read_text(encoding="utf-8")
    markup = markup.replace('data-mode="file"', 'data-mode="browser"').replace(
        '  <meta name="digit-canvas-token" content="__CANVAS_TOKEN__">',
        '  <meta name="referrer" content="no-referrer">\n'
        '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; '
        'style-src \'self\'; connect-src \'self\'; worker-src \'self\'; base-uri \'none\'; form-action \'none\'; '
        'object-src \'none\'">',
    ).replace('<script src="./canvas.js" defer></script>',
              '<script src="./morphology/az.js" defer></script>\n'
              '  <script src="./browser-engine.js" defer></script>\n  <script src="./canvas.js" defer></script>')
    markup = markup.replace('Локальный режим', 'Демо · данные в браузере').replace(
        '<button id="mcp-tab"', '<button id="mcp-tab" hidden').replace(
        'Поздоровайся, передай ссылку или вызови сохранённый навык.',
        'Введи русскую фразу и открой её языковой разбор. Можно сохранять понятия и искать по Courses. ОС и MCP — только локально.',
    ).replace('</header>\n  <main class="workspace">',
              '<a class="local" href="./morphology/NOTICE.txt">Источники словаря</a>\n'
              '    <a class="local" href="../">О Digit</a>\n  </header>\n  <main class="workspace">', 1)
    (target / "index.html").write_text(markup, encoding="utf-8")
    entries = catalog.graph_records()["entries"]
    cards = {}
    for item in entries:
        card = catalog.detail(item["node"])
        if guide := card.pop("guide", ""):
            guides = target / "guides"
            guides.mkdir(exist_ok=True)
            name = item["node"].removeprefix("bundled:")
            (guides / f"{name}.txt").write_text(guide, encoding="utf-8")
            card["guide_file"] = f"guides/{name}.txt"
        cards[item["node"]] = card
    manifest = {"groups": catalog.groups(), "entries": entries, "cards": cards, "corpus": status}
    (target / "catalog.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    with closing(sqlite3.connect(f"{(home / _CORPUS).resolve().as_uri()}?mode=ro", uri=True)) as db:
        documents = {path: {"title": title, "sections": {}} for path, title in db.execute(
            "SELECT path, title FROM documents WHERE raw IS NOT NULL ORDER BY path",
        )}
        for path, heading, body in db.execute("SELECT path, heading, body FROM passages ORDER BY rowid"):
            documents[path]["sections"].setdefault(heading, []).append(body)
    with gzip.open(target / "corpus.json.gz", "wt", encoding="utf-8", compresslevel=6) as out:
        json.dump(documents, out, ensure_ascii=False, separators=(",", ":"))
    return {**status, "catalog": len(entries), "corpus_bytes": (target / "corpus.json.gz").stat().st_size}
