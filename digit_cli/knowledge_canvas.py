"""Loopback-only UI for the local knowledge graph and direct MCP calls."""

from __future__ import annotations

import ast
import asyncio
import hashlib
import hmac
import json
import operator
import re
import secrets
import subprocess
from decimal import Decimal, DecimalException, Inexact, localcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

from digit_cli import __version__
from digit_cli.knowledge_graph import SELF_NAME_TERM, KnowledgeGraph, _flang_read, _key, _tool_info, person_name
from digit_cli.knowledge_catalog import Catalog, GROUPS
from digit_cli.knowledge_corpus import corpus_status, document_sections, retrieve, section_page
from digit_cli.knowledge_inference import Source, check, definition_claim, lexicon, read_batch
from digit_cli.knowledge_voice import MAX_AUDIO_BYTES, CanvasVoice
from digit_cli.ruleparse import morph


_WEB = Path(__file__).with_name("knowledge_canvas_assets")
_MAX_BODY = 128 * 1024
_MCP_LIMIT = 256
_INVENTORY_QUESTIONS = {
    "какие навыки", "какие навыки есть", "какие навыки у тебя есть", "какие у тебя есть навыки",
    "какие у тебя навыки", "покажи навыки", "покажи список навыков", "список навыков", "что ты умеешь",
}
_CATALOG_KINDS = {"навык": "skills", "навыки": "skills", "инструмент": "tools", "инструменты": "tools",
                  "утилиту": "tools", "утилиты": "tools", "курс": "courses", "курсы": "courses",
                  "материал": "courses", "материалы": "courses"}
_REFERENCE = {
    "солнце": (
        "Солнце — звезда в центре Солнечной системы. Земля и другие планеты обращаются вокруг неё.",
        "NASA · Факты о Солнце",
        "https://science.nasa.gov/sun/facts/",
    ),
}
_CONCEPT_FORMS = {
    "земли": "земля", "землю": "земля", "землей": "земля", "землею": "земля", "земле": "земля",
    "солнца": "солнце", "солнцу": "солнце", "солнцем": "солнце",
}
_COMPARISON_PATTERNS = (
    r"чем (.{1,120}?) отличается от (.{1,120})",
    r"в чем разница между (.{1,120}?) и (.{1,120})",
    r"сравни (.{1,120}?) (?:и|с|со) (.{1,120})",
)
_TERM_PREFIX = re.compile(r"(?:что такое|кто такой|кто такая|что за) (.{1,120})")
_TERM_SUFFIX = re.compile(r"(.{1,120}?)(?:\s*[-–—]\s*|\s+)(?:это|что это|это что такое)")
_BARE_TERM = re.compile(r"[\w][\w-]*(?: [\w][\w-]*){0,3}")
_NAME_STATEMENTS = tuple(re.compile(expression, re.IGNORECASE) for expression in (
    r"(?:меня зовут|мое имя|моё имя)(?:\s*[-–—:]\s*|\s+)(.+)",
    r"я(?:\s*[-–—]\s*|\s+)это\s+(.+)", r"я\s*[-–—]\s*(.+)",
    r"(.+?)(?:\s*[-–—]\s*|\s+)это\s+я[.!]?",
))
_SELF_PRONOUNS = {"я", "меня", "мне", "мной", "мною"}
_NAME_QUESTIONS = {"как меня зовут", "какое у меня имя", "какое мое имя", "мое имя", "как мое имя"}
_OWNER_QUESTIONS = {"чье это имя", "чье имя", "кому принадлежит это имя"}
_ASTRONOMICAL_KIND = re.compile(
    r"^(?:это )?(?:(?:наш[ае]?|первая|вторая|третья) )?(планета|звезда|спутник|комета|астероид)\b",
)
_OPERATIONS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
}


def _calculation(text: str) -> dict | None:
    stripped = text.strip().rstrip("=").strip()
    expression = re.sub(r"^посчитай[ :]+", "", stripped, flags=re.IGNORECASE).translate(
        str.maketrans({"×": "*", "÷": "/", "−": "-", ",": "."})
    )
    if not re.fullmatch(r"[0-9.()+*/\- \t]{1,140}", expression):
        return None

    def value(node):
        if isinstance(node, ast.Constant) and type(node.value) in {int, float}:
            return Decimal(ast.get_source_segment(expression, node))
        if isinstance(node, ast.UnaryOp):
            number = value(node.operand)
            if isinstance(node.op, (ast.UAdd, ast.USub)):
                return -number if isinstance(node.op, ast.USub) else number
        if isinstance(node, ast.BinOp) and (operation := _OPERATIONS.get(type(node.op))):
            return operation(value(node.left), value(node.right))
        raise ValueError("unsupported operation")

    result = {"status": "calculation", "understood": ["Вычисление"]}
    try:
        with localcontext(prec=50) as context:
            number = value(ast.parse(expression, mode="eval").body)
            rendered = format(number, "f")
            sign = "≈" if context.flags[Inexact] else "="
        return {**result, "reply": f"{stripped} {sign} {rendered}"}
    except (DecimalException, SyntaxError, ValueError):
        return {**result, "reply": "Проверь выражение. Доступны +, −, ×, ÷ и скобки. Делить на ноль нельзя."}


