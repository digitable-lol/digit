"""Opt-in real WASM microphone test; substitutes the audio sink to observe barge-in."""

import os
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import pytest


def test_vosk_streams_partials_and_new_speech_cancels_the_previous_answer():
    build = os.environ.get("DIGIT_TEST_LIVE_BUILD")
    audio = os.environ.get("DIGIT_TEST_LIVE_WAV")
    executable = os.environ.get("DIGIT_TEST_CHROMIUM")
    if not (build and audio and executable):
        pytest.skip("Set DIGIT_TEST_LIVE_BUILD, DIGIT_TEST_LIVE_WAV and DIGIT_TEST_CHROMIUM")
    pw = pytest.importorskip("playwright.sync_api")
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=build)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with pw.sync_playwright() as driver:
                browser = driver.chromium.launch(executable_path=executable, args=[
                    "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
                    f"--use-file-for-fake-audio-capture={audio}%noloop", "--mute-audio",
                ])
                page = browser.new_page()
                urls, errors = [], []
                page.on("request", lambda request: urls.append((request.method, request.url)))
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.add_init_script("""
                  window.voiceEvents = [];
                  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
                  Object.defineProperty(window, 'speechSynthesis', { value: {
                    getVoices: () => [
                      { name: 'Cloud', lang: 'ru-RU', localService: false },
                      { name: 'Milena', lang: 'ru-RU', localService: true },
                    ],
                    speak: (utterance) => voiceEvents.push([utterance.voice.name, utterance.text]),
                    cancel: () => voiceEvents.push(['cancel']),
                  } });
                  window.addEventListener('DOMContentLoaded', () => {
                    const caption = document.querySelector('#live-captions');
                    new MutationObserver(() => {
                      if (caption.textContent && document.querySelector('#live-voice-status').textContent === 'Слушаю…') {
                        voiceEvents.push(['partial', caption.textContent]);
                      }
                    }).observe(caption, { childList: true });
                  });
                """)
                origin = f"http://127.0.0.1:{server.server_port}/"
                page.goto(origin)
                page.locator("#tool-menu > summary").click()
                page.get_by_role("button", name="Голос", exact=True).click()
                page.get_by_role("button", name="Начать голосовой разговор").click()
                pw.expect(page.get_by_role("img", name="Квадрат 1", exact=True)).to_be_visible(timeout=55_000)
                pw.expect(page.locator("#run-switch option:not([disabled])")).to_have_count(2, timeout=15_000)
                pw.expect(page.locator('#run-graph [data-step="result"]')).to_contain_text("земля", ignore_case=True)
                events = page.evaluate("voiceEvents")
                assert events[0][0] == "partial", events
                first = next(i for i, event in enumerate(events) if event == ["Milena", "Добавил «Квадрат 1»."])
                cut = events.index(["cancel"])
                second = next(i for i, event in enumerate(events) if event[0] == "Milena" and "земля" in event[1].lower())
                assert first < cut < second, events
                page.get_by_role("button", name="Остановить голосовой разговор").click()
                pw.expect(page.locator("#live-voice-status")).to_contain_text("Микрофон выключен")
                confirmation = page.evaluate("""
                  () => window.digitBrowser.request('/dialogue', {
                    text: 'Запомни: новое — определение', voice: true,
                  })
                """)
                assert confirmation["status"] == "confirm-voice"
                assert not page.evaluate("() => digitBrowser.request('/graph').then(graph => graph.notes)")
                fragments = page.evaluate("""
                  () => Promise.all(['на', 'пышной', 'пока не', 'ждал на'].map(text =>
                    window.digitBrowser.request('/dialogue', { text, voice: true })))
                """)
                assert [reply["status"] for reply in fragments] == ["voice-fragment"] * 4
                assert page.evaluate("() => digitBrowser.request('/graph').then(g => g.dialogue.length)") == 1
                page.get_by_role("button", name="Начать голосовой разговор").click()
                pw.expect(page.locator("#live-voice-status")).to_contain_text("Слушаю", timeout=3500)
                page.get_by_role("button", name="Остановить голосовой разговор").click()
                page.reload()
                page.locator("#tool-menu > summary").click()
                page.get_by_role("button", name="Голос", exact=True).click()
                page.get_by_role("button", name="Начать голосовой разговор").click()
                pw.expect(page.locator("#live-voice-status")).to_contain_text("Слушаю", timeout=8000)
                page.get_by_role("button", name="Остановить голосовой разговор").click()
                assert sum(url.endswith("/voice/vosk-ru.tar.gz") for _, url in urls) == 1
                assert not errors, errors
                unexpected = [(method, url[:160]) for method, url in urls
                              if method != "GET" or not url.startswith((origin, f"blob:{origin}"))]
                assert not unexpected, unexpected
                browser.close()
        finally:
            server.shutdown()
            thread.join(timeout=3)
