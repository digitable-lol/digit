import json
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager

import pytest

from digit_cli.knowledge_canvas import Canvas, _mcp_url, make_server
from digit_cli.knowledge_graph import KnowledgeGraph


@contextmanager
def running(httpd):
    worker = threading.Thread(target=httpd.serve_forever, daemon=True)
    worker.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_port}"
    finally:
        httpd.shutdown()
        httpd.server_close()
        worker.join(timeout=3)


@contextmanager
def mcp_fixture():
    from mcp.server.fastmcp import FastMCP
    import uvicorn

    mcp = FastMCP("Canvas test", stateless_http=True, json_response=True)

    @mcp.tool()
    def uppercase(value: str) -> str:
        """Return uppercase text."""
        return value.upper()

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(mcp.streamable_http_app(), log_level="error"))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(.02)
            assert server.started
            yield f"http://127.0.0.1:{listener.getsockname()[1]}/mcp"
        finally:
            server.should_exit = True
            thread.join(timeout=3)


def _request(url, token=None, body=None, headers=None):
    headers = dict(headers or {})
    if token:
        headers["X-Digit-Canvas"] = token
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        url, data=json.dumps(body).encode() if body is not None else None, headers=headers,
    )
    return urllib.request.urlopen(request, timeout=25)


def test_loopback_canvas_gates_api_and_connects_a_real_mcp(tmp_path):
    pytest.importorskip("mcp")
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    note = graph.remember("Это заметка.", "пример")["note_id"]
    with running(make_server(Canvas(graph, None))) as origin, mcp_fixture() as upstream:
        with _request(origin + "/") as page:
            markup = page.read().decode()
        token = re.search(r'digit-canvas-token" content="([a-f0-9]+)"', markup)[1]
        for headers in ({}, {"Origin": "https://other.invalid", "X-Digit-Canvas": token}):
            with pytest.raises(urllib.error.HTTPError) as denied:
                _request(origin + "/api/graph", headers=headers)
            assert denied.value.code == 403
        with pytest.raises(urllib.error.HTTPError) as denied_catalog:
            _request(origin + "/api/catalog?group=tools")
        assert denied_catalog.value.code == 403
        with _request(origin + "/api/catalog?group=tools&q=QR", token) as response:
            assert json.load(response)["entries"][0]["node"] == "webtool:qrcode-generator"

        payload = {"name": "Утилиты", "url": upstream}
        with _request(origin + "/api/connect", token, payload) as response:
            connection = json.load(response)
        tool, = connection["catalog"]
        assert tool["name"] == "uppercase"
        assert tool["inputSchema"]["properties"]["value"]["type"] == "string"
        link = {"note": note, "connection": connection["id"], "tool": "uppercase"}
        with _request(origin + "/api/link", token, link) as response:
            assert json.load(response)["note_id"] == note
        call = {"connection": connection["id"], "tool": "uppercase", "arguments": {"value": "привет"}}
        for invalid in (call, {**call, "confirmed": True, "arguments": {"value": 1}}):
            with pytest.raises(urllib.error.HTTPError) as denied:
                _request(origin + "/api/call", token, invalid)
            assert denied.value.code == 400
        assert graph.show()["mcp_runs"] == []

        with _request(origin + "/api/call", token, {**call, "confirmed": True}) as response:
            run = json.load(response)
        assert run["outcome"] == "done"
        assert run["response"]["content"][0]["text"] == "ПРИВЕТ"
        with _request(origin + "/api/graph", token) as response:
            snapshot = json.load(response)
        assert snapshot["mcp_links"][0]["tool"] == "uppercase"
        assert snapshot["mcp_runs"][0]["id"] == run["id"]


@pytest.mark.parametrize("url", [
    "file:///etc/hosts", "http://example.org/mcp", "http://localhost@evil.example/mcp",
    "http://127.0.0.1:0/mcp", "https://example.org/mcp?token=abc",
])
def test_mcp_endpoint_validation(url):
    with pytest.raises(ValueError):
        _mcp_url(url)


def test_unresolved_dialogue_is_not_saved_as_knowledge(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)

    answer = canvas.action("dialogue", {"text": "привет как дела"})

    assert answer["status"] == "clarify"
    assert answer["understood"] == []
    snapshot = canvas.snapshot()
    assert snapshot["dialogue"] == [answer]
    assert snapshot["notes"] == []
    assert snapshot["facts"] == []


