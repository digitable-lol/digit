"""Read-only references for the local graph; catalog entries are not instructions to execute."""

from __future__ import annotations

import json
import os
import re
import tempfile
from collections import Counter
from dataclasses import dataclass
from functools import cached_property, lru_cache
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener

from digit_cli.knowledge_graph import _key


COURSES = "https://courses.digitable.life"
TOOLS = "https://tools.digitable.life"
COURSES_INDEX = COURSES + "/search-index.json"
GROUPS = {
    "creative": "Рисование и дизайн", "skills": "Навыки Digit", "tools": "Digitable Tools", "courses": "Digitable Courses",
}
_PAGE_SIZE = 24
_MAX_INDEX = 8 * 1024 * 1024
_WORDS = re.compile(r"[a-zа-я0-9]+")
_STOP_WORDS = {"в", "на", "из", "по", "о", "об", "и", "с", "про", "для"}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _words(text: str) -> frozenset[str]:
    return frozenset(_WORDS.findall(_key(text))) - _STOP_WORDS


def _str(value, length: int) -> str:
    return " ".join(value.split())[:length] if isinstance(value, str) else ""


def _strings(value) -> list[str]:
    return [word for item in value[:40] if (word := _str(item, 100))] if isinstance(value, list) else []


def _public_path(value) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"/[^/\\\s][^\\\s]{0,350}", value):
        return ""
    parts = urlsplit(value)
    return value if not (parts.netloc or parts.scheme or ".." in parts.path.split("/")) else ""


@dataclass(frozen=True)
class Entry:
    node: str
    group: str
    title: str
    category: str
    description: str
    url: str = ""
    keywords: str = ""
    searchable: str = ""
    related: tuple[str, ...] = ()
    guide: Path | None = None
    section: str = ""
    topics: tuple[str, ...] = ()

    def card(self) -> dict:
        return {key: getattr(self, key) for key in ("node", "group", "title", "category", "description", "url")}


def _course_entries(data: bytes) -> list[Entry]:
    raw = json.loads(data)
    if not isinstance(raw, list):
        raise ValueError("Некорректный формат публичного индекса Courses.")
    materials, tracks = {}, {}
    for row in raw:
        if not isinstance(row, dict):
            continue
        path, title = _public_path(row.get("u")), _str(row.get("t"), 200)
        if not path or not title:
            continue
        name, slug = _str(row.get("n"), 180), _str(row.get("d"), 100)
        category = name or {"video": "Видео", "learn": "Тренажёр", "roadmap": "Карта обучения",
                            "spec": "Кейсы", "communication-engineering": "Communication Engineering"}.get(_str(row.get("c"), 60), "Материал")
        track_key = "course-track:" + slug if name and slug else ""
        section = _str(row.get("p"), 180) or ("Главы курсов" if track_key else category)
        topics = tuple(_strings(row.get("g")))
        materials[path] = Entry("course:" + path, "courses", title, category,
                                _str(row.get("s"), 340) or _str(row.get("b"), 340), COURSES + path,
                                " ".join(topics),
                                " ".join(_str(row.get(field), 360) for field in ("b", "h")),
                                related=(track_key,) if track_key else (), section=section, topics=topics)
        if track_key and (track_key not in tracks or path.endswith("/00-overview/")):
            tracks[track_key] = Entry(track_key, "courses", name, _str(row.get("p"), 180) or "Курс",
                                      _str(row.get("r"), 340), COURSES + path, slug, section="Учебные треки")
    if not materials:
        raise ValueError("В публичном индексе Courses нет материалов.")
    return [*tracks.values(), *materials.values()]


def _bounded_read(stream) -> bytes:
    data = stream.read(_MAX_INDEX + 1)
    if len(data) > _MAX_INDEX:
        raise ValueError("Индекс Courses превышает 8 МБ.")
    return data


