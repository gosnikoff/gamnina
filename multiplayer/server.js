import { createServer } from "node:http";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const roomCapacity = 8;
const maxPayload = 16_384;
const maxBufferedBytes = 65_536;
const stateLifetime = 2_500;
const roomCodePattern = /^[A-Z0-9-]{3,16}$/;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const numberOrZero = (value) => Number.isFinite(value) ? value : 0;
const readRoute = (route) => typeof route === "string" && /^#(?:sprint|rally=[a-f0-9]{8})$/i.test(route) ? route.toLowerCase() : "";

function rateLimit(perSecond, burst) {
  let tokens = burst;
  let previous = performance.now();
  return () => {
    const now = performance.now();
    tokens = Math.min(burst, tokens + (now - previous) * perSecond / 1_000);
    previous = now;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

function soundCloudUrl(value) {
  if (typeof value !== "string" || value.length > 1_024) return null;
  if (!/^https?:\/\/(?:www\.)?soundcloud\.com\/[\w-]+\/[\w-]+\/?(?:\?[^\s#]*)?$/i.test(value)) return null;
  return value.split("?", 1)[0].replace(/^http:/i, "https:");
}

function readState(state) {
  if (!state || ![state.distance, state.speed, state.x, state.s, state.spray].every(Number.isFinite)) return null;
  const route = readRoute(state.route);
  return {
    distance: clamp(state.distance, -1_000_000, 1_000_000),
    speed: clamp(state.speed, 0, 200),
    x: clamp(state.x, -100, 100),
    s: clamp(state.s, -1_000_000, 1_000_000),
    spray: clamp(state.spray, 0, 1),
    sprayL: clamp(numberOrZero(state.sprayL), 0, 1),
    sprayR: clamp(numberOrZero(state.sprayR), 0, 1),
    ...(route && { route }),
  };
}

export function createRelay({ maxClients = 256, heartbeatMs = 25_000, joinTimeoutMs = 20_000, allowedOrigins = [] } = {}) {
  const rooms = new Map();
  const peers = new Set();
  const origins = new Set(allowedOrigins);
  const admit = rateLimit(32, 64);
  const server = createServer((request, response) => {
    if ((request.method === "GET" || request.method === "HEAD") && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ ok: true, rooms: rooms.size }));
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  });
  const webSockets = new WebSocketServer({ noServer: true, maxPayload, perMessageDeflate: false });

  function send(peer, message) {
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    if (peer.ws.bufferedAmount > maxBufferedBytes) {
      if (message.type !== "state") peer.ws.terminate();
      return;
    }
    const outgoing = message.type === "music"
      ? { ...message, elapsedMs: message.playing ? Math.max(0, Date.now() - message.sentAt) : 0 }
      : message;
    peer.ws.send(JSON.stringify(outgoing), (error) => { if (error) peer.ws.terminate(); });
  }

  function broadcast(room, message, except = null) {
    for (const peer of room.peers.values()) if (peer !== except) send(peer, message);
  }

  function leave(peer) {
    const room = peer.room;
    if (!room) return;
    peer.room = null;
    peer.lastState = null;
    peer.route = "";
    room.peers.delete(peer.id);
    if (!room.peers.size) {
      rooms.delete(room.code);
      return;
    }
    broadcast(room, { type: "leave", id: peer.id });
    if (room.leaderId !== peer.id) return;
    room.leaderId = room.peers.keys().next().value;
    broadcast(room, { type: "leader", id: room.leaderId });
    if (room.music?.playing) {
      const now = Date.now();
      const position = clamp(room.music.position + Math.max(0, now - room.music.sentAt) / 1_000, 0, 86_400);
      room.music = { ...room.music, playing: false, position, sentAt: now };
      broadcast(room, room.music);
    }
  }

  function join(peer, message) {
    const code = typeof message.room === "string" ? message.room.trim().toUpperCase() : "";
    if (!roomCodePattern.test(code)) {
      send(peer, { type: "error", code: "invalid-room", message: "Room code must be 3–16 letters, digits or hyphens" });
      return;
    }
    const room = rooms.get(code) ?? { code, peers: new Map(), leaderId: "", music: null };
    if (peer.room !== room && room.peers.size >= roomCapacity) {
      send(peer, { type: "error", code: "room-full", message: "Room is full" });
      return;
    }
    if (peer.room !== room) leave(peer);
    peer.name = (typeof message.name === "string" ? message.name.trim().slice(0, 20) : "") || "Driver";
    const route = readRoute(message.route);
    if (route && route !== peer.route) {
      peer.route = route;
      peer.lastState = null;
    }
    peer.room = room;
    room.peers.set(peer.id, peer);
    rooms.set(code, room);
    if (!room.leaderId) room.leaderId = peer.id;
    clearTimeout(peer.joinTimer);
    const now = performance.now();
    send(peer, {
      type: "joined", id: peer.id, room: code, leaderId: room.leaderId,
      players: [...room.peers.values()].map((player) => {
        const stateAgeMs = now - player.stateAt;
        const state = stateAgeMs < stateLifetime ? player.lastState : null;
        return { id: player.id, name: player.name, route: player.route, state, ...(state && { stateAgeMs }) };
      }),
    });
    broadcast(room, { type: "player", id: peer.id, name: peer.name, route: peer.route }, peer);
    if (room.music) send(peer, room.music);
  }

  function handle(peer, message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    if (message.type === "join") return join(peer, message);
    const room = peer.room;
    if (!room) return;

    if (message.type === "route") {
      const route = readRoute(message.route);
      if (!route || route === peer.route) return;
      peer.route = route;
      peer.lastState = null;
      broadcast(room, { type: "route", id: peer.id, name: peer.name, route }, peer);
    } else if (message.type === "state") {
      const state = readState(message.state);
      if (!state) return;
      if (state.route) peer.route = state.route;
      else if (peer.route) state.route = peer.route;
      peer.lastState = state;
      peer.stateAt = performance.now();
      broadcast(room, { type: "state", id: peer.id, name: peer.name, state }, peer);
    } else if (message.type === "music") {
      if (peer.id !== room.leaderId) {
        send(peer, { type: "error", code: "leader-only", message: "Only the room leader can control music" });
        return;
      }
      const url = soundCloudUrl(message.url);
      if (!url) {
        send(peer, { type: "error", code: "invalid-track", message: "Enter a public SoundCloud track URL" });
        return;
      }
      room.music = {
        type: "music", id: peer.id, name: peer.name, url,
        playing: message.playing === true, position: clamp(numberOrZero(message.position), 0, 86_400), sentAt: Date.now(),
      };
      broadcast(room, room.music);
    } else if (message.type === "window" && (message.side === "left" || message.side === "right")) {
      broadcast(room, { type: "window", id: peer.id, name: peer.name, side: message.side, open: message.open === true }, peer);
    }
  }

  webSockets.on("connection", (ws) => {
    const peer = { id: randomUUID(), ws, room: null, name: "Driver", route: "", lastState: null, stateAt: -Infinity, alive: true };
    peers.add(peer);
    peer.joinTimer = setTimeout(() => ws.close(1008, "Join timeout"), joinTimeoutMs);
    peer.joinTimer.unref();
    const allowMessage = rateLimit(20, 48);
    ws.on("pong", () => { peer.alive = true; });
    ws.on("error", () => { if (ws.readyState === WebSocket.OPEN) ws.terminate(); });
    ws.on("close", () => {
      clearTimeout(peer.joinTimer);
      peers.delete(peer);
      leave(peer);
    });
    ws.on("message", (buffer, binary) => {
      if (!allowMessage()) return ws.close(1008, "Too many messages");
      if (binary) return ws.close(1003, "Text messages required");
      let message;
      try { message = JSON.parse(buffer.toString()); } catch { return; }
      handle(peer, message);
    });
  });

  let closing = false;
  server.on("upgrade", (request, socket, head) => {
    function reject(status) {
      socket.on("error", () => socket.destroy());
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
    if (origins.size && !origins.has(request.headers.origin)) return reject("403 Forbidden");
    if (closing || peers.size >= maxClients || !admit()) return reject("503 Service Unavailable");
    webSockets.handleUpgrade(request, socket, head, (ws) => webSockets.emit("connection", ws));
  });

  const heartbeat = setInterval(() => {
    for (const peer of peers) {
      if (!peer.alive) { peer.ws.terminate(); continue; }
      if (peer.ws.readyState !== WebSocket.OPEN) continue;
      peer.alive = false;
      peer.ws.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  let stopping;
  function close() {
    if (stopping) return stopping;
    closing = true;
    clearInterval(heartbeat);
    stopping = new Promise((done) => {
      const force = setTimeout(() => {
        for (const peer of peers) peer.ws.terminate();
        server.closeAllConnections();
      }, 3_000);
      force.unref();
      Promise.all([
        new Promise((finish) => server.close(() => finish())),
        new Promise((finish) => webSockets.close(() => finish())),
      ]).then(() => { clearTimeout(force); done(); });
      for (const peer of peers) peer.ws.close(1001, "Server is restarting");
    });
    return stopping;
  }
  return { server, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean);
  const relay = createRelay({ allowedOrigins });
  relay.server.listen(Number(process.env.PORT || 3000), "0.0.0.0", () => {
    console.log(`minus34 multiplayer ready on port ${relay.server.address().port}`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void relay.close(); });
}
