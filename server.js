#!/usr/bin/env node
/* ============================================================
   LAST ZONE — online multiplayer server
   Zero dependencies: pure Node.js (http + crypto) WebSocket
   implementation, so the same package runs anywhere Node 18+
   runs — the owner's computer (PRIMARY) and Rolo's computer
   (BACKUP). The game client health-checks both, connects to
   the primary first and fails over to the backup automatically.

   Run primary:  ROLE=primary PORT=8787 node server.js
   Run backup:   ROLE=backup  PORT=8788 node server.js
   Health:       GET /health  -> {ok,role,rooms,players,...}
   ============================================================ */
"use strict";
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const PORT = parseInt(process.env.PORT || "8787", 10);
const HOST = process.env.HOST || "0.0.0.0";
const ROLE = (process.env.ROLE || "primary").toLowerCase();
const DATA_FILE = process.env.DATA_FILE ||
  path.join(__dirname, "data-" + ROLE + ".json");
const MAX_ROOM = 16;
const GRACE_MS = 30000; /* reconnect window after a drop */
const VERSION = "1.0.0";

/* ---------- persistent registry: names, friends, requests ---------- */
let store = { players: {}, friends: {}, requests: {}, aliases: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  if (raw && typeof raw === "object") store = Object.assign(store, raw);
  ["players", "friends", "requests", "aliases"].forEach((k) => {
    if (!store[k] || typeof store[k] !== "object" || Array.isArray(store[k]))
      store[k] = {};
  });
} catch (e) { /* first run */ }
let saveTimer = null;
function saveStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(store));
      fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
    } catch (e) { console.error("save failed", e.message); }
  }, 400);
}

/* ---------- live state ---------- */
const clients = new Map(); /* playerId -> conn (online only) */
const rooms = new Map();   /* code -> room */
const startedAt = Date.now();

function now() { return Date.now(); }
function cleanName(n) {
  return String(n || "PLAYER").replace(/[^\w \-]/g, "").slice(0, 16) || "PLAYER";
}
/* Friend ID === numeric UID. cleanUid is the only identity a
   client may connect as. cleanId additionally resolves a legacy
   LZ-XXXXXX id through the alias table (created only after a
   token-checked migration) so old saved friend lists keep working
   until everyone has connected once with their UID. */
function cleanUid(id) {
  id = String(id || "").replace(/[\s-]/g, "");
  return /^[0-9]{9,15}$/.test(id) ? id : null;
}
function cleanLegacyId(id) {
  id = String(id || "").toUpperCase().replace(/[^A-Z0-9\-]/g, "").slice(0, 24);
  return id.length >= 4 && !cleanUid(id) ? id : null;
}
function cleanId(id) {
  const uid = cleanUid(id);
  if (uid) return uid;
  const legacy = cleanLegacyId(id);
  if (!legacy) return null;
  return store.aliases[legacy] || legacy;
}
/* Move a legacy LZ- identity onto its numeric UID: friends,
   requests and every reference in other players' lists. Caller
   must already have verified the private token matches BOTH the
   legacy record and any existing UID record. */
