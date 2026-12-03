import io
import json
from pathlib import Path
from urllib.parse import urlsplit

import pytest

from agent.skill_utils import iter_skill_index_files, parse_frontmatter
from digit_cli.knowledge_canvas import Canvas
from digit_cli.knowledge_catalog import sync_courses
from digit_cli.knowledge_graph import KnowledgeGraph


_ROOT = Path(__file__).resolve().parents[2]
_GUIDES = tuple(iter_skill_index_files(_ROOT / "skills", "SKILL.md"))
_TOOLS = json.loads((_ROOT / "digit_cli/ruleparse/tool_catalog.json").read_text(encoding="utf-8"))["tools"]


@pytest.fixture(scope="module")
def bundled_canvas(tmp_path_factory):
    return Canvas(KnowledgeGraph(tmp_path_factory.mktemp("bundled-knowledge") / "graph.sqlite3"), None)


@pytest.mark.parametrize("guide", _GUIDES, ids=[path.parent.name for path in _GUIDES])
def test_every_bundled_skill_resolves_by_name_and_exposes_instructions(bundled_canvas, guide):
    meta, text = parse_frontmatter(guide.read_text(encoding="utf-8"))
    expected = meta["name"]
    assert text.strip()
    answer = bundled_canvas.answer(expected)
    assert answer["catalog_node"] == f"bundled:{expected}"
    detail = bundled_canvas.catalog.detail(answer["catalog_node"])
    assert detail["title"] == expected
    assert detail["guide"].strip()[:100] == text.strip()[:100]
    assert bundled_canvas.graph.show()["runs"] == []


@pytest.mark.parametrize("tool", [tool for tool in _TOOLS if tool["registered"]], ids=lambda tool: tool["tool_id"])
def test_every_registered_browser_tool_has_a_matching_safe_catalog_card(bundled_canvas, tool):
    detail = bundled_canvas.catalog.detail("webtool:" + tool["tool_id"])
    url = urlsplit(detail["url"])
    assert (url.scheme, url.netloc, url.path) == ("https", "tools.digitable.life", tool["path"])
    assert detail["title"] == tool["title_ru"] and detail["category"] == tool["category"]


def _index(home, rows):
    (home / "knowledge-courses-index.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")


