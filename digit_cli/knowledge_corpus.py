"""Local full-text Courses mirror. Markdown is data, never agent instructions."""

from __future__ import annotations

import json
import re
import sqlite3
import textwrap
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from html.parser import HTMLParser
from pathlib import Path
from urllib.request import build_opener

from digit_cli.knowledge_catalog import COURSES, _NoRedirect, _bounded_read, _public_path, _str
from digit_cli.knowledge_graph import _key


_CORPUS = "knowledge-courses-corpus.sqlite3"
_PORTAL_GRAPH = COURSES + "/knowledge-graph.json"
_HEADING = re.compile(r"^#{1,6}\s+(.+)")
_TOKEN = re.compile(r"[\w-]{2,}")
_LINK = re.compile(r"!?\[([^\]]*)\]\([^\n)]*\)")
_STOP = {"все", "что", "как", "для", "мне", "есть", "это", "про", "где", "могу", "такое"}
_INDEX_VERSION = 2


def _read_url(url: str) -> bytes:
    with build_opener(_NoRedirect()).open(url, timeout=12) as response:
        return _bounded_read(response)


def _pages(index: list[dict], portal_graph: dict) -> dict[str, str]:
    pages = {}

    def add(entries):
        for entry in entries:
            path = _public_path(entry.get("u"))
            if path:
                path = path.split("#", 1)[0].split("?", 1)[0]
                pages.setdefault(path, _str(entry.get("t"), 240) or path)
            add(entry.get("k", []))

    add(index)
    add(portal_graph.get("books", []))
    add(portal_graph.get("booksOut", []))
    for stage in portal_graph.get("stages", []):
        for track in stage.get("tracks", []):
            add(track.get("arts", []))
    return pages


