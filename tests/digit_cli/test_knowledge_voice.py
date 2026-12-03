"""Local voice security boundary and opt-in real ASR + browser smoke."""

import io
import json
import os
import re
import sys
import urllib.error
import urllib.request
import wave
from pathlib import Path

import pytest

from digit_cli.knowledge_canvas import Canvas, make_server
from digit_cli.knowledge_graph import KnowledgeGraph
from digit_cli.knowledge_voice import MAX_AUDIO_BYTES, CanvasVoice, _append_alternatives, _read_pcm
from tests.digit_cli.test_knowledge_canvas import running


def _wav(data=b"\x00\x00" * 800, rate=16_000):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        stream.writeframes(data)
    return buffer.getvalue()


def test_wav_validation_checks_format_duration_and_truncation():
    assert _read_pcm(_wav()) == b"\x00" * 1600
    with pytest.raises(ValueError, match="16 кГц"):
        _read_pcm(_wav(rate=48_000))
    with pytest.raises(ValueError, match="до 12 секунд"):
        _read_pcm(_wav(b"\x00" * (32000 * 12 + 2)))
    with pytest.raises(ValueError, match="обрезана"):
        _read_pcm(_wav()[:-2])


def test_distinct_hypotheses_survive_multiple_segments():
    candidates = _append_alternatives([("где", 1.0), ("вот", 0.1)], json.dumps({"alternatives": [
        {"text": "пруд", "confidence": 8.0},
        {"text": "прут", "confidence": 7.5},
        {"text": "пруд", "confidence": 7.1},
    ]}))
    assert candidates == [("где пруд", 9.0), ("где прут", 8.5), ("вот пруд", 8.1)]


def test_voice_endpoint_requires_opt_in_and_local_token_and_never_submits(tmp_path):
    class FakeVoice:
        can_speak = False

        def transcribe(self, audio):
            _read_pcm(audio)
            return {"alternatives": ["запомни: личное — не отправлять"]}

    def request(url, data, token=None, **extra):
        headers = {"Content-Type": "audio/wav", **extra}
        if token:
            headers["X-Digit-Canvas"] = token
        return urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers), timeout=5)

    graph = KnowledgeGraph(tmp_path / "voice.sqlite3")
    for voice in (None, FakeVoice()):
        with running(make_server(Canvas(graph, None, voice))) as origin:
            with urllib.request.urlopen(origin + "/", timeout=5) as page:
                token = re.search(rb'digit-canvas-token" content="([a-f0-9]+)"', page.read())[1].decode()
            url = origin + "/api/voice/transcribe"
            for args in ((None, {}), (token, {"Origin": "https://other.invalid"})):
                with pytest.raises(urllib.error.HTTPError) as denied:
                    request(url, _wav(), args[0], **args[1])
                assert denied.value.code == 403
            if not voice:
                with pytest.raises(urllib.error.HTTPError) as disabled:
                    request(url, _wav(), token)
                assert disabled.value.code == 404
                continue
            with pytest.raises(urllib.error.HTTPError) as oversized:
                request(url, b"\0", token, **{"Content-Length": str(MAX_AUDIO_BYTES + 1)})
            assert oversized.value.code == 400
            with request(url, _wav(), token) as response:
                assert json.load(response)["alternatives"] == ["запомни: личное — не отправлять"]
            assert graph.dialogue() == []
            assert graph.show()["definitions"] == []


def test_real_vosk_voice_from_browser_waits_for_confirmation(tmp_path):
    model = os.environ.get("DIGIT_TEST_VOSK_MODEL")
    audio = os.environ.get("DIGIT_TEST_VOICE_WAV")
    executable = os.environ.get("DIGIT_TEST_CHROMIUM")
    if not (model and audio and executable):
        pytest.skip("Set DIGIT_TEST_VOSK_MODEL, DIGIT_TEST_VOICE_WAV, and DIGIT_TEST_CHROMIUM for real microphone smoke")
    playwright = pytest.importorskip("playwright.sync_api")
    graph = KnowledgeGraph(tmp_path / "voice.sqlite3")
    voice = CanvasVoice(Path(model))
    assert voice.transcribe(_wav(b"\x00" * 64000)) == {"alternatives": []}
    canvas = Canvas(graph, None, voice)
    with running(make_server(canvas)) as origin, playwright.sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=executable, args=[
            "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
            f"--use-file-for-fake-audio-capture={audio}%noloop", "--mute-audio",
        ])
        try:
            page = browser.new_page()
            requests = []
            page.on("request", lambda request: requests.append(request.url))
            page.goto(origin)
            page.locator("#tool-menu > summary").click()
            page.get_by_role("button", name="Голос", exact=True).click()
            page.get_by_role("button", name="Микрофон").click()
            finish = page.get_by_role("button", name="Закончить запись")
            playwright.expect(finish).to_be_visible(timeout=5000)
            # The fake device plays the whole recorded utterance with a short leading pause.
            page.wait_for_timeout(2200)
            with page.expect_response(lambda response: response.url.endswith("/api/voice/transcribe")) as transcribed:
                finish.click()
            result = transcribed.value.json()
            assert "нарисуй круг" in result["alternatives"], result
            assert graph.dialogue() == []
            assert not any(url.endswith("/api/dialogue") for url in requests)
            draft = page.get_by_label("Сообщение", exact=True)
            if len(result["alternatives"]) > 1:
                page.get_by_role("button", name="нарисуй круг", exact=True).click()
            playwright.expect(draft).to_have_value("нарисуй круг")
            page.get_by_role("button", name="Отправить").click()
            playwright.expect(page.get_by_role("img", name="Круг 1", exact=True)).to_be_visible()
            if sys.platform == "darwin" and voice.can_speak:
                with page.expect_response(lambda response: response.url.endswith("/api/voice/speak")) as spoken:
                    page.get_by_role("button", name="Озвучить").click()
                assert spoken.value.ok
                with wave.open(io.BytesIO(spoken.value.body()), "rb") as sound:
                    assert sound.getnframes() > 0
            assert all(url.startswith((origin + "/", "blob:" + origin + "/")) for url in requests), requests
        finally:
            browser.close()