function migrateLegacyId(legacyId, uid) {
  if (!legacyId || legacyId === uid || !store.players[legacyId]) return;
  const remap = (arr, self) => [...new Set((arr || []).map(
    (x) => (x === legacyId ? uid : x)))]
    .filter((x) => x !== self);
  for (const k of Object.keys(store.friends))
    store.friends[k] = remap(store.friends[k], k);
  for (const k of Object.keys(store.requests))
    store.requests[k] = remap(store.requests[k], k);
  store.friends[uid] = remap(
    [...(store.friends[uid] || []), ...(store.friends[legacyId] || [])], uid);
  store.requests[uid] = remap(
    [...(store.requests[uid] || []), ...(store.requests[legacyId] || [])], uid);
  delete store.friends[legacyId];
  delete store.requests[legacyId];
  delete store.players[legacyId];
  store.aliases[legacyId] = uid;
}
function roomCode() {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code;
  do {
    code = "";
    for (let i = 0; i < 6; i++) code += chars[(Math.random() * chars.length) | 0];
  } while (rooms.has(code));
  return code;
}
function send(conn, obj) {
  if (conn && conn.open) conn.sendText(JSON.stringify(obj));
}
function friendList(playerId) {
  const ids = store.friends[playerId] || [];
  return ids.map((id) => {
    const c = clients.get(id);
    return {
      id, name: (store.players[id] || {}).name || id,
      online: !!c, room: c && c.room ? c.room.code : null,
      inMatch: !!(c && c.room && c.room.started)
    };
  });
}
function pushFriends(playerId) {
  const c = clients.get(playerId);
  if (c) send(c, {
    t: "friend_update", friends: friendList(playerId),
    requests: (store.requests[playerId] || []).map((id) => ({
      id, name: (store.players[id] || {}).name || id,
      online: clients.has(id)
    }))
  });
}
function notifyFriendsOf(playerId) {
  (store.friends[playerId] || []).forEach(pushFriends);
}
function roomView(room) {
  return {
    t: "room_state", code: room.code, hostId: room.hostId,
    map: room.map, started: room.started,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, ready: p.ready, alive: p.alive,
      hp: Math.round(p.hp), host: p.id === room.hostId,
      online: clients.has(p.id), kills: p.kills
    }))
  };
}
function broadcastRoom(room, obj, exceptId) {
  room.players.forEach((p) => {
    if (p.id !== exceptId) send(clients.get(p.id), obj);
  });
}
function aliveCount(room) {
  let n = 0;
  room.players.forEach((p) => { if (p.alive) n++; });
  return n;
}
function checkWinner(room) {
  if (!room.started || room.winnerSent || room.startedWith < 2) return;
  const alive = [...room.players.values()].filter((p) => p.alive);
  if (alive.length === 1) {
    room.winnerSent = true;
    broadcastRoom(room, {
      t: "winner", id: alive[0].id, name: alive[0].name,
      kills: alive[0].kills
    });
    console.log(`[${ROLE}] room ${room.code} winner ${alive[0].name}`);
  } else if (alive.length === 0) {
    room.winnerSent = true;
    broadcastRoom(room, { t: "winner", id: null, name: null, kills: 0 });
  }
}
function killPlayer(room, victim, killer, cause, weapon) {
  if (!victim.alive) return;
  victim.alive = false; victim.hp = 0;
  const alive = aliveCount(room);
  if (killer && killer.id !== victim.id) killer.kills++;
  broadcastRoom(room, {
    t: "player_died", id: victim.id, name: victim.name,
    killerId: killer ? killer.id : null,
    killerName: killer ? killer.name : (cause || "ZONE"),
    cause: cause || "shot", weapon: weapon || "",
    alive, placement: alive + 1
  });
  broadcastRoom(room, roomView(room));
  checkWinner(room);
}
function leaveRoom(conn, silent) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  const p = room.players.get(conn.playerId);
  if (p) {
    if (room.started && p.alive && !silent) {
      /* leaving mid-match counts as a death */
      killPlayer(room, p, null, "LEFT");
    }
    room.players.delete(conn.playerId);
  }
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  if (room.hostId === conn.playerId) {
    room.hostId = room.players.keys().next().value;
    broadcastRoom(room, {
      t: "host_changed", hostId: room.hostId,
      hostName: room.players.get(room.hostId).name
    });
  }
  broadcastRoom(room, roomView(room));
  checkWinner(room);
}
function joinRoom(conn, room) {
  if (conn.room && conn.room !== room) leaveRoom(conn, true);
  conn.room = room;
  let p = room.players.get(conn.playerId);
  if (!p) {
    p = {
      id: conn.playerId, name: conn.name, ready: false,
      alive: !room.started, hp: 100, kills: 0,
      x: 0, y: 0, z: 0, lastHitBy: null, graceTimer: null
    };
    room.players.set(conn.playerId, p);
  }
  p.name = conn.name;
  if (p.graceTimer) { clearTimeout(p.graceTimer); p.graceTimer = null; }
  broadcastRoom(room, roomView(room));
  return p;
}

