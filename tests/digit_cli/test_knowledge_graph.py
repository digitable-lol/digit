import shutil

import pytest

from digit_cli.knowledge_graph import KnowledgeGraph, _mermaid
from digit_cli.tasks_cli import Tracker


@pytest.fixture
def graph(tmp_path):
    return KnowledgeGraph(tmp_path / "graph.sqlite3")


def _teach_reading(graph):
    graph.remember("Читалка — проект reading в Taskwarrior.", "личная заметка")
    graph.teach("Кинь это в читалку", "Читалка")


def test_note_to_skill_trace_uses_only_context_from_requested_conversation(graph):
    _teach_reading(graph)
    graph.say("https://example.org/flang", "first")
    assert graph.say("Кинь это в читалку", "second")["status"] == "clarify"
    assert graph.say("Не кидай это в читалку", "first")["status"] == "clarify"

    preview = graph.say("  КИНЬ это в читалку! ", "first")
    run = graph.trace(preview["run_id"])
    assert run["status"] == "preview"
    assert run["fact"]["quote"] == "Читалка — проект reading в Taskwarrior."
    assert run["call"]["arguments"] == {"description": "https://example.org/flang", "project": "reading"}
    diagram = _mermaid(graph.show())
    assert f"note{run['fact']['note_id']} --> fact{run['fact']['id']}" in diagram
    assert f"fact{run['fact']['id']} --> skill{run['skill']['id']}" in diagram
    assert f"skill{run['skill']['id']} -.-> run{run['run_id']}" in diagram


def test_changed_rule_needs_acceptance_and_keeps_old_run_explainable(graph):
    _teach_reading(graph)
    graph.say("https://example.org", "default")
    before = graph.say("Кинь это в читалку", "default")
    imported = graph.remember("Читалка — проект backlog в Taskwarrior.", "новая заметка")
    candidate, = imported["facts"]
    assert candidate["state"] == "candidate"
    assert graph.say("Кинь это в читалку", "default")["fact"]["project"] == "reading"
    graph.accept(candidate["id"])
    assert graph.say("Кинь это в читалку", "default")["fact"]["project"] == "backlog"
    assert graph.trace(before["run_id"])["fact"]["project"] == "reading"


def test_flang_readings_remain_attached_to_the_original_note(graph):
    reading = {"sentences": [
        {"number": 1, "text": "Все люди смертны", "status": "read"},
        {"number": 2, "text": "Потом перенеси", "status": "unread"},
    ]}
    text = "Все люди смертны. Потом перенеси."
    assert graph.remember(text, "документ", reading)["facts"] == []
    snapshot = graph.show()
    assert snapshot["notes"][0]["body"] == text
    assert snapshot["notes"][0]["flang"] == reading
    assert "Все люди смертны" in _mermaid(snapshot)
    assert not snapshot["runs"]


@pytest.mark.skipif(shutil.which("task") is None, reason="Taskwarrior is not installed")
def test_confirming_same_preview_writes_one_task(graph, tmp_path):
    _teach_reading(graph)
    graph.say("https://example.org", "default")
    run = graph.say("Кинь это в читалку", "default")
    task_data = tmp_path / "task-data"
    task_data.mkdir()
    tracker = Tracker(task_data)
    assert tracker.export() == []

    first = graph.apply(run["run_id"], task_data)
    second = graph.apply(run["run_id"], task_data)
    assert first["status"] == second["status"] == "applied"
    task, = tracker.export()
    assert task["uuid"] == first["task_uuid"] == second["task_uuid"]
    assert task["project"] == "reading"
