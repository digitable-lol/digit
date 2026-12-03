"""Opt-in speech adapter for the loopback knowledge graph; never saves input audio."""

import io
import json
import subprocess
import sys
import tempfile
import threading
import wave
from pathlib import Path

SAMPLE_RATE = 16_000
MAX_SECONDS = 12
MAX_AUDIO_BYTES = SAMPLE_RATE * MAX_SECONDS * 2 + 4096
MAX_ALTERNATIVES = 3


def _read_pcm(audio: bytes) -> bytes:
    try:
        with wave.open(io.BytesIO(audio), "rb") as wav:
            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, SAMPLE_RATE):
                raise ValueError("Нужен WAV: 16 кГц, один канал, 16 бит.")
            frames = wav.getnframes()
            if not 0 < frames <= SAMPLE_RATE * MAX_SECONDS:
                raise ValueError(f"Длина записи должна быть до {MAX_SECONDS} секунд.")
            pcm = wav.readframes(frames)
            if len(pcm) != frames * 2:
                raise ValueError("Запись WAV обрезана.")
            return pcm
    except (wave.Error, EOFError) as exc:
        raise ValueError("Не удалось прочитать WAV.") from exc


def _append_alternatives(paths: list, result: str) -> list:
    alternatives = [
        (item["text"], item["confidence"])
        for item in json.loads(result).get("alternatives", [])
        if item.get("text", "").strip()
    ]
    if not alternatives:
        return paths
    combos = sorted(
        ((f"{prefix} {suffix}".strip(), score + confidence)
         for prefix, score in paths for suffix, confidence in alternatives),
        key=lambda item: -item[1],
    )
    unique = {}
    for line, score in combos:
        unique.setdefault(line, score)
    return list(unique.items())[:MAX_ALTERNATIVES]


class CanvasVoice:
    def __init__(self, path: Path):
        try:
            from vosk import KaldiRecognizer, Model, SetLogLevel
        except (ImportError, OSError) as exc:
            raise ValueError("Установи Vosk в окружение Digit (для macOS: vosk==0.3.44).") from exc
        if not (path / "am" / "final.mdl").is_file():
            raise ValueError("Укажи папку распакованной модели Vosk.")
        SetLogLevel(-1)
        try:
            self._model = Model(str(path))
        except Exception as exc:
            raise ValueError("Vosk не смог загрузить локальную модель.") from exc
        self._recognizer = KaldiRecognizer
        self._asr_lock = threading.Lock()
        self._tts_lock = threading.Lock()
        self.can_speak = sys.platform == "darwin" and Path("/usr/bin/say").is_file()

    def transcribe(self, audio: bytes) -> dict:
        pcm = _read_pcm(audio)
        if not self._asr_lock.acquire(blocking=False):
            raise ValueError("Digit уже разбирает другую запись.")
        try:
            recognizer = self._recognizer(self._model, SAMPLE_RATE)
            recognizer.SetMaxAlternatives(MAX_ALTERNATIVES)
            paths = [("", 0.0)]
            for offset in range(0, len(pcm), 8000):
                if recognizer.AcceptWaveform(pcm[offset:offset + 8000]):
                    paths = _append_alternatives(paths, recognizer.Result())
            paths = _append_alternatives(paths, recognizer.FinalResult())
            return {"alternatives": [line for line, _score in paths if line]}
        finally:
            self._asr_lock.release()

    def speak(self, text: str) -> bytes:
        if not self.can_speak:
            raise ValueError("Локальная озвучка в этой сборке доступна на macOS.")
        if not self._tts_lock.acquire(blocking=False):
            raise ValueError("Digit уже готовит озвучку.")
        try:
            with tempfile.TemporaryDirectory(prefix="digit-graph-tts-") as directory:
                audio = Path(directory) / "reply.wav"
                try:
                    subprocess.run(
                        ["/usr/bin/say", "-v", "Milena", "--data-format=LEI16@24000", "-o", str(audio), "-f", "-"],
                        input=text.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        check=True, timeout=16,
                    )
                    data = audio.read_bytes()
                    with wave.open(io.BytesIO(data), "rb") as wav:
                        if not wav.getnframes():
                            raise ValueError("Голос «Милена» не выдал звук. Проверь установленный русский голос macOS.")
                    return data
                except (OSError, EOFError, wave.Error, subprocess.SubprocessError) as exc:
                    raise ValueError("Не удалось озвучить ответ: проверь русский голос «Милена» в macOS.") from exc
        finally:
            self._tts_lock.release()
