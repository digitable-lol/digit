"""Build a static demo from the *public* catalog and Courses corpus only."""

import base64
import gzip
import hashlib
import json
import re
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

from digit_cli import __version__
from digit_cli.knowledge_canvas import _WEB
from digit_cli.knowledge_catalog import Catalog
from digit_cli.knowledge_corpus import _CORPUS, corpus_status

_DICTIONARY = (
    "grammemes.json", "gramtab-opencorpora-int.json", "gramtab-opencorpora-ext.json",
    "paradigms.array", "p_t_given_w.intdawg", "suffixes.json", "words.dawg",
    "prediction-suffixes-0.dawg", "prediction-suffixes-1.dawg", "prediction-suffixes-2.dawg",
)


def _vosk_without_eval(path: Path) -> str:
    """Keep the bundled Emscripten worker within a WASM-only script policy."""
    bundle = path.read_text(encoding="utf-8")
    match = re.search(r"var WorkerFactory = createBase64WorkerFactory\('([A-Za-z0-9+/=]+)'", bundle)
    if not match:
        raise ValueError("Для голосового демо нужен vosk-browser 0.0.8 с одним встроенным WASM-воркером.")
    worker = base64.b64decode(match[1], validate=True).decode()
    pattern = r"function createNamedFunction\(name,body\)\{.{1,420}?\}(?=var emval_free_list)"
    old = re.search(pattern, worker)
    if not old or "return new Function" not in old[0]:
        raise ValueError("Не удалось заменить динамический код в WASM-воркере Vosk.")
    safe = (
        'function createNamedFunction(name,body){var wrapped=function(){"use strict";'
        'return body.apply(this,arguments)};Object.defineProperty(wrapped,"name",'
        '{value:makeLegalFunctionName(name),configurable:true});return wrapped}'
    )
    worker = worker[:old.start()] + safe + worker[old.end():]
    closures = {
        "craftInvokerFunction": ("heap32VectorToArray", """
function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){
    if(argTypes.length<2)throwBindingError("Invalid embind argument types");
    const method=argTypes[1]!==null&&classType!==null;
    const types=argTypes.slice(method?1:2);
    const needsStack=types.some(type=>type.destructorFunction===undefined);
    return createNamedFunction(humanName,function(...args){
        if(args.length!==argTypes.length-2)throwBindingError("Wrong number of arguments for "+humanName);
        const destructors=needsStack?[]:null;
        const values=method?[this,...args]:args;
        const wired=types.map((type,i)=>type.toWireType(destructors,values[i]));
        const result=cppInvokerFunc(cppTargetFunc,...wired);
        if(destructors)runDestructors(destructors);
        else types.forEach((type,i)=>{if(type.destructorFunction!==null)type.destructorFunction(wired[i]);});
        if(argTypes[0].name!=="void")return argTypes[0].fromWireType(result);
    });
}"""),
        "__emval_get_method_caller": ("__emval_incref", """
function __emval_get_method_caller(argCount,argTypes){
    const [retType,...types]=__emval_lookupTypes(argCount,argTypes);
    return __emval_addMethodCaller(function(handle,name,destructors,args){
        let offset=0;
        const values=types.map(type=>{
            const value=type.readValueFromPointer(args+offset);
            offset+=type.argPackAdvance;
            return value;
        });
        const result=handle[name](...values);
        types.forEach((type,i)=>{if(type.deleteObject)type.deleteObject(values[i]);});
        if(!retType.isVoid)return retType.toWireType(destructors,result);
    });
}"""),
    }
    for name, (next_name, replacement) in closures.items():
        old = re.search(rf"function {name}\b.{{1,4200}}?(?=function {next_name}\b)", worker, re.DOTALL)
        if not old or "new_(Function," not in old[0]:
            raise ValueError(f"Не найден ожидаемый WASM-адаптер Vosk: {name}.")
        worker = worker[:old.start()] + replacement.strip() + worker[old.end():]
    return bundle[:match.start(1)] + base64.b64encode(worker.encode()).decode("ascii") + bundle[match.end(1):]


