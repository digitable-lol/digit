"use strict";

(() => {
  if (document.body.dataset.mode !== "browser") return;
  const $ = (id) => document.getElementById(id);
  const control = $("live-microphone");
  const status = $("live-voice-status");
  const captions = $("live-captions");
  const speech = window.speechSynthesis;
  const rate = 16000, maxFrames = 150, silenceFrames = 8; // 80 ms frames
  const url = (file) => new URL(file, document.baseURI).href;
  let session, player, send, vendor;
  $("live-voice").hidden = false;
  const say = (text) => { status.textContent = text; };

  function loadVendor() {
    return vendor ||= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = url("voice/vosk.js");
      script.onload = () => resolve(window.Vosk);
      script.onerror = () => { vendor = null; reject(new Error("Не удалось загрузить Vosk.")); };
      document.head.append(script);
    });
  }

  function stopSpeaking() {
    if (!player) return;
    player = null;
    speech.cancel();
  }

  function speak(text) {
    const voice = speech?.getVoices().filter((item) => item.localService && /^ru(?:[-_]|$)/i.test(item.lang))
      .sort((a, b) => Number(/milena|милена/i.test(b.name)) - Number(/milena|милена/i.test(a.name)))[0];
    if (!voice) {
      say("Ответ в диалоге. Нет локального русского голоса; облачный не используется.");
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text.slice(0, 1000));
    utterance.lang = voice.lang;
    utterance.voice = voice;
    player = utterance;
    utterance.onend = () => { if (player === utterance) { player = null; say("Слушаю. Скажи следующую фразу."); } };
    utterance.onerror = () => {
      if (player === utterance) { player = null; say("Локальная озвучка не сработала. Ответ остался в диалоге."); }
    };
    say("Озвучиваю ответ. Можешь перебить меня.");
    speech.speak(utterance);
  }

  function stop(message = "Разговор остановлен. Микрофон выключен.") {
    const active = session;
    session = null;
    stopSpeaking();
    if (active) {
      clearTimeout(active.turn?.settle);
      clearTimeout(active.turn?.deadline);
      clearTimeout(active.loading);
      active.abortLoading?.(new Error("Загрузка отменена."));
      active.stream?.getTracks().forEach((track) => track.stop());
      active.node?.port.close();
      active.source?.disconnect();
      active.context.close().catch(() => {});
      active.model?.terminate();
    }
    control.textContent = "Начать голосовой разговор";
    control.setAttribute("aria-pressed", "false");
    captions.textContent = "";
    say(message);
  }

  async function complete(active, turn) {
    if (session !== active || active.turn !== turn) return;
    clearTimeout(turn.settle);
    clearTimeout(turn.deadline);
    turn.recognizer.remove();
    active.turn = null;
    const text = turn.parts.join(" ").trim();
    captions.textContent = text;
    if (!text) {
      say("Не расслышал. Попробуй ещё раз.");
      return;
    }
    say("Разбираю фразу по графу…");
    try {
      const result = await send(text.slice(0, 1200));
      if (session !== active || active.sequence !== turn.sequence) return;
      if (result.status === "confirm-voice") {
        if (!$("message").value.trim()) $("message").value = text.slice(0, 1200);
        say(result.reply);
        return;
      }
      speak(result.reply);
    } catch (error) {
      if (session === active && active.sequence === turn.sequence) say(error.message || "Не удалось получить ответ.");
    }
  }

  function begin(active) {
    stopSpeaking();
    const recognizer = new active.model.KaldiRecognizer(rate);
    const turn = { recognizer, parts: [], frames: 0, quiet: 0, sequence: ++active.sequence };
    active.turn = turn;
    captions.textContent = "";
    recognizer.on("partialresult", (message) => {
      if (session === active && active.turn === turn && !turn.finishing) {
        captions.textContent = [...turn.parts, message.result.partial].filter(Boolean).join(" ");
      }
    });
    recognizer.on("result", (message) => {
      if (session !== active || active.turn !== turn) return;
      if (message.result.text?.trim()) turn.parts.push(message.result.text.trim());
      if (turn.finishing) {
        clearTimeout(turn.settle);
        turn.settle = setTimeout(() => complete(active, turn), 120);
      }
    });
    recognizer.on("error", () => { if (session === active) stop("Ошибка Vosk. Микрофон выключен."); });
    say("Слушаю…");
    for (const frame of active.preroll) recognizer.acceptWaveformFloat(frame, rate);
    active.preroll = [];
  }

  function frame(active, frame) {
    if (session !== active) return;
    const rms = Math.sqrt(frame.reduce((sum, value) => sum + value * value, 0) / frame.length);
    const voice = rms > Math.max(player ? 0.022 : 0.009, active.floor * (player ? 4 : 3));
    const turn = active.turn;
    if (!turn) {
      if (!voice && !player) active.floor = Math.min(0.009, active.floor * 0.98 + rms * 0.02);
      active.preroll.push(frame);
      if (active.preroll.length > 4) active.preroll.shift();
      active.loud = voice ? active.loud + 1 : 0;
      if (active.loud >= 2) {
        active.loud = 0;
        begin(active);
      }
      return;
    }
    if (turn.finishing) return;
    turn.recognizer.acceptWaveformFloat(frame, rate);
    turn.frames += 1;
    turn.quiet = voice ? 0 : turn.quiet + 1;
    if (turn.quiet >= silenceFrames || turn.frames >= maxFrames) {
      turn.finishing = true;
      turn.deadline = setTimeout(() => complete(active, turn), 4500);
      turn.recognizer.retrieveFinalResult();
    }
  }

  control.addEventListener("click", async () => {
    if (session) return stop();
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode || !send) {
      return say("Для голосового режима нужен Chrome с разрешением на микрофон.");
    }
    const active = { context: new AudioContext(), sequence: 0, floor: 0.003, preroll: [], loud: 0 };
    session = active;
    control.textContent = "Остановить голосовой разговор";
    control.setAttribute("aria-pressed", "true");
    say("Загружаю локальное распознавание (около 50 МБ при первом запуске)…");
    try {
      await active.context.resume();
      const vosk = await loadVendor();
      if (session !== active) return;
      active.model = new vosk.Model(url("voice/vosk-ru.tar.gz"), -1);
      await new Promise((resolve, reject) => {
        active.abortLoading = reject;
        active.loading = setTimeout(() => reject(new Error("Vosk не загрузился вовремя.")), 45000);
        active.model.on("load", ({ result }) => result ? resolve() : reject(new Error("Не удалось открыть модель Vosk.")));
        active.model.on("error", () => reject(new Error("Не удалось открыть модель Vosk.")));
      });
      clearTimeout(active.loading);
      active.abortLoading = null;
      if (session !== active) return;
      active.stream = await navigator.mediaDevices.getUserMedia({ audio: {
        channelCount: 1, echoCancellation: true, noiseSuppression: true,
      } });
      if (session !== active) return active.stream.getTracks().forEach((track) => track.stop());
      await active.context.audioWorklet.addModule(url("live-capture.js"));
      if (session !== active) return;
      active.source = active.context.createMediaStreamSource(active.stream);
      active.node = new AudioWorkletNode(active.context, "digit-live-capture", { numberOfOutputs: 0 });
      active.node.port.onmessage = (event) => {
        try { frame(active, event.data); } catch { stop("Ошибка распознавания. Микрофон выключен."); }
      };
      active.node.onprocessorerror = () => stop("Микрофон перестал работать.");
      active.source.connect(active.node);
      say("Слушаю. Поговори с Digit.");
    } catch (error) {
      if (session === active) stop(error.name === "NotAllowedError" ? "Нет разрешения на микрофон." : error.message);
    }
  });
  window.addEventListener("pagehide", () => { if (session) stop(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden && session) stop(); });
  window.digitLiveVoice = { connect: (handler) => { send = handler; }, stop: () => { if (session) stop(); } };
})();
