#!/usr/bin/env node
/* ============================================================
   LAST ZONE — online multiplayer + account server (v2)
   Zero dependencies: pure Node.js (http + crypto) WebSocket
   implementation, so the same package runs anywhere Node 18+
   runs (Railway in production).

   v2 adds:
   - Accounts: username + password (scrypt-hashed, salted),
     session tokens (hashed at rest), login on any device.
   - Cloud save: the whole game save (coins, S coins, purchases,
     inventory, profile, settings, progress) stored per account
     and restored on any device after login.
   - Party play in the REAL modes/maps: the host's selected
     mode (classic/quick/longshot/tdm) + map launch for the
     whole party together (plane + parachute in battle royale).
   - Authoritative damage: the server owns hp / knocked / bleed /
     death / revive / TDM respawn and broadcasts every change to
     the whole party, so a kill looks identical on every phone.

   PERSISTENT STORAGE (important): accounts + cloud saves live in
   DATA_FILE. On Railway the container filesystem is EPHEMERAL —
   attach a Volume (mount path /data) and set
   DATA_FILE=/data/last-zone-data.json, otherwise every redeploy
   wipes accounts. If /data exists it is used automatically.

   Run:  PORT=8787 node server.js
   Health: GET /health -> {ok,version,rooms,playersOnline,...}
   Admin (read-only JSON, no secrets/PII):
     GET /admin/stats /admin/players /admin/player?uid= /admin/logs
     /admin/failures. v2.3: per-player history (last 100 events,
     persisted), lastLoginAt/loginCount, inventory extracted from
     the cloud save; players sorted online-first, then most recent
     activity, so new logins surface at the top.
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
  (fs.existsSync("/data")
    ? "/data/last-zone-data.json"
    : path.join(__dirname, "data-" + ROLE + ".json"));
const MAX_ROOM = 4; /* one squad */
const GRACE_MS = 120000; /* reconnect window mid-match (network drop) */
const VERSION = "2.3.2";
const CAPS = ["auth", "cloud", "authdmg", "party", "voice", "google", "reset", "admin"];
const MODES = ["classic", "quick", "longshot", "tdm"];
const MAPS = ["last", "desert", "snow", "small", "volcano"];
const SESSION_MS = 180 * 24 * 3600 * 1000;
const MAX_SAVE_BYTES = 600 * 1024;

/* ---------- admin: in-memory logs + failure counters (v2.2) ----------
   Ring buffer of the last 200 events + counters since process start.
   Nothing here is persisted: a restart resets logs and counters.
   Privacy: log lines carry uid/username/room code only — never email
   addresses, Google subs, codes, tokens or passwords. */
const startedAt = Date.now();
const adminLogs = []; /* {ts, level, msg}, oldest first, capped */
const adminCounters = {
  totalErrors: 0, authFailures: 0, emailFailures: 0, emailSent: 0,
  disconnects: 0, authSuccess: 0, registrations: 0,
  lastFailure: null, /* {ts, msg} */
  startedAt
};
function adminLog(level, msg) {
  msg = String(msg).slice(0, 300);
  adminLogs.push({ ts: Date.now(), level, msg });
  if (adminLogs.length > 200) adminLogs.shift();
  const line = "[" + ROLE + "] " + msg;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
/* a failure: counts toward totalErrors + lastFailure (and an optional
   specific counter). Auth/email failures are warn/error level here. */
function noteFailure(level, msg, counter) {
  adminCounters.totalErrors++;
  if (counter) adminCounters[counter]++;
  adminCounters.lastFailure = { ts: Date.now(), msg: String(msg).slice(0, 300) };
  adminLog(level, msg);
}
function authFail(msg) { noteFailure("warn", "auth failure: " + msg, "authFailures"); }
let lastHelloAt = null;
function lastActivityAt() {
  const lastLog = adminLogs.length ? adminLogs[adminLogs.length - 1].ts : null;
  if (lastHelloAt && lastLog) return Math.max(lastHelloAt, lastLog);
  return lastHelloAt || lastLog || null;
}
function authOk(kind, uid) {
  adminCounters.authSuccess++;
  if (kind === "register") adminCounters.registrations++;
  adminLog("info", kind + " success uid " + uid);
}
process.on("uncaughtException", (e) => {
  noteFailure("error", "uncaughtException: " + (e && e.stack || e));
  try { flushStore(); } catch (e2) { /* already logged above */ }
  /* keep running: the failure is logged + counted, not silent */
});
process.on("unhandledRejection", (e) => {
  noteFailure("error", "unhandledRejection: " + (e && e.stack || e));
});

/* ---------- persistent store: players, friends, accounts ---------- */
let store = { players: {}, friends: {}, requests: {}, aliases: {},
  accounts: {}, uidAccount: {}, names: {} };
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  if (raw && typeof raw === "object") store = Object.assign(store, raw);
  ["players", "friends", "requests", "aliases", "accounts",
   "uidAccount", "names"].forEach((k) => {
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
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(store));
      fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
    } catch (e) { noteFailure("error", "saveStore failed: " + e.message); }
  }, 400);
}
function flushStore() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(store));
    fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
  } catch (e) { noteFailure("error", "flushStore failed: " + e.message); }
}
process.on("SIGTERM", () => { flushStore(); process.exit(0); });
process.on("SIGINT", () => { flushStore(); process.exit(0); });

/* ---------- live state ---------- */
const clients = new Map(); /* playerId -> conn (online only) */
const rooms = new Map();   /* code -> room */

function now() { return Date.now(); }
function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}
function cleanName(n) {
  return String(n || "PLAYER").replace(/[^\w \-]/g, "").slice(0, 16) || "PLAYER";
}
/* unique online nickname: one name = one UID, server-enforced.
   Account username wins; guests keep their chosen name unless
   taken, then a UID suffix makes it unique. Never plain PLAYER. */
function uniqueName(desired, uid) {
  let base = cleanName(desired).replace(/\s+/g, "_");
  if (!base || base.toUpperCase() === "PLAYER")
    base = "PLAYER_" + String(uid).slice(-4);
  const owner = store.names[base.toLowerCase()];
  if (!owner || owner === uid) return base;
  let cand = base.slice(0, 11) + "_" + String(uid).slice(-4);
  let n = 2;
  while (store.names[cand.toLowerCase()] &&
         store.names[cand.toLowerCase()] !== uid) {
    cand = base.slice(0, 9) + "_" + String(uid).slice(-4) + n;
    n++;
  }
  return cand;
}
function claimName(name, uid) {
  for (const k of Object.keys(store.names))
    if (store.names[k] === uid && k !== name.toLowerCase())
      delete store.names[k];
  store.names[name.toLowerCase()] = uid;
}
/* ---------- per-player history (v2.3, persisted in store) ----------
   Events: account_created, login, logout, cloud_sync (throttled),
   match_started, match_finished, name_changed, password_changed,
   first_seen. Stored on the account (acc.history) or, for guests,
   on store.players[uid].history. Capped at the last 100 events.
   Detail strings carry mode/map/room/method only — never email,
   tokens, codes or passwords. */
const HISTORY_CAP = 100;
function recordHistory(target, type, detail) {
  if (!target || typeof target !== "object") return;
  if (!Array.isArray(target.history)) target.history = [];
  target.history.push({ ts: now(), type: String(type).slice(0, 32),
    detail: String(detail || "").slice(0, 160) });
  if (target.history.length > HISTORY_CAP)
    target.history = target.history.slice(-HISTORY_CAP);
  saveStore();
}
function historyTarget(uid) {
  const user = store.uidAccount[uid];
  if (user && store.accounts[user]) return store.accounts[user];
  return store.players[uid] || null;
}
function recordHistoryUid(uid, type, detail) {
  recordHistory(historyTarget(uid), type, detail);
}
/* every successful auth (register / password / google / reset) */
function noteLogin(acc, method) {
  if (!acc) return;
  acc.lastLoginAt = now();
  acc.loginCount = (acc.loginCount || 0) + 1;
  recordHistory(acc, "login", method);
}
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
function newUid() {
  let uid;
  do {
    uid = String(100000000 + Math.floor(Math.random() * 900000000));
  } while (store.players[uid] || store.uidAccount[uid]);
  return uid;
}
/* map field may arrive as "mode|map" (v1-server-compatible encoding
   the client uses so mode+map survive any server version) */
