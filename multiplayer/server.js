import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const rooms = new Map();
const maxMessageBytes = 16_384;

const server = createServer((request, response) => {
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" });
  response.end("Not found");
});

function encodeFrame(value) {
  const payload = Buffer.from(value);
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65_536) {
    const header = Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function send(peer, message) {
  if (!peer.closed && !peer.socket.destroyed) peer.socket.write(encodeFrame(JSON.stringify(message)));
}

function broadcast(room, message, exceptId = "") {
  for (const [id, peer] of room.peers) if (id !== exceptId) send(peer, message);
}

function setLeader(room) {
  room.leaderId = room.peers.keys().next().value || "";
  broadcast(room, { type: "leader", id: room.leaderId });
}

function leave(peer) {
  if (!peer.room) return;
  const room = rooms.get(peer.room);
  if (!room) {
    peer.room = "";
    return;
  }
  const wasLeader = room.leaderId === peer.id;
  room.peers.delete(peer.id);
  peer.room = "";
  broadcast(room, { type: "leave", id: peer.id });
  if (!room.peers.size) {
    rooms.delete(room.code);
    return;
  }
  if (wasLeader) setLeader(room);
}

function soundCloudUrl(value) {
  return /^https?:\/\/(?:www\.)?soundcloud\.com\/[\w-]+\/[\w-]+\/?(?:\?.*)?$/i.test(value);
}

function handle(peer, message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return;
  if (message.type === "join") {
    const code = String(message.room || "").trim().toUpperCase();
    const name = String(message.name || "Driver").trim().slice(0, 20) || "Driver";
    if (!/^[A-Z0-9-]{3,16}$/.test(code)) {
      send(peer, { type: "error", message: "Room code must be 3-16 letters or numbers" });
      return;
    }
    leave(peer);
    const room = rooms.get(code) || { code, peers: new Map(), leaderId: "", music: null };
    if (room.peers.size >= 8) {
      send(peer, { type: "error", message: "Room is full" });
      return;
    }
    peer.room = code;
    peer.name = name;
    room.peers.set(peer.id, peer);
    rooms.set(code, room);
    if (!room.leaderId) room.leaderId = peer.id;
    send(peer, {
      type: "joined",
      id: peer.id,
      room: code,
      leaderId: room.leaderId,
      players: [...room.peers.values()].map((player) => ({
        id: player.id,
        name: player.name,
        state: player.lastState || null,
      })),
    });
    broadcast(room, { type: "player", id: peer.id, name: peer.name }, peer.id);
    broadcast(room, { type: "leader", id: room.leaderId });
    if (room.music) send(peer, room.music);
    return;
  }
  if (!peer.room) return;
  const room = rooms.get(peer.room);
  if (!room || !room.peers.has(peer.id)) return;

  if (message.type === "state") {
    const state = message.state;
    if (!state || ![state.distance, state.speed, state.x, state.s, state.spray].every(Number.isFinite)) return;
    peer.lastState = {
      distance: Math.max(-1_000_000, Math.min(1_000_000, state.distance)),
      speed: Math.max(0, Math.min(200, state.speed)),
      x: Math.max(-100, Math.min(100, state.x)),
      s: Math.max(-1_000_000, Math.min(1_000_000, state.s)),
      spray: Math.max(0, Math.min(1, state.spray)),
      sprayL: Math.max(0, Math.min(1, Number(state.sprayL) || 0)),
      sprayR: Math.max(0, Math.min(1, Number(state.sprayR) || 0)),
    };
    broadcast(room, { type: "state", id: peer.id, name: peer.name, state: peer.lastState }, peer.id);
    return;
  }

  if (message.type === "music") {
    if (peer.id !== room.leaderId) {
      send(peer, { type: "error", message: "Only the room leader can control music" });
      return;
    }
    const url = String(message.url || "");
    if (!soundCloudUrl(url)) {
      send(peer, { type: "error", message: "Enter a public SoundCloud track URL" });
      return;
    }
    room.music = {
      type: "music",
      id: peer.id,
      name: peer.name,
      url,
      playing: Boolean(message.playing),
      position: Math.max(0, Math.min(86_400, Number(message.position) || 0)),
      sentAt: Date.now(),
    };
    broadcast(room, room.music);
    return;
  }

  if (message.type === "window") {
    if (message.side !== "left" && message.side !== "right") return;
    broadcast(room, {
      type: "window",
      id: peer.id,
      name: peer.name,
      side: message.side,
      open: Boolean(message.open),
    }, peer.id);
  }
}

server.on("upgrade", (request, socket) => {
  const key = request.headers["sec-websocket-key"];
  if (!key || request.headers.upgrade?.toLowerCase() !== "websocket") {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const peer = {
    id: randomUUID(),
    socket,
    room: "",
    name: "Driver",
    lastState: null,
    closed: false,
    buffer: Buffer.alloc(0),
  };

  socket.on("data", (chunk) => {
    peer.buffer = Buffer.concat([peer.buffer, chunk]);
    while (peer.buffer.length >= 2) {
      const buffer = peer.buffer;
      const opcode = buffer[0] & 0x0f;
      const masked = Boolean(buffer[1] & 0x80);
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const largeLength = buffer.readBigUInt64BE(2);
        if (largeLength > BigInt(maxMessageBytes)) return socket.destroy();
        length = Number(largeLength);
        offset = 10;
      }
      if (length > maxMessageBytes) return socket.destroy();
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked) {
        const mask = buffer.subarray(offset - 4, offset);
        for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
      }
      peer.buffer = buffer.subarray(offset + length);
      if (opcode === 8) {
        socket.end();
        return;
      }
      if (opcode === 9) {
        const header = Buffer.from([0x8a, payload.length]);
        socket.write(Buffer.concat([header, payload]));
        continue;
      }
      if (opcode !== 1) continue;
      try {
        handle(peer, JSON.parse(payload.toString("utf8")));
      } catch {
        continue;
      }
    }
  });
  socket.on("close", () => {
    peer.closed = true;
    leave(peer);
  });
  socket.on("error", () => {
    peer.closed = true;
    leave(peer);
  });
});

server.listen(Number(process.env.PORT || 3000), "0.0.0.0", () => {
  console.log("minus34 multiplayer ready");
});