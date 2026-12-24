(() => {
  const root = document.getElementById("minus34-multiplayer-root");
  const byId = (id) => root.querySelector(`#${id}`);
  const toggle = byId("mpToggle"), panel = byId("mpPanel"), close = byId("mpClose");
  const endpoint = byId("mpEndpoint"), room = byId("mpRoom"), name = byId("mpName");
  const join = byId("mpJoin"), leave = byId("mpLeave"), invite = byId("mpInvite");
  const status = byId("mpStatus"), role = byId("mpRole"), list = byId("mpPlayers");
  const course = byId("mpCourse"), follow = byId("mpFollow"), activity = byId("mpEvent");
  const inviteLink = byId("mpInviteLink");
  const track = byId("mpTrack"), load = byId("mpLoad"), play = byId("mpPlay"), enable = byId("mpEnableAudio");
  const musicStatus = byId("mpMusicStatus"), audioFile = byId("mpAudioFile");
  const snow = byId("mpSnow"), canvas = snow.querySelector("canvas"), context = canvas.getContext("2d");
  const players = new Map(), windows = { left: false, right: false };
  const freshness = 2_500;
  const roomPattern = /^[A-Z0-9-]{3,16}$/;
  const routePattern = /^#(?:sprint|rally=[a-f0-9]{8})$/i;
  const trackPattern = /^https?:\/\/(?:www\.)?soundcloud\.com\/[\w-]+\/[\w-]+\/?(?:\?[^\s#]*)?$/i;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const numberOrZero = (value) => Number.isFinite(value) ? value : 0;
  const courseName = (route) => route === "#sprint" ? "спринт" : `ралли ${route.slice(7).toUpperCase()}`;
  const normalizeRoute = (route) => typeof route === "string" && routePattern.test(route) ? route.toLowerCase() : "";
  const validTrack = (url) => typeof url === "string" && url.length <= 1_024 && trackPattern.test(url);
  const setText = (element, text) => { if (element.textContent !== text) element.textContent = text; };

  let connection = null, selfId = "", leaderId = "", localState = null, localAt = -Infinity;
  let route = normalizeRoute(document.documentElement.dataset.minus34Route) || normalizeRoute(location.hash);
  let maintenance = null, nextMusicSync = 0;
  let desiredMusic = null, media = null;
  let musicPending = null, snowFrame = null, particles = [], lastSnowFrame = 0;

  function setPanel(open) {
    panel.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    (open ? close : toggle).focus({ preventScroll: true });
  }

  toggle.addEventListener("click", () => setPanel(panel.hidden));
  close.addEventListener("click", () => setPanel(false));
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setPanel(false);
    } else if (event.key === "Enter" && [endpoint, room, name].includes(event.target)) {
      event.preventDefault();
      connect();
    }
  });

  function isLeader() { return !!selfId && selfId === leaderId; }

  function send(message, active = connection) {
    if (!active || active !== connection || active.socket.readyState !== WebSocket.OPEN) return false;
    if (active.socket.bufferedAmount > 65_536) return false;
    try { active.socket.send(JSON.stringify(message)); return true; } catch { return false; }
  }

  function renderControls() {
    const leading = isLeader();
    leave.hidden = !connection;
    setText(join, selfId ? "Подключиться" : "Войти");
    invite.hidden = !selfId || !/^https?:$/.test(location.protocol);
    setText(role, selfId ? (leading ? "Вы — ведущий" : "Вы — участник") : "");
    track.disabled = !leading;
    load.disabled = !leading || musicPending !== null;
    play.disabled = !leading || !desiredMusic || musicPending !== null;
    audioFile.disabled = !selfId || !desiredMusic;
    enable.disabled = audioFile.disabled || !audioFile.files?.length;
    setText(enable, media?.needsGesture ? "Запустить звук" : media ? "Выключить звук" : "Включить звук");
    setText(play, desiredMusic?.playing ? "Пауза" : "Играть");
  }

  function renderPlayers(now = performance.now()) {
    const labels = [];
    for (const [id, driver] of players) {
      const current = id === selfId ? (now - localAt < freshness ? localState : null) : (now - driver.receivedAt < freshness ? driver.state : null);
      const label = id === selfId ? `${driver.name} (вы)` : driver.name;
      labels.push(`${label}${id === leaderId ? " ★" : ""}${current ? ` · ${Math.round(current.speed * 3.6)} км/ч` : ""}`);
    }
    setText(list, labels.join(" | "));
    const remoteRoute = leaderRoute();
    const hint = route && remoteRoute && remoteRoute !== route ? ` · у ведущего ${courseName(remoteRoute)}` : "";
    setText(course, selfId && route ? `Ваша трасса: ${courseName(route)}${hint}` : "");
    follow.hidden = !hint;
  }

  function leaderRoute() { return selfId && !isLeader() ? players.get(leaderId)?.route || "" : ""; }

  follow.addEventListener("click", () => {
    const target = leaderRoute();
    if (!target || target === route) return;
    const changed = window.dispatchEvent(new CustomEvent("minus34-select-route", { detail: target, cancelable: true }));
    if (!changed) setText(activity, "Вернитесь на главный экран, чтобы сменить трассу");
    else if (route === target) setText(activity, "Трасса ведущего выбрана");
  });

  invite.addEventListener("click", async () => {
    const active = connection;
    if (!selfId || !active) return;
    const url = new URL(location.href);
    url.searchParams.set("mp", active.endpoint);
    url.searchParams.set("room", active.room);
    url.hash = route || url.hash;
    inviteLink.hidden = true;
    try {
      await navigator.clipboard.writeText(url.href);
      if (connection === active) setText(activity, "Приглашение скопировано");
    } catch {
      if (connection !== active) return;
      inviteLink.value = url.href;
      inviteLink.hidden = false;
      inviteLink.focus();
      inviteLink.select();
      setText(activity, "Скопируйте ссылку из выделенного поля");
    }
  });

  function stopSnow() {
    if (snowFrame !== null) cancelAnimationFrame(snowFrame);
    snowFrame = null;
    lastSnowFrame = 0;
    snow.hidden = true;
    particles = [];
  }

  function plumePower(now) {
    const leader = players.get(leaderId);
    const lead = leader?.state;
    if (!selfId || selfId === leaderId || !lead || !localState || !route || lead.route !== route || localState.route !== route) return 0;
    if (now - leader.receivedAt >= freshness || now - localAt >= freshness || document.hidden) return 0;
    const gap = lead.distance - localState.distance;
    return gap > 0.7 && gap < 70 ? lead.spray * Math.min(1, 0.35 + gap / 45) : 0;
  }

  function wakeSnow(now = performance.now()) {
    if (context && snowFrame === null && plumePower(now) > 0.06) snowFrame = requestAnimationFrame(drawSnow);
  }

  function drawSnow(now) {
    snowFrame = null;
    const power = plumePower(now);
    if (power <= 0.06) { stopSnow(); return; }
    const width = window.innerWidth, height = window.innerHeight, scale = Math.min(2, window.devicePixelRatio || 1);
    const pixelsWide = Math.round(width * scale), pixelsHigh = Math.round(height * scale);
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
      context.setTransform(scale, 0, 0, scale, 0, 0);
    }
    const gameView = document.querySelector("#stage canvas")?.getBoundingClientRect();
    const view = gameView?.width && gameView.height ? gameView : { left: 0, top: 0, width, height };
    const x = view.left + view.width * 0.1, y = view.top + view.height * 0.025;
    const w = view.width * 0.8, h = view.height * 0.7;
    const dt = lastSnowFrame ? clamp((now - lastSnowFrame) / 16.67, 0, 3) : 1;
    lastSnowFrame = now;
    const count = Math.floor(8 + power * 105);
    while (particles.length < count) particles.push({ u: Math.random(), v: Math.random(), size: 0.7 + Math.random() * 2, drift: (Math.random() - 0.5) * 0.0018 });
    particles.length = count;
    snow.hidden = false;
    context.clearRect(0, 0, width, height);
    context.save();
    context.beginPath();
    if (typeof context.roundRect === "function") context.roundRect(x, y, w, h, Math.min(w, h) * 0.06);
    else context.rect(x, y, w, h);
    context.clip();
    context.fillStyle = `rgba(239,248,255,${0.22 + power * 0.58})`;
    for (const flake of particles) {
      flake.u = (flake.u + flake.drift * dt + 1) % 1;
      flake.v += (0.003 + power * 0.008) * dt;
      if (flake.v > 1) { flake.v = 0; flake.u = Math.random(); }
      context.beginPath();
      context.ellipse(x + flake.u * w, y + flake.v * h, flake.size, flake.size * 1.7, 0, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
    snowFrame = requestAnimationFrame(drawSnow);
  }

  function setWindow(side) {
    const open = windows[side] = !windows[side];
    const button = byId(side === "left" ? "mpLeft" : "mpRight");
    button.setAttribute("aria-pressed", String(open));
    setText(button, `${side === "left" ? "Левое" : "Правое"} окно: ${open ? "открыто" : "закрыто"}`);
    window.dispatchEvent(new CustomEvent("minus34-window", { detail: { side, open } }));
    if (selfId) send({ type: "window", side, open });
  }

  byId("mpLeft").addEventListener("click", () => setWindow("left"));
  byId("mpRight").addEventListener("click", () => setWindow("right"));

  function clearPendingMusic() {
    clearTimeout(musicPending);
    musicPending = null;
  }

  function releaseAudio() {
    const current = media;
    media = null;
    if (!current) return;
    current.audio.pause();
    current.audio.removeAttribute("src");
    current.audio.load();
    URL.revokeObjectURL(current.objectUrl);
  }

  function resetMusic() {
    clearPendingMusic();
    releaseAudio();
    desiredMusic = null;
    audioFile.value = "";
    track.value = "";
    setText(musicStatus, "");
  }

  function positionAt(music, now = performance.now()) {
    if (!music) return 0;
    const elapsed = music.playing ? (music.elapsed + Math.max(0, now - music.receivedAt)) / 1_000 : 0;
    return clamp(music.position + elapsed, 0, 86_400);
  }

  function applyMusic(userGesture = false) {
    const current = media, music = desiredMusic;
    if (!current || !music) return;
    const { audio } = current;
    const expected = positionAt(music);
    if (audio.readyState >= 1 && Number.isFinite(audio.duration)) {
      const target = Math.min(expected, audio.duration);
      if (Math.abs(audio.currentTime - target) > (music.playing && !userGesture ? 1.2 : 0.05)) audio.currentTime = target;
    }
    if (!music.playing) {
      audio.pause();
      current.needsGesture = false;
      setText(musicStatus, "Трек на паузе");
      renderControls();
    } else if (audio.paused && !audio.ended && (userGesture || !current.needsGesture)) {
      current.needsGesture = false;
      renderControls();
      audio.play().catch((error) => {
        if (media !== current || !desiredMusic?.playing || error.name === "AbortError") return;
        if (error.name !== "NotAllowedError") {
          releaseAudio();
          setText(musicStatus, "Не удалось воспроизвести этот файл");
        } else {
          current.needsGesture = true;
          setText(musicStatus, "Нажмите «Запустить звук» для воспроизведения");
        }
        renderControls();
      });
    }
  }

  function updateMusic(message) {
    if (!validTrack(message.url) || !Number.isFinite(message.position)) return;
    clearPendingMusic();
    const url = message.url.split("?", 1)[0].replace(/^http:/i, "https:");
    if (url !== desiredMusic?.url) {
      releaseAudio();
      audioFile.value = "";
      track.value = url;
    }
    desiredMusic = {
      url, playing: message.playing === true, position: clamp(message.position, 0, 86_400), receivedAt: performance.now(),
      elapsed: clamp(Number.isFinite(message.elapsedMs) ? message.elapsedMs : Number.isFinite(message.sentAt) ? Date.now() - message.sentAt : 0, 0, 86_400_000),
    };
    renderControls();
    if (media) applyMusic();
    else if (!audioFile.files?.length) setText(musicStatus, "Трек выбран. Чтобы слушать, укажите свой аудиофайл.");
  }

  function commandMusic(url, playing, position) {
    if (!isLeader() || !send({ type: "music", url, playing, position })) {
      setText(musicStatus, "Команда не отправлена: проверьте соединение");
      return;
    }
    clearPendingMusic();
    musicPending = setTimeout(() => {
      musicPending = null;
      renderControls();
      setText(musicStatus, "Сервер не подтвердил команду");
    }, 5_000);
    renderControls();
  }

  load.addEventListener("click", () => {
    const url = track.value.trim();
    if (!validTrack(url)) { setText(musicStatus, "Укажите публичную ссылку на трек SoundCloud"); return; }
    commandMusic(url.split("?", 1)[0], false, 0);
  });

  play.addEventListener("click", () => {
    if (!desiredMusic || !isLeader()) return;
    commandMusic(desiredMusic.url, !desiredMusic.playing, positionAt(desiredMusic));
  });

  audioFile.addEventListener("change", () => {
    releaseAudio();
    setText(musicStatus, audioFile.files?.length ? "Файл выбран. Нажмите «Включить звук»." : "Укажите свой аудиофайл.");
    renderControls();
  });

  enable.addEventListener("click", () => {
    const file = audioFile.files?.[0];
    if (!desiredMusic || !selfId || !file) return;
    if (media && !media.needsGesture) {
      releaseAudio();
      setText(musicStatus, "Звук выключен у вас");
    } else {
      if (!media) {
        const audio = new Audio();
        const current = media = { audio, objectUrl: URL.createObjectURL(file), needsGesture: false };
        audio.preload = "metadata";
        audio.addEventListener("loadedmetadata", () => { if (media === current) applyMusic(); });
        audio.addEventListener("playing", () => { if (media === current) setText(musicStatus, "Воспроизводится ваш файл"); });
        audio.addEventListener("error", () => {
          if (media !== current) return;
          releaseAudio();
          setText(musicStatus, "Не удалось открыть этот аудиофайл");
          renderControls();
        });
        audio.addEventListener("ended", () => {
          if (media !== current) return;
          if (isLeader() && desiredMusic?.playing) send({ type: "music", url: desiredMusic.url, playing: false, position: 0 });
          else setText(musicStatus, "Трек закончился");
        });
        audio.src = current.objectUrl;
      }
      applyMusic(true);
    }
    renderControls();
  });

  function maintain() {
    const now = performance.now();
    renderPlayers(now);
    if (plumePower(now) <= 0.06) stopSnow();
    const audio = media?.audio, music = desiredMusic;
    if (now < nextMusicSync || musicPending !== null || !isLeader() || !music?.playing || !audio || audio.paused || audio.ended || audio.seeking || audio.readyState < 2) return;
    nextMusicSync = now + 5_000;
    send({ type: "music", url: music.url, playing: true, position: audio.currentTime });
  }

  function resetRoom() {
    selfId = leaderId = "";
    players.clear();
    clearInterval(maintenance);
    maintenance = null;
    nextMusicSync = 0;
    stopSnow();
    resetMusic();
    setText(activity, "");
    inviteLink.value = "";
    inviteLink.hidden = true;
    renderPlayers();
    renderControls();
  }

  function finish(active, text) {
    if (!active || connection !== active) return;
    connection = null;
    clearTimeout(active.timeout);
    if (active.socket.readyState < WebSocket.CLOSING) active.socket.close(1000);
    resetRoom();
    setText(status, text);
  }

  function readDriverState(state) {
    if (!state || ![state.distance, state.speed, state.spray].every(Number.isFinite)) return null;
    return { ...state, route: normalizeRoute(state.route), spray: clamp(state.spray, 0, 1) };
  }

  function handle(active, message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "joined") {
      if (typeof message.id !== "string" || typeof message.leaderId !== "string" || message.room !== active.room || !Array.isArray(message.players)) return;
      clearTimeout(active.timeout);
      selfId = message.id;
      leaderId = message.leaderId;
      players.clear();
      const now = performance.now();
      for (const driver of message.players) {
        if (driver && typeof driver.id === "string" && typeof driver.name === "string") {
          const state = readDriverState(driver.state);
          players.set(driver.id, {
            name: driver.name, route: normalizeRoute(driver.route) || state?.route, state,
            receivedAt: now - clamp(numberOrZero(driver.stateAgeMs), 0, freshness),
          });
        }
      }
      setText(status, `Комната ${active.room}`);
      renderControls();
      renderPlayers(now);
      if (maintenance === null) maintenance = setInterval(maintain, 500);
      if (route && route !== active.joinRoute) send({ type: "route", route });
      if (localState && now - localAt < freshness) send({ type: "state", state: localState });
      return;
    }
    if (message.type === "error") {
      const text = ({ "invalid-room": "Код комнаты: 3–16 латинских букв, цифр или дефисов", "room-full": "Комната заполнена", "leader-only": "Управлять треком может ведущий", "invalid-track": "Укажите публичную ссылку на трек SoundCloud" })[message.code] || String(message.message ?? "Ошибка сервера");
      if (!selfId) finish(active, text);
      else { clearPendingMusic(); renderControls(); setText(musicStatus, text); }
      return;
    }
    if (!selfId) return;
    if (message.type === "player" || message.type === "state" || message.type === "route") {
      if (typeof message.id !== "string" || typeof message.name !== "string" || message.id === selfId) return;
      const previous = players.get(message.id);
      const state = message.type === "state" ? readDriverState(message.state) : previous?.state;
      const route = normalizeRoute(message.route) || state?.route || previous?.route;
      players.set(message.id, {
        name: message.name, route, state: route === state?.route ? state : null,
        receivedAt: message.type === "state" ? performance.now() : previous?.receivedAt,
      });
      renderPlayers();
      wakeSnow();
    } else if (message.type === "leave") {
      players.delete(message.id);
      renderPlayers();
    } else if (message.type === "leader" && typeof message.id === "string") {
      leaderId = message.id;
      renderControls();
      renderPlayers();
      wakeSnow();
    } else if (message.type === "music") {
      updateMusic(message);
    } else if (message.type === "window" && (message.side === "left" || message.side === "right")) {
      const driver = players.get(message.id)?.name || message.name || "Игрок";
      setText(activity, `${driver}: ${message.side === "left" ? "левое" : "правое"} окно ${message.open ? "открыто" : "закрыто"}`);
    }
  }

  function connect() {
    let address;
    try {
      address = new URL(endpoint.value.trim());
      if (!["ws:", "wss:"].includes(address.protocol) || address.hash || address.username || address.password) throw new Error();
    } catch {
      setText(status, "Введите адрес WebSocket, например wss://имя-сервиса.onrender.com");
      return;
    }
    if (location.protocol === "https:" && address.protocol !== "wss:") {
      setText(status, "Для страницы по HTTPS укажите адрес wss://");
      return;
    }
    const code = room.value.trim().toUpperCase(), driverName = name.value.trim() || "Driver";
    if (!roomPattern.test(code)) {
      setText(status, "Код комнаты: 3–16 латинских букв, цифр или дефисов");
      room.focus();
      return;
    }
    if (connection?.endpoint === address.href && connection.room === code && connection.name === driverName && connection.socket.readyState < WebSocket.CLOSING) {
      if (selfId) setText(status, `Комната ${code}`);
      return;
    }
    let socket;
    try { socket = new WebSocket(address.href); } catch { setText(status, "Не удалось открыть соединение по этому адресу"); return; }
    const previous = connection;
    const active = connection = { socket, endpoint: address.href, room: code, name: driverName, joinRoute: "" };
    clearTimeout(previous?.timeout);
    if (previous?.socket.readyState < WebSocket.CLOSING) previous.socket.close(1000);
    resetRoom();
    room.value = code;
    setText(status, "Подключение к серверу… Первый запуск может занять до минуты.");
    active.timeout = setTimeout(() => finish(active, "Сервер не ответил. Проверьте адрес и попробуйте снова."), 65_000);
    socket.addEventListener("open", () => {
      active.joinRoute = route;
      send({ type: "join", room: code, name: active.name, route }, active);
    });
    socket.addEventListener("message", (event) => {
      if (connection !== active || typeof event.data !== "string") return;
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      handle(active, message);
    });
    socket.addEventListener("close", (event) => {
      const text = event.code === 1001 ? "Сервер отключился. Попробуйте подключиться снова." : "Соединение закрыто";
      finish(active, text);
    });
    socket.addEventListener("error", () => finish(active, "Сервер недоступен: проверьте адрес и состояние сервиса"));
  }

  join.addEventListener("click", connect);
  leave.addEventListener("click", () => finish(connection, "Вы вышли из комнаты"));
  window.addEventListener("pagehide", () => finish(connection, "Не подключено"));
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopSnow(); });

  window.addEventListener("minus34-route", (event) => {
    route = normalizeRoute(event.detail);
    localState = null;
    localAt = -Infinity;
    stopSnow();
    renderPlayers();
    if (selfId && route) send({ type: "route", route });
  });

  window.addEventListener("minus34-state", (event) => {
    const state = event.detail;
    if (!state) return;
    route = normalizeRoute(state.route) || normalizeRoute(location.hash) || route;
    const sprayL = clamp(numberOrZero(state.sprayL), 0, 1), sprayR = clamp(numberOrZero(state.sprayR), 0, 1);
    localState = { distance: numberOrZero(state.distance), speed: numberOrZero(state.speed), x: numberOrZero(state.x), s: numberOrZero(state.s), spray: Math.max(sprayL, sprayR), sprayL, sprayR, route };
    localAt = performance.now();
    if (!selfId) return;
    send({ type: "state", state: localState });
    renderPlayers(localAt);
    wakeSnow(localAt);
  });

  const params = new URLSearchParams(location.search);
  const invitedRoom = (params.get("room") || "").toUpperCase();
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  endpoint.value = params.get("mp") || (localHost || location.protocol === "file:" ? "ws://localhost:3000" : "wss://minus34-multiplayer.onrender.com");
  if (roomPattern.test(invitedRoom)) room.value = invitedRoom;
  renderControls();
})();
