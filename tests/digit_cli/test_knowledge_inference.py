import os
from pathlib import Path

import pytest

from digit_cli.knowledge_canvas import Canvas
from digit_cli.knowledge_graph import KnowledgeGraph
from digit_cli.knowledge_inference import Source, check


def _read(form, *, text="", status="read"):
    return {"sentences": [{"status": status, "text": text, "forms": [form], "reasons": []}]}


def test_inference_traces_a_chain_and_rejects_mismatched_variables():
    target = _read("[1] живой(арго)")
    fact, first_rule, second_rule, invalid = (
        Source(f"note:{i}", f"Источник {i}", f"Цитата {i}") for i in range(4)
    )
    base = [(_read("[1] кот(арго)"), fact),
            (_read("[1] все x: если кот(x), то млекопитающее(x)"), first_rule)]
    assert check(target, base + [(_read("все x: если млекопитающее(x), то живой(y)"), invalid)])[0] == "unknown"
    assert check(target, base + [(_read("все x: если млекопитающее(x), то живой(x)", status="unread"),
                                   invalid)])[0] == "unknown"
    chain = base + [(_read("[1] все x: если млекопитающее(x), то живой(x)"), second_rule)]
    assert check(target, chain) == ("yes", [fact, first_rule, second_rule], "")
    witness = {}
    assert check(target, chain, certificate=witness)[0] == "yes"
    assert [arrow["to"] for arrow in witness["support"]["arrows"]] == ["млекопитающее", "живой"]
    assert check(target, chain + [(_read("[1] не кот(арго)"), invalid)])[0:2] == (
        "conflict", [fact, first_rule, second_rule, invalid],
    )


def test_real_flang_uses_current_definitions_and_cites_graph_nodes(tmp_path):
    path = os.environ.get("DIGIT_TEST_FLANG_MODULE")
    if not path:
        pytest.skip("Set DIGIT_TEST_FLANG_MODULE to the real sandbox's argue-page.js")
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), Path(path))
    assert "неизвестное слово" in canvas.answer("Земля — планета?")["reply"]
    saved = canvas.answer("Запомни: Земля - это наша планета, третья от Солнца")
    answer = canvas.answer("Земля — планета?")
    assert answer["verdict"] == "yes"
    assert answer["options"][0]["node"] == f"definition:{saved['definition_id']}"
    assert "третья от Солнца" in answer["reply"]
    assert canvas.action("remember", {"text": "Земля — планета."})["flang"]["sentences"][0]["status"] == "read"

    rule = canvas.action("remember", {"text": "Все люди смертны.", "source": "Правило"})
    question = "Верно ли, что Сократ смертен?"
    assert "не следует ни это, ни обратное" in canvas.answer(question)["reply"]
    canvas.action("remember", {"text": "Сократ — человек?", "source": "Вопрос, не факт"})
    assert "не следует ни это, ни обратное" in canvas.answer(question)["reply"]
    fact = canvas.action("remember", {"text": "Сократ — человек.", "source": "Посылка"})
    answer = canvas.answer(question)
    assert answer["verdict"] == "yes"
    assert [option["node"] for option in answer["options"]] == [f"note:{fact['note_id']}", f"note:{rule['note_id']}"]
    assert canvas.answer("Верно ли, что Сократ не смертен?")["verdict"] == "no"
    canvas.action("remember", {"text": "Сократ не смертен.", "source": "Противоречащая запись"})
    assert canvas.answer(question)["verdict"] == "conflict"
    local = canvas.answer("Все люди смертны. Сократ — человек. Следовательно, Сократ смертен.")
    assert local["proofGraph"]["verdict"] == "proven"
    assert local["proofGraph"]["support"]["arrows"][0]["from"] == "человек"
    assert local["proofGraph"]["support"]["arrows"][0]["to"] == "смертный"
    assert local["options"] == []
    natural = canvas.answer("Все люди смертны. Сократ — человек. Сократ смертен?")
    assert natural["proofGraph"]["support"] == local["proofGraph"]["support"]
    assert natural["options"] == []
    assert natural["proofGraph"]["support"]["arrows"][0]["inputIndex"] == 0
    premise_copy = canvas.action("proof-check", {"assertion": "Сократ смертен", "inputs": ["Сократ — человек."]})
    assert premise_copy["proofGraph"]["verdict"] == "unproven"
    assert premise_copy["proofGraph"]["counterexample"] == [
        {"name": "сократ", "true": ["человек"], "false": ["смертный"]},
    ]
    uncertain = canvas.action("proof-check", {"assertion": "Сократ смертен", "inputs": ["Сократ — человек?", "Что-нибудь."]})
    assert uncertain["proofGraph"]["unread"]
    assert "counterexample" not in uncertain["proofGraph"]
    assert canvas.answer(question)["verdict"] == "conflict"
    preview = canvas.answer("Разбери текст: Все люди смертны. Сократ — человек.")
    assert preview["status"] == "text-reading"
    assert [item["status"] for item in preview["textReading"]["sentences"]] == ["read", "read"]
    assert "не сохранён" in preview["reply"]
    saved_note = canvas.answer("Запомни текст: Все люди смертны. Сократ — человек. Сократ смертен?")
    assert saved_note["status"] == "text-reading"
    assert saved_note["options"][0]["node"].startswith("note:")

    canvas.answer("Запомни: Арго — планета")
    assert canvas.answer("Арго — планета?")["verdict"] == "yes"
    variant = canvas.answer("Запомни: Арго — звезда")
    assert "не следует ни это, ни обратное" in canvas.answer("Арго — планета?")["reply"]
    assert canvas.answer("Арго — звезда?")["options"][0]["node"] == f"definition:{variant['definition_id']}"
