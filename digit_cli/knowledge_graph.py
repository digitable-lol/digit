"""Local, model-free prototype linking notes, skills and tool executions."""

from __future__ import annotations

import json
import re
import sqlite3
import subprocess
import sys
import unicodedata
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit


_PROJECT_NOTE = re.compile(
    r"(?P<alias>[^\r\n.!?—–]+?)\s+[—–-]\s+проект\s+"
    r"[«\"]?(?P<project>[a-zA-Z0-9][a-zA-Z0-9_.-]*)[»\"]?\s+в\s+Taskwarrior",
    re.IGNORECASE,
)
_SENTENCE_BOUNDARY = re.compile(r"(?<=[.!?])\s+|\n+")
_TOOL = "task.add"
SELF_NAME_TERM = "Моё имя"
_PERSON_NAME = re.compile(r"[А-ЯЁA-Z][а-яёa-z]+(?:[- ][А-ЯЁA-Z][а-яёa-z]+){0,2}")


def person_name(text: str) -> str | None:
    value = text.strip().rstrip(".!").strip(" «»\"")
    return value if len(value) <= 80 and _PERSON_NAME.fullmatch(value) else None


def _tool_info(name: str) -> dict:
    if _key(name) not in {_TOOL, "task", "taskwarrior"}:
        raise ValueError(f"Инструмент пока не подключён. Доступен Taskwarrior ({_TOOL}).")
    return {
        "id": _TOOL,
        "name": "Taskwarrior",
        "description": "Сохранить ссылку как задачу в выбранном проекте.",
        "inputs": {"description": "ссылка HTTP(S)", "project": "имя проекта"},
        "output": "UUID задачи",
        "confirmed_by": "digit knowledge apply",
    }


def _key(text: str) -> str:
    normalized = unicodedata.normalize("NFC", text).casefold().replace("ё", "е")
    return " ".join(normalized.strip().rstrip(".!?").split())


def _project_mentions(note: str):
    for sentence in _SENTENCE_BOUNDARY.split(note):
        quote = sentence.strip()
        match = _PROJECT_NOTE.fullmatch(quote.rstrip(".!?"))
        if match:
            alias = _key(match["alias"].strip(" «»\""))
            if alias:
                yield alias, match["project"], quote


def _check_url(text: str) -> str:
    if any(ch.isspace() or unicodedata.category(ch) == "Cc" for ch in text):
        raise ValueError("Укажи одну ссылку целиком.")
    parts = urlsplit(text)
    if parts.scheme not in {"https", "http"} or not parts.hostname or parts.username is not None:
        raise ValueError("Нужна ссылка HTTP(S) без учётных данных.")
    return text


def _flang_read(text: str, module: Path, definitions: list[dict] | None = None) -> dict:
    """Run the playground's generated reader against a locally supplied module."""
    from digit_cli.knowledge_inference import lexicon, read_batch

    return read_batch(module, [text], lexicon(definitions or []))[0]