def _wiki_search(query: str) -> list[dict]:
    params = urlencode({"action": "query", "list": "search", "srsearch": query, "srlimit": 5,
                       "srnamespace": 0, "srprop": "", "format": "json", "formatversion": 2})
    request = Request(f"https://ru.wikipedia.org/w/api.php?{params}",
                      headers={"User-Agent": "DigitKnowledgeCanvas/0.1 (https://github.com/digitable-lol/digit)"})
    with urlopen(request, timeout=6) as response:
        body = json.loads(response.read(256 * 1024))
    return [{"label": page["title"], "url": f"https://ru.wikipedia.org/?curid={page['pageid']}"}
            for page in body.get("query", {}).get("search", [])
            if isinstance(page.get("pageid"), int) and isinstance(page.get("title"), str)]


def _web_search(query: str, *, wikipedia: bool = False) -> dict:
    """Use Digit's configured search provider directly, without the model runtime."""
    base = {"status": "search", "understood": ["Поиск в интернете"]}
    fallback = {"label": "Открыть поиск в Google",
                "url": "https://www.google.com/search?" + urlencode({"q": query})}
    if not wikipedia:
        try:
            from tools.web_tools import web_search_tool

            payload = json.loads(web_search_tool(query, limit=5))
            if payload.get("success"):
                links = []
                for entry in payload.get("data", {}).get("web", []):
                    url = entry.get("url")
                    if isinstance(url, str) and url.startswith("https://") and urlsplit(url).hostname:
                        links.append({"label": str(entry.get("title") or url), "url": url})
                if links:
                    return {**base, "reply": f"Результаты поиска по запросу «{query}».", "links": links}
        except (OSError, ImportError, ValueError):
            pass
    try:
        if links := _wiki_search(query):
            message = f"Википедия · результаты для «{query}»."
            if not wikipedia:
                message = f"Общий поиск не вернул ссылок. {message}"
            return {**base, "reply": message, "links": links, "source": fallback}
    except (OSError, ValueError):
        pass
    return {**base, "reply": "Встроенный поиск не вернул ссылок. Провайдер сети настраивается через `digit tools`.",
            "source": fallback}


def _text(payload: dict, key: str, *, size: int, default: str = "") -> str:
    value = payload.get(key, default)
    if not isinstance(value, str) or not value.strip() or len(value) > size:
        raise ValueError(f"Поле «{key}» должно содержать от 1 до {size} знаков.")
    return value


def _number(payload: dict, key: str) -> int:
    value = payload.get(key)
    if type(value) is not int or value < 1:
        raise ValueError(f"Поле «{key}» должно содержать положительный ID.")
    return value


def _mcp_url(url: str) -> str:
    if re.search(r"[\s\\\x00-\x1f\x7f]", url):
        raise ValueError("URL MCP содержит недопустимые символы.")
    parts = urlsplit(url)
    if (
        not parts.hostname or parts.username is not None or parts.query or parts.fragment
        or parts.port == 0
    ):
        raise ValueError("Укажи URL MCP без учётных данных, параметров и фрагмента.")
    local_http = parts.scheme == "http" and parts.hostname in {"localhost", "127.0.0.1", "::1"}
    if parts.scheme != "https" and not local_http:
        raise ValueError("Для MCP нужен HTTPS. HTTP доступен для localhost.")
    return url


async def _mcp_request(url: str, tool: str | None = None, arguments: dict | None = None):
    """Run one user-requested MCP exchange. No sampling or agent loop."""
    try:
        import httpx
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client
    except ImportError as exc:
        raise ValueError("Для подключения MCP нужен SDK из дополнения Digit [mcp].") from exc

    try:
        async with asyncio.timeout(18), httpx.AsyncClient(
            timeout=httpx.Timeout(12.0), follow_redirects=False, trust_env=False,
        ) as client:
            async with streamable_http_client(url, http_client=client) as (read, write, _):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    if tool is not None:
                        result = await session.call_tool(tool, arguments)
                        return result.model_dump(by_alias=True, exclude_none=True, mode="json")
                    catalog = {}
                    cursor = None
                    for _ in range(12):
                        page = await session.list_tools(cursor=cursor)
                        for item in page.tools:
                            if len(catalog) == _MCP_LIMIT:
                                raise ValueError(f"Каталог MCP превышает предел в {_MCP_LIMIT} инструментов.")
                            if item.name in catalog:
                                raise ValueError("MCP вернул повторяющееся имя инструмента.")
                            catalog[item.name] = item.model_dump(
                                by_alias=True, exclude_none=True, mode="json",
                                include={"name", "title", "description", "inputSchema", "outputSchema", "annotations"},
                            )
                        cursor = page.nextCursor
                        if cursor is None:
                            if len(json.dumps(catalog)) > 1024 * 1024:
                                raise ValueError("Каталог MCP превышает 1 МБ.")
                            return list(catalog.values())
                    raise ValueError("В каталоге MCP слишком много страниц.")
    except ExceptionGroup as exc:
        # The SDK wraps transport/status errors in anyio task groups.
        cause = exc
        while isinstance(cause, ExceptionGroup):
            cause = cause.exceptions[0]
        if isinstance(cause, httpx.HTTPStatusError):
            detail = f"HTTP {cause.response.status_code}"
        elif isinstance(cause, ValueError):
            detail = str(cause)
        else:
            detail = type(cause).__name__
        raise ValueError(f"MCP не ответил ожидаемым образом ({detail[:200]}).") from exc
    except TimeoutError as exc:
        raise ValueError("MCP не ответил за 18 секунд.") from exc