function parseMapMode(m, room) {
  let map = String((m && m.map) || (room && room.map) || "last");
  let mode = String((m && m.mode) || (room && room.mode) || "classic");
  if (map.indexOf("|") >= 0) {
    const parts = map.split("|");
    if (MODES.includes(parts[0])) mode = parts[0];
    map = parts[1] || map;
  }
  if (!MAPS.includes(map)) map = "last";
  if (!MODES.includes(mode)) mode = "classic";
  return { map, mode };
}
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
    map: room.map, mode: room.mode, started: room.started,
    seed: room.seed, startAt: room.startAt, serverTime: now(),
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, ready: p.ready, alive: p.alive,
      hp: Math.round(p.hp), knocked: !!p.knocked,
      host: p.id === room.hostId, team: p.team || "blue",
      online: clients.has(p.id), kills: p.kills, deaths: p.deaths || 0
    }))
  };
}
function broadcastRoom(room, obj, exceptId) {
  room.players.forEach((p) => {
    if (p.id !== exceptId) send(clients.get(p.id), obj);
  });
}
function roomAlive(room) {
  let n = 0;
  room.players.forEach((p) => { if (p.alive) n++; });
  return n;
}
/* ---------- authoritative damage / knock / death ---------- */
function teammatesUp(room, victim) {
  let n = 0;
  room.players.forEach((p) => {
    if (p.id !== victim.id && p.alive && !p.knocked) n++;
  });
  return n + (victim.botSquadAlive || 0);
}
function broadcastDamage(room, victim, extra) {
  broadcastRoom(room, Object.assign({
    t: "damage", targetId: victim.id, targetName: victim.name,
    hp: Math.round(victim.hp), knocked: !!victim.knocked,
    bleed: Math.max(0, Math.round(victim.bleed || 0)),
    alive: victim.alive
  }, extra || {}));
}
function killPlayer(room, victim, killer, cause, weapon) {
  if (!victim.alive) return;
  victim.alive = false; victim.knocked = false;
  victim.hp = 0; victim.bleed = 0;
  victim.deaths = (victim.deaths || 0) + 1;
  if (killer && killer.id !== victim.id) killer.kills++;
  if (room.mode === "tdm") {
    /* party plays blue; a real player's death is a red point on
       every phone (bot points stay local to each phone) */
    room.tdmScore.red++;
  }
  broadcastRoom(room, {
    t: "player_died", id: victim.id, name: victim.name,
    killerId: killer ? killer.id : null,
    killerName: killer ? killer.name : (victim.lastAttackerName ||
      cause || "ZONE"),
    cause: cause || "shot", weapon: weapon || "",
    alive: roomAlive(room), mode: room.mode,
    tdmScore: room.tdmScore
  });
  broadcastRoom(room, roomView(room));
  if (room.started && room.mode !== "tdm") {
    const aliveLeft = roomAlive(room);
    recordHistoryUid(victim.id, "match_finished",
      room.mode + " " + room.map + " room " + room.code +
      " placement~" + (aliveLeft + 1) + " kills " + (victim.kills || 0) +
      " cause " + (cause || "shot"));
    if (aliveLeft === 1) {
      room.players.forEach((p) => {
        if (p.alive) recordHistoryUid(p.id, "match_finished",
          room.mode + " " + room.map + " room " + room.code +
          " winner kills " + (p.kills || 0));
      });
    }
  }
  adminLog("info", "room " + room.code + " " + victim.name + " died (" +
    (cause || "shot") + " by " + (killer ? killer.name : "zone") +
    ") alive " + roomAlive(room));
}
function applyDamage(room, victim, dmg, killer, cause, weapon, head, fromPos) {
  if (!room.started || !victim.alive) return;
  dmg = Math.max(0, Math.min(200, Number(dmg) || 0));
  if (dmg <= 0) return;
  if (killer && killer.id !== victim.id) {
    victim.lastHitBy = killer.id;
    victim.lastHitAt = now();
    victim.lastAttackerName = killer.name;
  }
  const meta = {
    dmg: Math.round(dmg), head: !!head, weapon: weapon || "",
    cause: cause || "shot",
    fromId: killer ? killer.id : null,
    fromName: killer ? killer.name : (victim.lastAttackerName || cause || ""),
    x: fromPos ? fromPos.x : null, z: fromPos ? fromPos.z : null
  };
  if (victim.knocked) {
    victim.bleed = Math.max(0, (victim.bleed || 0) - dmg * 0.25);
    broadcastDamage(room, victim, meta);
    if (victim.bleed <= 0)
      killPlayer(room, victim,
        victim.lastHitBy ? room.players.get(victim.lastHitBy) : killer,
        cause, weapon);
    return;
  }
  victim.hp -= dmg;
  if (victim.hp <= 0) {
    if (room.mode !== "tdm" && teammatesUp(room, victim) > 0) {
      victim.knocked = true; victim.hp = 1; victim.bleed = 60;
      broadcastDamage(room, victim, Object.assign({}, meta,
        { knockedNow: true }));
      broadcastRoom(room, roomView(room));
      adminLog("info", "room " + room.code + " " + victim.name + " knocked");
      return;
    }
    victim.hp = 0;
    broadcastDamage(room, victim, meta);
    killPlayer(room, victim, killer, cause, weapon);
    return;
  }
  broadcastDamage(room, victim, meta);
}
/* bleed-out tick: knocked players die on the server clock, the
   same moment on every phone */
setInterval(() => {
  rooms.forEach((room) => {
    if (!room.started) return;
    room.players.forEach((p) => {
      if (!p.alive || !p.knocked) return;
      const rescuePossible = teammatesUp(room, p) > 0;
      p.bleed -= rescuePossible ? 0.5 : 10; /* no squad up: ~3s */
      if (p.bleed <= 0) {
        killPlayer(room, p,
          p.lastHitBy ? room.players.get(p.lastHitBy) : null,
          "BLEED OUT", "");
      }
    });
  });
}, 500);
function leaveRoom(conn, silent) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  const p = room.players.get(conn.playerId);
  if (p) {
    if (room.started && p.alive && !silent)
      killPlayer(room, p, null, "LEFT");
    room.players.delete(conn.playerId);
  }
  if (room.players.size === 0) { rooms.delete(room.code);
    adminLog("info", "room " + room.code + " ended (empty)"); return; }
  if (room.hostId === conn.playerId) {
    room.hostId = room.players.keys().next().value;
    broadcastRoom(room, {
      t: "host_changed", hostId: room.hostId,
      hostName: room.players.get(room.hostId).name
    });
  }
  broadcastRoom(room, roomView(room));
}
function joinRoom(conn, room) {
  if (conn.room && conn.room !== room) leaveRoom(conn, true);
  conn.room = room;
  let p = room.players.get(conn.playerId);
  if (!p) {
    p = {
      id: conn.playerId, name: conn.name, ready: false,
      alive: !room.started, hp: 100, kills: 0, deaths: 0,
      knocked: false, bleed: 0, team: "blue", botSquadAlive: 0,
      x: 0, y: 0, z: 0, hasPos: false, lastHitBy: null,
      lastHitAt: 0, lastAttackerName: "", graceTimer: null, lobby: false
    };
    room.players.set(conn.playerId, p);
  }
  p.name = conn.name;
  if (p.graceTimer) { clearTimeout(p.graceTimer); p.graceTimer = null; }
  broadcastRoom(room, roomView(room));
  return p;
}
function matchResumedMsg(room, me) {
  return {
    t: "match_resumed", code: room.code, map: room.map, mode: room.mode,
    seed: room.seed, startAt: room.startAt, hostId: room.hostId,
    serverTime: now(), tdmScore: room.tdmScore,
    myHp: Math.round(me.hp), myKnocked: !!me.knocked, myAlive: me.alive,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, hp: Math.round(p.hp),
      knocked: !!p.knocked, alive: p.alive, kills: p.kills,
      team: p.team || "blue", online: clients.has(p.id)
    }))
  };
}

/* ---------- accounts: username + password, cloud save ---------- */
function hashPassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 64,
      { N: 16384, r: 8, p: 1 }, (err, key) => {
        if (err) reject(err); else resolve(key.toString("hex"));
      });
  });
}
function cleanUsername(u) {
  u = String(u || "").trim();
  return /^[A-Za-z0-9_]{3,16}$/.test(u) ? u : null;
}
function cloudInfo(acc) {
  return acc ? {
    hasSave: !!acc.save, rev: acc.saveRev || 0,
    updatedAt: acc.saveAt || 0
  } : null;
}
function makeSession(acc) {
  const token = crypto.randomBytes(32).toString("hex");
  acc.sessions = acc.sessions || {};
  const t = now();
  Object.keys(acc.sessions).forEach((k) => {
    if (acc.sessions[k] < t) delete acc.sessions[k];
  });
  acc.sessions[sha256(token)] = t + SESSION_MS;
  saveStore();
  return token;
}
function accountForSession(uid, session) {
  if (!uid || !session) return null;
  const user = store.uidAccount[uid];
  const acc = user ? store.accounts[user] : null;
  if (!acc || !acc.sessions) return null;
  const exp = acc.sessions[sha256(session)];
  return exp && exp > now() ? acc : null;
}
function authRateOk(conn) {
  const t = now();
  conn.authTimes = (conn.authTimes || []).filter((x) => t - x < 60000);
  if (conn.authTimes.length >= 12) return false;
  conn.authTimes.push(t);
  return true;
}