def sync_courses(home: Path) -> dict:
    """Explicit refresh; malformed/unavailable upstream never replaces a good index."""
    with build_opener(_NoRedirect()).open(COURSES_INDEX, timeout=15) as response:
        data = _bounded_read(response)
    entries = _course_entries(data)
    path = home / "knowledge-courses-index.json"
    with tempfile.NamedTemporaryFile(dir=home, prefix=".knowledge-courses-", delete=False) as temp:
        temp_path = Path(temp.name)
        try:
            temp.write(data)
            temp.close()
            os.replace(temp_path, path)
        finally:
            temp_path.unlink(missing_ok=True)
    tracks = sum(entry.node.startswith("course-track:") for entry in entries)
    return {"tracks": tracks, "materials": len(entries) - tracks, "source": COURSES_INDEX}


@lru_cache(maxsize=4)
def _cached_courses(path: Path, version: tuple[int, int, int]) -> tuple[Entry, ...]:
    with path.open("rb") as stream:
        return tuple(_course_entries(_bounded_read(stream)))


class Catalog:
    def __init__(self, home: Path, skills_dir: Path | None = None, tools_path: Path | None = None):
        self.course_index = home / "knowledge-courses-index.json"
        self.skills_dir = skills_dir
        self.tools_path = tools_path

    @cached_property
    def _bundled(self) -> tuple[Entry, ...]:
        from agent.skill_utils import is_excluded_skill_path, parse_frontmatter
        from digit_constants import get_bundled_skills_dir

        root = (self.skills_dir or get_bundled_skills_dir(Path(__file__).parent.parent / "skills")).resolve()
        entries = []
        for path in sorted(root.glob("**/SKILL.md")):
            relative = path.relative_to(root)
            if is_excluded_skill_path(relative, root=root) or not path.resolve().is_relative_to(root):
                continue
            try:
                with path.open(encoding="utf-8") as stream:
                    meta, _ = parse_frontmatter(stream.read(12_000))
            except (OSError, UnicodeError, ValueError):
                continue
            name, category = _str(meta.get("name"), 120), relative.parts[0]
            if not name or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name):
                continue
            extra = meta.get("metadata")
            digit = extra.get("digit") if isinstance(extra, dict) else None
            digit = digit if isinstance(digit, dict) else {}
            related = ["bundled:" + item for item in _strings(digit.get("related_skills"))]
            if name in {"digitable-courses", "digitable-tools", "digit-tools-core"}:
                related.append("catalog:" + ("courses" if name == "digitable-courses" else "tools"))
            if name == "ascii-art":
                related.append("webtool:ascii-text-drawer")
            entries.append(Entry("bundled:" + name, "creative" if category == "creative" else "skills", name,
                                 category, _str(meta.get("description"), 480),
                                 keywords=" ".join(_strings(digit.get("tags"))), related=tuple(related), guide=path))

        tool_catalog = self.tools_path or Path(__file__).with_name("ruleparse") / "tool_catalog.json"
        raw = json.loads(tool_catalog.read_text(encoding="utf-8"))["tools"]
        if self.tools_path is None and not any(row["tool_id"] == "backup-script-generator" for row in raw):
            # Registered on Digitable Tools, beyond the tool catalog used by ruleparse.
            raw.append({"tool_id": "backup-script-generator", "path": "/backup-script-generator", "registered": True,
                        "category": "Development", "title_ru": "Генератор скриптов резервного копирования",
                        "description_ru": "Шаблоны бэкапа и восстановления для rsync, tar и GPG.",
                        "keywords": ["backup", "rsync", "tar", "gpg", "бэкап"]})
        for row in raw:
            path = _public_path(row.get("path"))
            if row.get("registered") and path:
                entries.append(Entry("webtool:" + row["tool_id"], "tools", row["title_ru"], row["category"],
                                     row["description_ru"], TOOLS + path,
                                     " ".join([row["tool_id"], *_strings(row.get("keywords"))])))
        return tuple(entries)

    def _entries(self) -> tuple[Entry, ...]:
        try:
            stat = self.course_index.stat()
            courses = _cached_courses(self.course_index, (stat.st_ino, stat.st_mtime_ns, stat.st_size))
        except (OSError, ValueError):
            courses = ()
        return (*self._bundled, *courses)

    @staticmethod
    def _in_group(entry: Entry, group: str) -> bool:
        return entry.group == group or group == "all" or (group == "skills" and entry.group == "creative")

    @staticmethod
    def _section(entry: Entry) -> str:
        return entry.section or entry.category

    def groups(self) -> list[dict]:
        entries = self._entries()
        groups = []
        for key, label in GROUPS.items():
            sections = Counter(self._section(entry) for entry in entries if self._in_group(entry, key))
            groups.append({"node": f"catalog:{key}", "group": key, "title": label, "count": sections.total(),
                           "sections": [{"title": title, "count": amount} for title, amount in sorted(sections.items())]})
        return groups

    def skill_card(self, name: str) -> dict | None:
        node = "bundled:" + name
        return next((entry.card() for entry in self._bundled if entry.node == node), None)

    def course_topic(self, title: str) -> dict | None:
        """Use a unique title or an unambiguous track's name before its subtitle."""
        key = _key(title)
        courses = [entry for entry in self._entries() if entry.group == "courses" and entry.description]
        exact = [entry for entry in courses if _key(entry.title) == key]
        matches = exact or [entry for entry in courses if entry.node.startswith("course-track:")
                            and ":" in entry.title and _key(entry.title.split(":", 1)[0]) == key]
        # A track and its overview can share a title. Keep one card per source URL.
        by_url = {entry.url: entry for entry in reversed(matches)}
        return next(iter(by_url.values())).card() if len(by_url) == 1 else None

    def graph_records(self) -> dict:
        """Compact leaf records for the full graph, not imported into user memory."""
        return {"entries": [{"node": item.node, "title": item.title, "group": item.group,
                            "section": self._section(item),
                            "track": next((key for key in item.related if key.startswith("course-track:")), "")}
                           for item in self._entries()]}

    def page(self, group: str, query: str = "", offset: int = 0, *, limit: int = _PAGE_SIZE, section: str = "",
             track: str = "", topic: str = "") -> dict:
        if (group not in {*GROUPS, "all"} or not 0 <= offset <= 100_000 or len(query) > 160
                or len(section) > 180 or len(track) > 120 or len(topic) > 100 or ((track or topic) and group != "courses")):
            raise ValueError("Некорректный запрос к каталогу.")
        entries = [item for item in self._entries() if self._in_group(item, group)
                   and (not section or self._section(item) == section)
                   and (not track or track in item.related) and (not topic or topic in item.topics)]
        if query and (tokens := _words(query)):
            phrase = _key(query)

            def score(item: Entry) -> int:
                title = _key(item.title)
                weighted = ((title, 8), (item.keywords, 5), (item.category, 3), (item.description, 2), (item.searchable, 1))
                points = sum(weight * len(tokens & _words(value)) for value, weight in weighted)
                return (points + (16 if title == phrase else 5 if phrase in title else 0))

            ranked = sorted(((score(item), item) for item in entries), key=lambda pair: -pair[0])
            entries = [item for weight, item in ranked if weight]
        return {"total": len(entries), "offset": offset, "limit": limit,
                "entries": [item.card() for item in entries[offset:offset + limit]]}

    def detail(self, node: str) -> dict:
        entries = {item.node: item for item in self._entries()}
        if node not in entries:
            raise ValueError("Запись не найдена в каталоге.")
        item = entries[node]
        result = item.card()
        if item.topics:
            result["topics"] = item.topics
        if item.node.startswith("course-track:"):
            result["track_size"] = sum(node in other.related for other in entries.values())
        result["related"] = [entries[key].card() if key in entries else {"node": key, "title": GROUPS[key[8:]]}
                             for key in item.related if key in entries or (key.startswith("catalog:") and key[8:] in GROUPS)]
        if item.guide:
            from agent.skill_utils import parse_frontmatter

            try:
                with item.guide.open(encoding="utf-8") as stream:
                    _, guide = parse_frontmatter(stream.read(32_001))
                result["guide"] = guide[:32_000] + ("\n…" if len(guide) > 32_000 else "")
            except (OSError, UnicodeError, ValueError):
                pass
        return result