def build_browser(
    home: Path, target: Path, flang: Path, utterance: Path, morphology: Path, flang_license: Path,
    live_voice: Path | None = None,
) -> dict:
    catalog = Catalog(home)
    status = corpus_status(home)
    if not status["documents"] or not flang.is_file():
        raise ValueError("Для веб-сборки нужны импортированный публичный корпус и argue-page.js из Flang.")
    morph_files = ["dist/az.js", "LICENSE", *(f"dicts/{name}" for name in _DICTIONARY)]
    if not (utterance.is_file() and flang_license.is_file() and all((morphology / name).is_file() for name in morph_files)):
        raise ValueError("Нужны модуль Russian utterance evidence, лицензия Flang и распакованный Az.js 0.2.3 с MIT LICENSE.")
    voice_files = ("vosk.js", "vosk-ru.tar.gz", "LICENSE.txt")
    if live_voice and not all((live_voice / name).is_file() for name in voice_files):
        raise ValueError("Для голосового демо нужны локальные vosk.js, vosk-ru.tar.gz и LICENSE.txt.")
    if target.exists() and any(target.iterdir()):
        raise ValueError("Выбери пустой каталог сборки.")
    target.mkdir(parents=True, exist_ok=True)
    assets = ("canvas.js", "canvas.css", "browser-engine.js", "corpus-worker.js", "course-provenance.flang",
              "utterance-evidence.js", "dialogue-local.js", "workspace-scene.js", "workspace-draw.js", "workspace-file.js", "digitable-logo.png")
    for name in assets:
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
    markup = markup.replace('__DIGIT_VERSION__', f"v{__version__}").replace('data-mode="file"', 'data-mode="browser"').replace(
        '  <meta name="digit-canvas-token" content="__CANVAS_TOKEN__">',
        '  <meta name="referrer" content="no-referrer">\n'
        '  <meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; '
        'style-src \'self\'; img-src \'self\'; connect-src \'self\'; worker-src \'self\'; base-uri \'none\'; form-action \'none\'; '
        'object-src \'none\'">',
    ).replace('<script src="./canvas.js" defer></script>',
              '<script src="./morphology/az.js" defer></script>\n'
              '  <script src="./browser-engine.js" defer></script>\n  <script src="./canvas.js" defer></script>')
    if live_voice:
        (target / "voice").mkdir()
        for name in voice_files:
            if name == "vosk.js":
                (target / "voice" / name).write_text(_vosk_without_eval(live_voice / name), encoding="utf-8")
            else:
                shutil.copyfile(live_voice / name, target / "voice" / name)
        shutil.copyfile(_WEB / "voice-notice.txt", target / "voice" / "NOTICE.txt")
        for name in ("live-capture.js", "live-voice.js"):
            shutil.copyfile(_WEB / name, target / name)
        markup = markup.replace("script-src 'self';", "script-src 'self' 'wasm-unsafe-eval';").replace(
            "worker-src 'self';", "worker-src 'self' blob:;",
        ).replace('<script src="./canvas.js" defer></script>',
                  '<script src="./live-voice.js" defer></script>\n  <script src="./canvas.js" defer></script>')
    markup = markup.replace('Локальный режим', 'Демо · данные в браузере').replace(
        '<button id="mcp-tab"', '<button id="mcp-tab" hidden',
    ).replace('<!-- browser-links -->',
              '<a class="local" href="./morphology/NOTICE.txt">Источники словаря</a>\n'
              '    <a class="local" href="../">О Digit</a>', 1)
    # Keep one coherent revision after reloading a static page, even behind a cache.
    revision = hashlib.sha256(markup.encode())
    versioned = (*assets, "flang-reader.js", "flang-utterance.js", "morphology/az.js", *(("live-voice.js", "live-capture.js") if live_voice else ()))
    for name in versioned:
        revision.update((target / name).read_bytes())
    suffix = revision.hexdigest()[:12]
    markup = markup.replace('data-mode="browser"', f'data-mode="browser" data-canvas-build="{suffix}"')
    markup = re.sub(r'(src|href)="(\./[\w/.-]+\.(?:js|css))"', rf'\1="\2?v={suffix}"', markup)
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