class Canvas:
    def __init__(self, graph: KnowledgeGraph, flang_module: Path | None, voice: CanvasVoice | None = None):
        self.graph = graph
        self.flang_module = flang_module
        self.voice = voice
        self.catalog = Catalog(graph.path.parent)

    def snapshot(self) -> dict:
        return {
            **self.graph.show(),
            "task_tool": _tool_info("task"),
            "flang_ready": self.flang_module is not None,
            "layout_id": hashlib.sha256(str(self.graph.path.resolve()).encode()).hexdigest()[:16],
            "dialogue": self.graph.dialogue(),
            "catalog_groups": self.catalog.groups(),
            "course_corpus": corpus_status(self.graph.path.parent),
        }

    def answer(self, text: str) -> dict:
        return self._route(text)

    def _route(self, text: str, *, detached: bool = False) -> dict:
        body = re.sub(r"^(?:разбери(?: текст)?|силлогизм|проверь(?: вывод)?|докажи)\s*[:：]\s*", "",
                      text.strip(), flags=re.IGNORECASE)
        saving = re.match(r"^запомни\s*(?:[：:]|текст\b)", body, re.IGNORECASE)
        if detached and saving:
            return {"status": "clarify", "reply": "Чтобы сохранить только в этой копии, выбери «Добавить текст» в меню полотна."}
        if not saving and (syllogism := re.fullmatch(r"([\s\S]+?[.;!])\s*(?:следовательно|значит|вывод)\s*[,：:]?\s*(.+)", body, re.IGNORECASE)):
            return self.infer(syllogism[2], premises=syllogism[1])
        if not saving and (candidate := re.fullmatch(r"([\s\S]+[.;!])\s*([^.;!?]+\?)", body)):
            if local_proof := self.infer(candidate[2], premises=candidate[1], implicit=True):
                return local_proof
        if note := re.fullmatch(r"(разбери(?: текст)?|запомни текст)\s*[:：]\s*(.+)", text.strip(), re.IGNORECASE | re.DOTALL):
            if not self.flang_module:
                return {"status": "clarify", "reply": "Для разбора текста нужен локальный модуль Flang."}
            try:
                reading = _flang_read(note[2], self.flang_module, self.graph.flang_context()[0])
            except (OSError, ValueError, subprocess.SubprocessError):
                return {"status": "clarify", "reply": "Не удалось запустить локальный разбор Flang."}
            saved = note[1].casefold() == "запомни текст"
            options = []
            if saved:
                record = self.graph.remember(note[2], "Заметка с полотна", reading)
                options = [{"label": "Открыть заметку", "node": f"note:{record['note_id']}"}]
            sentences = reading["sentences"]
            parsed = sum(item["status"] == "read" for item in sentences)
            return {"status": "text-reading", "reply": f"{'Текст сохранён' if saved else 'Текст не сохранён в знания'}. "
                    f"Разобрано предложений: {parsed} из {len(sentences)}.", "textReading": reading,
                    "understood": ["Разбор текста · Flang"], "options": options}
        if calculation := _calculation(text):
            return calculation
        if search := re.fullmatch(r"(найди в интернете|найди в википедии|погугли)[ :]+(.{1,240})", text.strip(), re.IGNORECASE):
            return _web_search(search[2], wikipedia=search[1].casefold() == "найди в википедии")
        if save := re.fullmatch(r"запомни\s*[:：]\s*(.+)", text.strip(), re.IGNORECASE | re.DOTALL):
            for pattern in _NAME_STATEMENTS:
                if (statement := pattern.fullmatch(save[1].strip())) and (name := person_name(statement[1])):
                    return self.save_definition(SELF_NAME_TERM, name, "Добавлено из диалога")
            parts = re.split(r"\s+[—–-]\s+", save[1], maxsplit=1)
            if len(parts) == 2:
                term, body = parts
                if _key(term) in _SELF_PRONOUNS and _key(body) in _SELF_PRONOUNS:
                    return {"status": "clarify", "reply": "«Я» и «меня» — формы одного местоимения, не имя. "
                            "Чтобы запомнить имя, напиши «Запомни: меня зовут …».", "understood": ["Имя пользователя"]}
                return self.save_definition(term, body, "Добавлено из диалога")
            return {"status": "clarify", "reply": "Формат: «Запомни: понятие — определение».",
                    "understood": ["Добавление определения"]}

        question = _key(text).removeprefix("а ")
        if question in _NAME_QUESTIONS:
            return self.identity_answer()
        if question in _OWNER_QUESTIONS:
            recent = self.graph.dialogue()
            last = recent[-1] if recent else {}
            topic = last.get("topic", "")
            if not topic and (previous := _TERM_PREFIX.fullmatch(_key(last.get("text", "")))):
                topic = previous[1].strip(" «»\"")
            return self.identity_answer(owner_of=topic)
        if course_search := re.fullmatch(r"(?:найди|поищи) в (?:курсах|материалах)(?:[ :]+)(.{1,160})", question):
            return self.corpus_answer(course_search[1]) or self.catalog_answer("courses", course_search[1])
        if drawing := re.fullmatch(r"(?:нарисуй|начерти)(?: мне)? (?:простой |простую )?(круг|окружность|квадрат)", question):
            name = drawing[1]
            return {"status": "drawing", "reply": f"Вот {name}.", "understood": ["Рисование · SVG"],
                    "drawing": {"shape": "square" if name == "квадрат" else "circle", "filled": name != "окружность"}}
        if question in {"нарисуй", "начерти"} or question.startswith(("нарисуй ", "начерти ")):
            return {"status": "clarify",
                    "reply": "В этом режиме я рисую круг, окружность и квадрат. Для схем и иллюстраций могу открыть инструкции навыков.",
                    "understood": ["Рисование"],
                    "options": [{"label": "Навыки рисования", "node": "catalog:creative"}]}
        skill_name = re.fullmatch(r"(?:(?:открой |покажи )?навык )?[«\"`]?([a-z0-9][a-z0-9-]{0,119})[»\"`]?", question)
        if skill_name and (skill := self.catalog.skill_card(skill_name[1])):
            return {"status": "catalog", "reply": f"Открываю навык «{skill['title']}». В карточке — описание и инструкция.",
                    "understood": ["Карточка навыка"], "catalog_node": skill["node"],
                    "options": [{"label": "Открыть инструкцию", "node": skill["node"], "catalog": True}]}
        if re.fullmatch(r"(?:чем|как) рисовать|(?:какие )?навыки для рисования", question):
            return self.catalog_answer("creative", "")
        if match := re.fullmatch(r"(?:найди|покажи|открой) (\w+)(?:(?:\s+|\s*[:：]\s*)(.{1,160}))?", question):
            if group := _CATALOG_KINDS.get(match[1]):
                query = re.sub(r"^(?:по|про|о|об|для) ", "", match[2] or "")
                if group == "skills" and re.fullmatch(r"(?:для |по )?(?:рисован\w*|дизайн\w*|иллюстрац\w*)", query):
                    return self.catalog_answer("creative", "")
                if query or match[1] not in {"навыки"}:
                    return self.catalog_answer(group, query)
        if question in _INVENTORY_QUESTIONS:
            snapshot = self.graph.show()
            skills = {skill["phrase_key"]: skill for skill in snapshot["skills"]}
            catalog = [{"label": skill["phrase"], "node": f"skill:{skill['id']}"} for skill in skills.values()]
            mcp_count = sum(len(server["catalog"]) for server in snapshot["mcp"])
            return {
                "status": "inventory",
                "reply": (
                    "Вот сохранённые фразы запуска. Встроенные инструкции лежат в каталоге."
                    if skills else "В этом графе пока нет сохранённых навыков запуска. Встроенные инструкции — в каталоге."
                ) + f" Подключённых MCP-инструментов: {mcp_count}.",
                "understood": ["Список навыков"],
                "options": [*catalog, {"label": "Все навыки Digit", "node": "catalog:skills"},
                            {"label": "Рисование и дизайн", "node": "catalog:creative"}],
            }

        definition = _TERM_PREFIX.fullmatch(question) or _TERM_SUFFIX.fullmatch(question)
        if definition and (subject := definition[1].strip(" «»\"")):
            return self.definition(subject)

        for pattern in _COMPARISON_PATTERNS:
            if comparison := re.fullmatch(pattern, question):
                subjects = [item.strip(" «»\"") for item in comparison.groups()]
                if all(subjects):
                    return self.compare(*subjects)

        assertion = re.fullmatch(r"(?:(?:а\s+)?(?:верно|правда|следует) ли\s*,\s*что|(?:проверь|докажи)\s*,\s*что)\s+(.+)",
                                 text.strip(), re.IGNORECASE)
        if re.match(r"^силлогизм(?:[ :：]|$)", question):
            return {"status": "clarify", "reply": "Укажи посылки и вывод. Например: «Все люди смертны. "
                    "Сократ — человек. Следовательно, Сократ смертен»."}
        if assertion:
            return self.infer(assertion[1])
        if re.fullmatch(r"[А-ЯЁа-яё-]+\s+[—–-]\s+(?:не\s+)?[А-ЯЁа-яё-]+\?", text.strip()):
            return self.infer(text)

        if detached:
            return {"status": "clarify", "reply": "В копии документа можно рисовать, проверять выводы и искать определения. Связанные навыки основного полотна не запускаются."}
        plan = self.graph.say(text, "canvas")
        if plan["status"] == "preview":
            return {"status": "preview", "reply": "Навык найден. Посмотри предпросмотр на полотне.",
                    "understood": [plan["skill"]["phrase"]], "run_id": plan["run_id"]}
        if plan["status"] == "context":
            return {"status": "context", "reply": "Запомнил ссылку для следующей реплики.",
                    "understood": ["Ссылка HTTP(S)"]}
        message = plan["message"]
        if plan.get("reason") == "unknown-phrase":
            bare = question.strip(" «»\"` ")
            if len(bare) <= 120 and _BARE_TERM.fullmatch(bare):
                if definition_hit := self._definition_hit(bare):
                    return definition_hit
        if text.rstrip().endswith("?") or re.match(r"^(что|кто|где|когда|почему|зачем|как) ", question):
            if plan.get("reason") == "unknown-phrase":
                if re.match(r"^(где|когда|почему|зачем|как) ", question) and (answer := self.corpus_answer(question)):
                    return answer
                message = "У меня пока нет ответа на этот вопрос. Можно спросить «Что такое …?» или «Какие навыки есть?»."
        return {"status": "clarify", "reply": message, "understood": []}

    def save_definition(self, term: str, definition: str, source: str) -> dict:
        term, definition, source = term.strip(), definition.strip(), source.strip()
        if not _key(term) or len(term) > 120 or not definition or len(definition) > 4000:
            raise ValueError("Укажи название понятия до 120 знаков и его определение до 4000 знаков.")
        if _key(term) == _key(SELF_NAME_TERM):
            name = person_name(definition)
            if not name:
                return {"status": "clarify", "reply": "Укажи имя, например: «Запомни: меня зовут Марат».",
                        "understood": ["Имя пользователя"]}
            stored = self.graph.remember_definition(SELF_NAME_TERM, name, source)
            return {"status": "saved", "reply": f"Запомнил: тебя зовут {name}.", "topic": name,
                    "definition_id": stored["id"], "understood": ["Имя пользователя"],
                    "options": [{"label": "Показать запись об имени", "node": f"definition:{stored['id']}"}]}
        stored = self.graph.remember_definition(term, definition, source)
        return {"status": "saved", "reply": f"Сохранил определение «{term}». Теперь можно спросить о нём.",
                "understood": ["Добавление определения"], "definition_id": stored["id"], "topic": term,
                "options": [{"label": "Показать определение", "node": f"definition:{stored['id']}"}]}

    def identity_answer(self, *, owner_of: str | None = None, pronoun: bool = False) -> dict:
        identity = self.graph.speaker_identity()
        result = {"status": "identity", "understood": ["Имя пользователя"]}
        if owner_of is not None and not owner_of:
            return {**result, "reply": "О каком имени ты спрашиваешь?"}
        if owner_of and (not identity or _key(owner_of) != _key(identity["name"])):
            return {**result, "reply": f"В графе нет записи о том, чьё это имя: «{owner_of}»."}
        if not identity:
            prefix = "«Я» — тот, кто сейчас говорит. " if pronoun else ""
            return {**result, "reply": prefix + "Твоего имени я пока не знаю. Можешь написать «Запомни: меня зовут …»."}
        name = identity["name"]
        reply = f"Тебя зовут {name}."
        if pronoun:
            reply = f"В твоей реплике «я» означает тебя. Ты назвался: {name}."
        if owner_of:
            reply = f"Это твоё имя — {name}."
        return {**result, "reply": reply, "topic": name,
                "options": [{"label": "Источник: сохранённая запись об имени", "node": f"definition:{identity['id']}"}]}

    def corpus_answer(self, query: str) -> dict | None:
        passages = retrieve(self.graph.path.parent, query)
        if not passages:
            return None
        first = passages[0]
        links = {item["url"]: {"label": item["title"], "url": item["url"]} for item in reversed(passages)}
        links.pop(first["url"])
        return {"status": "evidence", "understood": ["Поиск по текстам Courses"],
                "reply": f"Фрагмент из раздела «{first['heading']}»: {first['text'][:600].strip()}",
                "source": {"label": first["title"], "url": first["url"]}, "links": list(links.values())}

    def catalog_answer(self, group: str, query: str) -> dict:
        matches = self.catalog.page(group, query, limit=6)
        label = GROUPS[group]
        root = {"label": f"Открыть каталог: {label}", "node": "catalog:" + group}
        if not matches["total"]:
            message = "Не нашёл совпадений. Попробуй ключевое слово или название."
            if group == "courses" and not query:
                message = "Индекс курсов пока не загружен. В терминале: digit knowledge sync-courses."
        else:
            message = f"{label}: найдено {matches['total']}. Нажми на карточку, чтобы увидеть описание и источник."
        return {"status": "catalog", "reply": message, "understood": ["Локальный каталог"],
                "options": [{"label": item["title"], "node": item["node"], "catalog": True}
                            for item in matches["entries"]] + [root]}

    def catalog_detail(self, node: str) -> dict:
        entry = self.catalog.detail(node)
        if entry["group"] == "courses":
            entry["text_sections"] = document_sections(self.graph.path.parent, urlsplit(entry["url"]).path)
        return entry

    def course_text(self, node: str, heading: str, offset: int, *, parse: bool = False) -> dict:
        entry = self.catalog.detail(node)
        if entry["group"] != "courses":
            raise ValueError("Это не учебный материал.")
        path = urlsplit(entry["url"]).path
        result = section_page(self.graph.path.parent, path, heading, offset)
        if parse and self.flang_module and result["passages"]:
            try:
                result["flang"] = _flang_read(result["passages"][0], self.flang_module)
            except (OSError, ValueError, subprocess.SubprocessError):
                result["flang_error"] = "Flang не смог разобрать этот фрагмент."
        return result

    def _find_concept(self, subject: str) -> dict | None:
        if concept := self._lookup_concept(subject):
            return concept
        if alias := _CONCEPT_FORMS.get(subject):
            return self._lookup_concept(alias)
        # Optional local dictionary already used by Digit's Russian rule parser.
        if re.fullmatch(r"[а-я -]+", subject) and morph.available():
            lemma = " ".join(morph.lemmas(subject, drop_stop=False))
            if lemma and lemma != subject:
                return self._lookup_concept(lemma)
        return None

    def _lookup_concept(self, subject: str) -> dict | None:
        if stored := self.graph.definition_for(subject):
            return {"term": stored["term"], "body": stored["body"], "option": {
                "label": f"Источник: {stored['source']}", "node": f"definition:{stored['id']}",
            }}
        # Quote a glossary-style note verbatim and leave its provenance visible.
        for note in reversed(self.graph.show()["notes"]):
            for sentence in re.split(r"\n+|(?<=[.!?])\s+", note["body"]):
                title, divider, explanation = sentence.partition(" — ")
                if divider and explanation.strip() and _key(title.strip(" «»\"")) == subject:
                    return {"term": title.strip(), "body": explanation.strip(), "option": {
                        "label": f"Из заметки «{note['source']}»", "node": f"note:{note['id']}",
                    }}
        if subject in _REFERENCE:
            reply, source, url = _REFERENCE[subject]
            term, _, body = reply.partition(" — ")
            return {"term": term, "body": body, "source": {"label": source, "url": url}}
        return None

    def _definition_hit(self, subject: str) -> dict | None:
        label = {"status": "definition", "understood": ["Вопрос о понятии"]}
        if subject in _SELF_PRONOUNS:
            return self.identity_answer(pronoun=True)
        if (identity := self.graph.speaker_identity()) and subject == _key(identity["name"]):
            answer = self.identity_answer()
            return {**answer, "reply": f"{identity['name']} — твоё имя."}
        if concept := self._find_concept(subject):
            result = {**label, "reply": f"{concept['term']} — {concept['body']}", "topic": concept["term"]}
            if "option" in concept:
                result["options"] = [concept["option"]]
            if "source" in concept:
                result["source"] = concept["source"]
            return result
        if course := self.catalog.course_topic(subject):
            return {"status": "definition", "understood": ["Вопрос о понятии", "Описание из Digitable Courses"],
                    "reply": f"Из курса «{course['title']}»: {course['description']}",
                    "source": {"label": "Источник: Digitable Courses", "url": course["url"]},
                    "options": [{"label": "Открыть карточку курса", "node": course["node"], "catalog": True}]}
        return None

    def definition(self, subject: str) -> dict:
        if found := self._definition_hit(subject):
            return found
        if evidence := self.corpus_answer(subject):
            return evidence
        query = urlencode({"search": subject})
        related = self.catalog.page("courses", subject, limit=3)["entries"] if len(subject) >= 3 else []
        return {"status": "definition", "understood": ["Вопрос о понятии"],
                "reply": f"Для «{subject}» в локальных знаниях пока нет определения."
                + (" Вот совпадения в учебных материалах:" if related else ""), "offer_term": subject, "topic": subject,
                "options": [{"label": item["title"], "node": item["node"], "catalog": True} for item in related],
                "source": {"label": "Найти в Википедии", "url": f"https://ru.wikipedia.org/w/index.php?{query}"}}

    def compare(self, first: str, second: str) -> dict:
        concepts = [(subject, self._find_concept(subject)) for subject in (first, second)]
        result = {"status": "comparison", "understood": ["Сравнение понятий"], "options": [], "links": []}
        missing, quotes = [], []
        for subject, concept in concepts:
            if not concept:
                missing.append(_CONCEPT_FORMS.get(subject, subject))
                continue
            term, body = concept["term"], concept["body"].strip()
            quotes.append(f"{term} — {body}" + ("" if body.endswith((".", "!", "?")) else "."))
            if "option" in concept:
                result["options"].append({**concept["option"], "label": f"{term}: {concept['option']['label']}"})
            if "source" in concept:
                result["links"].append(concept["source"])

        if missing:
            labels = ", ".join(f"«{term}»" for term in dict.fromkeys(missing))
            return {**result, "status": "clarify", "offer_term": missing[0],
                    "reply": " ".join([*quotes, f"Для сравнения не хватает определения: {labels}."])}

        left, right = (concept for _, concept in concepts)
        if _key(left["term"]) == _key(right["term"]):
            return {**result, "options": result["options"][:1], "links": result["links"][:1],
                    "reply": f"Обе формы указывают на одно понятие. {quotes[0]}"}
        left_kind, right_kind = (_ASTRONOMICAL_KIND.match(_key(concept["body"])) for concept in (left, right))
        if left_kind and right_kind and left_kind[1] != right_kind[1]:
            summary = f"Главное отличие: {left['term']} — {left_kind[1]}, а {right['term']} — {right_kind[1]}."
        else:
            summary = "Вот что говорят определения. Для более точного сравнения можно добавить в граф свойства обоих понятий."
        return {**result, "reply": " ".join([summary, *quotes])}

    def infer(self, assertion: str, *, premises: str | list[str] | None = None, implicit: bool = False) -> dict | None:
        result = {"status": "inference", "understood": ["Проверка по графу · Flang"]}
        if self.flang_module is None:
            return None if implicit else {**result, "reply": "Для проверки по графу нужен локальный модуль Flang."}
        assertion = assertion.strip().rstrip("?!. ")
        definitions, notes = self.graph.flang_context()
        # A question in a note isn't an assertion. Flang's reader strips punctuation.
        if isinstance(premises, list):
            candidates = [(text, Source("", "Посылка", text, i)) for i, text in enumerate(premises)]
        elif premises is not None:
            candidates = [(premises, Source("", "Текущая реплика", ""))]
        else:
            candidates = [(item["body"], Source(f"note:{item['id']}", item["source"], ""))
                          for item in notes if "?" not in item["body"]]
            candidates.extend(
                (definition_claim(item), Source(f"definition:{item['id']}", item["term"],
                                                f"{item['term']} — {item['body']}"))
                for item in definitions if "?" not in item["body"]
            )
        if len(candidates) > 128 or sum(len(text) for text, _ in candidates) > 64_000:
            return {**result, "reply": "Граф слишком большой для текущей проверки Flang. Нужен выбор раздела графа."}
        try:
            goal, *readings = read_batch(self.flang_module, [assertion, *(text for text, _ in candidates)],
                                          lexicon(definitions))
        except (OSError, ValueError, subprocess.SubprocessError):
            return None if implicit else {**result, "reply": "Не удалось запустить локальный разбор Flang."}
        certificate = {"assertion": assertion}
        checked = list(zip(readings, (src for _, src in candidates), strict=True))
        if isinstance(premises, list):
            certificate["inputs"] = premises
            checked = [(reading if len(reading["sentences"]) == 1 and "?" not in source.quote else
                        {"sentences": [{"status": "unread", "text": source.quote}]}, source)
                       for reading, source in checked]
        elif premises is not None:
            sentences = readings[0]["sentences"] if "?" not in premises else [{"status": "unread", "text": premises}]
            certificate["inputs"] = [sentence["text"] for sentence in sentences]
            checked = [({"sentences": [sentence]}, Source("", "Посылка", sentence["text"], i))
                       for i, sentence in enumerate(sentences)]
        verdict, sources, reason = check(goal, checked,
                                         certificate=certificate, require_premise=implicit)
        if verdict == "unread":
            return None if implicit else {**result, "reply": f"Flang не смог проверить это утверждение. {reason}".strip()}
        if verdict == "unknown":
            return {**result, "proofGraph": certificate, "reply": "Из разобранных утверждений не следует ни это, ни обратное."}
        heading = {
            "yes": f"Да, из {'посылок' if premises is not None else 'записей графа'} следует: «{assertion}».",
            "no": f"Нет: записи графа подтверждают отрицание утверждения «{assertion}».",
            "conflict": "Записи графа противоречат друг другу. Однозначный вывод сделать нельзя.",
        }[verdict]
        sources = list(dict.fromkeys(sources))
        options = [{"label": f"Источник: {src.name}", "node": src.node}
                   for src in {source.node: source for source in sources if source.node}.values()]
        quotes = "; ".join(f"«{src.quote.rstrip('.')}»" for src in sources)
        return {**result, "verdict": verdict, "proofGraph": certificate, "reply": f"{heading} Основания: {quotes}.", "options": options}

    def action(self, action: str, body: dict) -> dict:
        if action == "remember":
            text = _text(body, "text", size=6000)
            source = _text(body, "source", default="Заметка с полотна", size=160)
            if self.flang_module is None:
                raise ValueError("Запусти полотно с --flang-module, чтобы включить разбор.")
            reading = _flang_read(text, self.flang_module, self.graph.flang_context()[0])
            return self.graph.remember(text, source, reading)
        if action == "dialogue":
            text = _text(body, "text", size=1200)
            return self.graph.record_dialogue(text, self.answer(text))
        if action == "document-dialogue":
            return self._route(_text(body, "text", size=1200), detached=True)
        if action == "proof-check":
            goal = _text(body, "assertion", size=1200)
            inputs = body.get("inputs")
            if not isinstance(inputs, list) or not 1 <= len(inputs) <= 32 or any(
                not isinstance(text, str) or not 1 <= len(text.strip()) <= 1200 for text in inputs
            ):
                raise ValueError("Нужно от 1 до 32 непустых посылок, до 1200 знаков каждая.")
            return self.infer(goal, premises=[text.strip() for text in inputs])
        if action == "define":
            term = _text(body, "term", size=120)
            definition = _text(body, "definition", size=4000)
            source = _text(body, "source", default="Личная заметка", size=160)
            return self.save_definition(term, definition, source)
        if action == "accept":
            return self.graph.accept(_number(body, "fact"))
        if action == "connect":
            name = _text(body, "name", size=80).strip()
            url = _mcp_url(_text(body, "url", size=2048).strip())
            catalog = asyncio.run(_mcp_request(url))
            return self.graph.save_mcp(name, url, catalog)
        if action == "call":
            return self.call(body)
        if action == "link":
            return self.graph.link_mcp(
                _number(body, "note"), _number(body, "connection"), _text(body, "tool", size=200)
            )
        raise ValueError("Неизвестное действие.")

    def call(self, body: dict) -> dict:
        connection = self.graph.mcp_connection(_number(body, "connection"))
        name = _text(body, "tool", size=200)
        arguments = body.get("arguments")
        if not isinstance(arguments, dict):
            raise ValueError("Аргументы должны быть JSON-объектом.")
        if body.get("confirmed") is not True:
            raise ValueError("Подтверди запуск инструмента.")
        tool = next((item for item in connection["catalog"] if item["name"] == name), None)
        if tool is None:
            raise ValueError("Этого инструмента нет в сохранённом каталоге сервера.")
        from jsonschema import ValidationError, SchemaError, validators
        from referencing import Registry
        from referencing.exceptions import NoSuchResource, Unresolvable

        schema = tool["inputSchema"]

        def refuse_remote_schema(uri):
            raise NoSuchResource(ref=uri)

        validator = validators.validator_for(schema)
        try:
            validator.check_schema(schema)
            validator(schema, registry=Registry(retrieve=refuse_remote_schema)).validate(arguments)
        except ValidationError as exc:
            raise ValueError(f"Аргументы не соответствуют схеме: {exc.message[:300]}") from exc
        except (SchemaError, LookupError, Unresolvable) as exc:
            raise ValueError("Сервер предоставил схему, которую нельзя проверить локально.") from exc

        run_id = self.graph.start_mcp_run(connection["id"], name, arguments)
        try:
            response = asyncio.run(_mcp_request(_mcp_url(connection["url"]), name, arguments))
            outcome = "error" if response.get("isError") else "done"
            if len(json.dumps(response)) > 256 * 1024:
                response = {"message": "Ответ инструмента превышает 256 КБ и пропущен."}
        except (ValueError, OSError) as exc:
            outcome = "error"
            response = {"message": str(exc)}
        return self.graph.finish_mcp_run(run_id, outcome, response)


