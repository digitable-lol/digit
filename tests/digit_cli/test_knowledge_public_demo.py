"""Opt-in release test for the static browser build and its privacy boundary."""

import os
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from digit_cli import __version__


def test_static_demo_analyzes_searches_and_keeps_private_state_in_its_browser():
    build = os.environ.get("DIGIT_TEST_BROWSER_BUILD")
    executable = os.environ.get("DIGIT_TEST_CHROMIUM")
    if not build or not executable:
        pytest.skip("Set DIGIT_TEST_BROWSER_BUILD and DIGIT_TEST_CHROMIUM for the static release smoke")
    assert (Path(build) / "index.html").is_file()
    p = pytest.importorskip("playwright.sync_api")
    handler = partial(SimpleHTTPRequestHandler, directory=build)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server, p.sync_playwright() as driver:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        browser = driver.chromium.launch(executable_path=executable)
        try:
            url = f"http://127.0.0.1:{server.server_port}/"
            page = browser.new_page(viewport={"width": 980, "height": 600})
            writes, requests, errors = [], [], []
            page.on("request", lambda request: (requests.append(request.url), writes.append(request.url) if request.method != "GET" else None))
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(url)
            p.expect(page.get_by_text("Демо · данные в браузере")).to_be_visible()
            p.expect(page.locator("#digit-version")).to_have_text(f"v{__version__}")
            assert page.locator(".top .brand-logo").evaluate("img => img.complete && img.naturalWidth > 0")
            p.expect(page.get_by_role("button", name="MCP", exact=True)).to_have_count(0)
            p.expect(page.get_by_role("button", name="Микрофон", exact=True)).to_have_count(0)

            def say(text):
                page.get_by_label("Сообщение", exact=True).fill(text)
                page.get_by_role("button", name="Отправить").click()
                result = page.locator(".turn").last
                p.expect(result).to_contain_text(text)
                return result

            # A fresh conversation has a taller welcome card and must keep the
            # controls reachable before the first turn, including with voice enabled.
            send = page.get_by_role("button", name="Отправить", exact=True)
            send.click(trial=True)
            live = page.locator("#live-microphone")
            if live.is_visible():
                live.click(trial=True)

            hello = say("Привет, как дела?")
            p.expect(hello).to_contain_text("Я на связи. Что разберём?")
            hello.get_by_text("Языковой разбор · Flang").click()
            p.expect(hello).to_contain_text("привет → привет")
            p.expect(say("привет")).to_contain_text("Чем помочь?")
            state = say("как дела?")
            p.expect(state).to_contain_text("Я на связи.")
            state.get_by_role("button", name="Как Digit решил").click()
            p.expect(page.locator("#canvas-title")).to_have_text("Как Digit решил")
            assert page.locator("#nodes [data-kind=decision]").count() == 4
            assert page.locator("#edge-lines path.decision-edge").count() == 3
            p.expect(page.locator('#nodes [data-step="intent"]')).to_contain_text("Вопрос о состоянии")
            page.locator('#nodes [data-step="language"]').click()
            p.expect(page.locator("#details")).to_contain_text("Предложение не разобрано")
            p.expect(page.locator("#details")).to_contain_text("дела → дело")
            page.get_by_role("button", name="К графу знаний").click()
            p.expect(page.locator("#canvas-title")).to_have_text("Граф знаний")

            p.expect(say("Какие бывают категории?")).to_contain_text("Ты про категории в математике")
            p.expect(say("Что такое теория категорий?")).to_contain_text("Теория категорий изучает объекты и морфизмы")
            follow = say("А какие бывают категории?")
            p.expect(follow).to_contain_text("Set — множества и функции")
            follow.get_by_role("button", name="Как Digit решил").click()
            page.locator('#nodes [data-step="context"]').click()
            p.expect(page.locator("#details")).to_contain_text("Что такое теория категорий?")
            page.get_by_role("button", name="Следующий шаг").click()
            p.expect(page.locator("#details")).to_contain_text("Восемь категорий")
            p.expect(page.locator("#details")).to_contain_text("| Set | множества | функции |")
            p.expect(page.locator("#details a")).to_have_attribute("href", "https://courses.digitable.life/post/mathematics/09-category-theory-basics/")
            page.get_by_role("button", name="К графу знаний").click()
            p.expect(say("Определение категории?")).to_contain_text("Композиция ассоциативна")
            p.expect(say("Что такое теория?")).to_contain_text("согласованная система объяснений")
            p.expect(say("Кто такой Тьюринг?")).to_contain_text("Алан Тьюринг — математик")
            p.expect(say("Что такое математика?")).to_contain_text("Математика изучает числа")
            p.expect(say("Определение категории?")).to_contain_text("Ты про категории в математике")
            not_found = say("Что такое зымбробрик?")
            not_found.get_by_role("button", name="Как Digit решил").click()
            p.expect(page.locator('#nodes [data-step="check"]')).to_contain_text("Прямое определение не найдено")
            assert page.locator('#nodes [data-step="source"]').count() == 0
            page.get_by_role("button", name="К графу знаний").click()
            page.reload()
            page.locator(".turn").last.get_by_role("button", name="Как Digit решил").click()
            p.expect(page.locator('#nodes [data-step="result"]')).to_contain_text("Уточнение или отказ")
            page.get_by_role("button", name="К графу знаний").click()
            for prompt in ("кто такой тем лит", "кто такой тим лит", "кто такой тим ли да"):
                hit = say(prompt)
                p.expect(hit).to_contain_text("Тимлид — лидер инженерной команды")
                p.expect(hit.get_by_role("link", name="Источник: курс об инженерном лидерстве")).to_be_visible()
            p.expect(say("руководитель кто такой руководитель")).to_contain_text("Руководитель организует работу")
            p.expect(say("Запомни: сталь — сплав железа")).to_contain_text("Сохранил")
            ambiguity = say("Стали холоднее")
            ambiguity.get_by_text("Языковой разбор · Flang").click()
            p.expect(ambiguity).to_contain_text("сталь [сущ")
            p.expect(ambiguity).to_contain_text("стать [глагол")
            p.expect(ambiguity.get_by_role("button", name="сталь · Добавлено из диалога")).to_be_visible()
            contextual = say("Они говорили о стали.")
            contextual.get_by_text("Языковой разбор · Flang").click()
            p.expect(contextual).to_contain_text("сталь [предл] ← о → стали (предлог; дерево 1)")
            p.expect(contextual).to_contain_text("стать [глагол")
            p.expect(contextual).not_to_contain_text("стать [*] ← о → стали")
            unknown = say("Взбумпф")
            unknown.get_by_text("Языковой разбор · Flang").click()
            p.expect(unknown).to_contain_text("нет словарного чтения")
            p.expect(say("Нарисуй круг").get_by_role("img", name="Круг")).to_be_visible()
            p.expect(say("Запомни: личный маячок — PRIVATE-SMOKE-77Z")).to_contain_text("Сохранил")
            page.reload()
            p.expect(say("Что такое личный маячок?")).to_contain_text("PRIVATE-SMOKE-77Z")
            p.expect(say("Нарисуй квадрат").get_by_role("img", name="Квадрат")).to_be_visible()
            p.expect(say("Найди в курсах трасса оборвалась").get_by_role("link")).to_have_attribute(
                "href", "https://courses.digitable.life/post/ouroboros/00-overview/", timeout=20_000,
            )
            page.get_by_role("button", name="Текст", exact=True).click()
            page.get_by_label("Русский текст").fill("Все люди смертны. Сократ — человек.")
            page.get_by_role("button", name="Разобрать и сохранить").click()
            p.expect(page.get_by_text("Заметка сохранена. Разобрано предложений: 2 из 2.")).to_be_visible()
            page.get_by_role("button", name="Диалог", exact=True).click()
            p.expect(say("Верно ли, что Сократ смертен?")).to_contain_text("Да, из записей следует")
            page.get_by_role("button", name="Весь граф").click()
            page.get_by_role("button", name="Раскрыть всё").click()
            p.expect(page.locator("#graph-feedback")).to_contain_text("Развёрнуто 1906 записей")
            page.get_by_role("button", name="Свернуть всё").click()
            page.get_by_role("button", name="К рабочему виду").click()
            compose = send.bounding_box()
            version = page.locator("#digit-version").bounding_box()
            assert compose and version
            assert compose["y"] + compose["height"] <= version["y"]
            assert version["y"] + version["height"] <= 600

            another = browser.new_page()
            another.goto(url)
            p.expect(another.locator("#counts")).to_contain_text("Заметок: 0")
            p.expect(another.locator("#dialogue-history")).to_be_empty()
            assert not writes
            assert all(request.startswith(url) and "PRIVATE-SMOKE-77Z" not in request for request in requests)
            assert not any(request.removeprefix(url).startswith(("voice/", "live-capture.js")) for request in requests)
            assert not errors
        finally:
            browser.close()
            server.shutdown()
            thread.join(timeout=3)