/* ---------- message handling ---------- */
function rateOk(conn, key, perSec) {
  const t = now();
  conn.rate = conn.rate || {};
  const arr = (conn.rate[key] = (conn.rate[key] || []).filter(
    (x) => t - x < 1000));
  if (arr.length >= perSec) return false;
  arr.push(t);
  return true;
}
function num(v, lo, hi) {
  v = Number(v);
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0;
}
function handle(conn, m) {
  if (!m || typeof m.t !== "string") return;
  if (m.t === "hello") {
    /* Identity is the numeric UID, which is also the Friend ID. */
    const id = cleanUid(m.playerId);
    if (!id) {
      send(conn, {
        t: "error", code: "auth",
        msg: "AUTH FAILED: Friend ID must be your numeric UID"
      });
      conn.close();
      return;
    }
    /* UID/Friend ID is public; a private token proves ownership.
       First connect claims the UID, later connects must match —
       knowing someone's UID alone cannot impersonate them. */
    const token = String(m.token || "");
    const tokenHash = token.length >= 24
      ? crypto.createHash("sha256").update(token).digest("hex") : null;
    if (!tokenHash) {
      send(conn, {
        t: "error", code: "auth",
        msg: "AUTH FAILED: private token required"
      });
      conn.close();
      return;
    }
    const known = store.players[id];
    if (known && known.tokenHash && known.tokenHash !== tokenHash) {
      send(conn, {
        t: "error", code: "auth",
        msg: "AUTH FAILED: this UID belongs to another device"
      });
      conn.close();
      return;
    }
    /* Saved-data migration: an old LZ- id may be folded into the
       UID only when the same private token owns that record. */
    const legacyId = cleanLegacyId(m.legacyId);
    const legacyKnown = legacyId ? store.players[legacyId] : null;
    if (legacyKnown && legacyKnown.tokenHash &&
        legacyKnown.tokenHash !== tokenHash) {
      send(conn, {
        t: "error", code: "auth",
        msg: "AUTH FAILED: legacy ID belongs to another device"
      });
      conn.close();
      return;
    }
    if (legacyKnown) migrateLegacyId(legacyId, id);
    /* same player reconnecting: replace the stale socket */
    const old = clients.get(id);
    if (old && old !== conn) { old.replaced = true; old.close(); }
    conn.playerId = id;
    conn.name = cleanName(m.name);
    clients.set(id, conn);
    store.players[id] = {
      name: conn.name, seen: now(),
      tokenHash: (known && known.tokenHash) || tokenHash
    };
    saveStore();
    send(conn, {
      t: "welcome", playerId: id, name: conn.name, role: ROLE,
      version: VERSION, serverTime: now(),
      friends: friendList(id),
      requests: (store.requests[id] || []).map((fid) => ({
        id: fid, name: (store.players[fid] || {}).name || fid,
        online: clients.has(fid)
      }))
    });
    notifyFriendsOf(id);
    /* failover / reconnect: recreate or rejoin the room we were in */
    if (m.rejoin && m.rejoin.code) {
      const code = String(m.rejoin.code).toUpperCase().slice(0, 6);
      let room = rooms.get(code);
      if (!room) {
        room = {
          code, hostId: id, map: String(m.rejoin.map || "last").slice(0, 20),
          started: !!m.rejoin.matchStarted, winnerSent: false,
          startedWith: Math.max(2, m.rejoin.players || 2),
          players: new Map(), seed: (Math.random() * 1e9) | 0
        };
        rooms.set(code, room);
        console.log(`[${ROLE}] room ${code} recreated by rejoin (${conn.name})`);
      }
      const p = joinRoom(conn, room);
      if (room.started) {
        p.alive = m.rejoin.alive !== false;
        p.hp = num(m.rejoin.hp != null ? m.rejoin.hp : 100, 0, 100);
        if (!p.alive) p.hp = 0;
        send(conn, {
          t: "match_resumed", code, map: room.map, hostId: room.hostId
        });
        broadcastRoom(room, roomView(room));
      }
    }
    return;
  }
  if (!conn.playerId) { send(conn, { t: "error", msg: "hello first" }); return; }
  const room = conn.room;
  const me = room ? room.players.get(conn.playerId) : null;

  switch (m.t) {
    case "ping":
      send(conn, { t: "pong", at: m.at, serverTime: now() });
      break;

    case "create_room": {
      if (room) leaveRoom(conn, true);
      const r = {
        code: roomCode(), hostId: conn.playerId,
        map: String(m.map || "last").slice(0, 20),
        started: false, winnerSent: false, startedWith: 0,
        players: new Map(), seed: (Math.random() * 1e9) | 0
      };
      rooms.set(r.code, r);
      joinRoom(conn, r);
      console.log(`[${ROLE}] room ${r.code} created by ${conn.name}`);
      break;
    }
    case "join_room": {
      const code = String(m.code || "").toUpperCase().trim();
      const r = rooms.get(code);
      if (!r) { send(conn, { t: "error", msg: "Room " + code + " not found on " + ROLE + " server" }); break; }
      if (r.started && !r.players.has(conn.playerId)) {
        send(conn, { t: "error", msg: "Match already started in " + code }); break;
      }
      if (r.players.size >= MAX_ROOM && !r.players.has(conn.playerId)) {
        send(conn, { t: "error", msg: "Room is full (" + MAX_ROOM + ")" }); break;
      }
      joinRoom(conn, r);
      break;
    }
    case "leave_room":
      leaveRoom(conn, false);
      send(conn, { t: "left_room" });
      notifyFriendsOf(conn.playerId);
      break;
    case "ready":
      if (me) { me.ready = !!m.ready; broadcastRoom(room, roomView(room)); }
      break;
    case "set_map":
      if (room && room.hostId === conn.playerId && !room.started) {
        room.map = String(m.map || "last").slice(0, 20);
        broadcastRoom(room, roomView(room));
      }
      break;
    case "start_match": {
      if (!room || room.hostId !== conn.playerId) {
        send(conn, { t: "error", msg: "Only the host can start" }); break;
      }
      if (room.started && !room.winnerSent) break;
      room.map = String(m.map || room.map).slice(0, 20);
      room.started = true; room.winnerSent = false;
      room.seed = (Math.random() * 1e9) | 0;
      const list = [...room.players.values()];
      room.startedWith = list.length;
      list.forEach((p) => { p.alive = true; p.hp = 100; p.kills = 0; p.lastHitBy = null; });
      broadcastRoom(room, {
        t: "match_start", code: room.code, map: room.map,
        seed: room.seed, hostId: room.hostId,
        players: list.map((p, i) => ({ id: p.id, name: p.name, spawn: i }))
      });
      broadcastRoom(room, roomView(room));
      notifyFriendsOf(conn.playerId);
      console.log(`[${ROLE}] room ${room.code} match started, ${list.length} players, map ${room.map}`);
      break;
    }
    case "state": {
      if (!room || !me || !rateOk(conn, "state", 30)) break;
      me.x = num(m.x, -4000, 4000); me.y = num(m.y, -50, 600);
      me.z = num(m.z, -4000, 4000);
      if (typeof m.hp === "number") me.hp = num(m.hp, 0, 100);
      broadcastRoom(room, {
        t: "peer_state", id: conn.playerId,
        x: me.x, y: me.y, z: me.z,
        yaw: num(m.yaw, -10, 10), pitch: num(m.pitch, -2, 2),
        hp: Math.round(me.hp), weapon: String(m.weapon || "").slice(0, 20),
        stance: String(m.stance || "stand").slice(0, 10),
        alive: me.alive, veh: !!m.veh, swim: !!m.swim
      }, conn.playerId);
      break;
    }
    case "shoot": {
      if (!room || !me || !me.alive || !rateOk(conn, "shoot", 25)) break;
      broadcastRoom(room, {
        t: "peer_shoot", id: conn.playerId,
        x: num(m.x, -4000, 4000), y: num(m.y, -50, 600), z: num(m.z, -4000, 4000),
        dx: num(m.dx, -1, 1), dy: num(m.dy, -1, 1), dz: num(m.dz, -1, 1),
        weapon: String(m.weapon || "").slice(0, 20)
      }, conn.playerId);
      break;
    }
    case "hit": {
      if (!room || !me || !me.alive || !rateOk(conn, "hit", 25)) break;
      const target = room.players.get(String(m.targetId || ""));
      if (!target || !target.alive || target.id === conn.playerId) break;
      const dist = Math.hypot(me.x - target.x, me.z - target.z);
      if (dist > 500) break; /* impossible shot */
      const dmg = num(m.dmg, 1, 130);
      target.lastHitBy = conn.playerId;
      send(clients.get(target.id), {
        t: "hit", fromId: conn.playerId, fromName: conn.name,
        dmg, head: !!m.head, weapon: String(m.weapon || "").slice(0, 20),
        x: me.x, z: me.z
      });
      send(conn, { t: "hit_ack", targetId: target.id, dmg });
      break;
    }
    case "died": {
      if (!room || !me || !me.alive) break;
      const killer = me.lastHitBy ? room.players.get(me.lastHitBy) : null;
      killPlayer(room, me, killer,
        String(m.cause || "shot").slice(0, 16),
        String(m.weapon || "").slice(0, 20));
      break;
    }
    case "zone": {
      if (!room || room.hostId !== conn.playerId || !rateOk(conn, "zone", 4)) break;
      const z = m.zone || {};
      broadcastRoom(room, {
        t: "zone", zone: {
          x: num(z.x, -4000, 4000), z: num(z.z, -4000, 4000),
          r: num(z.r, 0, 4000), tx: num(z.tx, -4000, 4000),
          tz: num(z.tz, -4000, 4000), tr: num(z.tr, 0, 4000),
          phase: num(z.phase, 0, 30), mode: String(z.mode || "wait").slice(0, 10),
          t: num(z.t, 0, 600), dps: num(z.dps, 0, 50)
        }
      }, conn.playerId);
      break;
    }
    case "emote":
      if (room && rateOk(conn, "emote", 3))
        broadcastRoom(room, {
          t: "peer_emote", id: conn.playerId,
          emote: String(m.emote || "").slice(0, 24)
        }, conn.playerId);
      break;
    case "chat": {
      if (!room || !rateOk(conn, "chat", 3)) break;
      const text = String(m.text || "").slice(0, 140).trim();
      if (text) broadcastRoom(room, {
        t: "chat", id: conn.playerId, name: conn.name, text
      });
      break;
    }
    /* ----- friends ----- */
    case "friend_add": {
      const fid = cleanId(m.friendId);
      if (!fid || fid === conn.playerId) {
        send(conn, { t: "error", msg: "Enter a valid friend UID" }); break;
      }
      if (!store.players[fid]) {
        send(conn, { t: "error", msg: "No player " + fid + " on " + ROLE + " server yet — they must connect once first" });
        break;
      }
      store.friends[conn.playerId] = store.friends[conn.playerId] || [];
      if (store.friends[conn.playerId].includes(fid)) {
        send(conn, { t: "error", msg: "Already friends" }); break;
      }
      /* reciprocal pending request = instant mutual accept */
      const theirs = store.requests[conn.playerId] || [];
      if (theirs.includes(fid)) {
        store.requests[conn.playerId] = theirs.filter((x) => x !== fid);
        store.friends[fid] = store.friends[fid] || [];
        store.friends[conn.playerId].push(fid);
        store.friends[fid].push(conn.playerId);
        saveStore(); pushFriends(conn.playerId); pushFriends(fid);
        send(conn, { t: "notice", msg: "You and " + store.players[fid].name + " are now friends" });
        break;
      }
      store.requests[fid] = store.requests[fid] || [];
      if (!store.requests[fid].includes(conn.playerId))
        store.requests[fid].push(conn.playerId);
      saveStore();
      pushFriends(fid);
      send(clients.get(fid), {
        t: "friend_request", id: conn.playerId, name: conn.name
      });
      send(conn, { t: "notice", msg: "Friend request sent to " + store.players[fid].name });
      break;
    }
    case "friend_accept": {
      const fid = cleanId(m.fromId);
      const mine = store.requests[conn.playerId] || [];
      if (!fid || !mine.includes(fid)) break;
      store.requests[conn.playerId] = mine.filter((x) => x !== fid);
      store.friends[conn.playerId] = store.friends[conn.playerId] || [];
      store.friends[fid] = store.friends[fid] || [];
      if (!store.friends[conn.playerId].includes(fid))
        store.friends[conn.playerId].push(fid);
      if (!store.friends[fid].includes(conn.playerId))
        store.friends[fid].push(conn.playerId);
      saveStore(); pushFriends(conn.playerId); pushFriends(fid);
      send(clients.get(fid), {
        t: "notice", msg: conn.name + " accepted your friend request"
      });
      break;
    }
    case "friend_decline": {
      const fid = cleanId(m.fromId);
      store.requests[conn.playerId] =
        (store.requests[conn.playerId] || []).filter((x) => x !== fid);
      saveStore(); pushFriends(conn.playerId);
      break;
    }
    case "friend_remove": {
      const fid = cleanId(m.friendId);
      store.friends[conn.playerId] =
        (store.friends[conn.playerId] || []).filter((x) => x !== fid);
      if (fid) store.friends[fid] =
        (store.friends[fid] || []).filter((x) => x !== conn.playerId);
      saveStore(); pushFriends(conn.playerId);
      if (fid) pushFriends(fid);
      break;
    }
    case "invite": {
      const fid = cleanId(m.friendId);
      if (!room || !fid) { send(conn, { t: "error", msg: "Create or join a room first" }); break; }
      const target = clients.get(fid);
      if (!target) { send(conn, { t: "error", msg: "Friend is offline" }); break; }
      send(target, {
        t: "invite", fromId: conn.playerId, fromName: conn.name,
        code: room.code, map: room.map
      });
      send(conn, { t: "notice", msg: "Invite sent" });
      break;
    }
  }
}
function onDisconnect(conn) {
  if (!conn.playerId || conn.replaced) return;
  if (clients.get(conn.playerId) === conn) clients.delete(conn.playerId);
  const room = conn.room;
  if (room) {
    const p = room.players.get(conn.playerId);
    if (p && room.started && p.alive) {
      /* grace window: reconnect (same or failover server) to stay alive */
      broadcastRoom(room, roomView(room));
      p.graceTimer = setTimeout(() => {
        if (!clients.has(conn.playerId) && room.players.has(conn.playerId)) {
          killPlayer(room, p, null, "DISCONNECTED");
          room.players.delete(conn.playerId);
          if (room.players.size === 0) rooms.delete(room.code);
          else {
            if (room.hostId === conn.playerId)
              room.hostId = room.players.keys().next().value;
            broadcastRoom(room, roomView(room));
          }
        }
      }, GRACE_MS);
    } else {
      leaveRoom(conn, true);
    }
  }
  notifyFriendsOf(conn.playerId);
}

