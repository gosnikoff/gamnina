import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { WebSocket } from "ws";
import { createRelay } from "../server.js";

const rally = "#rally=a1b2c3d4";
// The relay treats this address as metadata. These tests do not request it.
const track = "https://soundcloud.com/minus34-test/placeholder";
const state = { distance: 42, speed: 17, x: 0, s: 42, spray: 0.8, route: rally };

async function start(t, options) {
  const relay = createRelay(options);
  t.after(() => relay.close());
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const url = `127.0.0.1:${relay.server.address().port}`;
  return {
    connect: (headers) => new WebSocket(`ws://${url}`, { headers }),
    health: async () => {
      const response = await fetch(`http://${url}/health`);
      assert.equal(response.status, 200);
      return response.json();
    },
    shutdown: relay.close,
  };
}

async function connect(t, relay, headers) {
  const ws = relay.connect(headers);
  t.after(() => ws.terminate());
  const mailbox = new EventEmitter();
  const messages = [];
  const closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
  ws.on("message", (body) => {
    messages.push(JSON.parse(body.toString()));
    mailbox.emit("message");
  });
  await once(ws, "open", { signal: AbortSignal.timeout(3_000) });

  async function next(type, accept = () => true) {
    const signal = AbortSignal.timeout(3_000);
    while (true) {
      const index = messages.findIndex((message) => message.type === type && accept(message));
      if (index >= 0) return messages.splice(index, 1)[0];
      await once(mailbox, "message", { signal });
    }
  }

  function send(type, fields = {}) { ws.send(JSON.stringify({ ...fields, type })); }

  return {
    send, next, closed,
    async join(room, name, route) {
      send("join", { room, name, route });
      return next("joined");
    },
    async close() {
      ws.close(1000);
      assert.equal(await closed, 1000);
    },
  };
}

test("relays room state, route and windows; hands over leadership and pauses the track", { timeout: 10_000 }, async (t) => {
  const relay = await start(t);
  assert.deepEqual(await relay.health(), { ok: true, rooms: 0 });
  const first = await connect(t, relay);
  const lead = await first.join(" winter ", "Ведущий", rally.toUpperCase());
  assert.equal(lead.room, "WINTER");
  assert.equal(lead.leaderId, lead.id);
  assert.equal(lead.players[0].route, rally);

  const second = await connect(t, relay);
  const follower = await second.join("WINTER", "Участник", "#sprint");
  assert.equal(follower.leaderId, lead.id);
  assert.equal((await first.next("player")).id, follower.id);
  assert.equal(follower.players.length, 2);

  first.send("state", { state });
  const drive = await second.next("state");
  assert.equal(drive.id, lead.id);
  assert.equal(drive.state.distance, 42);
  assert.equal(drive.state.route, rally);
  first.send("window", { side: "left", open: true });
  assert.deepEqual(await second.next("window"), { type: "window", id: lead.id, name: "Ведущий", side: "left", open: true });

  first.send("route", { route: "#sprint" });
  assert.equal((await second.next("route")).route, "#sprint");
  const late = await connect(t, relay);
  const snapshot = await late.join("WINTER", "Поздний гость", "#sprint");
  const driver = snapshot.players.find(({ id }) => id === lead.id);
  assert.equal(driver.route, "#sprint");
  assert.equal(driver.state, null);
  await late.close();

  second.send("music", { url: track, playing: true, position: 0 });
  assert.equal((await second.next("error")).code, "leader-only");
  first.send("music", { url: "https://example.invalid/track", playing: false, position: 0 });
  assert.equal((await first.next("error")).code, "invalid-track");
  first.send("music", { url: `${track}?ref=demo`, playing: true, position: 15 });
  const playing = await second.next("music");
  assert.equal(playing.url, track);
  assert.equal(playing.playing, true);
  assert.equal(playing.position, 15);
  assert.ok(playing.elapsedMs >= 0);

  await first.close();
  assert.equal((await second.next("leave", ({ id }) => id === lead.id)).id, lead.id);
  assert.equal((await second.next("leader")).id, follower.id);
  const paused = await second.next("music");
  assert.equal(paused.playing, false);
  assert.equal(paused.elapsedMs, 0);
  assert.ok(paused.position >= 15);
  await second.close();

  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await relay.health()).rooms === 0) return;
    await delay(10);
  }
  assert.fail("The empty room was not removed");
});