function cleanEmail(e){e=String(e||"").trim().toLowerCase();return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)&&e.length<=120?e:null;}
function findAccountByEmail(email){for(const k of Object.keys(store.accounts)){const a=store.accounts[k];if(a&&a.email===email)return a;}return null;}
async function sendResetEmail(to,code){
  const from=process.env.MAIL_FROM;
  const bkey=process.env.BREVO_API_KEY;
  if(bkey&&from){
    const r=await fetch("https://api.brevo.com/v3/smtp/email",{method:"POST",
      headers:{"api-key":bkey,"Content-Type":"application/json",accept:"application/json"},
      body:JSON.stringify({sender:{name:"Last Zone",email:from},to:[{email:to}],
        subject:"Last Zone password reset code",
        textContent:"Your Last Zone verification code is "+code+". It expires in 10 minutes. If you did not ask for this, ignore this email."})});
    return r.ok;
  }
  const key=process.env.RESEND_API_KEY;
  if(!key||!from) return false;
  const r=await fetch("https://api.resend.com/emails",{method:"POST",
    headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
    body:JSON.stringify({from,to:[to],subject:"Last Zone password reset code",
      text:"Your Last Zone verification code is "+code+". It expires in 10 minutes. If you did not ask for this, ignore this email."})});
  return r.ok;
}
async function handleForgot(conn,m){
  const id=String(m.identifier||"").trim().toLowerCase();
  const acc=store.accounts[id]||findAccountByEmail(cleanEmail(id)||"");
  if(!acc||!acc.email){authFail("forgot: no account or no recovery email");send(conn,{t:"auth_error",msg:"No account with that username/email, or no email saved for recovery"});return;}
  const dayKey=new Date(now()+5.5*3600*1000).toISOString().slice(0,10);
  if(acc.resetDay===dayKey){authFail("forgot: daily OTP limit uid "+acc.uid);send(conn,{t:"auth_error",msg:"Only 1 OTP per day. Try again tomorrow"});return;}
  acc.resetDay=dayKey;
  const code=String(crypto.randomInt(100000,1000000));
  acc.resetHash=sha256(code); acc.resetExp=now()+10*60*1000; acc.resetTries=0; saveStore();
  const sent=await sendResetEmail(acc.email,code).catch(()=>false);
  if(!sent){noteFailure("error","reset email send failed uid "+acc.uid,"emailFailures");adminCounters.authFailures++;send(conn,{t:"auth_error",msg:"Email sending is not set up on the server yet"});return;}
  adminCounters.emailSent++; adminLog("info","reset email sent uid "+acc.uid);
  send(conn,{t:"auth_forgot_sent",msg:"Verification code sent to your email"});
}
async function handleReset(conn,m){
  const id=String(m.identifier||"").trim().toLowerCase();
  const acc=store.accounts[id]||findAccountByEmail(cleanEmail(id)||"");
  const code=String(m.code||"").trim(), next=String(m.newPassword||"");
  if(!acc||!acc.resetHash||acc.resetExp<now()){authFail("reset: code expired or missing");send(conn,{t:"auth_error",msg:"Code expired — ask for a new code"});return;}
  acc.resetTries=(acc.resetTries||0)+1;
  if(acc.resetTries>5){acc.resetHash=null;saveStore();authFail("reset: too many wrong codes uid "+acc.uid);send(conn,{t:"auth_error",msg:"Too many wrong codes — ask for a new code"});return;}
  if(sha256(code)!==acc.resetHash){saveStore();authFail("reset: wrong code uid "+acc.uid);send(conn,{t:"auth_error",msg:"Wrong verification code"});return;}
  if(next.length<6||next.length>72){authFail("reset: bad new password length uid "+acc.uid);send(conn,{t:"auth_error",msg:"New password needs 6+ characters"});return;}
  acc.salt=crypto.randomBytes(16).toString("hex");
  acc.pass=await hashPassword(next,acc.salt);
  acc.resetHash=null; acc.sessions={};
  const session=makeSession(acc); conn.account=acc.username.toLowerCase(); noteLogin(acc,"password_reset"); saveStore(); authOk("reset_password",acc.uid);
  send(conn,{t:"auth_ok",action:"reset_password",username:acc.username,uid:acc.uid,session,cloud:cloudInfo(acc)});
}
async function handleGoogle(conn,m){
  const clientId=process.env.GOOGLE_CLIENT_ID;
  if(!clientId){authFail("google: not configured on server");send(conn,{t:"auth_error",msg:"Google login setup pending on server"});return;}
  const idToken=String(m.idToken||"");
  if(!idToken){authFail("google: missing id token");send(conn,{t:"auth_error",msg:"Google sign-in failed"});return;}
  let info;
  try{const r=await fetch("https://oauth2.googleapis.com/tokeninfo?id_token="+encodeURIComponent(idToken));info=await r.json();}catch(e){info=null;}
  if(!info||info.aud!==clientId||!info.sub){authFail("google: token verification failed");send(conn,{t:"auth_error",msg:"Google sign-in could not be verified"});return;}
  const email=cleanEmail(info.email);
  let acc=null, googleNew=false;
  for(const k of Object.keys(store.accounts)){const a=store.accounts[k];if(a&&(a.googleSub===info.sub||(email&&a.email===email))){acc=a;break;}}
  if(!acc){
    let base=(email?email.split("@")[0]:"player").replace(/[^A-Za-z0-9_]/g,"").slice(0,12)||"player";
    if(base.length<3)base="player"+base;
    let username=base,n=1;
    while(store.accounts[username.toLowerCase()]){username=(base.slice(0,13)+n);n++;}
    const uid=newUid(); const salt=crypto.randomBytes(16).toString("hex");
    acc={username,uid,name:username,salt,pass:await hashPassword(crypto.randomBytes(24).toString("hex"),salt),
      email,googleSub:info.sub,created:now(),save:null,saveRev:0,saveAt:0,sessions:{}};
    store.accounts[username.toLowerCase()]=acc; store.uidAccount[uid]=username.toLowerCase();
    claimName(username,uid);
    if(!store.players[uid])store.players[uid]={name:acc.name,seen:now(),firstSeen:now()};
    recordHistory(acc,"account_created","google");
    googleNew=true;
  } else { acc.googleSub=info.sub; if(email&&!acc.email)acc.email=email; }
  const session=makeSession(acc); conn.account=acc.username.toLowerCase();
  noteLogin(acc,"google"); saveStore();
  if(googleNew)adminCounters.registrations++; authOk("google",acc.uid);
  send(conn,{t:"auth_ok",action:"google",username:acc.username,uid:acc.uid,session,cloud:cloudInfo(acc)});
}
async function handleAuth(conn, m) {
  if (!authRateOk(conn)) {
    authFail("rate limit");
    send(conn, { t: "auth_error", msg: "Too many tries — wait a minute" });
    return;
  }
  const username = cleanUsername(m.username);
  const password = String(m.password || "");
  if (!username || password.length < 6 || password.length > 72) {
    authFail("invalid username/password format");
    send(conn, { t: "auth_error",
      msg: "Username 3-16 letters/numbers, password 6+ characters" });
    return;
  }
  const key = username.toLowerCase();
  if (m.t === "auth_register") {
    if (store.accounts[key]) {
      authFail("register: username taken");
      send(conn, { t: "auth_error",
        msg: "Username taken — login instead" });
      return;
    }
    /* Claim this device's current UID (progress + friends carry
       over) only if the private device token proves ownership. */
    let uid = null;
    const claimUid = cleanUid(m.claimUid);
    const claimToken = String(m.claimToken || "");
    if (claimUid && !store.uidAccount[claimUid]) {
      const known = store.players[claimUid];
      if (!known || !known.tokenHash ||
          (claimToken.length >= 24 &&
           known.tokenHash === sha256(claimToken)))
        uid = claimUid;
    }
    if (!uid) uid = newUid();
    const salt = crypto.randomBytes(16).toString("hex");
    const pass = await hashPassword(password, salt);
    const acc = {
      username, uid, name: username, salt, pass,
      email: cleanEmail(m.email) || null, googleSub: null,
      created: now(), save: null, saveRev: 0, saveAt: 0, sessions: {}
    };
    store.accounts[key] = acc;
    store.uidAccount[uid] = key;
    claimName(username, uid); /* account username is the nickname */
    if (!store.players[uid])
      store.players[uid] = { name: acc.name, seen: now(), firstSeen: now() };
    if (Array.isArray(store.players[uid].history) &&
        store.players[uid].history.length)
      acc.history = store.players[uid].history.slice(-HISTORY_CAP);
    recordHistory(acc, "account_created", "password");
    const session = makeSession(acc);
    conn.account = key;
    noteLogin(acc, "register");
    saveStore();
    authOk("register", uid);
    send(conn, { t: "auth_ok", action: "register", username,
      uid, session, cloud: cloudInfo(acc) });
    return;
  }
  if (m.t === "auth_login") {
    const acc = store.accounts[key];
    /* same work + same message whether user exists or not */
    const salt = acc ? acc.salt : "0".repeat(32);
    const hash = await hashPassword(password, salt);
    const okPass = acc && crypto.timingSafeEqual(
      Buffer.from(hash, "hex"), Buffer.from(acc.pass, "hex"));
    if (!okPass) {
      authFail("login: wrong username or password");
      send(conn, { t: "auth_error",
        msg: "Wrong username or password" });
      return;
    }
    /* bind this device's token so hello works on this phone */
    const deviceToken = String(m.deviceToken || "");
    if (deviceToken.length >= 24) {
      store.players[acc.uid] = Object.assign(
        {}, store.players[acc.uid],
        { name: acc.name, seen: now(),
          tokenHash: sha256(deviceToken) });
    }
    const session = makeSession(acc);
    conn.account = key;
    noteLogin(acc, "password");
    saveStore();
    authOk("login", acc.uid);
    send(conn, { t: "auth_ok", action: "login",
      username: acc.username, uid: acc.uid, session,
      cloud: cloudInfo(acc) });
    return;
  }
  if (m.t === "auth_change_password") {
    const acc = conn.account ? store.accounts[conn.account] : null;
    const next = String(m.newPassword || "");
    if (!acc) {
      authFail("change_password: not logged in");
      send(conn, { t: "auth_error", msg: "Login first" }); return;
    }
    const hash = await hashPassword(password, acc.salt);
    if (!crypto.timingSafeEqual(Buffer.from(hash, "hex"),
        Buffer.from(acc.pass, "hex"))) {
      authFail("change_password: current password wrong uid " + acc.uid);
      send(conn, { t: "auth_error", msg: "Current password is wrong" });
      return;
    }
    if (next.length < 6 || next.length > 72) {
      authFail("change_password: bad new password length uid " + acc.uid);
      send(conn, { t: "auth_error",
        msg: "New password needs 6+ characters" });
      return;
    }
    acc.salt = crypto.randomBytes(16).toString("hex");
    acc.pass = await hashPassword(next, acc.salt);
    acc.sessions = {}; /* other devices must login again */
    recordHistory(acc, "password_changed", "");
    const session = makeSession(acc);
    saveStore();
    authOk("change_password", acc.uid);
    send(conn, { t: "auth_ok", action: "change_password",
      username: acc.username, uid: acc.uid, session,
      cloud: cloudInfo(acc) });
  }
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
  if (m.t === "auth_forgot" || m.t === "auth_reset" || m.t === "auth_google") {
    if (!authRateOk(conn)) { authFail("rate limit ("+m.t+")"); send(conn,{t:"auth_error",msg:"Too many tries — wait a minute"}); return; }
    const fn = m.t==="auth_forgot"?handleForgot:m.t==="auth_reset"?handleReset:handleGoogle;
    fn(conn,m).catch((e)=>{noteFailure("error","auth handler error ("+m.t+"): "+(e&&e.message||e));send(conn,{t:"auth_error",msg:"Server error — try again"});});
    return;
  }
  if (m.t === "auth_register" || m.t === "auth_login" ||
      m.t === "auth_change_password") {
    handleAuth(conn, m).catch((e) => {
      noteFailure("error", "auth handler error (" + m.t + "): " +
        (e && e.message || e));
      send(conn, { t: "auth_error", msg: "Server error — try again" });
    });
    return;
  }
  if (m.t === "hello") {
    const id = cleanUid(m.playerId);
    if (!id) {
      authFail("hello: invalid UID");
      send(conn, { t: "error", code: "auth",
        msg: "AUTH FAILED: Friend ID must be your numeric UID" });
      conn.close();
      return;
    }
    const token = String(m.token || "");
    const tokenHash = token.length >= 24 ? sha256(token) : null;
    const sessionAcc = accountForSession(id, m.session);
    if (!tokenHash && !sessionAcc) {
      authFail("hello: private token required uid " + id);
      send(conn, { t: "error", code: "auth",
        msg: "AUTH FAILED: private token required" });
      conn.close();
      return;
    }
    const known = store.players[id];
    if (known && known.tokenHash && tokenHash &&
        known.tokenHash !== tokenHash && !sessionAcc) {
      authFail("hello: UID belongs to another device uid " + id);
      send(conn, { t: "error", code: "auth",
        msg: "AUTH FAILED: this UID belongs to another device — " +
          "login with your account to use it here" });
      conn.close();
      return;
    }
    const legacyId = cleanLegacyId(m.legacyId);
    const legacyKnown = legacyId ? store.players[legacyId] : null;
    if (legacyKnown && legacyKnown.tokenHash && tokenHash &&
        legacyKnown.tokenHash !== tokenHash) {
      authFail("hello: legacy ID belongs to another device uid " + id);
      send(conn, { t: "error", code: "auth",
        msg: "AUTH FAILED: legacy ID belongs to another device" });
      conn.close();
      return;
    }
    if (legacyKnown) migrateLegacyId(legacyId, id);
    const old = clients.get(id);
    if (old && old !== conn) { old.replaced = true; old.close(); }
    conn.playerId = id;
    const accForName = sessionAcc;
    conn.name = accForName
      ? accForName.username
      : uniqueName(m.name, id);
    claimName(conn.name, id);
    if (sessionAcc) conn.account = store.uidAccount[id];
    else if (conn.account &&
             store.accounts[conn.account] &&
             store.accounts[conn.account].uid !== id)
      conn.account = null;
    clients.set(id, conn);
    lastHelloAt = now();
    adminLog("info", "player online " + conn.name + " uid " + id +
      (accForName ? " (account)" : " (guest)") +
      " online now " + clients.size);
    const isFirstSeen = !known;
    store.players[id] = Object.assign({}, known, {
      name: conn.name, seen: now(),
      firstSeen: (known && known.firstSeen) || now(),
      tokenHash: tokenHash || (known && known.tokenHash) || null
    });
    if (isFirstSeen && !accForName)
      recordHistory(store.players[id], "first_seen", "guest");
    saveStore();
    const acc = conn.account ? store.accounts[conn.account] : null;
    send(conn, {
      t: "welcome", playerId: id, name: conn.name, role: ROLE,
      version: VERSION, caps: CAPS, serverTime: now(),
      account: acc ? acc.username : null,
      cloud: cloudInfo(acc),
      friends: friendList(id),
      requests: (store.requests[id] || []).map((fid) => ({
        id: fid, name: (store.players[fid] || {}).name || fid,
        online: clients.has(fid)
      }))
    });
    notifyFriendsOf(id);
    if (m.rejoin && m.rejoin.code) {
      const code = String(m.rejoin.code).toUpperCase().slice(0, 6);
      let room = rooms.get(code);
      if (!room) {
        const mm = parseMapMode(m.rejoin, null);
        room = {
          code, hostId: id, map: mm.map, mode: mm.mode,
          started: !!m.rejoin.matchStarted, startedWith: 0,
          players: new Map(), seed: (Math.random() * 1e9) | 0,
          startAt: now(), tdmScore: { blue: 0, red: 0 }
        };
        rooms.set(code, room);
        adminLog("info", "room " + code + " recreated by rejoin uid " + id);
      }
      const p = joinRoom(conn, room);
      if (room.started) {
        /* server hp/knocked/alive win over the client's memory */
        send(conn, matchResumedMsg(room, p));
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

    case "name_check": {
      const want = cleanName(m.name).replace(/\s+/g, "_");
      const owner = store.names[want.toLowerCase()];
      send(conn, { t: "name_result", check: true,
        available: !owner || owner === conn.playerId,
        name: want });
      break;
    }
    case "set_name": {
      if (conn.account) {
        send(conn, { t: "name_result", ok: false,
          name: store.accounts[conn.account].username,
          msg: "Your account username is your online name" });
        break;
      }
      const final = uniqueName(m.name, conn.playerId);
      if (final !== conn.name)
        recordHistoryUid(conn.playerId, "name_changed",
          conn.name + " -> " + final);
      conn.name = final;
      claimName(final, conn.playerId);
      if (store.players[conn.playerId])
        store.players[conn.playerId].name = final;
      if (me) me.name = final;
      saveStore();
      send(conn, { t: "name_result", ok: true, name: final,
        msg: final === cleanName(m.name).replace(/\s+/g, "_")
          ? "" : "Name taken — you are " + final });
      if (room) broadcastRoom(room, roomView(room));
      notifyFriendsOf(conn.playerId);
      break;
    }
    /* ----- cloud save ----- */
    case "cloud_pull": {
      const acc = conn.account ? store.accounts[conn.account] : null;
      if (!acc) { adminLog("warn", "cloud_pull without login uid " +
        conn.playerId); send(conn, { t: "cloud_error",
        msg: "Login to use cloud save" }); break; }
      if (!acc.save) { send(conn, { t: "cloud_empty",
        cloud: cloudInfo(acc) }); break; }
      send(conn, { t: "cloud_save", rev: acc.saveRev,
        updatedAt: acc.saveAt, blob: acc.save });
      break;
    }
    case "cloud_push": {
      const acc = conn.account ? store.accounts[conn.account] : null;
      if (!acc) { adminLog("warn", "cloud_push without login uid " +
        conn.playerId); send(conn, { t: "cloud_error",
        msg: "Login to use cloud save" }); break; }
      if (!rateOk(conn, "cloud", 2)) break;
      const blob = m.blob;
      if (!blob || typeof blob !== "object" || Array.isArray(blob)) {
        adminLog("warn", "cloud_push bad save data uid " + conn.playerId);
        send(conn, { t: "cloud_error", msg: "Bad save data" }); break;
      }
      let size = 0;
      try { size = JSON.stringify(blob).length; } catch (e) { size = 0; }
      if (!size || size > MAX_SAVE_BYTES) {
        adminLog("warn", "cloud_push save too large (" + size +
          " bytes) uid " + conn.playerId);
        send(conn, { t: "cloud_error", msg: "Save too large" }); break;
      }
      const updatedAt = num(m.updatedAt, 0, now() + 86400000) || now();
      if (acc.save && updatedAt < acc.saveAt) {
        /* another device saved newer progress: send it back */
        send(conn, { t: "cloud_save", rev: acc.saveRev,
          updatedAt: acc.saveAt, blob: acc.save, conflict: true });
        break;
      }
      acc.save = blob;
      acc.saveAt = updatedAt;
      acc.saveRev = (acc.saveRev || 0) + 1;
      const hist = Array.isArray(acc.history) ? acc.history : [];
      let lastSyncEv = 0;
      for (let i = hist.length - 1; i >= 0; i--)
        if (hist[i].type === "cloud_sync") { lastSyncEv = hist[i].ts; break; }
      if (now() - lastSyncEv > 5 * 60 * 1000)
        recordHistory(acc, "cloud_sync", "rev " + acc.saveRev);
      saveStore();
      send(conn, { t: "cloud_saved", rev: acc.saveRev,
        updatedAt: acc.saveAt });
      break;
    }
    case "auth_logout": {
      const acc = conn.account ? store.accounts[conn.account] : null;
      if (acc) recordHistory(acc, "logout", "");
      if (acc && m.session && acc.sessions)
        delete acc.sessions[sha256(m.session)];
      conn.account = null;
      saveStore();
      send(conn, { t: "auth_logged_out" });
      break;
    }

    /* ----- party / room ----- */
    case "create_room": {
      if (room) leaveRoom(conn, true);
      const mm = parseMapMode(m, null);
      const r = {
        code: roomCode(), hostId: conn.playerId,
        map: mm.map, mode: mm.mode,
        started: false, startedWith: 0,
        players: new Map(), seed: (Math.random() * 1e9) | 0,
        startAt: 0, tdmScore: { blue: 0, red: 0 }
      };
      rooms.set(r.code, r);
      joinRoom(conn, r);
      adminLog("info", "room " + r.code + " created uid " +
        conn.playerId + " (" + r.mode + " on " + r.map + ")");
      break;
    }
    case "join_room": {
      const code = String(m.code || "").toUpperCase().trim();
      const r = rooms.get(code);
      if (!r) { send(conn, { t: "error",
        msg: "Party " + code + " not found" }); break; }
      if (r.started && !r.players.has(conn.playerId)) {
        send(conn, { t: "error",
          msg: "Match already started in " + code }); break;
      }
      if (r.players.size >= MAX_ROOM && !r.players.has(conn.playerId)) {
        send(conn, { t: "error", msg: "Party is full (" + MAX_ROOM + ")" });
        break;
      }
      const p = joinRoom(conn, r);
      adminLog("info", "player " + conn.name + " uid " + conn.playerId +
        " joined room " + r.code + " (" + r.players.size + " in party)");
      if (r.started) send(conn, matchResumedMsg(r, p));
      break;
    }
    case "leave_room":
      adminLog("info", "player " + conn.name + " uid " + conn.playerId +
        " left room " + (room ? room.code : "-"));
      leaveRoom(conn, false);
      send(conn, { t: "left_room" });
      notifyFriendsOf(conn.playerId);
      break;
    case "to_lobby": {
      /* back in the lobby after a match; party stays together.
         Leaving a live match alive counts as a death. */
      if (room && me) {
        if (room.started && me.alive) killPlayer(room, me, null, "LEFT");
        me.lobby = true; me.ready = false;
        const allBack = [...room.players.values()].every(
          (p) => p.lobby || !clients.has(p.id));
        if (allBack) {
          adminLog("info", "room " + room.code +
            " match ended (all back in lobby)");
          room.started = false;
          room.players.forEach((p) => {
            p.alive = true; p.hp = 100; p.knocked = false;
            p.bleed = 0; p.lobby = false;
          });
        }
        broadcastRoom(room, roomView(room));
      }
      break;
    }
    case "ready":
      if (me) { me.ready = !!m.ready; broadcastRoom(room, roomView(room)); }
      break;
    case "set_room":
    case "set_map": {
      if (room && room.hostId === conn.playerId && !room.started) {
        const mm = parseMapMode(m, room);
        room.map = mm.map; room.mode = mm.mode;
        broadcastRoom(room, roomView(room));
      }
      break;
    }
    case "start_match": {
      if (!room || room.hostId !== conn.playerId) {
        send(conn, { t: "error", msg: "Only the host can start" }); break;
      }
      const mm = parseMapMode(m, room);
      room.map = mm.map; room.mode = mm.mode;
      room.started = true;
      room.seed = (Math.random() * 1e9) | 0;
      room.startAt = now() + 7000; /* everyone loads, then plane */
      room.tdmScore = { blue: 0, red: 0 };
      const list = [...room.players.values()]
        .filter((p) => clients.has(p.id));
      room.startedWith = list.length;
      list.forEach((p) => {
        p.alive = true; p.hp = 100; p.kills = 0; p.deaths = 0;
        p.knocked = false; p.bleed = 0; p.lastHitBy = null;
        p.lastAttackerName = ""; p.lobby = false; p.team = "blue";
        p.hasPos = false;
      });
      broadcastRoom(room, {
        t: "match_start", code: room.code, map: room.map,
        mode: room.mode, seed: room.seed, startAt: room.startAt,
        serverTime: now(), hostId: room.hostId,
        players: list.map((p, i) => ({
          id: p.id, name: p.name, spawn: i, team: "blue" }))
      });
      list.forEach((p) => recordHistoryUid(p.id, "match_started",
        room.mode + " " + room.map + " room " + room.code +
        " players " + list.length));
      broadcastRoom(room, roomView(room));
      notifyFriendsOf(conn.playerId);
      adminLog("info", "room " + room.code + " " + room.mode +
        " started, " + list.length + " players, map " + room.map);
      break;
    }
    case "state": {
      if (!room || !me || !rateOk(conn, "state", 30)) break;
      me.x = num(m.x, -4000, 4000); me.y = num(m.y, -50, 600);
      me.z = num(m.z, -4000, 4000); me.hasPos = true;
      me.botSquadAlive = Math.max(0, Math.min(3, m.squad | 0));
      broadcastRoom(room, {
        t: "peer_state", id: conn.playerId,
        x: me.x, y: me.y, z: me.z,
        yaw: num(m.yaw, -10, 10), pitch: num(m.pitch, -2, 2),
        hp: Math.round(me.hp), knocked: !!me.knocked,
        bleed: Math.max(0, Math.round(me.bleed || 0)),
        weapon: String(m.weapon || "").slice(0, 20),
        stance: String(m.stance || "stand").slice(0, 10),
        alive: me.alive, veh: !!m.veh, swim: !!m.swim,
        drop: String(m.drop || "").slice(0, 8)
      }, conn.playerId);
      break;
    }
    case "shoot": {
      if (!room || !me || !me.alive || me.knocked ||
          !rateOk(conn, "shoot", 25)) break;
      broadcastRoom(room, {
        t: "peer_shoot", id: conn.playerId,
        x: num(m.x, -4000, 4000), y: num(m.y, -50, 600),
        z: num(m.z, -4000, 4000),
        dx: num(m.dx, -1, 1), dy: num(m.dy, -1, 1), dz: num(m.dz, -1, 1),
        weapon: String(m.weapon || "").slice(0, 20)
      }, conn.playerId);
      break;
    }
    case "hit": {
      /* shooter reports a hit on a real player; SERVER applies it */
      if (!room || !me || !me.alive || me.knocked ||
          !rateOk(conn, "hit", 25)) break;
      const target = room.players.get(String(m.targetId || ""));
      if (!target || !target.alive || target.id === conn.playerId) break;
      if (me.hasPos && target.hasPos) {
        const dist = Math.hypot(me.x - target.x, me.z - target.z);
        if (dist > 600) break; /* impossible shot */
      }
      applyDamage(room, target, num(m.dmg, 1, 130), me, "shot",
        String(m.weapon || "").slice(0, 20), !!m.head,
        { x: me.x, z: me.z });
      break;
    }
    case "self_damage": {
      /* bots / zone / fall / own grenade on the victim's phone;
         SERVER applies it so every phone agrees */
      if (!room || !me || !me.alive || !rateOk(conn, "selfdmg", 30)) break;
      const cause = String(m.cause || "shot").slice(0, 16);
      me.lastAttackerName = String(m.attacker || cause).slice(0, 24);
      const recentKiller = me.lastHitBy &&
        now() - me.lastHitAt < 10000 &&
        ["shot", "melee", "grenade"].includes(cause)
        ? room.players.get(me.lastHitBy) : null;
      applyDamage(room, me, num(m.dmg, 0, 200), recentKiller, cause,
        String(m.weapon || "").slice(0, 20), false,
        (m.x != null && m.z != null)
          ? { x: num(m.x, -4000, 4000), z: num(m.z, -4000, 4000) }
          : null);
      break;
    }
    case "revive": {
      if (!room || !me || !me.alive || me.knocked) break;
      const target = room.players.get(String(m.targetId || ""));
      if (!target || !target.alive || !target.knocked) break;
      if (me.hasPos && target.hasPos &&
          Math.hypot(me.x - target.x, me.z - target.z) > 90) break;
      target.knocked = false; target.bleed = 0; target.hp = 45;
      broadcastDamage(room, target, { revived: true,
        fromId: conn.playerId, fromName: conn.name });
      broadcastRoom(room, roomView(room));
      break;
    }
    case "set_hp": {
      /* heal / boost regen / bot-squad revive / TDM respawn */
      if (!room || !me || !rateOk(conn, "sethp", 6)) break;
      const hp = num(m.hp, 0, 100);
      if (!me.alive) {
        if (room.mode === "tdm" && m.reason === "respawn") {
          me.alive = true; me.knocked = false; me.bleed = 0; me.hp = 100;
          broadcastRoom(room, { t: "player_respawned",
            id: me.id, name: me.name });
          broadcastRoom(room, roomView(room));
        }
        break;
      }
      if (me.knocked && m.reason === "revive") {
        me.knocked = false; me.bleed = 0; me.hp = Math.max(45, hp);
        broadcastDamage(room, me, { revived: true, fromName: "" });
        broadcastRoom(room, roomView(room));
        break;
      }
      if (!me.knocked && hp > me.hp) {
        me.hp = hp;
        broadcastDamage(room, me, { healed: true });
      }
      break;
    }
    case "died": {
      /* v1-client compat: victim declares death */
      if (!room || !me || !me.alive) break;
      const killer = me.lastHitBy ? room.players.get(me.lastHitBy) : null;
      killPlayer(room, me, killer,
        String(m.cause || "shot").slice(0, 16),
        String(m.weapon || "").slice(0, 20));
      break;
    }
    case "zone": {
      if (!room || room.hostId !== conn.playerId ||
          !rateOk(conn, "zone", 4)) break;
      const z = m.zone || {};
      broadcastRoom(room, {
        t: "zone", zone: {
          x: num(z.x, -4000, 4000), z: num(z.z, -4000, 4000),
          r: num(z.r, 0, 4000), tx: num(z.tx, -4000, 4000),
          tz: num(z.tz, -4000, 4000), tr: num(z.tr, 0, 4000),
          phase: num(z.phase, 0, 30),
          mode: String(z.mode || "wait").slice(0, 10),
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
    /* ----- voice chat signaling (WebRTC, squad only) -----
       Audio is peer-to-peer between real squad members; the server
       only relays offer/answer/ICE inside the same room. Nothing is
       recorded or stored. Bots never appear here. */
    case "voice_signal": {
      if (!room || !me) break;
      const kind = String(m.kind || "");
      if (["join", "offer", "answer", "ice", "leave", "state"]
          .indexOf(kind) < 0) break;
      const target = room.players.get(String(m.to || ""));
      if (!target || target.id === conn.playerId) break;
      if (!rateOk(conn, "voice", 60)) break;
      let data = m.data && typeof m.data === "object" ? m.data : {};
      if (JSON.stringify(data).length > 16384) break;
      send(clients.get(target.id), {
        t: "voice_signal", from: conn.playerId,
        fromName: conn.name, kind, data
      });
      break;
    }
    /* squad map pin: relayed to the rest of the room only */
    case "map_pin": {
      if (!room || !me || !rateOk(conn, "pin", 6)) break;
      const pin = m.clear
        ? { t: "map_pin", from: conn.playerId, fromName: conn.name,
            clear: true }
        : { t: "map_pin", from: conn.playerId, fromName: conn.name,
            x: num(m.x, -4000, 4000), z: num(m.z, -4000, 4000) };
      broadcastRoom(room, pin, conn.playerId);
      break;
    }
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
        send(conn, { t: "error",
          msg: "No player " + fid + " yet — they must connect once first" });
        break;
      }
      store.friends[conn.playerId] = store.friends[conn.playerId] || [];
      if (store.friends[conn.playerId].includes(fid)) {
        send(conn, { t: "error", msg: "Already friends" }); break;
      }
      const theirs = store.requests[conn.playerId] || [];
      if (theirs.includes(fid)) {
        store.requests[conn.playerId] = theirs.filter((x) => x !== fid);
        store.friends[fid] = store.friends[fid] || [];
        store.friends[conn.playerId].push(fid);
        store.friends[fid].push(conn.playerId);
        saveStore(); pushFriends(conn.playerId); pushFriends(fid);
        send(conn, { t: "notice",
          msg: "You and " + store.players[fid].name + " are now friends" });
        break;
      }
      store.requests[fid] = store.requests[fid] || [];
      if (!store.requests[fid].includes(conn.playerId))
        store.requests[fid].push(conn.playerId);
      saveStore();
      pushFriends(fid);
      adminLog("info", "friend request uid " + conn.playerId +
        " -> uid " + fid);
      send(clients.get(fid), {
        t: "friend_request", id: conn.playerId, name: conn.name
      });
      send(conn, { t: "notice",
        msg: "Friend request sent to " + store.players[fid].name });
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
      adminLog("info", "friend accepted uid " + conn.playerId +
        " <-> uid " + fid);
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
      if (!room || !fid) {
        send(conn, { t: "error", msg: "Create a party first" }); break;
      }
      const target = clients.get(fid);
      if (!target) { send(conn, { t: "error", msg: "Friend is offline" }); break; }
      adminLog("info", "party invite uid " + conn.playerId +
        " -> uid " + fid + " room " + room.code);
      send(target, {
        t: "invite", fromId: conn.playerId, fromName: conn.name,
        code: room.code, map: room.map, mode: room.mode
      });
      send(conn, { t: "notice", msg: "Invite sent" });
      break;
    }
  }
}
function onDisconnect(conn) {
  if (!conn.playerId || conn.replaced) return;
  adminCounters.disconnects++;
  adminLog("info", "disconnect uid " + conn.playerId +
    (conn.room ? " room " + conn.room.code : ""));
  if (clients.get(conn.playerId) === conn) clients.delete(conn.playerId);
  const room = conn.room;
  if (room) {
    const p = room.players.get(conn.playerId);
    if (p && room.started && p.alive) {
      /* grace window: network drop / app restart rejoins the
         same match with server hp/knocked intact */
      broadcastRoom(room, roomView(room));
      p.graceTimer = setTimeout(() => {
        if (!clients.has(conn.playerId) &&
            room.players.has(conn.playerId)) {
          killPlayer(room, p, null, "DISCONNECTED");
          room.players.delete(conn.playerId);
          if (room.players.size === 0) { rooms.delete(room.code);
            adminLog("info", "room " + room.code + " ended (empty)"); }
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
        catch (e) { noteFailure("error", "handle error (" +
          (msg && msg.t) + "): " + (e && e.message || e)); }
      }
    }
  }
}

/* ---------- HTTP: health + status page ---------- */
/* ---------- admin endpoints (v2.2, read-only) ----------
   No password hash/salt, email, googleSub, sessions, reset hash or
   device token hash is ever included. Stats are extracted from the
   cloud-save blob only when present (null when absent, never faked).
   Real save shape: acc.save = {v, save:{coins, sCoins, playerXp,
   stats:{matches,wins,kills,...}, ...}, layout, view}; level uses
   the game's own formula min(100, floor(sqrt(playerXp/100))+1). */
function sendJson(res, obj) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}
function numOrNull(v) {
  return (typeof v === "number" && Number.isFinite(v)) ? v : null;
}
function pickNum() {
  for (let i = 0; i < arguments.length; i++) {
    const n = numOrNull(arguments[i]);
    if (n !== null) return n;
  }
  return null;
}
function saveStats(acc) {
  const out = { level: null, xp: null, wins: null, kills: null,
    matches: null, coins: null, sCoins: null };
  const blob = acc && acc.save;
  if (!blob || typeof blob !== "object") return out;
  const inner = (blob.save && typeof blob.save === "object")
    ? blob.save : blob;
  const stats = (inner.stats && typeof inner.stats === "object")
    ? inner.stats
    : ((blob.stats && typeof blob.stats === "object") ? blob.stats : {});
  const profile = (inner.profile && typeof inner.profile === "object")
    ? inner.profile
    : ((blob.profile && typeof blob.profile === "object")
      ? blob.profile : {});
  out.xp = pickNum(inner.playerXp, inner.xp, profile.xp, blob.xp,
    stats.xp);
  out.level = pickNum(inner.level, profile.level, blob.level);
  if (out.level === null && out.xp !== null)
    out.level = Math.min(100, Math.floor(Math.sqrt(out.xp / 100)) + 1);
  out.wins = pickNum(stats.wins, inner.wins, profile.wins);
  out.kills = pickNum(stats.kills, inner.kills, profile.kills);
  out.matches = pickNum(stats.matches, inner.matches);
  out.coins = pickNum(inner.coins, blob.coins);
  out.sCoins = pickNum(inner.sCoins, inner.scoins, blob.sCoins,
    blob.scoins);
  return out;
}
function failuresView() {
  return {
    totalErrors: adminCounters.totalErrors,
    authFailures: adminCounters.authFailures,
    emailFailures: adminCounters.emailFailures,
    emailSent: adminCounters.emailSent,
    disconnects: adminCounters.disconnects,
    authSuccess: adminCounters.authSuccess,
    registrations: adminCounters.registrations,
    lastFailure: adminCounters.lastFailure,
    startedAt
  };
}
function adminStats() {
  const accs = Object.values(store.accounts);
  let playersInMatch = 0;
  clients.forEach((c) => { if (c.room && c.room.started) playersInMatch++; });
  return {
    ok: true, game: "last-zone", role: ROLE, version: VERSION,
    caps: CAPS,
    uptimeSec: Math.round((now() - startedAt) / 1000),
    startedAt, serverTime: now(),
    playersOnline: clients.size,
    playersInMatch,
    lastActivityAt: lastActivityAt(),
    lastHelloAt,
    rooms: rooms.size,
    roomList: [...rooms.values()].map((room) => ({
      code: room.code, mode: room.mode, map: room.map,
      started: !!room.started, players: room.players.size,
      alive: roomAlive(room), host: room.hostId,
      hostName: (store.accounts[store.uidAccount[room.hostId]] || {})
        .username || (store.players[room.hostId] || {}).name || null
    })),
    registeredAccounts: accs.length,
    totalPlayersEver: Object.keys(store.players).length,
    totalPlayersEverNote: "device/guest UIDs that have ever connected " +
      "(includes registered accounts' UIDs); not an install count",
    googleLinked: accs.filter((a) => a && a.googleSub).length,
    cloudSaves: accs.filter((a) => a && a.save).length,
    persistent: DATA_FILE.indexOf("/data") === 0,
    memory: process.memoryUsage(),
    node: process.version,
    failures: failuresView(),
    lastError: adminCounters.lastFailure
  };
}
/* ---------- inventory extraction from cloud save (v2.3) ----------
   The save blob shape varies by game version, so look for owned-
   item sections under likely keys in the blob / inner save /
   profile. Output is sanitised + capped: never password hashes,
   email, googleSub, session/reset tokens, redeem codes, or the
   raw save blob. */
/* save key -> friendly section name (game save uses ownedX keys) */
const INVENTORY_KEY_MAP = {
  owned: "owned", inventory: "inventory", items: "items",
  characters: "characters", ownedChars: "characters",
  ownedCharacters: "characters", heroes: "heroes",
  pets: "pets", ownedPets: "pets",
  emotes: "emotes", ownedEmotes: "emotes",
  outfits: "outfits", ownedOutfits: "outfits",
  wear: "wear", ownedWear: "wear",
  skins: "skins", ownedSkins: "skins",
  suits: "suits", ownedSuits: "suits",
  vehicleSkins: "vehicleSkins", ownedVehicleSkins: "vehicleSkins",
  avatars: "avatars", ownedAvatars: "avatars",
  parachutes: "parachutes", ownedChutes: "parachutes",
  ownedParachutes: "parachutes",
  maps: "maps", ownedMaps: "maps",
  wardrobe: "wardrobe", weapons: "weapons", ownedWeapons: "weapons",
  vehicles: "vehicles", ownedVehicles: "vehicles",
  collection: "collection", unlocked: "unlocked",
  equipped: "equipped", equippedWear: "equippedWear",
  guns: "guns", ownedGuns: "guns", melee: "melee",
  passes: "passes", rewards: "rewards"
};
const INVENTORY_KEYS = Object.keys(INVENTORY_KEY_MAP);
const SENSITIVE_KEY = /pass|hash|salt|token|session|email|google|reset|secret|code/i;
function safeScalar(v) {
  if (typeof v === "string") return v.slice(0, 80);
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "boolean") return v;
  return null;
}
function safeEntry(v) {
  const sc = safeScalar(v);
  if (sc !== null) return sc;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const out = {};
    ["id", "name", "type", "key", "title", "count", "qty", "level",
     "rarity", "equipped", "owned"].forEach((k) => {
      if (k in v) { const sv = safeScalar(v[k]); if (sv !== null) out[k] = sv; }
    });
    if (Object.keys(out).length) return out;
    /* unknown object shape: keep its safe scalar fields, capped */
    for (const k of Object.keys(v).slice(0, 12)) {
      if (SENSITIVE_KEY.test(k)) continue;
      const sv = safeScalar(v[k]);
      if (sv !== null) out[String(k).slice(0, 40)] = sv;
    }
    return Object.keys(out).length ? out : null;
  }
  return null;
}
function safeSection(v) {
  if (Array.isArray(v)) {
    const out = [];
    for (const e of v.slice(0, 200)) {
      const se = safeEntry(e);
      if (se !== null) out.push(se);
    }
    return out;
  }
  if (v && typeof v === "object") {
    const out = {};
    let n = 0;
    for (const k of Object.keys(v)) {
      if (n >= 200) break;
      if (SENSITIVE_KEY.test(k)) continue;
      const se = Array.isArray(v[k]) ? safeSection(v[k]) : safeEntry(v[k]);
      if (se !== null) { out[String(k).slice(0, 60)] = se; n++; }
    }
    return out;
  }
  return safeScalar(v);
}
function sectionCount(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === "object") {
    const vals = Object.values(v);
    if (vals.some((x) => Array.isArray(x)))
      return vals.reduce((n, x) => n + sectionCount(x), 0);
    return Object.keys(v).length;
  }
  return v === null || v === undefined ? 0 : 1;
}
function extractInventory(acc) {
  const inv = {};
  const blob = acc && acc.save;
  if (!blob || typeof blob !== "object") return inv;
  const inner = (blob.save && typeof blob.save === "object")
    ? blob.save : blob;
  const containers = [inner, blob,
    (inner.profile && typeof inner.profile === "object") ? inner.profile : null,
    (blob.profile && typeof blob.profile === "object") ? blob.profile : null,
    (inner.inventory && typeof inner.inventory === "object" &&
     !Array.isArray(inner.inventory)) ? inner.inventory : null,
    (inner.owned && typeof inner.owned === "object" &&
     !Array.isArray(inner.owned)) ? inner.owned : null,
    (blob.owned && typeof blob.owned === "object" &&
     !Array.isArray(blob.owned)) ? blob.owned : null
  ].filter(Boolean);
  for (const key of INVENTORY_KEYS) {
    for (const c of containers) {
      if (c === inner.inventory && key === "inventory") continue;
      if (key in c && c[key] !== null && c[key] !== undefined) {
        const sec = safeSection(c[key]);
        const outKey = INVENTORY_KEY_MAP[key] || key;
        if (sec !== null && sectionCount(sec) > 0 &&
            sectionCount(inv[outKey]) === 0) { inv[outKey] = sec; break; }
        if (sec !== null && !(outKey in inv)) inv[outKey] = sec;
      }
    }
  }
  /* equipped character/pet/outfit wherever the save keeps them */
  const eq = {};
  const eqKeys = { character: ["equippedCharacter", "character",
      "hero", "equippedHero"],
    pet: ["equippedPet", "pet"],
    outfit: ["equippedOutfit", "outfit", "suit", "equippedSuit"],
    weapon: ["equippedWeapon", "weapon", "gun"],
    avatar: ["equippedAvatar", "avatar"] };
  for (const slot of Object.keys(eqKeys)) {
    for (const c of containers) {
      let found = false;
      for (const k of eqKeys[slot]) {
        if (k in c) {
          const sv = safeEntry(c[k]);
          if (sv !== null && sv !== "") { eq[slot] = sv; found = true; break; }
        }
      }
      if (found) break;
    }
  }
  /* wrapper sections (owned:{characters:[...]}) duplicate the
     top-level sections extracted from them — keep only one copy */
  for (const wrap of ["owned", "inventory"]) {
    if (inv[wrap] && typeof inv[wrap] === "object" &&
        !Array.isArray(inv[wrap]) &&
        Object.keys(inv[wrap]).some((k) => k in inv && k !== wrap))
      delete inv[wrap];
  }
  for (const k of Object.keys(inv))
    if (k !== "equipped" && sectionCount(inv[k]) === 0) delete inv[k];
  if (Object.keys(eq).length)
    inv.equipped = Object.assign({}, inv.equipped &&
      typeof inv.equipped === "object" && !Array.isArray(inv.equipped)
      ? inv.equipped : {}, eq);
  return inv;
}
function inventoryCount(inv) {
  let n = 0;
  for (const k of Object.keys(inv || {}))
    if (k !== "equipped" && k !== "equippedWear") n += sectionCount(inv[k]);
  return n;
}
function historyView(target, limit) {
  const hist = target && Array.isArray(target.history)
    ? target.history : [];
  /* newest first, capped */
  return hist.slice(-limit).reverse().map((e) => ({
    ts: e.ts || null, type: e.type || "", detail: e.detail || ""
  }));
}
function adminPlayerView(uid, historyLimit) {
  const user = store.uidAccount[uid];
  const acc = user ? store.accounts[user] : null;
  const guest = store.players[uid] || {};
  if (!acc && !store.players[uid]) return null;
  const conn = clients.get(uid);
  const createdAt = acc ? (acc.created || null) : null;
  const firstSeen = guest.firstSeen || createdAt || guest.seen || null;
  const lastLoginAt = acc ? (acc.lastLoginAt || null) : null;
  const lastSeen = guest.seen || null;
  const lastActivityAt = Math.max(lastLoginAt || 0, lastSeen || 0,
    createdAt || 0, firstSeen || 0) || null;
  const inv = acc ? extractInventory(acc) : {};
  return Object.assign({
    username: acc ? acc.username : (guest.name || uid),
    uid, registered: !!acc,
    googleLinked: !!(acc && acc.googleSub),
    online: !!conn,
    inMatch: !!(conn && conn.room && conn.room.started),
    room: conn && conn.room ? conn.room.code : null,
    roomCode: conn && conn.room ? conn.room.code : null,
    roomMode: conn && conn.room ? conn.room.mode : null,
    roomMap: conn && conn.room ? conn.room.map : null,
    roomStarted: !!(conn && conn.room && conn.room.started),
    lastSeen, createdAt, firstSeen, lastLoginAt,
    loginCount: acc ? (acc.loginCount || 0) : 0,
    lastActivityAt,
    isNew: !!((createdAt || firstSeen) &&
      now() - (createdAt || firstSeen) < 7 * 24 * 3600 * 1000),
    hasCloudSave: !!(acc && acc.save),
    saveRev: acc ? (acc.saveRev || 0) : 0,
    saveAt: acc ? (acc.saveAt || null) : null,
    inventory: inv,
    inventoryCount: inventoryCount(inv),
    history: historyView(acc || guest, historyLimit || 50)
  }, acc ? saveStats(acc) : { level: null, xp: null, wins: null,
    kills: null, matches: null, coins: null, sCoins: null });
}

function adminPlayers() {
  const uids = new Set();
  for (const key of Object.keys(store.accounts)) {
    const acc = store.accounts[key];
    if (acc && acc.uid) uids.add(acc.uid);
  }
  for (const uid of Object.keys(store.players)) uids.add(uid);
  const players = [...uids]
    .map((uid) => adminPlayerView(uid, 50))
    .filter(Boolean)
    .sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const d = (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
      if (d) return d;
      return String(a.username).localeCompare(String(b.username));
    });
  return { ok: true, version: VERSION, serverTime: now(),
    total: players.length, count: players.length,
    online: players.filter((pl) => pl.online).length, players };
}

/* Google login polling handoff: Chrome completes sign-in, game polls.
   In-memory only, 5-min expiry, token handed out exactly once. */
const pendingAuth = new Map();
function validAuthState(st){return typeof st==="string"&&/^[A-Za-z0-9_-]{16,64}$/.test(st);}
function prunePendingAuth(){const t=now();for(const [k,v] of pendingAuth)if(!v||v.exp<=t)pendingAuth.delete(k);}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  let pathname = req.url, query = new URLSearchParams();
  try {
    const u = new URL(req.url, "http://localhost");
    pathname = u.pathname; query = u.searchParams;
  } catch (e) { /* keep raw req.url */ }
  if (pathname === "/admin/stats") { sendJson(res, adminStats()); return; }
  if (pathname === "/admin/players") {
    sendJson(res, adminPlayers()); return;
  }
  if (pathname === "/admin/player") {
    const uid = cleanUid(query.get("uid") || "");
    const view = uid ? adminPlayerView(uid, HISTORY_CAP) : null;
    if (!view) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "player not found",
        serverTime: now() }));
      return;
    }
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      player: view });
    return;
  }
  if (pathname === "/admin/logs") {
    /* newest first; ?level=info|warn|error, ?limit=1..200 (default 100) */
    const level = query.get("level");
    let limit = parseInt(query.get("limit") || "100", 10);
    if (!Number.isFinite(limit)) limit = 100;
    limit = Math.max(1, Math.min(200, limit));
    let logs = adminLogs.slice().reverse();
    if (level === "info" || level === "warn" || level === "error")
      logs = logs.filter((l) => l.level === level);
    logs = logs.slice(0, limit);
    sendJson(res, { ok: true, count: logs.length, logs });
    return;
  }
  if (pathname === "/admin/failures") {
    sendJson(res, Object.assign({ ok: true }, failuresView(), {
      uptimeSec: Math.round((now() - startedAt) / 1000),
      restarts: null,
      note: "counters and logs are in-memory since process start; " +
        "restarts are not tracked across processes"
    }));
    return;
  }
  if (pathname === "/version") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true, game: "last-zone",
      latestVersion: process.env.LATEST_GAME_VERSION || "4.3.0",
      updateUrl: process.env.UPDATE_URL || "",
      message: process.env.UPDATE_MESSAGE || "A new update is available. Please update Last Zone to the latest version."
    }));
    return;
  }

  if (pathname === "/privacy") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Last Zone Privacy Policy</title>