/* ---------- WebSocket (RFC 6455, server side) ---------- */
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2); head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10); head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}
class Conn {
  constructor(socket) {
    this.socket = socket;
    this.open = true;
    this.playerId = null;
    this.name = "PLAYER";
    this.room = null;
    this.buf = Buffer.alloc(0);
    this.frag = [];
    socket.on("data", (d) => this.onData(d));
    socket.on("close", () => this.destroy());
    socket.on("error", () => this.destroy());
  }
  sendText(text) {
    if (this.open) {
      try { this.socket.write(encodeFrame(0x1, Buffer.from(text))); }
      catch (e) { this.destroy(); }
    }
  }
  close() {
    if (!this.open) return;
    try { this.socket.write(encodeFrame(0x8, Buffer.alloc(0))); } catch (e) {}
    this.destroy();
  }
  destroy() {
    if (!this.open) return;
    this.open = false;
    try { this.socket.destroy(); } catch (e) {}
    onDisconnect(this);
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = !!(b0 & 0x80), opcode = b0 & 0x0f;
      const masked = !!(b1 & 0x80);
      let len = b1 & 0x7f, off = 2;
      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off); off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        len = Number(this.buf.readBigUInt64BE(off)); off += 8;
      }
      if (len > 65536) { this.close(); return; }
      let mask = null;
      if (masked) {
        if (this.buf.length < off + 4) return;
        mask = this.buf.slice(off, off + 4); off += 4;
      }
      if (this.buf.length < off + len) return;
      let payload = this.buf.slice(off, off + len);
      this.buf = this.buf.slice(off + len);
      if (mask) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { /* ping -> pong */
        if (this.open) this.socket.write(encodeFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x1 || opcode === 0x0) {
        this.frag.push(payload);
        if (!fin) continue;
        const text = Buffer.concat(this.frag).toString("utf8");
        this.frag = [];
        let msg = null;
        try { msg = JSON.parse(text); } catch (e) { continue; }
        try { handle(this, msg); }
        catch (e) { console.error("handle error", e); }
      }
    }
  }
}

