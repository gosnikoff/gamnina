(() => {
  const query = (selector) => document.querySelector(selector);
  const panel = query("#mpPanel");
  const snow = query("#mpSnow");
  const snowCanvas = snow.querySelector("canvas");
  const snowContext = snowCanvas.getContext("2d");
  const status = query("#mpStatus");
  const players = new Map();
  const windows = { left: false, right: false };
  let socket = null;
  let selfId = "";
  let leaderId = "";
  let localState = null;
  let lastStateSent = 0;
  let snowPower = 0;
  let animationPhase = 0;
  let trackUrl = "";
  let desiredMusic = null;
  let musicWidget = null;
  let loadingTrackUrl = "";
  let soundCloudApi = null;
  let soundUnlocked = false;
  let particles = [];

  query("#mpToggle").addEventListener("click", () => { panel.hidden = !panel.hidden; });
  query("#mpClose").addEventListener("click", () => { panel.hidden = true; });

  function setStatus(text) {
    status.textContent = text;
  }

  function send(message) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function renderPlayers() {
    const labels = [];
    for (const [id, player] of players) {
      const role = id === leaderId ? " ★" : "";
      const speed = player.state ? ` · ${Math.round(player.state.speed * 3.6)} км/ч` : "";
      labels.push(`${player.name}${role}${speed}`);
    }
    query("#mpPlayers").textContent = labels.join(" | ") || "Ожидание игроков";
    query("#mpRole").textContent = selfId && selfId === leaderId ? "Вы — ведущий" : "Вы — участник";
    query("#mpLoad").disabled = !selfId || selfId !== leaderId;
    query("#mpPlay").disabled = !selfId || selfId !== leaderId || !trackUrl;
  }

  function updateSnow() {
    const leader = leaderId === selfId ? { state: localState } : players.get(leaderId);
    const leadState = leader?.state;
    snowPower = 0;
    if (leadState && localState && leaderId !== selfId) {
      const gap = leadState.distance - localState.distance;
      if (gap > 0.7 && gap < 70) snowPower = Math.max(0, Math.min(1, leadState.spray)) * Math.min(1, 0.35 + gap / 45);
    }
    snow.classList.toggle("on", snowPower > 0.06);
  }

  function renderSnow() {
    requestAnimationFrame(renderSnow);
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (!snowPower) {
      snowContext.clearRect(0, 0, width, height);
      return;
    }
    const gameCanvas = document.querySelector("canvas:not(#mpSnow canvas)");
    const rect = gameCanvas?.getBoundingClientRect();
    const view = rect && rect.width > 0 && rect.height > 0
      ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      : { left: 0, top: 0, width, height };
    const x = view.left + view.width * 0.1;
    const y = view.top + view.height * 0.025;
    const w = view.width * 0.8;
    const h = view.height * 0.7;
    const count = Math.floor(8 + snowPower * 105);
    snowContext.clearRect(0, 0, width, height);
    snowContext.save();
    snowContext.beginPath();
    snowContext.roundRect(x, y, w, h, Math.min(w, h) * 0.06);
    snowContext.clip();
    while (particles.length < count) {
      particles.push({ u: Math.random(), v: Math.random(), size: 0.7 + Math.random() * 2, drift: (Math.random() - 0.5) * 0.0018 });
    }
    if (particles.length > count) particles.length = count;
    for (const flake of particles) {
      flake.u += flake.drift;
      flake.v += 0.003 + snowPower * 0.008;
      if (flake.v > 1) { flake.v = 0; flake.u = Math.random(); }
      if (flake.u < 0) flake.u = 1;
      if (flake.u > 1) flake.u = 0;
      const px = x + flake.u * w;
      const py = y + flake.v * h;
      snowContext.fillStyle = `rgba(239,248,255,${0.22 + snowPower * 0.58})`;
      snowContext.beginPath();
      snowContext.ellipse(px, py, flake.size, flake.size * 1.7, 0, 0, Math.PI * 2);
      snowContext.fill();
    }
    snowContext.restore();
    animationPhase += 0.015;
  }

  function resizeSnow() {
    const scale = window.devicePixelRatio || 1;
    snowCanvas.width = Math.round(window.innerWidth * scale);
    snowCanvas.height = Math.round(window.innerHeight * scale);
    snowContext.setTransform(scale, 0, 0, scale, 0, 0);
  }

  window.addEventListener("resize", resizeSnow);
  resizeSnow();
  renderSnow();

  function updateLocalWindow(side, open) {
    windows[side] = open;
    const button = query(side === "left" ? "#mpLeft" : "#mpRight");
    button.dataset.open = open ? "1" : "0";
    button.textContent = `${side === "left" ? "Левое" : "Правое"} окно: ${open ? "открыто" : "закрыто"}`;
    window.dispatchEvent(new CustomEvent("minus34-window", { detail: { side, open } }));
    send({ type: "window", side, open });
  }

  query("#mpLeft").addEventListener("click", () => updateLocalWindow("left", !windows.left));
  query("#mpRight").addEventListener("click", () => updateLocalWindow("right", !windows.right));

  function getSoundCloudApi() {
    if (soundCloudApi) return soundCloudApi;
    soundCloudApi = new Promise((resolve, reject) => {
      if (window.SC?.Widget) { resolve(window.SC); return; }
      const script = document.createElement("script");
      script.src = "https://w.soundcloud.com/player/api.js";
      script.async = true;
      script.onload = () => resolve(window.SC);
      script.onerror = () => reject(new Error("SoundCloud Widget API не загрузился"));
      document.head.appendChild(script);
    });
    return soundCloudApi;
  }

  function applyMusic(message) {
    if (!musicWidget || !message) return;
    desiredMusic = message;
    if (message.playing && !soundUnlocked) {
      setStatus("Трек синхронизирован — нажмите «Включить звук»");
      return;
    }
    const delay = message.playing ? Math.max(0, Date.now() - message.sentAt) : 0;
    musicWidget.seekTo(Math.max(0, (message.position * 1000) + delay));
    if (message.playing) musicWidget.play();
    else musicWidget.pause();
  }

  function loadMusic(message) {
    if (!message?.url) return;
    if (message.url === trackUrl && (musicWidget || loadingTrackUrl === message.url)) { desiredMusic = message; if (musicWidget) applyMusic(message); return; }
    trackUrl = message.url;
    loadingTrackUrl = message.url;
    desiredMusic = message;
    query("#mpTrack").value = trackUrl;
    renderPlayers();
    const playerFrame = query("#mpSoundCloud");
    musicWidget = null;
    playerFrame.src = `https://w.soundcloud.com/player/?url=${encodeURIComponent(trackUrl)}&auto_play=false&visual=false&show_artwork=true`;
    getSoundCloudApi().then((soundCloud) => {
      musicWidget = soundCloud.Widget(playerFrame);
      musicWidget.bind(soundCloud.Widget.Events.READY, () => applyMusic(desiredMusic));
    }).catch((error) => setStatus(error.message));
  }

  function readPosition(callback) {
    if (!musicWidget) { callback(0); return; }
    musicWidget.getPosition((position) => callback(Math.max(0, position / 1000)));
  }

  query("#mpLoad").addEventListener("click", () => {
    const url = query("#mpTrack").value.trim();
    if (!/^https?:\/\/(?:www\.)?soundcloud\.com\/[\w-]+\/[\w-]+\/?(?:\?.*)?$/i.test(url)) {
      setStatus("Укажите публичную ссылку на трек SoundCloud");
      return;
    }
    loadMusic({ type: "music", url, playing: false, position: 0, sentAt: Date.now() });
    send({ type: "music", url, playing: false, position: 0 });
  });

  query("#mpPlay").addEventListener("click", () => {
    if (!trackUrl) return;
    soundUnlocked = true;
    const playing = !(desiredMusic?.playing ?? false);
    readPosition((position) => send({ type: "music", url: trackUrl, playing, position }));
  });

  query("#mpEnableAudio").addEventListener("click", () => {
    soundUnlocked = true;
    if (musicWidget && desiredMusic?.playing) musicWidget.play();
    setStatus(desiredMusic?.playing ? "Воспроизведение включено" : "Звук разрешён; ждём команду ведущего");
  });

  setInterval(() => {
    if (selfId !== leaderId || !trackUrl || !desiredMusic?.playing) return;
    readPosition((position) => send({ type: "music", url: trackUrl, playing: true, position }));
  }, 5000);

  function handleMessage(message) {
    if (message.type === "joined") {
      selfId = message.id;
      leaderId = message.leaderId;
      players.clear();
      for (const player of message.players || []) {
        if (player.id !== selfId) players.set(player.id, player);
      }
      setStatus(`Комната ${message.room}`);
      renderPlayers();
      updateSnow();
      return;
    }
    if (message.type === "player") {
      players.set(message.id, { name: message.name });
      renderPlayers();
      return;
    }
    if (message.type === "leave") {
      players.delete(message.id);
      renderPlayers();
      updateSnow();
      return;
    }
    if (message.type === "leader") {
      leaderId = message.id;
      renderPlayers();
      updateSnow();
      return;
    }
    if (message.type === "state") {
      const player = players.get(message.id) || { name: message.name };
      player.name = message.name;
      player.state = message.state;
      players.set(message.id, player);
      renderPlayers();
      updateSnow();
      return;
    }
    if (message.type === "music") {
      loadMusic(message);
      setStatus(`Трек синхронизирован: ${message.name}`);
      return;
    }
    if (message.type === "window") {
      const player = players.get(message.id);
      setStatus(`${player?.name || message.name || "Игрок"} ${message.side} окно ${message.open ? "открыл" : "закрыл"}`);
      return;
    }
    if (message.type === "error") setStatus(message.message);
  }

  query("#mpJoin").addEventListener("click", () => {
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
    players.clear();
    selfId = "";
    leaderId = "";
    renderPlayers();
    let endpoint;
    try {
      endpoint = new URL(query("#mpEndpoint").value.trim());
      if (endpoint.protocol !== "ws:" && endpoint.protocol !== "wss:") throw new Error();
    } catch {
      setStatus("Введите адрес WebSocket, например wss://имя-сервиса.onrender.com");
      return;
    }
    const room = query("#mpRoom").value.trim();
    if (!/^[A-Z0-9-]{3,16}$/i.test(room)) {
      setStatus("Код комнаты: 3–16 латинских букв, цифр или дефисов");
      return;
    }
    setStatus("Подключение к серверу…");
    socket = new WebSocket(endpoint);
    socket.addEventListener("open", () => send({ type: "join", room, name: query("#mpName").value.trim() || "Driver" }));
    socket.addEventListener("message", (event) => {
      try { handleMessage(JSON.parse(event.data)); } catch { setStatus("Получено некорректное сообщение от сервера"); }
    });
    socket.addEventListener("close", () => {
      selfId = "";
      leaderId = "";
      players.clear();
      snowPower = 0;
      snow.classList.remove("on");
      renderPlayers();
      setStatus("Отключено от сервера");
    });
    socket.addEventListener("error", () => setStatus("Сервер недоступен; проверьте адрес и деплой"));
  });

  window.addEventListener("minus34-state", (event) => {
    localState = event.detail;
    updateSnow();
    if (performance.now() - lastStateSent < 100) return;
    lastStateSent = performance.now();
    const state = localState;
    send({ type: "state", state: {
      distance: Number(state.distance) || 0,
      speed: Number(state.speed) || 0,
      x: Number(state.x) || 0,
      s: Number(state.s) || 0,
      spray: Math.max(0, Math.min(1, Math.max(state.sprayL || 0, state.sprayR || 0))),
      sprayL: Math.max(0, Math.min(1, Number(state.sprayL) || 0)),
      sprayR: Math.max(0, Math.min(1, Number(state.sprayR) || 0)),
    } });
  });

  const initialEndpoint = new URLSearchParams(window.location.search).get("mp");
  if (initialEndpoint) query("#mpEndpoint").value = initialEndpoint;
  else if (window.location.protocol === "http:" && ["localhost", "127.0.0.1"].includes(window.location.hostname)) query("#mpEndpoint").value = "ws://localhost:3000";
  renderPlayers();
})();