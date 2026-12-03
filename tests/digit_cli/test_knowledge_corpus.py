import json

from digit_cli import knowledge_corpus
from digit_cli.knowledge_canvas import Canvas
from digit_cli.knowledge_graph import KnowledgeGraph


def test_corpus_indexes_full_public_texts_and_keeps_source_identity(tmp_path, monkeypatch):
    rows = [
        {"u": "/post/demo/00-overview/", "t": "Введение", "n": "Уроборос: трассировка", "d": "demo",
         "r": "Запись вызовов.", "g": ["трассировка"]},
        {"u": "/demo/#topic", "t": "Страница"}, {"u": "/demo/#example", "t": "Другой фрагмент"},
    ]
    (tmp_path / "knowledge-courses-index.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    markdown = "# Обзор\n\n> Источник: https://courses.digitable.life/post/demo/00-overview/\n\n## Границы\n\nТрасса оборвалась на середине.\n\n## Сигналы\n\nФиксируются доводы вызова."
    html = "<body><header>Не включать</header><main><h1>Страница</h1><p>Запись из HTML.</p><form>Не включать форму</form></main></body>"
    fixtures = {knowledge_corpus._PORTAL_GRAPH: b'{"stages":[]}',
                "https://courses.digitable.life/post/demo/00-overview/index.md": markdown.encode(),
                "https://courses.digitable.life/demo/": html.encode()}

    def public_fetch(url):
        if url not in fixtures:
            raise OSError("no Markdown")
        return fixtures[url]

    monkeypatch.setattr(knowledge_corpus, "_read_url", public_fetch)
    assert knowledge_corpus.sync_corpus(tmp_path) == {"documents": 2, "passages": 3, "unavailable": 0}
    assert knowledge_corpus.retrieve(tmp_path, "включать форму") == []
    answer = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    assert answer.answer("Уроборос?")["source"]["url"].endswith("/00-overview/")
    retrieved = answer.answer("найди в курсах доводы вызова")
    assert "Фиксируются доводы вызова" in retrieved["reply"]
    assert retrieved["source"]["url"].endswith("/00-overview/")
    assert answer.catalog.page("courses", topic="трассировка")["total"] == 1
    node = "course:/post/demo/00-overview/"
    assert [section["title"] for section in answer.catalog_detail(node)["text_sections"]] == ["Границы", "Сигналы"]
    assert answer.course_text(node, "Сигналы", 0)["passages"] == ["Фиксируются доводы вызова."]
    assert len(answer.catalog.graph_records()["entries"]) == sum(group["count"] for group in answer.catalog.groups()
                                                               if group["group"] != "creative")
    assert answer.graph.show()["notes"] == []
