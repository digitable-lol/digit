"use strict";

(() => {
  if (document.body.dataset.mode !== "server") return;
  const $ = (id) => document.getElementById(id);
  const controls = $("voice-controls");
  const record = $("voice-record");
  const cancel = $("voice-cancel");
  const status = $("voice-status");
  const choices = $("voice-alternatives");
  const draft = $("message");
  const token = document.querySelector("meta[name=digit-canvas-token]").content;
  let session, playback;

  const post = (path, body, type, signal) => fetch("/api/voice/" + path, {
    method: "POST", body, signal, headers: { "Content-Type": type, "X-Digit-Canvas": token },
  });

  function stopPlayback() {
    if (!playback) return;
    playback.abort.abort();
    playback.audio?.pause();
    if (playback.url) URL.revokeObjectURL(playback.url);
    playback = null;
  }

  function release(active) {
    clearTimeout(active.deadline);
    active.stream?.getTracks().forEach((track) => track.stop());
    active.source?.disconnect();
    active.node?.port.close();
    if (active.context?.state !== "closed") active.context?.close().catch(() => {});
  }

  function reset() {
    session = null;
    record.textContent = "Микрофон";
    record.disabled = false;
    record.setAttribute("aria-pressed", "false");
    cancel.hidden = true;
  }

  function discard() {
    if (!session) return;
    session.abort.abort();
    release(session);
    reset();
    status.textContent = "Запись отменена.";
  }

  async function wave(samples, rate) {
    const hz = 16000;
    const size = Math.floor(samples.length * hz / rate);
    const resampler = new OfflineAudioContext(1, size, hz);
    const source = resampler.createBufferSource();
    source.buffer = resampler.createBuffer(1, samples.length, rate);
    source.buffer.copyToChannel(samples, 0);
    source.connect(resampler.destination);
    source.start();
    const filtered = (await resampler.startRendering()).getChannelData(0);
    const audio = new ArrayBuffer(44 + size * 2);
    const view = new DataView(audio);
    const label = (offset, value) => {
      [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
    };
    label(0, "RIFF"); view.setUint32(4, 36 + size * 2, true); label(8, "WAVE");
    label(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, hz, true); view.setUint32(28, hz * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    label(36, "data"); view.setUint32(40, size * 2, true);
    filtered.forEach((value, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, value)) * 32767, true));
    return audio;
  }

  function showAlternatives(alternatives) {
    choices.replaceChildren();
    choices.hidden = alternatives.length < 2;
    if (!alternatives.length) {
      status.textContent = "Не расслышал. Попробуй сказать чуть отчётливее.";
      return;
    }
    const fill = (text) => {
      draft.value = text.slice(0, draft.maxLength);
      draft.focus();
      status.textContent = "Проверь или исправь текст, затем нажми «Отправить».";
    };
    if (alternatives.length === 1 && !draft.value.trim()) {
      fill(alternatives[0]);
      return;
    }
    choices.hidden = false;
    status.textContent = "Выбери вариант, чтобы перенести его в поле сообщения.";
    for (const text of alternatives) {
      const pick = document.createElement("button");
      pick.type = "button";
      pick.textContent = text;
      pick.addEventListener("click", () => fill(text));
      choices.append(pick);
    }
  }

  async function recognize(active, samples) {
    if (session !== active) return;
    const rate = active.context.sampleRate;
    release(active);
    record.textContent = "Распознаю…";
    record.disabled = true;
    record.setAttribute("aria-pressed", "false");
    status.textContent = "Vosk разбирает запись на этом компьютере.";
    try {
      if (samples.length < rate * 0.1) {
        status.textContent = "Запись слишком короткая.";
        return;
      }
      const audio = await wave(samples, rate);
      const response = await post("transcribe", audio, "audio/wav", active.abort.signal);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (session === active) showAlternatives(result.alternatives);
    } catch (error) {
      if (session === active) status.textContent = error.message || "Речь не удалось распознать.";
    } finally {
      if (session === active) reset();
    }
  }

  record.addEventListener("click", async () => {
    if (session?.node) {
      session.node.port.postMessage("stop");
      record.disabled = true;
      return;
    }
    if (session) return;
    choices.hidden = true;
    choices.replaceChildren();
    stopPlayback();
    status.textContent = "Разреши доступ к микрофону.";
    record.disabled = true;
    cancel.hidden = false;
    const active = { abort: new AbortController() };
    session = active;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
        throw new Error("Запись недоступна в этом браузере. Открой локальное полотно в Chrome.");
      }
      active.context = new AudioContext();
      await active.context.resume();
      if (session !== active) return;
      active.stream = await navigator.mediaDevices.getUserMedia({ audio: {
        channelCount: 1, echoCancellation: true, noiseSuppression: true,
      } });
      if (session !== active) return release(active);
      await active.context.audioWorklet.addModule("/voice-capture.js");
      if (session !== active) return;
      active.source = active.context.createMediaStreamSource(active.stream);
      active.node = new AudioWorkletNode(active.context, "digit-voice-capture", {
        numberOfOutputs: 0, processorOptions: { seconds: 12 },
      });
      active.node.port.onmessage = (event) => recognize(active, event.data);
      active.node.onprocessorerror = () => {
        if (session === active) {
          discard();
          status.textContent = "Не удалось записать звук. Попробуй ещё раз.";
        }
      };
      active.source.connect(active.node);
      active.deadline = setTimeout(() => {
        if (session === active) {
          discard();
          status.textContent = "Микрофон не прислал звук. Проверь устройство ввода.";
        }
      }, 14000);
      record.textContent = "Закончить запись";
      record.setAttribute("aria-pressed", "true");
      record.disabled = false;
      status.textContent = "Запись идёт · максимум 12 секунд.";
    } catch (error) {
      release(active);
      if (session !== active) return;
      reset();
      status.textContent = error.name === "NotAllowedError" ? "Нет разрешения на микрофон."
        : error.message || "Не удалось включить микрофон.";
    }
  });
  cancel.addEventListener("click", discard);
  window.addEventListener("pagehide", () => { discard(); stopPlayback(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) discard(); });

  async function speak(text, feedback) {
    discard();
    stopPlayback();
    const current = { abort: new AbortController() };
    playback = current;
    try {
      feedback("Готовлю озвучку…");
      const response = await post("speak", JSON.stringify({ text: text.slice(0, 1000) }),
        "application/json", current.abort.signal);
      if (!response.ok) throw new Error((await response.json()).error);
      const audio = await response.blob();
      if (current !== playback) return;
      current.url = URL.createObjectURL(audio);
      current.audio = new Audio(current.url);
      current.audio.onended = () => { if (current === playback) stopPlayback(); };
      await current.audio.play();
      feedback("");
    } catch (error) {
      if (current === playback) {
        stopPlayback();
        feedback(error.message || "Не удалось воспроизвести ответ.");
      }
    }
  }

  window.digitCanvasVoice = { cancel: discard, speak: document.body.dataset.speech === "macos" ? speak : null };
  controls.hidden = false;
})();