def test_dialogue_clarifies_an_unknown_combined_request(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    answer = Canvas(graph, None).action("dialogue", {"text": "Привет, сложи три числа"})
    assert answer["status"] == "clarify"
    assert answer["understood"] == []


def test_unresolved_speech_does_not_invoke_a_skill(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    for text in ("Доброго утра!", "Он сказал «нарисуй круг»", "Не рисуй круг"):
        assert canvas.answer(text)["status"] == "clarify"
        assert "drawing" not in canvas.answer(text)


def test_dialogue_lists_current_graph_skills_and_connected_tools(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)
    assert {item["node"] for item in canvas.answer("Какие навыки есть?")["options"]} == {
        "catalog:skills", "catalog:creative",
    }

    graph.remember("Читалка — проект reading в Taskwarrior.", "личная заметка")
    graph.teach("Кинь это в читалку", "Читалка")
    latest = graph.teach("КИНЬ это в читалку!", "Читалка")
    graph.save_mcp("Demo", "http://localhost:8768/mcp", [{"name": "uppercase"}])
    answer = canvas.action("dialogue", {"text": "А какие навыки есть?"})
    assert answer["status"] == "inventory"
    assert answer["options"][0] == {"label": latest["phrase"], "node": f"skill:{latest['skill_id']}"}
    assert "MCP-инструментов: 1." in answer["reply"]


def test_dialogue_routes_definitions_to_references_notes_or_search(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)
    answer = canvas.action("dialogue", {"text": "Что такое Солнце?"})
    assert answer["status"] == "definition"
    assert "звезда" in answer["reply"]
    assert answer["source"]["url"].startswith("https://science.nasa.gov/")

    note = graph.remember("Перед определением. Фотосинтез — превращение энергии света в химическую.", "Словарь")
    answer = canvas.answer("Что такое «фотосинтез»?")
    assert answer["options"][0]["node"] == f"note:{note['note_id']}"
    assert answer["reply"].startswith("Фотосинтез —")

    answer = canvas.answer("Что такое неизвестный термин?")
    assert "пока нет определения" in answer["reply"]
    assert answer["source"]["url"].startswith("https://ru.wikipedia.org/w/index.php?search=")


def test_dialogue_calculates_without_tools_or_model(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    assert canvas.answer("2 + 2")["reply"] == "2 + 2 = 4"
    assert canvas.answer("посчитай (0,1 + 0,2) × 10")["reply"].endswith("= 3.0")
    assert "Делить на ноль" in canvas.answer("2 / 0")["reply"]
    assert "Проверь выражение" in canvas.answer("2 ** 99")["reply"]


def test_dialogue_draws_a_circle_and_persists_the_svg_description(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)
    turn = canvas.action("dialogue", {"text": "Нарисуй круг"})
    assert turn["status"] == "drawing"
    assert turn["drawing"] == {"shape": "circle", "filled": True}
    assert canvas.answer("Начерти мне окружность.")["drawing"] == {"shape": "circle", "filled": False}
    assert canvas.answer("Нарисуй квадрат!")["drawing"] == {"shape": "square", "filled": True}
    assert canvas.answer("Нарисуй архитектуру")["options"][0]["node"] == "catalog:creative"
    assert canvas.snapshot()["dialogue"] == [turn]
    assert graph.show()["runs"] == []


def test_new_definition_keeps_source_and_can_be_recalled(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    assert canvas.answer("что такое Земля?")["offer_term"] == "земля"
    saved = canvas.action("define", {
        "term": "Земля", "definition": "Третья планета от Солнца. На ней есть океаны.",
        "source": "Заметка о планетах",
    })
    answer = canvas.answer("что такое Земля?")
    assert answer["reply"] == "Земля — Третья планета от Солнца. На ней есть океаны."
    assert answer["options"] == [{"label": "Источник: Заметка о планетах", "node": f"definition:{saved['definition_id']}"}]
    saved_from_chat = canvas.answer("Запомни: Луна — спутник Земли.")
    assert saved_from_chat["status"] == "saved"
    assert canvas.answer("Что такое Луна?")["reply"] == "Луна — спутник Земли."
    assert len(canvas.snapshot()["definitions"]) == 2


def test_short_and_inverted_questions_use_the_same_saved_definition(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)
    stored = canvas.save_definition("Земля", "это наша планета, третья от Солнца", "Диалог")
    reference = canvas.answer("Что такое Земля")
    for text in ("Земля это?", "Земля", "Земля — что это?", "Что за Земля?"):
        assert canvas.answer(text) == reference
    assert reference["options"][0]["node"] == f"definition:{stored['definition_id']}"
    assert canvas.answer("Незнакомый короткий запрос")["status"] == "clarify"

    graph.remember("Читалка — проект reading в Taskwarrior.", "личная заметка")
    graph.teach("Земля", "Читалка")
    assert "Какую ссылку сохранить" in canvas.answer("Земля")["reply"]
    assert canvas.answer("Земля это?") == reference


def test_remembered_name_is_a_relation_not_the_definition_of_a_pronoun(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)
    past = graph.remember_definition("Марат", "это я", "Старая запись")
    graph.remember_definition("Марат", "имя", "Другая запись")
    assert canvas.answer("какое у меня имя?")["options"][0]["node"] == f"definition:{past['id']}"
    canvas.action("dialogue", {"text": "Кто такой Марат?"})
    assert "твоё имя — Марат" in canvas.answer("чьё это имя?")["reply"]
    canvas.action("dialogue", {"text": "Кто такой Иван?"})
    assert "нет записи" in canvas.answer("чье это имя?")["reply"]

    new = canvas.answer("Запомни: Я это Анна-Мария")
    assert "Анна-Мария" in canvas.answer("Как меня зовут?")["reply"]
    assert canvas.answer("Что такое я?")["options"][0]["node"] == f"definition:{new['definition_id']}"
    assert canvas.answer("Запомни: я - меня")["status"] == "clarify"
    assert graph.definition_for("я") is None
    assert canvas.answer("Запомни: Марат — это я")["status"] == "saved"
    assert "Марат" in canvas.answer("Моё имя?")["reply"]


def test_comparison_resolves_inflected_names_and_shows_both_sources(tmp_path):
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    saved = canvas.action("dialogue", {
        "text": "Запомни: Земля - это наша планета, третья от Солнца",
    })
    for text in ("чем Земля отличается от Солнца?", "В чём разница между Землёй и Солнцем?",
                 "Сравни Землю и Солнце"):
        answer = canvas.action("dialogue", {"text": text})
        assert answer["status"] == "comparison"
        assert answer["understood"] == ["Сравнение понятий"]
        assert "Земля — планета, а Солнце — звезда" in answer["reply"]
        assert "третья от Солнца" in answer["reply"]
        assert answer["options"][0]["node"] == f"definition:{saved['definition_id']}"
        assert answer["links"][0]["url"].startswith("https://science.nasa.gov/")
    assert "одно понятие" in canvas.answer("Сравни Землю и Землю")["reply"]


def test_comparison_quotes_local_sources_and_does_not_invent_missing_properties(tmp_path):
    graph = KnowledgeGraph(tmp_path / "graph.sqlite3")
    canvas = Canvas(graph, None)
    canvas.save_definition("Река", "Природный водный поток.", "География")
    note = graph.remember("Озеро — замкнутый водоём.", "Словарь")
    result = canvas.answer("Сравни «река» и «озеро»")
    assert "Река — Природный водный поток." in result["reply"]
    assert "Озеро — замкнутый водоём." in result["reply"]
    assert result["options"][1]["node"] == f"note:{note['note_id']}"
    assert result["links"] == []
    missing = canvas.answer("Сравни река и туманность")
    assert missing["status"] == "clarify"
    assert missing["offer_term"] == "туманность"
    assert "не хватает определения" in missing["reply"]
    assert "Река — Природный водный поток." in missing["reply"]


def test_explicit_search_calls_digit_provider_but_unknown_definition_stays_local(tmp_path, monkeypatch):
    import sys
    from types import SimpleNamespace

    queries = []

    def search(query, limit):
        queries.append((query, limit))
        return json.dumps({"success": True, "data": {"web": [{"title": "NASA", "url": "https://science.nasa.gov/"}]}})

    monkeypatch.setitem(sys.modules, "tools.web_tools", SimpleNamespace(web_search_tool=search))
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    assert canvas.answer("Что такое Земля?")["offer_term"] == "земля"
    assert queries == []
    answer = canvas.answer("Найди в интернете NASA Earth facts")
    assert answer["links"] == [{"label": "NASA", "url": "https://science.nasa.gov/"}]
    assert queries == [("NASA Earth facts", 5)]


def test_search_can_use_wikipedia_without_the_general_provider(tmp_path, monkeypatch):
    from digit_cli import knowledge_canvas

    queries = []

    def wiki(query):
        queries.append(query)
        return [{"label": "Земля", "url": "https://ru.wikipedia.org/?curid=4218"}]

    monkeypatch.setattr(knowledge_canvas, "_wiki_search", wiki)
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)
    answer = canvas.answer("Найди в Википедии Земля")
    assert queries == ["Земля"]
    assert answer["links"][0]["label"] == "Земля"
    assert answer["reply"].startswith("Википедия")