<body style="font-family:system-ui;background:#101613;color:#e8f0e4;padding:32px;max-width:720px;margin:auto;line-height:1.6">
<h1>Last Zone — Privacy Policy</h1>
<p>Last Zone is a battle royale game. When you sign in with Google, we receive your Google account ID, email address and name only to create and identify your game account. We store your game username, progress, coins, purchases and settings so they can be restored on your devices.</p>
<p>We do not sell your personal data. We do not access your Gmail, Drive, contacts or photos. Passwords are stored hashed, never in plain text.</p>
<p>To delete your account and data, contact the developer through the game support channel and we will remove your account data.</p>
<p>Last updated: 24 December 2026.</p></body>`);
    return;
  }
  if (pathname === "/auth/complete" && req.method === "POST") {
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c; if (body.length > 8192) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || !validAuthState(d.state) ||
          typeof d.idToken !== "string" || d.idToken.length < 20 ||
          d.idToken.length > 4096) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad request" }));
        return;
      }
      prunePendingAuth();
      pendingAuth.set(d.state, { idToken: d.idToken, exp: now() + 5 * 60 * 1000 });
      sendJson(res, { ok: true });
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/auth/poll") {
    const st = query.get("state") || "";
    if (!validAuthState(st)) { sendJson(res, { ok: false, pending: false }); return; }
    const rec = pendingAuth.get(st);
    if (!rec) { sendJson(res, { ok: false, pending: true }); return; }
    pendingAuth.delete(st); /* one-time handout */
    if (rec.exp <= now()) { sendJson(res, { ok: false, expired: true }); return; }
    sendJson(res, { ok: true, idToken: rec.idToken });
    return;
  }
  if (pathname === "/auth/google") {
    const cid = process.env.GOOGLE_CLIENT_ID || "";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Last Zone — Google Sign-In</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<script src="https://accounts.google.com/gsi/client" async defer></script>
<body style="font-family:system-ui;background:#101613;color:#e8f0e4;padding:32px;text-align:center">
<h1>LAST ZONE</h1><p>Sign in with Google to continue</p>
<div id="g_id_onload" data-client_id="${cid}" data-callback="onCred" data-auto_prompt="false"></div>
<div class="g_id_signin" data-type="standard" data-size="large" data-theme="filled_black" data-text="continue_with" data-shape="pill"></div>
<p id="msg"></p>
<p><a id="back" href="#" style="display:none;background:#f5b301;color:#111;
padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:700">
RETURN TO GAME</a></p>
<script>
function onCred(r){
  document.getElementById('msg').textContent='Signed in. Returning to game...';
  try{
    var st=new URLSearchParams(location.search).get('state');
    if(st) fetch('/auth/complete',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({state:st,idToken:r.credential})}).catch(function(){});
  }catch(e){}
  try{ localStorage.setItem('lastzone-google-token',r.credential); }catch(e){}
  if(window.opener){
    /* desktop popup: hand the token back to the game window */
    try{ window.opener.postMessage({type:'lastzone-google',idToken:r.credential},'*'); }catch(e){}
    setTimeout(function(){ try{window.close();}catch(e){} },800);
  }else{
    /* phone: this page runs in the real browser (Google blocks
       sign-in inside app WebViews), so deep-link back into the
       app with the token. Button is the fallback if the browser
       blocks the automatic redirect. */
    var deep='lastzone://auth?idToken='+encodeURIComponent(r.credential);
    var b=document.getElementById('back');
    b.href=deep; b.style.display='inline-block';
    setTimeout(function(){ location.href=deep; },400);
  }
}
</script></body>`);
    return;
  }
  if (pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true, game: "last-zone", role: ROLE, version: VERSION,
      caps: CAPS, rooms: rooms.size, playersOnline: clients.size,
      accounts: Object.keys(store.accounts).length,
      persistent: DATA_FILE.indexOf("/data") === 0,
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
<p>Accounts + cloud save + party play in Classic / Quick / Long Shot /
TDM on every map. The game connects to this server automatically.</p>
<p>Data file: <code>${DATA_FILE}</code> — on Railway attach a Volume
at <code>/data</code> so accounts survive redeploys.</p>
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
  adminLog("info", "server started v" + VERSION + " role " + ROLE +
    " port " + PORT + " persistent " + (DATA_FILE.indexOf("/data") === 0) +
    " accounts " + Object.keys(store.accounts).length +
    " playersEver " + Object.keys(store.players).length);
  console.log(`LAST ZONE ${ROLE} server on ws://${HOST}:${PORT}  health http://${HOST}:${PORT}/health`);
});