def _mermaid(graph: dict) -> str:
    """Render the stored relationships for viewers that support Mermaid."""
    lines = ["flowchart LR", '    task_add["Инструмент task.add"]']

    def node(identifier: str, label: str):
        # Mermaid's decimal entities escape punctuation inside node labels.
        label = " ".join(label.split())
        escaped = "".join(char if char.isalnum() or char == " " else f"#{ord(char)};" for char in label)
        lines.append(f'    {identifier}["{escaped}"]')

    for note in graph["notes"]:
        note_node = f"note{note['id']}"
        node(note_node, f"Заметка {note['id']}: {note['source']}")
        if note["flang"] is not None:
            for sentence in note["flang"]["sentences"]:
                if sentence["status"] == "read":
                    statement = f"{note_node}_s{sentence['number']}"
                    node(statement, sentence["text"])
                    lines.append(f"    {note_node} --> {statement}")
    for definition in graph["definitions"]:
        definition_node = f"definition{definition['id']}"
        node(definition_node, definition["term"])
        lines.append(f"    note{definition['note_id']} --> {definition_node}")
    active = {}
    states = {"active": "действует", "candidate": "нужно принять", "superseded": "заменено"}
    for fact in graph["facts"]:
        fact_node = f"fact{fact['id']}"
        node(fact_node, f"{fact['alias']} → {fact['project']} ({states[fact['state']]})")
        lines.append(f"    note{fact['note_id']} --> {fact_node}")
        if fact["state"] == "active":
            active[fact["alias"]] = fact_node
    latest = {skill["phrase_key"]: skill["id"] for skill in graph["skills"]}
    for skill in graph["skills"]:
        skill_node = f"skill{skill['id']}"
        is_current = latest[skill["phrase_key"]] == skill["id"]
        suffix = "" if is_current else " (предыдущая версия)"
        node(skill_node, f"Навык: {skill['phrase']}{suffix}")
        if is_current and skill["alias"] in active:
            lines.append(f"    {active[skill['alias']]} --> {skill_node}")
        lines.append(f"    {skill_node} --> task_add")
    statuses = {"preview": "предпросмотр", "pending": "ожидает записи", "applied": "выполнен", "error": "ошибка"}
    for run in graph["runs"]:
        run_node = f"run{run['run_id']}"
        node(run_node, f"Запуск {run['run_id']}: {statuses[run['status']]}")
        lines.append(f"    skill{run['skill_id']} -.-> {run_node}")
        lines.append(f"    fact{run['fact_id']} -.-> {run_node}")
    return "\n".join(lines)