/* ---------- HTTP: health + status page ---------- */
const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true, game: "last-zone", role: ROLE, version: VERSION,
      rooms: rooms.size, playersOnline: clients.size,
      uptimeSec: Math.round((now() - startedAt) / 1000),
      serverTime: now()
    }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><title>Last Zone server (${ROLE})</title>
<body style="font-family:system-ui;background:#101613;color:#e8f0e4;padding:32px">
<h1>LAST ZONE — ${ROLE.toUpperCase()} server</h1>
<p>Status: <b style="color:#4ade80">ONLINE</b> · rooms ${rooms.size} ·
players online ${clients.size} · version ${VERSION}</p>
<p>Health check: <a style="color:#fbbf24" href="/health">/health</a></p>
<p>In the game: ONLINE mode → paste this server's public
<code>wss://</code> address as ${ROLE === "primary" ? "PRIMARY (your computer)" : "BACKUP (Rolo's computer)"}.
The client connects to primary first and fails over to backup automatically.</p>
</body>`);
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash("sha1")
    .update(key + WS_GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + accept + "\r\n\r\n");
  socket.setNoDelay(true);
  new Conn(socket);
});
/* keep sockets alive through NATs/tunnels */
setInterval(() => {
  clients.forEach((c) => {
    if (c.open) {
      try { c.socket.write(encodeFrame(0x9, Buffer.alloc(0))); }
      catch (e) { c.destroy(); }
    }
  });
}, 25000);
server.listen(PORT, HOST, () => {
  console.log(`LAST ZONE ${ROLE} server on ws://${HOST}:${PORT}  health http://${HOST}:${PORT}/health`);
});