def make_server(canvas: Canvas, port: int = 0) -> ThreadingHTTPServer:
    token = secrets.token_hex(32)
    assets = {
        "/": ("index.html", "text/html"),
        "/canvas.css": ("canvas.css", "text/css"),
        "/canvas.js": ("canvas.js", "text/javascript"),
        "/workspace-scene.js": ("workspace-scene.js", "text/javascript"),
        "/workspace-draw.js": ("workspace-draw.js", "text/javascript"),
        "/workspace-file.js": ("workspace-file.js", "text/javascript"),
        "/course-provenance.flang": ("course-provenance.flang", "text/plain"),
        "/digitable-logo.png": ("digitable-logo.png", "image/png"),
    }
    if canvas.voice:
        assets["/voice.js"] = ("voice.js", "text/javascript")
        assets["/voice-capture.js"] = ("voice-capture.js", "text/javascript")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            pass

        def _send(self, status, content_type, data):
            self.send_response(status)
            charset = "; charset=utf-8" if content_type.startswith("text/") or content_type == "application/json" else ""
            self.send_header("Content-Type", content_type + charset)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
                "base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
                ("; media-src blob:" if canvas.voice else ""),
            )
            self.send_header("Permissions-Policy", "microphone=(self)" if canvas.voice else "microphone=()")
            self.end_headers()
            self.wfile.write(data)

        def _json(self, status, data):
            self._send(status, "application/json", json.dumps(data, ensure_ascii=False).encode())

        def _allowed(self, *, api=False):
            host = f"127.0.0.1:{self.server.server_port}"
            return (
                self.headers.get("Host") == host
                and self.headers.get("Origin", f"http://{host}") == f"http://{host}"
                and self.headers.get("Sec-Fetch-Site") not in {"cross-site", "same-site"}
                and (not api or hmac.compare_digest(
                    self.headers.get("X-Digit-Canvas", "").encode(), token.encode()
                ))
            )

        def do_GET(self):
            if self.path == "/favicon.ico" and self._allowed():
                self._send(204, "image/x-icon", b"")
                return
            if self.path in assets and self._allowed():
                filename, kind = assets[self.path]
                data = (_WEB / filename).read_bytes()
                if filename == "index.html":
                    data = data.replace(b"__DIGIT_VERSION__", f"v{__version__}".encode())
                    data = data.replace(b"__CANVAS_TOKEN__", token.encode()).replace(
                        b'<body data-mode="file">', b'<body data-mode="server">'
                    )
                    if canvas.voice:
                        data = data.replace(
                            b'<script src="./canvas.js" defer></script>',
                            b'<script src="./voice.js" defer></script>\n  <script src="./canvas.js" defer></script>',
                        )
                        if canvas.voice.can_speak:
                            data = data.replace(b'data-mode="server"', b'data-mode="server" data-speech="macos"')
                self._send(200, kind, data)
                return
            if not self._allowed(api=True):
                self._json(403, {"error": "Открой локальное полотно Digit."})
                return
            try:
                if self.path == "/api/graph":
                    result = canvas.snapshot()
                elif (request := urlsplit(self.path)).path in {"/api/catalog", "/api/course-text"}:
                    params = parse_qs(request.query)

                    def value(name, default=""):
                        return params.get(name, [default])[0]

                    if request.path == "/api/course-text":
                        result = canvas.course_text(value("node"), value("heading"), int(value("offset", "0")),
                                                    parse=value("flang") == "1")
                    elif value("expand") == "all":
                        result = canvas.catalog.graph_records()
                    elif node := value("node"):
                        result = canvas.catalog_detail(node)
                    else:
                        result = canvas.catalog.page(value("group", "all"), value("q"), int(value("offset", "0")),
                                                     section=value("section"), track=value("track"), topic=value("topic"))
                elif match := re.fullmatch(r"/api/(trace|mcp-run)/(\d+)", self.path):
                    trace = canvas.graph.trace if match[1] == "trace" else canvas.graph.mcp_run
                    result = trace(int(match[2]))
                else:
                    self._json(404, {"error": "Страница не найдена."})
                    return
            except ValueError as exc:
                self._json(404, {"error": str(exc)})
                return
            self._json(200, result)

        def do_POST(self):
            if not self._allowed(api=True):
                self._json(403, {"error": "Недействительный запрос полотна."})
                return
            capture = self.path == "/api/voice/transcribe"
            speaking = self.path == "/api/voice/speak"
            expected = "audio/wav" if capture else "application/json"
            if not self.path.startswith("/api/") or self.headers.get_content_type() != expected:
                self._json(415, {"error": f"Нужен запрос {expected} к API полотна."})
                return
            if (capture or speaking) and not canvas.voice:
                self._json(404, {"error": "Локальный голосовой режим не запущен."})
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= (MAX_AUDIO_BYTES if capture else _MAX_BODY):
                    raise ValueError("Размер запроса вне допустимого диапазона.")
                self.connection.settimeout(20)
                raw = self.rfile.read(size)
                if capture:
                    result = canvas.voice.transcribe(raw)
                else:
                    body = json.loads(raw)
                    if not isinstance(body, dict):
                        raise ValueError("Нужен JSON-объект.")
                    if speaking:
                        audio = canvas.voice.speak(_text(body, "text", size=1000))
                    else:
                        result = canvas.action(self.path.removeprefix("/api/"), body)
            except (ValueError, OSError) as exc:
                self._json(400, {"error": str(exc)})
                return
            except Exception:
                self._json(500, {"error": "Ошибка локального полотна или MCP-сервера."})
                return
            if speaking:
                self._send(200, "audio/wav", audio)
            else:
                self._json(200, result)

    return ThreadingHTTPServer(("127.0.0.1", port), Handler)


def serve(graph: KnowledgeGraph, port: int, flang_module: Path | None, voice_model: Path | None = None) -> int:
    if flang_module is not None:
        flang_module = flang_module.resolve(strict=True)
    voice = CanvasVoice(voice_model.resolve(strict=True)) if voice_model else None
    with make_server(Canvas(graph, flang_module, voice), port) as server:
        print(f"Граф Digit · http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0