class _PublicBody(HTMLParser):
    """Keep the article/main body, never scripts, forms or global navigation."""

    _SKIP = {"script", "style", "nav", "footer", "form", "aside", "template", "svg", "button"}
    _BLOCKS = {"p", "li", "td", "blockquote", "pre", "details", "section"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.active = None
        self.skipped = []
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if self.active is None and tag in {"main", "article"}:
            self.active = tag
        if self.active is None:
            return
        if tag in self._SKIP:
            self.skipped.append(tag)
        if not self.skipped and tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            self.parts.extend(("\n\n", "#" * int(tag[1]), " "))

    def handle_endtag(self, tag):
        if self.skipped:
            if self.skipped[-1] == tag:
                self.skipped.pop()
            return
        if tag == self.active:
            self.active = None
        if tag in self._BLOCKS or tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            self.parts.append("\n\n")

    def handle_data(self, data):
        if self.active and not self.skipped:
            self.parts.append(data)


def _fetch_document(item: tuple[str, str]) -> tuple[str, str, str | None, str]:
    path, title = item
    try:
        raw = _read_url(COURSES + path.rstrip("/") + "/index.md").decode("utf-8-sig")
        if re.search(r"(?m)^> Источник: https://courses\.digitable\.life/", raw[:1500]):
            heading = re.search(r"(?m)^#\s+(.+)$", raw)
            return path, heading[1] if heading else title, raw, "indexed"
    except (OSError, ValueError):
        pass
    try:
        body = _PublicBody()
        body.feed(_read_url(COURSES + path).decode("utf-8-sig"))
        raw = "".join(body.parts).strip()
        if raw:
            return path, title, raw, "html"
        return path, title, None, "no-readable-body"
    except (OSError, ValueError) as exc:
        return path, title, None, str(getattr(exc, "code", "unavailable"))


def _passages(raw: str):
    heading = "Введение"
    for block in re.split(r"\n\s*\n", raw):
        if not block.strip() or block.lstrip().startswith("> Источник:"):
            continue
        lines = block.splitlines()
        names = [match[1] for line in lines if (match := _HEADING.match(line))]
        if names:
            heading = names[-1]
        text = _LINK.sub(r"\1", " ".join(line for line in lines if not _HEADING.match(line)))
        text = " ".join(text.replace("**", "").replace("`", "").split())
        for part in textwrap.wrap(text, width=4_000):
            yield heading, part


def _connect(home: Path):
    db = sqlite3.connect(home / _CORPUS)
    db.row_factory = sqlite3.Row
    return db


def sync_corpus(home: Path, *, workers: int = 8, max_pages: int | None = None) -> dict:
    with (home / "knowledge-courses-index.json").open("rb") as stream:
        index = json.loads(_bounded_read(stream))
    source_graph = json.loads(_read_url(_PORTAL_GRAPH))
    targets = list(_pages(index, source_graph).items())[:max_pages]
    with closing(_connect(home)) as db, db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS documents(path TEXT PRIMARY KEY, title TEXT NOT NULL, raw TEXT, status TEXT NOT NULL);
            CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(path UNINDEXED, heading, body, tokenize='unicode61');
        """)
        if db.execute("PRAGMA user_version").fetchone()[0] != _INDEX_VERSION:
            with db:
                db.execute("DELETE FROM passages")
                for existing in db.execute("SELECT path, raw FROM documents WHERE raw IS NOT NULL"):
                    _index_passages(db, existing["path"], existing["raw"])
                db.execute(f"PRAGMA user_version = {_INDEX_VERSION}")
        cached = {row[0] for row in db.execute("SELECT path FROM documents WHERE raw IS NOT NULL")}
        queue = [item for item in targets if item[0] not in cached]
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for path, title, raw, status in pool.map(_fetch_document, queue):
                with db:
                    db.execute("INSERT OR REPLACE INTO documents VALUES (?, ?, ?, ?)", (path, title, raw, status))
                    if raw:
                        db.execute("DELETE FROM passages WHERE path = ?", (path,))
                        _index_passages(db, path, raw)
    return corpus_status(home)


def _index_passages(db, path, raw):
    db.executemany("INSERT INTO passages(path, heading, body) VALUES (?, ?, ?)",
                   ((path, heading, text) for heading, text in _passages(raw)))


def corpus_status(home: Path) -> dict:
    if not (home / _CORPUS).is_file():
        return {"documents": 0, "passages": 0, "unavailable": 0}
    with closing(_connect(home)) as db:
        return {"documents": db.execute("SELECT count(*) FROM documents WHERE raw IS NOT NULL").fetchone()[0],
                "passages": db.execute("SELECT count(*) FROM passages").fetchone()[0],
                "unavailable": db.execute("SELECT count(*) FROM documents WHERE raw IS NULL").fetchone()[0]}


def retrieve(home: Path, query: str, *, path: str = "", limit: int = 4) -> list[dict]:
    words = sorted(set(_TOKEN.findall(_key(query))) - _STOP)
    if not words or not (home / _CORPUS).is_file():
        return []
    expression = " AND ".join(f'"{word}"' for word in words[:10])
    with closing(_connect(home)) as db:
        rows = db.execute("""
            SELECT passages.path, heading, body, documents.title
            FROM passages JOIN documents ON documents.path = passages.path
            WHERE passages MATCH ? AND (? = '' OR passages.path = ?)
            ORDER BY bm25(passages, 0, 3, 1) LIMIT ?
        """, (expression, path, path, limit))
        return [{"url": COURSES + row["path"], "title": row["title"], "heading": row["heading"],
                 "text": row["body"]} for row in rows]


def document_sections(home: Path, path: str) -> list[dict]:
    if not (home / _CORPUS).is_file():
        return []
    with closing(_connect(home)) as db:
        return [dict(row) for row in db.execute("""
            SELECT heading AS title, count(*) AS count FROM passages
            WHERE path = ? GROUP BY heading ORDER BY min(rowid)
        """, (path,))]


def section_page(home: Path, path: str, title: str, offset: int) -> dict:
    if not (home / _CORPUS).is_file() or not 0 <= offset <= 100_000 or len(title) > 400:
        raise ValueError("Раздел корпуса недоступен.")
    size = 8
    with closing(_connect(home)) as db:
        passages = db.execute("SELECT body FROM passages WHERE path = ? AND heading = ? ORDER BY rowid LIMIT ? OFFSET ?",
                              (path, title, size + 1, offset)).fetchall()
    return {"heading": title, "url": COURSES + path, "passages": [row["body"] for row in passages[:size]],
            "offset": offset, "limit": size, "more": len(passages) > size}