test("caps rooms at eight and preserves membership if a switch is rejected", { timeout: 10_000 }, async (t) => {
  const relay = await start(t);
  const anchor = await connect(t, relay);
  const primary = await anchor.join("FIRST", "Anchor", rally);
  const visitor = await connect(t, relay);
  const member = await visitor.join("FIRST", "Visitor", rally);
  visitor.send("state", { state });
  await anchor.next("state");
  anchor.send("music", { url: track, playing: false, position: 9 });
  assert.equal((await visitor.next("music")).position, 9);

  const full = [];
  for (let index = 0; index < 8; index++) {
    const occupant = await connect(t, relay);
    const reply = await occupant.join("SECOND", `Driver ${index + 1}`, "#sprint");
    assert.equal(reply.players.length, index + 1);
    full.push({ occupant, id: reply.id });
  }
  assert.deepEqual(await relay.health(), { ok: true, rooms: 2 });
  visitor.send("join", { room: "A" });
  assert.equal((await visitor.next("error")).code, "invalid-room");
  visitor.send("join", { room: "SECOND" });
  assert.equal((await visitor.next("error")).code, "room-full");
  visitor.send("window", { side: "right", open: true });
  assert.equal((await anchor.next("window")).id, member.id);

  const last = full.pop();
  await last.occupant.close();
  await full[0].occupant.next("leave", ({ id }) => id === last.id);
  const active = await visitor.join("SECOND", "Visitor", "#sprint");
  assert.equal(active.room, "SECOND");
  assert.equal(active.id, member.id);
  assert.equal(active.players.length, 8);
  assert.equal(active.leaderId, full[0].id);
  assert.ok(active.players.every(({ state }) => state === null));
  assert.equal((await anchor.next("leave")).id, member.id);

  const back = await visitor.join("FIRST", "Visitor", rally);
  assert.equal(back.leaderId, primary.id);
  assert.equal((await visitor.next("music")).position, 9);
});

test("reports snapshot age and drops stale telemetry while keeping the route", { timeout: 10_000 }, async (t) => {
  const relay = await start(t);
  const first = await connect(t, relay);
  const { id } = await first.join("SNOW", "Driver", rally);
  const second = await connect(t, relay);
  await second.join("SNOW");
  first.send("state", { state });
  await second.next("state");

  const newDriver = await connect(t, relay);
  const recent = (await newDriver.join("SNOW")).players.find((peer) => peer.id === id);
  assert.equal(recent.state.distance, state.distance);
  assert.ok(recent.stateAgeMs >= 0 && recent.stateAgeMs < 2_500);

  await delay(2_550 - recent.stateAgeMs);
  const stale = (await newDriver.join("SNOW")).players.find((peer) => peer.id === id);
  assert.equal(stale.state, null);
  assert.equal(stale.route, rally);
});

test("handles ordinary origin validation and clean relay shutdown", { timeout: 10_000 }, async (t) => {
  const origin = "https://game.example";
  const relay = await start(t, { allowedOrigins: [origin], heartbeatMs: 100 });
  const other = relay.connect({ Origin: "https://other.example" });
  const [error] = await once(other, "error", { signal: AbortSignal.timeout(3_000) });
  assert.match(error.message, /403/);

  const idle = await connect(t, relay, { Origin: origin });
  const player = await connect(t, relay, { Origin: origin });
  await player.join("ROUTE");
  await delay(220);
  const closed = relay.shutdown();
  assert.deepEqual(await Promise.all([idle.closed, player.closed]), [1001, 1001]);
  await closed;
});
