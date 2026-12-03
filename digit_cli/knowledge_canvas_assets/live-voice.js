"use strict";

(() => {
  if (document.body.dataset.mode !== "browser") return;
  const $ = (id) => document.getElementById(id);
  const control = $("live-microphone");
  const status = $("live-voice-status");
  const captions = $("live-captions");
  const speech = window.speechSynthesis;
  const rate = 16000, maxFrames = 240, silenceFrames = 15; // 80 ms frames
  const url = (file) => new URL(file, document.baseURI).href;
  let session, player, send, vendor, modelPromise, resident, recentSpeech;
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

  function loadModel() {
    if (resident) return Promise.resolve(resident);
    return modelPromise ||= loadVendor().then((vosk) => new Promise((resolve, reject) => {
      const model = new vosk.Model(url("voice/vosk-ru.tar.gz"), -1);
      const fail = () => {
        clearTimeout(deadline);
        model.terminate();
        reject(new Error("Не удалось открыть модель Vosk."));
      };
      const deadline = setTimeout(fail, 60000);
      model.on("load", ({ result }) => {
        if (!result) return fail();
        clearTimeout(deadline);
        resident = model;
        resolve(model);
      });
      model.on("error", () => { if (!resident) fail(); });
    })).finally(() => { modelPromise = null; });
  }

  const normalized = (text) => text.toLowerCase().replaceAll("ё", "е").match(/[а-я0-9]+/gu)?.join(" ") || "";

  function rememberSpeech(utterance) {
    recentSpeech = { text: normalized(utterance.text), expires: performance.now() + 1200 };
  }

  function stopSpeaking() {
    if (!player) return;
    rememberSpeech(player);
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
    utterance.onend = () => {
      if (player === utterance) {
        rememberSpeech(utterance);
        player = null;
        if (session && !session.turn) say("Слушаю. Скажи следующую фразу.");
      }
    };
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
      active.turn?.recognizer.remove();
      active.stream?.getTracks().forEach((track) => track.stop());
      active.node?.port.close();
      active.source?.disconnect();
      active.context.close().catch(() => {});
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
    const recognized = turn.parts.join(" ").trim();
    const clean = normalized(recognized);
    if (clean && turn.echo && ` ${turn.echo} `.includes(` ${clean} `)) {
      say("Слушаю. Скажи следующую фразу.");
      return;
    }
    if (!clean || (turn.loud < 3 && clean.length < 5)) {
      say("Слушаю. Скажи фразу целиком.");
      return;
    }
    const startsQuestion = /^(?:кто|что|как|какие|где|когда|найди|нарисуй|покажи)(?:\s|$)/u.test(clean);
    const previous = !startsQuestion && active.pending && active.pending.until >= performance.now()
      ? active.pending.text : "";
    const text = [previous, recognized].filter(Boolean).join(" ");
    captions.textContent = text;
    active.pending = null;
    say("Разбираю фразу по графу…");
    try {
      const result = await send(text.slice(0, 1200));
      if (session !== active || active.sequence !== turn.sequence) return;
      if (result.status === "voice-fragment") {
        active.pending = { text, until: performance.now() + 4500 };
        say("Пока слышу часть фразы. Продолжай или начни новый вопрос.");
        return;
      }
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
    const echo = player ? normalized(player.text)
      : recentSpeech?.expires >= performance.now() ? recentSpeech.text : "";
    stopSpeaking();
    const recognizer = new active.model.KaldiRecognizer(rate);
    const turn = { recognizer, parts: [], frames: 0, quiet: 0, loud: active.loud, echo, sequence: ++active.sequence };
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
    const voice = rms > Math.max(player ? 0.024 : 0.009, active.floor * (player ? 4 : 3));
    const turn = active.turn;
    if (!turn) {
      if (!voice && !player) active.floor = Math.min(0.009, active.floor * 0.98 + rms * 0.02);
      active.preroll.push(frame);
      if (active.preroll.length > 4) active.preroll.shift();
      active.loud = voice ? active.loud + 1 : 0;
      if (active.loud >= (player ? 3 : 2)) {
        begin(active);
        active.loud = 0;
      }
      return;
    }
    if (turn.finishing) return;
    turn.recognizer.acceptWaveformFloat(frame, rate);
    turn.frames += 1;
    if (voice) turn.loud += 1;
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
    say(resident ? "Включаю микрофон…" : "Готовлю модель распознавания. При первой загрузке — около 50 МБ.");
    try {
      await active.context.resume();
      active.model = await loadModel();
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
  window.addEventListener("pagehide", () => {
    if (session) stop();
    if (resident) { resident.terminate(); resident = null; }
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && session) stop(); });
  window.digitLiveVoice = { connect: (handler) => { send = handler; }, stop: () => { if (session) stop(); } };
})();