def test_catalog_exposes_creative_guides_and_registered_utility_links(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    assert canvas.answer("Покажи навыки для рисования")["options"][-1]["node"] == "catalog:creative"
    listed = canvas.catalog.page("creative", "ascii")
    item = next(entry for entry in listed["entries"] if entry["node"] == "bundled:ascii-art")
    assert not item["url"] and "guide" not in item
    ascii_art = canvas.catalog.detail(item["node"])
    assert "pyfiglet" in ascii_art["guide"]
    assert any(item["node"] == "webtool:ascii-text-drawer" for item in ascii_art["related"])
    answer = canvas.answer("Найди инструмент: QR")
    assert answer["options"][0]["node"] == "webtool:qrcode-generator"
    assert canvas.catalog.detail(answer["options"][0]["node"])["url"] == "https://tools.digitable.life/qrcode-generator"
    assert canvas.catalog.detail("webtool:backup-script-generator")["url"].endswith("/backup-script-generator")
    assert canvas.graph.show()["runs"] == []


def test_exact_bundled_skill_name_opens_its_card_without_execution(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    for text in ("architecture-diagram", "Открой навык «architecture-diagram»", "`excalidraw`"):
        response = canvas.answer(text)
        assert response["status"] == "catalog"
        assert response["catalog_node"] == response["options"][0]["node"]
        assert canvas.catalog.detail(response["catalog_node"])["guide"]
        assert "drawing" not in response
    assert canvas.answer("unknown-drawing-skill")["status"] == "clarify"
    assert canvas.graph.show()["runs"] == []


def test_courses_search_is_local_and_does_not_turn_references_into_facts(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    assert canvas.catalog.page("courses")["total"] == 0
    _index(tmp_path, [
        {"t": "Введение в Git", "u": "/post/git/00-overview/", "n": "Git и командная работа", "d": "git",
         "h": "Rebase и слияние", "s": "Распределённая история версий."},
        {"t": "Git на практике", "u": "/post/git/01-branches/", "n": "Git и командная работа", "d": "git"},
        {"t": "Подмена источника", "u": "//outside.invalid/not-from-courses"},
    ])
    assert canvas.catalog.page("courses")["total"] == 3
    assert canvas.catalog.page("courses", offset=1, limit=1)["entries"][0]["title"] == "Введение в Git"
    assert canvas.catalog.page("courses", "rebase")["entries"][0]["title"] == "Введение в Git"
    answer = canvas.answer("Найди курс по Git")
    assert answer["status"] == "catalog"
    detail = canvas.catalog.detail("course:/post/git/01-branches/")
    assert detail["url"] == "https://courses.digitable.life/post/git/01-branches/"
    assert detail["related"][0]["node"] == "course-track:git"
    assert canvas.answer("Что такое rebase?")["options"][0]["node"] == "course:/post/git/00-overview/"
    assert canvas.graph.show()["notes"] == []
    canvas.answer("Запомни: Rebase — моё определение")
    assert canvas.answer("Что такое rebase?")["reply"] == "Rebase — моё определение"


def test_invalid_sync_keeps_existing_course_index(tmp_path, monkeypatch):
    from digit_cli import knowledge_catalog

    path = tmp_path / "knowledge-courses-index.json"
    _index(tmp_path, [{"t": "Пример курса", "u": "/post/example/"}])
    prior = path.read_bytes()

    class Opener:
        def open(self, url, timeout):
            assert url == knowledge_catalog.COURSES_INDEX
            return io.BytesIO(b"[]")

    monkeypatch.setattr(knowledge_catalog, "build_opener", lambda *args: Opener())
    with pytest.raises(ValueError, match="нет материалов"):
        sync_courses(tmp_path)
    assert path.read_bytes() == prior


def test_unique_exact_course_topic_answers_with_an_excerpt_and_canonical_source(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    source_path = "/post/writing/00-overview/"
    _index(tmp_path, [
        {"t": "Введение в письмо", "u": source_path, "n": "Техническое письмо", "d": "writing",
         "r": "Документы, которые инженер пишет по работе: ADR и README."},
        {"t": "Учимся писать README", "u": "/post/docs/readme/", "g": ["техническое письмо"],
         "s": "README объясняет проект и первый запуск."},
        {"t": "Структуры данных", "u": "/post/other/structures/", "s": "Введение в деревья."},
        {"t": "Структуры данных", "u": "/post/other/tables/", "s": "Практика с таблицами."},
    ])
    answer = canvas.answer("Что такое техническое письмо?")
    assert "ADR и README" in answer["reply"]
    assert answer["source"]["url"] == "https://courses.digitable.life" + source_path
    assert answer["options"][0]["node"] == "course-track:writing"
    assert answer == canvas.answer("Техническое письмо")
    assert answer == canvas.answer("Техническое письмо это?")
    for text in ("Что такое письмо?", "Что такое структуры данных?"):
        result = canvas.answer(text)
        assert "нет определения" in result["reply"]
        assert result["source"]["url"].startswith("https://ru.wikipedia.org/")
    assert canvas.graph.show()["notes"] == []
    canvas.answer("Запомни: Техническое письмо — моё определение")
    assert canvas.answer("Техническое письмо")["reply"] == "Техническое письмо — моё определение"


def test_overview_sections_partition_catalog_and_track_chapters_page_without_gaps(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    rows = [{"t": f"Глава {i}", "u": f"/post/git/{i}/", "d": "git", "n": "Git", "p": "Фундамент"}
            for i in range(55)]
    _index(tmp_path, [*rows, {"t": "Вводное видео", "u": "/video/start/", "c": "video"}])
    for group in canvas.snapshot()["catalog_groups"]:
        sections = group["sections"]
        assert sum(section["count"] for section in sections) == group["count"]
        for section in sections:
            assert canvas.catalog.page(group["group"], section=section["title"])["total"] == section["count"]
    catalog = canvas.catalog
    section = catalog.page("courses", section="Учебные треки")
    assert [item["node"] for item in section["entries"]] == ["course-track:git"]
    assert catalog.detail("course-track:git")["track_size"] == len(rows)
    chapters = [entry["url"] for offset in range(0, len(rows), 24)
                for entry in catalog.page("courses", offset=offset, track="course-track:git")["entries"]]
    assert chapters == ["https://courses.digitable.life" + row["u"] for row in rows]
