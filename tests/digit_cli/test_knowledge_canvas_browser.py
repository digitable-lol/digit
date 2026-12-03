"""Opt-in Chromium regression: set DIGIT_TEST_CHROMIUM to a browser executable."""

import json
import os
import xml.etree.ElementTree as ET

import pytest

from digit_cli.knowledge_canvas import Canvas, make_server
from digit_cli.knowledge_graph import KnowledgeGraph
from tests.digit_cli.test_knowledge_canvas import running


def test_full_graph_surfaces_courses_and_downloads_a_true_square(tmp_path):
    executable = os.environ.get("DIGIT_TEST_CHROMIUM")
    if not executable:
        pytest.skip("Set DIGIT_TEST_CHROMIUM to run the real graph in Chromium")
    playwright = pytest.importorskip("playwright.sync_api")
    rows = [{"t": f"Глава {i}", "u": f"/post/git/{i:02}/", "d": "git", "n": "Трек Git", "p": "Фундамент"}
            for i in range(30)]
    rows.append({"t": "Обзор письма", "u": "/post/writing/00-overview/", "d": "writing", "n": "Техническое письмо",
                 "r": "Инженерные документы: ADR, RFC и README."})
    (tmp_path / "knowledge-courses-index.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    canvas = Canvas(KnowledgeGraph(tmp_path / "graph.sqlite3"), None)

    with running(make_server(canvas)) as origin, playwright.sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=executable)
        try:
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.goto(origin)
            page.locator("#viewport").press("/")
            page.get_by_label("Сообщение", exact=True).fill("Что такое техническое письмо?")
            page.get_by_role("button", name="Отправить").click()
            sourced = page.locator('#run-graph [data-step="result"]')
            playwright.expect(sourced).to_contain_text("Инженерные документы: ADR, RFC и README.")
            playwright.expect(sourced.get_by_role("link", name="Источник: Digitable Courses")).to_have_attribute(
                "href", "https://courses.digitable.life/post/writing/00-overview/",
            )
            page.locator("#viewport").press("/")
            page.get_by_label("Сообщение", exact=True).fill("Нарисуй квадрат")
            page.get_by_role("button", name="Отправить").click()
            drawing = page.get_by_role("img", name="Квадрат 1", exact=True)
            playwright.expect(drawing.locator("rect")).to_be_visible()
            page.locator("#tool-menu > summary").click()
            with page.expect_download() as downloaded:
                page.get_by_role("link", name="Скачать SVG").click()
            assert downloaded.value.suggested_filename == "digit-canvas.svg"
            rect = ET.parse(downloaded.value.path()).getroot().find(".//{http://www.w3.org/2000/svg}rect")
            assert rect is not None and rect.get("width") == rect.get("height")

            page.locator("#tool-menu > summary").click()
            page.get_by_role("button", name="Граф знаний", exact=True).click()
            playwright.expect(page.locator("#graph-summary")).to_contain_text("Курсов и материалов: 33")
            page.get_by_role("button", name="Раскрыть всё").click()
            playwright.expect(page.locator('[data-id="course:/post/git/29/"]')).to_have_count(1)
            playwright.expect(page.locator('#edges path[data-from="course-track:git"][data-to="course:/post/git/29/"]')).to_have_count(1)
            page.get_by_role("button", name="Свернуть всё").click()
            playwright.expect(page.locator('[data-id="course:/post/git/29/"]')).to_have_count(0)
            section = page.locator('[data-id="catalog:courses:section:Учебные треки"]')
            playwright.expect(section).to_be_visible()
            section.click()
            track = page.locator('[data-id="course-track:git"]')
            playwright.expect(track).to_be_visible()
            playwright.expect(page.locator(".workspace")).to_have_attribute("data-overview", "true")
            page.locator("#details").get_by_role("button", name="Трек Git").click()
            page.get_by_role("button", name="Главы трека · 30").click()
            first = page.locator('[data-id="course:/post/git/00/"]')
            playwright.expect(first).to_be_visible()
            page.locator("#details").get_by_role("button", name="Дальше").click()
            last = page.locator('[data-id="course:/post/git/29/"]')
            playwright.expect(last).to_be_visible()
            playwright.expect(first).to_have_count(0)
            page.locator("#details").get_by_role("button", name="Глава 29").click()
            playwright.expect(page.locator("#details").get_by_role("link", name="Открыть материал")).to_have_attribute(
                "href", "https://courses.digitable.life/post/git/29/",
            )
            playwright.expect(page.locator('#edges path[data-from="course-track:git"][data-to="course:/post/git/29/"]')).to_have_count(1)
            playwright.expect(page.locator(".workspace")).to_have_attribute("data-overview", "true")
        finally:
            browser.close()
