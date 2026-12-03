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
                result = page.locator("#run-graph")
                p.expect(result).to_contain_text(text[:76])
                p.expect(result).to_be_visible()
                return result

            def open_analysis(run):
                run.locator(".flow-analysis > summary").click()

            # The dock must stay usable before the first execution, with voice enabled.
            send = page.get_by_role("button", name="Отправить", exact=True)
            send.click(trial=True)
            live = page.locator("#live-microphone")
            if live.is_visible():
                live.click(trial=True)

            hello = say("Привет, как дела?")
            p.expect(hello).to_contain_text("Я на связи. Что разберём?")
            open_analysis(hello)
            hello.get_by_text("Языковой разбор · Flang").click()
            p.expect(hello).to_contain_text("привет → привет")
            p.expect(say("привет")).to_contain_text("Чем помочь?")
            state = say("как дела?")
            p.expect(state).to_contain_text("Я на связи.")
            p.expect(state.get_by_text("Как Digit решил", exact=False).first).to_be_visible()
            open_analysis(state)
            p.expect(state.locator('[data-step="intent"]')).to_contain_text("Вопрос о состоянии")
            language = state.locator('[data-step="language"]')
            p.expect(language).to_contain_text("Предложение не разобрано")
            language.locator("summary").click()
            p.expect(language.get_by_text("дела → дело", exact=False)).to_be_visible()
            p.expect(page.locator("#inspector")).to_be_hidden()

            p.expect(say("Какие бывают категории?")).to_contain_text("Ты про категории в математике")
            p.expect(say("Что такое теория категорий?")).to_contain_text("Теория категорий изучает объекты и морфизмы")
            follow = say("А какие бывают категории?")
            p.expect(follow).to_contain_text("Set — множества и функции")
            open_analysis(follow)
            context = follow.locator('[data-step="context"]')
            context.locator("summary").click()
            p.expect(context).to_contain_text("Что такое теория категорий?")
            source = follow.locator('[data-step="source"]')
            source.locator("summary").click()
            p.expect(source).to_contain_text("Восемь категорий")
            p.expect(source.locator("pre")).to_contain_text("| Set | множества | функции |")
            p.expect(source.locator("a")).to_have_attribute("href", "https://courses.digitable.life/post/mathematics/09-category-theory-basics/")
            p.expect(say("Определение категории?")).to_contain_text("Композиция ассоциативна")
            p.expect(say("Что такое теория?")).to_contain_text("согласованная система объяснений")
            p.expect(say("Кто такой Тьюринг?")).to_contain_text("Алан Тьюринг — математик")
            p.expect(say("Что такое математика?")).to_contain_text("Математика изучает числа")
            p.expect(say("Определение категории?")).to_contain_text("Ты про категории в математике")
            not_found = say("Что такое зымбробрик?")
            p.expect(not_found.locator('[data-step="check"]')).to_contain_text("Прямое определение не найдено")
            assert not_found.locator('[data-step="source"]').count() == 0
            page.reload()
            p.expect(page.locator('#run-graph [data-step="result"]')).to_contain_text("Для «зымбробрик» пока нет подтверждённого ответа")
            for prompt in ("кто такой тем лит", "кто такой тим лит", "кто такой тим ли да"):
                hit = say(prompt)
                p.expect(hit).to_contain_text("Тимлид — лидер инженерной команды")
                p.expect(hit.get_by_role("link", name="Источник: курс об инженерном лидерстве")).to_be_visible()
            p.expect(say("руководитель кто такой руководитель")).to_contain_text("Руководитель организует работу")
            p.expect(say("Запомни: сталь — сплав железа")).to_contain_text("Сохранил")
            ambiguity = say("Стали холоднее")
            open_analysis(ambiguity)
            ambiguity.get_by_text("Языковой разбор · Flang").click()
            p.expect(ambiguity).to_contain_text("сталь [сущ")
            p.expect(ambiguity).to_contain_text("стать [глагол")
            p.expect(ambiguity.get_by_role("button", name="сталь · Добавлено из диалога")).to_be_visible()
            contextual = say("Они говорили о стали.")
            open_analysis(contextual)
            contextual.get_by_text("Языковой разбор · Flang").click()
            p.expect(contextual).to_contain_text("сталь [предл] ← о → стали (предлог; дерево 1)")
            p.expect(contextual).to_contain_text("стать [глагол")
            p.expect(contextual).not_to_contain_text("стать [*] ← о → стали")
            unknown = say("Взбумпф")
            open_analysis(unknown)
            unknown.get_by_text("Языковой разбор · Flang").click()
            p.expect(unknown).to_contain_text("нет словарного чтения")
            circle = say("Нарисуй круг")
            circle_id = page.locator("#run-switch").input_value()
            svg = page.locator("#scene-graphic")
            first = svg.get_by_role("img", name="Круг 1", exact=True)
            p.expect(first.locator("circle")).to_be_visible()
            assert circle.locator("svg").count() == 0
            assert not circle.locator(".flow-analysis").evaluate("el => el.open")
            x = int(first.get_attribute("data-x"))
            p.expect(say("Нарисуй справа от круга квадрат")).to_contain_text("справа от «Круг 1»")
            square = svg.get_by_role("img", name="Квадрат 1", exact=True)
            assert int(square.get_attribute("data-x")) > x
            assert int(first.get_attribute("data-x")) == x
            p.expect(say("Соедини их")).to_contain_text("Соединил «Круг 1» и «Квадрат 1»")
            edge = svg.locator(f'[data-from="{first.get_attribute("data-object-id")}"][data-to="{square.get_attribute("data-object-id")}"]')
            p.expect(edge).to_have_count(1)
            p.expect(say("Соедини их")).to_contain_text("уже соединены")
            p.expect(edge).to_have_count(1)
            camera = svg.get_attribute("viewBox")
            say("Как дела?")
            p.expect(edge).to_have_count(1)
            assert svg.get_attribute("viewBox") == camera
            say("Нарисуй круг")
            p.expect(say("Нарисуй слева от круга квадрат")).to_contain_text("Круг 1, Круг 2")
            assert svg.locator('[data-shape="square"]').count() == 1
            page.reload()
            p.expect(edge).to_have_count(1)
            p.expect(first).to_be_visible()
            assert page.locator("aside").count() == 0
            p.expect(say("Запомни: личный маячок — PRIVATE-SMOKE-77Z")).to_contain_text("Сохранил")
            page.reload()
            p.expect(say("Что такое личный маячок?")).to_contain_text("PRIVATE-SMOKE-77Z")
            p.expect(square).to_be_visible()
            syllogism = say("Все люди смертны. Сократ — человек. Следовательно, Сократ смертен.")
            p.expect(syllogism).to_contain_text("Да, из посылок следует")
            p.expect(svg.locator("[data-proof-node]")).to_have_count(2)
            p.expect(svg.locator("[data-proof-rule]")).to_have_count(1)
            open_analysis(syllogism)
            p.expect(syllogism.get_by_text("Правило: Все люди смертны", exact=False)).to_be_visible()
            p.expect(say("Нарисуй sequence для оплаты")).to_contain_text("Кто участвует?")
            p.expect(say("Участвуют Клиент, API и База")).to_contain_text("Какое сообщение первое?")
            p.expect(say("Клиент → API: запрос; API → База: читает")).to_contain_text("Добавил связей: 2")
            p.expect(svg.locator("[data-participant]")).to_have_count(3)
            p.expect(svg.locator("[data-message]")).to_have_count(2)
            p.expect(say("Клиент → Кэш: запрос")).to_contain_text("известные стороны")
            p.expect(svg.locator("[data-message]")).to_have_count(2)
            p.expect(say("Нарисуй c-level")).to_contain_text("Какой уровень C4?")
            p.expect(say("Второй уровень")).to_contain_text("Укажи «Название:")
            p.expect(say("Название: Портал")).to_contain_text("Граница «Портал» задана")
            p.expect(say("Элементы: Человек Клиент; контейнер API")).to_contain_text("Кто с кем связан")
            p.expect(say("Клиент → API: открывает")).to_contain_text("Добавил связей: 1")
            p.expect(svg.locator('[data-element="API"]')).to_be_visible()
            p.expect(svg.locator('[data-relationship="открывает"]')).to_be_visible()
            p.expect(say("Найди в курсах трасса оборвалась").locator('[data-step="result"]').get_by_role("link")).to_have_attribute(
                "href", "https://courses.digitable.life/post/ouroboros/00-overview/", timeout=20_000,
            )
            page.get_by_role("button", name="Текст", exact=True).click()
            page.get_by_label("Русский текст").fill("Все люди смертны. Сократ — человек.")
            page.get_by_role("button", name="Разобрать и сохранить").click()
            p.expect(page.get_by_text("Заметка сохранена. Разобрано предложений: 2 из 2.")).to_be_visible()
            page.get_by_role("button", name="Запрос", exact=True).click()
            p.expect(say("Верно ли, что Сократ смертен?")).to_contain_text("Да, из записей следует")
            page.get_by_role("button", name="Весь граф").click()
            page.get_by_role("button", name="Раскрыть всё").click()
            p.expect(page.locator("#graph-feedback")).to_contain_text("Развёрнуто 1906 записей")
            page.get_by_role("button", name="Свернуть всё").click()
            page.get_by_role("button", name="К рабочему виду").click()
            page.locator("#run-switch").select_option(circle_id)
            p.expect(first).to_be_visible()
            p.expect(edge).to_have_count(1)
            for width, height in ((980, 600), (390, 844)):
                page.set_viewport_size({"width": width, "height": height})
                compose = send.bounding_box()
                canvas = page.locator("#viewport").bounding_box()
                p.expect(page.locator("#digit-version")).to_be_visible()
                assert compose and canvas and canvas["width"] == width
                assert canvas["y"] + canvas["height"] <= compose["y"]
                assert compose["y"] + compose["height"] <= height
                graphic = first.locator("circle").bounding_box()
                assert graphic and graphic["y"] >= canvas["y"]
                assert graphic["y"] + graphic["height"] <= canvas["y"] + canvas["height"]
                send.click(trial=True)

            another = browser.new_page()
            another.goto(url)
            p.expect(another.locator("#scene-graphic [data-object-id]")).to_have_count(0)
            p.expect(another.locator("#run-graph")).to_be_empty()
            assert not writes
            assert all(request.startswith(url) and "PRIVATE-SMOKE-77Z" not in request for request in requests)
            assert not any(request.removeprefix(url).startswith(("voice/", "live-capture.js")) for request in requests)
            assert not errors
        finally:
            browser.close()
            server.shutdown()
            thread.join(timeout=3)