class KnowledgeGraph:
    """Keep provenance and revisions in the active Digit profile."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        with closing(self._connect()) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS notes (
                    id INTEGER PRIMARY KEY, source TEXT NOT NULL, body TEXT NOT NULL,
                    flang TEXT, added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS project_facts (
                    id INTEGER PRIMARY KEY, alias TEXT NOT NULL, project TEXT NOT NULL,
                    note_id INTEGER NOT NULL REFERENCES notes(id), quote TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('active', 'candidate', 'superseded'))
                );
                CREATE UNIQUE INDEX IF NOT EXISTS active_projects
                    ON project_facts(alias) WHERE state = 'active';
                CREATE TABLE IF NOT EXISTS definitions (
                    id INTEGER PRIMARY KEY, term TEXT NOT NULL, term_key TEXT NOT NULL,
                    body TEXT NOT NULL, note_id INTEGER NOT NULL REFERENCES notes(id)
                );
                CREATE INDEX IF NOT EXISTS definitions_term ON definitions(term_key, id);
                CREATE TABLE IF NOT EXISTS skills (
                    id INTEGER PRIMARY KEY, phrase TEXT NOT NULL, phrase_key TEXT NOT NULL,
                    alias TEXT NOT NULL, tool TEXT NOT NULL,
                    added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS conversation (
                    name TEXT PRIMARY KEY, url TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS canvas_dialogue (
                    id INTEGER PRIMARY KEY, text TEXT NOT NULL, result TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS runs (
                    id INTEGER PRIMARY KEY, trace TEXT NOT NULL,
                    added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS mcp_connections (
                    id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                    url TEXT NOT NULL UNIQUE, catalog TEXT NOT NULL,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS mcp_runs (
                    id INTEGER PRIMARY KEY, connection_id INTEGER NOT NULL REFERENCES mcp_connections(id),
                    tool TEXT NOT NULL, arguments TEXT NOT NULL,
                    outcome TEXT NOT NULL, response TEXT,
                    added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS note_mcp_links (
                    note_id INTEGER NOT NULL REFERENCES notes(id),
                    connection_id INTEGER NOT NULL REFERENCES mcp_connections(id),
                    tool TEXT NOT NULL, PRIMARY KEY(note_id, connection_id, tool)
                );
            """)

    def _connect(self):
        db = sqlite3.connect(self.path)
        db.execute("PRAGMA foreign_keys = ON")
        db.row_factory = sqlite3.Row
        return db

    def remember(self, text: str, source: str, reading: dict | None = None) -> dict:
        if not text.strip():
            raise ValueError("Заметка пуста.")
        found = []
        with closing(self._connect()) as db, db:
            note_id = db.execute(
                "INSERT INTO notes(source, body, flang) VALUES (?, ?, ?)",
                (source, text, json.dumps(reading, ensure_ascii=False) if reading is not None else None),
            ).lastrowid
            for alias, project, quote in _project_mentions(text):
                active = db.execute(
                    "SELECT project FROM project_facts WHERE alias = ? AND state = 'active'", (alias,)
                ).fetchone()
                state = "active" if active is None else "candidate"
                if active and active["project"] == project:
                    found.append({"alias": alias, "project": project, "state": "already_known"})
                    continue
                fact_id = db.execute(
                    "INSERT INTO project_facts(alias, project, note_id, quote, state) VALUES (?, ?, ?, ?, ?)",
                    (alias, project, note_id, quote, state),
                ).lastrowid
                found.append({"id": fact_id, "alias": alias, "project": project, "state": state})
        return {"note_id": note_id, "facts": found, "flang": reading}

    def remember_definition(self, term: str, definition: str, source: str) -> dict:
        with closing(self._connect()) as db, db:
            note_id = db.execute(
                "INSERT INTO notes(source, body) VALUES (?, ?)", (source, f"{term} — {definition}")
            ).lastrowid
            definition_id = db.execute(
                "INSERT INTO definitions(term, term_key, body, note_id) VALUES (?, ?, ?, ?)",
                (term, _key(term), definition, note_id),
            ).lastrowid
        return {"id": definition_id, "term": term, "body": definition, "note_id": note_id, "source": source}

    def definition_for(self, term: str) -> dict | None:
        with closing(self._connect()) as db:
            row = db.execute("""
                SELECT definitions.*, notes.source FROM definitions JOIN notes ON notes.id = definitions.note_id
                WHERE term_key = ? ORDER BY definitions.id DESC LIMIT 1
            """, (_key(term),)).fetchone()
        return dict(row) if row is not None else None

    def speaker_identity(self) -> dict | None:
        explicit = self.definition_for(SELF_NAME_TERM)
        if explicit and (name := person_name(explicit["body"])):
            return {**explicit, "name": name}
        # Older profiles saved «Марат — это я» as an ordinary definition.
        # A newer «Марат — имя» describes the word; it doesn't retract that relation.
        with closing(self._connect()) as db:
            rows = db.execute("""
                SELECT definitions.*, notes.source FROM definitions
                JOIN notes ON definitions.note_id = notes.id ORDER BY definitions.id DESC
            """)
            for row in rows:
                if _key(row["body"]) == "это я" and (name := person_name(row["term"])):
                    return {**dict(row), "name": name}
        return None

    def flang_context(self) -> tuple[list[dict], list[dict]]:
        """Only explicit definitions and notes submitted through the Flang reader."""
        with closing(self._connect()) as db, db:
            db.execute("BEGIN")
            definitions = [dict(row) for row in db.execute("""
                SELECT definitions.*, notes.source FROM definitions
                JOIN notes ON definitions.note_id = notes.id
                JOIN (SELECT MAX(id) AS id FROM definitions GROUP BY term_key) latest
                ON definitions.id = latest.id ORDER BY definitions.id
            """)]
            notes = [dict(row) for row in db.execute(
                "SELECT id, source, body FROM notes WHERE flang IS NOT NULL ORDER BY id",
            )]
        return definitions, notes

    def accept(self, fact_id: int) -> dict:
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            candidate = db.execute(
                "SELECT * FROM project_facts WHERE id = ? AND state = 'candidate'", (fact_id,)
            ).fetchone()
            if candidate is None:
                raise ValueError("Такого кандидата нет.")
            db.execute(
                "UPDATE project_facts SET state = 'superseded' WHERE alias = ? AND state = 'active'",
                (candidate["alias"],),
            )
            db.execute("UPDATE project_facts SET state = 'active' WHERE id = ?", (fact_id,))
        return {**dict(candidate), "state": "active"}

    def teach(self, phrase: str, alias: str) -> dict:
        alias_key = _key(alias)
        phrase_key = _key(phrase)
        if not phrase_key:
            raise ValueError("Укажи фразу запуска.")
        with closing(self._connect()) as db, db:
            if self._fact(db, alias_key) is None:
                raise ValueError("Сначала добавь заметку, где указан проект для этого имени.")
            skill_id = db.execute(
                "INSERT INTO skills(phrase, phrase_key, alias, tool) VALUES (?, ?, ?, ?)",
                (phrase, phrase_key, alias_key, _TOOL),
            ).lastrowid
        return {"skill_id": skill_id, "phrase": phrase, "alias": alias_key, "tool": _TOOL}

    @staticmethod
    def _fact(db, alias: str):
        return db.execute("""
            SELECT project_facts.*, notes.source FROM project_facts
            JOIN notes ON notes.id = project_facts.note_id
            WHERE alias = ? AND state = 'active'
        """, (alias,)).fetchone()

    def say(self, text: str, conversation: str) -> dict:
        if text.strip().lower().startswith(("https://", "http://")):
            url = _check_url(text.strip())
            with closing(self._connect()) as db, db:
                db.execute("""
                    INSERT INTO conversation(name, url) VALUES (?, ?)
                    ON CONFLICT(name) DO UPDATE SET url = excluded.url
                """, (conversation, url))
            return {"status": "context", "conversation": conversation, "url": url}

        with closing(self._connect()) as db, db:
            skill = db.execute(
                "SELECT * FROM skills WHERE phrase_key = ? ORDER BY id DESC LIMIT 1", (_key(text),)
            ).fetchone()
            if skill is None:
                return {"status": "clarify", "reason": "unknown-phrase",
                        "message": "Я не знаю эту фразу. Какой навык она должна запускать?"}
            current = db.execute("SELECT url FROM conversation WHERE name = ?", (conversation,)).fetchone()
            if current is None:
                return {"status": "clarify", "message": "Какую ссылку сохранить? Пришли её отдельной репликой."}
            fact = self._fact(db, skill["alias"])
            if fact is None:
                raise ValueError("У навыка нет действующего правила проекта.")
            trace = {
                "utterance": text,
                "conversation": conversation,
                "skill": dict(skill),
                "fact": dict(fact),
                "call": {
                    "tool": skill["tool"],
                    "arguments": {"description": current["url"], "project": fact["project"]},
                },
                "status": "preview",
            }
            run_id = db.execute(
                "INSERT INTO runs(trace) VALUES (?)", (json.dumps(trace, ensure_ascii=False),)
            ).lastrowid
        return {"run_id": run_id, **trace}

    def apply(self, run_id: int, data_dir: Path) -> dict:
        from digit_cli.tasks_cli import Tracker, TrackerError, new_uuid

        data_dir = data_dir.resolve(strict=True)
        if not data_dir.is_dir():
            raise ValueError("Укажи папку данных Taskwarrior.")
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            trace = self._run(db, run_id)
            if trace["status"] == "preview":
                trace.update(status="pending", task_uuid=new_uuid(), task_data=str(data_dir))
                self._save_run(db, run_id, trace)
            elif trace["task_data"] != str(data_dir):
                raise ValueError("Этот запуск уже привязан к другой папке Taskwarrior.")

        # The UUID and destination are durable before invoking Taskwarrior.
        # Serialize external writes so two confirmations cannot import the same task.
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            trace = self._run(db, run_id)
            if trace["status"] != "applied":
                tracker = Tracker(data_dir)
                try:
                    task_uuid = trace["task_uuid"]
                    arguments = trace["call"]["arguments"]
                    if tracker.get(task_uuid) is None:
                        tracker.add(**arguments, task_uuid=task_uuid)
                    stored = tracker.require(task_uuid)
                    if any(stored.get(field) != value for field, value in arguments.items()):
                        raise TrackerError("Сохранённая задача отличается от предпросмотра.")
                    trace["status"] = "applied"
                    trace.pop("error", None)
                except (TrackerError, OSError) as exc:
                    trace.update(status="error", error=str(exc))
                self._save_run(db, run_id, trace)
        return trace

    @staticmethod
    def _save_run(db, run_id: int, trace: dict):
        body = {key: value for key, value in trace.items() if key not in {"run_id", "added_at"}}
        db.execute("UPDATE runs SET trace = ? WHERE id = ?", (json.dumps(body, ensure_ascii=False), run_id))

    def show(self) -> dict:
        with closing(self._connect()) as db, db:
            db.execute("BEGIN")
            notes = [dict(row) for row in db.execute("SELECT * FROM notes ORDER BY id")]
            for note in notes:
                note["flang"] = json.loads(note["flang"]) if note["flang"] is not None else None
            runs = [self._run(db, row["id"]) for row in db.execute("SELECT id FROM runs ORDER BY id")]
            return {
                "notes": notes,
                "definitions": [dict(row) for row in db.execute("SELECT * FROM definitions ORDER BY id")],
                "facts": [dict(row) for row in db.execute("SELECT * FROM project_facts ORDER BY id")],
                "skills": [dict(row) for row in db.execute("SELECT * FROM skills ORDER BY id")],
                "tools": [_TOOL],
                "runs": [
                    {"run_id": run["run_id"], "status": run["status"],
                     "skill_id": run["skill"]["id"], "fact_id": run["fact"]["id"]}
                    for run in runs
                ],
                "mcp": [self._mcp_row(row) for row in db.execute("SELECT * FROM mcp_connections ORDER BY id")],
                "mcp_runs": [dict(row) for row in db.execute("""
                    SELECT id, connection_id, tool, outcome, added_at
                    FROM mcp_runs ORDER BY id DESC LIMIT 50
                """)],
                "mcp_links": [dict(row) for row in db.execute(
                    "SELECT note_id, connection_id, tool FROM note_mcp_links ORDER BY note_id, connection_id, tool"
                )],
            }

    def dialogue(self) -> list[dict]:
        with closing(self._connect()) as db:
            rows = db.execute("SELECT id, text, result FROM canvas_dialogue ORDER BY id DESC LIMIT 50").fetchall()
        return [{"id": row["id"], "text": row["text"], **json.loads(row["result"])} for row in reversed(rows)]

    def record_dialogue(self, text: str, result: dict) -> dict:
        with closing(self._connect()) as db, db:
            turn_id = db.execute(
                "INSERT INTO canvas_dialogue(text, result) VALUES (?, ?)",
                (text, json.dumps(result, ensure_ascii=False)),
            ).lastrowid
        return {"id": turn_id, "text": text, **result}

    @staticmethod
    def _mcp_row(row) -> dict:
        result = dict(row)
        result["catalog"] = json.loads(result["catalog"])
        return result

    def save_mcp(self, name: str, url: str, catalog: list[dict]) -> dict:
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT id, name, url FROM mcp_connections WHERE name = ? OR url = ?", (name, url)
            ).fetchall()
            catalog_json = json.dumps(catalog, ensure_ascii=False)
            if not row:
                connection_id = db.execute(
                    "INSERT INTO mcp_connections(name, url, catalog) VALUES (?, ?, ?)",
                    (name, url, catalog_json),
                ).lastrowid
            elif len(row) == 1 and row[0]["url"] == url and row[0]["name"].casefold() == name.casefold():
                connection_id = row[0]["id"]
                db.execute(
                    "UPDATE mcp_connections SET catalog = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                    (catalog_json, connection_id),
                )
            else:
                raise ValueError("Это имя или URL уже относится к другому подключению.")
            return self._mcp_row(db.execute("SELECT * FROM mcp_connections WHERE id = ?", (connection_id,)).fetchone())

    def mcp_connection(self, connection_id: int) -> dict:
        with closing(self._connect()) as db:
            row = db.execute("SELECT * FROM mcp_connections WHERE id = ?", (connection_id,)).fetchone()
        if row is None:
            raise ValueError("Подключение MCP не найдено.")
        return self._mcp_row(row)

    def start_mcp_run(self, connection_id: int, tool: str, arguments: dict) -> int:
        with closing(self._connect()) as db, db:
            return db.execute(
                "INSERT INTO mcp_runs(connection_id, tool, arguments, outcome) VALUES (?, ?, ?, 'pending')",
                (connection_id, tool, json.dumps(arguments, ensure_ascii=False)),
            ).lastrowid

    def link_mcp(self, note_id: int, connection_id: int, tool: str) -> dict:
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            server = db.execute("SELECT catalog FROM mcp_connections WHERE id = ?", (connection_id,)).fetchone()
            if server is None or all(item["name"] != tool for item in json.loads(server["catalog"])):
                raise ValueError("Инструмент MCP не найден.")
            if db.execute("SELECT id FROM notes WHERE id = ?", (note_id,)).fetchone() is None:
                raise ValueError("Заметка не найдена.")
            db.execute(
                "INSERT OR IGNORE INTO note_mcp_links(note_id, connection_id, tool) VALUES (?, ?, ?)",
                (note_id, connection_id, tool),
            )
        return {"note_id": note_id, "connection_id": connection_id, "tool": tool}

    def finish_mcp_run(self, run_id: int, outcome: str, response: dict) -> dict:
        with closing(self._connect()) as db, db:
            db.execute(
                "UPDATE mcp_runs SET outcome = ?, response = ? WHERE id = ?",
                (outcome, json.dumps(response, ensure_ascii=False), run_id),
            )
        return self.mcp_run(run_id)

    def mcp_run(self, run_id: int) -> dict:
        with closing(self._connect()) as db:
            row = db.execute("SELECT * FROM mcp_runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise ValueError("Вызов MCP не найден.")
        result = dict(row)
        for field in ("arguments", "response"):
            result[field] = json.loads(row[field]) if row[field] is not None else None
        return result

    @staticmethod
    def _run(db, run_id: int) -> dict:
        row = db.execute("SELECT trace, added_at FROM runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise ValueError("Запуск не найден.")
        return {"run_id": run_id, "added_at": row["added_at"], **json.loads(row["trace"])}

    def trace(self, run_id: int) -> dict:
        with closing(self._connect()) as db:
            return self._run(db, run_id)


def register_cli(parser):
    commands = parser.add_subparsers(dest="graph_command", required=True)
    remember = commands.add_parser("remember", help="Сохранить заметку и извлечь известные правила")
    remember.add_argument("text", help="Текст заметки или - для чтения из stdin")
    remember.add_argument("--source", default="личная заметка")
    remember.add_argument("--flang-module", type=Path, help="Доверенный локальный argue-page.js из сборки flang")
    accept = commands.add_parser("accept", help="Принять новое правило вместо действующего")
    accept.add_argument("fact", type=int)
    teach = commands.add_parser("teach", help="Привязать свою фразу к сохранению ссылки в проект")
    teach.add_argument("phrase")
    teach.add_argument("--project", required=True, help="Имя проекта, использованное в заметке")
    say = commands.add_parser("say", help="Передать ссылку или вызвать навык")
    say.add_argument("text")
    say.add_argument("--conversation", default="default")
    apply = commands.add_parser("apply", help="Подтвердить конкретный предпросмотр")
    apply.add_argument("run", type=int)
    apply.add_argument("--task-data", type=Path, required=True, help="Папка данных Taskwarrior")
    show = commands.add_parser("show", help="Посмотреть знания, навыки и список запусков")
    show.add_argument("--mermaid", action="store_true", help="Вывести схему Mermaid")
    tool = commands.add_parser("tool", help="Найти подключённый инструмент по имени")
    tool.add_argument("name")
    trace = commands.add_parser("trace", help="Объяснить, почему Digit выбрал это действие")
    trace.add_argument("run", type=int)
    commands.add_parser("sync-courses", help="Обновить локальный поисковый индекс публичных материалов Digitable Courses")
    corpus = commands.add_parser("sync-course-corpus", help="Загрузить публичные тексты Courses и построить локальный индекс")
    corpus.add_argument("--max-pages", type=int, help="Ограничить число первыми страницами для пробного импорта")
    site = commands.add_parser("build-browser", help="Собрать статическое браузерное демо без личных данных")
    site.add_argument("output", type=Path)
    site.add_argument("--flang-module", required=True, type=Path)
    site.add_argument("--flang-utterance", required=True, type=Path, help="Скомпилированный russian_utterance_evidence.js")
    site.add_argument("--flang-license", required=True, type=Path, help="LICENSE из исходников Flang")
    site.add_argument("--morphology", required=True, type=Path, help="Распакованный Az.js 0.2.3 с LICENSE")
    site.add_argument("--live-voice-assets", type=Path, help="Каталог с браузерным Vosk и русской моделью")
    canvas = commands.add_parser("serve", help="Открыть локальное полотно графа и MCP")
    canvas.add_argument("--port", type=int, default=8767)
    canvas.add_argument("--flang-module", type=Path, help="Доверенный argue-page.js из сборки flang")
    canvas.add_argument("--voice-model", type=Path, help="Локальный каталог русской модели Vosk; включает голос")
    parser.set_defaults(func=_command)


def _command(args):
    from digit_constants import get_digit_home

    try:
        command = args.graph_command
        home = get_digit_home()
        if command == "sync-courses":
            from digit_cli.knowledge_catalog import sync_courses

            home.mkdir(parents=True, exist_ok=True)
            print(json.dumps(sync_courses(home), ensure_ascii=False))
            return 0
        if command == "sync-course-corpus":
            from digit_cli.knowledge_corpus import sync_corpus

            if args.max_pages is not None and args.max_pages < 1:
                raise ValueError("Лимит должен быть положительным.")
            print(json.dumps(sync_corpus(home, max_pages=args.max_pages), ensure_ascii=False))
            return 0
        if command == "build-browser":
            from digit_cli.knowledge_browser_build import build_browser

            result = build_browser(
                home, args.output, args.flang_module, args.flang_utterance, args.morphology, args.flang_license,
                args.live_voice_assets,
            )
            print(json.dumps(result, ensure_ascii=False))
            return 0
        graph = KnowledgeGraph(home / "knowledge-graph.sqlite3")
        if command == "remember":
            text = sys.stdin.read() if args.text == "-" else args.text
            reading = _flang_read(text, args.flang_module, graph.flang_context()[0]) if args.flang_module else None
            result = graph.remember(text, args.source, reading)
        elif command == "accept":
            result = graph.accept(args.fact)
        elif command == "teach":
            result = graph.teach(args.phrase, args.project)
        elif command == "say":
            result = graph.say(args.text, args.conversation)
        elif command == "apply":
            result = graph.apply(args.run, args.task_data)
        elif command == "show":
            result = graph.show()
            if args.mermaid:
                print(_mermaid(result))
                return 0
        elif command == "tool":
            result = _tool_info(args.name)
        elif command == "serve":
            from digit_cli.knowledge_canvas import serve

            return serve(graph, args.port, args.flang_module, args.voice_model)
        else:
            result = graph.trace(args.run)
    except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return int(result.get("status") == "error")
