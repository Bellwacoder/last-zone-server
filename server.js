#!/usr/bin/env node
// Redeploy 2027-01-01: Railway deployment gayab (404), server wapas ON karne ke liye.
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
     /admin/failures. v2.4: admin broadcast messages —
     POST/GET/DELETE /admin/messages (ADMIN_TOKEN env required),
     public GET /messages?category=rewards|event|notice for the
     game inbox, persisted in DATA_FILE. v2.5: redeem codes +
     item catalog — owner adds codes/items from GRENYTE Admin
     (POST/GET/DELETE /admin/redeem-codes, /admin/items,
     ADMIN_TOKEN), game verifies codes ONLY on the server
     (POST /redeem; no code/amount logic in the game file) and
     syncs the catalog publicly (GET /items). Codes are stored
     hashed, never in plain text. v2.3: per-player history
     (last 100 events,
     persisted), lastLoginAt/loginCount, inventory extracted from
     the cloud save; players sorted online-first, then most recent
     activity, so new logins surface at the top. Billboard photo:
     admin uploads one JPG/PNG (POST /admin/billboard, ADMIN_TOKEN,
     base64 JSON or multipart, max 2 MB); the game polls public
     GET /billboard-info and fetches GET /billboard-image?v=<updated_at>
     (ETag + immutable cache when v matches). DELETE /admin/billboard
     removes it back to the game default. Photo file lives next to
     DATA_FILE (same persistent volume), metadata in the store.
     Lobby music: admin uploads one MP3/OGG/WAV + volume 0-100
     (POST /admin/lobby-music, ADMIN_TOKEN, base64 JSON or
     multipart/raw, max 10 MB); the game polls public
     GET /lobby-music-info and fetches
     GET /lobby-music-file?v=<updated_at> (ETag + immutable cache
     when v matches). DELETE /admin/lobby-music removes it back
     to the game default music at the default volume. Music file
     lives next to DATA_FILE (same persistent volume), metadata
     in store.lobbyMusic.
   ============================================================ */
"use strict";
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const GameConfig = require("./game_config.js");
const RankSystem = require("./rank_system.js");
const Fcm = require("./fcm.js");
const RestrictedNames = require("./restricted_names.js");

const PORT = parseInt(process.env.PORT || "8787", 10);
const HOST = process.env.HOST || "0.0.0.0";
const ROLE = (process.env.ROLE || "primary").toLowerCase();
const DATA_FILE = process.env.DATA_FILE ||
  (fs.existsSync("/data")
    ? "/data/last-zone-data.json"
    : path.join(__dirname, "data-" + ROLE + ".json"));
const MAX_ROOM = 4; /* one squad */
const GRACE_MS = 120000; /* reconnect window mid-match (network drop) */
const VERSION = "2.45.0";
/* Knockdown bleed-out (owner 30 Dec 2026): PUBG Mobile rate —
   1st knock 120s, 2nd 77s, 3rd 50s, 4th 35s, 5th+ 21s.
   Client knock_bleed.gd me wahi table hai; bleed = bacha samay
   (second), client use laal bar 0..100 me badalta hai. */
const KNOCK_BLEED_SECONDS = [120, 77, 50, 35, 21];
function knockBleedSeconds(count) {
  const i = Math.max(0, Math.min(KNOCK_BLEED_SECONDS.length - 1,
    (count | 0) - 1));
  return KNOCK_BLEED_SECONDS[i];
}
function startKnock(e) {
  e.knocked = true;
  e.knockCount = (e.knockCount | 0) + 1;
  e.bleed = knockBleedSeconds(e.knockCount);
}
const CAPS = ["auth", "cloud", "authdmg", "party", "voice", "google", "reset", "admin", "messages", "worldchat", "redeem", "catalog", "control", "events", "bans", "mailbox", "matchmaking70", "store", "missions", "pass", "leaderboard", "spectate", "avatar", "fcm", "servermode", "passconfig", "gameconfig", "suspend", "gaminguid", "matchmakingpool", "billboard", "adminstats", "lobbymusic", "mailinbox", "frienddm", "giftcoins", "matchhistory", "equippedsync", "tdm4v4", "rankedflag", "anticheat", "zoneauth", "communitychat", "contentupdate", "matchsim",
  "earlyleaver", "merit", "rejoinpopup", "fcmpush", "sociallinks", "rejoinleaderboard", "ranksystem", "rankrewards", "offlinepush", "teammateinspect", "newmaplaunch", "match70", "modecounts", "weaponswap", "zonefix", "hudcloud", "relayfix", "hudlastupload", "matchid", "crashreport", "historymatchid", "stacktrace", "websiteanalytics","websiteanalytics2","playerdata","playercrashes","voicereport","playerreport","bugreport","englishnickname","bugdetail","restrictednickname","autobugreport","referral","starttimer5","watchads", "defaultbalance5"];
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
  accounts: {}, uidAccount: {}, names: {}, adminMessages: [],
  worldChat: [], communityChat: [], redeemCodes: [], catalogItems: [],
  bans: {}, mutes: {}, gameControl: null, events: [],
  playerMailbox: {}, audit: [], matchHistory: {}, crashReports: [],
  siteVisits: [], playerData: {}, playerEvents: [],
  voiceReports: [], referrals: { byUid: {}, codes: {} },
  watchAds: { byUid: {}, sessions: {}, transactions: {},
    globalByUid: {}, globalTransactions: {} } };
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  if (raw && typeof raw === "object") store = Object.assign(store, raw);
  if (!Array.isArray(store.adminMessages)) store.adminMessages = [];
  if (!Array.isArray(store.worldChat)) store.worldChat = [];
  if (!Array.isArray(store.communityChat)) store.communityChat = [];

  if (!Array.isArray(store.redeemCodes)) store.redeemCodes = [];
  if (!Array.isArray(store.catalogItems)) store.catalogItems = [];
  if (!Array.isArray(store.events)) store.events = [];
  if (!Array.isArray(store.audit)) store.audit = [];
  if (!Array.isArray(store.crashReports)) store.crashReports = [];
  if (!Array.isArray(store.siteVisits)) store.siteVisits = [];
  if (!store.playerData || typeof store.playerData !== "object" || Array.isArray(store.playerData)) store.playerData = {};
  if (!Array.isArray(store.playerEvents)) store.playerEvents = [];
  if (!Array.isArray(store.voiceReports)) store.voiceReports = [];
  if (!store.referrals || typeof store.referrals !== "object" ||
      Array.isArray(store.referrals))
    store.referrals = { byUid: {}, codes: {} };
  if (!store.referrals.byUid || typeof store.referrals.byUid !== "object")
    store.referrals.byUid = {};
  if (!store.referrals.codes || typeof store.referrals.codes !== "object")
    store.referrals.codes = {};
  if (!store.watchAds || typeof store.watchAds !== "object" ||
      Array.isArray(store.watchAds))
    store.watchAds = { byUid: {}, sessions: {}, transactions: {},
      globalByUid: {}, globalTransactions: {} };
  ["byUid", "sessions", "transactions", "globalByUid",
   "globalTransactions"].forEach((k) => {
    if (!store.watchAds[k] || typeof store.watchAds[k] !== "object" ||
        Array.isArray(store.watchAds[k])) store.watchAds[k] = {};
  });
  ["bans", "mutes", "playerMailbox", "matchHistory"].forEach((k) => {
    if (!store[k] || typeof store[k] !== "object" || Array.isArray(store[k]))
      store[k] = {};
  });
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
  return String(n || "PLAYER").trim()
    .replace(/[^\w \-]/g, "").slice(0, 16) || "PLAYER";
}
/* ---------- unique nicknames (v2.9.0, owner order) ----------
   Atomic registry store.names[lowercase] = uid (single-threaded
   check+claim, case-insensitive, trimmed, 3-16 English letters
   only — boss order 2 Jan 2027, number/symbol/Hindi band).
   Deleted account names stay in
   store.reservedNames for 90 days, then freed lazily.
   Guest default GrenytePlayer -> GrenytePlayer2, 3, ... */
/* Boss order 2 Jan 2027: galat/restricted naam ho ya pehle
   se kisi aur ke paas wala, player ko notice hamesha ek hi
   — THIS NAME IS NOT AVAILABLE. */
const NAME_TAKEN_MSG = "THIS NAME IS NOT AVAILABLE";
/* login usernames being registered right now (async hash
   window); nickname registry is separate, new accounts
   start with nickname null */
const pendingUsernames = new Set();
const NAME_RESERVE_MS = 90 * 24 * 3600 * 1000;
function normalizeNickname(n) {
  const s = String(n || "").trim();
  return /^[A-Za-z]{3,16}$/.test(s) ? s : null;
}
/* Restricted nickname system (boss order 2 Jan 2027): asal
   shabd restricted_names.js me (2,787), akshar-badle roop
   normalize se pakde jate hain — dohre akshar ek, rn=m,
   vv=w, cl=d, i/l badli, awaaz-badli (ph=f, c=k, z=j, v=b,
   q=g, bh/ch/dh/gh/jh/kh/sh/th ka h gayab). Lambe shabd
   (normalize 5+) naam me kahin bhi, chhote sirf shuru/
   aakhir/poora naam — Assassin/Classic/Kumar jaise saaf
   naam whitelist se bachte hain. Game me bilkul wahi system
   hai; server aakhri faisla hai, phone chaalaki se bhi
   galat naam nahi banega. Kaunsa shabd pakda, player ko
   kabhi mat batao. */
const NAME_NOT_ALLOWED_MSG = "THIS NAME IS NOT AVAILABLE";
function nicknameNormalize(s) {
  let t = String(s || "").toLowerCase()
    .replace(/rn/g, "m").replace(/vv/g, "w")
    .replace(/cl/g, "d").replace(/ph/g, "f");
  let out = "";
  for (const ch0 of t) {
    let ch = ch0;
    if (ch === "h" && out &&
        "bcdgjkst".includes(out[out.length - 1]))
      continue;
    if (ch === "c") ch = "k";
    else if (ch === "z") ch = "j";
    else if (ch === "v") ch = "b";
    else if (ch === "q") ch = "g";
    if (out && out[out.length - 1] === ch) continue;
    out += ch;
  }
  return out;
}
const RESTRICTED_NORM = [];
const RESTRICTED_RAW_SHORT = [];
{
  const seen = new Set();
  for (const w of RestrictedNames.WORDS.split(" ").filter(Boolean)) {
    const n = nicknameNormalize(w);
    if (n.length >= 2 && !seen.has(n)) {
      seen.add(n); RESTRICTED_NORM.push(n);
    }
    if (w.length <= 4) RESTRICTED_RAW_SHORT.push(w);
  }
}
const RESTRICTED_WHITELIST =
  RestrictedNames.WHITELIST.split(" ").filter(Boolean);
function restrictedForm(n, raw) {
  for (const b of RESTRICTED_NORM) {
    if (b.length >= 5) {
      if (n.includes(b)) return true;
    } else if (b.length === 4) {
      if (n === b || n.startsWith(b) || n.endsWith(b))
        return true;
    } else if (b.length === 3) {
      if (n === b || n.startsWith(b)) return true;
    }
  }
  for (const w of RESTRICTED_RAW_SHORT)
    if (raw === w || raw.startsWith(w) || raw.endsWith(w))
      return true;
  return false;
}
function nicknameRestricted(raw) {
  const low = String(raw || "").trim().toLowerCase();
  for (const w of RESTRICTED_WHITELIST) {
    if (low === w) return false;
    if (low.startsWith(w)) {
      const rest = low.slice(w.length);
      return rest.length >= 3
        ? nicknameRestricted(rest) : false;
    }
  }
  const variants = new Set([low]);
  for (let i = 0; i < low.length; i++) {
    if (low[i] === "i")
      variants.add(low.slice(0, i) + "l" + low.slice(i + 1));
    else if (low[i] === "l")
      variants.add(low.slice(0, i) + "i" + low.slice(i + 1));
  }
  for (const v of variants)
    if (restrictedForm(nicknameNormalize(v), v)) return true;
  return false;
}
function reservedNames() {
  if (!store.reservedNames ||
      typeof store.reservedNames !== "object" ||
      Array.isArray(store.reservedNames))
    store.reservedNames = {};
  return store.reservedNames;
}
function nameTaken(name, uid) {
  const key = String(name || "").trim().toLowerCase();
  if (!key) return false;
  const owner = store.names[key];
  if (owner && owner !== uid) return true;
  const reserved = reservedNames()[key];
  if (reserved) {
    if (reserved.until && reserved.until <= now()) {
      delete store.reservedNames[key]; saveStore();
    } else if (reserved.uid !== uid) return true;
  }
  return false;
}
function defaultGuestName(uid) {
  for (const k of Object.keys(store.names))
    if (store.names[k] === uid)
      return (store.players[uid] || {}).name || k;
  if (!nameTaken("GrenytePlayer", uid)) return "GrenytePlayer";
  for (let n = 1; ; n++) {
    let suffix = "", x = n;
    while (x > 0) { x--; suffix = String.fromCharCode(65 + (x % 26)) + suffix; x = Math.floor(x / 26); }
    const cand = "GrenytePlayer" + suffix;
    if (!nameTaken(cand, uid)) return cand;
  }
}
/* Boot-time name: never fails. Default/empty -> unique guest
   default; explicit taken name -> UID suffix (profile change
   via set_name rejects instead, see tryClaimName). */
function uniqueName(desired, uid) {
  const raw = String(desired || "").trim();
  if (!raw || /^(player|grenyteplayer)$/i.test(raw) ||
      nicknameRestricted(raw))
    return defaultGuestName(uid);
  let base = cleanName(raw).replace(/\s+/g, "_");
  if (!nameTaken(base, uid)) return base;
  let cand = base.slice(0, 11) + "_" + String(uid).slice(-4);
  let n = 2;
  while (nameTaken(cand, uid)) {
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
  const reserved = reservedNames()[name.toLowerCase()];
  if (reserved && reserved.uid === uid)
    delete store.reservedNames[name.toLowerCase()];
}
/* Strict claim for account creation / profile change / admin
   rename: invalid or taken -> error, old name freed on success
   (claimName drops the uid's previous registry entry). */
function tryClaimName(name, uid) {
  const clean = normalizeNickname(name);
  if (!clean)
    return { ok: false, code: "invalid_name",
      msg: "Name must be 3-16 English letters only" };
  if (nicknameRestricted(clean))
    return { ok: false, code: "name_not_allowed",
      msg: NAME_NOT_ALLOWED_MSG };
  if (nameTaken(clean, uid))
    return { ok: false, code: "name_taken", msg: NAME_TAKEN_MSG };
  claimName(clean, uid);
  saveStore();
  return { ok: true, name: clean };
}
function nicknameAvailability(name, uid) {
  const want = normalizeNickname(name);
  if (!want)
    return { name: String(name || "").trim(), available: false,
      reason: "invalid", code: "invalid_name",
      msg: "Name must be 3-16 English letters only" };
  if (nicknameRestricted(want))
    return { name: want, available: false,
      reason: "not_allowed", code: "name_not_allowed",
      msg: NAME_NOT_ALLOWED_MSG };
  if (nameTaken(want, uid || null))
    return { name: want, available: false, reason: "taken",
      code: "name_taken", msg: NAME_TAKEN_MSG };
  return { name: want, available: true, reason: "available",
    code: null, msg: "" };
}
const nameCheckHits = new Map();
function nameCheckRateOk(req) {
  const ip = String((req.socket &&
    req.socket.remoteAddress) || "?");
  const t = now();
  const arr = (nameCheckHits.get(ip) || [])
    .filter((x) => t - x < 60000);
  if (arr.length >= 120) { nameCheckHits.set(ip, arr); return false; }
  arr.push(t); nameCheckHits.set(ip, arr);
  if (nameCheckHits.size > 5000) nameCheckHits.clear();
  return true;
}
function reserveDeletedNames(uid, names) {
  const reserved = reservedNames();
  for (const name of names) {
    if (!name) continue;
    reserved[String(name).trim().toLowerCase()] =
      { name: String(name).trim(), uid,
        until: now() + NAME_RESERVE_MS };
  }
  for (const k of Object.keys(store.names))
    if (store.names[k] === uid) delete store.names[k];
  saveStore();
}
/* Migration: existing duplicates keep first in creation order,
   later duplicates get a numeric suffix (login username never
   changes, only nickname). Registry rebuilt from canonical
   names; reserved (deleted) names stay reserved. */
(function migrateNicknames() {
  const entries = [];
  const seenUid = new Set();
  for (const acc of Object.values(store.accounts || {})) {
    if (!acc || !acc.uid) continue;
    seenUid.add(acc.uid);
    const mirror = (store.players[acc.uid] || {}).name;
    const nick = acc.name ||
      (mirror && mirror !== acc.username ? mirror : null);
    if (!nick) continue; /* no nickname yet: stays null */
    entries.push({ uid: acc.uid, acc, name: nick,
      at: acc.created ||
        (store.players[acc.uid] || {}).firstSeen || 0 });
  }
  for (const uid of Object.keys(store.players || {})) {
    if (seenUid.has(uid)) continue;
    const p = store.players[uid];
    if (p && p.name)
      entries.push({ uid, acc: null, name: p.name,
        at: p.firstSeen || p.seen || 0 });
  }
  entries.sort((a, b) => (a.at - b.at) ||
    String(a.uid).localeCompare(String(b.uid)));
  store.names = {};
  let renamed = 0;
  for (const e of entries) {
    let base = String(e.name || "").trim()
      .replace(/\s+/g, "_").replace(/[^A-Za-z0-9_]/g, "")
      .slice(0, 16);
    if (base.length < 3) base = "GrenytePlayer";
    let final = base;
    if (nameTaken(final, e.uid)) {
      let n = 2;
      do {
        const suffix = String(n++);
        final = base.slice(0, 16 - suffix.length) + suffix;
      } while (nameTaken(final, e.uid));
      renamed++;
    }
    store.names[final.toLowerCase()] = e.uid;
    if (e.acc) e.acc.name = final;
    if (store.players[e.uid]) store.players[e.uid].name = final;
  }
  if (renamed)
    adminLog("info", "nickname migration: " + renamed +
      " duplicate names suffixed, registry " +
      Object.keys(store.names).length + " names");
  saveStore();
})();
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
/* ---------- sequential gaming UID (v2.9.0, owner order) ----------
   Public 8-digit UID: 11111111, 11111112, ... Server is source
   of truth (client random Friend ID is not). Internal uid /
   Firebase UID unchanged. Counter persisted in
   store.gamingUidCounter (next number); index
   store.gamingUids[gaming_uid] = internal uid is kept even
   after account delete, so a deleted UID is never reused.
   Allocation is synchronous (single-threaded) + saveStore, so
   parallel signups cannot duplicate. Existing accounts get
   UIDs in creation order on boot if missing. */
const GAMING_UID_START = 11111111;
function gamingUidIndex() {
  if (!store.gamingUids || typeof store.gamingUids !== "object" ||
      Array.isArray(store.gamingUids))
    store.gamingUids = {};
  return store.gamingUids;
}
function validGamingUid(v) {
  return typeof v === "string" && /^[0-9]{8}$/.test(v) &&
    Number(v) >= GAMING_UID_START;
}
function gamingUidOf(uid) {
  const user = uid ? store.uidAccount[uid] : null;
  const acc = user ? store.accounts[user] : null;
  if (acc && validGamingUid(acc.gaming_uid))
    return acc.gaming_uid;
  const p = store.players[uid];
  return (p && validGamingUid(p.gaming_uid)) ? p.gaming_uid : null;
}
function ensureGamingUid(acc) {
  if (!acc || !acc.uid) return null;
  const index = gamingUidIndex();
  if (validGamingUid(acc.gaming_uid) &&
      (!index[acc.gaming_uid] ||
        index[acc.gaming_uid] === acc.uid)) {
    index[acc.gaming_uid] = acc.uid;
    if (store.players[acc.uid])
      store.players[acc.uid].gaming_uid = acc.gaming_uid;
    return acc.gaming_uid;
  }
  let n = Math.max(GAMING_UID_START,
    Math.floor(Number(store.gamingUidCounter)) || GAMING_UID_START);
  while (index[String(n)]) n++;
  acc.gaming_uid = String(n);
  index[acc.gaming_uid] = acc.uid;
  store.gamingUidCounter = n + 1;
  if (store.players[acc.uid])
    store.players[acc.uid].gaming_uid = acc.gaming_uid;
  saveStore();
  return acc.gaming_uid;
}
/* Guest (Firebase anonymous, no server account) ko bhi sequential
   UID mile (owner phone bug 29 Dec: UID — dikha). Player record
   par save, index me band, kabhi reuse nahi. */
function ensureGamingUidForPlayer(uid) {
  if (!uid) return null;
  const existing = gamingUidOf(uid);
  if (existing) return existing;
  if (!store.players[uid]) store.players[uid] = {};
  const index = gamingUidIndex();
  let n = Math.max(GAMING_UID_START,
    Math.floor(Number(store.gamingUidCounter)) || GAMING_UID_START);
  while (index[String(n)]) n++;
  store.players[uid].gaming_uid = String(n);
  index[String(n)] = uid;
  store.gamingUidCounter = n + 1;
  saveStore();
  return String(n);
}
(function migrateGamingUids() {
  const index = gamingUidIndex();
  let highest = GAMING_UID_START - 1;
  const accounts = Object.values(store.accounts || {})
    .filter((a) => a && a.uid);
  for (const acc of accounts) {
    if (validGamingUid(acc.gaming_uid) &&
        (!index[acc.gaming_uid] ||
          index[acc.gaming_uid] === acc.uid)) {
      index[acc.gaming_uid] = acc.uid;
      highest = Math.max(highest, Number(acc.gaming_uid));
      if (store.players[acc.uid])
        store.players[acc.uid].gaming_uid = acc.gaming_uid;
    }
  }
  for (const g of Object.keys(index))
    if (validGamingUid(g))
      highest = Math.max(highest, Number(g));
  store.gamingUidCounter = Math.max(
    Math.floor(Number(store.gamingUidCounter)) || 0,
    highest + 1, GAMING_UID_START);
  const missing = accounts
    .filter((a) => !validGamingUid(a.gaming_uid) ||
      (index[a.gaming_uid] && index[a.gaming_uid] !== a.uid))
    .sort((a, b) => {
      const ta = a.created ||
        (store.players[a.uid] || {}).firstSeen || 0;
      const tb = b.created ||
        (store.players[b.uid] || {}).firstSeen || 0;
      return (ta - tb) ||
        String(a.username).localeCompare(String(b.username));
    });
  for (const acc of missing) ensureGamingUid(acc);
  if (missing.length)
    adminLog("info", "gaming UID migration: assigned " +
      missing.length + " existing accounts, next " +
      store.gamingUidCounter);
  saveStore();
})();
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
  /* Ranked asal protocol flag hai, sirf Classic par. Map Select ka
     Ranked/Unranked toggle yahin se aata hai; TDM/Quick/Longshot
     hamesha unranked. Purana client flag na bheje to room ka purana
     flag, warna unranked (classic ko ranked maan-na band). */
  let ranked = false;
  if (mode === "classic") {
    if (m && m.ranked !== undefined)
      ranked = m.ranked === true || m.ranked === 1 ||
        m.ranked === "true" || m.ranked === "ranked";
    else if (room) ranked = !!room.ranked;
  }
  return { map, mode, ranked };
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
/* ---------- Match ID (boss order 1 Jan 2027 raat) ----------
   Har match ki pakki unique pehchan: CF-XXXXXX (6 akshar,
   uljhan wale 0/O/1/I nahi). Server banata hai, history
   store me hamesha ke liye rehti hai (takraav check usi
   se), client ko match_start/room_state me milti hai,
   result screen + crash report me wahi ID jaati hai.
   Admin: GET /admin/match?id=CF-XXXXXX (token gate). */
function newMatchId() {
  if (!store.matchHistory || typeof store.matchHistory !== "object")
    store.matchHistory = {};
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let id;
  do {
    id = "CF-";
    for (let i = 0; i < 6; i++)
      id += chars[(Math.random() * chars.length) | 0];
  } while (store.matchHistory[id]);
  return id;
}
function assignMatchId(room, realCount) {
  if (room.matchId) return room.matchId;
  room.matchId = newMatchId();
  store.matchHistory[room.matchId] = {
    id: room.matchId, mode: room.mode, map: room.map,
    ranked: !!room.ranked, server: ROLE,
    startedAt: room.startedAt || now(), finishedAt: null,
    realPlayers: realCount || 0,
    capacity: modeCapacity(room.mode),
    players: [...room.players.values()].map((p) => ({
      uid: p.id, name: p.name, team: p.team || "" })),
    result: null
  };
  /* History had: sabse purane 2000 se zyada na rakho. */
  const keys = Object.keys(store.matchHistory);
  if (keys.length > 2000) {
    keys.sort((a, b) => (store.matchHistory[a].startedAt || 0) -
      (store.matchHistory[b].startedAt || 0));
    keys.slice(0, keys.length - 2000)
      .forEach((k) => delete store.matchHistory[k]);
  }
  saveStore();
  adminLog("info", "match id " + room.matchId + " " + room.mode +
    " room " + room.code);
  return room.matchId;
}
function finishMatchHistory(room, result) {
  if (!room.matchId) return;
  const h = (store.matchHistory || {})[room.matchId];
  if (!h) return;
  h.finishedAt = room.finishedAt || now();
  h.result = result;
  h.players = [...room.players.values()].map((p) => ({
    uid: p.id, name: p.name, team: p.team || "",
    kills: p.kills || 0, deaths: p.deaths || 0,
    placement: p.placement || null }));
  saveStore();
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
    t: "room_state", code: room.code, matchId: room.matchId || "",
    hostId: room.hostId,
    kind: room.kind || "party",
    capacity: room.kind === "match" ? modeCapacity(room.mode) : 4,
    map: room.map, mode: room.mode, ranked: !!room.ranked,
    phase: room.phase || (room.started ? "match" : "lobby"),
    tdmScore: room.tdmScore || { blue: 0, red: 0 },
    tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room), started: room.started,
    seed: room.seed, startAt: room.startAt, serverTime: now(),
    aliveTotal: aliveTotal(room), botsAlive: botsAlive(room),
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, ready: p.ready, alive: p.alive,
      hp: Math.round(p.hp), knocked: !!p.knocked,
      host: p.id === room.hostId, team: p.team || "blue",
      squad: p.squad || 0, gaming_uid: gamingUidOf(p.id) || "",
      avatar: (store.avatars || {})[p.id] || "",
      online: clients.has(p.id), kills: p.kills, deaths: p.deaths || 0,
      placement: p.placement || null
    }))
  };
}
function broadcastRoom(room, obj, exceptId) {
  room.players.forEach((p) => {
    if (p.id !== exceptId) send(clients.get(p.id), obj);
  });
  if (room.spectators) room.spectators.forEach((uid) => {
    if (uid !== exceptId && !room.players.has(uid))
      send(clients.get(uid), obj);
  });
}
function roomAlive(room) {
  let n = 0;
  room.players.forEach((p) => { if (p.alive) n++; });
  return n;
}
/* ---------- modes / phase / zone (server-authoritative) ---------- */
const TDM_CAPACITY = 8;      /* 4v4 */
const TDM_TARGET = 40;       /* first to 40 kills (owner 29 Dec) */
const TDM_DURATION_SEC = 600; /* 10 minute max */
function tdmTimeLeft(room){ if(!room||room.mode!=="tdm"||!room.startedAt) return TDM_DURATION_SEC; return Math.max(0, TDM_DURATION_SEC - Math.floor((now()-room.startedAt)/1000)); }
function armTdmTimer(room){ if(room.mode!=="tdm") return; if(room.tdmTimer) clearTimeout(room.tdmTimer); room.tdmTimer=setTimeout(()=>{ if(room.phase==="finished"||!room.started) return; const b=room.tdmScore.blue, r=room.tdmScore.red; finishTdm(room, b===r?"draw":(b>r?"blue":"red")); }, Math.max(0, tdmTimeLeft(room))*1000); if(room.tdmTimer.unref) room.tdmTimer.unref(); }
/* Har mode me bande alag (boss order 31 Dec 2026 raat:
   OTHERS ke Longshot/Quick me bande kam, har mode me same
   bande zaroori nahi): Classic Ranked/Unranked 70, Quick
   40, Longshot 30 (sniper), TDM 8 (4v4). Kul = real +
   bots fill gap (1 real par 69/39/29/7 bot). Matchmaking
   capacity, botFill, server sim bots, aliveTotal,
   placement clamp, admin match list — sab yahi ek hisaab
   padhte hain. Client game_state.mode_capacity mirror. */
const MODE_CAPACITY = { classic: 70, quick: 40,
  longshot: 30, tdm: TDM_CAPACITY };
function modeCapacity(mode) {
  return MODE_CAPACITY[mode] || MODE_CAPACITY.classic;
}
/* Collecting threshold = mode ke kul ka aadha (Classic 35,
   Quick 20, Longshot 15): itne ya zyada real hon to pool
   arrivals shaant hone tak rukta hai. TDM me purana
   vyavhaar (threshold cap se upar, window par start). */
function collectThreshold(mode) {
  return mode === "tdm" ? 35
    : Math.ceil(modeCapacity(mode) / 2);
}
function poolKey(mode, ranked, map) {
  return mode + "|" + (ranked ? "ranked" : "unranked") + "|" + map;
}
function initRoom(room) {
  if (room.ranked === undefined) room.ranked = false;
  if (!room.phase) room.phase = room.started ? "match" : "lobby";
  if (!room.tdmScore) room.tdmScore = { blue: 0, red: 0 };
  if (room.tdmTarget === undefined) room.tdmTarget = TDM_TARGET;
  if (!room.groups) room.groups = [];
  if (!room.spectators) room.spectators = new Set();
  return room;
}
function setPhase(room, phase) {
  if (room.phase === phase) return;
  room.phase = phase;
  room.phaseAt = now();
  broadcastRoom(room, { t: "phase", code: room.code, phase,
    mode: room.mode, ranked: !!room.ranked, serverTime: now(),
    spawn_left_sec: room.spawnJoinUntil
      ? Math.max(0, Math.round((room.spawnJoinUntil - now()) / 1000))
      : 0 });
  broadcastRoom(room, roomView(room));
}
/* Zone schedule client zone_system.gd jaisa hi, par faisla server
   ka: centers seed se server banata hai, har 2s broadcast, client
   sirf dikhata hai. Quick = aadha samay + chhota agla circle,
   par shuru ka circle har mode me poora map dhakta hai (1550m).
   Pehle Quick shuru 950m tha: south island / door ki building
   (centre se 1377m tak, 15 building) match shuru se hi zone ke
   bahar thi — roof par utarte hi bina neeli deewar dikhe health
   ghatta tha, result ERASED BY ZONE (boss report 31 Dec raat,
   "zone to yahan par tha bhi nahi"). */
const ZONE_RADII = [950, 620, 410, 270, 170, 100, 55, 18];
const ZONE_WAITS = [205, 140, 115, 95, 75, 55, 40, 25];
const ZONE_SHRINKS = [170, 145, 120, 100, 80, 60, 45, 30];
const ZONE_DAMAGE = [2, 4, 7, 11, 17, 25, 38, 55];
function zonePlan(room) {
  if (room.zonePlan) return room.zonePlan;
  let a = (room.seed || 1) >>> 0;
  const rnd = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const quick = room.mode === "quick";
  let center = { x: 0, z: 0 };
  let radius = 1550; /* shuru me sab building andar, har mode */
  const steps = [];
  for (let i = 0; i < 8; i++) {
    const nr = quick ? Math.round(ZONE_RADII[i] * 0.7) : ZONE_RADII[i];
    const maxOff = Math.max(0, radius - nr) * 0.85;
    const ang = rnd() * Math.PI * 2;
    const off = Math.sqrt(rnd()) * maxOff;
    const nc = { x: center.x + Math.cos(ang) * off,
      z: center.z + Math.sin(ang) * off };
    steps.push({ from: center, fromR: radius, to: nc, toR: nr });
    center = nc; radius = nr;
  }
  room.zonePlan = steps;
  return steps;
}
function zoneStateAt(room, at) {
  if (!room || room.mode === "tdm" || !room.zoneStartAt) return null;
  const gc = gameConfig().zone || {};
  const scale = (room.mode === "quick" ? 0.5 : 1) *
    (Number(gc.time_scale) > 0 ? Number(gc.time_scale) : 1);
  const dmgScale = Number(gc.damage_scale) > 0
    ? Number(gc.damage_scale) : 1;
  let elapsed = ((at || now()) - room.zoneStartAt) / 1000 *
    (room.simSpeed || 1);
  const steps = zonePlan(room);
  if (elapsed < 0) {
    const st = steps[0];
    return { x: st.from.x, z: st.from.z, r: st.fromR,
      tx: st.to.x, tz: st.to.z, tr: st.toR, phase: 0,
      mode: "wait", t: Math.round(-elapsed + ZONE_WAITS[0] / scale),
      dps: ZONE_DAMAGE[0] * dmgScale };
  }
  for (let i = 0; i < 8; i++) {
    const wait = ZONE_WAITS[i] / scale;
    const shrink = ZONE_SHRINKS[i] / scale;
    const st = steps[i];
    if (elapsed < wait) return { x: st.from.x, z: st.from.z,
      r: st.fromR, tx: st.to.x, tz: st.to.z, tr: st.toR,
      phase: i, mode: "wait", t: Math.round(wait - elapsed),
      dps: ZONE_DAMAGE[i] * dmgScale };
    elapsed -= wait;
    if (elapsed < shrink) {
      const k = elapsed / shrink;
      return { x: st.from.x + (st.to.x - st.from.x) * k,
        z: st.from.z + (st.to.z - st.from.z) * k,
        r: st.fromR + (st.toR - st.fromR) * k,
        tx: st.to.x, tz: st.to.z, tr: st.toR, phase: i,
        mode: "shrink", t: Math.round(shrink - elapsed),
        dps: ZONE_DAMAGE[i] * dmgScale };
    }
    elapsed -= shrink;
  }
  const last = steps[7];
  return { x: last.to.x, z: last.to.z, r: last.toR,
    tx: last.to.x, tz: last.to.z, tr: last.toR, phase: 8,
    mode: "done", t: 0, dps: ZONE_DAMAGE[7] * dmgScale };
}
function broadcastZone(room) {
  ensureRoomBots(room);
  const z = zoneStateAt(room);
  if (z) broadcastRoom(room, { t: "zone", zone: z,
    serverTime: now(), phase: room.phase,
    aliveTotal: aliveTotal(room),
    botsAlive: botsAlive(room) });
}
/* ---------- early leaver penalty + server match sim ----------
   Owner 30 Dec 2026: (1) match server par chalta rahega chahe
   owner minimize/left kar de, jab tak koi jeet na jaye — zone
   shrink, bots aapas me ladte rahein, alive ghatta rahe,
   aakhir me winner bane aur result record ho. Wapas aane par
   wahi haalat mile, match khatm ho gaya ho to result dikhe.
   (2) Beech match chhodne par early leaver mark, merit kata,
   ranked points kate, statistics par asar, baar-baar par
   ranked cooldown (PUBG/Free Fire jaisa). Spawn island/plane
   se pehle chhodne par penalty nahi.
   Bots phone par bhi chalte hain (visual/local), par server
   par ye abstract simulation asal hai: alive count, placement,
   winner aur result ka faisla yahi se hota hai. Character
   minimize/disconnect par match me khada rehta hai, zone/bot
   damage lag sakta hai jaise asal online game me. */
function leavePenaltyCfg() {
  const d = { merit_max: 100, merit_deduct: 5,
    ranked_points_deduct: 25, reward_scale_percent: 50,
    strike_window_hours: 24, cooldown_2nd_min: 10,
    cooldown_3rd_min: 30, cooldown_max_min: 120 };
  const c = (gameConfig() || {}).leavePenalty || {};
  for (const k of Object.keys(d))
    if (Number.isFinite(Number(c[k]))) d[k] = Number(c[k]);
  return d;
}
function leaveCooldownMin(strikes, cfg) {
  if (strikes <= 1) return 0;
  if (strikes === 2) return cfg.cooldown_2nd_min;
  return Math.min(cfg.cooldown_3rd_min *
    (1 << Math.min(strikes - 3, 4)), cfg.cooldown_max_min);
}
/* Merit kata + strike + ranked cooldown. Ek match me ek hi
   baar (caller p.penaltyApplied guard rakhta hai). */
function applyEarlyLeavePenalty(uid, ranked) {
  const cfg = leavePenaltyCfg();
  const st = statsOf(uid);
  const t = now();
  const windowMs = cfg.strike_window_hours * 3600000;
  st.leaveStrikes = (st.leaveStrikes || [])
    .filter((x) => t - x < windowMs);
  st.leaveStrikes.push(t);
  st.earlyLeaves = (st.earlyLeaves || 0) + 1;
  const meritBefore = st.merit;
  st.merit = Math.max(0, Math.min(cfg.merit_max,
    st.merit - cfg.merit_deduct));
  const strikes = st.leaveStrikes.length;
  const cooldownMin = leaveCooldownMin(strikes, cfg);
  if (cooldownMin > 0)
    st.rankedBanUntil = Math.max(st.rankedBanUntil || 0,
      t + cooldownMin * 60000);
  saveStore();
  adminLog("info", "early leaver uid " + uid + " merit " +
    meritBefore + "->" + st.merit + " strikes " + strikes +
    " cooldownMin " + cooldownMin + " ranked " + !!ranked);
  return { meritBefore, meritAfter: st.merit,
    meritDeduct: cfg.merit_deduct, strikes, cooldownMin,
    rankedBanUntil: st.rankedBanUntil || 0,
    rankDeduct: ranked ? cfg.ranked_points_deduct : 0 };
}
const BOT_FIRST_NAMES = ["Liam", "Noah", "Oliver", "Elijah",
  "James", "William", "Benjamin", "Lucas", "Henry", "Alexander",
  "Mason", "Michael", "Ethan", "Daniel", "Jacob", "Logan",
  "Emma", "Olivia", "Ava", "Sophia", "Isabella", "Mia",
  "Evelyn", "Harper", "Camila", "Gianna", "Abigail", "Luna",
  "Felix", "Hugo", "Oscar", "Victor", "Marco", "Diego",
  "Kenji", "Hiro", "Yuki", "Sora", "Ren", "Kaito",
  "Carlos", "Miguel", "Rafael", "Stefan", "Lukas", "Tobias"];
function simSpeed() {
  /* Sirf local test ke liye env; production me 1 (asal samay).
     MATCH_SIM_SPEED=60 matlab match ghadi 60x tez — test me
     winner tak ka safar minute me dikh jata hai. */
  const v = Number(process.env.MATCH_SIM_SPEED || 1);
  return Number.isFinite(v) && v >= 1 ? Math.min(v, 300) : 1;
}
function botsAlive(room) {
  if (!room || !room.bots) return 0;
  let n = 0;
  for (const b of room.bots) if (b.alive) n++;
  return n;
}
function aliveTotal(room) {
  return roomAlive(room) + botsAlive(room);
}
function squadKeyOf(room, squad, team) {
  return room.mode === "tdm" ? String(team || "blue")
    : "squad" + (squad || 0);
}
function aliveSquadKeys(room) {
  const set = new Set();
  room.players.forEach((p) => {
    if (p.alive) set.add(squadKeyOf(room, p.squad, p.team));
  });
  if (room.bots) for (const b of room.bots)
    if (b.alive) set.add(squadKeyOf(room, b.squad, b.team));
  return set;
}
/* Matchmaking room ke bots server par banao (party/custom room
   me purana vyavhaar: server bots nahi, winner real player se).
   Bot squad bharte hain: kul capacity, har squad 4. */
function ensureRoomBots(room) {
  if (!room || !room.started || room.bots) return;
  if (room.kind !== "match") { room.bots = []; return; }
  room.simSpeed = simSpeed();
  const cap = modeCapacity(room.mode);
  const realCount = Math.max(room.startedWith || 0,
    room.players.size);
  const botCount = Math.max(0, cap - realCount);
  let a = ((room.seed || 1) ^ 0x9e3779b9) >>> 0;
  const rnd = () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  room.simRnd = rnd;
  const squadFill = {};
  room.players.forEach((p) => {
    const k = squadKeyOf(room, p.squad, p.team);
    squadFill[k] = (squadFill[k] || 0) + 1;
  });
  const squadCount = room.mode === "tdm" ? 2
    : Math.ceil(cap / 4);
  room.bots = [];
  for (let i = 0; i < botCount; i++) {
    let squad = 0, team = "blue";
    for (let sq = 0; sq < squadCount; sq++) {
      const k = room.mode === "tdm"
        ? (sq === 0 ? "blue" : "red") : "squad" + sq;
      if ((squadFill[k] || 0) < 4) {
        squad = sq;
        team = room.mode === "tdm" ? k : "squad" + sq;
        squadFill[k] = (squadFill[k] || 0) + 1;
        break;
      }
      squad = sq;
      team = room.mode === "tdm"
        ? (sq === 0 ? "blue" : "red") : "squad" + sq;
    }
    room.bots.push({
      id: "bot_" + room.code + "_" + i,
      name: BOT_FIRST_NAMES[Math.floor(rnd() *
        BOT_FIRST_NAMES.length)] +
        (1 + Math.floor(rnd() * 9999)),
      squad, team, alive: true, knocked: false, bleed: 0, knockCount: 0,
      hp: 200, kills: 0, deaths: 0, damageDealt: 0, skill: 0.55 + rnd() * 0.45,
      x: -1400 + rnd() * 2800, z: -1280 + rnd() * 2560,
      tx: 0, tz: 0, hasTarget: false, reviveT: 0,
      placement: null });
  }
  adminLog("info", "room " + room.code + " server bots " +
    botCount + " simSpeed " + room.simSpeed);
}
/* Late join: asli player aaya to ek zinda bot hatao, kul
   capacity hi rahegi. */
function removeOneBotForLateJoin(room) {
  ensureRoomBots(room);
  if (!room.bots) return;
  const b = room.bots.find((x) => x.alive);
  if (b) { b.alive = false; b.knocked = false;
    b.placement = aliveTotal(room) + 1; }
}
function botTeammatesUp(room, bot) {
  let n = 0;
  room.players.forEach((p) => {
    if (p.alive && !p.knocked &&
        squadKeyOf(room, p.squad, p.team) ===
        squadKeyOf(room, bot.squad, bot.team)) n++;
  });
  for (const o of room.bots || [])
    if (o !== bot && o.alive && !o.knocked &&
        squadKeyOf(room, o.squad, o.team) ===
        squadKeyOf(room, bot.squad, bot.team)) n++;
  return n;
}
function killBot(room, bot, killerName, cause) {
  if (!bot.alive) return;
  bot.placement = aliveTotal(room);
  bot.deaths = (bot.deaths || 0) + 1;
  bot.alive = false;
  bot.knocked = false;
  bot.hp = 0;
  broadcastRoom(room, { t: "bot_died", name: bot.name,
    killerName: killerName || "ZONE", cause: cause || "shot",
    aliveTotal: aliveTotal(room), botsAlive: botsAlive(room),
    serverTime: now() });
  checkMatchWinner(room);
}
function damageBotSim(room, bot, dmg, killerName, cause) {
  if (!bot.alive || matchCelebrating(room)) return;
  if (bot.knocked) {
    /* Finishing chot: laal bar ka utna hi hissa kate jitna
       client par kat-ta hai (dmg/100 hissa). */
    bot.bleed = Math.max(0, bot.bleed -
      dmg / 100 * knockBleedSeconds(bot.knockCount));
    if (bot.bleed <= 0) killBot(room, bot, killerName, cause);
    return;
  }
  bot.hp -= dmg;
  if (bot.hp <= 0) {
    if (room.mode !== "tdm" && botTeammatesUp(room, bot) > 0) {
      startKnock(bot);
      bot.hp = 1;
      bot.reviveT = 0;
    } else killBot(room, bot, killerName, cause);
  }
}
/* Winner: aakhri zinda squad. Result har asli player ka
   record, offline/background wale ka pending result save —
   wapas aane par use wahi dikhega. */
function checkMatchWinner(room) {
  if (!room || !room.started || room.mode === "tdm" ||
      room.phase === "finished" || room.winnerId ||
      room.winnerSquad) return false;
  if (room.phase === "spawn_island") return false;
  const squads = aliveSquadKeys(room);
  if (squads.size !== 1) return false;
  const winnerSquad = [...squads][0];
  room.winnerSquad = winnerSquad;
  room.phase = "finished";
  room.finishedAt = now();
  let winnerReal = null;
  room.players.forEach((p) => {
    if (squadKeyOf(room, p.squad, p.team) === winnerSquad) {
      /* Spectate (owner 30 Dec): squad jeete to mara hua
         squad member bhi #1 (early leaver ko recordMatchResult
         khud >=2 kar deta hai, use jeet nahi milegi). */
      if (!p.earlyLeaver) p.placement = 1;
      if (p.alive && !winnerReal) winnerReal = p;
    }
  });
  if (winnerReal) room.winnerId = winnerReal.id;
  const winnerBot = (room.bots || []).find((b) => b.alive &&
    squadKeyOf(room, b.squad, b.team) === winnerSquad);
  room.winnerName = winnerReal ? winnerReal.name
    : (winnerBot ? winnerBot.name : winnerSquad);
  finishMatchHistory(room, { winner: room.winnerName,
    winnerSquad, aliveTotal: aliveTotal(room) });
  broadcastRoom(room, { t: "winner", matchId: room.matchId || "",
    mode: room.mode,
    ranked: !!room.ranked,
    id: winnerReal ? winnerReal.id : null,
    name: room.winnerName, squad: winnerSquad,
    kills: winnerReal ? (winnerReal.kills || 0)
      : (winnerBot ? winnerBot.kills : 0),
    placement: 1, alive: aliveTotal(room),
    aliveTotal: aliveTotal(room), serverTime: now() });
  broadcastRoom(room, roomView(room));
  room.players.forEach((p) => {
    const placement = p.placement ||
      (p.alive ? 1 : aliveTotal(room) + 1);
    recordMatchResult(room, p, { placement });
    /* pehle record hue result me winner ka naam bhar do */
    const pend = (store.pendingResults || {})[p.id];
    if (pend && pend.code === room.code)
      pend.winnerName = room.winnerName;
    if (p.recordedResult)
      p.recordedResult.winnerName = room.winnerName;
  });
  saveStore();
  adminLog("info", "room " + room.code + " MATCH FINISHED " +
    "winnerSquad " + winnerSquad + " winner " +
    room.winnerName + " aliveTotal " + aliveTotal(room));
  return true;
}
/* Match result ek hi baar record (claims key). Client baad me
   zyada kills/damage bheje to delta jud jayega (mergeMatch-
   ResultDelta), reward/rank dobara nahi milega. Early leaver:
   loss pakka, win/top10 nahi, coin/XP participation ka hissa,
   ranked points kate, merit kata — chahe squad jeet jaye. */
function recordMatchResult(room, p, opts) {
  opts = opts || {};
  const uid = p.id;
  const code = room.code;
  const key = uid + "|result|" + code;
  if (store.claims[key]) return null;
  store.claims[key] = now();
  const earlyLeaver = !!(opts.earlyLeaver || p.earlyLeaver);
  const cap = modeCapacity(room.mode);
  let placement = Math.max(1, Math.min(cap,
    Math.round(opts.placement || p.placement || cap)));
  if (earlyLeaver) placement = Math.max(2, placement);
  p.placement = placement;
  const kills = Math.max(0, Math.min(cap,
    Math.max(p.kills || 0, opts.kills || 0)));
  const damage = Math.max(0, Math.min(20000,
    Math.max(Math.round(p.damageDealt || 0),
      Math.round(opts.damage || 0))));
  const headshots = Math.max(0, Math.min(kills,
    opts.headshots || 0));
  const revives = Math.max(0, Math.min(20, opts.revives || 0));
  const rifleKills = Math.max(0, Math.min(kills,
    opts.rifleKills || 0));
  const survive = Math.max(0, Math.min(40,
    opts.surviveMin !== undefined ? opts.surviveMin
      : (now() - (room.startedAt || now())) / 60000 *
        (room.simSpeed || 1)));
  const st = statsOf(uid);
  st.kills += kills;
  st.damage += damage;
  st.headshots += headshots;
  st.revives += revives;
  st.rifleKills += rifleKills;
  st.surviveMin += survive;
  const won = placement === 1 && !earlyLeaver;
  if (won) st.wins++;
  if (placement <= 10 && !earlyLeaver) st.top10++;
  if ((earlyLeaver || !p.alive) && !p.deathCounted) {
    st.deaths++;
    p.deathCounted = true;
  }
  const gc = gameConfig();
  const lp = leavePenaltyCfg();
  /* Rank points (owner 31 Dec 2026): sirf Ranked Classic me
     placement + kills se badhte/ghat-te hain (rank_system.js,
     client GameConfig.rank_points_for wahi hisaab). Total 0
     se neeche nahi — kata delta asal utna hi record hoga.
     Rank Rookie I .. Legend III -> CLIFF KING points se. */
  let rankPts = 0;
  if (room.ranked) {
    rankPts = earlyLeaver ? -lp.ranked_points_deduct
      : RankSystem.rankPointsFor(gc.rank, kills, placement);
  }
  const rankBefore = Math.max(0, st.rankPoints || 0);
  st.rankPoints = Math.max(0, rankBefore + rankPts);
  rankPts = st.rankPoints - rankBefore;
  if (!(st.rankPeak >= st.rankPoints)) st.rankPeak = st.rankPoints;
  bumpPeriod(uid, "kills", kills);
  bumpPeriod(uid, "damage", damage);
  bumpPeriod(uid, "survive", Math.round(survive));
  if (won) bumpPeriod(uid, "wins", 1);
  if (placement <= 10 && !earlyLeaver) bumpPeriod(uid, "top10", 1);
  bumpPeriod(uid, "revives", revives);
  bumpPeriod(uid, "headshots", headshots);
  bumpPeriod(uid, "rifleKills", rifleKills);
  const mr = gc.matchReward;
  const mult = gameControl().rewards || {};
  const coinMult = Number.isFinite(Number(mult.coinMultiplier))
    ? Number(mult.coinMultiplier) : 1;
  const xpMult = Number.isFinite(Number(mult.xpMultiplier))
    ? Number(mult.xpMultiplier) : 1;
  let rewardCoins, rewardXp;
  if (earlyLeaver) {
    const scale = lp.reward_scale_percent / 100;
    rewardCoins = Math.round(mr.participation_coins * scale *
      coinMult);
    rewardXp = Math.round(mr.participation_xp * scale * xpMult);
  } else {
    rewardCoins = Math.round((mr.participation_coins +
      kills * mr.kill_coins +
      (placement === 1 ? mr.win_coins
        : placement <= 10 ? mr.top10_coins : 0)) * coinMult);
    rewardXp = Math.round((mr.participation_xp +
      kills * mr.kill_xp +
      (placement === 1 ? mr.win_xp
        : placement <= 10 ? mr.top10_xp : 0)) * xpMult);
  }
  grantReward(uid, { coins: rewardCoins, xp: rewardXp });
  const pass = passStateOf(uid);
  pass.sp += 100 + kills * 10;
  pass.level = Math.min(passConfig().levels,
    Math.floor(pass.sp / 1000) + 1);
  let penalty = null;
  if (earlyLeaver && !p.penaltyApplied) {
    p.penaltyApplied = true;
    penalty = applyEarlyLeavePenalty(uid, !!room.ranked);
  }
  v27Store();
  if (!Array.isArray(store.matchHistory[uid]))
    store.matchHistory[uid] = [];
  /* Profile history me match code (boss 1 Jan 2027 raat):
     per-player entry me bhi wahi CF-XXXXXX, taaki Profile
     HISTORY har match ke saath code dikha sake. */
  store.matchHistory[uid].unshift({
    placement, kills, damage, mode: room.mode,
    rank_points: rankPts, early_leaver: earlyLeaver,
    match_id: room.matchId || "",
    code, at: Math.floor(now() / 1000) });
  store.matchHistory[uid] = store.matchHistory[uid].slice(0, 30);
  const result = { code, mode: room.mode,
    ranked: !!room.ranked, placement, won, earlyLeaver,
    kills, damage, rankPoints: rankPts,
    rank_points_total: st.rankPoints,
    rank: RankSystem.rankInfo(st.rankPoints).name,
    rewardCoins, rewardXp,
    merit: st.merit, earlyLeaves: st.earlyLeaves,
    rankedBanUntil: st.rankedBanUntil || 0,
    cooldownMin: penalty ? penalty.cooldownMin : 0,
    killerName: attackerLabel(p, p.lastDamageCause),
    cause: p.lastDamageCause || "",
    winnerName: room.winnerName || null,
    at: Math.floor(now() / 1000) };
  p.recordedResult = result;
  /* Wapas aane par result dikhe: pending save (online wala
     match_result_ok se bhi pa lega, pending ek baar jayega). */
  v27Store();
  store.pendingResults[uid] = result;
  saveStore();
  adminLog("info", "result recorded room " + code + " uid " +
    uid + " placement " + placement + " kills " + kills +
    " earlyLeaver " + earlyLeaver + " rankPts " + rankPts);
  return result;
}
/* Server pehle record kar chuka, client baad me asal kills/
   damage bheje (bot kills server ko nahi pata): sirf delta
   jodo, reward/rank/merit dobara nahi. */
function mergeMatchResultDelta(room, p, m) {
  const uid = p.id;
  const st = statsOf(uid);
  const hist = ((store.matchHistory || {})[uid] || [])
    .find((h) => h.code === room.code);
  if (!hist) return null;
  const cap = modeCapacity(room.mode);
  const kills = Math.max(0, Math.min(cap, m.kills | 0));
  const damage = Math.max(0, Math.min(20000,
    Math.round(Number(m.damage) || 0)));
  const dk = Math.max(0, kills - (hist.kills || 0));
  const dd = Math.max(0, damage - (hist.damage || 0));
  if (dk > 0 || dd > 0) {
    st.kills += dk;
    st.damage += dd;
    bumpPeriod(uid, "kills", dk);
    bumpPeriod(uid, "damage", dd);
    hist.kills += dk;
    hist.damage += dd;
    saveStore();
  }
  return { placement: hist.placement, kills: hist.kills,
    damage: hist.damage, rankPoints: hist.rank_points,
    earlyLeaver: !!hist.early_leaver };
}
/* Ek sim tick (500ms asal, test me simSpeed guna). Zone
   wall-clock se hai; bots harkat/ladai/zone damage/bleed/
   revive; AFK (background/offline) asli player ko zone/bot
   damage; foreground online player ka damage uska phone
   report karta hai (double nahi). */
function tickMatchSim(room, dtReal) {
  if (!room || !room.started || room.phase === "finished")
    return;
  ensureRoomBots(room);
  const total = dtReal * (room.simSpeed || 1);
  const steps = Math.max(1, Math.ceil(total / 2));
  for (let i = 0; i < steps; i++) {
    if (room.phase === "finished") break;
    tickMatchSimStep(room, total / steps);
  }
}
function tickMatchSimStep(room, dt) {
  if (!room || !room.started || room.phase === "finished")
    return;
  const rnd = room.simRnd || Math.random;
  /* TDM sim bot ginati par nahi rukega: saare asli player
     hon aur sab background, tab bhi score/timer aage. */
  if (room.mode === "tdm") { tickTdmSim(room, dt, rnd); return; }
  if (!room.bots || room.bots.length === 0) return;
  if (room.phase === "spawn_island") return;
  const z = zoneStateAt(room);
  const combatAt = (room.zoneStartAt || 0) +
    20000 / (room.simSpeed || 1);
  const combat = now() >= combatAt;
  /* harkat: zone ki taraf / zone ke andar wander */
  for (const b of room.bots) {
    if (!b.alive || b.knocked) continue;
    let gx = b.tx, gz = b.tz;
    if (z) {
      const farNext = Math.hypot(b.x - z.tx, b.z - z.tz) - z.tr;
      const outside = Math.hypot(b.x - z.x, b.z - z.z) > z.r;
      if (outside || farNext > 60) {
        const ang = rnd() * Math.PI * 2;
        const rr = Math.sqrt(rnd()) * Math.max(8, z.tr * 0.75);
        gx = z.tx + Math.cos(ang) * rr;
        gz = z.tz + Math.sin(ang) * rr;
        b.tx = gx; b.tz = gz; b.hasTarget = true;
      }
    }
    if (!b.hasTarget ||
        Math.hypot(gx - b.x, gz - b.z) < 5) {
      if (z) {
        const ang = rnd() * Math.PI * 2;
        const rr = Math.sqrt(rnd()) *
          Math.max(8, z.tr * 0.8);
        b.tx = z.tx + Math.cos(ang) * rr;
        b.tz = z.tz + Math.sin(ang) * rr;
      } else {
        b.tx = -1200 + rnd() * 2400;
        b.tz = -1100 + rnd() * 2200;
      }
      b.hasTarget = true;
      gx = b.tx; gz = b.tz;
    }
    const dx = gx - b.x, dz = gz - b.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 1) {
      const step = Math.min(dist, 5.4 * dt);
      b.x += dx / dist * step;
      b.z += dz / dist * step;
    }
  }
  /* zone damage: bots + AFK asli player (TEST me bot ko
     zone damage bhi nahi — woh sirf ghumta rahega) */
  if (z && combat) {
    for (const b of botTestMode() ? [] : room.bots) {
      if (!b.alive) continue;
      if (Math.hypot(b.x - z.x, b.z - z.z) > z.r)
        damageBotSim(room, b, z.dps * dt, "ZONE", "zone");
    }
    room.players.forEach((p) => {
      if (!p.alive || !p.hasPos) return;
      const afk = p.background || !clients.has(p.id);
      if (!afk) return;
      /* Hawa me (plane/dive/chute) zone damage nahi — asal
         client bhi sirf zameen par lagata hai. Background
         plane wala purani jagah par zone se nahi marega. */
      if (p.drop === "plane" || p.drop === "dive" ||
          p.drop === "chute") return;
      if (Math.hypot(p.x - z.x, p.z - z.z) > z.r) {
        p.lastAttackerName = "ZONE";
        p.lastDamageCause = "zone";
        applyDamage(room, p, z.dps * dt, null, "zone", "",
          false, { x: p.x, z: p.z });
      }
    });
  }
  /* knocked bot bleed/revive */
  for (const b of room.bots) {
    if (!b.alive || !b.knocked) continue;
    const mates = botTeammatesUp(room, b);
    /* Dushman paas ho to revive channel nahi chalega (asal
       game me reviver ko goli padti hai) — warna aakhri
       circle me revive cycle match lamba kar deta tha. */
    let enemyNear = false;
    for (const o of room.bots) {
      if (!o.alive || o.knocked) continue;
      if (squadKeyOf(room, o.squad, o.team) ===
          squadKeyOf(room, b.squad, b.team)) continue;
      if (Math.hypot(o.x - b.x, o.z - b.z) < 50) {
        enemyNear = true; break;
      }
    }
    if (mates > 0 && !enemyNear) {
      b.reviveT += dt;
      if (b.reviveT >= 5) {
        b.knocked = false;
        b.hp = 50;
        b.bleed = 0;
        b.reviveT = 0;
        continue;
      }
    }
    b.bleed -= dt * 1.0;
    if (b.bleed <= 0) killBot(room, b, "BLEED OUT", "bleed");
  }
  /* aapas ki ladai + AFK player par goli (TEST me band) */
  if (combat && !botTestMode()) {
    const dmgIn = new Map();
    for (const b of room.bots) {
      if (!b.alive || b.knocked) continue;
      let best = null, bestD = 90;
      for (const o of room.bots) {
        if (o === b || !o.alive) continue;
        if (squadKeyOf(room, o.squad, o.team) ===
            squadKeyOf(room, b.squad, b.team)) continue;
        const d = Math.hypot(o.x - b.x, o.z - b.z);
        if (d < bestD) { bestD = d; best = o; }
      }
      if (best) {
        /* bot goli aadhi (31 Dec 2026): rate bhi aadha */
        const rate = (3.5 - 2 * Math.min(1, bestD / 90)) * b.skill;
        const cur = dmgIn.get(best) ||
          { amount: 0, attacker: b };
        cur.amount += rate * dt;
        dmgIn.set(best, cur);
      }
      room.players.forEach((p) => {
        if (!p.alive || !p.hasPos || p.knocked) return;
        if (p.drop === "plane" || p.drop === "dive" ||
            p.drop === "chute") return; /* hawa me goli nahi */
        if (squadKeyOf(room, p.squad, p.team) ===
            squadKeyOf(room, b.squad, b.team)) return;
        const afk = p.background || !clients.has(p.id);
        if (!afk) return;
        const d = Math.hypot(p.x - b.x, p.z - b.z);
        if (d < 70) {
          const rate = (2.25 - 1.5 * Math.min(1, d / 70)) *
            b.skill;
          /* sirf sabse tez maarne wala ek bot (client catch-up
             jaisa) — saare bot ek saath pighla nahi denge */
          const dmg = rate * dt;
          if (dmg > (p._simDmg || 0)) {
            p._simDmg = dmg;
            p._simAttacker = b.name;
          }
        }
      });
    }
    for (const [victim, e] of dmgIn) {
      const wasAlive = victim.alive;
      e.attacker.damageDealt = (e.attacker.damageDealt || 0) +
        e.amount;
      damageBotSim(room, victim, e.amount, e.attacker.name,
        "shot");
      if (wasAlive && !victim.alive) e.attacker.kills++;
    }
    room.players.forEach((p) => {
      if (p._simDmg > 0 && p.alive) {
        const dmg = p._simDmg;
        const attacker = p._simAttacker || "";
        p._simDmg = 0;
        p.lastAttackerName = attacker;
        p.lastDamageCause = "shot";
        applyDamage(room, p, dmg, null, "shot", "ak47",
          false, { x: p.x, z: p.z });
      }
    });
  }
  /* hard cap: 40 minute (sim samay) me match khatm pakka */
  const elapsedMin = (now() - (room.startedAt || now())) /
    60000 * (room.simSpeed || 1);
  if (elapsedMin > 40 && room.phase !== "finished") {
    const squads = aliveSquadKeys(room);
    if (squads.size > 1) {
      /* sabse zyada zinda squad jeeta, baaki placement se bahar */
      let bestKey = null, bestN = -1;
      for (const k of squads) {
        let n = 0;
        room.players.forEach((p) => {
          if (p.alive && squadKeyOf(room, p.squad, p.team) ===
              k) n++;
        });
        for (const b of room.bots)
          if (b.alive && squadKeyOf(room, b.squad, b.team) ===
              k) n++;
        if (n > bestN) { bestN = n; bestKey = k; }
      }
      for (const b of room.bots)
        if (b.alive && squadKeyOf(room, b.squad, b.team) !==
            bestKey) killBot(room, b, "ZONE", "zone");
      room.players.forEach((p) => {
        if (p.alive && squadKeyOf(room, p.squad, p.team) !==
            bestKey) killPlayer(room, p, null, "", "");
      });
    }
    checkMatchWinner(room);
  }
}
/* TDM: koi foreground asli player na ho to bot score aage
   badhe, match timer/target par khatm ho. Foreground ho to
   client tdm_point report karta hai (double nahi). */
function tickTdmSim(room, dt, rnd) {
  /* TEST mode: bot fire nahi karega, score aage nahi badhega. */
  if (botTestMode()) return;
  const anyForeground = [...room.players.values()]
    .some((p) => clients.has(p.id) && !p.background);
  if (anyForeground) return;
  room.tdmSimT = (room.tdmSimT || 0) + dt;
  if (room.tdmSimT < 7) return;
  room.tdmSimT = 0;
  const team = rnd() < 0.5 ? "blue" : "red";
  room.tdmScore[team]++;
  /* Leaderboard bhi aage badhe (owner: kuch rukna nahi):
     scoring team ke kisi bot/player ko kill, doosri team
     ke kisi ko death. Background asli player ko kill credit
     nahi — woh khel hi nahi raha, bot hi marega. */
  const scorers = (room.bots || []).filter((b) => b.team === team);
  const victims = [
    ...(room.bots || []).filter((b) => b.team !== team),
    ...[...room.players.values()].filter((p) =>
      p.team !== team && p.alive)];
  if (scorers.length) {
    const k = scorers[Math.floor(rnd() * scorers.length)];
    k.kills = (k.kills || 0) + 1;
    k.damageDealt = (k.damageDealt || 0) + 200;
  }
  if (victims.length) {
    const v = victims[Math.floor(rnd() * victims.length)];
    v.deaths = (v.deaths || 0) + 1;
    if (v.id && room.players.has(v.id)) {
      /* Asli player mara sim me: respawn haalat wapas —
         rejoin par zinda milega, score pehle hi jud gaya. */
      v.hp = 200; v.alive = true; v.knocked = false;
    }
  }
  broadcastRoom(room, { t: "tdm_score",
    tdmScore: room.tdmScore, tdmTarget: TDM_TARGET,
    tdmTimeLeft: tdmTimeLeft(room), serverTime: now() });
  if (room.tdmScore[team] >= TDM_TARGET) finishTdm(room, team);
}

function finishTdm(room, team) {
  if (room.phase === "finished") return;
  room.winnerTeam = team;
  room.phase = "finished";
  room.finishedAt = now();
  room.players.forEach((p) => {
    p.placement = team === "draw" ? 2 : (p.team === team ? 1 : 2);
  });
  /* Result record (owner 30 Dec): bahar gaya player bhi —
     early leaver ka loss pehle record ho chuka hoga, woh
     dobara nahi hoga aur win use nahi milega. */
  room.players.forEach((p) => {
    recordMatchResult(room, p, { placement: p.placement });
  });
  const winP = [...room.players.values()]
    .find((p) => p.team === team);
  setPhase(room, "finished");
  finishMatchHistory(room, { winnerTeam: team,
    tdmScore: room.tdmScore });
  broadcastRoom(room, { t: "winner", matchId: room.matchId || "",
    mode: "tdm", team,
    id: winP ? winP.id : null, name: winP ? winP.name : team,
    kills: winP ? winP.kills : 0, placement: 1,
    tdmScore: room.tdmScore, tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room) });
  broadcastRoom(room, roomView(room));
  adminLog("info", "room " + room.code + " TDM finished " +
    team + " " + room.tdmScore.blue + "-" + room.tdmScore.red);
}
/* ---------- authoritative damage / knock / death ---------- */
function teammatesUp(room, victim) {
  let n = 0;
  room.players.forEach((p) => {
    if (p.id !== victim.id && p.alive && !p.knocked &&
        (victim.squad === undefined || p.squad === victim.squad)) n++;
  });
  return n + (victim.botSquadAlive || 0);
}
function broadcastDamage(room, victim, extra) {
  broadcastRoom(room, Object.assign({
    t: "damage", targetId: victim.id, targetName: victim.name,
    hp: Math.round(victim.hp), knocked: !!victim.knocked,
    bleed: Math.max(0, Math.round((victim.bleed || 0) * 10) / 10),
    knockCount: victim.knockCount | 0,
    alive: victim.alive
  }, extra || {}));
}
function matchCelebrating(room) {
  /* Jeet pakki (TDM finished / Classic winner): 30s celebration
     me koi damage/death nahi (owner 29 Dec). */
  return room.phase === "finished" || !!room.winnerId;
}
/* Death/damage label sach rakho (31 Dec raat zone bug):
   "ZONE" sirf tab jab asal cause zone ho. Bleed-out/give-up
   par knock karne wale ka naam (credit usi ko), naam na ho
   to khaali — client sirf "ERASED" dikhayega, galat ZONE
   nahi. Purana chhota "zone" naam bhi ZONE banega sirf
   zone cause par, warna hata diya jayega. */
function attackerLabel(victim, cause) {
  if (cause === "zone" || cause === "ZONE") return "ZONE";
  const name = String((victim && victim.lastAttackerName) || "");
  if (!name || name === "zone" || name === "ZONE" ||
      name === "BLEED OUT" || name === "LEFT" ||
      name === "give_up" || name === "unknown") return "";
  return name;
}
function killPlayer(room, victim, killer, cause, weapon) {
  if (!victim.alive || matchCelebrating(room)) return;
  const aliveBefore = aliveTotal(room);
  victim.alive = false; victim.knocked = false;
  victim.hp = 0; victim.bleed = 0;
  victim.deaths = (victim.deaths || 0) + 1;
  if (killer && killer.id !== victim.id) killer.kills++;
  { const vs = statsOf(victim.id); vs.deaths++;
    victim.deathCounted = true;
    saveStore(); }
  const aliveLeft = aliveTotal(room);
  /* Placement protocol me asal: BR me mare par kam-se-kam
     placement = bache asli player + 1 (bot samet asal placement
     client result me isse bada ho sakta hai, chhota nahi).
     TDM me placement team result se (1 jeet / 2 haar). */
  let placement = room.mode === "tdm" ? 2 : null;
  if (room.mode !== "tdm") {
    /* Placement asal alive (asli + server bots) se: marne ke
       samay kul zinda hi placement hai. */
    placement = Math.max(aliveBefore, aliveLeft + 1);
    if (victim.earlyLeaver) placement = Math.max(2, placement);
    victim.minPlacement = placement;
    if (!victim.placement) victim.placement = placement;
  }
  if (room.mode === "tdm" && room.phase !== "finished") {
    /* Blue mare = red point, red mare = blue point. Bot ke haath
       mare (killer null) tab bhi victim ki team haarti hai. */
    if (victim.team === "red") room.tdmScore.blue++;
    else room.tdmScore.red++;
  }
  broadcastRoom(room, {
    t: "player_died", id: victim.id, name: victim.name,
    killerId: killer ? killer.id : null,
    killerName: killer ? killer.name :
      attackerLabel(victim, cause),
    cause: cause || "shot", weapon: weapon || "",
    alive: aliveLeft, placement, mode: room.mode,
    ranked: !!room.ranked, team: victim.team || null,
    tdmScore: room.tdmScore, tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room)
  });
  broadcastRoom(room, roomView(room));
  if (room.mode === "tdm" && room.started &&
      room.phase !== "finished" &&
      (room.tdmScore.blue >= TDM_TARGET ||
       room.tdmScore.red >= TDM_TARGET)) {
    finishTdm(room,
      room.tdmScore.blue >= TDM_TARGET ? "blue" : "red");
  }
  if (room.started && room.mode !== "tdm") {
    recordHistoryUid(victim.id, "match_finished",
      room.mode + " " + room.map + " room " + room.code +
      " placement~" + (aliveLeft + 1) + " kills " + (victim.kills || 0) +
      " cause " + (cause || "shot"));
    /* Winner aakhri zinda squad (bots samet) — pehle sirf
       asli player gin kar winner ghoshit ho jata tha jabki
       98 bot zinda hote the. Party/custom room me server
       bots nahi hain, wahan purana vyavhaar hi chalega. */
    if (!checkMatchWinner(room) && aliveLeft === 1 &&
        !room.winnerId && (!room.bots ||
        room.bots.length === 0)) {
      room.players.forEach((pp) => {
        if (pp.alive) {
          room.winnerId = pp.id;
          pp.placement = 1;
          recordHistoryUid(pp.id, "match_finished",
            room.mode + " " + room.map + " room " + room.code +
            " winner kills " + (pp.kills || 0));
          broadcastRoom(room, { t: "winner", mode: room.mode,
            ranked: !!room.ranked, id: pp.id, name: pp.name,
            kills: pp.kills || 0, placement: 1,
            alive: 1, aliveTotal: 1, serverTime: now() });
          recordMatchResult(room, pp, { placement: 1 });
        }
      });
      broadcastRoom(room, roomView(room));
    }
    /* Background/offline me mara: result server hi record
       karega, wapas aane par pending result dikhega.
       Foreground wala apna match_result bhejega (bot kills
       usi ke paas hain), isliye yahan record nahi. */
    if (victim.background || !clients.has(victim.id))
      recordMatchResult(room, victim, { placement });
  }
  adminLog("info", "room " + room.code + " " + victim.name + " died (" +
    (cause || "shot") + " by " + (killer ? killer.name : "zone") +
    ") alive " + aliveLeft +
    (room.mode === "tdm"
      ? " tdm " + room.tdmScore.blue + "-" + room.tdmScore.red : ""));
}
/* Owner order 31 Dec 2026: bot ki goli pehle 13 se 23
   lagti thi (82 x random 0.16-0.28 = 13.12-22.96), ab
   usi ka aadha — har bot goli 6.56-11.48, banduk/headshot
   jo bhi ho. Client bot_system loot_table.bot_bullet_damage
   se yahi bhejta hai; server self_damage (cause shot) par
   11.48 ki cap lagata hai taaki zyada bheja damage kat
   jaye aur asal range wala damage kate nahi.
   bots.damage_scale admin setting hai, default 1 par cap
   bilkul 11.48 rahegi. Real player hit (t:"hit") is cap
   me nahi aata. Melee/grenade/zone/vehicle alag caps. */
const BOT_BULLET_DAMAGE_MIN = 6.56;  /* 13.12 ka aadha */
const BOT_BULLET_DAMAGE_MAX = 11.48; /* 22.96 ka aadha */
function botBulletDamageCap() {
  const gc = gameConfig() || {};
  /* TEST mode: bot goli hi nahi chalega, cap 0. */
  if ((gc.bots || {}).difficulty === "test") return 0;
  const scale = Number((gc.bots || {}).damage_scale);
  return BOT_BULLET_DAMAGE_MAX * (scale > 0 ? scale : 1);
}
/* TEST bot mode (owner 31 Dec 2026, Admin Bot level = TEST):
   bot fire nahi karega, sirf map par ghumega. Client
   bot_system bhi yahi karta hai; server sim me bhi ladai
   band, warna background match me bot aapas me marte
   rehte aur alive ginati game se alag ho jaati. */
function botTestMode() {
  const gc = gameConfig() || {};
  return (gc.bots || {}).difficulty === "test";
}
function applyDamage(room, victim, dmg, killer, cause, weapon, head, fromPos) {
  if (!room.started || !victim.alive || matchCelebrating(room)) return;
  /* Har cause ki apni cap upar pehle se lagi hai (bot goli
     11.48), ye 200 sirf aakhri guard hai. */
  dmg = Math.max(0, Math.min(200, Number(dmg) || 0));
  if (dmg <= 0) return;
  victim.lastDamageCause = cause || "shot";
  if (killer && killer.id !== victim.id) {
    killer.damageDealt = (killer.damageDealt || 0) +
      Math.min(dmg, Math.max(victim.hp, 0) +
        (victim.knocked ? (victim.bleed || 0) : 0));
    victim.lastHitBy = killer.id;
    victim.lastHitAt = now();
    victim.lastAttackerName = killer.name;
  }
  const meta = {
    dmg: Math.round(dmg), head: !!head, weapon: weapon || "",
    cause: cause || "shot",
    fromId: killer ? killer.id : null,
    fromName: killer ? killer.name :
      attackerLabel(victim, cause),
    x: fromPos ? fromPos.x : null, z: fromPos ? fromPos.z : null
  };
  if (victim.knocked) {
    victim.bleed = Math.max(0, (victim.bleed || 0) -
      dmg / 100 * knockBleedSeconds(victim.knockCount));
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
      startKnock(victim); victim.hp = 1;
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
let _zoneTick = 0;
setInterval(() => {
  _zoneTick++;
  rooms.forEach((room) => {
    if (!room.started) return;
    /* Phase asal tracking: spawn_island -> plane -> match.
       Admin spawn count yahi phase gin-ta hai. */
    if (room.phase === "spawn_island" &&
        now() >= (room.spawnJoinUntil || 0)) {
      setPhase(room, "plane");
      broadcastZone(room);
    } else if (room.phase === "plane" &&
        now() >= (room.zoneStartAt || 0) + 45000) {
      setPhase(room, "match");
    }
    if (_zoneTick % 4 === 0 && room.mode !== "tdm" &&
        room.phase !== "finished" && room.zoneStartAt &&
        now() >= room.zoneStartAt - 1000)
      broadcastZone(room);
    /* Server match sim (owner 30 Dec): owner minimize/left
       kar de tab bhi match winner tak chalta rahega. */
    tickMatchSim(room, 0.5);
    /* Khatm match ka room kuch der baad saaf (result pending
       store me rehta hai, room ki zaroorat nahi). */
    if (room.phase === "finished" && room.finishedAt &&
        now() - room.finishedAt > 10 * 60000)
      rooms.delete(room.code);
    if (matchCelebrating(room)) return;
    room.players.forEach((p) => {
      if (!p.alive || !p.knocked) return;
      const rescuePossible = teammatesUp(room, p) > 0;
      /* Squad zinda: asal samay 1s/s. Koi revive karne wala
         nahi: poori bar ~3s me khatm (purana vyavhaar). */
      p.bleed -= rescuePossible ? 0.5
        : knockBleedSeconds(p.knockCount) / 6;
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
    if (room.started && p.alive && !silent &&
        room.phase !== "finished") {
      /* Beech match chhoda (owner 30 Dec): spawn island/plane
         se pehle penalty nahi, uske baad early leaver — loss,
         merit/rank kata, statistics par asar. Match baaki
         logo/bots ke liye winner tak chalta rahega. */
      if (room.phase === "spawn_island") {
        const st = statsOf(p.id);
        st.matches = Math.max(0, st.matches - 1);
        p.alive = false;
        saveStore();
      } else {
        p.earlyLeaver = true;
        killPlayer(room, p, null, "LEFT");
        recordMatchResult(room, p,
          { placement: p.placement, earlyLeaver: true });
      }
    }
    room.players.delete(conn.playerId);
  }
  /* Match chal raha ho to room khaali hone par bhi zinda
     rahega — bots ladte rahenge, winner banege, result
     record hoga (owner 30 Dec). Khatm ke 10 min baad tick
     saaf kar dega. */
  if (room.players.size === 0 && room.started &&
      room.phase !== "finished") {
    adminLog("info", "room " + room.code +
      " all real players left, match sim continues");
    return;
  }
  if (room.players.size === 0) { rooms.delete(room.code);
    if (room.kind === "match" && !room.started &&
        typeof poolPlayerLeft === "function")
      poolPlayerLeft(room);
    adminLog("info", "room " + room.code + " ended (empty)"); return; }
  if (room.hostId === conn.playerId) {
    room.hostId = room.players.keys().next().value;
    broadcastRoom(room, {
      t: "host_changed", hostId: room.hostId,
      hostName: room.players.get(room.hostId).name
    });
  }
  broadcastRoom(room, roomView(room));
  if (room.kind === "match" && !room.started &&
      typeof poolPlayerLeft === "function")
    poolPlayerLeft(room);
}
function joinRoom(conn, room) {
  if (conn.room && conn.room !== room) leaveRoom(conn, true);
  conn.room = room;
  let p = room.players.get(conn.playerId);
  if (!p) {
    p = {
      id: conn.playerId, name: conn.name, ready: false,
      alive: !room.started, hp: 200, kills: 0, deaths: 0,
      knocked: false, bleed: 0, knockCount: 0,
      team: "blue", botSquadAlive: 0,
      x: 0, y: 0, z: 0, hasPos: false, lastHitBy: null,
      damageDealt: 0, placement: null, minPlacement: null,
      lastZoneDamageAt: 0,
      lastHitAt: 0, lastAttackerName: "", graceTimer: null, lobby: false
    };
    room.players.set(conn.playerId, p);
  }
  p.name = conn.name;
  p.background = false;
  if (p.graceTimer) { clearTimeout(p.graceTimer); p.graceTimer = null; }
  broadcastRoom(room, roomView(room));
  return p;
}
function matchResumedMsg(room, me) {
  return {
    t: "match_resumed", code: room.code, matchId: room.matchId || "",
    map: room.map, mode: room.mode,
    seed: room.seed, startAt: room.startAt, hostId: room.hostId,
    ranked: !!room.ranked, phase: room.phase || "match",
    capacity: modeCapacity(room.mode),
    zone: zoneStateAt(room),
    serverTime: now(), tdmScore: room.tdmScore,
    tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room),
    myHp: Math.round(me.hp), myKnocked: !!me.knocked, myAlive: me.alive,
    /* Owner v1.6.1: rejoin par pehle kill gayab — apne
       kills/deaths/damage + poori leaderboard (asli player +
       server bot) saath bhejo, client waisa hi restore kare. */
    myKills: me.kills || 0, myDeaths: me.deaths || 0,
    myDamage: Math.round(me.damageDealt || 0),
    leaderboard: [
      ...[...room.players.values()].map((p) => ({
        name: p.name, team: p.team || "blue", bot: false,
        kills: p.kills || 0, deaths: p.deaths || 0,
        damage: Math.round(p.damageDealt || 0),
        alive: !!p.alive })),
      ...(room.bots || []).map((b) => ({
        name: b.name, team: b.team || "blue", bot: true,
        kills: b.kills || 0, deaths: b.deaths || 0,
        damage: Math.round(b.damageDealt || 0),
        alive: !!b.alive }))
    ].sort((a, b) => b.kills - a.kills || b.damage - a.damage),
    myBleed: Math.max(0, Math.round((me.bleed || 0) * 10) / 10),
    myKnockCount: me.knockCount | 0,
    /* Rejoin popup YES (owner 30 Dec): character jahan tha wahi
       se — aakhri server position/yaw/weapon, spawn timer bacha
       hua, zinda bots (local bot count ke liye). */
    myPos: me.hasPos ? { x: me.x, y: me.y, z: me.z } : null,
    myYaw: typeof me.yaw === "number" ? me.yaw : null,
    myWeapon: me.weapon || "",
    myStance: me.stance || "stand", myDrop: me.drop || "",
    spawn_left_sec: room.phase === "spawn_island" &&
        room.spawnJoinUntil
      ? Math.max(0, Math.round((room.spawnJoinUntil - now()) / 1000))
      : 0,
    botFill: botsAlive(room),
    phaseElapsedSec: room.phaseAt
      ? Math.max(0, Math.round((now() - room.phaseAt) / 1000)) : 0,
    zoneElapsedSec: room.zoneStartAt
      ? Math.max(0, Math.round((now() - room.zoneStartAt) / 1000))
      : 0,
    aliveTotal: aliveTotal(room), botsAlive: botsAlive(room),
    finished: room.phase === "finished",
    myPlacement: me.placement || null,
    killerName: attackerLabel(me, me.lastDamageCause),
    cause: me.lastDamageCause || "",
    winnerName: room.winnerName || null,
    result: me.recordedResult ||
      (store.pendingResults || {})[me.id] || null,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, hp: Math.round(p.hp),
      knocked: !!p.knocked, alive: p.alive, kills: p.kills,
      squad: p.squad || 0, placement: p.placement || null,
      deaths: p.deaths || 0,
      damage: Math.round(p.damageDealt || 0),
      team: p.team || "blue", online: clients.has(p.id)
    }))
  };
}

/* ---------- rejoin popup (owner 30 Dec 2026) ----------
   Banda match khelte hue game poora band (app kill) kar de,
   phir game khole to lobby par popup: "Your last match is
   still running. Do you want to rejoin?" YES = wahi match,
   character wahi jagah, zone/timer catch-up. NO = lobby.
   Popup sirf tab jab match sach me chal raha ho AUR character
   zinda ho. Match khatm / character mar gaya / LOBBY button se
   chhoda (early leaver, room se bahar ya dead) = koi popup
   nahi, result wala system pehle jaisa.
   Faisla server ka hai: client sirf rejoin_check bhejta hai,
   server rooms me player ko dhoondh kar offer deta hai —
   client ke saved code par bharosa nahi (code sirf hint hai).
   NO dabane par offer dobara nahi aayega (rejoinDeclined),
   character match me khada rahega, result aakhir me pending
   result se milega. Naya match shuru karne par purana room
   chhoot jata hai (joinRoom silent leave). */
function findRejoinRoom(uid, codeHint) {
  let best = null;
  rooms.forEach((room) => {
    if (!room.started || room.phase === "finished") return;
    if (!room.players.has(uid)) return;
    if (!best || (room.startedAt || 0) > (best.startedAt || 0))
      best = room;
  });
  if (best) return best;
  /* Code hint wala room khatm/dead haalat batane ke liye. */
  if (codeHint) {
    const r = rooms.get(String(codeHint).toUpperCase().slice(0, 6));
    if (r && r.players.has(uid)) return r;
  }
  return null;
}
function rejoinOfferState(room, uid) {
  if (!room) return { offer: false, reason: "none" };
  const p = room.players.get(uid);
  if (!p) return { offer: false, reason: "none" };
  if (room.phase === "finished" || p.recordedResult)
    return { offer: false, reason: "finished" };
  if (p.earlyLeaver || p.lobby)
    return { offer: false, reason: "left" };
  if (p.rejoinDeclined)
    return { offer: false, reason: "declined" };
  /* TDM me maut = respawn, isliye wahan alive check nahi;
     baaki mode me character zinda hona zaroori hai. */
  if (!p.alive && room.mode !== "tdm")
    return { offer: false, reason: "dead" };
  return { offer: true, reason: "running", p };
}
function rejoinOfferMsg(room, p) {
  return {
    t: "rejoin_offer", code: room.code, matchId: room.matchId || "",
    map: room.map,
    mode: room.mode, ranked: !!room.ranked,
    phase: room.phase || "match", serverTime: now(),
    aliveTotal: aliveTotal(room), botsAlive: botsAlive(room),
    myHp: Math.round(p.hp), myKnocked: !!p.knocked,
    spawn_left_sec: room.phase === "spawn_island" &&
        room.spawnJoinUntil
      ? Math.max(0, Math.round((room.spawnJoinUntil - now()) / 1000))
      : 0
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
    updatedAt: acc.saveAt || 0,
    uid: acc.uid, gaming_uid: ensureGamingUid(acc),
    nickname: acc.name || null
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
  send(conn,{t:"auth_ok",action:"reset_password",username:acc.username,uid:acc.uid,gaming_uid:ensureGamingUid(acc),nickname:acc.name||null,session,cloud:cloudInfo(acc)});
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
    while(store.accounts[username.toLowerCase()]||pendingUsernames.has(username.toLowerCase())){username=(base.slice(0,13)+n);n++;}
    const uid=newUid();
    pendingUsernames.add(username.toLowerCase());
    const salt=crypto.randomBytes(16).toString("hex");
    acc={username,uid,name:null,salt,pass:await hashPassword(crypto.randomBytes(24).toString("hex"),salt),
      email,googleSub:info.sub,created:now(),save:null,saveRev:0,saveAt:0,sessions:{}};
    store.accounts[username.toLowerCase()]=acc; store.uidAccount[uid]=username.toLowerCase();
    pendingUsernames.delete(username.toLowerCase());
    if(!store.players[uid])store.players[uid]={name:acc.name,seen:now(),firstSeen:now()};
    ensureGamingUid(acc);
    recordHistory(acc,"account_created","google");
    googleNew=true;
  } else { acc.googleSub=info.sub; if(email&&!acc.email)acc.email=email; }
  const gBan=banInfo(acc.uid);
  if(gBan){authFail("google: banned uid "+acc.uid);send(conn,{t:"auth_error",code:"banned",msg:banMessage(gBan)});return;}
  const gSusp=suspendInfo(acc.uid);
  if(gSusp){authFail("google: suspended uid "+acc.uid);send(conn,Object.assign({t:"auth_error",code:"suspended"},suspendFields(gSusp)));return;}
  if(googleNew)grantWelcomeReward(acc.uid);
  const session=makeSession(acc); conn.account=acc.username.toLowerCase();
  noteLogin(acc,"google"); saveStore();
  if(googleNew)adminCounters.registrations++; authOk("google",acc.uid);
  send(conn,{t:"auth_ok",action:"google",username:acc.username,uid:acc.uid,gaming_uid:ensureGamingUid(acc),nickname:acc.name||null,session,cloud:cloudInfo(acc),suspended:false,suspend_until:null,suspend_reason:""});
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
    if (store.accounts[key] || pendingUsernames.has(key)) {
      authFail("register: username taken");
      send(conn, { t: "auth_error", code: "name_taken",
        msg: NAME_TAKEN_MSG });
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
    const regBan = banInfo(uid);
    if (regBan) {
      authFail("register: banned uid " + uid);
      send(conn, { t: "auth_error", code: "banned",
        msg: banMessage(regBan) });
      return;
    }
    const regSusp = suspendInfo(uid);
    if (regSusp) {
      authFail("register: suspended uid " + uid);
      send(conn, Object.assign({ t: "auth_error",
        code: "suspended" }, suspendFields(regSusp)));
      return;
    }
    /* reserve login username synchronously before async hash;
       nickname stays null until set_name (owner flow) */
    pendingUsernames.add(key);
    const salt = crypto.randomBytes(16).toString("hex");
    const pass = await hashPassword(password, salt);
    const acc = {
      username, uid, name: null, salt, pass,
      email: cleanEmail(m.email) || null, googleSub: null,
      created: now(), save: null, saveRev: 0, saveAt: 0, sessions: {}
    };
    store.accounts[key] = acc;
    store.uidAccount[uid] = key;
    pendingUsernames.delete(key);
    if (!store.players[uid])
      store.players[uid] = { name: acc.name, seen: now(), firstSeen: now() };
    if (Array.isArray(store.players[uid].history) &&
        store.players[uid].history.length)
      acc.history = store.players[uid].history.slice(-HISTORY_CAP);
    ensureGamingUid(acc);
    recordHistory(acc, "account_created", "password");
    grantWelcomeReward(uid);
    const session = makeSession(acc);
    conn.account = key;
    noteLogin(acc, "register");
    saveStore();
    authOk("register", uid);
    send(conn, { t: "auth_ok", action: "register", username,
      uid, gaming_uid: ensureGamingUid(acc),
      nickname: acc.name || null,
      session, cloud: cloudInfo(acc),
      suspended: false, suspend_until: null, suspend_reason: "" });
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
    const loginBan = banInfo(acc.uid);
    if (loginBan) {
      authFail("login: banned uid " + acc.uid);
      send(conn, { t: "auth_error", code: "banned",
        msg: banMessage(loginBan) });
      return;
    }
    const loginSusp = suspendInfo(acc.uid);
    if (loginSusp) {
      authFail("login: suspended uid " + acc.uid);
      send(conn, Object.assign({ t: "auth_error",
        code: "suspended" }, suspendFields(loginSusp)));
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
      username: acc.username, uid: acc.uid,
      gaming_uid: ensureGamingUid(acc),
      nickname: acc.name || null, session,
      cloud: cloudInfo(acc),
      suspended: false, suspend_until: null, suspend_reason: "" });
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
      username: acc.username, uid: acc.uid,
      gaming_uid: ensureGamingUid(acc),
      nickname: acc.name || null, session,
      cloud: cloudInfo(acc) });
  }
}


/* ============================================================
   v2.7.0 (owner 28 Dec 2026, server list Section 3):
   - Asli multiplayer matchmaking: 70 player match, squad 4-4,
     party saath rehti hai, baaki jagah client bots se bharta hai.
   - Loot/vehicle/horse/airdrop/grenade events server se sync,
     loot pehla uthane wala hi lega (server decide karta hai).
   - Store BUY coin/GRANITE balance se (payment setup SKIP hai,
     owner order — GRANITE pack kharidari abhi nahi khulti).
   - Missions / S Pass / profile stats server progress se,
     claim ek hi baar (dobara claim/hack rok).
   - Balance + owned items server par (dusre phone par milein).
   - Leaderboard, friend search, spectate, avatar, FCM token.
   ============================================================ */
const MATCH_CAPACITY = 70; /* Classic kul; baaki mode MODE_CAPACITY me */
/* env override (tests): fixed initial pool wait in ms.
   Production: game config matchmaking wait_min/max_sec. */
const MATCH_WAIT_MS = process.env.MATCH_WAIT_MS
  ? parseInt(process.env.MATCH_WAIT_MS, 10) : null;
/* Collecting threshold mode hisaab se collectThreshold() me
   hai (Classic 35, Quick 20, Longshot 15). */
const matchQueue = []; /* {uids:[], mode, map, at} party groups */
const waitingMatches = new Map(); /* mode -> room */
function v27Store() {
  for (const k of ["progress", "stats", "claims", "owned", "balances",
      "avatars", "fcmTokens", "lastMatch", "passState",
      "equipped", "matchHistory", "directMessages",
      "pendingResults", "hudLayouts"])
    if (!store[k] || typeof store[k] !== "object" || Array.isArray(store[k]))
      store[k] = {};
}
v27Store();
function statsOf(uid) {
  v27Store();
  if (!store.stats[uid]) store.stats[uid] = {
    matches: 0, wins: 0, kills: 0, deaths: 0, damage: 0, headshots: 0,
    revives: 0, surviveMin: 0, squadMatches: 0, rifleKills: 0,
    top10: 0, dmRounds: 0, logins: 0, xp: 0, level: 1, rankPoints: 0, rankPeak: 0,
    merit: 100, earlyLeaves: 0, leaveStrikes: [],
    rankedBanUntil: 0 };
  const st = store.stats[uid];
  /* purane record me naye field (merit/cooldown) bhar do */
  if (st.merit === undefined) st.merit = 100;
  if (st.earlyLeaves === undefined) st.earlyLeaves = 0;
  if (!Array.isArray(st.leaveStrikes)) st.leaveStrikes = [];
  if (st.rankedBanUntil === undefined) st.rankedBanUntil = 0;
  /* Rank points 0 se neeche kabhi nahi (31 Dec) */
  if (!(st.rankPoints >= 0)) st.rankPoints = 0;
  /* Rank rewards peak (31 Dec): sabse uncha points kabhi —
     points girne par bhi pahuncha hua rank reward khula rahe. */
  if (!(st.rankPeak >= 0)) st.rankPeak = 0;
  if (st.rankPeak < st.rankPoints) st.rankPeak = st.rankPoints;
  return st;
}
function balanceOf(uid) {
  v27Store();
  if (!store.balances[uid])
    /* Naya player default (boss 2 Jan 2027 19:57 IST): 5 coins + 5 GRANITE.
       Purana 12,540/860 band. */
    store.balances[uid] = { coins: 5, granite: 5, init: false };
  return store.balances[uid];
}
/* Real player = account or a player record that has connected.
   Admin/redeem currency must never invent a balance for an
   unknown uid (honest 404 instead). */
function playerExists(uid) {
  return !!uid && (!!accountByUid(uid) ||
    !!(store.players && store.players[uid]));
}
/* Admin uid input: internal uid, or visible 8-digit gaming UID
   resolved to the internal uid. Null when unknown/invalid. */
function resolvePlayerUidInput(v) {
  const raw = String(v || "").trim();
  const uid = cleanUid(raw);
  if (uid) return uid;
  if (/^[0-9]{8}$/.test(raw)) {
    const fromIndex = gamingUidIndex()[raw];
    if (fromIndex && playerExists(fromIndex)) return fromIndex;
    for (const id of allPlayerUids())
      if (gamingUidOf(id) === raw) return id;
  }
  return null;
}
/* Non-mutating balance read for admin views (0s when absent). */
function balanceView(uid) {
  v27Store();
  const bal = store.balances[uid] || {};
  return { coins: Number(bal.coins) || 0,
    granite: Number(bal.granite) || 0 };
}
/* Admin give/take/set + redeem credit: the ONE real balance is
   store.balances[uid] {coins,granite} — never the legacy cloud
   save blob, and no cloud save is needed. currency accepts
   "coins" | "sCoins" | "granite" (granite == sCoins). */
function currencyKey(currency) {
  return (currency === "sCoins" || currency === "granite")
    ? "granite" : "coins";
}
function adjustBalance(uid, currency, delta, setTo) {
  const bal = balanceOf(uid);
  const key = currencyKey(currency);
  const cur = Number(bal[key]) || 0;
  const next = (setTo !== null && setTo !== undefined)
    ? Math.max(0, setTo) : Math.max(0, cur + delta);
  bal[key] = next;
  bal.init = true; /* server balance is authoritative now */
  saveStore();
  return { key, balance: next,
    balances: { coins: Number(bal.coins) || 0,
      granite: Number(bal.granite) || 0 } };
}
function ownedOf(uid) {
  v27Store();
  if (!store.owned[uid] || typeof store.owned[uid] !== "object")
    store.owned[uid] = {};
  return store.owned[uid];
}
/* Rank rewards view (31 Dec): peak points + claim kiye hue rank
   index list. Amount rank_system.js REWARD_COINS se, claim
   rank_reward_claim case me server hi deta hai ek baar. */
function rankRewardKey(uid, index) {
  return uid + "|rank_reward|" + index;
}
function rankRewardsView(uid) {
  const st = statsOf(uid);
  const claimed = [];
  for (let i = 0; i < RankSystem.LADDER.length; i++)
    if (store.claims[rankRewardKey(uid, i)]) claimed.push(i);
  return { peak_points: Math.max(st.rankPeak || 0,
      st.rankPoints || 0), claimed };
}
/* Teammate inspect (31 Dec 2026): profile sirf pakke UID se --
   gaming UID (public 8-digit) ya internal id, naam se kabhi
   nahi (duplicate naam galat player de deta tha). Likes asal
   ginati hi (purana +4 nakli base hata diya). XP: st.xp kul
   hai, progress/needed curve se alag bhejo. ED own-profile
   formula: kills / max(1, deaths). */
function xpProgressOf(st) {
  const curve = (store.gameConfig && store.gameConfig.xpCurve)
    || { base: 100, growth: 50, max_level: 100 };
  let lv = 1, left = Math.max(0, Number(st.xp) || 0);
  while (lv < curve.max_level
      && left >= curve.base + (lv - 1) * curve.growth) {
    left -= curve.base + (lv - 1) * curve.growth; lv++;
  }
  return { level: lv, xp_progress: left,
    xp_needed: Math.max(1, curve.base + (lv - 1) * curve.growth) };
}
function resolveProfileTarget(m) {
  const g = String((m && m.target_uid) || "").trim();
  if (g) {
    const id = gamingUidIndex()[g];
    return (id && store.players[id]) ? id : null;
  }
  const internal = String((m && m.target_id) || "").trim();
  if (internal && store.players[internal]) return internal;
  return null;
}
function profileView(targetUid) {
  const st = statsOf(targetUid);
  const pl = store.players[targetUid] || {};
  const xp = xpProgressOf(st);
  return {
    found: true,
    name: pl.name || "",
    uid: gamingUidOf(targetUid) || "",
    level: xp.level,
    xp: xp.xp_progress, xp_progress: xp.xp_progress,
    xp_needed: xp.xp_needed, xp_total: st.xp || 0,
    rank: RankSystem.rankInfo(st.rankPoints).name,
    rank_points: Math.max(0, st.rankPoints || 0),
    rankPoints: Math.max(0, st.rankPoints || 0),
    stats: { matches: st.matches || 0, wins: st.wins || 0,
      top10: st.top10 || 0, kills: st.kills || 0,
      deaths: st.deaths || 0, damage: st.damage || 0,
      headshots: st.headshots || 0,
      revives: st.revives || 0,
      surviveMin: st.surviveMin || 0,
      rankPoints: Math.max(0, st.rankPoints || 0),
      xp: st.xp || 0, xp_progress: xp.xp_progress,
      xp_needed: xp.xp_needed, level: xp.level },
    ed: Math.round(((st.kills || 0)
      / Math.max(1, st.deaths || 0)) * 100) / 100,
    likes: ((store.profileLikes || {})[targetUid]) || 0,
    bio: pl.bio || "",
    avatar: (store.avatars || {})[targetUid] || "",
    equipped: (store.equipped || {})[targetUid] || {} };
}
function progressView(uid) {
  const st = statsOf(uid), bal = balanceOf(uid);
  const pass = passStateOf(uid);
  return { stats: st, balance: { coins: bal.coins, granite: bal.granite },
    owned: ownedOf(uid),
    pass: { level: pass.level, sp: pass.sp, premium: !!pass.premium,
      season_id: pass.season_id, claimed: passClaimedList(uid) },
    pass_config: passConfig(),
    game_config: publicGameConfig(),
    gaming_uid: gamingUidOf(uid),
    nickname: (accountByUid(uid) || {}).name ||
      (store.players[uid] || {}).name || null,
    daily_login: dailyLoginView(uid),
    rank_rewards: rankRewardsView(uid),
    avatar: store.avatars[uid] || "",
    equipped: (store.equipped || {})[uid] || {},
    match_history: ((store.matchHistory || {})[uid] || []).slice(0, 30),
    profile_likes: ((store.profileLikes || {})[uid]) || 0,
    lastMatch: store.lastMatch[uid] || [] };
}
function sendProgress(conn) {
  send(conn, Object.assign({ t: "progress" }, progressView(conn.playerId)));
}
/* Custom HUD cloud (boss order 1 Jan 2027): Settings >
   CUSTOMIZE BUTTONS ke icon button se teeno section
   (match/vehicle/horse) ka layout per-player uid ke saath
   persistent store me save hota hai; game delete/reinstall
   ke baad same account (guest uid ya Google-linked uid,
   dono ek hi playerId) se download par wahi layout wapas.
   Sirf layout number rakhe jate hain — section/id pattern,
   entry cap, size cap aur number clamp ke saath; script,
   secret ya ajnabee field store me ghus hi nahi sakta. */
const HUD_SECTIONS = ["match", "vehicle", "horse"];
const HUD_MAX_ENTRIES = 80;
const HUD_MAX_BYTES = 64 * 1024;
function cleanHudLayout(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return null;
  if (JSON.stringify(input).length > HUD_MAX_BYTES) return null;
  const out = {};
  for (const section of HUD_SECTIONS) {
    const entries = input[section];
    if (entries === undefined) { out[section] = {}; continue; }
    if (!entries || typeof entries !== "object" ||
        Array.isArray(entries)) return null;
    const ids = Object.keys(entries);
    if (ids.length > HUD_MAX_ENTRIES) return null;
    const clean = {};
    for (const id of ids) {
      if (!/^[A-Z0-9_]{1,40}$/.test(id)) return null;
      const e = entries[id];
      if (!e || typeof e !== "object" || Array.isArray(e))
        return null;
      if (id === "JOYSTICK_RUN") {
        const d = Number(e.distance);
        if (!Number.isFinite(d)) return null;
        clean[id] = { distance: Math.max(0, Math.min(2000, d)) };
        continue;
      }
      const off = Array.isArray(e.off) ? e.off : [];
      const ox = Number(off[0]), oy = Number(off[1]);
      const scale = Number(e.scale), opacity = Number(e.opacity);
      if (![ox, oy, scale, opacity].every(Number.isFinite))
        return null;
      clean[id] = {
        off: [Math.max(-1, Math.min(1, ox)),
              Math.max(-1, Math.min(1, oy))],
        scale: Math.max(0.5, Math.min(1.8, scale)),
        opacity: Math.max(0.15, Math.min(1, opacity)) };
    }
    out[section] = clean;
  }
  for (const key of Object.keys(input))
    if (!HUD_SECTIONS.includes(key)) return null;
  return out;
}
function hudEntryCount(layout) {
  return HUD_SECTIONS.reduce((n, s) =>
    n + Object.keys(layout[s] || {}).length, 0);
}
function dayKey() { return new Date().toISOString().slice(0, 10); }
function weekKey() {
  const d = new Date(); const one = new Date(d.getFullYear(), 0, 1);
  const wk = Math.ceil(((d - one) / 86400000 + one.getDay() + 1) / 7);
  return d.getFullYear() + "-W" + wk;
}
/* Mission definitions — game ke missions.gd rows ka server mirror.
   Progress asal stats se; reward server deta hai, claim ek baar. */
const MISSIONS = [
  { id: "daily_0", period: "day", stat: "matchesDay", target: 1, reward: { coins: 0 } },
  { id: "daily_1", period: "day", stat: "damageDay", target: 1000, reward: { xp: 0 } },
  { id: "daily_2", period: "day", stat: "killsDay", target: 5, reward: { coins: 0 } },
  { id: "daily_3", period: "day", stat: "surviveDay", target: 20, reward: { xp: 0 } },
  { id: "daily_4", period: "day", stat: "loginsDay", target: 1, reward: { coins: 0 } },
  { id: "weekly_0", period: "week", stat: "winsWeek", target: 3, reward: { coins: 0 } },
  { id: "weekly_1", period: "week", stat: "damageWeek", target: 10000, reward: { xp: 0 } },
  { id: "weekly_2", period: "week", stat: "killsWeek", target: 25, reward: { coins: 0 } },
  { id: "weekly_3", period: "week", stat: "squadWeek", target: 10, reward: { xp: 0 } },
  { id: "weekly_4", period: "week", stat: "revivesWeek", target: 5, reward: { coins: 0 } },
  { id: "ach_0", period: "all", stat: "headshots", target: 100, reward: { coins: 0 } },
  { id: "ach_1", period: "all", stat: "damage", target: 50000, reward: { coins: 0 } },
  { id: "ach_2", period: "all", stat: "wins", target: 25, reward: { coins: 0 } },
  { id: "ach_3", period: "all", stat: "surviveMin", target: 500, reward: { coins: 0 } },
  { id: "ach_4", period: "all", stat: "squadMatches", target: 10, reward: { coins: 0 } },
  { id: "event_0", period: "all", stat: "wins", target: 1, reward: { coins: 0 } },
  { id: "event_1", period: "all", stat: "rifleKills", target: 15, reward: { crate: 1 } },
  { id: "event_2", period: "all", stat: "top10", target: 5, reward: { coins: 0 } },
  { id: "event_3", period: "all", stat: "dmRounds", target: 3, reward: { coins: 0 } }
];
function missionValue(uid, def) {
  if (!def.stat) return 0; /* no stat source configured */
  const st = statsOf(uid);
  /* Admin stat may be a period stat (killsDay/winsWeek), a base
     stat (kills/wins) or a lifetime stat (headshots/top10).
     Period counters are bumped as d_<base>/w_<base> with bases
     matches/squad/kills/damage/survive/wins/revives/logins
     (+ headshots/rifleKills/top10 from match_result). */
  const base = String(def.stat).replace(/(Day|Week)$/, "");
  const periodBase = base === "surviveMin" ? "survive"
    : base === "squadMatches" ? "squad" : base;
  if (def.period === "day")
    return (st.dayKey === dayKey())
      ? (st["d_" + periodBase] || 0) : 0;
  if (def.period === "week")
    return (st.weekKey === weekKey())
      ? (st["w_" + periodBase] || 0) : 0;
  const allKey = base === "survive" ? "surviveMin"
    : base === "squad" ? "squadMatches" : base;
  return st[allKey] || 0;
}
function claimKey(uid, id, period) {
  return uid + "|" + id + "|" +
    (period === "day" ? dayKey() : period === "week" ? weekKey() : "all");
}
function missionsView(uid) {
  return effectiveMissions().map((d) => {
    const v = missionValue(uid, d);
    return { id: d.id, title: d.title, desc: d.desc,
      period: d.periodName, stat: d.stat || "",
      value: Math.min(v, d.target), target: d.target,
      done: v >= d.target,
      claimed: !!store.claims[claimKey(uid, d.id, d.period)],
      reward_coins: d.reward.coins || 0,
      reward_xp: d.reward.xp || 0,
      reward_granite: d.reward.granite || 0,
      reward: d.reward };
  });
}
function grantReward(uid, reward) {
  const bal = balanceOf(uid), st = statsOf(uid);
  bal.init = true; /* server-credited: no legacy re-migration */
  if (reward.coins) bal.coins += reward.coins;
  if (reward.granite) bal.granite += reward.granite;
  if (reward.xp) { st.xp += reward.xp;
    // XP curve (29 Dec): level L->L+1 = base+(L-1)*growth,
    // st.xp kul XP hai, level usi se banta hai (authoritative).
    const curve = (store.gameConfig && store.gameConfig.xpCurve)
      || { base: 100, growth: 50, max_level: 100 };
    let lv = 1, left = st.xp;
    while (lv < curve.max_level
        && left >= curve.base + (lv - 1) * curve.growth) {
      left -= curve.base + (lv - 1) * curve.growth; lv++;
    }
    st.level = lv; st.xpProgress = left;
    st.xpNeeded = curve.base + (lv - 1) * curve.growth; }
  if (reward.crate) {
    const o = ownedOf(uid);
    if (!Array.isArray(o.inventory_items)) o.inventory_items = [];
    o.inventory_items.push({ id: "crate_" + now(), name: "CRATE",
      category: "CRATE" });
  }
  saveStore();
}
/* ---------- game config + suspend (v2.9.0) ----------
   One config object (game_config.js schema/defaults/validation)
   persisted in store.gameConfig; admin app GET/POST
   /admin/game-config (+ /reset), game reads GET /game-config
   (scheduledMails unsent hidden from public). Server enforces:
   missions, match reward + rank points, store sale discount,
   feature switches, welcome reward (mailbox, first hello),
   name-change price, daily-login claim, scheduled mails,
   rank reset. Rest is config for the game client to apply.
   Suspend: timed, separate from ban (ban wins). Stored in
   store.suspensions[uid] and mirrored on the account
   (acc.suspend_until / acc.suspend_reason); expiry auto-clears. */
let gcReady = false;
function gameConfig() {
  if (!gcReady) {
    store.gameConfig = GameConfig.normalizeStored(store.gameConfig);
    gcReady = true;
    if (applyRankReset(store.gameConfig)) saveStore();
  }
  return GameConfig.clone(store.gameConfig);
}
function publicGameConfig() {
  const cfg = gameConfig();
  cfg.scheduledMails = cfg.scheduledMails.filter((m) => m.sent);
  return cfg;
}
function gcFeature(name) {
  const f = gameConfig().features;
  return !f || f[name] !== false;
}
function applyRankReset(cfg) {
  if (!cfg.rank || !cfg.rank.reset_requested) return false;
  v27Store();
  for (const uid of Object.keys(store.stats))
    if (store.stats[uid]) {
      store.stats[uid].rankPoints = 0;
      store.stats[uid].rankPeak = 0;
    }
  for (const k of Object.keys(store.claims))
    if (k.includes("|rank_reward|")) delete store.claims[k];
  cfg.rank.reset_requested = false;
  adminLog("info", "rank points reset by admin config");
  return true;
}
function broadcastGameConfig() {
  const msg = { t: "game_config", game_config: publicGameConfig() };
  clients.forEach((c) => { if (c.playerId) send(c, msg); });
}
function saveGameConfig(input) {
  const merged = GameConfig.mergeGameConfig(gameConfig(), input);
  if (merged.error) return merged;
  store.gameConfig = merged.config;
  applyRankReset(store.gameConfig);
  saveStore();
  checkScheduledMails();
  broadcastGameConfig();
  adminLog("info", "game config saved: " + merged.changed.join(","));
  return { config: gameConfig(), changed: merged.changed };
}
function resetGameConfigSections(sections) {
  const r = GameConfig.resetGameConfig(gameConfig(), sections);
  if (r.error) return r;
  store.gameConfig = r.config;
  saveStore();
  broadcastGameConfig();
  adminLog("info", "game config reset: " + r.changed.join(","));
  return { config: gameConfig(), changed: r.changed };
}
/* config missions + stat tracking. Admin custom missions carry
   their own stat (game_config schema) so they progress/claim;
   built-in ids fall back to the MISSIONS table stat.
   event_1 crate reward is kept from the old table. */
function effectiveMissions() {
  return gameConfig().missions.map((m) => {
    const def = MISSIONS.find((d) => d.id === m.id);
    const reward = { coins: m.reward_coins, xp: m.reward_xp,
      granite: m.reward_granite || 0 };
    if (def && def.reward && def.reward.crate) reward.crate = 1;
    return { id: m.id, title: m.title, desc: m.desc,
      period: m.period === "daily" ? "day"
        : m.period === "weekly" ? "week" : "all",
      periodName: m.period,
      /* admin custom mission stat wins; built-in id falls back
         to its known stat so old configs still progress */
      stat: m.stat || (def ? def.stat : null),
      target: m.target, reward };
  });
}
function allPlayerUids() {
  const uids = new Set(Object.keys(store.players || {}));
  for (const k of Object.keys(store.accounts || {})) {
    const acc = store.accounts[k];
    if (acc && acc.uid) uids.add(acc.uid);
  }
  return [...uids];
}
function queueMailReward(uid, title, body, coins, granite, mailId) {
  const message = title + (body ? "\n" + body : "");
  if (coins > 0) queueReward(uid, { currency: "coins",
    amount: coins, message, title, body: body || "",
    scheduledMailId: mailId || null });
  if (granite > 0) queueReward(uid, { currency: "sCoins",
    amount: granite, message, title, body: body || "",
    scheduledMailId: mailId || null });
  if (!(coins > 0) && !(granite > 0))
    queueReward(uid, { currency: null, amount: 0, message,
      title, body: body || "", scheduledMailId: mailId || null });
}
function configDateMs(v) {
  if (typeof v === "number") return v;
  const t = Date.parse(String(v || ""));
  return Number.isFinite(t) ? t : null;
}
function checkScheduledMails() {
  const cfg = gameConfig();
  const due = cfg.scheduledMails.filter((m) => !m.sent &&
    configDateMs(m.send_at) !== null &&
    configDateMs(m.send_at) <= now());
  if (!due.length) return 0;
  const uids = allPlayerUids();
  for (const mail of due) {
    for (const uid of uids)
      queueMailReward(uid, mail.title, mail.body,
        mail.coins, mail.granite, mail.id);
    const stored = store.gameConfig.scheduledMails
      .find((m) => m.id === mail.id);
    if (stored) stored.sent = true;
    adminLog("info", "scheduled mail sent " + mail.id +
      " to " + uids.length + " players");
  }
  saveStore();
  return due.length;
}
setInterval(() => { try { checkScheduledMails(); } catch (e) {} },
  Math.max(100, parseInt(process.env.GAME_CONFIG_TICK_MS ||
    "15000", 10) || 15000)).unref();
setTimeout(() => { try { checkScheduledMails(); } catch (e) {} },
  2000).unref();
function grantWelcomeReward(uid) {
  const w = gameConfig().welcome;
  if (!w || (!w.coins && !w.granite && !w.item_id)) return;
  v27Store();
  const key = uid + "|welcome";
  if (store.claims[key]) return;
  store.claims[key] = now();
  queueMailReward(uid, "Welcome reward", "", w.coins, w.granite,
    "welcome");
  if (w.item_id) queueReward(uid, { currency: null, amount: 0,
    itemId: w.item_id, itemName: w.item_id.toUpperCase(),
    message: "Welcome reward", title: "Welcome reward",
    body: "", scheduledMailId: "welcome" });
  saveStore();
}
function dailyLoginView(uid) {
  const st = statsOf(uid);
  return { day: st.loginStreakDay || 1,
    streak: st.loginStreak || 0,
    claimed_today: st.loginClaimDay === dayKey(),
    rewards: gameConfig().dailyLogin };
}
function claimDailyLogin(uid) {
  const st = statsOf(uid);
  const today = dayKey();
  if (st.loginClaimDay === today)
    return { ok: false, msg: "ALREADY CLAIMED TODAY" };
  const yesterday = new Date(now() - 86400000)
    .toISOString().slice(0, 10);
  st.loginStreak = (st.loginClaimDay === yesterday)
    ? (st.loginStreak || 0) + 1 : 1;
  const day = ((st.loginStreak - 1) % 7) + 1;
  st.loginStreakDay = day;
  st.loginClaimDay = today;
  const row = gameConfig().dailyLogin
    .find((d) => d.day === day) ||
    { day, coins: 0, granite: 0, item_id: "" };
  grantReward(uid, { coins: row.coins, granite: row.granite });
  if (row.item_id)
    grantOwnedItem(uid, row.item_id, null, "DAILY LOGIN", 1);
  saveStore();
  return { ok: true, day, streak: st.loginStreak,
    reward: { coins: row.coins, granite: row.granite,
      item_id: row.item_id } };
}
function storeSalePrice(price) {
  const sale = gameConfig().storeSale;
  if (!sale || !(sale.discount_percent > 0)) return price;
  if (sale.ends_at && configDateMs(sale.ends_at) !== null &&
      configDateMs(sale.ends_at) <= now())
    return price;
  return Math.max(1, Math.floor(price * (100 - sale.discount_percent) / 100));
}
/* ----- suspend (timed; ban is separate and checked first) ----- */
function clearSuspend(uid) {
  if (store.suspensions) delete store.suspensions[uid];
  const acc = accountByUid(uid);
  if (acc) { delete acc.suspend_until; delete acc.suspend_reason; }
  if (store.players[uid]) {
    delete store.players[uid].suspend_until;
    delete store.players[uid].suspend_reason;
  }
}
function suspendInfo(uid) {
  if (!uid) return null;
  let s = (store.suspensions || {})[uid] || null;
  if (!s) {
    const acc = accountByUid(uid);
    const until = (acc && acc.suspend_until) ||
      (store.players[uid] && store.players[uid].suspend_until);
    if (until) s = { suspend_until: until,
      reason: (acc && acc.suspend_reason) ||
        (store.players[uid] &&
          store.players[uid].suspend_reason) || "" };
  }
  if (!s || !s.suspend_until) return null;
  if (s.suspend_until <= now()) {
    clearSuspend(uid); saveStore(); return null;
  }
  return { suspend_until: s.suspend_until,
    reason: s.reason || "", at: s.at || null };
}
function suspendMessage(s) {
  return "Account suspended until " +
    new Date(s.suspend_until).toISOString()
      .slice(0, 16).replace("T", " ") + " UTC" +
    (s.reason ? ". Reason: " + s.reason : "");
}
function suspendFields(s) {
  return s ? { suspended: true, suspend_until: s.suspend_until,
      suspend_reason: s.reason, reason: s.reason,
      msg: suspendMessage(s) }
    : { suspended: false, suspend_until: null,
        suspend_reason: "", reason: "" };
}
function setSuspend(uid, until, reason) {
  if (!store.suspensions || typeof store.suspensions !== "object")
    store.suspensions = {};
  store.suspensions[uid] = { suspend_until: until,
    reason: reason || "", at: now() };
  const acc = accountByUid(uid);
  if (acc) { acc.suspend_until = until;
    acc.suspend_reason = reason || ""; }
  if (store.players[uid]) {
    store.players[uid].suspend_until = until;
    store.players[uid].suspend_reason = reason || "";
  }
  saveStore();
  const conn = clients.get(uid);
  if (conn) {
    try {
      send(conn, Object.assign({ t: "error", code: "suspended" },
        suspendFields(suspendInfo(uid))));
      conn.close();
    } catch (e) { /* already gone */ }
  }
  return suspendInfo(uid);
}
/* duration: "1h|6h|1d|3d|7d|30d" (or any <n>h/<n>d), or
   days/customDays + hours + minutes, or explicit suspend_until */
function parseSuspendUntil(d) {
  const explicit = d.suspend_until ?? d.until;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    const t = typeof explicit === "number"
      ? explicit : Date.parse(String(explicit));
    if (!Number.isFinite(t))
      return { error: "suspend_until must be a valid timestamp" };
    return { until: t };
  }
  let ms = 0;
  if (d.duration !== undefined && d.duration !== null &&
      d.duration !== "") {
    const m = /^(\d+(?:\.\d+)?)\s*(h|d)$/i
      .exec(String(d.duration).trim());
    if (!m)
      return { error: "duration must be like 1h, 6h, 1d, 3d, 7d, 30d" };
    ms += Number(m[1]) * (m[2].toLowerCase() === "d"
      ? 86400000 : 3600000);
  }
  const days = Number(d.customDays ?? d.custom_days ?? d.days ??
    d.durationDays ?? 0);
  const hours = Number(d.hours ?? d.durationHours ?? 0);
  const minutes = Number(d.minutes ?? d.durationMinutes ?? 0);
  if (![days, hours, minutes].every(Number.isFinite) ||
      days < 0 || hours < 0 || minutes < 0)
    return { error: "days/hours/minutes must be 0 or more" };
  ms += ((days * 24 + hours) * 60 + minutes) * 60000;
  if (!(ms > 0))
    return { error: "duration required (1h/6h/1d/3d/7d/30d or custom days)" };
  if (ms > 365 * 86400000)
    return { error: "suspend max 365 days" };
  return { until: now() + ms };
}

/* ---------- S Pass editor (v2.8.0) ----------
   Pass config server store me rehta hai (store.passConfig), admin
   app GET/POST /admin/pass-config se badalta hai (ADMIN_TOKEN).
   Config shape (contract):
   { season_id, season_name, start_date, end_date, premium_price,
     levels, rewards: [ { level, free: Reward, premium: Reward } ] }
   Reward = { type: "none"|"coins"|"granite"|"item", amount,
              item_id (sirf type=item par) }
   Player ko progress message me pass_config milta hai; pass_claim
   reward ISI config se deta hai. season_id badla to sab players ka
   pass level/sp/claims/premium reset (owned items + balance bache
   rehte hain); same season_id edit = sirf rewards update, no reset. */
/* Game ke built-in item ids (pass.gd grant ids + emotes + admin
   S PASS picker ke saare 70 ids, neeche). Admin catalog items
   (store.catalogItems) iske upar jud jaate hain. */
const BUILTIN_PASS_ITEMS = {
  pass_ticket: { name: "TICKET", section: "inventory_items" },
  crate: { name: "CRATE", section: "inventory_items" },
  pass_cap: { name: "CAP", section: "outfit_head" },
  pass_helmet: { name: "HELMET", section: "inventory_equipment" },
  pass_vest: { name: "VEST", section: "inventory_equipment" },
  pass_armor: { name: "ARMOR SET", section: "s_wears" },
  pass_gun: { name: "GUN", section: "inventory_weapons" },
  pass_s_gun: { name: "S GUN", section: "s_weapons" },
  pass_parachute: { name: "PARACHUTE", section: "inventory_parachute" },
  pass_jeep: { name: "JEEP", section: "inventory_vehicles" },
  emote_clap: { name: "CLAP", section: "character_emotes" },
  emote_dance: { name: "DANCE", section: "character_emotes" },
  emote_salute: { name: "SALUTE", section: "character_emotes" },
  emote_wave: { name: "WAVE", section: "character_emotes" },
  character_hero: { name: "HERO", section: "characters" }
};
/* Admin S PASS editor item picker (MainActivity.kt spItems, 70 ids):
   pass rewards + vehicles + loot_table.gd weapons (28) / scopes (7)
   / attachments (12) / health (5). "crate" upar pehle se hai, baaki
   69 yahan judte hain — warna owner weapon/vehicle chune to save par
   400 unknown item_id aata tha. Section = game owned key
   (game_state.gd OWNED_KEYS / inventory.gd tabs), taaki pass_claim
   grant sahi tab me dikhe: weapons inventory_weapons, vehicles
   inventory_vehicles, scopes/attachments inventory_equipment,
   health inventory_items, horse pets. Bina pass_ wale variants
   (armor/s_gun/gun/...) apne pass_ wale jodidaar ke section me. */
for (const [section, items] of [
  ["inventory_items", [["ticket", "TICKET"], ["bandage", "BANDAGE"],
    ["first_aid", "FIRST AID KIT"], ["medikit", "MEDIKIT"],
    ["painkiller", "PAINKILLER"], ["energy_drink", "ENERGY DRINK"]]],
  ["outfit_head", [["cap", "CAP"]]],
  ["inventory_equipment", [["helmet", "HELMET"], ["vest", "VEST"],
    ["red_dot", "RED DOT SIGHT"],
    ["holographic", "HOLOGRAPHIC SIGHT"], ["scope_2x", "2X SCOPE"],
    ["scope_3x", "3X SCOPE"], ["scope_4x", "4X SCOPE"],
    ["scope_6x", "6X SCOPE"], ["scope_8x", "8X SCOPE"],
    ["suppressor", "SUPPRESSOR"], ["compensator", "COMPENSATOR"],
    ["flash_hider", "FLASH HIDER"], ["vertical_grip", "VERTICAL GRIP"],
    ["angled_grip", "ANGLED GRIP"],
    ["tactical_stock", "TACTICAL STOCK"], ["cheek_pad", "CHEEK PAD"],
    ["extended_mag", "EXTENDED MAG"],
    ["quickdraw_mag", "QUICKDRAW MAG"],
    ["extended_quickdraw_mag", "EXTENDED QUICKDRAW MAG"],
    ["laser_sight", "LASER SIGHT"], ["bullet_loops", "BULLET LOOPS"]]],
  ["s_wears", [["armor", "ARMOR SET"]]],
  ["inventory_weapons", [["gun", "GUN"], ["ak47", "VAK-7"],
    ["m4a1", "N4A1"], ["scar_l", "SCER 16"], ["hk416", "HAWK-416"],
    ["aug", "AUC 3"], ["p90", "P-90C"], ["mp5", "MPK5"],
    ["vector", "VEC-9"], ["uzi", "UZ-9"], ["benelli_m4", "SG-101"],
    ["remington_870", "SG-87"], ["spas12", "SG-12X"],
    ["awm", "AW3M"], ["barrett_m82", "B-50"], ["m24", "M-24S"],
    ["dragunov", "DMR-7"], ["sr25", "SR-14"], ["vss", "VS-9"],
    ["m249", "LM-249"], ["pkm", "LM-7"], ["crossbow", "CROSSBOW"],
    ["glock17", "P-17G"], ["desert_eagle", "DESERT PISTOL"],
    ["knife", "KNIFE"], ["machete", "MACHETE"], ["axe", "AXE"],
    ["bat", "BAT"], ["pan", "PAN"]]],
  ["s_weapons", [["s_gun", "S GUN"]]],
  ["inventory_parachute", [["parachute", "PARACHUTE"]]],
  ["inventory_vehicles", [["jeep", "JEEP"], ["sedan", "SEDAN"],
    ["minitruck", "MINI TRUCK"], ["hypercar", "HYPERCAR"],
    ["sportbike", "SPORT BIKE"], ["advbike", "ADVENTURE BIKE"],
    ["atv", "ATV"], ["monster", "MONSTER TRUCK"]]],
  ["pets", [["horse", "HORSE"]]]
]) {
  for (const [id, name] of items)
    if (!BUILTIN_PASS_ITEMS[id])
      BUILTIN_PASS_ITEMS[id] = { name, section };
}
/* Levan emotes Store (owner 29 Dec 2026): saare emote/gesture +
   dance Store me purchasable (GRANITE, price high; Admin
   game-config emoteStore se edit). Kharidne par owned section
   character_emotes, phir game Emotes section me equip max 6.
   Admin catalog me wahi id ho to admin wala item jeetega. */
const EMOTE_GESTURES = ["clapping", "cheering", "victory", "waving",
  "two_hand_wave", "salute", "formal_bow", "thumbs_up", "laughing",
  "excited", "blow_a_kiss", "thankful", "shrugging", "head_nod_yes",
  "acknowledging", "pointing_forward", "angry_gesture", "yelling",
  "roar", "flexing_muscles", "taunt", "dismissing_gesture",
  "defeated", "crying"];
const EMOTE_DANCES = ["belly_dance", "belly_dance_groove",
  "hip_hop_slide", "hip_hop_side_step", "salsa_dance", "samba_dance",
  "rumba_dance", "swing_dance", "house_dance", "jazz_dance",
  "robot_dance", "twist_dance", "macarena_dance", "ymca_dance",
  "gangnam_style", "chicken_dance", "running_man", "silly_dance",
  "thriller_part_1", "thriller_part_2", "breakdance_uprock",
  "breakdance_footwork", "breakdance_flair", "northern_soul_spin"];
function emoteStoreItems() {
  const cfg = (gameConfig() || {}).emoteStore || {};
  const gp = Number.isFinite(cfg.gesture_granite)
    ? cfg.gesture_granite : 299;
  const dp = Number.isFinite(cfg.dance_granite)
    ? cfg.dance_granite : 499;
  /* Levan salute clip default free SALUTE (emote_salute) se
     alag hai — id bhi alag (emote_salute_levan, naam SALUTE 2),
     warna kharida hua duplicate id se game me gayab ho jaata
     tha (30 Dec check). Game catalog me bhi wahi id hai. */
  const mk = (clip, price) => ({ id: clip === "salute"
      ? "emote_salute_levan" : "emote_" + clip, type: "emote",
    name: clip === "salute" ? "SALUTE 2"
      : clip.replace(/_/g, " ").toUpperCase(), anim: clip,
    section: "character_emotes", currency: "sCoins", price,
    rarity: "", iconUrl: "", modelUrl: "", active: true });
  return [...EMOTE_GESTURES.map((c) => mk(c, gp)),
    ...EMOTE_DANCES.map((c) => mk(c, dp))];
}
/* HERO dusra character Store CHARACTERS section me (boss
   2 Jan 2027): 999 GRANITE default, Admin game-config
   characterStore.hero_granite se edit. Kharidne par owned
   section characters, game me equip hota hai. Levan default
   free hai, server catalog me nahi. */
function characterStoreItems() {
  const cfg = (gameConfig() || {}).characterStore || {};
  const price = Number.isFinite(cfg.hero_granite)
    ? cfg.hero_granite : 999;
  return [{ id: "character_hero", type: "character",
    name: "HERO", section: "characters", currency: "sCoins",
    price, rarity: "", iconUrl: "", modelUrl: "",
    active: true }];
}
function catalogWithEmotes() {
  const admin = (Array.isArray(store.catalogItems)
    ? store.catalogItems : []).filter((it) => it && it.active !== false);
  const have = new Set(admin.map((it) => String(it.id)));
  return [...admin,
    ...emoteStoreItems().filter((it) => !have.has(it.id)),
    ...characterStoreItems().filter((it) => !have.has(it.id))];
}
function knownPassItems() {
  const out = {};
  for (const id of Object.keys(BUILTIN_PASS_ITEMS))
    out[id] = { id, name: BUILTIN_PASS_ITEMS[id].name,
      section: BUILTIN_PASS_ITEMS[id].section, source: "builtin" };
  for (const it of (Array.isArray(store.catalogItems)
      ? store.catalogItems : [])) {
    if (!it || !it.id) continue;
    const section = /^[a-z_]{1,40}$/.test(String(it.section || ""))
      ? String(it.section) : "inventory_items";
    out[String(it.id)] = { id: String(it.id),
      name: String(it.name || it.id), section, source: "catalog",
      rarity: it.rarity || "", iconUrl: it.iconUrl || "",
      modelUrl: it.modelUrl || "" };
  }
  return out;
}
/* Resolve an admin item reference given by id OR by display
   name (e.g. "ak47", "VAK-7", "FIRST AID KIT", a catalog name)
   to a real owned item {id,name,section,...}. Unknown custom
   names still grant as a visible inventory item (slug id) —
   never silently dropped. */
function resolveItem(itemId, itemName) {
  const known = knownPassItems();
  const norm = (v) => String(v || "").trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
  const byNorm = {};
  for (const id of Object.keys(known)) {
    byNorm[norm(id)] = known[id];
    if (known[id].name) byNorm[norm(known[id].name)] = known[id];
  }
  for (const cand of [itemId, itemName]) {
    if (!cand) continue;
    if (known[String(cand).trim()]) return known[String(cand).trim()];
    const hit = byNorm[norm(cand)];
    if (hit) return hit;
  }
  const rawName = String(itemName || itemId || "").trim()
    .slice(0, 80);
  const rawId = String(itemId || "").trim().slice(0, 80);
  const slug = (rawId && /^[A-Za-z0-9_-]+$/.test(rawId))
    ? rawId
    : rawName.toLowerCase().replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "").slice(0, 64) || "item";
  return { id: slug, name: (rawName || slug).toUpperCase(),
    section: "inventory_items", source: "custom" };
}
/* Grant into the real owned store (progress.owned), in the
   item's own section so it is visible in the right tab. */
function grantOwnedItem(uid, itemId, itemName, category, count) {
  const meta = resolveItem(itemId, itemName);
  const o = ownedOf(uid);
  const section = /^[a-z_]{1,40}$/.test(String(meta.section || ""))
    ? meta.section : "inventory_items";
  if (!Array.isArray(o[section])) o[section] = [];
  const n = Math.max(1, count | 0 || 1);
  let item = o[section].find((x) => x && x.id === meta.id);
  if (item) item.count = (item.count | 0 || 1) + n;
  else {
    item = { id: meta.id, name: meta.name,
      category: category || "ADMIN", count: n };
    if (meta.rarity) item.rarity = meta.rarity;
    if (meta.iconUrl) item.iconUrl = meta.iconUrl;
    if (meta.modelUrl) item.modelUrl = meta.modelUrl;
    o[section].push(item);
  }
  saveStore();
  return { id: item.id, name: item.name, section,
    count: item.count };
}
/* Default SEASON 01: pass.gd reward cells ka mirror, 20 levels par.
   pass.gd 50 levels ka 6-icon cycle hai (index posmod(lv-11,6)):
   free icons coins200/ticket/cap/xp x2/crate/coins300,
   excl icons granite60/helmet/vest/s_gun/parachute/jeep;
   level 1 par index 2 = cap + vest.
   Contract me xp type nahi hai, isliye xp x2 cell = coins 200.
   Level 20 = pass.gd ke pinned MAX column jaisa: free gun +
   premium armor set. */
function defaultPassConfig() {
  // Rewards abhi daale nahi (29 Dec): blank, admin editor bharega.
  const freeCycle = Array(6).fill({ type: "none", amount: 0 });
  const premiumCycle = Array(6).fill({ type: "none", amount: 0 });
  const rewards = [];
  for (let lv = 1; lv <= 20; lv++) {
    const i = ((lv - 11) % 6 + 6) % 6; /* pass.gd posmod(lv-11,6) */
    rewards.push({ level: lv,
      free: Object.assign({}, freeCycle[i]),
      premium: Object.assign({}, premiumCycle[i]) });
  }
  rewards[19] = { level: 20,
    free: { type: "none", amount: 0 },
    premium: { type: "none", amount: 0 } };
  return { season_id: "season_01", season_name: "SEASON 01",
    start_date: "2026-12-28", end_date: "2027-01-27",
    premium_price: 899, levels: 20, rewards };
}
function passInt(v) {
  if (typeof v === "boolean" || v === null || v === undefined)
    return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}
function passDateOk(v) {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v))
    return false;
  const d = new Date(v + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) &&
    d.toISOString().slice(0, 10) === v;
}
/* Ek reward validate+normalize. {reward} ya {error} return. */
function validatePassReward(r, where, known, checkItems) {
  if (!r || typeof r !== "object" || Array.isArray(r))
    return { error: where + ": reward object required" };
  const type = String(r.type || "");
  if (!["none", "coins", "granite", "item"].includes(type))
    return { error: where + ": bad reward type" };
  if (type === "none") return { reward: { type: "none", amount: 0 } };
  const amount = passInt(r.amount);
  const cap = type === "coins" ? 1000000
    : type === "granite" ? 100000 : 100;
  if (amount === null || amount < (type === "item" ? 1 : 0) ||
      amount > cap)
    return { error: where + ": amount out of range (max " + cap + ")" };
  if (type === "item") {
    const itemId = String(r.item_id || "").trim();
    if (!itemId)
      return { error: where + ": item_id required" };
    if (checkItems && !known[itemId])
      return { error: where + ": unknown item_id " + itemId.slice(0, 64) };
    return { reward: { type, item_id: itemId, amount } };
  }
  return { reward: { type, amount } };
}
/* Poora config validate+normalize (rewards har level ke liye,
   missing level = none/none). {config} ya {error}. checkItems
   false sirf stored config load karne ke liye hai, taaki catalog
   item delete hone par saved season default par na gir jaye. */
function validatePassConfig(input, checkItems) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    return { error: "pass config object required" };
  const seasonId = String(input.season_id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(seasonId))
    return { error: "season_id required (letters/numbers/_/-, max 64)" };
  const seasonName = String(input.season_name || "").trim();
  if (!seasonName || seasonName.length > 40)
    return { error: "season_name required, max 40 chars" };
  const prev = (store.passConfig && typeof store.passConfig === "object")
    ? store.passConfig : defaultPassConfig();
  const startDate = input.start_date === undefined
    ? String(prev.start_date || "") : String(input.start_date || "");
  const endDate = input.end_date === undefined
    ? String(prev.end_date || "") : String(input.end_date || "");
  if (!passDateOk(startDate) || !passDateOk(endDate))
    return { error: "start_date/end_date must be YYYY-MM-DD" };
  if (endDate < startDate)
    return { error: "end_date before start_date" };
  const premiumPrice = passInt(input.premium_price);
  if (premiumPrice === null || premiumPrice < 0 ||
      premiumPrice > 100000)
    return { error: "premium_price must be 0..100000" };
  const levels = passInt(input.levels);
  if (levels === null || levels < 1 || levels > 50)
    return { error: "levels must be 1..50" };
  if (!Array.isArray(input.rewards) ||
      input.rewards.length > levels)
    return { error: "rewards array required, max one row per level" };
  const known = knownPassItems();
  const byLevel = {};
  for (const row of input.rewards) {
    if (!row || typeof row !== "object" || Array.isArray(row))
      return { error: "reward row object required" };
    const lv = passInt(row.level);
    if (lv === null || lv < 1 || lv > levels)
      return { error: "reward level out of range 1.." + levels };
    if (byLevel[lv]) return { error: "duplicate reward level " + lv };
    const free = validatePassReward(row.free,
      "level " + lv + " free", known, checkItems);
    if (free.error) return free;
    const premium = validatePassReward(row.premium,
      "level " + lv + " premium", known, checkItems);
    if (premium.error) return premium;
    byLevel[lv] = { level: lv, free: free.reward,
      premium: premium.reward };
  }
  const rewards = [];
  for (let lv = 1; lv <= levels; lv++)
    rewards.push(byLevel[lv] || { level: lv,
      free: { type: "none", amount: 0 },
      premium: { type: "none", amount: 0 } });
  return { config: { season_id: seasonId, season_name: seasonName,
    start_date: startDate, end_date: endDate,
    premium_price: premiumPrice, levels, rewards } };
}
function passConfig() {
  if (!store.passConfig || typeof store.passConfig !== "object" ||
      !Array.isArray(store.passConfig.rewards))
    store.passConfig = defaultPassConfig();
  return JSON.parse(JSON.stringify(store.passConfig));
}
(function initPassConfig() {
  const stored = validatePassConfig(store.passConfig, false);
  store.passConfig = stored.config || defaultPassConfig();
})();
/* Player ka pass state current season ke hisab se. Purana state
   (season_id bina) current season ka mana jata hai — reset nahi. */
function passStateOf(uid) {
  v27Store();
  const cfg = passConfig();
  let pass = store.passState[uid];
  if (!pass || typeof pass !== "object" || Array.isArray(pass))
    pass = store.passState[uid] =
      { level: 1, sp: 0, premium: false, season_id: cfg.season_id };
  if (pass.season_id && pass.season_id !== cfg.season_id) {
    pass.level = 1; pass.sp = 0; pass.premium = false;
    pass.season_id = cfg.season_id;
  }
  if (!pass.season_id) pass.season_id = cfg.season_id;
  pass.level = Math.max(1, Math.min(cfg.levels, pass.level | 0 || 1));
  pass.sp = Math.max(0, pass.sp | 0);
  pass.premium = !!pass.premium;
  return pass;
}
function passClaimKey(uid, seasonId, track, level) {
  return uid + "|pass|" + seasonId + "|" + track + "|" + level;
}
function passClaimedList(uid) {
  v27Store();
  const cfg = passConfig();
  const out = [];
  for (const key of Object.keys(store.claims)) {
    const parts = key.split("|");
    if (parts[0] !== uid || parts[1] !== "pass") continue;
    let track = null, level = null;
    if (parts.length === 5 && parts[2] === cfg.season_id) {
      track = parts[3]; level = parts[4];
    } else if (parts.length === 4 && cfg.season_id === "season_01") {
      track = parts[2]; level = parts[3]; /* purani claim key */
    } else continue;
    if (track === "excl") { out.push("premium_" + level);
      out.push("excl_" + level); }
    else out.push(track + "_" + level);
  }
  return out;
}
function grantPassReward(uid, reward) {
  const bal = balanceOf(uid);
  if (reward.type === "coins") bal.coins += reward.amount;
  else if (reward.type === "granite") bal.granite += reward.amount;
  else if (reward.type === "item") {
    grantOwnedItem(uid, reward.item_id, null, "S PASS",
      reward.amount);
  }
  saveStore();
}
/* Admin save: validate, store, season badla to sab ka pass reset
   (owned/balance safe), online players ko fresh progress bhejo. */
function savePassConfig(input) {
  const checked = validatePassConfig(input, true);
  if (checked.error) return checked;
  const prev = passConfig();
  const cfg = checked.config;
  const seasonReset = prev.season_id !== cfg.season_id;
  store.passConfig = cfg;
  if (seasonReset) {
    v27Store();
    for (const uid of Object.keys(store.passState))
      store.passState[uid] = { level: 1, sp: 0, premium: false,
        season_id: cfg.season_id };
    for (const key of Object.keys(store.claims))
      if (key.split("|")[1] === "pass") delete store.claims[key];
  }
  saveStore();
  clients.forEach((c) => { if (c.playerId) sendProgress(c); });
  adminLog("info", "pass config saved " + cfg.season_id + " " +
    cfg.season_name + " levels " + cfg.levels +
    (seasonReset ? " (season reset)" : ""));
  return { config: passConfig(), season_reset: seasonReset };
}
function leaderboardView(limit) {
  v27Store();
  const uids = new Set(allPlayerUids());
  for (const uid of Object.keys(store.stats || {})) uids.add(uid);
  for (const uid of Object.keys(store.balances || {}))
    if (playerExists(uid)) uids.add(uid);
  return [...uids].map((uid) => {
    const st = store.stats[uid] || {};
    const bal = balanceView(uid);
    const acc = accountByUid(uid);
    return { id: uid, uid, gaming_uid: gamingUidOf(uid),
      name: (acc && (acc.name || acc.username)) ||
        (store.players[uid] || {}).name || uid,
      nickname: (acc && acc.name) ||
        (store.players[uid] || {}).name || null,
      kills: st.kills || 0, wins: st.wins || 0,
      deaths: st.deaths || 0, damage: st.damage || 0,
      headshots: st.headshots || 0, matches: st.matches || 0,
      level: st.level || 1, xp: st.xp || 0,
      rankPoints: Math.max(0, st.rankPoints || 0),
      rank: RankSystem.rankInfo(st.rankPoints).name,
      coins: bal.coins, granite: bal.granite, sCoins: bal.granite,
      balance: bal,
      avatar: store.avatars[uid] || "",
      online: clients.has(uid) };
  }).sort((a, b) => (b.rankPoints - a.rankPoints) ||
    (b.wins - a.wins) || (b.kills - a.kills)).slice(0, limit || 50);
}
/* Economy totals from the real balances store (admin stats /
   players). Only known players count. */
function economyView() {
  v27Store();
  let totalCoins = 0, totalGranite = 0, tracked = 0;
  for (const uid of allPlayerUids()) {
    const bal = balanceView(uid);
    totalCoins += bal.coins; totalGranite += bal.granite;
    if (store.balances[uid]) tracked++;
  }
  return { totalCoins, totalGranite,
    total_coins: totalCoins, total_granite: totalGranite,
    coins: totalCoins, granite: totalGranite, sCoins: totalGranite,
    players: allPlayerUids().length, balances_tracked: tracked };
}
function communityView(selfId) {
  const out = [];
  clients.forEach((c, uid) => {
    if (uid !== selfId) out.push({ id: uid, name: c.name, online: true,
      inMatch: !!(c.room && c.room.started),
      avatar: store.avatars[uid] || "" });
  });
  return out.slice(0, 100);
}
/* ----- matchmaking ----- */
function matchRoomView(room) { return roomView(room); }
function spawnJoinWindowMs() {
  if (process.env.SPAWN_JOIN_MS)
    return Math.max(0, parseInt(process.env.SPAWN_JOIN_MS, 10) || 0);
  const c = gameConfig().spawnIsland || {};
  const sec = Number(c.timer_sec);
  return 7000 + Math.round((Number.isFinite(sec) ? sec : 30) * 1000);
}
function startMatchRoom(room) {
  if (room.started) return;
  if (room.queueTimer) clearTimeout(room.queueTimer);
  initRoom(room);
  room.started = true;
  room.startedAt = now();
  room.winnerId = null; room.winnerTeam = null;
  room.zonePlan = null;
  armTdmTimer(room);
  const cap = modeCapacity(room.mode);
  const key = poolKey(room.mode, room.ranked, room.map);
  if (room.mode === "tdm") {
    /* TDM: spawn island / plane nahi, seedha arena match.
       Late-join window chhota (loading) — bot ki jagah real. */
    room.spawnJoinUntil = now() + 7000;
    room.zoneStartAt = 0;
    room.phase = "match";
  } else {
    /* Spawn island: loading + timer tak late-join, bot ki jagah
       real, kul capacity hi. Zone plane phase se server clock. */
    room.spawnJoinUntil = now() + spawnJoinWindowMs();
    room.zoneStartAt = room.spawnJoinUntil;
    room.phase = "spawn_island";
  }
  room.phaseAt = now();
  waitingMatches.set(key, room);
  room.spawnJoinTimer = setTimeout(() => {
    if (waitingMatches.get(key) === room)
      waitingMatches.delete(key);
  }, Math.max(50, room.spawnJoinUntil - now() + 50));
  if (room.spawnJoinTimer.unref) room.spawnJoinTimer.unref();
  room.seed = (Math.random() * 1e9) | 0;
  room.startAt = now() + 7000;
  const list = [...room.players.values()].filter((pp) => clients.has(pp.id));
  room.startedWith = list.length;
  assignMatchId(room, list.length);
  /* Squad/team: party group saath. BR squad 4-4 ke (Classic
     70 = 17 squad + 2, Quick 40 = 10, Longshot 30 = 7 + 2);
     TDM blue pehle
     4 (group poora fit ho tabhi), baaki red — party tootti nahi. */
  const groups = room.groups && room.groups.length
    ? room.groups : list.map((pp) => [pp.id]);
  let squad = 0, inSquad = 0;
  const squadOf = {};
  for (const g of groups) {
    const members = g.filter((id) => room.players.has(id));
    if (!members.length) continue;
    if (inSquad > 0 && inSquad + members.length > 4) { squad++; inSquad = 0; }
    for (const id of members) { squadOf[id] = squad; inSquad++; }
    if (inSquad >= 4) { squad++; inSquad = 0; }
  }
  list.forEach((pp, i) => {
    pp.alive = true; pp.hp = 200; pp.kills = 0; pp.deaths = 0;
    pp.knocked = false; pp.bleed = 0; pp.knockCount = 0;
    pp.lastHitBy = null;
    pp.lastAttackerName = ""; pp.lobby = false; pp.hasPos = false;
    pp.damageDealt = 0; pp.placement = null; pp.minPlacement = null;
    pp.lastZoneDamageAt = 0;
    pp.earlyLeaver = false; pp.recordedResult = null;
    pp.rejoinDeclined = false; pp.penaltyApplied = false;
    pp.weapon = ""; pp.stance = "stand"; pp.drop = "";
    pp.squad = squadOf[pp.id] !== undefined ? squadOf[pp.id]
      : Math.floor(i / 4);
    pp.team = room.mode === "tdm"
      ? (pp.squad === 0 ? "blue" : "red")
      : "squad" + pp.squad;
    const st = statsOf(pp.id); st.matches++;
    if (list.length > 1) st.squadMatches++;
    bumpPeriod(pp.id, "matches", 1);
    if (list.length > 1) bumpPeriod(pp.id, "squad", 1);
  });
  room.tdmScore = { blue: 0, red: 0 };
  room.lootTaken = new Set();
  room.vehicles = {};
  room.spectators = room.spectators || new Set();
  saveStore();
  broadcastRoom(room, {
    t: "match_start", code: room.code, matchId: room.matchId,
    map: room.map, mode: room.mode,
    ranked: !!room.ranked, phase: room.phase,
    state: "started",
    seed: room.seed, startAt: room.startAt, serverTime: now(),
    hostId: room.hostId, capacity: cap,
    realPlayers: list.length, players_found: list.length,
    botFill: Math.max(0, cap - list.length),
    totalPlayers: cap,
    tdmScore: room.tdmScore, tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room),
    zone: zoneStateAt(room),
    spawn_left_sec: room.mode === "tdm" ? 0
      : Math.max(0, Math.round((room.spawnJoinUntil - now()) / 1000) - 5),
    players: list.map((pp, i) => ({ id: pp.id, name: pp.name, spawn: i,
      squad: pp.squad, team: pp.team,
      avatar: store.avatars[pp.id] || "" }))
  });
  broadcastRoom(room, roomView(room));
  adminLog("info", "match " + room.code + " " + room.mode +
    (room.ranked ? " ranked" : " unranked") +
    " started real=" + list.length +
    " bots=" + Math.max(0, cap - list.length));
}
function bumpPeriod(uid, base, n) {
  const st = statsOf(uid);
  if (st.dayKey !== dayKey()) {
    st.dayKey = dayKey();
    for (const k of Object.keys(st)) if (k.startsWith("d_")) st[k] = 0;
  }
  if (st.weekKey !== weekKey()) {
    st.weekKey = weekKey();
    for (const k of Object.keys(st)) if (k.startsWith("w_")) st[k] = 0;
  }
  st["d_" + base] = (st["d_" + base] || 0) + n;
  st["w_" + base] = (st["w_" + base] || 0) + n;
}
/* Matchmaking pool (owner logic): first join opens pool with
   random wait_min..wait_max sec window (default 4-5s,
   boss 2 Jan 2027 18:54 IST: 13s tak ka fake timer 5s tak). Few
   players (mode ke kul ke aadhe se kam: Classic <35, Quick
   <20, Longshot <15) at window end -> start, bots fill to
   mode capacity (70/40/30/8). Many players: keep collecting
   while arrivals are active; start when full, or arrivals
   quiet for one initial-window length, or hard cap
   max_timer_min (default 5 min) from first join. */
function matchmakingConfig() {
  const c = gameConfig().matchmaking || {};
  return {
    waitMinMs: MATCH_WAIT_MS !== null ? MATCH_WAIT_MS
      : Math.round((Number(c.wait_min_sec) || 4) * 1000),
    waitMaxMs: MATCH_WAIT_MS !== null ? MATCH_WAIT_MS
      : Math.round((Number(c.wait_max_sec) || 5) * 1000),
    capMs: Math.round((Number(c.max_timer_min) || 5) * 60000)
  };
}
function poolEtaMs(room) {
  return Math.max(0, (room.queueStartAt || now()) - now());
}
function queueBroadcast(room) {
  broadcastRoom(room, { t: "match_queue", code: room.code,
    state: "waiting", mode: room.mode, map: room.map,
    ranked: !!room.ranked, phase: room.phase || "lobby",
    players: room.players.size,
    players_found: room.players.size,
    capacity: modeCapacity(room.mode),
    eta_sec: Math.ceil(poolEtaMs(room) / 1000),
    startsAt: room.queueStartAt || null,
    deadlineAt: room.poolDeadlineAt || null,
    playerIds: [...room.players.keys()],
    serverTime: now() });
}
function schedulePoolTimer(room) {
  if (room.queueTimer) clearTimeout(room.queueTimer);
  if (room.started || !rooms.has(room.code)) return;
  if (room.players.size >= modeCapacity(room.mode)) {
    startMatchRoom(room); return;
  }
  const t = now();
  let wakeAt;
  if (room.players.size >= collectThreshold(room.mode)) {
    /* collecting: quiet period = initial window length */
    wakeAt = Math.min(room.poolDeadlineAt,
      Math.max(t + 50, room.poolLastJoinAt + room.poolWaitMs));
  } else {
    wakeAt = Math.min(room.poolDeadlineAt,
      room.poolCreatedAt + room.poolWaitMs);
  }
  room.queueStartAt = wakeAt;
  room.queueTimer = setTimeout(() => poolTimerFired(room),
    Math.max(10, wakeAt - t));
  if (room.queueTimer.unref) room.queueTimer.unref();
}
function poolTimerFired(room) {
  if (room.started || !rooms.has(room.code) ||
      room.players.size === 0) return;
  const t = now();
  if (room.players.size >= modeCapacity(room.mode) ||
      t >= room.poolDeadlineAt) { startMatchRoom(room); return; }
  if (room.players.size >= collectThreshold(room.mode) &&
      t - room.poolLastJoinAt < room.poolWaitMs) {
    schedulePoolTimer(room); queueBroadcast(room); return;
  }
  startMatchRoom(room);
}
function poolPlayerLeft(room) {
  if (!room || room.kind !== "match" || room.started) return;
  if (room.players.size === 0) {
    if (room.queueTimer) clearTimeout(room.queueTimer);
    const k = poolKey(room.mode, room.ranked, room.map);
    if (waitingMatches.get(k) === room)
      waitingMatches.delete(k);
    rooms.delete(room.code);
    return;
  }
  schedulePoolTimer(room);
  queueBroadcast(room);
}
function lateJoinMatch(conn, room, party) {
  const fresh = party.filter((id) => !room.players.has(id));
  if (!fresh.length) { queueBroadcast(room); return; }
  room.groups = room.groups || [];
  room.groups.push(fresh.slice());
  /* Squad: aakhri squad me jagah ho aur party poori fit ho to
     wahi, warna naya squad — party kabhi tootti nahi. */
  const counts = {};
  for (const pl of room.players.values())
    if (clients.has(pl.id))
      counts[pl.squad || 0] = (counts[pl.squad || 0] || 0) + 1;
  let squad = Math.max(0, ...Object.keys(counts).map(Number));
  if ((counts[squad] || 0) + fresh.length > 4) squad++;
  const joined = [];
  for (const id of fresh) {
    const c = clients.get(id);
    if (!c) continue;
    const pl = joinRoom(c, room);
    pl.alive = true; pl.hp = 200; pl.kills = 0; pl.deaths = 0;
    pl.knocked = false; pl.bleed = 0; pl.knockCount = 0;
    pl.lastHitBy = null;
    pl.lastAttackerName = ""; pl.lobby = false; pl.hasPos = false;
    pl.squad = squad;
    pl.team = room.mode === "tdm"
      ? (squad === 0 ? "blue" : "red") : "squad" + squad;
    pl.damageDealt = 0; pl.placement = null; pl.minPlacement = null;
    const st = statsOf(id); st.matches++;
    if (room.players.size > 1) st.squadMatches++;
    bumpPeriod(id, "matches", 1);
    if (room.players.size > 1) bumpPeriod(id, "squad", 1);
    removeOneBotForLateJoin(room);
    joined.push(pl);
  }
  if (!joined.length) return;
  const list = [...room.players.values()].filter((pl) => clients.has(pl.id));
  const cap = modeCapacity(room.mode);
  const botFill = Math.max(0, cap - list.length);
  const spawnLeftSec = Math.max(0,
    Math.round(((room.spawnJoinUntil || now()) - now()) / 1000) - 5);
  const players = list.map((pl, i) => ({ id: pl.id, name: pl.name,
    spawn: i, squad: pl.squad, team: pl.team,
    avatar: store.avatars[pl.id] || "" }));
  for (const pl of joined) {
    const c = clients.get(pl.id);
    if (c) send(c, { t: "match_start", code: room.code,
      matchId: room.matchId || "", map: room.map,
      mode: room.mode, ranked: !!room.ranked, phase: room.phase,
      state: "started", lateJoin: true,
      seed: room.seed, startAt: room.startAt, serverTime: now(),
      hostId: room.hostId, capacity: cap,
      realPlayers: list.length, players_found: list.length,
      botFill, totalPlayers: cap,
      tdmScore: room.tdmScore, tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room),
      zone: zoneStateAt(room),
      spawn_left_sec: spawnLeftSec, players });
  }
  /* Baaki clients: naya asli player = ek bot kam, kul mode wala hi. */
  broadcastRoom(room, { t: "player_joined", code: room.code,
    players: players.filter((pl) =>
      joined.some((j) => j.id === pl.id)),
    realPlayers: list.length, botFill,
    totalPlayers: cap }, conn.playerId);
  saveStore();
  adminLog("info", "match " + room.code + " late-join real=" +
    list.length + " bots=" + botFill);
}
/* Squad leader/READY (owner 29 Dec 2026): jisne invite kiya wahi
   leader (host), sirf leader START kar sakta hai, aur tabhi jab
   baaki saare online member READY hon. Solo par koi rok nahi.
   Rok ho to message, warna null. */
function squadStartBlock(conn) {
  const room = conn.room;
  if (!room || room.started || room.kind === "match") return null;
  const members = [...room.players.values()]
    .filter((p) => clients.has(p.id));
  if (members.length <= 1) return null;
  if (room.hostId !== conn.playerId)
    return "Only the squad leader can start";
  const notReady = members.filter(
    (p) => p.id !== room.hostId && !p.ready);
  if (notReady.length)
    return "Waiting for teammates to get ready";
  return null;
}
function findMatch(conn, m) {
  if (!featureOn("matchmaking")) {
    send(conn, { t: "error", msg: "Matchmaking is off right now." });
    return;
  }
  const ban = banInfo(conn.playerId);
  if (ban) {
    send(conn, { t: "error", code: "banned", msg: banMessage(ban) });
    return;
  }
  const susp = suspendInfo(conn.playerId);
  if (susp) {
    send(conn, Object.assign({ t: "error", code: "suspended" },
      suspendFields(susp)));
    return;
  }
  const squadBlock = squadStartBlock(conn);
  if (squadBlock) {
    send(conn, { t: "error", code: "squad_not_ready",
      msg: squadBlock });
    return;
  }
  const mm = parseMapMode(m, null);
  /* Ranked cooldown (owner 30 Dec): baar-baar early leave par
     ranked kuch der band, unranked khula rahega. */
  if (mm.ranked) {
    const st = statsOf(conn.playerId);
    const leftMs = (st.rankedBanUntil || 0) - now();
    if (leftMs > 0) {
      send(conn, { t: "error", code: "ranked_cooldown",
        msg: "Ranked cooldown — " +
          Math.ceil(leftMs / 60000) + " min left",
        cooldownLeftSec: Math.ceil(leftMs / 1000),
        rankedBanUntil: st.rankedBanUntil });
      return;
    }
  }
  const gcModes = gameConfig().modes;
  if ((mm.mode === "classic" && !gcModes.classic) ||
      (mm.mode === "quick" && gcModes.quick === false) ||
      (mm.mode === "longshot" && gcModes.longshot === false) ||
      (mm.mode === "tdm" && !gcModes.tdm)) {
    send(conn, { t: "error", msg: "This mode is off right now." });
    return;
  }
  /* party (squad room, match shuru nahi) saath jayegi */
  let party = [conn.playerId];
  if (conn.room && !conn.room.started && conn.room.kind !== "match") {
    party = [...conn.room.players.keys()].filter((id) => clients.has(id));
    if (!party.includes(conn.playerId)) party = [conn.playerId];
  }
  /* already in forming pool: just re-send state */
  if (conn.room && conn.room.kind === "match" &&
      !conn.room.started) {
    queueBroadcast(conn.room);
    return;
  }
  const cap = modeCapacity(mm.mode);
  const key = poolKey(mm.mode, mm.ranked, mm.map);
  let room = waitingMatches.get(key);
  if (room && room.started) {
    /* Spawn-island window: asli player ab bhi join, bot ki jagah. */
    const realNow = [...room.players.values()]
      .filter((pl) => clients.has(pl.id)).length;
    if (now() < (room.spawnJoinUntil || 0) &&
        realNow + party.length <= cap) {
      lateJoinMatch(conn, room, party);
      return;
    }
    room = null;
  }
  if (room && (!rooms.has(room.code) ||
      room.players.size + party.length > cap))
    room = null;
  if (!room) {
    const mmCfg = matchmakingConfig();
    const waitMs = mmCfg.waitMinMs +
      Math.random() * Math.max(0, mmCfg.waitMaxMs - mmCfg.waitMinMs);
    room = { code: roomCode(), hostId: conn.playerId, map: mm.map,
      mode: mm.mode, ranked: mm.ranked, phase: "lobby",
      kind: "match", started: false, startedWith: 0,
      players: new Map(), seed: (Math.random() * 1e9) | 0, startAt: 0,
      tdmScore: { blue: 0, red: 0 }, groups: [],
      poolCreatedAt: now(), poolLastJoinAt: now(),
      poolWaitMs: Math.round(waitMs),
      poolDeadlineAt: now() + mmCfg.capMs,
      queueStartAt: now() + Math.round(waitMs),
      spectators: new Set() };
    rooms.set(room.code, room);
    waitingMatches.set(key, room);
  }
  const fresh = party.filter((id) => !room.players.has(id));
  if (fresh.length) room.groups.push(fresh.slice());
  for (const id of fresh) {
    const c = clients.get(id);
    if (c) joinRoom(c, room);
  }
  room.poolLastJoinAt = now();
  if (room.players.size >= cap) {
    startMatchRoom(room);
    return;
  }
  schedulePoolTimer(room);
  queueBroadcast(room);
  broadcastRoom(room, roomView(room));
}
/* Client asal me jo kind bhejta hai woh sab yahan hona chahiye
   (audit 1 Jan 2027): map_mark (squad pin), crate_claim (box
   item first-come) aur crate_opened client bhejta tha par
   allowlist me the hi nahi — server chup-chaap gira deta tha,
   squad pin kabhi pahunchta hi nahi tha aur crate item dusre
   player ke yahan bhi bacha rehta tha. map_pin2/crate_open
   purane naam bhi rakhe hain (purana client). */
const MATCH_EVENT_KINDS = ["loot_taken", "tdm_point",
  "vehicle_enter", "vehicle_leave",
  "vehicle_state", "horse_enter", "horse_leave", "horse_state",
  "airdrop", "grenade", "emote", "map_pin2", "map_mark",
  "door", "crate_open", "crate_opened", "crate_claim",
  /* Gun exchange bhaagte hue (owner 31 Dec 2026): dusre
     player par swap clip dikhane ka relay. Position slow
     state se khud sync hoti hai, ye sirf animation hai. */
  "weapon_swap"];
function handleV27(conn, m, room, me) {
  const uid = conn.playerId;
  switch (m.t) {
    case "find_match":
    case "matchmaking_join": findMatch(conn, m); return true;
    case "cancel_match":
    case "matchmaking_cancel":
    case "cancel_find_match": {
      if (room && room.kind === "match" && !room.started) {
        /* Leader cancel kare to squad ke baaki member bhi counting
           band karein (sirf apni party, pool ke ajnabi nahi). */
        const grp = (room.groups || []).find((g) => g.includes(uid)) || [];
        for (const id of grp) {
          if (id === uid) continue;
          const c = clients.get(id);
          if (c && c.room === room) {
            leaveRoom(c, true);
            send(c, { t: "match_cancelled", state: "cancelled" });
          }
        }
        leaveRoom(conn, true); /* pool cleanup in leaveRoom */
        send(conn, { t: "match_cancelled", state: "cancelled" });
      } else {
        send(conn, { t: "match_cancelled", state: "cancelled" });
      }
      return true;
    }
    case "match_event": {
      if (!room || !me || !room.started) return true;
      const kind = String(m.kind || "");
      if (!MATCH_EVENT_KINDS.includes(kind)) return true;
      if (!rateOk(conn, "mevent", 30)) return true;
      const data = (m.data && typeof m.data === "object") ? m.data : {};
      if (JSON.stringify(data).length > 4096) return true;
      if (kind === "loot_taken") {
        const lootId = String(data.lootId || "").slice(0, 64);
        if (!lootId) return true;
        room.lootTaken = room.lootTaken || new Set();
        if (room.lootTaken.has(lootId)) {
          send(conn, { t: "match_event", kind: "loot_denied",
            from: uid, data: { lootId } });
          return true;
        }
        room.lootTaken.add(lootId);
      }
      if (kind === "vehicle_enter" || kind === "horse_enter") {
        const vid = String(data.id || "").slice(0, 64);
        room.vehicles = room.vehicles || {};
        if (vid && room.vehicles[vid] && room.vehicles[vid] !== uid) {
          send(conn, { t: "match_event", kind: "vehicle_denied",
            from: uid, data: { id: vid } });
          return true;
        }
        if (vid) room.vehicles[vid] = uid;
      }
      if (kind === "vehicle_leave" || kind === "horse_leave") {
        const vid = String(data.id || "").slice(0, 64);
        if (room.vehicles && room.vehicles[vid] === uid)
          delete room.vehicles[vid];
      }
      if (kind === "tdm_point") {
        /* Bot-involved kill ka point: player kill apni team ka,
           bot-vs-bot sirf host. Rate + samay plausibility. */
        if (room.mode !== "tdm" || room.phase === "finished")
          return true;
        const team = String(data.team || "");
        if (!["blue", "red"].includes(team)) return true;
        const isHost = room.hostId === uid;
        if (!isHost && me.team !== team) return true;
        if (!rateOk(conn, "tdmpoint", 2)) return true;
        const elapsed = (now() - (room.startedAt || now())) / 1000;
        const total = room.tdmScore.blue + room.tdmScore.red;
        if (total > 4 + elapsed / 2) return true;
        room.tdmScore[team]++;
        /* Leaderboard credit: client killer/victim naam
           bhejta hai (YOU = report karne wala player, warna
           bot naam). Pehle sirf score judta tha, kills
           server par 0 rehte the — rejoin par gayab. */
        const killerName = String(data.killer || "").slice(0, 40);
        const victimName = String(data.victim || "").slice(0, 40);
        if (killerName === "YOU") {
          me.kills = (me.kills || 0) + 1;
        } else if (killerName) {
          const kb = (room.bots || []).find(
            (b) => b.name === killerName);
          if (kb) { kb.kills = (kb.kills || 0) + 1;
            kb.damageDealt = (kb.damageDealt || 0) + 200; }
        }
        if (victimName) {
          const vb = (room.bots || []).find(
            (b) => b.name === victimName);
          if (vb) vb.deaths = (vb.deaths || 0) + 1;
        }
        broadcastRoom(room, { t: "tdm_score",
          tdmScore: room.tdmScore, tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room) });
        if (room.tdmScore[team] >= TDM_TARGET)
          finishTdm(room, team);
        return true;
      }
      if ((kind === "map_pin2" || kind === "map_mark") &&
          room.kind === "match") {
        /* squad pin: dushman squad ko nahi (29 Dec fix) */
        const pkt = { t: "match_event", kind, from: uid,
          fromName: conn.name, data };
        room.players.forEach((pp) => {
          if (pp.id !== uid && (pp.squad || 0) === (me.squad || 0))
            send(clients.get(pp.id), pkt);
        });
        return true;
      }
      broadcastRoom(room, { t: "match_event", kind, from: uid,
        fromName: conn.name, data }, uid);
      return true;
    }
    case "match_result": {
      /* match khatam: placement/kills/damage server cap ke saath
         stats me judte hain, ek room ka result ek hi baar. */
      if (!rateOk(conn, "mresult", 2)) return true;
      const code = String(m.code || (room && room.code) || "").slice(0, 12);
      const key = uid + "|result|" + code;
      if (!code) {
        send(conn, { t: "error", msg: "Result already recorded" });
        return true;
      }
      if (store.claims[key]) {
        /* Server pehle record kar chuka (background me death/
           winner/early leave): client ke asal kills/damage ka
           delta jodo, reward/rank/merit dobara nahi. */
        const rr = rooms.get(code);
        const mp = rr ? rr.players.get(uid) : null;
        let merged = null;
        if (rr && mp) merged = mergeMatchResultDelta(rr, mp, m);
        send(conn, { t: "match_result_ok",
          rewardCoins: 0, rewardXp: 0,
          rankPoints: merged ? merged.rankPoints : 0,
          rank_points_total: statsOf(uid).rankPoints,
          rank: RankSystem.rankInfo(
            statsOf(uid).rankPoints).name,
          placement: merged ? merged.placement
            : (m.placement | 0),
          kills: merged ? merged.kills : (m.kills | 0),
          damage: merged ? merged.damage : (m.damage | 0),
          earlyLeaver: merged ? merged.earlyLeaver
            : !!m.earlyLeaver,
          mode: rr ? rr.mode : String(m.mode || "classic"),
          ranked: !!(rr && rr.ranked),
          validated: true, alreadyRecorded: true });
        sendProgress(conn);
        return true;
      }
      /* Anti-cheat plausibility (28 Dec): client result seedha
         nahi mana jata. Room/server ke asal record se cap:
         kills capacity+samay se, damage kills+samay se,
         placement bache dushman squad/team aur mare par server
         min-placement se chhota nahi, survive match samay se.
         Ek room ka result ek hi baar (claims key upar). */
      const rroom = (room && room.code === code) ? room
        : rooms.get(code);
      const meP = rroom ? rroom.players.get(uid) : null;
      const mode = rroom ? rroom.mode
        : (MODES.includes(String(m.mode || "")) ? String(m.mode)
          : "classic");
      const cap = modeCapacity(mode);
      const elapsedSec = rroom && rroom.startedAt
        ? Math.max(0, (now() - rroom.startedAt) / 1000 *
            (rroom.simSpeed || 1))
        : Math.max(0, Math.min(2400, (Number(m.surviveMin) || 0) * 60));
      let adjusted = false;
      const clampAdj = (v, lo, hi) => {
        const c = Math.max(lo, Math.min(hi, v));
        if (c !== v) adjusted = true;
        return c;
      };
      const maxKills = mode === "tdm"
        ? Math.min(TDM_TARGET + 20, 4 + Math.floor(elapsedSec / 3))
        : Math.min(cap - 1, 3 + Math.floor(elapsedSec / 4));
      let kills = clampAdj(m.kills | 0, 0, maxKills);
      if (meP && meP.kills > kills) kills = Math.min(maxKills, meP.kills);
      const maxDamage = Math.min(20000,
        kills * 200 + 600, 600 + Math.floor(elapsedSec * 120));
      let damage = clampAdj(m.damage | 0, 0, maxDamage);
      if (meP && (meP.damageDealt || 0) > damage)
        damage = Math.min(maxDamage, Math.round(meP.damageDealt));
      let placement = clampAdj(m.placement | 0 || cap, 1, cap);
      if (mode === "tdm") {
        placement = (rroom && rroom.phase === "finished" && meP)
          ? meP.placement : clampAdj(placement, 1, 2);
        if (rroom && rroom.phase !== "finished" && placement === 1 &&
            rroom.tdmScore && meP &&
            rroom.tdmScore[meP.team] < TDM_TARGET) {
          placement = 2; adjusted = true;
        }
      } else if (rroom && meP) {
        const enemySquads = new Set();
        rroom.players.forEach((pp) => {
          if (pp.alive && pp.id !== uid &&
              (pp.squad || 0) !== (meP.squad || 0))
            enemySquads.add(pp.squad || 0);
        });
        if (rroom.bots) for (const b of rroom.bots)
          if (b.alive && (b.squad || 0) !== (meP.squad || 0))
            enemySquads.add(b.squad || 0);
        let minPlacement = 1 + enemySquads.size;
        if (!meP.alive && meP.minPlacement)
          minPlacement = Math.max(minPlacement, meP.minPlacement);
        if (rroom.winnerId && rroom.winnerId !== uid)
          minPlacement = Math.max(minPlacement, 2);
        if (placement < minPlacement) {
          placement = Math.min(cap, minPlacement);
          adjusted = true;
        }
      }
      const survive = clampAdj(Number(m.surviveMin) || 0, 0,
        Math.min(40, elapsedSec / 60 + 1));
      const headshots = clampAdj(m.headshots | 0, 0, kills);
      const revives = clampAdj(m.revives | 0, 0,
        Math.min(20, 2 + Math.floor(elapsedSec / 20)));
      const rifleKills = clampAdj(m.rifleKills | 0, 0, kills);
      /* Record ek hi jagah se (recordMatchResult): stats,
         reward, rank, merit/cooldown, history, pending.
         Early leaver: client flag ya server mark; spawn
         island par penalty nahi. */
      const earlyLeaver = !!(m.earlyLeaver ||
        (meP && meP.earlyLeaver)) &&
        !(rroom && rroom.phase === "spawn_island");
      if (meP && earlyLeaver) meP.earlyLeaver = true;
      /* Ranked sirf Classic (parseMapMode wahi niyam): room
         gayab ho aur client ranked=true Quick/Longshot/TDM
         bole to rank points nahi milenge. */
      const recRoom = rroom || { code, mode,
        ranked: mode === "classic" && !!m.ranked,
        startedAt: now(), players: new Map() };
      const recP = meP || { id: uid, name: conn.name,
        alive: placement > 1, kills: 0, damageDealt: 0,
        placement: null, earlyLeaver };
      const result = recordMatchResult(recRoom, recP, {
        placement, kills, damage, headshots, revives,
        rifleKills, surviveMin: survive, earlyLeaver });
      /* last match ke saathi (team overlay ke liye) */
      if (room) {
        store.lastMatch[uid] = [...room.players.values()]
          .filter((p) => p.id !== uid)
          .map((p) => ({ id: p.id, name: p.name,
            online: clients.has(p.id),
            avatar: store.avatars[p.id] || "" })).slice(0, 20);
        saveStore();
      }
      send(conn, { t: "match_result_ok",
        rewardCoins: result ? result.rewardCoins : 0,
        rewardXp: result ? result.rewardXp : 0,
        rankPoints: result ? result.rankPoints : 0,
        rank_points_total: result
          ? result.rank_points_total : statsOf(uid).rankPoints,
        rank: result ? result.rank
          : RankSystem.rankInfo(statsOf(uid).rankPoints).name,
        placement, kills, damage, mode,
        ranked: !!recRoom.ranked,
        earlyLeaver,
        merit: result ? result.merit : statsOf(uid).merit,
        cooldownMin: result ? result.cooldownMin : 0,
        rankedBanUntil: result ? result.rankedBanUntil : 0,
        validated: true, adjusted });
      sendProgress(conn);
      return true;
    }
    case "progress_get": sendProgress(conn); return true;
    case "hud_layout_upload": {
      const layout = cleanHudLayout(m.layout);
      if (!layout) {
        send(conn, { t: "hud_layout_result", action: "upload",
          ok: false, code: "invalid" });
        return true;
      }
      v27Store();
      /* LAST UPLOAD server par save/control hota hai (boss
         order 1 Jan 2027): timestamp server apni ghadi se
         lagata hai, phone ki ghadi se nakli time nahi ban
         sakta. Page par dikhne wala time yahin se jata hai. */
      const uploadedAt = now();
      store.hudLayouts[uid] = { layout, updatedAt: uploadedAt };
      saveStore();
      send(conn, { t: "hud_layout_result", action: "upload",
        ok: true, entries: hudEntryCount(layout), uploadedAt });
      return true;
    }
    case "hud_layout_download": {
      v27Store();
      const rec = store.hudLayouts[uid];
      if (!rec || !rec.layout) {
        send(conn, { t: "hud_layout_result", action: "download",
          ok: false, code: "no_saved" });
        return true;
      }
      send(conn, { t: "hud_layout_result", action: "download",
        ok: true, layout: rec.layout,
        entries: hudEntryCount(rec.layout),
        uploadedAt: rec.updatedAt || 0,
        updatedAt: rec.updatedAt || 0 });
      return true;
    }
    case "hud_layout_status": {
      /* Page khulte hi LAST UPLOAD time server se: reinstall
         ke baad bhi wahi dikhe. Kabhi upload na hua ho to
         uploadedAt 0 — client date ki jagah — dikhayega. */
      v27Store();
      const rec = store.hudLayouts[uid];
      send(conn, { t: "hud_layout_result", action: "status",
        ok: true, hasSaved: !!(rec && rec.layout),
        uploadedAt: rec ? (rec.updatedAt || 0) : 0 });
      return true;
    }
    case "uid_get": {
      const acc2 = conn.account ? store.accounts[conn.account] : null;
      send(conn, { t: "uid_info", gaming_uid: acc2
        ? ensureGamingUid(acc2) : ensureGamingUidForPlayer(uid) });
      return true;
    }
    case "get_player_profile": {
      const targetUid = resolveProfileTarget(m);
      if (!targetUid) { send(conn, { t: "player_profile",
        req_id: m.req_id || 0,
        profile: { found: false,
          uid: String(m.target_uid || "") } }); return true; }
      send(conn, { t: "player_profile", req_id: m.req_id || 0,
        profile: profileView(targetUid) });
      return true;
    }
    case "like_player": {
      // Result screen LIKE: once per match per player, no self-like.
      const targetName = String(m.target_name || "");
      const targetUid = resolveProfileTarget(m);
      if (!targetUid || targetUid === uid) {
        send(conn, { t: "like_result", ok: false, msg: "CANNOT LIKE" }); return true;
      }
      store.likesGiven = store.likesGiven || {};
      const lkey = uid + "|" + String(m.match_id || "match") + "|" + targetUid;
      if (store.likesGiven[lkey]) {
        send(conn, { t: "like_result", ok: false, msg: "ALREADY LIKED" }); return true;
      }
      store.likesGiven[lkey] = Date.now();
      store.profileLikes = store.profileLikes || {};
      store.profileLikes[targetUid] = (store.profileLikes[targetUid] || 0) + 1;
      saveStore();
      send(conn, { t: "like_result", ok: true, target_name: targetName,
        profile_likes: store.profileLikes[targetUid] });
      return true;
    }
    case "welcome_claim": {
      /* Welcome reward server-authoritative: pehle hello par queue
         hua welcome mail yahin balanceOf me claim hota hai (game
         local grant nahi karega — double grant rok). Queue na ho
         aur claim bhi na hua ho to seedha grant. */
      const w = gameConfig().welcome;
      if (!w || (!w.coins && !w.granite && !w.item_id)) {
        send(conn, { t: "welcome_result", ok: false, msg: "NO WELCOME REWARD" });
        return true;
      }
      v27Store();
      const wkey = uid + "|welcome";
      const pending = pendingRewards(uid)
        .filter((r) => r.scheduledMailId === "welcome");
      if (!pending.length && store.claims[wkey]) {
        send(conn, { t: "welcome_result", ok: false, msg: "ALREADY CLAIMED" });
        return true;
      }
      let coins = 0, granite = 0, itemId = "";
      if (pending.length) {
        for (const r of pending) {
          r.claimed = true; r.claimedAt = now();
          if (r.currency === "coins") coins += r.amount || 0;
          if (r.currency === "sCoins") granite += r.amount || 0;
          if (r.itemId) itemId = r.itemId;
        }
      } else {
        coins = w.coins || 0; granite = w.granite || 0;
        itemId = w.item_id || "";
      }
      store.claims[wkey] = now();
      grantReward(uid, { coins, granite });
      if (itemId)
        grantOwnedItem(uid, itemId, null, "WELCOME", 1);
      saveStore();
      send(conn, { t: "welcome_result", ok: true,
        reward: { coins, granite, item_id: itemId } });
      sendProgress(conn);
      return true;
    }
    case "daily_login_claim": {
      const r = claimDailyLogin(uid);
      send(conn, Object.assign({ t: "daily_login_result" }, r,
        { daily_login: dailyLoginView(uid) }));
      if (r.ok) sendProgress(conn);
      return true;
    }
    case "missions_get":
      send(conn, { t: "missions", missions: missionsView(uid) });
      return true;
    case "mission_claim": {
      if (!gcFeature("missions")) {
        send(conn, { t: "claim_result", ok: false,
          msg: "MISSIONS ARE OFF" });
        return true;
      }
      const def = effectiveMissions()
        .find((d) => d.id === String(m.id || ""));
      if (!def) { send(conn, { t: "error", msg: "Unknown mission" }); return true; }
      const key = claimKey(uid, def.id, def.period);
      if (store.claims[key]) {
        send(conn, { t: "claim_result", ok: false, id: def.id,
          msg: "ALREADY CLAIMED" });
        return true;
      }
      if (missionValue(uid, def) < def.target) {
        send(conn, { t: "claim_result", ok: false, id: def.id,
          msg: "NOT COMPLETE" });
        return true;
      }
      store.claims[key] = now();
      grantReward(uid, def.reward);
      send(conn, { t: "claim_result", ok: true, id: def.id,
        reward: def.reward });
      send(conn, { t: "missions", missions: missionsView(uid) });
      sendProgress(conn);
      return true;
    }
    case "rank_reward_claim": {
      /* Rank reward (31 Dec): peak rank se khula rank ek baar
         claim, coins server deta hai. Dobara claim / bina
         pahunche claim server rokta hai. */
      const idx = Math.floor(Number(m.index));
      if (!(idx >= 0 && idx < RankSystem.LADDER.length)) {
        send(conn, { t: "rank_reward_result", ok: false,
          msg: "BAD RANK" });
        return true;
      }
      const st = statsOf(uid);
      const peak = Math.max(st.rankPeak || 0, st.rankPoints || 0);
      if (peak < RankSystem.LADDER[idx][2]) {
        send(conn, { t: "rank_reward_result", ok: false,
          index: idx, msg: "RANK LOCKED" });
        return true;
      }
      const key = rankRewardKey(uid, idx);
      if (store.claims[key]) {
        send(conn, { t: "rank_reward_result", ok: false,
          index: idx, msg: "ALREADY CLAIMED",
          rank_rewards: rankRewardsView(uid) });
        return true;
      }
      const coins = RankSystem.rewardCoins(idx);
      store.claims[key] = now();
      grantReward(uid, { coins });
      send(conn, { t: "rank_reward_result", ok: true,
        index: idx, reward: { coins },
        rank: RankSystem.LADDER[idx][0],
        rank_rewards: rankRewardsView(uid) });
      sendProgress(conn);
      return true;
    }
    case "pass_get": {
      send(conn, { t: "pass_info",
        pass: progressView(uid).pass, pass_config: passConfig() });
      return true;
    }
    case "pass_claim": {
      if (!gcFeature("pass")) {
        send(conn, { t: "claim_result", ok: false,
          msg: "PASS IS OFF" });
        return true;
      }
      const cfg = passConfig();
      const level = m.level | 0;
      const track = (m.track === "excl" || m.track === "premium" ||
        m.track === "exclusive") ? "excl" : "free";
      const pass = passStateOf(uid);
      if (level < 1 || level > cfg.levels || level > pass.level) {
        send(conn, { t: "claim_result", ok: false, msg: "LEVEL LOCKED" });
        return true;
      }
      if (track === "excl" && !pass.premium) {
        send(conn, { t: "claim_result", ok: false, msg: "PASS NOT UPGRADED" });
        return true;
      }
      const key = passClaimKey(uid, cfg.season_id, track, level);
      const legacyKey = uid + "|pass|" + track + "|" + level;
      if (store.claims[key] ||
          (cfg.season_id === "season_01" && store.claims[legacyKey])) {
        send(conn, { t: "claim_result", ok: false, msg: "ALREADY CLAIMED" });
        return true;
      }
      const row = cfg.rewards.find((r) => r.level === level);
      const reward = row
        ? (track === "excl" ? row.premium : row.free)
        : { type: "none", amount: 0 };
      if (!reward || reward.type === "none") {
        send(conn, { t: "claim_result", ok: false, msg: "NO REWARD" });
        return true;
      }
      store.claims[key] = now();
      grantPassReward(uid, reward);
      send(conn, { t: "claim_result", ok: true, reward,
        passLevel: level, track });
      sendProgress(conn);
      return true;
    }
    case "pass_upgrade": {
      /* premium_price GRANITE balance se (config se; default 899) —
         payment setup skip hai (owner), GRANITE kharidna band hai,
         balance se upgrade chalta hai. Premium current season ka. */
      if (!gcFeature("pass")) {
        send(conn, { t: "claim_result", ok: false,
          msg: "PASS IS OFF" });
        return true;
      }
      const cfg = passConfig();
      const pass = passStateOf(uid);
      if (pass.premium) {
        send(conn, { t: "claim_result", ok: false, msg: "ALREADY UPGRADED" });
        return true;
      }
      const bal = balanceOf(uid);
      if (bal.granite < cfg.premium_price) {
        send(conn, { t: "claim_result", ok: false,
          msg: "NOT ENOUGH GRANITE" });
        return true;
      }
      bal.granite -= cfg.premium_price; pass.premium = true;
      pass.season_id = cfg.season_id; saveStore();
      send(conn, { t: "claim_result", ok: true, upgraded: true });
      sendProgress(conn);
      return true;
    }
    case "store_buy": {
      if (!featureOn("store") || !gcFeature("store")) {
        send(conn, { t: "buy_result", ok: false, msg: "STORE IS OFF" });
        return true;
      }
      const item = catalogWithEmotes().find((it) =>
        it && it.id === String(m.itemId || "") && it.active !== false);
      if (!item) {
        send(conn, { t: "buy_result", ok: false, msg: "ITEM NOT FOUND" });
        return true;
      }
      const bal = balanceOf(uid);
      const cur = item.currency === "sCoins" ? "granite" : "coins";
      const price = storeSalePrice(item.price);
      /* pehle se owned item dobara kharidne par paisa nahi katega
         (double-tap / dobara buy par double charge rok, 29 Dec) */
      const ownedNow = ownedOf(uid);
      const ownedSection =
        String(item.section || "inventory_items").slice(0, 40);
      if (Array.isArray(ownedNow[ownedSection]) &&
          ownedNow[ownedSection].some((x) => x && x.id === item.id)) {
        send(conn, { t: "buy_result", ok: true, itemId: item.id,
          name: item.name, section: ownedSection, price: 0,
          alreadyOwned: true });
        sendProgress(conn);
        return true;
      }
      if (bal[cur] < price) {
        send(conn, { t: "buy_result", ok: false,
          msg: cur === "granite" ? "NOT ENOUGH GRANITE" : "NOT ENOUGH COINS" });
        return true;
      }
      bal[cur] -= price;
      const o = ownedOf(uid);
      const section = String(item.section || "inventory_items").slice(0, 40);
      if (!Array.isArray(o[section])) o[section] = [];
      if (!o[section].some((x) => x && x.id === item.id))
        o[section].push({ id: item.id, name: item.name,
          category: item.type, rarity: item.rarity,
          anim: item.anim || "",
          iconUrl: item.iconUrl || "", modelUrl: item.modelUrl || "" });
      saveStore();
      send(conn, { t: "buy_result", ok: true, itemId: item.id,
        name: item.name, section, price });
      sendProgress(conn);
      return true;
    }
    case "granite_pack": {
      /* Payment setup owner ne skip kiya hai — pack abhi nahi khulta,
         nakli success bhi nahi dikhega. */
      send(conn, { t: "buy_result", ok: false,
        msg: "PURCHASE COMING SOON" });
      return true;
    }
    case "balance_init": {
      /* Pehli baar purana balance server par migrate hota hai;
         uske baad server hi asal balance hai (hack rok). */
      const bal = balanceOf(uid);
      if (!bal.init) {
        /* Client ke bheje number par bharosa nahi (boss 2 Jan 2027
           19:57 IST): naya player server se 5 coins + 5 GRANITE.
           balanceOf ne default de diya hai; pehle se mila reward
           (5 se upar) waisa hi rahega, purana 12,540/860 nahi aayega. */
        bal.coins = Math.max(5, Number(bal.coins) || 0);
        bal.granite = Math.max(5, Number(bal.granite) || 0);
        bal.init = true; saveStore();
      }
      sendProgress(conn);
      return true;
    }
    case "owned_sync": {
      const incoming = (m.owned && typeof m.owned === "object" &&
        !Array.isArray(m.owned)) ? m.owned : {};
      if (JSON.stringify(incoming).length > 200000) return true;
      const o = ownedOf(uid);
      for (const k of Object.keys(incoming).slice(0, 32)) {
        if (!/^[a-z_]{1,40}$/.test(k) || !Array.isArray(incoming[k]))
          continue;
        const cur = Array.isArray(o[k]) ? o[k] : [];
        const ids = new Set(cur.map((x) => x && x.id));
        for (const it of incoming[k].slice(0, 200))
          if (it && typeof it === "object" && it.id && !ids.has(it.id))
            cur.push(it);
        o[k] = cur.slice(0, 500);
      }
      if (typeof m.skinColor === "number") o.skin_color_index = m.skinColor | 0;
      if (typeof m.equippedEmote === "string")
        o.equipped_emote = m.equippedEmote.slice(0, 40);
      /* Equip selection server par (28 Dec): dusre phone par wahi
         EQUIPPED dikhe. Sirf chhote slot->id jode, size cap. */
      if (m.equipped && typeof m.equipped === "object" &&
          !Array.isArray(m.equipped) &&
          JSON.stringify(m.equipped).length <= 8000) {
        v27Store();
        const eq = {};
        for (const k of Object.keys(m.equipped).slice(0, 64))
          if (/^[A-Za-z0-9_ ]{1,48}$/.test(k))
            eq[k] = String(m.equipped[k] || "").slice(0, 80);
        store.equipped[uid] = eq;
      }
      saveStore();
      sendProgress(conn);
      return true;
    }
    case "leaderboard_get":
      send(conn, { t: "leaderboard", rows: leaderboardView(50) });
      return true;
    case "player_search": {
      const q = String(m.query || "").trim().toLowerCase().slice(0, 32);
      const rows = [];
      if (q.length >= 2) {
        const ids = new Set(Object.keys(store.players || {}));
        for (const k of Object.keys(store.accounts || {})) {
          const a = store.accounts[k];
          if (a && a.uid) ids.add(a.uid);
        }
        for (const id of ids) {
          const name = (accountByUid(id) || {}).name ||
            (store.players[id] || {}).name ||
            (accountByUid(id) || {}).username || "";
          const gamingUid = gamingUidOf(id);
          if (id === q || gamingUid === q ||
              name.toLowerCase().includes(q)) {
            const st = statsOf(id);
            rows.push({ id, gaming_uid: gamingUid, name,
              online: clients.has(id),
              level: st.level || 1, avatar: store.avatars[id] || "" });
            if (rows.length >= 20) break;
          }
        }
      }
      send(conn, { t: "player_search", rows });
      return true;
    }
    case "community_get":
      send(conn, { t: "community", rows: communityView(uid),
        lastMatch: store.lastMatch[uid] || [] });
      return true;
    case "spectate": {
      const target = clients.get(String(m.targetId || ""));
      if (!target || !target.room || !target.room.started) {
        send(conn, { t: "error", msg: "Player is not in a match" });
        return true;
      }
      target.room.spectators = target.room.spectators || new Set();
      target.room.spectators.add(uid);
      conn.spectating = target.room.code;
      send(conn, { t: "spectate_started", code: target.room.code,
        targetId: target.playerId, targetName: target.name,
        players: [...target.room.players.values()].map((p) => ({
          id: p.id, name: p.name, hp: Math.round(p.hp),
          alive: p.alive, squad: p.squad || 0 })) });
      return true;
    }
    case "spectate_stop": {
      rooms.forEach((r) => { if (r.spectators) r.spectators.delete(uid); });
      conn.spectating = null;
      send(conn, { t: "spectate_stopped" });
      return true;
    }
    case "avatar_set": {
      const av = String(m.avatar || "");
      /* preset id ya chhoti photo (base64, 60KB cap) */
      if (av.length > 80000 ||
          (av && !/^[A-Za-z0-9_\-+/=.:;]+$/.test(av))) {
        send(conn, { t: "error", msg: "Avatar too large" });
        return true;
      }
      store.avatars[uid] = av; saveStore();
      send(conn, { t: "avatar_ok", avatar: av });
      notifyFriendsOf(uid);
      return true;
    }
    case "fcm_register": {
      const token = String(m.token || "").slice(0, 512);
      if (token.length >= 20) {
        store.fcmTokens[uid] = { token, at: now(),
          platform: String(m.platform || "android").slice(0, 16) };
        saveStore();
      }
      send(conn, { t: "fcm_ok", registered: token.length >= 20 });
      return true;
    }
    case "events_get": {
      const events = (Array.isArray(store.events) ? store.events : [])
        .map(eventView).filter((e) => e.live);
      send(conn, { t: "events", events,
        notice: gameControl().notice.active ? gameControl().notice : null });
      return true;
    }
    /* ----- in-game mail (28 Dec lobby fix) -----
       Scheduled/admin mail playerMailbox me queue hota tha par game
       ko list kabhi milti hi nahi thi. Ab: mail_get = apni mail
       (reward ke saath) + admin broadcast; mail_claim = ek mail ka
       reward server balance me (ek hi baar); mail_read/delete. */
    case "mail_get": {
      checkScheduledMails();
      send(conn, { t: "mail_list", messages: mailView(uid) });
      return true;
    }
    case "mail_claim": {
      const entry = mailboxOf(uid).find(
        (r) => r && r.id === String(m.id || ""));
      if (!entry) {
        send(conn, { t: "mail_claim_result", ok: false,
          msg: "MAIL NOT FOUND" });
        return true;
      }
      if (entry.claimed) {
        send(conn, { t: "mail_claim_result", ok: false, id: entry.id,
          msg: "ALREADY CLAIMED" });
        return true;
      }
      entry.claimed = true; entry.claimedAt = now(); entry.read = true;
      let coins = 0, granite = 0;
      if (entry.currency === "coins") coins = entry.amount || 0;
      if (entry.currency === "sCoins" ||
          entry.currency === "granite") granite = entry.amount || 0;
      if (coins || granite) grantReward(uid, { coins, granite });
      /* item granted by id OR name, resolved to a real owned
         item in its own section (visible in inventory) */
      const grantedItem = (entry.itemId || entry.itemName)
        ? grantOwnedItem(uid, entry.itemId, entry.itemName,
            "MAIL", 1)
        : null;
      saveStore();
      send(conn, { t: "mail_claim_result", ok: true, id: entry.id,
        reward: { coins, granite,
          item_id: grantedItem ? grantedItem.id : "",
          item_name: grantedItem ? grantedItem.name : "",
          item_section: grantedItem ? grantedItem.section : "",
          item: grantedItem },
        balance: balanceView(uid) });
      sendProgress(conn);
      return true;
    }
    case "mail_read": {
      const entry = mailboxOf(uid).find(
        (r) => r && r.id === String(m.id || ""));
      if (entry && !entry.read) { entry.read = true; saveStore(); }
      send(conn, { t: "mail_read_ok", id: String(m.id || "") });
      return true;
    }
    case "mail_delete": {
      const id = String(m.id || "");
      const list = mailboxOf(uid);
      const idx = list.findIndex((r) => r && r.id === id);
      /* Reward wala bina-claim mail delete nahi hoga (reward na
         khoye) — pehle claim, phir delete. */
      if (idx >= 0 && list[idx].claimed === false &&
          (list[idx].amount > 0 || list[idx].itemId ||
           list[idx].itemName)) {
        send(conn, { t: "mail_delete_result", ok: false, id,
          msg: "CLAIM REWARD FIRST" });
        return true;
      }
      if (idx >= 0) { list.splice(idx, 1); saveStore(); }
      send(conn, { t: "mail_delete_result", ok: idx >= 0, id });
      return true;
    }
    /* ----- private friend DM (28 Dec) -----
       Sirf dost ko; dono taraf history server par (pair key),
       online ho to turant, offline ho to agle dm_history par. */
    case "dm_send": {
      const fid = cleanId(m.friendId || m.toId);
      const text = String(m.text || "").slice(0, 300).trim();
      if (!fid || fid === uid || !text) return true;
      if (!(store.friends[uid] || []).includes(fid)) {
        send(conn, { t: "error", msg: "Only friends can message" });
        return true;
      }
      if (muteInfo(uid)) {
        send(conn, { t: "error", msg: "You are muted by admin." });
        return true;
      }
      if (!rateOk(conn, "dm", 3)) return true;
      const entry = { id: crypto.randomBytes(8).toString("hex"),
        fromId: uid, fromName: conn.name, toId: fid, text,
        at: now() };
      const key = dmKey(uid, fid);
      v27Store();
      if (!Array.isArray(store.directMessages[key]))
        store.directMessages[key] = [];
      store.directMessages[key].push(entry);
      store.directMessages[key] =
        store.directMessages[key].slice(-100);
      saveStore();
      send(conn, Object.assign({ t: "dm" }, entry));
      const target = clients.get(fid);
      if (target) send(target, Object.assign({ t: "dm" }, entry));
      else pushNotify(fid, "Message from " + conn.name, text);
      return true;
    }
    case "dm_history": {
      const fid = cleanId(m.friendId || m.toId);
      const list = fid ? ((store.directMessages || {})[dmKey(uid, fid)]
        || []) : [];
      send(conn, { t: "dm_history", friendId: fid || "",
        messages: list.slice(-50) });
      return true;
    }
    /* ----- coin gift (28 Dec): World Chat GIFT asal -----
       Apne balance se kat kar dost ko mail reward queue; nakli
       gift nahi, balance kam ho to saaf mana. */
    case "gift_coins": {
      const fid = cleanId(m.friendId || m.toId);
      const amount = Math.max(0, Math.min(100000, m.amount | 0));
      if (!fid || fid === uid || amount <= 0 ||
          !store.players[fid]) {
        send(conn, { t: "gift_result", ok: false,
          msg: "PICK A PLAYER" });
        return true;
      }
      const bal = balanceOf(uid);
      if (bal.coins < amount) {
        send(conn, { t: "gift_result", ok: false,
          msg: "NOT ENOUGH COINS" });
        return true;
      }
      bal.coins -= amount;
      queueReward(fid, { currency: "coins", amount,
        message: "Gift from " + conn.name,
        title: "Coin gift", body: conn.name + " sent you " +
          amount + " coins" });
      saveStore();
      send(conn, { t: "gift_result", ok: true, friendId: fid,
        amount });
      const target = clients.get(fid);
      if (target) send(target, { t: "notice",
        msg: conn.name + " sent you " + amount +
          " coins — check Mail" });
      sendProgress(conn);
      return true;
    }
  }
  return false;
}

/* Offline push (owner 31 Dec 2026): banda game me online na ho,
   app band/kill ho, bas app phone me download + ek baar login
   karke token register ho -- server ON ho to push FCM se seedha
   phone tray me jana chahiye. Pehle do kami thi: (1) FCM fail/
   credential na ho to entry queue me atki rehti thi, dobara
   koshish kabhi nahi hoti thi; (2) admin jawab se pata nahi
   chalta tha kitne offline bando tak gaya. Ab unsent entry
   7 din tak retry hoti hai (server start par + har minute),
   hamesha uid ke TAAZA token par (token badal gaya ho to bhi). */
const PUSH_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const _pushSending = new Set();
function deliverPushEntry(entry) {
  if (!entry || entry.sent || entry.done ||
      _pushSending.has(entry)) return;
  if (!Fcm.configured()) return; /* credential aate hi retry chalega */
  if (now() - (entry.at || 0) > PUSH_MAX_AGE_MS) {
    entry.expired = true; entry.done = true; saveStore(); return;
  }
  const rec = store.fcmTokens[entry.uid];
  if (!rec || !rec.token) return; /* token hi nahi, kuch nahi hoga */
  _pushSending.add(entry);
  entry.attempts = (entry.attempts || 0) + 1;
  Fcm.sendPush(rec.token, entry.title, entry.body).then((r) => {
    if (r.ok) {
      entry.sent = true;
      entry.sentAt = now();
      delete entry.error;
    } else {
      entry.error = r.errorCode || ("HTTP " + r.status);
      if (r.invalidToken &&
          store.fcmTokens[entry.uid] &&
          store.fcmTokens[entry.uid].token === rec.token) {
        delete store.fcmTokens[entry.uid];
        entry.done = true; /* mara token, retry bekaar */
        entry.expired = true;
      }
      adminLog("warn", "FCM push fail uid " + entry.uid + " " +
        entry.error);
    }
    saveStore();
  }).catch((e) => {
    entry.error = String((e && e.message) || e).slice(0, 120);
    adminLog("warn", "FCM push error uid " + entry.uid + " " +
      entry.error);
    saveStore();
  }).finally(() => { _pushSending.delete(entry); });
}
function flushPushQueue() {
  v27Store();
  if (!Array.isArray(store.pushQueue)) return;
  for (const entry of store.pushQueue)
    if (entry && !entry.sent && !entry.done)
      deliverPushEntry(entry);
}
setInterval(() => { try { flushPushQueue(); } catch (e) {} },
  60000).unref();

function pushNotify(uid, title, body) {
  v27Store();
  const rec = store.fcmTokens[uid];
  const c = clients.get(uid);
  if (c) send(c, { t: "push_notice", title, body,
    msg: body, message: body });
  let queued = false;
  if (rec && rec.token) {
    if (!Array.isArray(store.pushQueue)) store.pushQueue = [];
    const entry = { uid, title, body, at: now(), sent: false };
    store.pushQueue.push(entry);
    if (store.pushQueue.length > 500)
      store.pushQueue = store.pushQueue.slice(-500);
    saveStore();
    queued = true;
    /* Online ho ya offline, FCM hamesha jata hai: game khula ho
       to service tray dikhata hai, band ho to system tray. */
    deliverPushEntry(entry);
  }
  return { queued, online: !!c, fcmConfigured: Fcm.configured() };
}
/* Admin push (owner 28 Dec 2026 raat): admin app se title+message,
   sab players ya ek player (UID/naam). Sirf ADMIN_TOKEN se chalta
   hai, registered FCM tokens par queue hota hai. Asal phone delivery
   ke liye FCM plugin + Firebase service credential + APK chahiye
   (approval pending) — tab tak queue + online in-game notice. */
function resolvePushTarget(who) {
  const q = String(who || "").trim();
  if (!q || q.toLowerCase() === "all") return null; /* broadcast */
  /* internal uid */
  if (playerExists(q) || clients.has(q)) return q;
  /* visible 8-digit gaming UID (index + account + player mirror;
     deleted players do not resolve) */
  if (/^[0-9]{8}$/.test(q)) {
    const fromIndex = gamingUidIndex()[q];
    if (fromIndex && playerExists(fromIndex)) return fromIndex;
    for (const uid of allPlayerUids())
      if (gamingUidOf(uid) === q) return uid;
    return "";
  }
  /* nickname / player name / login username, case-insensitive */
  const lower = q.toLowerCase();
  for (const uid of allPlayerUids()) {
    const acc = accountByUid(uid);
    const names = [(store.players[uid] || {}).name,
      acc && acc.name, acc && acc.username];
    if (names.some((n) => n &&
        String(n).toLowerCase() === lower)) return uid;
  }
  return "";
}

/* ---------- server list: admin Add Server (owner 28 Dec 2026) ----
   Admin app se naya server add hota hai, game wahi list padhta hai.
   Secure: list badalna sirf ADMIN_TOKEN se; list me sirf public
   naam + URL hai, koi secret/token kabhi nahi. Add karne se pehle
   server khud naye server ka /health + /game-status test karta hai,
   galat/band URL reject ho jata hai. */
function serverList() {
  if (!Array.isArray(store.servers)) store.servers = [];
  if (!store.servers.length) {
    store.servers = [
      { id: "railway", name: "Server 1",
        url: "https://last-zone-server-production.up.railway.app",
        enabled: true },
      { id: "belmo", name: "Server 2",
        url: "https://last-zone-backup-d132.onbelmo.uk",
        enabled: true }
    ];
  }
  return store.servers;
}
function serverView(s) {
  return { id: s.id, name: s.name, url: s.url,
    enabled: s.enabled !== false };
}
/* Server mode (owner 28 Dec 2026 raat): player server nahi chunta.
   AUTO = game khud sab ko ping karke fastest chalu server chunta hai.
   MANUAL = admin app se owner jo server chune, wahi sab players ke
   liye chalega. OFF = kisi ka game nahi chalega, boot par hi
   maintenance popup. Mode sirf ADMIN_TOKEN se badalta hai; game
   /servers se sirf mode + manualId padhta hai, koi secret nahi. */
function serverMode() {
  const m = store.serverMode;
  if (!m || !["auto", "manual", "off"].includes(m.mode)) {
    store.serverMode = { mode: "auto", manualId: "" };
  }
  if (store.serverMode.mode === "manual" &&
      !serverList().some((x) => x.id === store.serverMode.manualId &&
        x.enabled !== false)) {
    /* Manual chuna server band/delete ho gaya — player atke nahi,
       mode wapas AUTO (game fastest chalu server le lega). */
    store.serverMode = { mode: "auto", manualId: "" };
  }
  return store.serverMode;
}
function cleanServerUrl(raw) {
  let u = String(raw || "").trim().replace(/\/+$/, "");
  if (u.startsWith("wss://")) u = "https://" + u.slice(6);
  if (u.startsWith("ws://")) u = "http://" + u.slice(5);
  let parsed;
  try { parsed = new URL(u); } catch (e) { return null; }
  const local = ["localhost", "127.0.0.1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:"))
    return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
}
function testServerUrl(url, cb) {
  /* /health par ok:true + version mile tabhi sahi server. */
  let parsed;
  try { parsed = new URL(url + "/health"); } catch (e) { return cb(false); }
  const lib = parsed.protocol === "https:" ? https : http;
  const req = lib.get(parsed, { timeout: 6000 }, (res) => {
    let body = "";
    res.on("data", (d) => { body += d; if (body.length > 65536) req.destroy(); });
    res.on("end", () => {
      try {
        const j = JSON.parse(body);
        cb(res.statusCode === 200 && j && j.ok === true &&
          typeof j.version === "string");
      } catch (e) { cb(false); }
    });
  });
  req.on("timeout", () => { req.destroy(); cb(false); });
  req.on("error", () => cb(false));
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
    const ban = banInfo(id);
    if (ban) {
      authFail("hello: banned uid " + id);
      send(conn, { t: "error", code: "banned", msg: banMessage(ban) });
      conn.close();
      return;
    }
    const helloSusp = suspendInfo(id);
    if (helloSusp) {
      authFail("hello: suspended uid " + id);
      send(conn, Object.assign({ t: "error", code: "suspended" },
        suspendFields(helloSusp)));
      conn.close();
      return;
    }
    if (maintenanceOn()) {
      const mm = gameControl().maintenance;
      send(conn, { t: "error", code: "maintenance",
        msg: mm.message || "Server maintenance. Please try again later." });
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
    /* nickname (acc.name) is display name; login username only
       as fallback. Registry migration keeps it unique. */
    conn.name = accForName
      ? (accForName.name
          ? uniqueName(accForName.name, id)
          : accForName.username)
      : uniqueName(m.name, id);
    if (accForName && accForName.name) {
      accForName.name = conn.name;
      claimName(conn.name, id);
    } else if (!accForName) claimName(conn.name, id);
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
      /* account without nickname: mirror stays null */
      name: accForName ? (accForName.name || null) : conn.name,
      seen: now(),
      firstSeen: (known && known.firstSeen) || now(),
      tokenHash: tokenHash || (known && known.tokenHash) || null
    });
    if (isFirstSeen && !accForName)
      recordHistory(store.players[id], "first_seen", "guest");
    if (isFirstSeen) grantWelcomeReward(id);
    saveStore();
    const acc = conn.account ? store.accounts[conn.account] : null;
    send(conn, {
      t: "welcome", playerId: id, name: conn.name, role: ROLE,
      version: VERSION, caps: CAPS, serverTime: now(),
      suspended: false, suspend_until: null, suspend_reason: "",
      gaming_uid: acc ? ensureGamingUid(acc) : ensureGamingUidForPlayer(id),
      nickname: acc ? (acc.name || null) : conn.name,
      game_config: publicGameConfig(),
      account: acc ? acc.username : null,
      cloud: cloudInfo(acc),
      worldChat: worldChatView(30),
      friends: friendList(id),
      requests: (store.requests[id] || []).map((fid) => ({
        id: fid, name: (store.players[fid] || {}).name || fid,
        online: clients.has(fid)
      }))
    });
    notifyFriendsOf(id);
    { const st = statsOf(id); st.logins++;
      bumpPeriod(id, "logins", 1); saveStore();
      send(conn, Object.assign({ t: "progress" }, progressView(id)));
      send(conn, { t: "missions", missions: missionsView(id) }); }
    if (m.rejoin && m.rejoin.code) {
      const code = String(m.rejoin.code).toUpperCase().slice(0, 6);
      let room = rooms.get(code);
      if (!room) {
        const mm = parseMapMode(m.rejoin, null);
        room = {
          code, hostId: id, map: mm.map, mode: mm.mode,
          ranked: mm.ranked,
          phase: m.rejoin.matchStarted ? "match" : "lobby",
          started: !!m.rejoin.matchStarted, startedWith: 0,
          startedAt: now(),
          players: new Map(), seed: (Math.random() * 1e9) | 0,
          startAt: now(), tdmScore: { blue: 0, red: 0 }
        };
        rooms.set(code, room);
        adminLog("info", "room " + code + " recreated by rejoin uid " + id);
      }
      const p = joinRoom(conn, room);
      if (room.started) {
        /* Wapas aaya: haalat ya (match khatm ho gaya ho to)
           result — owner 30 Dec. */
        if (room.phase === "finished" || p.recordedResult) {
          send(conn, { t: "match_result_pending",
            result: p.recordedResult ||
              (store.pendingResults || {})[id] || null,
            finished: room.phase === "finished",
            serverTime: now() });
        } else {
          send(conn, matchResumedMsg(room, p));
        }
        broadcastRoom(room, roomView(room));
      }
    } else {
      /* Koi rejoin nahi, par bahar rehte match khatm hua tha:
         pending result ek baar dikhao. */
      const pend = (store.pendingResults || {})[id];
      if (pend) {
        send(conn, { t: "match_result_pending", result: pend,
          serverTime: now() });
        delete store.pendingResults[id];
        saveStore();
      }
    }
    return;
  }
  if (!conn.playerId) { send(conn, { t: "error", msg: "hello first" }); return; }
  const room = conn.room;
  const me = room ? room.players.get(conn.playerId) : null;
  if (handleV27(conn, m, room, me)) return;

  switch (m.t) {
    case "ping":
      send(conn, { t: "pong", at: m.at, serverTime: now() });
      break;

    case "name_check": {
      /* live typing check; hello-authenticated, rate-limited */
      if (!rateOk(conn, "name_check", 10)) {
        send(conn, { t: "name_result", check: true,
          available: false, reason: "rate_limited",
          code: "rate_limited", msg: "Too many checks",
          name: String(m.name || "").trim() });
        break;
      }
      const avail = nicknameAvailability(m.name, conn.playerId);
      send(conn, { t: "name_result", check: true,
        available: avail.available, reason: avail.reason,
        code: avail.code, msg: avail.msg, name: avail.name });
      break;
    }
    case "set_name":
    case "set_nickname": {
      /* nickname change for guest + account (login username
         unchanged); taken/invalid rejected, old name freed */
      const want = normalizeNickname(m.name);
      if (!want) {
        send(conn, { t: "name_result", ok: false,
          code: "invalid_name", name: conn.name,
          msg: "Name must be 3-16 English letters only" });
        break;
      }
      if (nicknameRestricted(want)) {
        send(conn, { t: "name_result", ok: false,
          code: "name_not_allowed", name: conn.name,
          msg: NAME_NOT_ALLOWED_MSG });
        break;
      }
      if (nameTaken(want, conn.playerId)) {
        send(conn, { t: "name_result", ok: false,
          code: "name_taken", name: conn.name,
          msg: NAME_TAKEN_MSG });
        break;
      }
      const final = want;
      /* Pehla nickname FREE hai (account nickname null, ya guest
         ka auto default GrenytePlayer/N jo usne chuna nahi);
         uske baad ka change hi price_granite (499) leta hai.
         Server hi confirm karta hai: kata hua price + bacha
         granite balance name_result me wapas jata hai. */
      const accRec = conn.account
        ? store.accounts[conn.account] : null;
      const playerRec = store.players[conn.playerId] || {};
      const currentNick = accRec ? (accRec.name || null)
        : (playerRec.name || null);
      const firstNickname = !currentNick ||
        (!accRec && !playerRec.nicknameChosen &&
          /^GrenytePlayer[A-Za-z]*$/i.test(currentNick));
      const sameName = !!currentNick &&
        final.toLowerCase() === currentNick.toLowerCase();
      const namePrice = gameConfig().nameChange.price_granite;
      const charged = (!firstNickname && !sameName)
        ? namePrice : 0;
      const bal = balanceOf(conn.playerId);
      if (charged > 0) {
        if (bal.granite < charged) {
          send(conn, { t: "name_result", ok: false,
            name: conn.name, nickname: currentNick,
            price_granite: charged, granite: bal.granite,
            msg: "NOT ENOUGH GRANITE" });
          break;
        }
        bal.granite -= charged;
      }
      if (final !== conn.name)
        recordHistoryUid(conn.playerId, "name_changed",
          (currentNick || conn.name) + " -> " + final);
      conn.name = final;
      claimName(final, conn.playerId);
      if (store.players[conn.playerId]) {
        store.players[conn.playerId].name = final;
        store.players[conn.playerId].nicknameChosen = true;
      }
      if (accRec) accRec.name = final;
      if (me) me.name = final;
      saveStore();
      send(conn, { t: "name_result", ok: true, name: final,
        nickname: final, price_granite: charged,
        granite: bal.granite, first_nickname: firstNickname,
        msg: "" });
      if (charged > 0) sendProgress(conn);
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
      if (!featureOn("matchmaking")) {
        send(conn, { t: "error", msg: "Matchmaking is off right now." });
        break;
      }
      if (room) leaveRoom(conn, true);
      const mm = parseMapMode(m, null);
      const r = {
        code: roomCode(), hostId: conn.playerId,
        map: mm.map, mode: mm.mode, ranked: mm.ranked,
        phase: "lobby", started: false, startedWith: 0,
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
      if (!featureOn("matchmaking")) {
        send(conn, { t: "error", msg: "Matchmaking is off right now." });
        break;
      }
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
      /* Lobby wapas. Zinda match chhoda to early leaver
         (spawn island/plane se pehle penalty nahi), match
         server par winner tak chalta rahega. */
      if (room && me) {
        if (room.started && me.alive &&
            room.phase !== "finished" &&
            room.winnerId !== me.id) {
          if (room.phase === "spawn_island") {
            const st = statsOf(me.id);
            st.matches = Math.max(0, st.matches - 1);
            me.alive = false;
            saveStore();
          } else {
            me.earlyLeaver = true;
            killPlayer(room, me, null, "LEFT");
            recordMatchResult(room, me,
              { placement: me.placement, earlyLeaver: true });
          }
        }
        me.lobby = true; me.ready = false;
        const allBack = [...room.players.values()].every(
          (p) => p.lobby || !clients.has(p.id)) &&
          /* match khatm na hua ho to room reset/delete nahi:
             bots ladte rahenge, winner banege */
          (room.phase === "finished" || !room.started ||
           room.kind !== "match");
        if (allBack) {
          adminLog("info", "room " + room.code +
            " match ended (all back in lobby)");
          room.started = false;
          room.phase = "lobby";
          room.winnerId = null; room.winnerTeam = null;
          room.players.forEach((p) => {
            p.alive = true; p.hp = 200; p.knocked = false;
            p.bleed = 0; p.knockCount = 0; p.lobby = false; p.ready = false;
          });
          /* Squad lobby wapas (owner 29 Dec): match room me ghuli
             party ko alag party room me lautao, READY reset ke
             saath — member ko button phir READY dikhega, fresh
             ready karna hoga. Solo player room se bahar. */
          if (room.kind === "match") {
            const grouped = new Set();
            for (const grp of (room.groups || [])) {
              const members = grp.filter(
                (id) => clients.has(id) && room.players.has(id));
              if (members.length < 2) continue;
              const party = {
                code: roomCode(), hostId: members[0],
                map: room.map, mode: room.mode,
                ranked: room.ranked, phase: "lobby",
                started: false, startedWith: 0,
                players: new Map(),
                seed: (Math.random() * 1e9) | 0,
                startAt: 0, tdmScore: { blue: 0, red: 0 }
              };
              rooms.set(party.code, party);
              for (const id of members) {
                grouped.add(id);
                const p = room.players.get(id);
                p.ready = false; p.lobby = false;
                party.players.set(id, p);
                clients.get(id).room = party;
              }
              broadcastRoom(party, roomView(party));
            }
            for (const p of [...room.players.values()]) {
              if (grouped.has(p.id)) continue;
              const c = clients.get(p.id);
              if (c && c.room === room) {
                c.room = null;
                send(c, { t: "left_room" });
              }
            }
            rooms.delete(room.code);
            break;
          }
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
        room.ranked = mm.ranked;
        broadcastRoom(room, roomView(room));
      }
      break;
    }
    case "start_match": {
      if (!featureOn("matchmaking")) {
        send(conn, { t: "error", msg: "Matchmaking is off right now." });
        break;
      }
      if (!room || room.hostId !== conn.playerId) {
        send(conn, { t: "error", msg: "Only the host can start" }); break;
      }
      const startBlock = squadStartBlock(conn);
      if (startBlock) {
        send(conn, { t: "error", code: "squad_not_ready",
          msg: startBlock });
        break;
      }
      const mm = parseMapMode(m, room);
      room.map = mm.map; room.mode = mm.mode; room.ranked = mm.ranked;
      initRoom(room);
      room.started = true;
      room.startedAt = now();
      room.winnerId = null; room.winnerTeam = null;
      room.zonePlan = null;
      room.seed = (Math.random() * 1e9) | 0;
      room.startAt = now() + 7000; /* everyone loads, then plane */
      room.tdmScore = { blue: 0, red: 0 };
      armTdmTimer(room);
      if (room.mode === "tdm") {
        room.phase = "match"; room.zoneStartAt = 0;
        room.spawnJoinUntil = now() + 7000;
      } else {
        room.phase = "spawn_island";
        room.spawnJoinUntil = now() + spawnJoinWindowMs();
        room.zoneStartAt = room.spawnJoinUntil;
      }
      room.phaseAt = now();
      const list = [...room.players.values()]
        .filter((pp) => clients.has(pp.id));
      room.startedWith = list.length;
      assignMatchId(room, list.length);
      const cap = modeCapacity(room.mode);
      list.forEach((pp) => {
        pp.alive = true; pp.hp = 200; pp.kills = 0; pp.deaths = 0;
        pp.knocked = false; pp.bleed = 0; pp.knockCount = 0;
    pp.lastHitBy = null;
        pp.lastAttackerName = ""; pp.lobby = false;
        pp.squad = 0;
        pp.team = room.mode === "tdm" ? "blue" : "squad0";
        pp.hasPos = false; pp.damageDealt = 0;
        pp.placement = null; pp.minPlacement = null;
        pp.lastZoneDamageAt = 0;
      });
      broadcastRoom(room, {
        t: "match_start", code: room.code, matchId: room.matchId,
        map: room.map,
        mode: room.mode, ranked: !!room.ranked, phase: room.phase,
        seed: room.seed, startAt: room.startAt,
        serverTime: now(), hostId: room.hostId,
        capacity: cap, realPlayers: list.length,
        botFill: Math.max(0, cap - list.length),
        totalPlayers: cap, tdmScore: room.tdmScore,
        tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room), zone: zoneStateAt(room),
        players: list.map((pp, i) => ({
          id: pp.id, name: pp.name, spawn: i, squad: 0,
          team: pp.team, avatar: store.avatars[pp.id] || "" }))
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
    case "background": {
      /* Minimize/foreground (owner 30 Dec): character match
         me khada rahega, server match chalata rahega. */
      if (room && me && room.started) {
        me.background = !!m.background;
        if (!me.background) {
          send(conn, matchResumedMsg(room, me));
          broadcastZone(room);
        }
        broadcastRoom(room, roomView(room));
      }
      break;
    }
    case "rejoin_check": {
      /* Game dobara khula (app kill ke baad): lobby popup
         dikhana hai ya nahi, server batayega. Auto-join NAHI
         hota — pehle popup, YES par hi rejoin_accept. */
      const rroom = findRejoinRoom(conn.playerId, m.code);
      const st = rejoinOfferState(rroom, conn.playerId);
      if (st.offer) {
        send(conn, rejoinOfferMsg(rroom, st.p));
        adminLog("info", "rejoin offer uid " + conn.playerId +
          " room " + rroom.code + " phase " + rroom.phase);
      } else {
        send(conn, { t: "rejoin_unavailable",
          reason: st.reason, serverTime: now() });
      }
      break;
    }
    case "rejoin_accept": {
      /* Popup YES: wahi chal raha match join karo, poori
         haalat (position/zone/timer/HP) match_resumed me. */
      const aroom = findRejoinRoom(conn.playerId, m.code);
      const ast = rejoinOfferState(aroom, conn.playerId);
      if (!ast.offer) {
        send(conn, { t: "rejoin_unavailable",
          reason: ast.reason, serverTime: now() });
        const pend = (store.pendingResults || {})[conn.playerId];
        if (pend) {
          send(conn, { t: "match_result_pending", result: pend,
            serverTime: now() });
          delete store.pendingResults[conn.playerId];
          saveStore();
        }
        break;
      }
      const ap = joinRoom(conn, aroom);
      ap.rejoinDeclined = false;
      ap.background = false;
      send(conn, matchResumedMsg(aroom, ap));
      broadcastZone(aroom);
      broadcastRoom(aroom, roomView(aroom));
      adminLog("info", "rejoin accept uid " + conn.playerId +
        " room " + aroom.code);
      break;
    }
    case "rejoin_decline": {
      /* Popup NO: lobby me rahega, offer dobara nahi aayega.
         Character match me khada rahega (zone/bot damage lag
         sakta hai), result pending result se milega. */
      const droom = findRejoinRoom(conn.playerId, m.code);
      if (droom && droom.players.has(conn.playerId)) {
        droom.players.get(conn.playerId).rejoinDeclined = true;
        adminLog("info", "rejoin decline uid " + conn.playerId +
          " room " + droom.code);
      }
      send(conn, { t: "rejoin_declined", serverTime: now() });
      break;
    }
    case "match_resync": {
      if (!room || !me) {
        const pend = (store.pendingResults || {})[conn.playerId];
        if (pend) {
          send(conn, { t: "match_result_pending",
            result: pend, serverTime: now() });
          delete store.pendingResults[conn.playerId];
          saveStore();
        }
        break;
      }
      if (room.phase === "finished" || me.recordedResult) {
        send(conn, { t: "match_result_pending",
          result: me.recordedResult ||
            (store.pendingResults || {})[me.id] || null,
          finished: room.phase === "finished",
          serverTime: now() });
      } else {
        send(conn, matchResumedMsg(room, me));
        broadcastZone(room);
      }
      break;
    }
    case "state": {
      if (!room || !me || !rateOk(conn, "state", 30)) break;
      me.background = false;
      me.x = num(m.x, -4000, 4000); me.y = num(m.y, -50, 600);
      me.z = num(m.z, -4000, 4000); me.hasPos = true;
      me.botSquadAlive = Math.max(0, Math.min(3, m.squad | 0));
      me.yaw = num(m.yaw, -10, 10);
      me.weapon = String(m.weapon || "").slice(0, 20);
      me.stance = String(m.stance || "stand").slice(0, 10);
      me.drop = String(m.drop || "").slice(0, 8);
      broadcastRoom(room, {
        t: "peer_state", id: conn.playerId,
        x: me.x, y: me.y, z: me.z,
        yaw: num(m.yaw, -10, 10), pitch: num(m.pitch, -2, 2),
        hp: Math.round(me.hp), knocked: !!me.knocked,
        bleed: Math.max(0, Math.round((me.bleed || 0) * 10) / 10),
        knockCount: me.knockCount | 0,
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
    case "dry_fire": {
      /* Khaali mag trigger (client match_net on_dry_fire):
         dusre asli player ko dry awaaz. Audit 1 Jan 2027 tak
         server par ye case tha hi nahi — client bhejta tha,
         server chup-chaap gira deta tha, awaaz kabhi jaati
         hi nahi thi. Relay peer_dry_fire, client receiver
         pehle se hai. */
      if (!room || !me || !me.alive || me.knocked ||
          !rateOk(conn, "dryfire", 10)) break;
      broadcastRoom(room, {
        t: "peer_dry_fire", id: conn.playerId,
        x: num(m.x, -4000, 4000), y: num(m.y, -50, 600),
        z: num(m.z, -4000, 4000),
        weapon: String(m.weapon || "").slice(0, 20)
      }, conn.playerId);
      break;
    }
    case "hit": {
      /* shooter reports a hit on a real player; SERVER applies it */
      if (!room || !me || !me.alive || me.knocked ||
          !rateOk(conn, "hit", 25)) break;
      if (room.phase === "spawn_island" ||
          room.phase === "finished") break;
      const target = room.players.get(String(m.targetId || ""));
      if (!target || !target.alive || target.id === conn.playerId) break;
      /* matchmaking match me apni squad ko goli nahi lagegi
         (friendly fire band, 29 Dec fix). Party room me purana
         vyavhaar rakha hai (1v1/custom test wahi par hai). */
      if (room.kind === "match" &&
          (target.squad || 0) === (me.squad || 0)) break;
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
         SERVER applies it so every phone agrees. Anti-cheat cap
         cause ke hisab se; zone damage server zone/pos/dps se
         validate hota hai — andar ho ya zyada bhejo to kata. */
      if (!room || !me || !me.alive || !rateOk(conn, "selfdmg", 30)) break;
      if (room.phase === "spawn_island" ||
          room.phase === "finished") break;
      const cause = String(m.cause || "shot").slice(0, 16);
      /* Attacker yahan NAHI likho (31 Dec raat zone bug):
         zone ke andar wala damage neeche reject hota hai, par
         pehle yahi line lastAttackerName="zone" kar deti thi —
         baad me kisi aur wajah se marne par bhi result me
         ERASED BY ZONE aata tha jabki zone wahan tha hi nahi.
         Attacker sirf asal damage lagne par likha jayega. */
      /* Asal cap neeche cause ke hisaab se lagti hai
         (bot goli 11.48). */
      let dmg = num(m.dmg, 0, 200);
      if (cause === "zone") {
        const z = zoneStateAt(room);
        if (!z || now() < (room.zoneStartAt || 0)) break;
        const px = me.hasPos ? me.x : num(m.x, -4000, 4000);
        const pz = me.hasPos ? me.z : num(m.z, -4000, 4000);
        const dist = Math.hypot(px - z.x, pz - z.z);
        if (dist <= z.r + 5) break; /* zone ke andar: damage nahi */
        const since = me.lastZoneDamageAt
          ? Math.min(5, (now() - me.lastZoneDamageAt) / 1000) : 1;
        const allowed = z.dps * Math.max(since, 0.2) + 2;
        dmg = Math.min(dmg, allowed);
        me.lastZoneDamageAt = now();
        if (dmg <= 0) break;
      } else if (cause === "shot") {
        /* Bot goli (31 Dec 2026): pehle 13-23, ab aadhi
           6.56-11.48 — cap 11.48, banduk/headshot jo bhi
           ho. Purana client zyada bheje to yahi katega. */
        /* TEST mode me cap 0: bot goli ka damage bilkul nahi. */
        if (botTestMode()) break;
        dmg = Math.min(dmg, botBulletDamageCap() + 0.01);
      } else {
        const caps = { melee: 170, grenade: 190,
          fall: 200, vehicle: 120, horse: 80 };
        dmg = Math.min(dmg, caps[cause] || 60);
      }
      const recentKiller = me.lastHitBy &&
        now() - me.lastHitAt < 10000 &&
        ["shot", "melee", "grenade"].includes(cause)
        ? room.players.get(me.lastHitBy) : null;
      if (dmg > 0) {
        const atk = String(m.attacker || "").slice(0, 24);
        me.lastAttackerName = atk ||
          (cause === "zone" ? "ZONE" : cause);
        me.lastDamageCause = cause;
      }
      applyDamage(room, me, dmg, recentKiller, cause,
        String(m.weapon || "").slice(0, 20), !!m.head,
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
      target.knocked = false; target.bleed = 0; target.hp = 50;
      broadcastDamage(room, target, { revived: true,
        fromId: conn.playerId, fromName: conn.name });
      broadcastRoom(room, roomView(room));
      break;
    }
    case "set_hp": {
      /* heal / boost regen / bot-squad revive / TDM respawn */
      if (!room || !me || !rateOk(conn, "sethp", 6)) break;
      const hp = num(m.hp, 0, 200);
      if (!me.alive) {
        if (room.mode === "tdm" && m.reason === "respawn" &&
            room.phase !== "finished") {
          me.alive = true; me.knocked = false; me.bleed = 0; me.hp = 200;
          broadcastRoom(room, { t: "player_respawned",
            id: me.id, name: me.name, team: me.team,
            tdmScore: room.tdmScore, tdmTarget: TDM_TARGET, tdmTimeLeft: tdmTimeLeft(room) });
          broadcastRoom(room, roomView(room));
        }
        break;
      }
      if (me.knocked && m.reason === "revive") {
        me.knocked = false; me.bleed = 0; me.hp = Math.max(50, hp);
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
    case "give_up": {
      /* GIVE UP (owner 30 Dec 2026): knocked player khud haar
         maan le to turant death — bleed-out ka intezaar nahi.
         Sirf knocked haalat me chalega (khada player isse khud
         ko nahi maar sakta), TDM me knock hota hi nahi.
         Kill credit usi ko jisne knock kiya (lastHitBy), taaki
         ERASED BY / kill feed sahi naam dikhaye. Death ke baad
         wahi player_died broadcast jata hai jo bleed-out par
         jata hai — client death/result ya spectate choice
         khud dikha dega. */
      if (!room || !me || !me.alive || !me.knocked) break;
      if (room.mode === "tdm" || room.phase === "finished" ||
          room.phase === "spawn_island") break;
      const killer = me.lastHitBy ? room.players.get(me.lastHitBy) : null;
      killPlayer(room, me, killer, "give_up",
        String(m.weapon || "").slice(0, 20));
      break;
    }
    case "zone": {
      /* Zone server ka hai: host ki report par bharosa nahi,
         jawab me server wala zone hi jata hai. */
      if (!room || !rateOk(conn, "zone", 4)) break;
      const z = zoneStateAt(room);
      if (z) send(conn, { t: "zone", zone: z,
        serverTime: now(), phase: room.phase });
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
      if (!gcFeature("voice")) break;
      if (!room || !me) break;
      const kind = String(m.kind || "");
      if (["join", "offer", "answer", "ice", "leave", "state"]
          .indexOf(kind) < 0) break;
      const target = room.players.get(String(m.to || ""));
      if (!target || target.id === conn.playerId) break;
      /* matchmaking match me sirf apni squad ko signal — dusri
         squad (dushman) ko voice signal kabhi nahi (29 Dec fix;
         party room ek hi squad hai, wahan sab chalega). */
      if (room.kind === "match" &&
          (target.squad || 0) !== (me.squad || 0)) break;
      if (!rateOk(conn, "voice", 60)) break;
      let data = m.data && typeof m.data === "object" ? m.data : {};
      if (JSON.stringify(data).length > 16384) break;
      send(clients.get(target.id), {
        t: "voice_signal", from: conn.playerId,
        fromName: conn.name, kind, data
      });
      break;
    }
    /* ----- team voice audio relay (owner 28 Dec 2026) -----
       Asal awaaz server se hote hue sirf apni team (usi room ke
       baaki players) ko jati hai. Dusri team / room ke bahar
       wale ko kabhi nahi. Audio 16kHz mono int16 PCM, base64.
       Server kuch record/store nahi karta, bas aage bhejta hai. */
    case "voice_packet": {
      if (!gcFeature("voice")) break;
      if (!room || !me) break;
      if (!rateOk(conn, "voicepkt", 60)) break;
      const audio = typeof m.audio === "string" ? m.audio : "";
      /* 40ms chunk ~1.7KB base64; 24KB cap = kharab packet roko */
      if (!audio || audio.length > 24576) break;
      if (!/^[A-Za-z0-9+/=]+$/.test(audio)) break;
      const pkt = {
        t: "voice_packet", from: conn.playerId,
        fromName: conn.name, seq: m.seq | 0,
        rate: 16000, audio
      };
      if (room.kind === "match" && me.squad !== undefined) {
        room.players.forEach((p) => {
          if (p.id !== conn.playerId && p.squad === me.squad)
            send(clients.get(p.id), pkt);
        });
      } else broadcastRoom(room, pkt, conn.playerId);
      break;
    }
    /* squad map pin: party me sab ko, matchmaking match me sirf
       apni squad ko — dushman squad ko pin nahi dikhega. */
    case "map_pin": {
      if (!room || !me || !rateOk(conn, "pin", 6)) break;
      const pin = m.clear
        ? { t: "map_pin", from: conn.playerId, fromName: conn.name,
            clear: true }
        : { t: "map_pin", from: conn.playerId, fromName: conn.name,
            x: num(m.x, -4000, 4000), z: num(m.z, -4000, 4000) };
      if (room.kind === "match") {
        room.players.forEach((pp) => {
          if (pp.id !== conn.playerId &&
              (pp.squad || 0) === (me.squad || 0))
            send(clients.get(pp.id), pin);
        });
      } else broadcastRoom(room, pin, conn.playerId);
      break;
    }
    case "chat": {
      /* Squad chat: party me sab, match me sirf apni squad/team. */
      if (!room || !me || !rateOk(conn, "chat", 3)) break;
      if (muteInfo(conn.playerId)) {
        send(conn, { t: "error", msg: "You are muted by admin." });
        break;
      }
      const text = String(m.text || "").slice(0, 140).trim();
      if (!text) break;
      const pkt = { t: "chat", channel: "squad",
        id: conn.playerId, name: conn.name, text, ts: now() };
      if (room.kind === "match") {
        room.players.forEach((pp) => {
          if ((pp.squad || 0) === (me.squad || 0))
            send(clients.get(pp.id), pkt);
        });
      } else broadcastRoom(room, pkt);
      break;
    }
    case "community_chat": {
      /* Community tab world se alag channel/history hai. */
      if (muteInfo(conn.playerId)) {
        send(conn, { t: "error", msg: "You are muted by admin." });
        break;
      }
      if (!rateOk(conn, "community_chat", 2)) break;
      const text = String(m.text || "").slice(0, 300).trim();
      if (text) pushCommunityChat(conn.playerId, conn.name, text);
      break;
    }
    case "community_chat_history": {
      send(conn, { t: "community_chat_history",
        messages: communityChatView(50) });
      break;
    }
    case "world_chat": {
      if (!featureOn("worldChat") || !gcFeature("world_chat")) {
        send(conn, { t: "error", msg: "World chat is off right now." });
        break;
      }
      if (muteInfo(conn.playerId)) {
        send(conn, { t: "error", msg: "You are muted by admin." });
        break;
      }
      if (!rateOk(conn, "world_chat", 2)) break;
      const text = String(m.text || "").slice(0, 300).trim();
      if (text) pushWorldChat(conn.playerId, conn.name, text, false);
      break;
    }
    case "world_chat_history": {
      send(conn, { t: "world_chat_history",
        messages: worldChatView(50) });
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
      pushNotify(fid, "Friend request",
        conn.name + " sent you a friend request");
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
        code: room.code, map: room.map, mode: room.mode,
        squadCount: room.players.size, squadMax: 4,
        avatar: (store.avatars || {})[conn.playerId] || ""
      });
      pushNotify(fid, "Squad invite",
        conn.name + " invited you to a squad");
      send(conn, { t: "notice", msg: "Invite sent" });
      break;
    }
  }
}
function onDisconnect(conn) {
  if (!conn.playerId || conn.replaced) return;
  rooms.forEach((r) => { if (r.spectators) r.spectators.delete(conn.playerId); });
  adminCounters.disconnects++;
  adminLog("info", "disconnect uid " + conn.playerId +
    (conn.room ? " room " + conn.room.code : ""));
  if (clients.get(conn.playerId) === conn) clients.delete(conn.playerId);
  const room = conn.room;
  if (room) {
    const p = room.players.get(conn.playerId);
    if (p && room.started && room.phase !== "finished") {
      /* Disconnect/app band (owner 30 Dec): character match
         me khada rahega, turant death nahi. Zone/bot damage
         lag sakta hai, match winner tak chalega. Wapas aane
         par haalat ya result milega (match_resumed/pending).
         Pehle 120s grace ke baad kill ho jata tha. */
      p.background = true;
      p.offlineSince = now();
      broadcastRoom(room, roomView(room));
      adminLog("info", "room " + room.code + " player " +
        conn.playerId + " offline, character stays in match");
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
   device token hash is ever included. Balances/stats/inventory
   come from the real server stores (store.balances / store.stats
   / store.owned) — never the legacy cloud-save blob. */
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
/* Real per-player stats + balance from the server stores.
   Zeros/level 1 when the player has no entry yet (never the
   legacy cloud-save numbers). */
function realStatsView(uid) {
  v27Store();
  const st = store.stats[uid] || {};
  const bal = balanceView(uid);
  const num = (v) => Number(v) || 0;
  return { level: num(st.level) || 1, xp: num(st.xp),
    wins: num(st.wins), kills: num(st.kills),
    deaths: num(st.deaths), damage: num(st.damage),
    headshots: num(st.headshots), revives: num(st.revives),
    matches: num(st.matches), top10: num(st.top10),
    surviveMin: num(st.surviveMin),
    squadMatches: num(st.squadMatches),
    rifleKills: num(st.rifleKills), dmRounds: num(st.dmRounds),
    logins: num(st.logins),
    rankPoints: Math.max(0, num(st.rankPoints)),
    rank: RankSystem.rankInfo(st.rankPoints).name,
    coins: bal.coins, granite: bal.granite, sCoins: bal.granite,
    balance: bal, balances: bal,
    stats: { matches: num(st.matches), wins: num(st.wins),
      kills: num(st.kills), deaths: num(st.deaths),
      damage: num(st.damage), headshots: num(st.headshots),
      revives: num(st.revives), surviveMin: num(st.surviveMin),
      squadMatches: num(st.squadMatches),
      rifleKills: num(st.rifleKills), top10: num(st.top10),
      dmRounds: num(st.dmRounds), logins: num(st.logins),
      xp: num(st.xp), level: num(st.level) || 1,
      rankPoints: Math.max(0, num(st.rankPoints)),
      rank: RankSystem.rankInfo(st.rankPoints).name } };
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
  /* Legacy playersInMatch: online clients whose room has started
     (unchanged, even if that player already returned to lobby).
     New admin-redesign counts below are a partition of online:
     players_in_lobby + players_in_ranked + players_in_unranked
     + players_in_spawn_island === online_players. */
  let playersInMatch = 0;
  let matches_running = 0, matches_waiting = 0;
  let players_in_ranked = 0, players_in_unranked = 0;
  let players_in_lobby = 0, players_in_matchmaking = 0;
  let players_in_party_lobby = 0;
  let players_in_spawn_island = 0;
  let real_players_in_matches = 0, bots_in_matches = 0;
  const matches_by_mode = { classic: 0, tdm: 0, quick: 0,
    longshot: 0 };
  rooms.forEach((room) => {
    if (room.started && room.phase !== "finished") {
      matches_running++;
      if (matches_by_mode[room.mode] !== undefined)
        matches_by_mode[room.mode]++;
      const cap = modeCapacity(room.mode);
      const real = Math.min(cap, room.players.size);
      real_players_in_matches += real;
      bots_in_matches += room.bots ? botsAlive(room)
        : Math.max(0, cap - real);
    } else if (!room.started && room.kind === "match")
      matches_waiting++;
  });
  clients.forEach((c) => {
    const room = c.room || null;
    const me = room ? room.players.get(c.playerId) : null;
    if (room && room.started) playersInMatch++;
    if (room && room.started && !(me && me.lobby) &&
        room.phase === "spawn_island") {
      players_in_spawn_island++;
    } else if (room && room.started && !(me && me.lobby) &&
        room.phase !== "finished") {
      /* Ranked asal protocol flag hai (sirf Classic ranked). */
      if (room.ranked) players_in_ranked++;
      else players_in_unranked++;
    } else {
      /* main lobby, party room, matchmaking queue, or returned
         to lobby from a still-running match */
      players_in_lobby++;
      if (room && !room.started && room.kind === "match")
        players_in_matchmaking++;
      else if (room && !room.started)
        players_in_party_lobby++;
    }
  });
  return {
    ok: true, game: "last-zone", role: ROLE, version: VERSION,
    caps: CAPS,
    uptimeSec: Math.round((now() - startedAt) / 1000),
    startedAt, serverTime: now(),
    playersOnline: clients.size,
    playersInMatch,
    /* --- admin redesign (additive, snake_case) --- */
    online_players: clients.size,
    matches_running,
    matches_waiting,
    matches_by_mode,
    real_players_in_matches,
    bots_in_matches,
    players_in_ranked,
    players_in_unranked,
    ranked_unranked_note: "ranked is a real protocol flag " +
      "(Classic Ranked toggle in Map Select); TDM/Quick/" +
      "Longshot and Classic Unranked count as unranked; " +
      "spawn-island and finished players are counted " +
      "separately / in lobby",
    players_in_lobby,
    players_in_matchmaking,
    players_in_party_lobby,
    players_in_lobby_note: "online and not in a started match: " +
      "main lobby + party room (players_in_party_lobby) + " +
      "matchmaking queue (players_in_matchmaking) + returned " +
      "to lobby from a running match",
    players_in_spawn_island,
    spawn_island_note: "real server phase tracking: started " +
      "BR rooms in phase spawn_island (loading + spawn timer) " +
      "until the plane phase begins",
    lastActivityAt: lastActivityAt(),
    lastHelloAt,
    rooms: rooms.size,
    roomList: [...rooms.values()].map((room) => ({
      code: room.code, mode: room.mode, map: room.map,
      kind: room.kind || "party",
      ranked: !!room.ranked,
      phase: room.phase || (room.started ? "match" : "lobby"),
      capacity: room.started ? modeCapacity(room.mode) : 4,
      real_players: room.players.size,
      bots: room.started
        ? Math.max(0, modeCapacity(room.mode) - room.players.size)
        : 0,
      started_at: room.startedAt || null,
      phase_label: room.phase === "spawn_island"
        ? "Spawn Island" : room.phase === "plane" ? "Plane"
        : room.phase === "finished" ? "Finished"
        : room.started ? "Ground" : "Lobby",
      roster: [...room.players.values()].map((pp) => ({
        name: pp.name, uid: pp.id,
        gaming_uid: gamingUidOf(pp.id),
        alive: !!pp.alive, knocked: !!pp.knocked,
        squad: pp.squad || 0, team: pp.team || null,
        kills: pp.kills || 0, online: clients.has(pp.id),
        lobby: !!pp.lobby
      })),
      tdmScore: room.tdmScore || null,
      started: !!room.started, players: room.players.size,
      players_online: [...room.players.keys()]
        .filter((id) => clients.has(id)).length,
      alive: roomAlive(room), host: room.hostId,
      hostName: (store.accounts[store.uidAccount[room.hostId]] || {})
        .username || (store.players[room.hostId] || {}).name || null
    })),
    registeredAccounts: accs.length,
    suspendedPlayers: allPlayerUids()
      .filter((u) => suspendInfo(u)).length,
    gamingUidNext: store.gamingUidCounter || GAMING_UID_START,
    totalPlayersEver: Object.keys(store.players).length,
    totalPlayersEverNote: "device/guest UIDs that have ever connected " +
      "(includes registered accounts' UIDs); not an install count",
    googleLinked: accs.filter((a) => a && a.googleSub).length,
    cloudSaves: accs.filter((a) => a && a.save).length,
    economy: economyView(),
    leaderboard: leaderboardView(50),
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
  ownedItems: "items",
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
/* Inventory from the real owned store (store.owned[uid]),
   sanitised + capped — not the legacy cloud-save blob. */
function extractInventory(uid) {
  v27Store();
  const owned = store.owned[uid];
  const inv = {};
  if (!owned || typeof owned !== "object") return inv;
  for (const k of Object.keys(owned).slice(0, 32)) {
    if (SENSITIVE_KEY.test(k)) continue;
    const sec = safeSection(owned[k]);
    if (sec !== null && sectionCount(sec) > 0)
      inv[String(k).slice(0, 60)] = sec;
  }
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
  const inv = extractInventory(uid);
  return Object.assign({
    username: acc ? acc.username : (guest.name || uid),
    uid, gaming_uid: acc ? ensureGamingUid(acc)
      : gamingUidOf(uid),
    nickname: acc ? (acc.name || null)
      : ((store.players[uid] || {}).name || null),
    registered: !!acc,
    googleLinked: !!(acc && acc.googleSub),
    online: !!conn,
    inMatch: !!(conn && conn.room && conn.room.started),
    room: conn && conn.room ? conn.room.code : null,
    roomCode: conn && conn.room ? conn.room.code : null,
    roomMode: conn && conn.room ? conn.room.mode : null,
    roomMap: conn && conn.room ? conn.room.map : null,
    roomStarted: !!(conn && conn.room && conn.room.started),
    lastSeen, createdAt, firstSeen, lastLoginAt,
    /* snake_case for admin sort/search: created_at is the
       account creation time, or firstSeen for a guest (guests
       have no account createdAt, which stays null above);
       epoch ms or null. gaming_uid + nickname are above. */
    created_at: createdAt || firstSeen || null,
    first_seen: firstSeen,
    last_seen: lastSeen,
    loginCount: acc ? (acc.loginCount || 0) : 0,
    lastActivityAt,
    isNew: !!((createdAt || firstSeen) &&
      now() - (createdAt || firstSeen) < 7 * 24 * 3600 * 1000),
    banned: !!banInfo(uid),
    banUntil: banInfo(uid) ? (banInfo(uid).until || null) : null,
    banReason: banInfo(uid) ? (banInfo(uid).reason || "") : "",
    suspended: !!suspendInfo(uid),
    suspend_until: suspendInfo(uid)
      ? suspendInfo(uid).suspend_until : null,
    suspend_reason: suspendInfo(uid)
      ? suspendInfo(uid).reason : "",
    suspend_remaining_ms: suspendInfo(uid)
      ? Math.max(0, suspendInfo(uid).suspend_until - now()) : 0,
    mutedUntil: muteInfo(uid) ? (muteInfo(uid).until || null) : null,
    pendingRewards: pendingRewards(uid).length,
    hasCloudSave: !!(acc && acc.save),
    saveRev: acc ? (acc.saveRev || 0) : 0,
    saveAt: acc ? (acc.saveAt || null) : null,
    inventory: inv,
    inventoryCount: inventoryCount(inv),
    history: historyView(acc || guest, historyLimit || 50)
  }, realStatsView(uid));
}

/* opts (both optional, additive): search = case-insensitive
   substring over gaming_uid / nickname / username / uid;
   sort = "oldest" | "newest" by created_at (nulls last).
   No opts = previous behaviour exactly (online first, then
   most recent activity; total/count/online over the full list).
   With search, total/count/online describe the filtered list
   and total_all/online_all keep the unfiltered numbers. */
function adminPlayers(opts) {
  const search = opts && opts.search
    ? String(opts.search).trim().slice(0, 64) : "";
  const sort = opts && (opts.sort === "oldest" ||
    opts.sort === "newest") ? opts.sort : null;
  const uids = new Set();
  for (const key of Object.keys(store.accounts)) {
    const acc = store.accounts[key];
    if (acc && acc.uid) uids.add(acc.uid);
  }
  for (const uid of Object.keys(store.players)) uids.add(uid);
  let players = [...uids]
    .map((uid) => adminPlayerView(uid, 50))
    .filter(Boolean);
  const total_all = players.length;
  const online_all = players.filter((pl) => pl.online).length;
  if (search) {
    const needle = search.toLowerCase();
    players = players.filter((pl) =>
      [pl.gaming_uid, pl.nickname, pl.username, pl.uid]
        .some((v) => v !== null && v !== undefined &&
          String(v).toLowerCase().includes(needle)));
  }
  players.sort((a, b) => {
    if (sort) {
      const ta = a.created_at, tb = b.created_at;
      if (ta === null && tb !== null) return 1;
      if (tb === null && ta !== null) return -1;
      if (ta !== null && tb !== null && ta !== tb)
        return sort === "oldest" ? ta - tb : tb - ta;
      return String(a.username).localeCompare(String(b.username));
    }
    if (a.online !== b.online) return a.online ? -1 : 1;
    const d = (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
    if (d) return d;
    return String(a.username).localeCompare(String(b.username));
  });
  return { ok: true, version: VERSION, serverTime: now(),
    economy: economyView(), leaderboard: leaderboardView(50),
    total: players.length, count: players.length,
    total_all, online_all,
    search: search || null, sort: sort || "default",
    online: players.filter((pl) => pl.online).length, players };
}


/* ---------- admin broadcast messages (v2.4.0) ----------
   Owner sends Official Rewards / Event / Official Notice from the
   GRENYTE Admin app; game clients fetch them publicly.
   Write/list/delete need ADMIN_TOKEN (env, set on the host only —
   never in code or in the app). Stored in the persistent store
   (DATA_FILE), newest kept, capped at 200. */
const MESSAGE_CATEGORIES = ["rewards", "event", "notice"];
function cleanMessageCategory(v) {
  v = String(v || "").toLowerCase().trim()
    .replace(/^official[\s_-]*/, "").replace(/s$/, "");
  if (v === "reward") return "rewards";
  return MESSAGE_CATEGORIES.includes(v) ? v : null;
}
function adminTokenOk(req) {
  const want = process.env.ADMIN_TOKEN || "";
  if (!want) return false;
  let got = String(req.headers["x-admin-token"] || "");
  if (!got) {
    const auth = String(req.headers["authorization"] || "");
    if (/^Bearer\s+/i.test(auth)) got = auth.replace(/^Bearer\s+/i, "");
  }
  if (!got) return false;
  const a = crypto.createHash("sha256").update(got).digest();
  const b = crypto.createHash("sha256").update(want).digest();
  return crypto.timingSafeEqual(a, b);
}
function publicMessages(category, limit) {
  let list = Array.isArray(store.adminMessages) ? store.adminMessages : [];
  if (category) list = list.filter((m) => m && m.category === category);
  return list.slice(-limit).reverse().map((m) => ({
    id: m.id, category: m.category, title: m.title, body: m.body,
    createdAt: m.createdAt
  }));
}
function sendJsonStatus(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}


/* ---------- redeem codes + item catalog (v2.5.0) ----------
   Owner order 26 Dec 2026: redeem logic lives ONLY on the
   server, never in the game file. Owner creates a code in
   GRENYTE Admin (own random code or server-generated) with a
   coin amount (normal coin / S coin); it is stored HASHED in
   the persistent store. A player typing that code in the game
   gets exactly that amount, decided here.
   Standing rules kept: normal-coin codes are one-time by
   default (generated = 16 chars), S-coin codes are repeatable
   by default (generated = 24 chars); the owner may override
   repeatable/maxUses per code in the admin app. A repeatable
   code still pays each player only once (redeemedBy uid list)
   so one player cannot farm it.
   Catalog: owner adds pet/character/item/object (name, model
   URL, icon URL, price, rarity, section) from the admin app;
   the game syncs GET /items on open — no APK rebuild needed.
   Model/icon files stay on their URL (CDN/host); the server
   stores only the catalog entry. */
const REDEEM_CURRENCIES = ["coins", "sCoins"];
const ITEM_TYPES = ["pet", "character", "item", "object",
  "weapon", "vehicle", "outfit", "other"];
const ITEM_RARITIES = ["common", "rare", "epic", "legendary", "mythic"];
function normCode(c) {
  return String(c || "").toUpperCase().replace(/[\s-]/g, "");
}
function genCode(len) {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; /* no 0/O/1/I/L */
  let raw = "";
  for (let i = 0; i < len; i++)
    raw += abc[crypto.randomInt(0, abc.length)];
  return raw.replace(/(.{4})(?=.)/g, "$1-"); /* grouped display */
}
function redeemView(e) {
  return { id: e.id, hint: e.hint, currency: e.currency,
    amount: e.amount, repeatable: !!e.repeatable,
    maxUses: (e.maxUses === undefined ? null : e.maxUses),
    uses: e.uses || 0, active: e.active !== false,
    expiresAt: e.expiresAt || null,
    expired: !!(e.expiresAt && e.expiresAt <= now()),
    createdAt: e.createdAt };
}

/* ---------- referral (boss order 2 Jan 2027) ----------
   Dummy page asal hua: har player ka apna code (CF-XXXXXX),
   dost code dale to DONO ko coins, hisaab server par
   (store.referrals + store.balances). Nakli rok: ek account
   zindagi me ek hi baar kisi ka code claim karega, khud ka
   code nahi, ek hi device (device/android id hash ek jaisa)
   wale do account ek dusre ko reward nahi de sakte, banned
   account nahi, claim try rate-limit, inviter ko reward
   pehle 100 doston tak. Reward Admin game-config referral
   section se (default dono ko 500 coins). */
const REFERRAL_MAX_REWARDED_FRIENDS = 100;
function referralStore() {
  if (!store.referrals || typeof store.referrals !== "object" ||
      Array.isArray(store.referrals))
    store.referrals = { byUid: {}, codes: {} };
  if (!store.referrals.byUid) store.referrals.byUid = {};
  if (!store.referrals.codes) store.referrals.codes = {};
  return store.referrals;
}
function referralCfg() {
  const r = (gameConfig() && gameConfig().referral) || {};
  const amt = (v) => Math.max(0, Math.min(100000000,
    Math.floor(Number(v) || 0)));
  return { enabled: r.enabled !== false,
    inviter: amt(r.inviter_coins), invitee: amt(r.invitee_coins) };
}
function referralOf(uid) {
  const rs = referralStore();
  let rec = rs.byUid[uid];
  if (!rec || typeof rec !== "object") {
    rec = { code: "", referredBy: null, claimedAt: null,
      friends: [], earned: 0, createdAt: now() };
    rs.byUid[uid] = rec;
  }
  if (!Array.isArray(rec.friends)) rec.friends = [];
  if (!rec.code || rs.codes[rec.code] !== uid) {
    const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    let code = "";
    do {
      code = "CF-";
      for (let i = 0; i < 6; i++)
        code += abc[crypto.randomInt(0, abc.length)];
    } while (rs.codes[code] && rs.codes[code] !== uid);
    if (rec.code && rs.codes[rec.code] === uid)
      delete rs.codes[rec.code];
    rec.code = code;
    rs.codes[code] = uid;
    saveStore();
  }
  return rec;
}
function referralView(uid) {
  const rec = referralOf(uid);
  const cfg = referralCfg();
  return { code: rec.code, enabled: cfg.enabled,
    inviter_coins: cfg.inviter, invitee_coins: cfg.invitee,
    friends: rec.friends.length, earned: rec.earned || 0,
    referred: !!rec.referredBy };
}
function normReferralCode(c) {
  const raw = String(c || "").toUpperCase().replace(/[\s]/g, "");
  const m = raw.match(/^(?:CF-?)?([A-Z0-9]{6})$/);
  return m ? "CF-" + m[1] : null;
}
const referralHits = new Map();
function referralRateOk(req) {
  const ip = String(req.headers["x-forwarded-for"] ||
    req.socket.remoteAddress || "").split(",")[0].trim();
  const t = now();
  const arr = (referralHits.get(ip) || []).filter((x) => t - x < 60000);
  if (arr.length >= 12) { referralHits.set(ip, arr); return false; }
  arr.push(t); referralHits.set(ip, arr);
  if (referralHits.size > 5000) referralHits.clear();
  return true;
}
function referralSameDevice(a, b) {
  const pa = (store.playerData || {})[a] || {};
  const pb = (store.playerData || {})[b] || {};
  return !!((pa.deviceIdHash && pa.deviceIdHash === pb.deviceIdHash) ||
    (pa.androidIdHash && pa.androidIdHash === pb.androidIdHash));
}
function referralPush(uid, adj) {
  const conn = clients.get(uid);
  if (!conn) return;
  send(conn, { t: "admin_currency", currency: "coins",
    balance: adj.balance, balances: adj.balances });
  sendProgress(conn);
}

/* ---------- WATCH ADS / AdMob rewarded (boss order 2 Jan 2027) ----------
   Din me zyada se zyada 5 rewarded ad, har asal ad par 5 GRANITE.
   Hisaab sirf server par hai. Game pehle ek-baar-wala session
   (nonce) leta hai, ad me user_id + custom_data=nonce jata hai,
   aur GRANITE tabhi judta hai jab Google ka signed SSV callback
   yahan signature verify karke aaye. Client ka "reward mila"
   callback kabhi balance nahi badhata, isliye modified game
   nakli reward nahi bana sakta. Ek session aur ek Google
   transaction_id sirf ek baar credit hota hai.
   Din ka reset India samay (Asia/Kolkata) aadhi raat par hai.
   AdMob SSV callback ek hi URL par aata hai (Belmo), jabki game
   failover se Railway par bhi session bana sakta hai. Isliye
   callback paane wala server session na mile to wahi signed
   callback dusre apne server ko bhejta hai; dusra server bhi
   Google signature khud verify karke hi credit karta hai. */
const WATCH_ADS_DAILY_LIMIT = 5;
const WATCH_ADS_REWARD_GRANITE = 5;
const WATCH_ADS_SESSION_MS = 15 * 60 * 1000;
const ADMOB_APP_ID = "ca-app-pub-8798847759539304~6041296442";
const ADMOB_REWARDED_AD_UNIT_ID =
  "ca-app-pub-8798847759539304/7525768504";
const ADMOB_REWARDED_AD_UNIT_SUFFIX = "7525768504";
const ADMOB_SSV_KEYS_URL = process.env.ADMOB_SSV_KEYS_URL ||
  "https://gstatic.com/admob/reward/verifier-keys.json";
const WATCH_ADS_CANONICAL =
  process.env.WATCH_ADS_CANONICAL === "1" || ROLE === "backup";
const WATCH_ADS_PEER_URL = Object.prototype.hasOwnProperty.call(
    process.env, "WATCH_ADS_PEER_URL")
  ? String(process.env.WATCH_ADS_PEER_URL || "").replace(/\/$/, "")
  : (ROLE === "backup"
      ? "https://last-zone-server-production.up.railway.app"
      : "https://last-zone-backup-d132.onbelmo.uk");
function watchAdsStore() {
  if (!store.watchAds || typeof store.watchAds !== "object" ||
      Array.isArray(store.watchAds))
    store.watchAds = { byUid: {}, sessions: {}, transactions: {},
      globalByUid: {}, globalTransactions: {} };
  ["byUid", "sessions", "transactions", "globalByUid",
   "globalTransactions"].forEach((k) => {
    if (!store.watchAds[k] || typeof store.watchAds[k] !== "object" ||
        Array.isArray(store.watchAds[k])) store.watchAds[k] = {};
  });
  return store.watchAds;
}
function watchAdsDayKey(t) {
  return new Date((t || now()) + 19800000).toISOString().slice(0, 10);
}
function watchAdsResetAt(day) {
  const p = String(day || watchAdsDayKey()).split("-").map(Number);
  return Date.UTC(p[0], p[1] - 1, p[2]) - 19800000 + 86400000;
}
function watchAdsRecord(uid) {
  const wa = watchAdsStore();
  let rec = wa.byUid[uid];
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
    rec = { days: {}, totalCredited: 0, totalGranite: 0 };
    wa.byUid[uid] = rec;
  }
  if (!rec.days || typeof rec.days !== "object" ||
      Array.isArray(rec.days)) rec.days = {};
  return rec;
}
function watchAdsDayRecord(uid, day) {
  const rec = watchAdsRecord(uid);
  let d = rec.days[day];
  if (!d || typeof d !== "object" || Array.isArray(d)) {
    d = { credited: 0, lastCreditedAt: 0 };
    rec.days[day] = d;
  }
  d.credited = Math.max(0, Math.floor(Number(d.credited) || 0));
  return d;
}
function watchAdsCleanup() {
  const wa = watchAdsStore(), t = now();
  let changed = false;
  for (const [id, sess] of Object.entries(wa.sessions)) {
    if (!sess || typeof sess !== "object") {
      delete wa.sessions[id]; changed = true; continue;
    }
    if (sess.state === "pending" && sess.expiresAt <= t) {
      sess.state = "expired"; changed = true;
    }
    const base = sess.creditedAt || sess.cancelledAt ||
      sess.expiresAt || sess.createdAt || 0;
    if (base && t - base > 7 * 86400000) {
      delete wa.sessions[id]; changed = true;
    }
  }
  for (const [id, tx] of Object.entries(wa.transactions)) {
    if (!tx || t - (tx.creditedAt || 0) > 90 * 86400000) {
      delete wa.transactions[id]; changed = true;
    }
  }
  for (const [id, tx] of Object.entries(wa.globalTransactions || {})) {
    if (!tx || t - (tx.createdAt || tx.creditedAt || 0) >
        90 * 86400000) {
      delete wa.globalTransactions[id]; changed = true;
    }
  }
  const oldDay = watchAdsDayKey(t - 90 * 86400000);
  for (const rec of [...Object.values(wa.byUid),
      ...Object.values(wa.globalByUid || {})]) {
    if (!rec || !rec.days) continue;
    for (const day of Object.keys(rec.days)) {
      if (day < oldDay) { delete rec.days[day]; changed = true; }
    }
  }
  if (changed) saveStore();
}

function watchAdsGlobalRecord(uid) {
  const wa = watchAdsStore();
  let rec = wa.globalByUid[uid];
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
    rec = { days: {} }; wa.globalByUid[uid] = rec;
  }
  if (!rec.days || typeof rec.days !== "object" ||
      Array.isArray(rec.days)) rec.days = {};
  return rec;
}
function watchAdsGlobalDay(uid, day) {
  const rec = watchAdsGlobalRecord(uid);
  let d = rec.days[day];
  if (!d || typeof d !== "object" || Array.isArray(d)) {
    d = { credited: 0 }; rec.days[day] = d;
  }
  d.credited = Math.max(0, Math.floor(Number(d.credited) || 0));
  return d;
}
function watchAdsGlobalUsed(uid, day, exceptTx) {
  const wa = watchAdsStore();
  let used = watchAdsGlobalDay(uid, day).credited;
  for (const [id, tx] of Object.entries(wa.globalTransactions)) {
    if (id !== exceptTx && tx && tx.uid === uid && tx.day === day &&
        tx.state === "pending") used++;
  }
  return used;
}
function watchAdsGlobalRelease(txId) {
  const wa = watchAdsStore();
  const tx = wa.globalTransactions[txId];
  if (tx && tx.state === "pending") {
    delete wa.globalTransactions[txId]; saveStore();
  }
}
function watchAdsGlobalMarkCredited(txId) {
  const wa = watchAdsStore();
  const tx = wa.globalTransactions[txId];
  if (!tx || tx.state === "credited") return;
  tx.state = "credited"; tx.creditedAt = now();
  watchAdsGlobalDay(tx.uid, tx.day).credited++;
  saveStore();
}
function watchAdsCounts(uid, day) {
  const wa = watchAdsStore(), t = now();
  const used = watchAdsDayRecord(uid, day).credited;
  let reserved = 0;
  for (const sess of Object.values(wa.sessions)) {
    if (sess && sess.uid === uid && sess.day === day &&
        sess.state === "pending" && sess.expiresAt > t) reserved++;
  }
  return { used, reserved,
    remaining: Math.max(0, WATCH_ADS_DAILY_LIMIT - used - reserved) };
}
function watchAdsView(uid) {
  const day = watchAdsDayKey();
  const c = watchAdsCounts(uid, day);
  const bal = balanceView(uid);
  return { day, timezone: "Asia/Kolkata",
    resetAt: watchAdsResetAt(day), limit: WATCH_ADS_DAILY_LIMIT,
    reward: WATCH_ADS_REWARD_GRANITE, used: c.used,
    reserved: c.reserved, remaining: c.remaining,
    granite: bal.granite, balances: bal };
}
function watchAdsSessionView(sess) {
  return { sessionId: sess.id, state: sess.state,
    credited: sess.state === "credited",
    amount: sess.state === "credited" ? WATCH_ADS_REWARD_GRANITE : 0,
    createdAt: sess.createdAt, expiresAt: sess.expiresAt,
    creditedAt: sess.creditedAt || 0 };
}
function watchAdsPush(uid, adj) {
  const conn = clients.get(uid);
  if (!conn || !adj) return;
  send(conn, { t: "admin_currency", currency: "granite",
    balance: adj.balance, balances: adj.balances });
  sendProgress(conn);
}
const watchAdsHits = new Map();
function watchAdsRateOk(req, uid) {
  const ip = String(req.headers["x-forwarded-for"] ||
    req.socket.remoteAddress || "").split(",")[0].trim();
  const key = ip + "|" + uid, t = now();
  const arr = (watchAdsHits.get(key) || [])
    .filter((x) => t - x < 60000);
  if (arr.length >= 40) { watchAdsHits.set(key, arr); return false; }
  arr.push(t); watchAdsHits.set(key, arr);
  if (watchAdsHits.size > 5000) watchAdsHits.clear();
  return true;
}
let admobSsvKeyCache = { fetchedAt: 0, keys: new Map() };
function admobSsvKeysFromJson(data) {
  const out = new Map();
  const rows = data && Array.isArray(data.keys) ? data.keys : [];
  for (const row of rows) {
    if (!row) continue;
    const id = String(row.keyId ?? row.key_id ?? "");
    let pem = String(row.pem || "");
    if (!pem && row.base64) {
      const b64 = String(row.base64).replace(/\s/g, "");
      const lines = b64.match(/.{1,64}/g) || [];
      pem = "-----BEGIN PUBLIC KEY-----\n" + lines.join("\n") +
        "\n-----END PUBLIC KEY-----";
    }
    if (/^[0-9]+$/.test(id) && pem.includes("PUBLIC KEY"))
      out.set(id, pem);
  }
  return out;
}
function fetchJsonUrl(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const lib = u.protocol === "http:" ? http : https;
    const req = lib.get(u, { headers: { Accept: "application/json" } },
      (res) => {
        const chunks = []; let size = 0;
        res.on("data", (c) => {
          size += c.length;
          if (size > 262144) { req.destroy(new Error("too big")); return; }
          chunks.push(c);
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error("http " + res.statusCode)); return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) { reject(e); }
        });
      });
    req.setTimeout(timeoutMs || 5000,
      () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}
async function admobSsvPublicKey(keyId) {
  if (process.env.ADMOB_SSV_KEYS_JSON) {
    const keys = admobSsvKeysFromJson(
      JSON.parse(process.env.ADMOB_SSV_KEYS_JSON));
    return keys.get(String(keyId)) || null;
  }
  if (process.env.ADMOB_SSV_PUBLIC_KEY_PEM &&
      String(process.env.ADMOB_SSV_KEY_ID || "") === String(keyId))
    return process.env.ADMOB_SSV_PUBLIC_KEY_PEM;
  const age = now() - admobSsvKeyCache.fetchedAt;
  if (admobSsvKeyCache.keys.has(String(keyId)) &&
      age < 24 * 3600 * 1000)
    return admobSsvKeyCache.keys.get(String(keyId));
  if (!admobSsvKeyCache.keys.has(String(keyId)) &&
      age < 5 * 60 * 1000 && admobSsvKeyCache.fetchedAt)
    return null;
  const data = await fetchJsonUrl(ADMOB_SSV_KEYS_URL, 5000);
  const keys = admobSsvKeysFromJson(data);
  if (!keys.size) throw new Error("no verifier keys");
  admobSsvKeyCache = { fetchedAt: now(), keys };
  return keys.get(String(keyId)) || null;
}
async function verifyAdmobSsv(rawQuery) {
  const marker = "&signature=";
  const at = rawQuery.lastIndexOf(marker);
  if (at <= 0) return { ok: false, error: "missing signature" };
  const signedContent = rawQuery.slice(0, at);
  const tail = new URLSearchParams(rawQuery.slice(at + 1));
  const params = new URLSearchParams(signedContent);
  const signatureText = tail.get("signature") || "";
  const keyId = tail.get("key_id") || params.get("key_id") || "";
  if (!signatureText || !/^[0-9]+$/.test(keyId))
    return { ok: false, error: "missing signature or key_id" };
  /* Google kehta hai signature aur key_id hamesha aakhir me,
     isi kram me aate hain. Kram badla ho to callback nakli hai. */
  const tailText = rawQuery.slice(at + 1);
  if (!/^signature=[^&]+&key_id=[0-9]+$/.test(tailText))
    return { ok: false, error: "bad signature order" };
  let signature;
  try {
    signature = Buffer.from(signatureText.replace(/-/g, "+")
      .replace(/_/g, "/"), "base64");
  } catch (e) { return { ok: false, error: "bad signature" }; }
  if (!signature.length) return { ok: false, error: "bad signature" };
  let pem;
  try { pem = await admobSsvPublicKey(keyId); }
  catch (e) { return { ok: false, retry: true,
    error: "verifier keys unavailable" }; }
  if (!pem) return { ok: false, error: "unknown key_id" };
  let valid = false;
  try {
    valid = crypto.verify("sha256", Buffer.from(signedContent, "utf8"),
      pem, signature);
  } catch (e) { valid = false; }
  if (!valid) return { ok: false, error: "signature mismatch" };
  const get = (k) => params.get(k) || "";
  return { ok: true, params: {
    ad_network: get("ad_network"), ad_unit: get("ad_unit"),
    custom_data: get("custom_data"), reward_amount: get("reward_amount"),
    reward_item: get("reward_item"), timestamp: get("timestamp"),
    transaction_id: get("transaction_id"), user_id: get("user_id"),
    key_id: keyId } };
}
function forwardWatchAdsSsv(rawQuery, kind) {
  return new Promise((resolve) => {
    if (!WATCH_ADS_PEER_URL) { resolve(null); return; }
    let u;
    try {
      u = new URL(WATCH_ADS_PEER_URL + "/admob/ssv?" + rawQuery);
    } catch (e) { resolve(null); return; }
    const lib = u.protocol === "http:" ? http : https;
    const req = lib.get(u, { headers: {
        Accept: "application/json",
        "x-watch-ads-forwarded": kind || "session" } }, (res) => {
      const chunks = []; let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > 65536) { req.destroy(); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        let data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch (e) {}
        resolve({ status: res.statusCode, data });
      });
    });
    req.setTimeout(6000, () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
  });
}
async function handleWatchAdsSsv(req, res, rawQuery) {
  const verified = await verifyAdmobSsv(rawQuery);
  if (!verified.ok) {
    sendJsonStatus(res, verified.retry ? 503 : 400,
      { ok: false, error: verified.error });
    return;
  }
  const p = verified.params;
  const unitOk = p.ad_unit === ADMOB_REWARDED_AD_UNIT_ID ||
    p.ad_unit === ADMOB_REWARDED_AD_UNIT_SUFFIX;
  if (!unitOk || Number(p.reward_amount) !== WATCH_ADS_REWARD_GRANITE ||
      p.reward_item !== "GRANITE" || !p.transaction_id ||
      p.transaction_id.length > 200 || !/^[0-9]+$/.test(p.timestamp)) {
    sendJsonStatus(res, 400, { ok: false, error: "reward mismatch" });
    return;
  }
  /* AdMob callback Belmo (canonical) par set hoga. Agar signed
     callback galti se Railway par aa jaye to pehle canonical ko
     bhejo, taaki din ke 5 wala kul hisaab ek hi jagah rahe.
     Canonical wapas bheje tab forwarded header ke saath yahan
     asal session credit hota hai. */
  if (!WATCH_ADS_CANONICAL &&
      req.headers["x-watch-ads-forwarded"] !== "session") {
    const peer = await forwardWatchAdsSsv(rawQuery, "canonical");
    if (peer && peer.status >= 200 && peer.status < 300 && peer.data) {
      sendJson(res, peer.data); return;
    }
    sendJsonStatus(res, 503, { ok: false,
      error: "canonical ad server unavailable" });
    return;
  }
  watchAdsCleanup();
  const wa = watchAdsStore();
  let globalReserved = false;
  if (WATCH_ADS_CANONICAL) {
    /* Apna nonce hamesha 64 hex hai. Usse alag custom_data wala
       signed callback AdMob ka URL-test ho sakta hai: 200 do,
       GRANITE mat do, peer ko bhi mat bhejo. */
    if (!/^[a-f0-9]{64}$/.test(p.custom_data) || !p.user_id) {
      sendJson(res, { ok: true, credited: false, ignored: true,
        amount: 0 });
      return;
    }
    const oldGlobal = wa.globalTransactions[p.transaction_id];
    if (oldGlobal && oldGlobal.state === "credited") {
      sendJson(res, { ok: true, credited: false, duplicate: true,
        amount: 0 });
      return;
    }
    if (oldGlobal && oldGlobal.state === "rejected") {
      sendJson(res, { ok: true, credited: false, ignored: true,
        amount: 0 });
      return;
    }
    const globalDay = watchAdsDayKey(Number(p.timestamp));
    if (watchAdsGlobalUsed(p.user_id, globalDay,
        p.transaction_id) >= WATCH_ADS_DAILY_LIMIT) {
      wa.globalTransactions[p.transaction_id] = { uid: p.user_id,
        day: globalDay, state: "rejected", createdAt: now() };
      saveStore();
      sendJson(res, { ok: true, credited: false, ignored: true,
        amount: 0 });
      return;
    }
    if (!oldGlobal) {
      wa.globalTransactions[p.transaction_id] = { uid: p.user_id,
        day: globalDay, state: "pending", createdAt: now() };
      saveStore();
    }
    globalReserved = true;
  }
  const oldTx = wa.transactions[p.transaction_id];
  if (oldTx) {
    if (globalReserved) watchAdsGlobalMarkCredited(p.transaction_id);
    sendJson(res, { ok: true, credited: false, duplicate: true,
      amount: 0 });
    return;
  }
  const sess = wa.sessions[p.custom_data];
  if (!sess) {
    if (WATCH_ADS_CANONICAL &&
        req.headers["x-watch-ads-forwarded"] !== "session") {
      const peer = await forwardWatchAdsSsv(rawQuery, "session");
      if (peer && peer.status >= 200 && peer.status < 300 && peer.data) {
        if (peer.data.credited || peer.data.duplicate)
          watchAdsGlobalMarkCredited(p.transaction_id);
        else watchAdsGlobalRelease(p.transaction_id);
        sendJson(res, peer.data); return;
      }
      /* Peer band hai: global reservation pending rakho aur 503
         do, Google retry karega. 200 de diya to reward kho jayega. */
      sendJsonStatus(res, 503, { ok: false,
        error: "ad session server unavailable" });
      return;
    }
    if (globalReserved) watchAdsGlobalRelease(p.transaction_id);
    sendJson(res, { ok: true, credited: false, ignored: true,
      amount: 0 });
    return;
  }
  if (sess.state === "credited") {
    if (globalReserved) watchAdsGlobalMarkCredited(p.transaction_id);
    sendJson(res, { ok: true, credited: false, duplicate: true,
      amount: 0 });
    return;
  }
  const ts = Number(p.timestamp);
  if (sess.uid !== p.user_id || sess.state !== "pending" ||
      sess.expiresAt <= now() || banInfo(sess.uid) ||
      !playerExists(sess.uid) || ts < sess.createdAt - 5 * 60 * 1000 ||
      ts > sess.expiresAt + 60 * 60 * 1000) {
    if (globalReserved) watchAdsGlobalRelease(p.transaction_id);
    sendJson(res, { ok: true, credited: false, ignored: true,
      amount: 0 });
    return;
  }
  const counts = watchAdsCounts(sess.uid, sess.day);
  if (counts.used >= WATCH_ADS_DAILY_LIMIT) {
    sess.state = "rejected";
    sess.rejectedAt = now();
    if (globalReserved) watchAdsGlobalRelease(p.transaction_id);
    saveStore();
    sendJson(res, { ok: true, credited: false, ignored: true,
      amount: 0 });
    return;
  }
  /* Pehle session + transaction band karo, phir balance badhao.
     Node ek hi thread par hai, isliye Google retry/dobara
     callback beech me ghus kar dusra credit nahi kar sakta. */
  sess.state = "credited";
  sess.creditedAt = now();
  sess.transactionId = p.transaction_id;
  sess.adNetwork = String(p.ad_network || "").slice(0, 80);
  wa.transactions[p.transaction_id] = { uid: sess.uid,
    sessionId: sess.id, day: sess.day, creditedAt: sess.creditedAt,
    amount: WATCH_ADS_REWARD_GRANITE };
  const dayRec = watchAdsDayRecord(sess.uid, sess.day);
  dayRec.credited++;
  dayRec.lastCreditedAt = sess.creditedAt;
  const rec = watchAdsRecord(sess.uid);
  rec.totalCredited = (Number(rec.totalCredited) || 0) + 1;
  rec.totalGranite = (Number(rec.totalGranite) || 0) +
    WATCH_ADS_REWARD_GRANITE;
  const adj = adjustBalance(sess.uid, "granite",
    WATCH_ADS_REWARD_GRANITE, null);
  recordHistoryUid(sess.uid, "watch_ads",
    "GRANITE +" + WATCH_ADS_REWARD_GRANITE + " (rewarded ad)");
  saveStore();
  if (globalReserved) watchAdsGlobalMarkCredited(p.transaction_id);
  watchAdsPush(sess.uid, adj);
  adminLog("info", "watch ads credit uid " + sess.uid +
    " granite +" + WATCH_ADS_REWARD_GRANITE);
  sendJson(res, { ok: true, credited: true,
    amount: WATCH_ADS_REWARD_GRANITE });
}

function itemView(it) {
  return { id: it.id, type: it.type, name: it.name,
    modelUrl: it.modelUrl || "", iconUrl: it.iconUrl || "",
    price: it.price, currency: it.currency, rarity: it.rarity,
    section: it.section || "", active: it.active !== false,
    createdAt: it.createdAt, updatedAt: it.updatedAt };
}
function cleanHttpUrl(v) {
  v = String(v || "").trim().slice(0, 500);
  if (!v) return "";
  return /^https?:\/\/[^\s]+$/i.test(v) ? v : null;
}
/* small JSON body reader for the v2.5 endpoints */
function readJsonBody(req, res, cap, cb) {
  let body = "", tooBig = false;
  req.on("data", (c) => { body += c;
    if (body.length > cap) { tooBig = true; req.destroy(); } });
  req.on("end", () => {
    if (tooBig) return;
    let d = null;
    try { d = JSON.parse(body || "{}"); } catch (e) { d = null; }
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      sendJsonStatus(res, 400, { ok: false, error: "bad json" });
      return;
    }
    cb(d);
  });
  req.on("error", () => {});
}
function adminGate(req, res) {
  if (!process.env.ADMIN_TOKEN) {
    sendJsonStatus(res, 503, { ok: false,
      error: "ADMIN_TOKEN not configured on server",
      message: "ADMIN_TOKEN not configured on server" });
    return false;
  }
  if (!adminTokenOk(req)) {
    sendJsonStatus(res, 401, { ok: false,
      error: "bad admin token", message: "bad admin token" });
    return false;
  }
  return true;
}
/* Admin READ gate (stats/players/player/logs/failures/crashes/
   match): ADMIN_TOKEN required. 1 Jan 2027 raat saboot: Belmo
   par token set nahi tha aur /admin/crashes + /admin/match
   bina token khule the (player UID/naam public). Ab token
   unset = 503 band; local dev ke liye ALLOW_OPEN_ADMIN_READ=1
   khud set karna padega, default kabhi khula nahi. */
function adminReadGate(req, res) {
  if (!process.env.ADMIN_TOKEN) {
    if (process.env.ALLOW_OPEN_ADMIN_READ === "1") return true;
    sendJsonStatus(res, 503, { ok: false,
      error: "ADMIN_TOKEN not configured on server",
      message: "ADMIN_TOKEN not configured on server" });
    return false;
  }
  if (adminTokenOk(req)) return true;
  sendJsonStatus(res, 401, { ok: false,
    error: "bad admin token", message: "bad admin token" });
  return false;
}

/* ---------- in-game content update (owner order 29 Dec 2026) ----------
   PUBG-style small update: game boot par manifest check karta hai,
   naya content pack (.pck) download karke load_resource_pack se
   lagata hai — poora APK dobara nahi. Contract:
   - GET /content-update?have=<installedVersion> (public) ->
     {ok, update_available, version, notes, size, sha256,
      mandatory, url, published_at}. have >= version ho to
     update_available:false.
   - GET /content-update/pack?v=<version> (public) -> .pck bytes,
     Content-Length + ETag(sha256); galat/purana v -> 404.
   - GET /admin/content-update (token) -> current manifest.
   - POST /admin/content-update?version=N&notes=...&mandatory=1
     (token) raw .pck body (streaming, max 512 MB) YA JSON
     {version, notes, mandatory, pack_base64} (chhote pack).
     version purane se bada hona chahiye (422 warna). Server
     sha256 khud ginata hai, file DATA_FILE ke bagal persistent
     volume par content-pack-vN.pck, pichla pack rollback ke
     liye rakha jata hai (sirf last 2).
   - DELETE /admin/content-update (token) -> update band
     (unpublish); game ko update nahi dikhega. File rehti hai.
   Metadata store.contentUpdate me persist hota hai. */
const CONTENT_PACK_MAX = 512 * 1024 * 1024;
function contentPackDir() {
  return process.env.CONTENT_PACK_DIR || path.dirname(DATA_FILE);
}
function contentPackFile(v) {
  return path.join(contentPackDir(), "content-pack-v" + v + ".pck");
}
function contentUpdateMeta() {
  const m = store.contentUpdate;
  if (!m || typeof m !== "object" || !m.version) return null;
  return m;
}
function contentUpdateView(have) {
  const m = contentUpdateMeta();
  if (!m) return { ok: true, update_available: false, version: 0,
    notes: "", size: 0, sha256: "", mandatory: false, url: null,
    published_at: null };
  const avail = !(Number(have) >= Number(m.version));
  return { ok: true, update_available: avail,
    version: Number(m.version), notes: String(m.notes || ""),
    size: Number(m.size || 0), sha256: String(m.sha256 || ""),
    mandatory: !!m.mandatory,
    url: "/content-update/pack?v=" + Number(m.version),
    published_at: m.published_at || null };
}
function publishContentPack(version, notes, mandatory, tmpFile, size, sha) {
  const dest = contentPackFile(version);
  fs.mkdirSync(contentPackDir(), { recursive: true });
  fs.renameSync(tmpFile, dest);
  const prev = contentUpdateMeta();
  store.contentUpdate = { version, notes: String(notes || "").slice(0, 500),
    mandatory: !!mandatory, size, sha256: sha,
    published_at: now() };
  saveStore();
  /* sirf current + pichla pack rakho (rollback), baaki saaf */
  try {
    for (const f of fs.readdirSync(contentPackDir())) {
      const mm = /^content-pack-v(\d+)\.pck$/.exec(f);
      if (mm && Number(mm[1]) !== version &&
          (!prev || Number(mm[1]) !== Number(prev.version)))
        fs.unlinkSync(path.join(contentPackDir(), f));
    }
  } catch (e) { /* cleanup best-effort */ }
  adminLog("info", "content update v" + version + " published (" +
    size + " bytes)");
  return contentUpdateView(0);
}
function handleContentPackUpload(req, res, query) {
  const ctype = String(req.headers["content-type"] || "");
  if (ctype.indexOf("application/json") >= 0) {
    readJsonBody(req, res, 96 * 1024 * 1024, (d) => {
      const version = parseInt(d.version, 10);
      const cur = contentUpdateMeta();
      if (!Number.isFinite(version) || version <= 0 ||
          (cur && version <= Number(cur.version))) {
        sendJsonStatus(res, 422, { ok: false,
          error: "version must be bigger than current" });
        return;
      }
      let buf = null;
      try { buf = Buffer.from(String(d.pack_base64 || ""), "base64"); }
      catch (e) { buf = null; }
      if (!buf || buf.length < 16 ||
          buf.toString("latin1", 0, 4) !== "GDPC") {
        sendJsonStatus(res, 422, { ok: false,
          error: "not a Godot .pck pack" });
        return;
      }
      const tmp = contentPackFile(version) + ".tmp";
      fs.mkdirSync(contentPackDir(), { recursive: true });
      fs.writeFileSync(tmp, buf);
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      sendJson(res, publishContentPack(version, d.notes,
        d.mandatory, tmp, buf.length, sha));
    });
    return;
  }
  /* raw streaming upload (bade map pack ke liye) */
  const version = parseInt(query.get("version"), 10);
  const cur = contentUpdateMeta();
  if (!Number.isFinite(version) || version <= 0 ||
      (cur && version <= Number(cur.version))) {
    sendJsonStatus(res, 422, { ok: false,
      error: "version must be bigger than current" });
    req.resume();
    return;
  }
  fs.mkdirSync(contentPackDir(), { recursive: true });
  const tmp = contentPackFile(version) + ".tmp";
  const out = fs.createWriteStream(tmp);
  const hash = crypto.createHash("sha256");
  let size = 0, head = Buffer.alloc(0), bad = false;
  req.on("data", (c) => {
    size += c.length;
    if (size > CONTENT_PACK_MAX) { bad = true; req.destroy(); return; }
    if (head.length < 4) head = Buffer.concat([head, c]).slice(0, 4);
    hash.update(c);
    out.write(c);
  });
  req.on("end", () => {
    out.end(() => {
      if (bad || size < 16 || head.toString("latin1") !== "GDPC") {
        try { fs.unlinkSync(tmp); } catch (e) {}
        sendJsonStatus(res, bad ? 413 : 422, { ok: false,
          error: bad ? "pack too large" : "not a Godot .pck pack" });
        return;
      }
      sendJson(res, publishContentPack(version,
        query.get("notes") || "",
        query.get("mandatory") === "1", tmp, size,
        hash.digest("hex")));
    });
  });
  req.on("error", () => {
    out.destroy();
    try { fs.unlinkSync(tmp); } catch (e) {}
  });
}
function serveContentPack(req, res, query) {
  const m = contentUpdateMeta();
  const v = parseInt(query.get("v"), 10);
  if (!m || v !== Number(m.version) ||
      !fs.existsSync(contentPackFile(v))) {
    sendJsonStatus(res, 404, { ok: false,
      error: "no such content pack" });
    return;
  }
  const file = contentPackFile(v);
  const st = fs.statSync(file);
  const headers = { "Content-Type": "application/octet-stream",
    "Content-Length": st.size, "ETag": '"' + m.sha256 + '"',
    "Cache-Control": "public, max-age=31536000, immutable" };
  if (String(req.headers["if-none-match"] || "") ===
      '"' + m.sha256 + '"') {
    res.writeHead(304, headers); res.end(); return;
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") { res.end(); return; }
  fs.createReadStream(file).pipe(res);
}

/* ---------- billboard photo (admin upload, game fetch) ----------
   One photo shown on in-game billboards. Zero dependencies, so
   no server-side resize/compress: the admin app should compress
   (e.g. max ~1024px wide JPEG) before upload; hard cap 2 MB.
   Contract:
   - POST /admin/billboard (x-admin-token / Bearer ADMIN_TOKEN)
     EITHER JSON {image_base64, content_type:"image/jpeg"|"image/png"}
     (content_type optional; data: URI prefix tolerated)
     OR multipart/form-data with file field "photo" (also accepts
     "image"/"file"), OR raw image/jpeg|image/png body.
     JPG/PNG only, checked by magic bytes AND declared type
     (mismatch -> 422, other types -> 422, >2 MB -> 413).
     -> 200 {ok, has_photo:true, updated_at, url, size, type}
   - GET /admin/billboard (token) -> same info object.
   - DELETE /admin/billboard (token) -> photo removed, game
     falls back to its default; updated_at still bumps.
   - GET /billboard-info (public) -> {ok, has_photo, updated_at,
     url, size, type, max_bytes}. url is relative
     "/billboard-image?v=<updated_at>" (null when no photo);
     updated_at is epoch ms and strictly increases on EVERY
     upload and remove, so the game can cache by updated_at and
     refetch only when it changes.
   - GET /billboard-image (aliases /billboard.jpg, /billboard.png;
     public) -> photo bytes, correct Content-Type, ETag (sha256),
     Last-Modified. With ?v=<current updated_at>: Cache-Control
     immutable 1y (safe cache-busting). Without/stale v:
     max-age=60 + must-revalidate, If-None-Match -> 304.
     No photo -> 404 JSON {ok:false, has_photo:false,...}.
   Storage: file billboard.jpg|billboard.png next to DATA_FILE
   (same persistent volume; BILLBOARD_DIR env overrides the dir),
   metadata {updated_at,size,type,ext,etag} in store.billboard.
   Both survive restart; writes are tmp-file + rename. */
const BILLBOARD_MAX_BYTES = 2 * 1024 * 1024;
const BILLBOARD_BODY_CAP = 4 * 1024 * 1024; /* base64 inflates ~4/3 */
function billboardDir() {
  return process.env.BILLBOARD_DIR || path.dirname(DATA_FILE);
}
function billboardFile(ext) {
  return path.join(billboardDir(), "billboard." + ext);
}
function sniffImageType(buf) {
  if (!buf || buf.length < 8) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e &&
      buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a &&
      buf[6] === 0x1a && buf[7] === 0x0a)
    return "image/png";
  return null;
}
function normImageType(v) {
  v = String(v || "").toLowerCase().split(";")[0].trim();
  if (v === "image/jpg") v = "image/jpeg";
  return v || null;
}
function billboardMeta() {
  const m = store.billboard;
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  return m;
}
/* strictly increasing even for two changes in the same ms, so
   the game's updated_at cache check can never miss a change */
function billboardNextTs() {
  const prev = billboardMeta();
  const prevTs = prev && Number.isFinite(prev.updated_at)
    ? prev.updated_at : 0;
  return Math.max(now(), prevTs + 1);
}
function billboardState() {
  const meta = billboardMeta();
  if (meta && (meta.type === "image/jpeg" ||
      meta.type === "image/png")) {
    const ext = meta.type === "image/png" ? "png" : "jpg";
    try {
      const st = fs.statSync(billboardFile(ext));
      if (st.isFile() && st.size > 0)
        return { has_photo: true,
          updated_at: Number.isFinite(meta.updated_at)
            ? meta.updated_at : Math.round(st.mtimeMs),
          size: st.size, type: meta.type, ext,
          etag: meta.etag || null };
    } catch (e) { /* file gone: report no photo, keep updated_at */ }
    return { has_photo: false,
      updated_at: Number.isFinite(meta.updated_at)
        ? meta.updated_at : null,
      size: 0, type: null, ext: null, etag: null };
  }
  if (!meta) {
    /* store wiped but photo file survived on the volume:
       rebuild metadata from the file so it keeps serving */
    for (const [ext, type] of [["jpg", "image/jpeg"],
        ["png", "image/png"]]) {
      try {
        const buf = fs.readFileSync(billboardFile(ext));
        if (buf.length && sniffImageType(buf) === type) {
          const st = fs.statSync(billboardFile(ext));
          const rebuilt = { updated_at: Math.round(st.mtimeMs),
            size: buf.length, type, ext,
            etag: crypto.createHash("sha256").update(buf)
              .digest("hex") };
          store.billboard = rebuilt;
          saveStore();
          return Object.assign({ has_photo: true }, rebuilt);
        }
      } catch (e) { /* no such file */ }
    }
  }
  return { has_photo: false,
    updated_at: meta && Number.isFinite(meta.updated_at)
      ? meta.updated_at : null,
    size: 0, type: null, ext: null, etag: null };
}
function billboardInfo() {
  const s = billboardState();
  return { ok: true, version: VERSION, serverTime: now(),
    has_photo: s.has_photo, updated_at: s.updated_at,
    url: s.has_photo
      ? "/billboard-image?v=" + s.updated_at : null,
    size: s.size, type: s.type, max_bytes: BILLBOARD_MAX_BYTES };
}
function saveBillboard(buf, type) {
  const ext = type === "image/png" ? "png" : "jpg";
  fs.mkdirSync(billboardDir(), { recursive: true });
  const tmp = billboardFile(ext) + ".tmp-" + process.pid + "-" +
    crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, billboardFile(ext));
  const other = ext === "png" ? "jpg" : "png";
  try { fs.unlinkSync(billboardFile(other)); } catch (e) {}
  store.billboard = { updated_at: billboardNextTs(),
    size: buf.length, type, ext,
    etag: crypto.createHash("sha256").update(buf).digest("hex") };
  flushStore(); /* metadata durable before we answer */
  audit("billboard_upload", type + " " + buf.length + " bytes");
  return billboardInfo();
}
function deleteBillboard() {
  for (const ext of ["jpg", "png"]) {
    try { fs.unlinkSync(billboardFile(ext)); } catch (e) {}
  }
  /* keep a tombstone with a bumped updated_at so games holding
     the old photo learn it was removed and drop to default */
  store.billboard = { updated_at: billboardNextTs(), size: 0,
    type: null, ext: null, etag: null };
  flushStore();
  audit("billboard_delete", "");
  return billboardInfo();
}
/* raw body reader that drains (not destroys) on oversize so the
   client reliably receives the 413 instead of a reset socket */
function readRawBody(req, cap, cb) {
  const chunks = [];
  let total = 0, tooBig = false, done = false;
  req.on("data", (c) => {
    total += c.length;
    if (total > cap) { tooBig = true; chunks.length = 0; }
    else if (!tooBig) chunks.push(c);
  });
  req.on("end", () => {
    if (done) return; done = true;
    cb(tooBig, tooBig ? null : Buffer.concat(chunks));
  });
  req.on("error", () => {
    if (done) return; done = true;
    cb(true, null);
  });
}
/* minimal binary-safe multipart parser: returns the photo file
   part {data, declaredType} or null. Field name "photo"
   preferred, then "image"/"file", then any part with a filename
   or an image content type. */
function parseMultipartPhoto(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i
    .exec(String(contentType || ""));
  if (!m) return null;
  const delim = Buffer.from("--" + (m[1] || m[2]).trim());
  const parts = [];
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    const start = pos + delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break;
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    let part = buf.slice(start, next);
    if (part[0] === 0x0d && part[1] === 0x0a) part = part.slice(2);
    if (part.length >= 2 &&
        part[part.length - 2] === 0x0d &&
        part[part.length - 1] === 0x0a)
      part = part.slice(0, part.length - 2);
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd !== -1) {
      const head = part.slice(0, headEnd).toString("utf8");
      const data = part.slice(headEnd + 4);
      const nameM = /name="([^"]*)"/i.exec(head);
      const fileM = /filename="([^"]*)"/i.exec(head);
      const typeM = /content-type:\s*([^\r\n]+)/i.exec(head);
      parts.push({ name: nameM ? nameM[1] : "",
        filename: fileM ? fileM[1] : null,
        declaredType: normImageType(typeM ? typeM[1] : null),
        data });
    }
    pos = next;
  }
  const rank = (p) => p.name === "photo" ? 0
    : (p.name === "image" || p.name === "file" ||
       p.name === "billboard") ? 1
    : (p.filename || (p.declaredType &&
       p.declaredType.indexOf("image/") === 0)) ? 2 : 3;
  const candidates = parts.filter((p) => p.data.length && rank(p) < 3)
    .sort((a, b) => rank(a) - rank(b));
  return candidates.length ? candidates[0] : null;
}
function handleBillboardUpload(req, res) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  readRawBody(req, BILLBOARD_BODY_CAP, (tooBig, body) => {
    if (tooBig || !body) {
      sendJsonStatus(res, 413, { ok: false,
        error: "photo too large (max 2 MB)",
        max_bytes: BILLBOARD_MAX_BYTES });
      return;
    }
    let data = null, declared = null;
    if (ct.indexOf("multipart/form-data") === 0) {
      const part = parseMultipartPhoto(body, ct);
      if (!part) {
        sendJsonStatus(res, 422, { ok: false, error:
          "multipart photo file required (field name: photo)" });
        return;
      }
      data = part.data;
      declared = part.declaredType ===
        "application/octet-stream" ? null : part.declaredType;
    } else if (ct.indexOf("application/json") === 0 ||
        body[0] === 0x7b /* { */) {
      let d = null;
      try { d = JSON.parse(body.toString("utf8")); } catch (e) {}
      if (!d || typeof d !== "object" || Array.isArray(d)) {
        sendJsonStatus(res, 422, { ok: false, error:
          "JSON {image_base64, content_type} required" });
        return;
      }
      let b64 = d.image_base64 || d.image || d.data || d.base64;
      declared = normImageType(d.content_type || d.contentType ||
        d.type);
      if (typeof b64 !== "string" || !b64.trim()) {
        sendJsonStatus(res, 422, { ok: false, error:
          "image_base64 required" });
        return;
      }
      b64 = b64.trim();
      const uri = /^data:([^;,]+);base64,/i.exec(b64);
      if (uri) {
        if (!declared) declared = normImageType(uri[1]);
        b64 = b64.slice(uri[0].length);
      }
      b64 = b64.replace(/\s+/g, "");
      if (b64.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
        sendJsonStatus(res, 422, { ok: false,
          error: "image_base64 is not valid base64" });
        return;
      }
      data = Buffer.from(b64, "base64");
    } else if (ct.indexOf("image/") === 0 ||
        ct.indexOf("application/octet-stream") === 0) {
      data = body;
      declared = ct.indexOf("application/octet-stream") === 0
        ? null : normImageType(ct);
    } else {
      sendJsonStatus(res, 422, { ok: false, error:
        "send JSON {image_base64, content_type} or " +
        "multipart/form-data photo file" });
      return;
    }
    if (!data || !data.length) {
      sendJsonStatus(res, 422, { ok: false,
        error: "empty photo" });
      return;
    }
    if (data.length > BILLBOARD_MAX_BYTES) {
      sendJsonStatus(res, 413, { ok: false,
        error: "photo too large (max 2 MB)",
        max_bytes: BILLBOARD_MAX_BYTES, size: data.length });
      return;
    }
    const sniffed = sniffImageType(data);
    if (!sniffed) {
      sendJsonStatus(res, 422, { ok: false,
        error: "only JPG or PNG photo allowed" });
      return;
    }
    if (declared && declared !== "image/jpeg" &&
        declared !== "image/png") {
      sendJsonStatus(res, 422, { ok: false,
        error: "only JPG or PNG photo allowed" });
      return;
    }
    if (declared && declared !== sniffed) {
      sendJsonStatus(res, 422, { ok: false, error:
        "content_type " + declared +
        " does not match photo bytes (" + sniffed + ")" });
      return;
    }
    try {
      sendJson(res, saveBillboard(data, sniffed));
    } catch (e) {
      noteFailure("error", "billboard save failed: " + e.message);
      sendJsonStatus(res, 500, { ok: false,
        error: "could not save photo on server" });
    }
  });
}
function serveBillboardImage(req, res, query) {
  const s = billboardState();
  if (!s.has_photo) {
    res.setHeader("Cache-Control", "no-cache");
    sendJsonStatus(res, 404, { ok: false, has_photo: false,
      updated_at: s.updated_at, error: "no billboard photo" });
    return;
  }
  let buf = null;
  try { buf = fs.readFileSync(billboardFile(s.ext)); }
  catch (e) { buf = null; }
  if (!buf || !buf.length) {
    res.setHeader("Cache-Control", "no-cache");
    sendJsonStatus(res, 404, { ok: false, has_photo: false,
      updated_at: s.updated_at, error: "no billboard photo" });
    return;
  }
  const etag = "\"" + crypto.createHash("sha256").update(buf)
    .digest("hex") + "\"";
  const v = query.get("v");
  const cacheControl = (v !== null &&
      String(s.updated_at) === String(v))
    ? "public, max-age=31536000, immutable"
    : "public, max-age=60, must-revalidate";
  const headers = { "Content-Type": s.type, ETag: etag,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline; filename=\"billboard." +
      s.ext + "\"" };
  if (s.updated_at)
    headers["Last-Modified"] =
      new Date(s.updated_at).toUTCString();
  const inm = String(req.headers["if-none-match"] || "");
  if (inm && (inm === "*" || inm.split(",")
      .map((x) => x.trim().replace(/^W\//, "")).includes(etag))) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const ims = Date.parse(String(
    req.headers["if-modified-since"] || ""));
  if (!inm && s.updated_at && Number.isFinite(ims) &&
      Math.floor(s.updated_at / 1000) <= Math.floor(ims / 1000)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers["Content-Length"] = buf.length;
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : buf);
}
/* ---------- lobby music (admin upload, game fetch) ----------
   One owner music track replacing the game's default lobby
   music, plus its playback volume. Mirrors the billboard
   pattern above. Contract:
   - POST /admin/lobby-music (x-admin-token / Bearer ADMIN_TOKEN;
     no/wrong token -> 401, ADMIN_TOKEN unset -> 503)
     EITHER JSON {audio_base64, content_type, volume}
     (content_type optional, data: URI prefix tolerated;
     aliases audio/data/base64 for the payload)
     OR multipart/form-data with file field "music" (also
     accepts "audio"/"file") plus optional text field "volume",
     OR raw audio body (volume via ?volume= query).
     MP3/OGG/WAV only, checked by magic bytes AND declared type
     (canonical types audio/mpeg, audio/ogg, audio/wav; common
     aliases like audio/mp3 / audio/x-wav normalised; mismatch
     or other type -> 422, invalid base64 -> 422, >10 MB -> 413).
     volume is a number 0-100 (numeric string accepted, stored
     rounded to an integer; out of range / not a number -> 422).
     Volume omitted on upload keeps the previously stored volume
     (default 30 before anything was ever set). JSON {volume}
     with NO audio updates the volume only (works with or
     without a custom track, so the slider needs no re-upload).
     -> 200 info object (same shape as GET /lobby-music-info).
   - GET /admin/lobby-music (token) -> same info object.
   - DELETE /admin/lobby-music (token) -> track removed, game
     falls back to its default music, volume resets to the
     default 30; updated_at still bumps. Idempotent.
   - GET /lobby-music-info (public) -> {ok, has_music,
     updated_at, url, volume, size, type, max_bytes}. url is
     relative "/lobby-music-file?v=<updated_at>" (null when no
     custom track); volume is always present (the stored volume,
     default 30) so the game can apply it to the default track
     too; updated_at is epoch ms (null before the first change)
     and strictly increases on EVERY upload, volume change and
     remove, so the game can cache by updated_at.
   - GET /lobby-music-file (public, HEAD too) -> track bytes,
     correct Content-Type, ETag (sha256), Last-Modified. With
     ?v=<current updated_at>: Cache-Control immutable 1y. Without
     or stale v: max-age=60 + must-revalidate, If-None-Match ->
     304. No custom track -> 404 JSON {ok:false, has_music:false,
     updated_at, error}.
   Storage: file lobby-music.mp3|.ogg|.wav next to DATA_FILE
   (same persistent volume; LOBBY_MUSIC_DIR env overrides the
   dir), metadata {updated_at,size,type,ext,etag,volume} in
   store.lobbyMusic. Both survive restart; tmp-file + rename. */
const LOBBY_MUSIC_MAX_BYTES = 10 * 1024 * 1024;
const LOBBY_MUSIC_BODY_CAP = 16 * 1024 * 1024; /* base64 ~4/3 */
const LOBBY_MUSIC_DEFAULT_VOLUME = 30;
const LOBBY_MUSIC_EXT = { "audio/mpeg": "mp3",
  "audio/ogg": "ogg", "audio/wav": "wav" };
function lobbyMusicDir() {
  return process.env.LOBBY_MUSIC_DIR || path.dirname(DATA_FILE);
}
function lobbyMusicFile(ext) {
  return path.join(lobbyMusicDir(), "lobby-music." + ext);
}
function sniffAudioType(buf) {
  if (!buf || buf.length < 3) return null;
  if (buf.length >= 12 &&
      buf.toString("latin1", 0, 4) === "RIFF" &&
      buf.toString("latin1", 8, 12) === "WAVE")
    return "audio/wav";
  if (buf.length >= 4 &&
      buf.toString("latin1", 0, 4) === "OggS")
    return "audio/ogg";
  /* MP3: ID3v2 tag (synchsafe size bytes) or an MPEG audio
     frame header (sync + non-reserved version/layer, sane
     bitrate/sample-rate indexes) */
  if (buf.length >= 10 &&
      buf.toString("latin1", 0, 3) === "ID3" &&
      buf[3] !== 0xff && buf[4] !== 0xff &&
      !(buf[6] & 0x80) && !(buf[7] & 0x80) &&
      !(buf[8] & 0x80) && !(buf[9] & 0x80))
    return "audio/mpeg";
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 &&
      ((buf[1] >> 3) & 0x03) !== 0x01 &&
      ((buf[1] >> 1) & 0x03) !== 0x00 &&
      ((buf[2] >> 4) & 0x0f) !== 0x0f &&
      ((buf[2] >> 2) & 0x03) !== 0x03)
    return "audio/mpeg";
  return null;
}
function normAudioType(v) {
  v = String(v || "").toLowerCase().split(";")[0].trim();
  if (v === "audio/mp3" || v === "audio/x-mpeg" ||
      v === "audio/mpeg3") v = "audio/mpeg";
  if (v === "application/ogg" || v === "audio/vorbis")
    v = "audio/ogg";
  if (v === "audio/x-wav" || v === "audio/wave" ||
      v === "audio/vnd.wave" || v === "audio/x-wave")
    v = "audio/wav";
  return v || null;
}
/* stored volume, always a clean integer 0-100 */
function lobbyMusicVolume(v) {
  return (typeof v === "number" && Number.isFinite(v))
    ? Math.min(100, Math.max(0, Math.round(v)))
    : LOBBY_MUSIC_DEFAULT_VOLUME;
}
/* client-supplied volume: {present:false} when omitted,
   {present:true,value} when valid, {error:true} otherwise */
function parseLobbyVolume(v) {
  if (v === undefined || v === null || v === "")
    return { present: false };
  const n = typeof v === "number" ? v
    : (typeof v === "string" && v.trim() !== ""
      ? Number(v) : NaN);
  if (!Number.isFinite(n) || n < 0 || n > 100)
    return { error: true };
  return { present: true, value: Math.round(n) };
}
/* Original upload file name (admin app shows it back). Stored
   as a plain basename, capped; null when none/removed. */
function cleanFileName(v) {
  const base = String(v || "").split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f"<>]/g, "").trim().slice(0, 120);
  return base || null;
}
function lobbyMusicMeta() {
  const m = store.lobbyMusic;
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  return m;
}
/* strictly increasing even for two changes in the same ms */
function lobbyMusicNextTs() {
  const prev = lobbyMusicMeta();
  const prevTs = prev && Number.isFinite(prev.updated_at)
    ? prev.updated_at : 0;
  return Math.max(now(), prevTs + 1);
}
function lobbyMusicState() {
  const meta = lobbyMusicMeta();
  if (meta && LOBBY_MUSIC_EXT[meta.type]) {
    const ext = LOBBY_MUSIC_EXT[meta.type];
    try {
      const st = fs.statSync(lobbyMusicFile(ext));
      if (st.isFile() && st.size > 0)
        return { has_music: true,
          updated_at: Number.isFinite(meta.updated_at)
            ? meta.updated_at : Math.round(st.mtimeMs),
          size: st.size, type: meta.type, ext,
          file_name: cleanFileName(meta.file_name) ||
            ("lobby-music." + ext),
          etag: meta.etag || null,
          volume: lobbyMusicVolume(meta.volume) };
    } catch (e) { /* file gone: no music, keep ts + volume */ }
    return { has_music: false,
      updated_at: Number.isFinite(meta.updated_at)
        ? meta.updated_at : null,
      size: 0, type: null, ext: null, etag: null,
      file_name: null,
      volume: lobbyMusicVolume(meta.volume) };
  }
  if (!meta) {
    /* store wiped but music file survived on the volume:
       rebuild metadata from the file so it keeps serving */
    for (const type of Object.keys(LOBBY_MUSIC_EXT)) {
      const ext = LOBBY_MUSIC_EXT[type];
      try {
        const buf = fs.readFileSync(lobbyMusicFile(ext));
        if (buf.length && sniffAudioType(buf) === type) {
          const st = fs.statSync(lobbyMusicFile(ext));
          const rebuilt = { updated_at: Math.round(st.mtimeMs),
            size: buf.length, type, ext,
            file_name: "lobby-music." + ext,
            etag: crypto.createHash("sha256").update(buf)
              .digest("hex"),
            volume: LOBBY_MUSIC_DEFAULT_VOLUME };
          store.lobbyMusic = rebuilt;
          saveStore();
          return Object.assign({ has_music: true }, rebuilt);
        }
      } catch (e) { /* no such file */ }
    }
    return { has_music: false, updated_at: null, size: 0,
      type: null, ext: null, etag: null, file_name: null,
      volume: LOBBY_MUSIC_DEFAULT_VOLUME };
  }
  /* tombstone / volume-only metadata */
  return { has_music: false,
    updated_at: Number.isFinite(meta.updated_at)
      ? meta.updated_at : null,
    size: 0, type: null, ext: null, etag: null,
    file_name: null,
    volume: lobbyMusicVolume(meta.volume) };
}
function lobbyMusicInfo() {
  const s = lobbyMusicState();
  return { ok: true, version: VERSION, serverTime: now(),
    has_music: s.has_music, updated_at: s.updated_at,
    url: s.has_music
      ? "/lobby-music-file?v=" + s.updated_at : null,
    volume: s.volume, size: s.size, type: s.type,
    file_name: s.file_name || null,
    filename: s.file_name || null,
    max_bytes: LOBBY_MUSIC_MAX_BYTES };
}
function saveLobbyMusic(buf, type, volume, fileName) {
  const ext = LOBBY_MUSIC_EXT[type];
  fs.mkdirSync(lobbyMusicDir(), { recursive: true });
  const tmp = lobbyMusicFile(ext) + ".tmp-" + process.pid + "-" +
    crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, lobbyMusicFile(ext));
  for (const other of ["mp3", "ogg", "wav"]) {
    if (other !== ext) {
      try { fs.unlinkSync(lobbyMusicFile(other)); } catch (e) {}
    }
  }
  store.lobbyMusic = { updated_at: lobbyMusicNextTs(),
    size: buf.length, type, ext,
    file_name: cleanFileName(fileName) || ("lobby-music." + ext),
    etag: crypto.createHash("sha256").update(buf).digest("hex"),
    volume: lobbyMusicVolume(volume) };
  flushStore(); /* metadata durable before we answer */
  audit("lobby_music_upload",
    type + " " + buf.length + " bytes vol " + volume);
  return lobbyMusicInfo();
}
function setLobbyMusicVolume(volume) {
  const s = lobbyMusicState();
  store.lobbyMusic = { updated_at: lobbyMusicNextTs(),
    size: s.size, type: s.type, ext: s.ext, etag: s.etag,
    file_name: s.file_name || null,
    volume: lobbyMusicVolume(volume) };
  flushStore();
  audit("lobby_music_volume", "vol " + volume);
  return lobbyMusicInfo();
}
function deleteLobbyMusic() {
  for (const ext of ["mp3", "ogg", "wav"]) {
    try { fs.unlinkSync(lobbyMusicFile(ext)); } catch (e) {}
  }
  /* tombstone with a bumped updated_at + default volume, so
     games holding the old track drop back to default music */
  store.lobbyMusic = { updated_at: lobbyMusicNextTs(), size: 0,
    type: null, ext: null, etag: null, file_name: null,
    volume: LOBBY_MUSIC_DEFAULT_VOLUME };
  flushStore();
  audit("lobby_music_delete", "");
  return lobbyMusicInfo();
}
/* minimal binary-safe multipart parser (billboard pattern):
   returns {part, volumeRaw}; part is the music file part
   {data, declaredType} or null, volumeRaw the "volume" text
   field or undefined. Field name "music" preferred, then
   "audio"/"file", then any part with a filename or an
   audio content type. */
function parseMultipartMusic(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i
    .exec(String(contentType || ""));
  if (!m) return null;
  const delim = Buffer.from("--" + (m[1] || m[2]).trim());
  const parts = [];
  let pos = buf.indexOf(delim);
  while (pos !== -1) {
    const start = pos + delim.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break;
    const next = buf.indexOf(delim, start);
    if (next === -1) break;
    let part = buf.slice(start, next);
    if (part[0] === 0x0d && part[1] === 0x0a) part = part.slice(2);
    if (part.length >= 2 &&
        part[part.length - 2] === 0x0d &&
        part[part.length - 1] === 0x0a)
      part = part.slice(0, part.length - 2);
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd !== -1) {
      const head = part.slice(0, headEnd).toString("utf8");
      const data = part.slice(headEnd + 4);
      const nameM = /name="([^"]*)"/i.exec(head);
      const fileM = /filename="([^"]*)"/i.exec(head);
      const typeM = /content-type:\s*([^\r\n]+)/i.exec(head);
      parts.push({ name: nameM ? nameM[1] : "",
        filename: fileM ? fileM[1] : null,
        declaredType: normAudioType(typeM ? typeM[1] : null),
        data });
    }
    pos = next;
  }
  const volPart = parts.find((p) => p.name === "volume");
  const rank = (p) => p.name === "music" ? 0
    : (p.name === "audio" || p.name === "file" ||
       p.name === "lobby-music" || p.name === "lobbymusic") ? 1
    : (p.filename || (p.declaredType &&
       p.declaredType.indexOf("audio/") === 0)) ? 2 : 3;
  const candidates = parts.filter((p) => p.data.length && rank(p) < 3)
    .sort((a, b) => rank(a) - rank(b));
  const namePart = parts.find((x) =>
    x.name === "file_name" || x.name === "filename" ||
    x.name === "name");
  return { part: candidates.length ? candidates[0] : null,
    fileName: (candidates.length && candidates[0].filename) ||
      (namePart ? namePart.data.toString("utf8").trim() : null),
    volumeRaw: volPart
      ? volPart.data.toString("utf8").trim() : undefined };
}
function handleLobbyMusicUpload(req, res, query) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  readRawBody(req, LOBBY_MUSIC_BODY_CAP, (tooBig, body) => {
    if (tooBig || !body) {
      sendJsonStatus(res, 413, { ok: false,
        error: "music too large (max 10 MB)",
        max_bytes: LOBBY_MUSIC_MAX_BYTES });
      return;
    }
    let data = null, declared = null, volumeRaw = undefined;
    let fileName = null;
    let missingMsg = "audio_base64 required";
    if (ct.indexOf("multipart/form-data") === 0) {
      const parsed = parseMultipartMusic(body, ct);
      if (!parsed) {
        sendJsonStatus(res, 422, { ok: false, error:
          "multipart music file required (field name: music)" });
        return;
      }
      volumeRaw = parsed.volumeRaw;
      fileName = parsed.fileName || null;
      missingMsg = "multipart music file required " +
        "(field name: music)";
      if (parsed.part) {
        data = parsed.part.data;
        declared = parsed.part.declaredType ===
          "application/octet-stream"
          ? null : parsed.part.declaredType;
      }
    } else if (ct.indexOf("application/json") === 0 ||
        body[0] === 0x7b /* { */) {
      let d = null;
      try { d = JSON.parse(body.toString("utf8")); } catch (e) {}
      if (!d || typeof d !== "object" || Array.isArray(d)) {
        sendJsonStatus(res, 422, { ok: false, error:
          "JSON {audio_base64, content_type, volume} required" });
        return;
      }
      volumeRaw = d.volume;
      fileName = d.file_name || d.filename || d.name ||
        d.original_name || null;
      declared = normAudioType(d.content_type || d.contentType ||
        d.type);
      const b64raw = d.audio_base64 || d.audio || d.data ||
        d.base64;
      if (b64raw !== undefined && b64raw !== null &&
          b64raw !== "") {
        if (typeof b64raw !== "string" || !b64raw.trim()) {
          sendJsonStatus(res, 422, { ok: false,
            error: "audio_base64 required" });
          return;
        }
        let b64 = b64raw.trim();
        const uri = /^data:([^;,]+);base64,/i.exec(b64);
        if (uri) {
          if (!declared) declared = normAudioType(uri[1]);
          b64 = b64.slice(uri[0].length);
        }
        b64 = b64.replace(/\s+/g, "");
        if (b64.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
          sendJsonStatus(res, 422, { ok: false,
            error: "audio_base64 is not valid base64" });
          return;
        }
        data = Buffer.from(b64, "base64");
      }
    } else if (ct.indexOf("audio/") === 0 ||
        ct.indexOf("application/octet-stream") === 0 ||
        ct.indexOf("application/ogg") === 0) {
      data = body;
      declared = ct.indexOf("application/octet-stream") === 0
        ? null : normAudioType(ct);
    } else {
      sendJsonStatus(res, 422, { ok: false, error:
        "send JSON {audio_base64, content_type, volume} or " +
        "multipart/form-data music file" });
      return;
    }
    if (volumeRaw === undefined && query &&
        query.get("volume") !== null)
      volumeRaw = query.get("volume");
    if (!fileName && query)
      fileName = query.get("file_name") ||
        query.get("filename") || null;
    const vol = parseLobbyVolume(volumeRaw);
    if (vol.error) {
      sendJsonStatus(res, 422, { ok: false,
        error: "volume must be a number 0-100" });
      return;
    }
    if (!data || !data.length) {
      /* volume-only update: no track sent, just the slider */
      if (vol.present && !data) {
        try {
          sendJson(res, setLobbyMusicVolume(vol.value));
        } catch (e) {
          noteFailure("error",
            "lobby music volume failed: " + e.message);
          sendJsonStatus(res, 500, { ok: false,
            error: "could not save volume on server" });
        }
        return;
      }
      sendJsonStatus(res, 422, { ok: false,
        error: data ? "empty music" : missingMsg });
      return;
    }
    if (data.length > LOBBY_MUSIC_MAX_BYTES) {
      sendJsonStatus(res, 413, { ok: false,
        error: "music too large (max 10 MB)",
        max_bytes: LOBBY_MUSIC_MAX_BYTES, size: data.length });
      return;
    }
    const sniffed = sniffAudioType(data);
    if (!sniffed) {
      sendJsonStatus(res, 422, { ok: false,
        error: "only MP3, OGG or WAV music allowed" });
      return;
    }
    if (declared && !LOBBY_MUSIC_EXT[declared]) {
      sendJsonStatus(res, 422, { ok: false,
        error: "only MP3, OGG or WAV music allowed" });
      return;
    }
    if (declared && declared !== sniffed) {
      sendJsonStatus(res, 422, { ok: false, error:
        "content_type " + declared +
        " does not match music bytes (" + sniffed + ")" });
      return;
    }
    try {
      sendJson(res, saveLobbyMusic(data, sniffed,
        vol.present ? vol.value : lobbyMusicState().volume,
        fileName));
    } catch (e) {
      noteFailure("error", "lobby music save failed: " + e.message);
      sendJsonStatus(res, 500, { ok: false,
        error: "could not save music on server" });
    }
  });
}
function serveLobbyMusicFile(req, res, query) {
  const s = lobbyMusicState();
  if (!s.has_music) {
    res.setHeader("Cache-Control", "no-cache");
    sendJsonStatus(res, 404, { ok: false, has_music: false,
      updated_at: s.updated_at, error: "no lobby music" });
    return;
  }
  let buf = null;
  try { buf = fs.readFileSync(lobbyMusicFile(s.ext)); }
  catch (e) { buf = null; }
  if (!buf || !buf.length) {
    res.setHeader("Cache-Control", "no-cache");
    sendJsonStatus(res, 404, { ok: false, has_music: false,
      updated_at: s.updated_at, error: "no lobby music" });
    return;
  }
  const etag = "\"" + crypto.createHash("sha256").update(buf)
    .digest("hex") + "\"";
  const v = query.get("v");
  const cacheControl = (v !== null &&
      String(s.updated_at) === String(v))
    ? "public, max-age=31536000, immutable"
    : "public, max-age=60, must-revalidate";
  const headers = { "Content-Type": s.type, ETag: etag,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline; filename=\"lobby-music." +
      s.ext + "\"" };
  if (s.updated_at)
    headers["Last-Modified"] =
      new Date(s.updated_at).toUTCString();
  const inm = String(req.headers["if-none-match"] || "");
  if (inm && (inm === "*" || inm.split(",")
      .map((x) => x.trim().replace(/^W\//, "")).includes(etag))) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const ims = Date.parse(String(
    req.headers["if-modified-since"] || ""));
  if (!inm && s.updated_at && Number.isFinite(ims) &&
      Math.floor(s.updated_at / 1000) <= Math.floor(ims / 1000)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers["Content-Length"] = buf.length;
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : buf);
}
/* redeem attempt rate limit per IP (in-memory) */
const redeemHits = new Map();
function redeemRateOk(req) {
  const ip = String((req.socket && req.socket.remoteAddress) || "?");
  const t = now();
  const arr = (redeemHits.get(ip) || []).filter((x) => t - x < 60000);
  if (arr.length >= 12) { redeemHits.set(ip, arr); return false; }
  arr.push(t); redeemHits.set(ip, arr);
  if (redeemHits.size > 5000) redeemHits.clear();
  return true;
}
/* ---------- game control (v2.6.0): full admin control ----------
   Owner order 26 Dec 2026: PUBG/Free Fire style admin control —
   maintenance, feature switches, notice, force update, reward
   multipliers, events, ban/mute/kick, give/take coins, grant
   items, player mail rewards, audit log. Everything lives on
   the server; the game reads GET /game-status + GET /events. */
function defaultControl() {
  return {
    maintenance: { on: false, message: "", until: null },
    features: { matchmaking: true, worldChat: true,
      redeem: true, store: true },
    notice: { title: "", body: "", active: false },
    version: { minVersion: "", forceUpdate: false, message: "" },
    rewards: { coinMultiplier: 1, xpMultiplier: 1 }
  };
}
function gameControl() {
  const d = defaultControl();
  const c = (store.gameControl && typeof store.gameControl === "object")
    ? store.gameControl : {};
  for (const k of Object.keys(d)) {
    if (!c[k] || typeof c[k] !== "object" || Array.isArray(c[k]))
      c[k] = d[k];
    else for (const kk of Object.keys(d[k]))
      if (c[k][kk] === undefined) c[k][kk] = d[k][kk];
  }
  store.gameControl = c;
  return c;
}
function maintenanceOn() {
  if (serverMode().mode === "off") return true;
  const m = gameControl().maintenance;
  if (!m.on) return false;
  if (m.until && m.until <= now()) {
    m.on = false; m.until = null; saveStore(); return false;
  }
  return true;
}
function featureOn(name) {
  const f = gameControl().features;
  return f[name] !== false;
}
function banInfo(uid) {
  if (!uid || !store.bans) return null;
  const b = store.bans[uid];
  if (!b) return null;
  if (b.until && b.until <= now()) {
    delete store.bans[uid]; saveStore(); return null;
  }
  return b;
}
function muteInfo(uid) {
  if (!uid || !store.mutes) return null;
  const m = store.mutes[uid];
  if (!m) return null;
  if (m.until && m.until <= now()) {
    delete store.mutes[uid]; saveStore(); return null;
  }
  return m;
}
function banMessage(b) {
  const when = b && b.until
    ? " until " + new Date(b.until).toISOString().slice(0, 16).replace("T", " ") + " UTC"
    : " permanently";
  return "Account banned" + when +
    (b && b.reason ? ". Reason: " + b.reason : "");
}
function audit(action, detail) {
  if (!Array.isArray(store.audit)) store.audit = [];
  store.audit.push({ ts: now(), action: String(action).slice(0, 48),
    detail: String(detail || "").slice(0, 240) });
  if (store.audit.length > 500) store.audit = store.audit.slice(-500);
  adminLog("info", "admin " + action + " " + String(detail || ""));
}
function accountByUid(uid) {
  const user = uid ? store.uidAccount[uid] : null;
  return user ? (store.accounts[user] || null) : null;
}
function durationMs(d) {
  /* {days,hours,minutes} or {durationDays,...}; 0 = none/permanent */
  const days = Math.floor(Number(d.days ?? d.durationDays ?? 0));
  const hours = Math.floor(Number(d.hours ?? d.durationHours ?? 0));
  const mins = Math.floor(Number(d.minutes ?? d.durationMinutes ?? 0));
  if (![days, hours, mins].every(Number.isFinite)) return -1;
  if (days < 0 || hours < 0 || mins < 0) return -1;
  if (days > 3650 || hours > 87600 || mins > 5256000) return -1;
  return ((days * 24 + hours) * 60 + mins) * 60000;
}
function queueReward(uid, reward) {
  if (!store.playerMailbox || typeof store.playerMailbox !== "object")
    store.playerMailbox = {};
  if (!Array.isArray(store.playerMailbox[uid]))
    store.playerMailbox[uid] = [];
  const entry = Object.assign({
    id: crypto.randomBytes(10).toString("hex"), createdAt: now(),
    claimed: false }, reward);
  store.playerMailbox[uid].push(entry);
  if (store.playerMailbox[uid].length > 100)
    store.playerMailbox[uid] = store.playerMailbox[uid].slice(-100);
  return entry;
}
function mailboxOf(uid) {
  if (!store.playerMailbox || typeof store.playerMailbox !== "object")
    store.playerMailbox = {};
  if (!Array.isArray(store.playerMailbox[uid]))
    store.playerMailbox[uid] = [];
  return store.playerMailbox[uid];
}
/* Game mail list: apni mailbox mail (scheduled/admin/gift/welcome)
   rewards tab me + admin broadcast notice/event/rewards me.
   Nayi pehle. Reward dict game ke claim popup format me. */
function mailView(uid) {
  const mine = mailboxOf(uid).slice().reverse().map((r) => {
    const reward = {};
    if (r.currency === "coins" && r.amount > 0) reward.coins = r.amount;
    if (r.currency === "sCoins" && r.amount > 0) reward.scoins = r.amount;
    if (r.itemId || r.itemName) {
      const meta = resolveItem(r.itemId, r.itemName);
      reward.item_id = meta.id;
      reward.item_name = meta.name;
      reward.item_section = r.itemSection || meta.section;
      reward.item = { id: meta.id, name: meta.name,
        section: reward.item_section };
    }
    return { id: r.id, category: "rewards",
      title: r.title || String(r.message || "Reward").split("\n")[0],
      body: r.body || String(r.message || "").split("\n").slice(1)
        .join("\n"),
      createdAt: r.createdAt, read: !!r.read,
      claimed: !!r.claimed,
      reward: Object.keys(reward).length ? reward : null };
  });
  const broadcast = publicMessages(null, 50).map((m) => ({
    id: "admin_" + m.id, category: m.category, title: m.title,
    body: m.body, createdAt: m.createdAt, read: true,
    claimed: true, reward: null }));
  return mine.concat(broadcast).slice(0, 100);
}
function dmKey(a, b) { return [a, b].sort().join("|"); }
function pendingRewards(uid) {
  const list = (store.playerMailbox || {})[uid];
  return Array.isArray(list) ? list.filter((r) => r && !r.claimed) : [];
}
/* Disconnect the online WS for a player (kick/suspend/logout/
   delete/ban). Returns true when someone was online. */
function disconnectPlayer(uid, packet) {
  const conn = clients.get(uid);
  if (!conn) return false;
  try {
    if (packet) send(conn, packet);
    conn.close();
  } catch (e) { /* already gone */ }
  return true;
}
/* Admin reset progress: really reset the server-side progress
   stores for this player (stats/balances/owned/pass/claims +
   equipped/history/cloud save). Account, nickname, friends and
   mailbox stay. Balance init=true so a legacy local balance
   cannot resurrect via balance_init. */
function resetPlayerProgress(uid) {
  v27Store();
  delete store.stats[uid];
  statsOf(uid);
  store.balances[uid] = { coins: 5, granite: 5, init: true };
  store.owned[uid] = {};
  store.passState[uid] = { level: 1, sp: 0, premium: false,
    season_id: passConfig().season_id };
  for (const key of Object.keys(store.claims))
    if (key === uid || key.startsWith(uid + "|"))
      delete store.claims[key];
  if (store.equipped) store.equipped[uid] = {};
  if (store.matchHistory) store.matchHistory[uid] = [];
  if (store.lastMatch) store.lastMatch[uid] = [];
  if (store.hudLayouts) delete store.hudLayouts[uid];
  const acc = accountByUid(uid);
  if (acc) {
    acc.save = null;
    acc.saveRev = (acc.saveRev || 0) + 1;
    acc.saveAt = now();
  }
  saveStore();
  const conn = clients.get(uid);
  if (conn) sendProgress(conn);
}
/* Admin delete account: remove every per-player store, not
   just the account/player rows — balances, stats, owned, pass,
   mailbox, friends (both directions), claims, equipped,
   history, avatar, FCM, DMs, likes, requests, aliases.
   Gaming UID index entry stays so the UID is never reused;
   nickname stays reserved (reserveDeletedNames). */
function deletePlayerData(uid) {
  v27Store();
  const acc = accountByUid(uid);
  const user = store.uidAccount[uid];
  const friendIds = [...(store.friends[uid] || [])];
  reserveDeletedNames(uid,
    [acc && acc.name, (store.players[uid] || {}).name]);
  if (user) delete store.accounts[user];
  delete store.uidAccount[uid];
  delete store.players[uid];
  for (const k of ["balances", "stats", "owned", "passState",
      "equipped", "matchHistory", "lastMatch", "avatars",
      "fcmTokens", "progress", "hudLayouts"])
    if (store[k]) delete store[k][uid];
  if (store.playerMailbox) delete store.playerMailbox[uid];
  if (store.profileLikes) delete store.profileLikes[uid];
  for (const key of Object.keys(store.claims))
    if (key === uid || key.startsWith(uid + "|"))
      delete store.claims[key];
  if (store.likesGiven)
    for (const key of Object.keys(store.likesGiven))
      if (key.startsWith(uid + "|") || key.endsWith("|" + uid))
        delete store.likesGiven[key];
  if (store.directMessages)
    for (const key of Object.keys(store.directMessages))
      if (key.split("|").includes(uid))
        delete store.directMessages[key];
  delete store.friends[uid];
  for (const k of Object.keys(store.friends))
    store.friends[k] = (store.friends[k] || [])
      .filter((x) => x !== uid);
  delete store.requests[uid];
  for (const k of Object.keys(store.requests))
    store.requests[k] = (store.requests[k] || [])
      .filter((x) => x !== uid);
  for (const k of Object.keys(store.aliases || {}))
    if (store.aliases[k] === uid) delete store.aliases[k];
  if (Array.isArray(store.pushQueue))
    store.pushQueue = store.pushQueue.filter((x) => x.uid !== uid);
  if (Array.isArray(store.redeemCodes))
    for (const e of store.redeemCodes)
      if (e && Array.isArray(e.redeemedBy))
        e.redeemedBy = e.redeemedBy.filter((x) => x !== uid);
  if (store.bans) delete store.bans[uid];
  if (store.mutes) delete store.mutes[uid];
  if (store.suspensions) delete store.suspensions[uid];
  const disconnected = disconnectPlayer(uid,
    { t: "error", code: "account_deleted",
      msg: "Account deleted by admin." });
  saveStore();
  friendIds.forEach((fid) => pushFriends(fid));
  return disconnected;
}
function eventView(e) {
  const t = now();
  return { id: e.id, title: e.title, body: e.body || "",
    reward: e.reward || "", startsAt: e.startsAt || null,
    endsAt: e.endsAt || null, active: e.active !== false,
    live: e.active !== false &&
      (!e.startsAt || e.startsAt <= t) && (!e.endsAt || e.endsAt > t),
    createdAt: e.createdAt };
}
function gameStatusView() {
  const c = gameControl();
  return { ok: true, version: VERSION, serverTime: now(),
    maintenance: { on: maintenanceOn(),
      message: serverMode().mode === "off"
        ? "Server is off. Please try again later."
        : c.maintenance.message || "",
      until: c.maintenance.until || null },
    features: c.features,
    notice: c.notice.active ? c.notice : null,
    versionControl: c.version,
    rewards: c.rewards,
    events: (Array.isArray(store.events) ? store.events : [])
      .map(eventView).filter((e) => e.live) };
}

/* ---------- world chat (v2.4.0) ----------
   Lobby-wide public chat. Players send over WebSocket
   {t:"world_chat",text}; everyone online gets it live.
   History: last 200 kept in the persistent store.
   Admin (GRENYTE Admin app): GET/POST/DELETE /admin/world-chat
   with ADMIN_TOKEN; admin messages broadcast live with admin:true.
   Game fallback: public GET /world-chat. */
function worldChatView(limit) {
  const list = Array.isArray(store.worldChat) ? store.worldChat : [];
  return list.slice(-limit).map((m) => ({
    id: m.id, uid: m.uid || null, name: m.name, text: m.text,
    ts: m.ts, admin: !!m.admin
  }));
}
function pushWorldChat(uid, name, text, isAdmin) {
  const msg = { id: crypto.randomBytes(10).toString("hex"),
    uid: uid || null, name: String(name || "PLAYER").slice(0, 32),
    text: String(text || "").slice(0, 300).trim(), ts: now(),
    admin: !!isAdmin };
  if (!msg.text) return null;
  if (!Array.isArray(store.worldChat)) store.worldChat = [];
  store.worldChat.push(msg);
  if (store.worldChat.length > 200)
    store.worldChat = store.worldChat.slice(-200);
  saveStore();
  const packet = Object.assign({ t: "world_chat" }, msg);
  clients.forEach((c) => send(c, packet));
  return msg;
}

function communityChatView(limit) {
  const list = Array.isArray(store.communityChat)
    ? store.communityChat : [];
  return list.slice(-limit).map((mm) => ({
    id: mm.id, uid: mm.uid || null, name: mm.name, text: mm.text,
    ts: mm.ts, channel: "community"
  }));
}
function pushCommunityChat(uid, name, text) {
  const msg = { id: crypto.randomBytes(10).toString("hex"),
    uid: uid || null, name: String(name || "PLAYER").slice(0, 32),
    text: String(text || "").slice(0, 300).trim(), ts: now() };
  if (!msg.text) return null;
  if (!Array.isArray(store.communityChat)) store.communityChat = [];
  store.communityChat.push(msg);
  if (store.communityChat.length > 200)
    store.communityChat = store.communityChat.slice(-200);
  saveStore();
  const packet = Object.assign({ t: "community_chat",
    channel: "community" }, msg);
  clients.forEach((c) => send(c, packet));
  return msg;
}

/* Google login polling handoff: Chrome completes sign-in, game polls.
   In-memory only, 5-min expiry, token handed out exactly once. */
const pendingAuth = new Map();
function validAuthState(st){return typeof st==="string"&&/^[A-Za-z0-9_-]{16,64}$/.test(st);}
function prunePendingAuth(){const t=now();for(const [k,v] of pendingAuth)if(!v||v.exp<=t)pendingAuth.delete(k);}


/* ---------- website analytics (boss order 2 Jan 2027) ----------
   Official website (grenyte-clifffall.cloud.run) par chhota
   snippet POST /site-visit bhejta hai: page khula, har 15s
   ping, page band. Yahan sirf ginati banti hai — kitne log,
   kitni der, page, phone/computer, browser, bhasha, time-zone
   se andaaz desh/sheher (proxy header mile to wahi pakka).
   Privacy: naam/email/IP save NAHI hota. Visitor/session id
   browser me bane random number hain, server unka hash hi
   rakhta hai. Admin app GET /admin/site-analytics (token
   gate) se summary padhta hai. */
const SITE_TZ_COUNTRY = {
  "Asia/Kolkata": "India", "Asia/Calcutta": "India",
  "Asia/Karachi": "Pakistan", "Asia/Dhaka": "Bangladesh",
  "Asia/Kathmandu": "Nepal", "Asia/Colombo": "Sri Lanka",
  "Asia/Dubai": "UAE", "Asia/Riyadh": "Saudi Arabia",
  "Asia/Singapore": "Singapore", "Asia/Jakarta": "Indonesia",
  "Asia/Bangkok": "Thailand", "Asia/Manila": "Philippines",
  "Asia/Tokyo": "Japan", "Asia/Shanghai": "China",
  "Europe/London": "United Kingdom", "Europe/Paris": "France",
  "Europe/Berlin": "Germany", "America/New_York": "USA",
  "America/Chicago": "USA", "America/Denver": "USA",
  "America/Los_Angeles": "USA", "America/Toronto": "Canada",
  "Australia/Sydney": "Australia", "Pacific/Auckland": "New Zealand"
};
const siteRate = new Map(); /* ip-hash -> [ts...] sirf memory me */
function siteClean(v, n) {
  return String(v == null ? "" : v).replace(/[<>"'\\]/g, "")
    .trim().slice(0, n);
}
function siteUaInfo(ua) {
  ua = String(ua || "");
  const bot = /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptime/i
    .test(ua);
  const device = /iPad|Tablet/i.test(ua) ? "Tablet"
    : /Mobi|Android|iPhone/i.test(ua) ? "Phone" : "Computer";
  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : "Other";
  const os = /Android/.test(ua) ? "Android"
    : /iPhone|iPad/.test(ua) ? "iOS"
    : /Windows/.test(ua) ? "Windows"
    : /Mac OS/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux" : "Other";
  let model = "";
  const mm = ua.match(/Android[^;)]*;\s*([^;)]+?)(?:\s+Build\/|\))/i);
  if (mm) model = mm[1].trim();
  else if (/iPhone/.test(ua)) model = "iPhone";
  else if (/iPad/.test(ua)) model = "iPad";
  return { bot, device, browser, os, model };
}
function siteNum(v, lo, hi) {
  const n = Number(v); if (!isFinite(n)) return 0;
  return Math.max(lo, Math.min(hi, n));
}
function siteRecordVisit(req, d) {
  const ua = siteUaInfo(req.headers["user-agent"]);
  if (ua.bot) return { ok: true, ignored: "bot" };
  const sid = siteClean(d.sid, 64), vid = siteClean(d.vid, 64);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(sid)) return null;
  if (!Array.isArray(store.siteVisits)) store.siteVisits = [];
  if (!store.playerData || typeof store.playerData !== "object" || Array.isArray(store.playerData)) store.playerData = {};
  if (!Array.isArray(store.playerEvents)) store.playerEvents = [];
  const sidH = sha256("site-sid:" + sid).slice(0, 24);
  const vidH = /^[A-Za-z0-9_-]{8,64}$/.test(vid)
    ? sha256("site-vid:" + vid).slice(0, 24) : sidH;
  const t = now();
  let v = store.siteVisits.find((x) => x && x.id === sidH);
  const page = siteClean(d.page, 120) || "/";
  if (!v) {
    const tz = siteClean(d.tz, 64);
    const hdrCountry = siteClean(req.headers["cf-ipcountry"] ||
      req.headers["x-country-code"] || "", 40);
    const hdrCity = siteClean(decodeURIComponent(String(
      req.headers["cf-ipcity"] ||
      req.headers["x-vercel-ip-city"] || "")), 60);
    let refHost = "";
    try { refHost = new URL(String(d.ref || "")).hostname; }
    catch (e) {}
    v = { id: sidH, vid: vidH, firstAt: t, lastAt: t,
      durationSec: 0, pageViews: 0, pages: [],
      device: ua.device, browser: ua.browser, os: ua.os,
      lang: siteClean(d.lang, 20), tz,
      country: hdrCountry && hdrCountry !== "XX" ? hdrCountry
        : (SITE_TZ_COUNTRY[tz] || "Unknown"),
      city: hdrCity || (tz.includes("/")
        ? tz.split("/").pop().replace(/_/g, " ") : "Unknown"),
      countrySource: hdrCountry && hdrCountry !== "XX"
        ? "header" : "timezone",
      refHost: siteClean(refHost, 80) || "Direct",
      screenW: Math.max(0, Math.min(10000,
        parseInt(d.sw, 10) || 0)),
      /* 2 Jan 2027 dusra batch: sab advance details.
         IP ka sirf hash, poora IP kabhi save nahi. */
      ipH: sha256("site-ip:" + String(
        req.headers["x-forwarded-for"] ||
        req.socket.remoteAddress || "")).slice(0, 16),
      model: siteClean(d.model, 60) || siteClean(ua.model, 60)
        || "Unknown",
      screenH: Math.max(0, Math.min(10000,
        parseInt(d.sh, 10) || 0)),
      dpr: siteNum(d.dpr, 0, 10),
      returning: !!d.returning ||
        store.siteVisits.some((x) => x && x.vid === vidH),
      visitNo: Math.max(1, Math.min(100000,
        parseInt(d.visitNo, 10) || 1)),
      firstRef: siteClean(d.firstRef, 80) || "Direct",
      theme: d.theme === "dark" ? "Dark"
        : d.theme === "light" ? "Light" : "Unknown",
      netType: siteClean(d.netType, 20) || "Unknown",
      netDown: siteNum(d.netDown, 0, 10000),
      netRtt: siteNum(d.netRtt, 0, 100000),
      battery: (d.battery == null ? -1
        : siteNum(d.battery, 0, 100)),
      charging: !!d.charging,
      scrollPct: 0, clicks: {}, downloadClicks: 0,
      linkClicks: 0, sections: [], timerSeen: false,
      timerSec: 0, copyCount: 0, copyLen: 0, copyText: "",
      tabAway: 0, tabAwaySec: 0, maxZoom: 1,
      broken: "", heat: {} };
    store.siteVisits.push(v);
    /* 90 din se purana + 5000 se zyada session hatao */
    const cut = t - 90 * 24 * 3600 * 1000;
    store.siteVisits = store.siteVisits
      .filter((x) => x && x.lastAt >= cut).slice(-5000);
  }
  v.lastAt = t;
  const dur = Math.max(0, Math.min(86400,
    parseInt(d.dur, 10) || 0));
  if (dur > v.durationSec) v.durationSec = dur;
  if (d.t === "view") {
    v.pageViews++;
    if (!v.pages.includes(page) && v.pages.length < 20)
      v.pages.push(page);
  }
  /* advance details har ping me cumulative aati hain */
  const sec = siteClean(d.section, 60);
  if (sec) { if (!Array.isArray(v.sections)) v.sections = [];
    if (!v.sections.includes(sec) && v.sections.length < 30)
      v.sections.push(sec); }
  v.scrollPct = Math.max(v.scrollPct || 0,
    siteNum(d.scrollPct, 0, 100));
  if (d.clicks && typeof d.clicks === "object") {
    if (!v.clicks || typeof v.clicks !== "object") v.clicks = {};
    Object.entries(d.clicks).slice(0, 40).forEach(([k, val]) => {
      const key = siteClean(k, 80);
      if (key) v.clicks[key] = Math.max(v.clicks[key] || 0,
        Math.min(10000, parseInt(val, 10) || 0));
    });
  }
  v.downloadClicks = Math.max(v.downloadClicks || 0,
    Math.min(10000, parseInt(d.downloadClicks, 10) || 0));
  v.linkClicks = Math.max(v.linkClicks || 0,
    Math.min(10000, parseInt(d.linkClicks, 10) || 0));
  if (d.timerSeen) v.timerSeen = true;
  v.timerSec = Math.max(v.timerSec || 0,
    siteNum(d.timerSec, 0, 86400));
  v.copyCount = Math.max(v.copyCount || 0,
    Math.min(10000, parseInt(d.copyCount, 10) || 0));
  v.copyLen = Math.max(v.copyLen || 0,
    Math.min(1000000, parseInt(d.copyLen, 10) || 0));
  if (d.copyText) v.copyText = siteClean(d.copyText, 80)
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/\b\d[\d -]{7,}\d\b/g, "[number]");
  v.tabAway = Math.max(v.tabAway || 0,
    Math.min(10000, parseInt(d.tabAway, 10) || 0));
  v.tabAwaySec = Math.max(v.tabAwaySec || 0,
    siteNum(d.tabAwaySec, 0, 86400));
  v.maxZoom = Math.max(v.maxZoom || 1, siteNum(d.maxZoom, 0, 20));
  if (d.broken) v.broken = siteClean(d.broken, 160);
  if (d.heat && typeof d.heat === "object") {
    if (!v.heat || typeof v.heat !== "object") v.heat = {};
    Object.entries(d.heat).slice(0, 100).forEach(([k, val]) => {
      if (/^\d{1,2},\d{1,2}$/.test(k))
        v.heat[k] = Math.max(v.heat[k] || 0,
          Math.min(10000, parseInt(val, 10) || 0));
    });
  }
  if (d.model && (!v.model || v.model === "Unknown"))
    v.model = siteClean(d.model, 60);
  if (d.battery != null) v.battery = siteNum(d.battery, 0, 100);
  if (d.netType) v.netType = siteClean(d.netType, 20);
  if (d.theme === "dark" || d.theme === "light")
    v.theme = d.theme === "dark" ? "Dark" : "Light";
  saveStore();
  return { ok: true };
}
function siteAnalyticsSummary() {
  const list = Array.isArray(store.siteVisits)
    ? store.siteVisits : [];
  const t = now(), DAY = 24 * 3600 * 1000;
  const istDay = (ts) => new Date(ts + 5.5 * 3600 * 1000)
    .toISOString().slice(0, 10);
  const todayKey = istDay(t);
  function agg(rows) {
    const uniq = new Set(rows.map((r) => r.vid));
    const dur = rows.reduce((a, r) => a + (r.durationSec || 0), 0);
    return { visits: rows.length, uniqueVisitors: uniq.size,
      uniqueIps: new Set(rows.map((r) => r.ipH)
        .filter(Boolean)).size,
      pageViews: rows.reduce((a, r) => a + (r.pageViews || 0), 0),
      avgDurationSec: rows.length
        ? Math.round(dur / rows.length) : 0,
      totalDurationSec: dur };
  }
  function top(keyFn, rows) {
    const m = {};
    rows.forEach((r) => { const k = keyFn(r) || "Unknown";
      m[k] = (m[k] || 0) + 1; });
    return Object.entries(m).map(([name, count]) =>
      ({ name, count })).sort((a, b) => b.count - a.count)
      .slice(0, 10);
  }
  const last30 = list.filter((r) => r.firstAt >= t - 30 * DAY);
  const daily = [];
  for (let i = 13; i >= 0; i--) {
    const key = istDay(t - i * DAY);
    const rows = list.filter((r) => istDay(r.firstAt) === key);
    daily.push({ date: key, visits: rows.length,
      uniqueVisitors: new Set(rows.map((r) => r.vid)).size });
  }
  return { ok: true, version: VERSION, serverTime: t,
    liveNow: list.filter((r) => r.lastAt >= t - 120000).length,
    today: agg(list.filter((r) => istDay(r.firstAt) === todayKey)),
    last7Days: agg(list.filter((r) => r.firstAt >= t - 7 * DAY)),
    last30Days: agg(last30),
    allTime: agg(list),
    daily,
    topPages: top((r) => (r.pages && r.pages[0]) || "/", last30),
    topCountries: top((r) => r.country, last30),
    topCities: top((r) => r.city, last30),
    devices: top((r) => r.device, last30),
    browsers: top((r) => r.browser, last30),
    systems: top((r) => r.os, last30),
    referrers: top((r) => r.refHost, last30),
    recent: list.slice(-50).reverse().map((r) => ({
      firstAt: r.firstAt, lastAt: r.lastAt,
      durationSec: r.durationSec || 0,
      pageViews: r.pageViews || 0, pages: r.pages || [],
      device: r.device, browser: r.browser, os: r.os,
      lang: r.lang, country: r.country, city: r.city,
      countrySource: r.countrySource, refHost: r.refHost,
      model: r.model || "Unknown",
      returning: !!r.returning, visitNo: r.visitNo || 1,
      scrollPct: r.scrollPct || 0,
      downloadClicks: r.downloadClicks || 0,
      linkClicks: r.linkClicks || 0,
      sections: r.sections || [],
      screen: r.screenW ? r.screenW + "x" + (r.screenH || 0) : "",
      netType: r.netType || "Unknown",
      battery: (r.battery == null ? -1 : r.battery),
      theme: r.theme || "Unknown" })),
    engagement: (() => {
      const n = last30.length || 1;
      const sum = (f) => last30.reduce((a, r) => a + f(r), 0);
      const bounce = last30.filter((r) =>
        (r.durationSec || 0) < 10 &&
        (r.pageViews || 0) <= 1).length;
      return {
        bounceVisits: bounce,
        bouncePct: Math.round(100 * bounce / n),
        returningVisits: last30.filter((r) => r.returning).length,
        newVisits: last30.filter((r) => !r.returning).length,
        downloadClicks: sum((r) => r.downloadClicks || 0),
        linkClicks: sum((r) => r.linkClicks || 0),
        avgScrollPct: Math.round(
          sum((r) => r.scrollPct || 0) / n),
        timerSeenVisits: last30.filter((r) => r.timerSeen).length,
        avgTimerSec: Math.round(
          sum((r) => r.timerSec || 0) / n),
        copyCount: sum((r) => r.copyCount || 0),
        tabAwayCount: sum((r) => r.tabAway || 0),
        avgTabAwaySec: Math.round(
          sum((r) => r.tabAwaySec || 0) / n),
        zoomedVisits: last30.filter((r) =>
          (r.maxZoom || 1) > 1.05).length,
        brokenVisits: last30.filter((r) => r.broken).length,
        uniqueIps: new Set(last30.map((r) => r.ipH)
          .filter(Boolean)).size };
    })(),
    hourly: Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      visits: last30.filter((r) =>
        new Date(r.firstAt + 5.5 * 3600 * 1000)
          .getUTCHours() === h).length })),
    topSections: (() => { const m = {};
      last30.forEach((r) => (r.sections || [])
        .forEach((x) => { m[x] = (m[x] || 0) + 1; }));
      return Object.entries(m).map(([name, count]) =>
        ({ name, count })).sort((a, b) => b.count - a.count)
        .slice(0, 10); })(),
    topClicks: (() => { const m = {};
      last30.forEach((r) => Object.entries(r.clicks || {})
        .forEach(([k, val]) => { m[k] = (m[k] || 0) + val; }));
      return Object.entries(m).map(([name, count]) =>
        ({ name, count })).sort((a, b) => b.count - a.count)
        .slice(0, 15); })(),
    topModels: top((r) => r.model, last30),
    screens: top((r) => r.screenW
      ? r.screenW + "x" + (r.screenH || 0) : "Unknown", last30),
    netTypes: top((r) => r.netType, last30),
    themes: top((r) => r.theme, last30),
    firstSources: top((r) => r.firstRef, last30),
    battery: (() => { const rows = last30.filter((r) =>
        r.battery != null && r.battery >= 0);
      return { known: rows.length,
        avgPct: rows.length ? Math.round(rows.reduce(
          (a, r) => a + r.battery, 0) / rows.length) : 0,
        charging: rows.filter((r) => r.charging).length }; })(),
    brokenLinks: top((r) => r.broken || "", 
      last30.filter((r) => r.broken)),
    copies: last30.filter((r) => r.copyCount > 0)
      .slice(-20).reverse().map((r) => ({
        count: r.copyCount, len: r.copyLen || 0,
        text: r.copyText || "" })),
    heatmap: (() => { const g = Array.from({ length: 10 },
        () => Array(10).fill(0));
      last30.forEach((r) => Object.entries(r.heat || {})
        .forEach(([k, val]) => { const [x, y] =
          k.split(",").map(Number);
          if (x >= 0 && x < 10 && y >= 0 && y < 10)
            g[y][x] += val; }));
      return g; })(),
    note: "Country/city from proxy header when available, " +
      "otherwise estimated from the visitor time zone. " +
      "No name, email or IP is stored." };
}


/* ---------- player data system (boss order 2 Jan 2027) ----------
   PUBG/Free Fire style data, privacy policy me saaf likha.
   Game POST /player-data bhejta hai (uid + device token ya
   session se pehchan pakki), Admin GET /admin/player-data
   (token gate) organised summary padhta hai.
   IMEI/MAC/Android ID raw: aaj ke Android me aam app ko
   nahi milte — client jo de sakta hai wahi aata hai,
   device id hash roop me. Jhootha data nahi banta. */
const PD_STR = ["nickname","region","country","city","avatarId",
  "deviceModel","deviceBrand","osName","osVersion","appVersion",
  "networkType","carrier","timezone","language","screen",
  "gpu","cpu","loginMethod","currentScene","matchMode",
  "matchMap","matchId","integrity","installer"];
const PD_NUM = ["batteryPct","screenW","screenH","refreshHz",
  "ramTotalMb","ramFreeMb","storageFreeMb","storageTotalMb",
  "wifiStrengthPct","pingMs","fps","level","coins","granite",
  "sessionSec","totalPlaySec","loginCount"];
const PD_BOOL = ["charging","inMatch","emulatorSuspect",
  "rootSuspect","debugBuild","vpnSuspect"];
function pdClean(v,n){return String(v==null?"":v)
  .replace(/[<>"]/g,"").trim().slice(0,n||80);}
function pdAuthOk(uid,d){
  if(!uid||typeof uid!=="string"||uid.length>80) return false;
  if(d.session && accountForSession(uid,String(d.session))) return true;
  const known=store.players[uid];
  const tok=String(d.deviceToken||"");
  if(known&&known.tokenHash&&tok.length>=24&&
     known.tokenHash===sha256(tok)) return true;
  return false;
}
function pdRecord(req,d){
  const uid=pdClean(d.uid,80);
  if(!pdAuthOk(uid,d)) return null;
  if(!store.playerData||typeof store.playerData!=="object")
    store.playerData={};
  if(!Array.isArray(store.playerEvents)) store.playerEvents=[];
  const t=now();
  const ip=String(req.headers["x-forwarded-for"]||
    req.socket.remoteAddress||"").split(",")[0].trim().slice(0,64);
  let rec=store.playerData[uid];
  if(!rec){rec={uid,firstSeen:t,logins:0,events:0,searches:[],
    activity:{},purchases:[]};store.playerData[uid]=rec;}
  rec.lastSeen=t; rec.ip=ip; rec.ipHash=sha256("pd-ip:"+ip).slice(0,16);
  const prof=(d.profile&&typeof d.profile==="object")?d.profile:{};
  PD_STR.forEach(k=>{if(prof[k]!=null&&pdClean(prof[k],120))
    rec[k]=pdClean(prof[k],120);});
  PD_NUM.forEach(k=>{const n=Number(prof[k]);
    if(isFinite(n)) rec[k]=Math.max(-1,Math.min(1e12,n));});
  PD_BOOL.forEach(k=>{if(prof[k]!=null) rec[k]=!!prof[k];});
  if(prof.deviceIdHash) rec.deviceIdHash=
    pdClean(prof.deviceIdHash,80);
  if(prof.androidIdHash) rec.androidIdHash=
    pdClean(prof.androidIdHash,80);
  const evs=Array.isArray(d.events)?d.events.slice(0,50):[];
  evs.forEach(e=>{
    if(!e||typeof e!=="object") return;
    const type=pdClean(e.type,40); if(!type) return;
    const ev={ts:t,uid,type,
      detail:pdClean(e.detail,200),
      value:isFinite(Number(e.value))?Number(e.value):0};
    store.playerEvents.push(ev); rec.events++;
    rec.activity[type]=(rec.activity[type]||0)+1;
    if(type==="login"){rec.logins++;rec.lastLoginAt=t;}
    if(type==="search"&&ev.detail){
      rec.searches.unshift({ts:t,q:ev.detail});
      rec.searches=rec.searches.slice(0,50);}
    if(type==="purchase"&&ev.detail){
      rec.purchases.unshift({ts:t,item:ev.detail,
        value:ev.value});
      rec.purchases=rec.purchases.slice(0,100);}
  });
  if(store.playerEvents.length>20000)
    store.playerEvents=store.playerEvents.slice(-20000);
  saveStore();
  return {ok:true,stored:evs.length};
}
function pdSummary(){
  const rows=Object.values(store.playerData||{});
  const t=now(),DAY=24*3600*1000;
  const top=(fn)=>{const m={};rows.forEach(r=>{
    const k=fn(r)||"Unknown";m[k]=(m[k]||0)+1;});
    return Object.entries(m).map(([name,count])=>
      ({name,count})).sort((a,b)=>b.count-a.count).slice(0,10);};
  const chatCount=(store.worldChat||[]).length+
    (store.communityChat||[]).length;
  return {ok:true,version:VERSION,serverTime:t,
    totals:{players:rows.length,
      online:Object.keys(clients).length||clients.size||0,
      activeToday:rows.filter(r=>r.lastSeen>=t-DAY).length,
      active7d:rows.filter(r=>r.lastSeen>=t-7*DAY).length,
      active30d:rows.filter(r=>r.lastSeen>=t-30*DAY).length,
      events:(store.playerEvents||[]).length,
      crashes:(store.crashReports||[]).length,
      chatMessages:chatCount,
      matches:Object.keys(store.matchHistory||{}).length,
      purchases:rows.reduce((a,r)=>a+(r.purchases||[]).length,0),
      searches:rows.reduce((a,r)=>a+(r.searches||[]).length,0)},
    devices:top(r=>r.deviceModel),brands:top(r=>r.deviceBrand),
    systems:top(r=>r.osName+" "+(r.osVersion||"")),
    networks:top(r=>r.networkType),carriers:top(r=>r.carrier),
    countries:top(r=>r.country),regions:top(r=>r.region),
    languages:top(r=>r.language),screens:top(r=>r.screen),
    appVersions:top(r=>r.appVersion),
    loginMethods:top(r=>r.loginMethod),
    activity:(()=>{const m={};rows.forEach(r=>
      Object.entries(r.activity||{}).forEach(([k,v])=>
        m[k]=(m[k]||0)+v));
      return Object.entries(m).map(([name,count])=>
        ({name,count})).sort((a,b)=>b.count-a.count)
        .slice(0,20);})(),
    antiCheat:{emulatorSuspect:rows.filter(r=>r.emulatorSuspect).length,
      rootSuspect:rows.filter(r=>r.rootSuspect).length,
      vpnSuspect:rows.filter(r=>r.vpnSuspect).length,
      debugBuild:rows.filter(r=>r.debugBuild).length,
      banned:Object.keys(store.bans||{}).length,
      muted:Object.keys(store.mutes||{}).length},
    recentPlayers:rows.slice().sort((a,b)=>
      (b.lastSeen||0)-(a.lastSeen||0)).slice(0,50).map(r=>({
      uid:r.uid,nickname:r.nickname||"",region:r.region||"",
      country:r.country||"",city:r.city||"",ip:r.ip||"",
      deviceModel:r.deviceModel||"",deviceBrand:r.deviceBrand||"",
      os:(r.osName||"")+" "+(r.osVersion||""),
      appVersion:r.appVersion||"",networkType:r.networkType||"",
      carrier:r.carrier||"",batteryPct:r.batteryPct,
      charging:!!r.charging,screen:r.screen||"",
      timezone:r.timezone||"",language:r.language||"",
      level:r.level||0,coins:r.coins||0,granite:r.granite||0,
      logins:r.logins||0,lastLoginAt:r.lastLoginAt||0,
      lastSeen:r.lastSeen||0,firstSeen:r.firstSeen||0,
      inMatch:!!r.inMatch,matchMode:r.matchMode||"",
      matchId:r.matchId||"",pingMs:r.pingMs||0,fps:r.fps||0,
      ramFreeMb:r.ramFreeMb,storageFreeMb:r.storageFreeMb,
      wifiStrengthPct:r.wifiStrengthPct,
      deviceIdHash:r.deviceIdHash||"",
      androidIdHash:r.androidIdHash||"",
      integrity:r.integrity||"",
      crashCount:(store.crashReports||[])
        .filter(c=>c.uid&&c.uid===r.uid).length,
      lastCrashAt:(()=>{const cs=(store.crashReports||[])
        .filter(c=>c.uid&&c.uid===r.uid);
        return cs.length?Math.max(...cs.map(c=>
          (c.crashUnix||0)*1000)):0;})(),
      searches:(r.searches||[]).slice(0,10),
      purchases:(r.purchases||[]).slice(0,10),
      activity:r.activity||{}})),
    recentEvents:(store.playerEvents||[]).slice(-100).reverse(),
    recentChat:[...(store.worldChat||[]).slice(-20),
      ...(store.communityChat||[]).slice(-20)]
      .sort((a,b)=>(b.ts||b.at||0)-(a.ts||a.at||0)).slice(0,30),
    note:"IMEI/MAC/raw Android ID aaj ke Android me aam app ko "+
      "nahi milte; device id hash roop me hai."};
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Token");
  res.setHeader("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
  let pathname = req.url, query = new URLSearchParams();
  try {
    const u = new URL(req.url, "http://localhost");
    pathname = u.pathname; query = u.searchParams;
  } catch (e) { /* keep raw req.url */ }
  if (pathname === "/site-visit" && req.method === "POST") {
    /* Website analytics beacon (public, CORS upar set hai).
       Sirf official website origin; rate limit memory me. */
    const origin = String(req.headers.origin || "");
    if (origin && origin !== "https://grenyte-clifffall.cloud.run" &&
        !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      sendJsonStatus(res, 403, { ok: false, error: "bad origin" });
      return;
    }
    const ipH = sha256("site-ip:" +
      String(req.headers["x-forwarded-for"] ||
        req.socket.remoteAddress || "")).slice(0, 16);
    const tNow = now();
    const hits = (siteRate.get(ipH) || [])
      .filter((x) => x > tNow - 60000);
    if (hits.length >= 120) {
      sendJsonStatus(res, 429, { ok: false, error: "slow down" });
      return;
    }
    hits.push(tNow); siteRate.set(ipH, hits);
    if (siteRate.size > 5000) siteRate.clear();
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c;
      if (body.length > 16384) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || typeof d !== "object") {
        sendJsonStatus(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const out = siteRecordVisit(req, d);
      if (!out) {
        sendJsonStatus(res, 400, { ok: false, error: "bad sid" });
        return;
      }
      sendJson(res, out);
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/admin/site-analytics") {
    if (!adminReadGate(req, res)) return;
    sendJson(res, siteAnalyticsSummary()); return;
  }

  if (pathname === "/player-data" && req.method === "POST") {
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c;
      if (body.length > 65536) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || typeof d !== "object") {
        sendJsonStatus(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const out = pdRecord(req, d);
      if (!out) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      sendJson(res, out);
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/admin/player-data") {
    if (!adminReadGate(req, res)) return;
    sendJson(res, pdSummary()); return;
  }
  /* Per-player crash + diagnostics (boss order 2 Jan 2027):
     Admin Player Data me player tap -> usi player ki crash
     history. Crash report me ab uid aata hai (game bhejta
     hai, privacy policy me likha hai); purani report me uid
     nahi hai, wo kisi player se jodi nahi jaati — nakli
     jod nahi banta. Token gate ke peeche hai. */
  if (pathname === "/admin/player-crashes") {
    if (!adminReadGate(req, res)) return;
    const uid = pdClean(query.get("uid") || "", 80);
    if (!uid) {
      sendJsonStatus(res, 400, { ok: false, error: "uid needed" });
      return;
    }
    const list = (store.crashReports || [])
      .filter((c) => c.uid && c.uid === uid)
      .slice().reverse().slice(0, 100);
    const diag = {
      total: list.length,
      lastCrashAt: list.length
        ? Math.max(...list.map((c) => (c.crashUnix || 0) * 1000)) : 0,
      modes: {}, arenas: {}, versions: {},
      thermalCount: list.filter((c) => c.thermal).length,
      lowMemCount: list.filter((c) => c.lowMem === 1).length,
      avgFps: list.length ? Math.round(list.reduce(
        (a, c) => a + (c.fpsNow > 0 ? c.fpsNow : 0), 0) /
        Math.max(1, list.filter((c) => c.fpsNow > 0).length)) : 0,
      minFreeRamMb: list.length ? Math.min(...list.map(
        (c) => c.availMb >= 0 ? c.availMb : 99999)) : -1,
    };
    if (diag.minFreeRamMb === 99999) diag.minFreeRamMb = -1;
    list.forEach((c) => {
      if (c.mode) diag.modes[c.mode] = (diag.modes[c.mode] || 0) + 1;
      if (c.arena) diag.arenas[c.arena] =
        (diag.arenas[c.arena] || 0) + 1;
      if (c.gameVersion) diag.versions[c.gameVersion] =
        (diag.versions[c.gameVersion] || 0) + 1;
    });
    sendJson(res, { ok: true, version: VERSION,
      serverTime: now(), uid, count: list.length,
      diagnostics: diag, crashes: list });
    return;
  }
  /* Voice report (boss order 2 Jan 2027): voice chat normal
     me record NAHI hota. Player report dabaye tabhi uske
     phone ki RAM me rakhe aakhri ~15 second (16kHz mono
     PCM) yahan aate hain, Admin token gate ke peeche sun
     sakta hai. Privacy policy me saaf likha hai. 30 din
     baad khud delete, zyada se zyada 200 report. */
  /* Player report (boss order 2 Jan 2027): match HUD ke
     REPORT icon se REPORT PLAYER popup — category checkbox
     (cheating/gameplay/voice/account) select karke SUBMIT.
     VOICE & CHAT category ho to aakhri ~15 second ki awaaz
     clip bhi saath aati hai (sirf RAM se, bina report kuch
     record nahi). Record wahi voiceReports list me jata
     hai, Admin Player Reports me category + clip dikhta
     hai. 30 din baad khud delete, zyada se zyada 200. */
  if (pathname === "/player-report" && req.method === "POST") {
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c;
      if (body.length > 1500000) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || typeof d !== "object") {
        sendJsonStatus(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      const ALLOWED = ["auto_aim", "xray_wallhack",
        "no_recoil_magic_bullet", "speed_fly_hack",
        "bug_glitch_abuse", "teaming_with_enemy",
        "team_killing", "griefing_sabotage", "voice_abuse",
        "hate_speech", "harassment_threats", "spam_scam",
        "afk_inactive", "inappropriate_name",
        "rank_boosting", "stream_sniping", "other"];
      const cats = Array.isArray(d.categories)
        ? [...new Set(d.categories.map((c) => pdClean(c, 40))
            .filter((c) => ALLOWED.includes(c)))] : [];
      if (!cats.length) {
        sendJsonStatus(res, 400, { ok: false,
          error: "no category" });
        return;
      }
      /* Audio optional: sirf voice category par aata hai.
         Aaye to wahi sakht jaanch jo voice-report me hai. */
      const audio = String(d.audio || "");
      let seconds = 0;
      if (audio) {
        if (audio.length < 1000 || audio.length > 900000 ||
            !/^[A-Za-z0-9+/=]+$/.test(audio)) {
          sendJsonStatus(res, 400, { ok: false,
            error: "bad audio" });
          return;
        }
        seconds = Math.round(
          Math.floor(audio.length * 3 / 4) / 32000 * 10) / 10;
        if (seconds < 0.5 || seconds > 20) {
          sendJsonStatus(res, 400, { ok: false,
            error: "bad audio length" });
          return;
        }
      }
      if (!Array.isArray(store.voiceReports))
        store.voiceReports = [];
      const t = now(), DAY = 24 * 3600 * 1000;
      store.voiceReports = store.voiceReports
        .filter((r) => t - (r.at || 0) < 30 * DAY);
      const recent = store.voiceReports.filter((r) =>
        r.reporterUid === uid && t - (r.at || 0) < 3600 * 1000);
      if (recent.length >= 10) {
        sendJsonStatus(res, 429, { ok: false,
          error: "too many reports, try later" });
        return;
      }
      /* Auto report duplicate rok: ek journal ek hi baar
         (boot par dobara try ho to dusri copy nahi). */
      const journalId = pdClean(d.journalId, 60);
      if (journalId) {
        const dup = store.bugReports.find((r) =>
          r.journalId === journalId);
        if (dup) {
          sendJson(res, { ok: true, id: dup.id,
            duplicate: true });
          return;
        }
      }
      const rec = {
        id: crypto.randomBytes(8).toString("hex"),
        at: t,
        reporterUid: uid,
        reporterName: pdClean(d.reporterName, 40),
        reportedUid: pdClean(d.reportedUid, 80),
        reportedName: pdClean(d.reportedName, 40),
        matchId: pdClean(d.matchId, 16),
        mode: pdClean(d.mode, 16),
        reason: cats.join(","),
        categories: cats,
        otherText: cats.includes("other")
          ? pdClean(d.otherText, 200) : "",
        sampleRate: 16000, seconds, audio,
        status: "new", reviewedAt: 0,
      };
      store.voiceReports.push(rec);
      if (store.voiceReports.length > 200)
        store.voiceReports = store.voiceReports.slice(-200);
      saveStore();
      adminLog("warn", "player report " + rec.reportedName +
        " by " + rec.reporterName + " " + cats.join(",") +
        (seconds ? " " + seconds + "s clip" : ""));
      sendJson(res, { ok: true, id: rec.id, seconds,
        categories: cats });
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/voice-report" && req.method === "POST") {
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c;
      if (body.length > 1500000) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || typeof d !== "object") {
        sendJsonStatus(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      const audio = String(d.audio || "");
      /* 15s @16kHz int16 = 480000 byte, base64 ~640000 char.
         20s se zyada kabhi nahi. */
      if (audio.length < 1000 || audio.length > 900000 ||
          !/^[A-Za-z0-9+/=]+$/.test(audio)) {
        sendJsonStatus(res, 400, { ok: false,
          error: "bad audio" });
        return;
      }
      const pcmBytes = Math.floor(audio.length * 3 / 4);
      const seconds = Math.round(pcmBytes / 32000 * 10) / 10;
      if (seconds < 0.5 || seconds > 20) {
        sendJsonStatus(res, 400, { ok: false,
          error: "bad audio length" });
        return;
      }
      if (!Array.isArray(store.voiceReports))
        store.voiceReports = [];
      const t = now(), DAY = 24 * 3600 * 1000;
      store.voiceReports = store.voiceReports
        .filter((r) => t - (r.at || 0) < 30 * DAY);
      const recent = store.voiceReports.filter((r) =>
        r.reporterUid === uid && t - (r.at || 0) < 3600 * 1000);
      if (recent.length >= 10) {
        sendJsonStatus(res, 429, { ok: false,
          error: "too many reports, try later" });
        return;
      }
      /* Auto report duplicate rok: ek journal ek hi baar
         (boot par dobara try ho to dusri copy nahi). */
      const journalId = pdClean(d.journalId, 60);
      if (journalId) {
        const dup = store.bugReports.find((r) =>
          r.journalId === journalId);
        if (dup) {
          sendJson(res, { ok: true, id: dup.id,
            duplicate: true });
          return;
        }
      }
      const rec = {
        id: crypto.randomBytes(8).toString("hex"),
        at: t,
        reporterUid: uid,
        reporterName: pdClean(d.reporterName, 40),
        reportedUid: pdClean(d.reportedUid, 80),
        reportedName: pdClean(d.reportedName, 40),
        matchId: pdClean(d.matchId, 16),
        mode: pdClean(d.mode, 16),
        reason: pdClean(d.reason, 40) || "voice_abuse",
        sampleRate: 16000, seconds, audio,
        status: "new", reviewedAt: 0,
      };
      store.voiceReports.push(rec);
      if (store.voiceReports.length > 200)
        store.voiceReports = store.voiceReports.slice(-200);
      saveStore();
      adminLog("warn", "voice report " + rec.reportedName +
        " by " + rec.reporterName + " " + seconds + "s");
      sendJson(res, { ok: true, id: rec.id, seconds });
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/admin/voice-reports") {
    if (!adminReadGate(req, res)) return;
    const list = (store.voiceReports || []).slice().reverse()
      .slice(0, 100).map((r) => {
        const { audio, ...meta } = r;
        return meta;
      });
    sendJson(res, { ok: true, version: VERSION,
      serverTime: now(), count: list.length, reports: list });
    return;
  }
  if (pathname === "/admin/voice-report-audio") {
    if (!adminReadGate(req, res)) return;
    const id = pdClean(query.get("id") || "", 32);
    const rec = (store.voiceReports || [])
      .find((r) => r.id === id);
    if (!rec) {
      sendJsonStatus(res, 404, { ok: false,
        error: "report not found" });
      return;
    }
    const pcm = Buffer.from(rec.audio || "", "base64");
    const wav = Buffer.alloc(44 + pcm.length);
    wav.write("RIFF", 0); wav.writeUInt32LE(36 + pcm.length, 4);
    wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write("data", 36); wav.writeUInt32LE(pcm.length, 40);
    pcm.copy(wav, 44);
    res.writeHead(200, { "Content-Type": "audio/wav",
      "Content-Length": wav.length,
      "Cache-Control": "no-store" });
    res.end(wav);
    return;
  }
  if (pathname === "/admin/voice-report-action" &&
      req.method === "POST") {
    if (!adminGate(req, res)) return;
    let body = "";
    req.on("data", (c) => { body += c;
      if (body.length > 65536) req.destroy(); });
    req.on("end", () => {
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      const id = pdClean(d && d.id, 32);
      const action = pdClean(d && d.action, 20);
      const list = store.voiceReports || [];
      const idx = list.findIndex((r) => r.id === id);
      if (idx < 0) {
        sendJsonStatus(res, 404, { ok: false,
          error: "report not found" });
        return;
      }
      if (action === "delete") list.splice(idx, 1);
      else if (action === "reviewed" || action === "dismissed") {
        list[idx].status = action;
        list[idx].reviewedAt = now();
      } else {
        sendJsonStatus(res, 400, { ok: false,
          error: "bad action" });
        return;
      }
      saveStore();
      sendJson(res, { ok: true });
    });
    req.on("error", () => {});
    return;
  }

  /* Bug report (boss order 2 Jan 2027): player atak jaye /
     glitch ho to Settings > REPORT BUG se screenshot (JPEG
     base64), jagah (position), Match ID, mode, version,
     phone model yahan aata hai, Admin Bug Reports me dikhta
     hai. Bina dabaye kuch nahi aata. 30 din baad khud
     delete, zyada se zyada 200 report, 10/player/hour. */
  if (pathname === "/bug-report" && req.method === "POST") {
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c;
      if (body.length > 2500000) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || typeof d !== "object") {
        sendJsonStatus(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      const CATS = ["stuck", "glitch", "lag", "other",
        "app_closed"];
      const category = pdClean(d.category, 20);
      if (!CATS.includes(category)) {
        sendJsonStatus(res, 400, { ok: false,
          error: "bad category" });
        return;
      }
      const shot = String(d.screenshot || "");
      if (shot && (shot.length > 1800000 ||
          !/^[A-Za-z0-9+/=]+$/.test(shot))) {
        sendJsonStatus(res, 400, { ok: false,
          error: "bad screenshot" });
        return;
      }
      if (shot) {
        const head = Buffer.from(shot.slice(0, 16), "base64");
        if (head.length < 3 || head[0] !== 0xff ||
            head[1] !== 0xd8 || head[2] !== 0xff) {
          sendJsonStatus(res, 400, { ok: false,
            error: "screenshot not jpeg" });
          return;
        }
      }
      const pos = Array.isArray(d.pos) && d.pos.length === 3 &&
        d.pos.every((n) => Number.isFinite(Number(n)))
        ? d.pos.map((n) => Math.round(Number(n) * 10) / 10)
        : [];
      if (!Array.isArray(store.bugReports)) store.bugReports = [];
      const t = now(), DAY = 24 * 3600 * 1000;
      store.bugReports = store.bugReports
        .filter((r) => t - (r.at || 0) < 30 * DAY);
      const recent = store.bugReports.filter((r) =>
        r.reporterUid === uid && t - (r.at || 0) < 3600 * 1000);
      if (recent.length >= 10) {
        sendJsonStatus(res, 429, { ok: false,
          error: "too many reports, try later" });
        return;
      }
      /* Us pal banda kya kar raha tha + aakhri 20s ki
         harkat (boss 2 Jan 2027): exact coordinate har
         entry me, act/spd/hp/gun. Sab saaf karke, had me. */
      const bugNum = (v, lo, hi) => {
        const n = Number(v);
        return Number.isFinite(n)
          ? Math.max(lo, Math.min(hi, Math.round(n * 10) / 10))
          : 0;
      };
      const bugPos = (a) => Array.isArray(a) && a.length === 3 &&
        a.every((n) => Number.isFinite(Number(n)))
        ? a.map((n) => Math.round(Number(n) * 10) / 10) : [];
      const st = d.state && typeof d.state === "object"
        ? d.state : {};
      const state = {
        act: pdClean(st.act || d.act, 80),
        speed: bugNum(st.speed, 0, 200),
        hp: Math.round(bugNum(st.hp, 0, 1000)),
        gun: pdClean(st.gun, 40),
        heading: Math.round(bugNum(st.heading, -360, 360)),
        matchSec: Math.round(bugNum(st.matchSec, 0, 100000)),
        zoneRadius: Math.round(bugNum(st.zoneRadius, -1, 100000)),
        alive: Math.round(bugNum(st.alive, 0, 1000)),
        kills: Math.round(bugNum(st.kills, 0, 1000)),
      };
      const history = (Array.isArray(d.history)
        ? d.history.slice(-80) : [])
        .filter((e) => e && typeof e === "object")
        .map((e) => ({
          t: bugNum(e.t, 0, 100000),
          pos: bugPos(e.pos),
          act: pdClean(e.act, 80),
          spd: bugNum(e.spd, 0, 200),
          hp: Math.round(bugNum(e.hp, 0, 1000)),
          gun: pdClean(e.gun, 40),
          ev: e.ev ? 1 : 0,
        }));
      /* Auto report duplicate rok: ek journal ek hi baar
         (boot par dobara try ho to dusri copy nahi). */
      const journalId = pdClean(d.journalId, 60);
      if (journalId) {
        const dup = store.bugReports.find((r) =>
          r.journalId === journalId);
        if (dup) {
          sendJson(res, { ok: true, id: dup.id,
            duplicate: true });
          return;
        }
      }
      const rec = {
        id: crypto.randomBytes(8).toString("hex"),
        at: t,
        reporterUid: uid,
        reporterName: pdClean(d.reporterName, 40),
        category,
        text: pdClean(d.text, 300),
        matchId: pdClean(d.matchId, 16),
        mode: pdClean(d.mode, 16),
        arena: pdClean(d.arena, 24),
        pos,
        act: pdClean(d.act, 80) || state.act,
        state,
        history,
        scene: pdClean(d.scene, 80),
        version: pdClean(d.version, 16),
        device: pdClean(d.device, 60),
        screenshot: shot,
        auto: d.auto === true,
        closeKind: ["app_closed", "crash"].includes(
          pdClean(d.closeKind, 20))
          ? pdClean(d.closeKind, 20) : "",
        closedUnix: Math.round(bugNum(d.closedUnix, 0,
          4102444800)),
        reopenedUnix: Math.round(bugNum(d.reopenedUnix, 0,
          4102444800)),
        journalId,
        status: "new", reviewedAt: 0,
      };
      store.bugReports.push(rec);
      if (store.bugReports.length > 200)
        store.bugReports = store.bugReports.slice(-200);
      saveStore();
      adminLog("warn", "bug report " + category + " by " +
        rec.reporterName + " " + rec.matchId +
        (pos.length ? " at " + pos.join(",") : ""));
      sendJson(res, { ok: true, id: rec.id });
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/admin/bug-reports") {
    if (!adminReadGate(req, res)) return;
    const list = (store.bugReports || []).slice().reverse()
      .slice(0, 100).map((r) => {
        const { screenshot, ...meta } = r;
        meta.hasScreenshot = !!screenshot;
        return meta;
      });
    sendJson(res, { ok: true, version: VERSION,
      serverTime: now(), count: list.length, reports: list });
    return;
  }
  if (pathname === "/admin/bug-report-image") {
    if (!adminReadGate(req, res)) return;
    const id = pdClean(query.get("id") || "", 32);
    const rec = (store.bugReports || []).find((r) => r.id === id);
    if (!rec || !rec.screenshot) {
      sendJsonStatus(res, 404, { ok: false,
        error: "screenshot not found" });
      return;
    }
    const jpg = Buffer.from(rec.screenshot, "base64");
    res.writeHead(200, { "Content-Type": "image/jpeg",
      "Content-Length": jpg.length,
      "Cache-Control": "no-store" });
    res.end(jpg);
    return;
  }
  if (pathname === "/admin/bug-report-action" &&
      req.method === "POST") {
    if (!adminGate(req, res)) return;
    let body = "";
    req.on("data", (c) => { body += c;
      if (body.length > 65536) req.destroy(); });
    req.on("end", () => {
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      const id = pdClean(d && d.id, 32);
      const action = pdClean(d && d.action, 20);
      const list = store.bugReports || [];
      const idx = list.findIndex((r) => r.id === id);
      if (idx < 0) {
        sendJsonStatus(res, 404, { ok: false,
          error: "report not found" });
        return;
      }
      if (action === "delete") list.splice(idx, 1);
      else if (action === "reviewed" || action === "dismissed") {
        list[idx].status = action;
        list[idx].reviewedAt = now();
      } else {
        sendJsonStatus(res, 400, { ok: false,
          error: "bad action" });
        return;
      }
      saveStore();
      sendJson(res, { ok: true });
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/messages" && req.method === "GET") {
    /* public: game client inbox (Official Rewards/Event/Notice) */
    const catRaw = query.get("category");
    const cat = catRaw ? cleanMessageCategory(catRaw) : null;
    if (catRaw && !cat) {
      sendJsonStatus(res, 400, { ok: false, error: "bad category" });
      return;
    }
    let limit = parseInt(query.get("limit") || "50", 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(200, limit));
    const messages = publicMessages(cat, limit);
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      count: messages.length, messages });
    return;
  }
  if (pathname === "/world-chat" && req.method === "GET") {
    let limit = parseInt(query.get("limit") || "50", 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.max(1, Math.min(200, limit));
    const messages = worldChatView(limit);
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      online: clients.size, count: messages.length, messages });
    return;
  }
  if (pathname === "/admin/world-chat") {
    if (!process.env.ADMIN_TOKEN) {
      sendJsonStatus(res, 503, { ok: false,
        error: "ADMIN_TOKEN not configured on server" });
      return;
    }
    if (!adminTokenOk(req)) {
      sendJsonStatus(res, 401, { ok: false, error: "bad admin token" });
      return;
    }
    if (req.method === "GET") {
      const messages = worldChatView(200);
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        online: clients.size, count: messages.length, messages });
      return;
    }
    if (req.method === "DELETE") {
      const id = String(query.get("id") || "");
      const before = store.worldChat.length;
      store.worldChat = store.worldChat.filter((m) => m.id !== id);
      if (store.worldChat.length === before) {
        sendJsonStatus(res, 404, { ok: false, error: "message not found" });
        return;
      }
      saveStore();
      adminLog("info", "world chat message deleted " + id.slice(0, 12));
      sendJson(res, { ok: true, deleted: id });
      return;
    }
    if (req.method === "POST") {
      let body = "", tooBig = false;
      req.on("data", (c) => { body += c;
        if (body.length > 8192) { tooBig = true; req.destroy(); } });
      req.on("end", () => {
        if (tooBig) return;
        let d = null;
        try { d = JSON.parse(body || "{}"); } catch (e) {}
        const text = d ? String(d.text || "").trim().slice(0, 300) : "";
        if (!text) {
          sendJsonStatus(res, 400, { ok: false, error: "text required" });
          return;
        }
        let name = d && d.name ? String(d.name).slice(0, 32)
                                 : "GRENYTE Admin";
        if (/^grenite admin$/i.test(name.trim()))
          name = "GRENYTE Admin";
        const msg = pushWorldChat(null, name, text, true);
        adminLog("info", "admin world chat sent " + msg.id.slice(0, 12));
        sendJson(res, { ok: true, online: clients.size, message: msg });
      });
      req.on("error", () => {});
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/admin/messages") {
    if (!process.env.ADMIN_TOKEN) {
      sendJsonStatus(res, 503, { ok: false,
        error: "ADMIN_TOKEN not configured on server" });
      return;
    }
    if (!adminTokenOk(req)) {
      sendJsonStatus(res, 401, { ok: false, error: "bad admin token" });
      return;
    }
    if (req.method === "GET") {
      const messages = publicMessages(null, 200);
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        count: messages.length, messages });
      return;
    }
    if (req.method === "DELETE") {
      const id = String(query.get("id") || "");
      const before = store.adminMessages.length;
      store.adminMessages = store.adminMessages.filter((m) => m.id !== id);
      if (store.adminMessages.length === before) {
        sendJsonStatus(res, 404, { ok: false, error: "message not found" });
        return;
      }
      saveStore();
      adminLog("info", "admin message deleted " + id.slice(0, 12));
      sendJson(res, { ok: true, deleted: id });
      return;
    }
    if (req.method === "POST") {
      let body = "", tooBig = false;
      req.on("data", (c) => { body += c;
        if (body.length > 16384) { tooBig = true; req.destroy(); } });
      req.on("end", () => {
        if (tooBig) return;
        let d = null;
        try { d = JSON.parse(body || "{}"); } catch (e) {}
        const category = d ? cleanMessageCategory(d.category) : null;
        const title = d ? String(d.title || "").trim().slice(0, 120) : "";
        const text = d ? String(d.body || "").trim().slice(0, 2000) : "";
        if (!category || !title || !text) {
          sendJsonStatus(res, 400, { ok: false,
            error: "category (rewards|event|notice), title and body required" });
          return;
        }
        const msg = { id: crypto.randomBytes(12).toString("hex"),
          category, title, body: text, createdAt: now() };
        if (!Array.isArray(store.adminMessages)) store.adminMessages = [];
        store.adminMessages.push(msg);
        if (store.adminMessages.length > 200)
          store.adminMessages = store.adminMessages.slice(-200);
        saveStore();
        adminLog("info", "admin message sent " + category + " " +
          msg.id.slice(0, 12));
        sendJson(res, { ok: true, message: msg });
      });
      req.on("error", () => {});
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/items" && req.method === "GET") {
    /* public: game syncs the owner-added catalog on open */
    const items = catalogWithEmotes().map(itemView);
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      count: items.length, items });
    return;
  }

  if (pathname === "/watch-ads/status" && req.method === "POST") {
    readJsonBody(req, res, 4096, (d) => {
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d) || !playerExists(uid)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      if (banInfo(uid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "account banned" });
        return;
      }
      watchAdsCleanup();
      sendJson(res, Object.assign({ ok: true, version: VERSION,
        serverTime: now() }, watchAdsView(uid)));
    });
    return;
  }
  if (pathname === "/watch-ads/start" && req.method === "POST") {
    readJsonBody(req, res, 4096, (d) => {
      const uid = pdClean(d.uid, 80);
      if (!watchAdsRateOk(req, uid)) {
        sendJsonStatus(res, 429, { ok: false,
          error: "too many tries — wait a minute" });
        return;
      }
      if (!pdAuthOk(uid, d) || !playerExists(uid)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      if (banInfo(uid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "account banned" });
        return;
      }
      watchAdsCleanup();
      const wa = watchAdsStore(), t = now();
      /* Purana adha session band: ek player ka ek hi chalu
         session rahega, isliye 5 slot ek saath reserve karke
         ya purana nonce dobara chala kar nakli nahi hoga. */
      for (const sess of Object.values(wa.sessions)) {
        if (sess && sess.uid === uid && sess.state === "pending") {
          sess.state = "cancelled"; sess.cancelledAt = t;
        }
      }
      const day = watchAdsDayKey(t);
      const counts = watchAdsCounts(uid, day);
      if (counts.used >= WATCH_ADS_DAILY_LIMIT) {
        saveStore();
        sendJsonStatus(res, 409, Object.assign({ ok: false,
          error: "daily ad limit reached" }, watchAdsView(uid)));
        return;
      }
      let id = "";
      do { id = crypto.randomBytes(32).toString("hex"); }
      while (wa.sessions[id]);
      const sess = { id, uid, day, state: "pending", createdAt: t,
        expiresAt: t + WATCH_ADS_SESSION_MS };
      wa.sessions[id] = sess;
      saveStore();
      sendJson(res, Object.assign({ ok: true, version: VERSION,
        serverTime: t, sessionId: id, nonce: id, userId: uid,
        adUnitId: ADMOB_REWARDED_AD_UNIT_ID,
        expiresAt: sess.expiresAt }, watchAdsView(uid)));
    });
    return;
  }
  if (pathname === "/watch-ads/session" && req.method === "POST") {
    readJsonBody(req, res, 4096, (d) => {
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d) || !playerExists(uid)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      watchAdsCleanup();
      const sess = watchAdsStore().sessions[String(d.sessionId || "")];
      if (!sess || sess.uid !== uid) {
        sendJsonStatus(res, 404, { ok: false,
          error: "ad session not found" });
        return;
      }
      sendJson(res, Object.assign({ ok: true, version: VERSION,
        serverTime: now() }, watchAdsView(uid),
        watchAdsSessionView(sess)));
    });
    return;
  }
  if (pathname === "/watch-ads/cancel" && req.method === "POST") {
    readJsonBody(req, res, 4096, (d) => {
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d) || !playerExists(uid)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      const sess = watchAdsStore().sessions[String(d.sessionId || "")];
      if (sess && sess.uid === uid && sess.state === "pending") {
        sess.state = "cancelled"; sess.cancelledAt = now();
        saveStore();
      }
      sendJson(res, Object.assign({ ok: true, version: VERSION,
        serverTime: now() }, watchAdsView(uid),
        sess && sess.uid === uid ? watchAdsSessionView(sess) : {}));
    });
    return;
  }
  if (pathname === "/admob/ssv" && req.method === "GET") {
    const rawQuery = String(req.url || "").split("?").slice(1).join("?");
    handleWatchAdsSsv(req, res, rawQuery).catch((e) => {
      noteFailure("error", "watch ads ssv failed: " +
        String(e && e.message || e));
      if (!res.headersSent)
        sendJsonStatus(res, 503, { ok: false, error: "ssv failed" });
    });
    return;
  }
  if (pathname === "/referral" && req.method === "POST") {
    /* Apna code + stats. Code pehli baar yahi banta hai,
       server par save rehta hai — phone badle to bhi wahi. */
    readJsonBody(req, res, 4096, (d) => {
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d) || !playerExists(uid)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      if (banInfo(uid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "account banned" });
        return;
      }
      sendJson(res, Object.assign({ ok: true, version: VERSION,
        serverTime: now() }, referralView(uid)));
    });
    return;
  }
  if (pathname === "/referral/claim" && req.method === "POST") {
    if (!referralRateOk(req)) {
      sendJsonStatus(res, 429, { ok: false,
        error: "too many tries — wait a minute" });
      return;
    }
    readJsonBody(req, res, 4096, (d) => {
      const uid = pdClean(d.uid, 80);
      if (!pdAuthOk(uid, d) || !playerExists(uid)) {
        sendJsonStatus(res, 401, { ok: false,
          error: "unknown player or bad token" });
        return;
      }
      if (banInfo(uid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "account banned" });
        return;
      }
      const cfg = referralCfg();
      if (!cfg.enabled || !gcFeature("referral")) {
        sendJsonStatus(res, 503, { ok: false,
          error: "referral is off right now" });
        return;
      }
      const code = normReferralCode(d.code);
      if (!code) {
        sendJsonStatus(res, 400, { ok: false,
          error: "invalid code" });
        return;
      }
      const inviterUid = referralStore().codes[code];
      if (!inviterUid || !playerExists(inviterUid)) {
        sendJsonStatus(res, 404, { ok: false,
          error: "invalid code" });
        return;
      }
      if (inviterUid === uid) {
        sendJsonStatus(res, 400, { ok: false,
          error: "this is your own code" });
        return;
      }
      if (banInfo(inviterUid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "invalid code" });
        return;
      }
      const mine = referralOf(uid);
      if (mine.referredBy) {
        sendJsonStatus(res, 409, { ok: false,
          error: "already claimed" });
        return;
      }
      if (referralSameDevice(uid, inviterUid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "same device" });
        return;
      }
      const theirs = referralOf(inviterUid);
      mine.referredBy = inviterUid;
      mine.claimedAt = now();
      let inviterPaid = 0;
      if (theirs.friends.length < REFERRAL_MAX_REWARDED_FRIENDS) {
        theirs.friends.push(uid);
        inviterPaid = cfg.inviter;
        theirs.earned = (theirs.earned || 0) + inviterPaid;
      }
      const adjMine = adjustBalance(uid, "coins", cfg.invitee, null);
      const adjTheirs = inviterPaid > 0
        ? adjustBalance(inviterUid, "coins", inviterPaid, null)
        : null;
      recordHistoryUid(uid, "referral",
        "coins +" + cfg.invitee + " (friend code)");
      if (adjTheirs) recordHistoryUid(inviterUid, "referral",
        "coins +" + inviterPaid + " (friend joined)");
      saveStore();
      referralPush(uid, adjMine);
      if (adjTheirs) referralPush(inviterUid, adjTheirs);
      adminLog("info", "referral claim uid " + uid +
        " inviter " + inviterUid + " coins +" + cfg.invitee +
        "/+" + inviterPaid);
      sendJson(res, Object.assign({ ok: true, version: VERSION,
        serverTime: now(), amount: cfg.invitee,
        inviter_amount: inviterPaid,
        balances: adjMine.balances,
        coins: adjMine.balances.coins }, referralView(uid)));
    });
    return;
  }
  if (pathname === "/admin/referrals" && req.method === "GET") {
    if (!adminGate(req, res)) return;
    const rs = referralStore();
    const rows = Object.keys(rs.byUid).map((uid) => {
      const r = rs.byUid[uid] || {};
      return { uid, gaming_uid: gamingUidOf(uid),
        name: (store.players[uid] || {}).name || "",
        code: r.code || "", friends: (r.friends || []).length,
        earned: r.earned || 0, referredBy: r.referredBy || null,
        claimedAt: r.claimedAt || null };
    }).sort((a, b) => b.friends - a.friends).slice(0, 500);
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      count: rows.length,
      totalClaims: rows.filter((r) => r.referredBy).length,
      referrals: rows });
    return;
  }
  if (pathname === "/redeem" && req.method === "POST") {
    /* public game endpoint: server decides code + amount.
       Body {code, uid, session?}. The amount is credited to the
       real store.balances[uid] (no cloud save needed); an
       unknown/missing uid is an honest error and the code is
       NOT consumed. */
    if (!redeemRateOk(req)) {
      sendJsonStatus(res, 429, { ok: false,
        error: "too many tries — wait a minute" });
      return;
    }
    readJsonBody(req, res, 4096, (d) => {
      const norm = normCode(d.code);
      if (!/^[A-Z0-9_]{4,40}$/.test(norm)) {
        sendJsonStatus(res, 400, { ok: false, error: "invalid code" });
        return;
      }
      const hash = sha256(norm);
      const entry = (Array.isArray(store.redeemCodes)
        ? store.redeemCodes : [])
        .find((e) => e && e.codeHash === hash);
      if (!entry) {
        sendJsonStatus(res, 404, { ok: false, error: "invalid code" });
        return;
      }
      if (!featureOn("redeem") || !gcFeature("redeem")) {
        sendJsonStatus(res, 503, { ok: false,
          error: "redeem is off right now" });
        return;
      }
      if (entry.active === false) {
        sendJsonStatus(res, 400, { ok: false, error: "code inactive" });
        return;
      }
      if (entry.expiresAt && entry.expiresAt <= now()) {
        sendJsonStatus(res, 410, { ok: false, error: "code expired" });
        return;
      }
      const uid = resolvePlayerUidInput(d.uid || "");
      if (!uid || !playerExists(uid)) {
        sendJsonStatus(res, 404, { ok: false,
          error: "player not found",
          message: "player not found" });
        return;
      }
      if (banInfo(uid)) {
        sendJsonStatus(res, 403, { ok: false,
          error: "account banned", message: "account banned" });
        return;
      }
      const acc = d.session
        ? accountForSession(uid, String(d.session)) : null;
      if (d.session && !acc) {
        sendJsonStatus(res, 401, { ok: false,
          error: "login required", message: "login required" });
        return;
      }
      if (uid && Array.isArray(entry.redeemedBy) &&
          entry.redeemedBy.includes(uid)) {
        sendJsonStatus(res, 409, { ok: false,
          error: "already redeemed" });
        return;
      }
      if (entry.maxUses !== null && entry.maxUses !== undefined &&
          (entry.uses || 0) >= entry.maxUses) {
        sendJsonStatus(res, 409, { ok: false,
          error: "code already used" });
        return;
      }
      entry.uses = (entry.uses || 0) + 1;
      if (!Array.isArray(entry.redeemedBy)) entry.redeemedBy = [];
      entry.redeemedBy.push(uid);
      if (entry.redeemedBy.length > 100000)
        entry.redeemedBy = entry.redeemedBy.slice(-100000);
      const adj = adjustBalance(uid, entry.currency,
        entry.amount, null);
      recordHistoryUid(uid, "redeem",
        entry.currency + " +" + entry.amount);
      saveStore();
      const conn = clients.get(uid);
      if (conn) {
        send(conn, { t: "admin_currency",
          currency: entry.currency, balance: adj.balance,
          balances: adj.balances });
        sendProgress(conn);
      }
      adminLog("info", "redeem ok " + entry.currency + " +" +
        entry.amount + " uid " + uid);
      sendJson(res, { ok: true, currency: entry.currency,
        amount: entry.amount, credited: true,
        creditedToAccount: true, uid,
        gaming_uid: gamingUidOf(uid),
        balance: adj.balance, balances: adj.balances,
        coins: adj.balances.coins,
        granite: adj.balances.granite,
        serverTime: now() });
    });
    return;
  }
  if (pathname === "/admin/redeem-codes") {
    if (!adminGate(req, res)) return;
    if (!Array.isArray(store.redeemCodes)) store.redeemCodes = [];
    if (req.method === "GET") {
      const codes = store.redeemCodes.map(redeemView).reverse();
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        count: codes.length, codes });
      return;
    }
    if (req.method === "DELETE") {
      const id = String(query.get("id") || "");
      const before = store.redeemCodes.length;
      store.redeemCodes = store.redeemCodes.filter((e) => e.id !== id);
      if (store.redeemCodes.length === before) {
        sendJsonStatus(res, 404, { ok: false, error: "code not found" });
        return;
      }
      saveStore();
      adminLog("info", "redeem code deleted " + id.slice(0, 12));
      sendJson(res, { ok: true, deleted: id });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 8192, (d) => {
        /* toggle active on an existing code: {id, active} */
        if (d.id && typeof d.active === "boolean" && !d.currency) {
          const e = store.redeemCodes.find((x) => x && x.id === String(d.id));
          if (!e) {
            sendJsonStatus(res, 404, { ok: false, error: "code not found" });
            return;
          }
          e.active = d.active; saveStore();
          audit(d.active ? "code_enabled" : "code_disabled", e.hint);
          sendJson(res, { ok: true, entry: redeemView(e) });
          return;
        }
        const currency = d.currency === "granite" ? "sCoins"
          : REDEEM_CURRENCIES.includes(d.currency)
            ? d.currency : null;
        const amount = Math.floor(Number(d.amount));
        if (!currency || !Number.isFinite(amount) ||
            amount < 1 || amount > 10000000) {
          sendJsonStatus(res, 400, { ok: false, error:
            "currency (coins|sCoins) and amount 1-10000000 required" });
          return;
        }
        /* defaults: normal coin one-time, S coin repeatable */
        const repeatable = (typeof d.repeatable === "boolean")
          ? d.repeatable : (currency === "sCoins");
        let maxUses = null;
        if (!repeatable) maxUses = 1;
        else if (d.maxUses !== null && d.maxUses !== undefined &&
                 d.maxUses !== "") {
          maxUses = Math.floor(Number(d.maxUses));
          if (!Number.isFinite(maxUses) || maxUses < 1 ||
              maxUses > 1000000) {
            sendJsonStatus(res, 400, { ok: false,
              error: "maxUses must be 1-1000000 or empty" });
            return;
          }
        }
        let display = String(d.code || "").trim();
        if (display) {
          const norm = normCode(display);
          if (!/^[A-Z0-9_]{4,32}$/.test(norm)) {
            sendJsonStatus(res, 400, { ok: false, error:
              "code must be 4-32 letters/numbers (hyphens ok)" });
            return;
          }
          display = norm;
        } else {
          /* generated: normal coin 16 chars, S coin 24 chars */
          display = genCode(currency === "sCoins" ? 24 : 16);
        }
        /* expiry: owner chooses days / hours / minutes (0 = never),
           or an absolute expiresAt timestamp */
        let expiresAt = null;
        const expMs = durationMs({
          days: d.expiryDays ?? d.expiresInDays,
          hours: d.expiryHours ?? d.expiresInHours,
          minutes: d.expiryMinutes ?? d.expiresInMinutes });
        if (expMs < 0) {
          sendJsonStatus(res, 400, { ok: false, error:
            "expiry days/hours/minutes must be 0 or more" });
          return;
        }
        if (expMs > 0) expiresAt = now() + expMs;
        else if (d.expiresAt) {
          const t = Math.floor(Number(d.expiresAt));
          if (!Number.isFinite(t) || t <= now()) {
            sendJsonStatus(res, 400, { ok: false,
              error: "expiresAt must be in the future" });
            return;
          }
          expiresAt = t;
        }
        const norm = normCode(display);
        const hash = sha256(norm);
        if (store.redeemCodes.some((e) => e && e.codeHash === hash)) {
          sendJsonStatus(res, 409, { ok: false,
            error: "this code already exists" });
          return;
        }
        const entry = { id: crypto.randomBytes(12).toString("hex"),
          codeHash: hash,
          hint: norm.slice(0, 2) + "••" + norm.slice(-2),
          currency, amount, repeatable, maxUses,
          uses: 0, redeemedBy: [], active: true, expiresAt,
          createdAt: now() };
        store.redeemCodes.push(entry);
        if (store.redeemCodes.length > 5000)
          store.redeemCodes = store.redeemCodes.slice(-5000);
        saveStore();
        audit("code_created", currency + " " + amount +
          (repeatable ? " repeatable" : " one-time") +
          (expiresAt ? " expires " + new Date(expiresAt).toISOString() : ""));
        /* plain code returned ONCE; only the hash is stored */
        sendJson(res, { ok: true, code: display,
          entry: redeemView(entry) });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/admin/pass-config" ||
      pathname === "/admin/spass" || pathname === "/admin/pass") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET") {
      const cfg = passConfig();
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        pass_config: cfg, config: cfg,
        known_items: Object.values(knownPassItems()) });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 65536, (d) => {
        const input = (d.pass_config && typeof d.pass_config === "object")
          ? d.pass_config
          : (d.config && typeof d.config === "object") ? d.config : d;
        const saved = savePassConfig(input);
        if (saved.error) {
          sendJsonStatus(res, 400, { ok: false, error: saved.error });
          return;
        }
        sendJson(res, { ok: true, version: VERSION, serverTime: now(),
          pass_config: saved.config, config: saved.config,
          season_reset: saved.season_reset,
          known_items: Object.values(knownPassItems()) });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/pass-config" && req.method === "GET") {
    /* public: game rewards render karne ke liye (progress me bhi
       pass_config aata hai); koi secret nahi hai isme. */
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      pass_config: passConfig() });
    return;
  }
  if (pathname === "/name-check") {
    /* nickname availability (live typing + bot-name check).
       WS name_check is hello-authenticated; HTTP is public
       (names are public in game) but IP rate-limited.
       GET ?name=X -> {available,reason,...}
       POST {names:[...]} -> {results:[...], taken:[...]} */
    if (!nameCheckRateOk(req)) {
      sendJsonStatus(res, 429, { ok: false,
        error: "too many checks" });
      return;
    }
    if (req.method === "GET") {
      const r = nicknameAvailability(query.get("name") || "", null);
      sendJson(res, Object.assign({ ok: true,
        serverTime: now() }, r));
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 16384, (d) => {
        const names = Array.isArray(d.names)
          ? d.names.slice(0, 200)
          : (d.name ? [d.name] : []);
        const results = names.map((n) =>
          nicknameAvailability(n, null));
        sendJson(res, { ok: true, serverTime: now(), results,
          taken: results.filter((r) => !r.available)
            .map((r) => r.name) });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false,
      error: "method not allowed" });
    return;
  }
  if (pathname === "/billboard-info" && req.method === "GET") {
    /* public: game polls this at boot/match load; refetch the
       photo only when updated_at differs from its cached copy */
    sendJson(res, billboardInfo());
    return;
  }
  if ((pathname === "/billboard-image" ||
      pathname === "/billboard.jpg" ||
      pathname === "/billboard.png") &&
      (req.method === "GET" || req.method === "HEAD")) {
    serveBillboardImage(req, res, query);
    return;
  }
  if (pathname === "/admin/billboard") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET") {
      sendJson(res, billboardInfo());
      return;
    }
    if (req.method === "POST") {
      handleBillboardUpload(req, res);
      return;
    }
    if (req.method === "DELETE") {
      try {
        sendJson(res, deleteBillboard());
      } catch (e) {
        noteFailure("error",
          "billboard delete failed: " + e.message);
        sendJsonStatus(res, 500, { ok: false,
          error: "could not remove photo on server" });
      }
      return;
    }
    sendJsonStatus(res, 405, { ok: false,
      error: "method not allowed" });
    return;
  }
  if (pathname === "/content-update" && req.method === "GET") {
    /* public: game boot par chhota update check karta hai */
    sendJson(res, contentUpdateView(query.get("have")));
    return;
  }
  if (pathname === "/content-update/pack" &&
      (req.method === "GET" || req.method === "HEAD")) {
    serveContentPack(req, res, query);
    return;
  }
  if (pathname === "/admin/content-update") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET") {
      sendJson(res, contentUpdateView(0));
      return;
    }
    if (req.method === "POST") {
      handleContentPackUpload(req, res, query);
      return;
    }
    if (req.method === "DELETE") {
      store.contentUpdate = null;
      saveStore();
      adminLog("info", "content update unpublished");
      sendJson(res, contentUpdateView(0));
      return;
    }
    sendJsonStatus(res, 405, { ok: false,
      error: "method not allowed" });
    return;
  }
  if (pathname === "/lobby-music-info" && req.method === "GET") {
    /* public: game polls this at boot/lobby entry; refetch the
       track only when updated_at differs from its cached copy */
    sendJson(res, lobbyMusicInfo());
    return;
  }
  if (pathname === "/lobby-music-file" &&
      (req.method === "GET" || req.method === "HEAD")) {
    serveLobbyMusicFile(req, res, query);
    return;
  }
  if (pathname === "/admin/lobby-music") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET") {
      sendJson(res, lobbyMusicInfo());
      return;
    }
    if (req.method === "POST") {
      handleLobbyMusicUpload(req, res, query);
      return;
    }
    if (req.method === "DELETE") {
      try {
        sendJson(res, deleteLobbyMusic());
      } catch (e) {
        noteFailure("error",
          "lobby music delete failed: " + e.message);
        sendJsonStatus(res, 500, { ok: false,
          error: "could not remove music on server" });
      }
      return;
    }
    sendJsonStatus(res, 405, { ok: false,
      error: "method not allowed" });
    return;
  }
  if (pathname === "/game-config" && req.method === "GET") {
    /* public player read; unsent scheduled mails hidden */
    const cfg = publicGameConfig();
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      game_config: cfg, config: cfg });
    return;
  }
  if (pathname === "/admin/game-config" ||
      pathname === "/admin/game-config/reset") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET" &&
        pathname === "/admin/game-config") {
      const cfg = gameConfig();
      sendJson(res, { ok: true, version: VERSION,
        serverTime: now(), game_config: cfg, config: cfg,
        sections: GameConfig.SECTIONS });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 262144, (d) => {
        if (pathname === "/admin/game-config/reset") {
          const sections = Array.isArray(d.sections)
            ? d.sections
            : (d.section ? [String(d.section)] : null);
          const r = resetGameConfigSections(sections);
          if (r.error) {
            sendJsonStatus(res, 422, { ok: false, error: r.error });
            return;
          }
          audit("game_config_reset", r.changed.join(","));
          sendJson(res, { ok: true, version: VERSION,
            serverTime: now(), game_config: r.config,
            config: r.config, reset: r.changed });
          return;
        }
        const input = (d.game_config &&
            typeof d.game_config === "object")
          ? d.game_config
          : (d.config && typeof d.config === "object")
            ? d.config : d;
        const saved = saveGameConfig(input);
        if (saved.error) {
          sendJsonStatus(res, 422, { ok: false,
            error: saved.error });
          return;
        }
        audit("game_config_saved", saved.changed.join(","));
        sendJson(res, { ok: true, version: VERSION,
          serverTime: now(), game_config: saved.config,
          config: saved.config, changed: saved.changed });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false,
      error: "method not allowed" });
    return;
  }
  if (pathname === "/admin/suspend" ||
      pathname === "/admin/unsuspend") {
    if (!adminGate(req, res)) return;
    if (req.method !== "POST") {
      sendJsonStatus(res, 405, { ok: false,
        error: "method not allowed" });
      return;
    }
    readJsonBody(req, res, 16384, (d) => {
      const uid = resolvePlayerUidInput(d.uid || "");
      if (!uid) {
        sendJsonStatus(res, 422, { ok: false,
          error: "valid uid required",
          message: "valid uid required" });
        return;
      }
      if (!accountByUid(uid) && !store.players[uid]) {
        sendJsonStatus(res, 404, { ok: false,
          error: "player not found" });
        return;
      }
      if (pathname === "/admin/unsuspend") {
        clearSuspend(uid); saveStore();
        audit("unsuspend", "uid " + uid);
        sendJson(res, Object.assign({ ok: true, uid },
          suspendFields(null),
          { player: adminPlayerView(uid, 20) }));
        return;
      }
      const parsed = parseSuspendUntil(d);
      if (parsed.error) {
        sendJsonStatus(res, 422, { ok: false,
          error: parsed.error });
        return;
      }
      const reason = String(d.reason || "").trim().slice(0, 200);
      const wasOnline = clients.has(uid);
      const s = setSuspend(uid, parsed.until, reason);
      const acc = accountByUid(uid);
      if (acc) recordHistory(acc, "suspended", reason);
      audit("suspend", "uid " + uid + " until " +
        new Date(parsed.until).toISOString() + " " + reason);
      sendJson(res, Object.assign({ ok: true, uid,
          disconnected: wasOnline },
        suspendFields(s),
        { suspend_remaining_ms: s
            ? Math.max(0, s.suspend_until - now()) : 0,
          player: adminPlayerView(uid, 20) }));
    });
    return;
  }
  if (pathname === "/admin/items") {
    if (!adminGate(req, res)) return;
    if (!Array.isArray(store.catalogItems)) store.catalogItems = [];
    if (req.method === "GET") {
      const items = store.catalogItems.map(itemView).reverse();
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        count: items.length, items });
      return;
    }
    if (req.method === "DELETE") {
      const id = String(query.get("id") || "");
      const before = store.catalogItems.length;
      store.catalogItems = store.catalogItems.filter((it) => it.id !== id);
      if (store.catalogItems.length === before) {
        sendJsonStatus(res, 404, { ok: false, error: "item not found" });
        return;
      }
      saveStore();
      adminLog("info", "catalog item deleted " + id.slice(0, 12));
      sendJson(res, { ok: true, deleted: id });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 16384, (d) => {
        const type = ITEM_TYPES.includes(d.type) ? d.type : null;
        const name = String(d.name || "").trim().slice(0, 80);
        const price = Math.floor(Number(d.price));
        const currency = REDEEM_CURRENCIES.includes(d.currency)
          ? d.currency : "coins";
        const rarity = ITEM_RARITIES.includes(d.rarity)
          ? d.rarity : "common";
        const modelUrl = cleanHttpUrl(d.modelUrl);
        const iconUrl = cleanHttpUrl(d.iconUrl);
        if (!type || !name || !Number.isFinite(price) ||
            price < 0 || price > 100000000 ||
            modelUrl === null || iconUrl === null) {
          sendJsonStatus(res, 400, { ok: false, error:
            "type, name, price>=0 and http(s) model/icon URLs required" });
          return;
        }
        const section = String(d.section || "").trim().slice(0, 40);
        const active = d.active !== false;
        const id = String(d.id || "").trim().slice(0, 64);
        let item = id
          ? store.catalogItems.find((it) => it && it.id === id) : null;
        if (item) {
          Object.assign(item, { type, name, modelUrl, iconUrl, price,
            currency, rarity, section, active, updatedAt: now() });
        } else {
          item = { id: crypto.randomBytes(12).toString("hex"),
            type, name, modelUrl, iconUrl, price, currency, rarity,
            section, active, createdAt: now(), updatedAt: now() };
          store.catalogItems.push(item);
          if (store.catalogItems.length > 2000)
            store.catalogItems = store.catalogItems.slice(-2000);
        }
        saveStore();
        adminLog("info", "catalog item saved " + type + " " + name);
        sendJson(res, { ok: true, item: itemView(item) });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }

  /* ---------- game control / events / player actions (v2.6.0) ---------- */
  if (pathname === "/game-status" && req.method === "GET") {
    /* public: game shows maintenance / notice / events on open */
    sendJson(res, gameStatusView());
    return;
  }
  if (pathname === "/events" && req.method === "GET") {
    const events = (Array.isArray(store.events) ? store.events : [])
      .map(eventView).filter((e) => e.live);
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      count: events.length, events });
    return;
  }
  if (pathname === "/rewards/claim" && req.method === "POST") {
    /* player claims admin mail rewards; needs account session
       or the device token that owns the UID */
    readJsonBody(req, res, 4096, (d) => {
      const uid = cleanUid(d.uid || "");
      if (!uid) {
        sendJsonStatus(res, 400, { ok: false, error: "valid uid required" });
        return;
      }
      const acc = d.session ? accountForSession(uid, String(d.session)) : null;
      const known = store.players[uid];
      const tokenOk = d.deviceToken && known && known.tokenHash &&
        String(d.deviceToken).length >= 24 &&
        known.tokenHash === sha256(String(d.deviceToken));
      if (!acc && !tokenOk) {
        sendJsonStatus(res, 401, { ok: false, error: "login required" });
        return;
      }
      if (banInfo(uid)) {
        sendJsonStatus(res, 403, { ok: false, error: "account banned" });
        return;
      }
      const pending = pendingRewards(uid);
      let coins = 0, sCoins = 0; const items = [], messages = [];
      for (const r of pending) {
        r.claimed = true; r.claimedAt = now(); r.read = true;
        if (r.currency === "coins") coins += r.amount || 0;
        if (r.currency === "sCoins" || r.currency === "granite")
          sCoins += r.amount || 0;
        if (r.itemId || r.itemName) {
          const granted = grantOwnedItem(uid, r.itemId,
            r.itemName, "MAIL", 1);
          items.push(granted.id);
        }
        if (r.message) messages.push(r.message);
      }
      if (coins || sCoins)
        grantReward(uid, { coins, granite: sCoins });
      if (acc && pending.length)
        recordHistory(acc, "admin_reward",
          "coins +" + coins + " sCoins +" + sCoins +
          (items.length ? " items " + items.join(",") : ""));
      saveStore();
      const bal = balanceView(uid);
      sendJson(res, { ok: true, claimed: pending.length,
        coins, sCoins, granite: sCoins, items, messages,
        balance: bal, balances: bal,
        creditedToAccount: true, serverTime: now() });
    });
    return;
  }
  if (pathname === "/admin/control") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET") {
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        control: gameControl(),
        status: gameStatusView(),
        online: clients.size, rooms: rooms.size,
        accounts: Object.keys(store.accounts).length,
        bans: Object.keys(store.bans || {}).filter((u) => banInfo(u)).length,
        audit: (store.audit || []).slice(-100).reverse() });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 16384, (d) => {
        const c = gameControl();
        const changed = [];
        if (d.maintenance && typeof d.maintenance === "object") {
          const m = d.maintenance;
          const ms = durationMs(m);
          if (ms < 0) {
            sendJsonStatus(res, 400, { ok: false,
              error: "maintenance days/hours/minutes must be 0 or more" });
            return;
          }
          c.maintenance.on = !!m.on;
          c.maintenance.message =
            String(m.message || "").trim().slice(0, 300);
          c.maintenance.until = (m.on && ms > 0) ? now() + ms : null;
          changed.push("maintenance " + (m.on ? "ON" : "OFF"));
          if (m.on) {
            /* maintenance kicks everyone online */
            clients.forEach((conn) => {
              try {
                send(conn, { t: "error", code: "maintenance",
                  msg: c.maintenance.message ||
                    "Server maintenance. Please try again later." });
                conn.close();
              } catch (e) { /* already gone */ }
            });
          }
        }
        if (d.features && typeof d.features === "object") {
          for (const k of ["matchmaking", "worldChat", "redeem", "store"])
            if (typeof d.features[k] === "boolean") {
              c.features[k] = d.features[k];
              changed.push(k + " " + (d.features[k] ? "ON" : "OFF"));
            }
        }
        if (d.notice && typeof d.notice === "object") {
          c.notice = {
            title: String(d.notice.title || "").trim().slice(0, 120),
            body: String(d.notice.body || "").trim().slice(0, 1000),
            active: !!d.notice.active };
          changed.push("notice " + (c.notice.active ? "ON" : "OFF"));
        }
        if (d.version && typeof d.version === "object") {
          c.version = {
            minVersion: String(d.version.minVersion || "").trim().slice(0, 24),
            forceUpdate: !!d.version.forceUpdate,
            message: String(d.version.message || "").trim().slice(0, 300) };
          changed.push("version control");
        }
        if (d.rewards && typeof d.rewards === "object") {
          const cm = Number(d.rewards.coinMultiplier);
          const xm = Number(d.rewards.xpMultiplier);
          if (Number.isFinite(cm) && cm >= 0 && cm <= 100)
            c.rewards.coinMultiplier = cm;
          if (Number.isFinite(xm) && xm >= 0 && xm <= 100)
            c.rewards.xpMultiplier = xm;
          changed.push("reward multipliers");
        }
        if (!changed.length) {
          sendJsonStatus(res, 400, { ok: false,
            error: "nothing to change" });
          return;
        }
        saveStore();
        audit("control", changed.join(", "));
        sendJson(res, { ok: true, control: c, changed });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/admin/events") {
    if (!adminGate(req, res)) return;
    if (!Array.isArray(store.events)) store.events = [];
    if (req.method === "GET") {
      const events = store.events.map(eventView).reverse();
      sendJson(res, { ok: true, version: VERSION, serverTime: now(),
        count: events.length, events });
      return;
    }
    if (req.method === "DELETE") {
      const id = String(query.get("id") || "");
      const before = store.events.length;
      store.events = store.events.filter((e) => e.id !== id);
      if (store.events.length === before) {
        sendJsonStatus(res, 404, { ok: false, error: "event not found" });
        return;
      }
      saveStore(); audit("event_deleted", id.slice(0, 12));
      sendJson(res, { ok: true, deleted: id });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 16384, (d) => {
        /* toggle: {id, active} */
        if (d.id && typeof d.active === "boolean" && !d.title) {
          const e = store.events.find((x) => x && x.id === String(d.id));
          if (!e) {
            sendJsonStatus(res, 404, { ok: false, error: "event not found" });
            return;
          }
          e.active = d.active; saveStore();
          audit(d.active ? "event_enabled" : "event_disabled", e.title);
          sendJson(res, { ok: true, event: eventView(e) });
          return;
        }
        const title = String(d.title || "").trim().slice(0, 120);
        if (!title) {
          sendJsonStatus(res, 400, { ok: false, error: "title required" });
          return;
        }
        const startMs = durationMs({ days: d.startInDays,
          hours: d.startInHours, minutes: d.startInMinutes });
        const durMs = durationMs(d);
        if (startMs < 0 || durMs < 0) {
          sendJsonStatus(res, 400, { ok: false,
            error: "event days/hours/minutes must be 0 or more" });
          return;
        }
        const startsAt = startMs > 0 ? now() + startMs : now();
        const endsAt = durMs > 0 ? startsAt + durMs : null;
        const id = String(d.id || "").trim().slice(0, 64);
        let e = id ? store.events.find((x) => x && x.id === id) : null;
        const fields = { title,
          body: String(d.body || "").trim().slice(0, 1000),
          reward: String(d.reward || "").trim().slice(0, 200),
          startsAt, endsAt, active: d.active !== false };
        if (e) Object.assign(e, fields);
        else {
          e = Object.assign({ id: crypto.randomBytes(12).toString("hex"),
            createdAt: now() }, fields);
          store.events.push(e);
          if (store.events.length > 200)
            store.events = store.events.slice(-200);
        }
        saveStore(); audit("event_saved", title);
        sendJson(res, { ok: true, event: eventView(e) });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/admin/audit" && req.method === "GET") {
    if (!adminGate(req, res)) return;
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      audit: (store.audit || []).slice(-200).reverse() });
    return;
  }
  if (pathname === "/admin/player-action" && req.method === "POST") {
    if (!adminGate(req, res)) return;
    readJsonBody(req, res, 16384, (d) => {
      const uid = resolvePlayerUidInput(d.uid || "");
      const action = String(d.action || "").trim();
      if (!uid || !action) {
        sendJsonStatus(res, 400, { ok: false,
          error: "uid and action required",
          message: "uid and action required" });
        return;
      }
      const acc = accountByUid(uid);
      const known = store.players[uid];
      if (!acc && !known && action !== "unban" &&
          action !== "unsuspend") {
        sendJsonStatus(res, 404, { ok: false,
          error: "player not found",
          message: "player not found" });
        return;
      }
      const reason = String(d.reason || "").trim().slice(0, 200);
      const ms = durationMs(d);
      const amount = Math.floor(Number(d.amount));
      const currency = d.currency === "granite" ? "sCoins"
        : REDEEM_CURRENCIES.includes(d.currency)
          ? d.currency : "coins";
      const done = (extra) => {
        saveStore();
        audit(action, "uid " + uid +
          (extra && extra.detail ? " " + extra.detail : ""));
        sendJson(res, Object.assign({ ok: true, uid, action,
          player: adminPlayerView(uid, 20) }, extra || {}));
      };
      const bad = (code, error) =>
        sendJsonStatus(res, code,
          { ok: false, error, message: error });
      switch (action) {
        case "ban": {
          if (ms < 0) return bad(400, "ban days/hours/minutes must be 0 or more (0 = permanent)");
          if (!store.bans) store.bans = {};
          store.bans[uid] = { reason, at: now(),
            until: ms > 0 ? now() + ms : null };
          if (acc) { acc.sessions = {}; recordHistory(acc, "banned", reason); }
          const conn = clients.get(uid);
          if (conn) {
            try {
              send(conn, { t: "error", code: "banned",
                msg: banMessage(store.bans[uid]) });
              conn.close();
            } catch (e) { /* already gone */ }
          }
          return done({ banned: true, disconnected: !!conn,
            until: store.bans[uid].until, detail: reason });
        }
        case "unban": {
          if (store.bans) delete store.bans[uid];
          if (acc) recordHistory(acc, "unbanned", "");
          return done({ banned: false });
        }
        case "suspend": {
          const parsed = parseSuspendUntil(d);
          if (parsed.error) return bad(422, parsed.error);
          const wasOnline = clients.has(uid);
          const s = setSuspend(uid, parsed.until, reason);
          if (acc) recordHistory(acc, "suspended", reason);
          return done(Object.assign(suspendFields(s), {
            disconnected: wasOnline,
            suspend_remaining_ms: s
              ? Math.max(0, s.suspend_until - now()) : 0,
            detail: reason }));
        }
        case "unsuspend": {
          clearSuspend(uid);
          if (acc) recordHistory(acc, "unsuspended", "");
          return done(Object.assign(suspendFields(null),
            { suspend_remaining_ms: 0 }));
        }
        case "mute": {
          if (ms < 0) return bad(400, "mute days/hours/minutes must be 0 or more (0 = permanent)");
          if (!store.mutes) store.mutes = {};
          store.mutes[uid] = { reason, at: now(),
            until: ms > 0 ? now() + ms : null };
          return done({ muted: true, until: store.mutes[uid].until,
            detail: reason });
        }
        case "unmute": {
          if (store.mutes) delete store.mutes[uid];
          return done({ muted: false });
        }
        case "kick": {
          const conn = clients.get(uid);
          if (!conn) {
            audit(action, "uid " + uid + " was offline");
            return sendJson(res, { ok: false, uid, action,
              kicked: false, disconnected: false,
              error: "player is offline",
              message: "player is offline",
              detail: "was offline",
              player: adminPlayerView(uid, 20) });
          }
          disconnectPlayer(uid, { t: "error", code: "kicked",
            msg: reason || "Kicked by admin." });
          return done({ kicked: true, disconnected: true,
            detail: reason });
        }
        case "give":
        case "take":
        case "set": {
          if (d.currency !== undefined &&
              !["coins", "sCoins", "granite"].includes(d.currency))
            return bad(400,
              "currency must be coins, sCoins or granite");
          if (!Number.isFinite(amount) || amount < 0 || amount > 100000000)
            return bad(400, "amount must be 0-100000000");
          const delta = action === "take" ? -amount : amount;
          /* real store.balances, works with no cloud save */
          const adj = adjustBalance(uid, currency, delta,
            action === "set" ? amount : null);
          recordHistoryUid(uid, "admin_" + action,
            currency + " " + (action === "set" ? "= " : delta >= 0 ? "+" : "") +
            (action === "set" ? amount : delta) +
            " -> " + adj.balance);
          const conn = clients.get(uid);
          if (conn) {
            send(conn, { t: "admin_currency",
              currency, balance: adj.balance,
              balances: adj.balances });
            sendProgress(conn);
          }
          return done({ balance: adj.balance,
            balances: adj.balances,
            coins: adj.balances.coins,
            granite: adj.balances.granite,
            sCoins: adj.balances.granite, currency,
            detail: currency + " -> " + adj.balance });
        }
        case "grant_item": {
          const itemId = String(d.itemId || "").trim().slice(0, 120);
          const itemName = String(d.itemName || "").trim().slice(0, 120);
          if (!itemId && !itemName)
            return bad(400, "itemId or itemName required");
          const meta = resolveItem(itemId, itemName);
          const entry = queueReward(uid, {
            currency: null, amount: 0,
            itemId: meta.id, itemName: meta.name,
            itemSection: meta.section,
            title: reason || "Admin item",
            body: meta.name,
            message: reason || "Admin item" });
          recordHistoryUid(uid, "admin_item", meta.name);
          const conn = clients.get(uid);
          if (conn) send(conn, { t: "notice",
            msg: "You received " + meta.name + " — check Mail" });
          return done({ queued: true, mailId: entry.id,
            item: { id: meta.id, name: meta.name,
              section: meta.section },
            item_id: meta.id, item_name: meta.name,
            detail: meta.name });
        }
        case "send_mail": {
          if (d.currency !== undefined &&
              !["coins", "sCoins", "granite"].includes(d.currency))
            return bad(400,
              "currency must be coins, sCoins or granite");
          const message = String(d.message || "").trim().slice(0, 500);
          if (!message && !(amount > 0))
            return bad(400, "message or coin amount required");
          const rawItemId =
            String(d.itemId || "").trim().slice(0, 120);
          const rawItemName =
            String(d.itemName || "").trim().slice(0, 120);
          const meta = (rawItemId || rawItemName)
            ? resolveItem(rawItemId, rawItemName) : null;
          const entry = queueReward(uid, {
            currency: amount > 0 ? currency : null,
            amount: amount > 0 ? amount : 0,
            itemId: meta ? meta.id : null,
            itemName: meta ? meta.name : null,
            itemSection: meta ? meta.section : null,
            title: String(d.title || "").trim().slice(0, 120) ||
              message.split("\n")[0].slice(0, 120) || "Admin mail",
            body: message,
            message });
          return done({ mailId: entry.id, detail: message.slice(0, 80) });
        }
        case "rename": {
          const claimed = tryClaimName(d.name || "", uid);
          if (!claimed.ok)
            return sendJsonStatus(res,
              claimed.code === "name_taken" ? 409 : 400,
              { ok: false, code: claimed.code,
                error: claimed.msg });
          const final = claimed.name;
          if (store.players[uid]) store.players[uid].name = final;
          if (acc) acc.name = final;
          const conn = clients.get(uid);
          if (conn) { conn.name = final;
            send(conn, { t: "name_result", ok: true, name: final, msg: "" }); }
          return done({ name: final, detail: final });
        }
        case "logout_all": {
          if (acc) acc.sessions = {};
          const disconnected = disconnectPlayer(uid,
            { t: "error", code: "logged_out",
              msg: "Logged out by admin." });
          return done({ disconnected,
            detail: "sessions cleared" });
        }
        case "reset_progress": {
          resetPlayerProgress(uid);
          recordHistoryUid(uid, "admin_reset_progress", reason);
          return done({ reset: true,
            balance: balanceView(uid),
            balances: balanceView(uid), detail: reason });
        }
        case "delete_account": {
          const disconnected = deletePlayerData(uid);
          saveStore();
          audit(action, "uid " + uid);
          return sendJson(res, { ok: true, uid, action,
            deleted: true, disconnected });
        }
        default:
          return bad(400, "unknown action: " + action);
      }
    });
    return;
  }
  if (pathname === "/admin/stats") {
    if (!adminReadGate(req, res)) return;
    sendJson(res, adminStats()); return;
  }
  if (pathname === "/admin/players") {
    if (!adminReadGate(req, res)) return;
    /* ?search=<gaming_uid|nickname|username|uid substring>
       (alias ?q=) and ?sort=oldest|newest, both optional */
    sendJson(res, adminPlayers({
      search: query.get("search") || query.get("q") || "",
      sort: String(query.get("sort") || "").toLowerCase()
    })); return;
  }
  if (pathname === "/admin/player") {
    if (!adminReadGate(req, res)) return;
    const uid = resolvePlayerUidInput(query.get("uid") || "");
    const view = uid ? adminPlayerView(uid, HISTORY_CAP) : null;
    if (!view) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false,
        error: "player not found", message: "player not found",
        serverTime: now() }));
      return;
    }
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      player: view });
    return;
  }
  if (pathname === "/admin/match") {
    if (!adminReadGate(req, res)) return;
    /* ?id=CF-XXXXXX — ek match ki poori history; bina id
       ke aakhri 50 match ki list (naye pehle). */
    const id = String(query.get("id") || "").toUpperCase().trim();
    const hist = store.matchHistory || {};
    if (id) {
      const h = hist[id];
      if (!h) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false,
          error: "match not found", message: "match not found",
          serverTime: now() }));
        return;
      }
      sendJson(res, { ok: true, version: VERSION,
        serverTime: now(), match: h });
      return;
    }
    const list = Object.values(hist)
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      .slice(0, 50);
    sendJson(res, { ok: true, version: VERSION,
      serverTime: now(), count: list.length, matches: list });
    return;
  }
  /* Crash reports (boss order 1 Jan 2027 raat): game agle
     boot par pichle crash ka record yahan bhejta hai
     (POST /crash-report, naam/email kabhi nahi; uid
     2 Jan 2027 se aata hai taaki Admin Player Data me
     player ki crash history dikhe, privacy policy me
     likha hai — server sirf whitelist field rakhta hai), Admin
     app GET /admin/crashes se padhta hai. Asli stack
     trace Firebase Crashlytics console me hai; ye usi
     crash ki game-haalat wali copy hai. */
  if (pathname === "/crash-report" && req.method === "POST") {
    let body = "", tooBig = false;
    req.on("data", (c) => { body += c;
      /* stack trace + godot log ke saath bada payload */
      if (body.length > 65536) { tooBig = true; req.destroy(); } });
    req.on("end", () => {
      if (tooBig) return;
      let d = null;
      try { d = JSON.parse(body || "{}"); } catch (e) {}
      if (!d || typeof d !== "object") {
        sendJsonStatus(res, 400, { ok: false, error: "bad json" });
        return;
      }
      const str = (v, n) => String(v == null ? "" : v).slice(0, n);
      const num = (v) => Number.isFinite(Number(v)) ? Number(v) : -1;
      /* Auto report duplicate rok: ek journal ek hi baar
         (boot par dobara try ho to dusri copy nahi). */
      const journalId = pdClean(d.journalId, 60);
      if (journalId) {
        const dup = store.bugReports.find((r) =>
          r.journalId === journalId);
        if (dup) {
          sendJson(res, { ok: true, id: dup.id,
            duplicate: true });
          return;
        }
      }
      const rec = {
        id: crypto.randomBytes(8).toString("hex"),
        receivedAt: now(),
        crashUnix: num(d.crash_unix),
        uid: str(d.uid, 80),
        matchId: str(d.match_id, 16),
        gameVersion: str(d.game_version, 16),
        mode: str(d.mode, 16), arena: str(d.arena, 32),
        scene: str(d.scene, 64),
        matchSec: num(d.match_sec), shots: num(d.shots),
        quality: str(d.quality, 16),
        fpsSet: str(d.fps_set, 8), fpsNow: num(d.fps_now),
        renderScale: num(d.render_scale),
        shed: num(d.shed), thermal: !!d.thermal,
        availMb: num(d.avail_mb), totalMb: num(d.total_mb),
        pssMb: num(d.pss_mb), lowMem: num(d.low_mem),
        videoMb: num(d.video_mb), texMb: num(d.tex_mb),
        nodes: num(d.nodes), objects: num(d.objects),
        resources: num(d.resources),
        deviceModel: str(d.device_model, 64),
        osVersion: str(d.os_version, 32),
        serverId: str(d.server_id, 16),
        record: str(d.record, 2000),
        breadcrumbs: Array.isArray(d.breadcrumbs)
          ? d.breadcrumbs.slice(-50).map((b) => str(b, 200)) : [],
        /* Asal stack trace (apna native/Java handler,
           2 Jan 2027) + Godot error log ki aakhri lines. */
        stackTrace: str(d.stack_trace, 12000),
        godotLog: str(d.godot_log, 6000)
      };
      if (!Array.isArray(store.crashReports))
        store.crashReports = [];
      /* Wahi crash dobara na jude (crashUnix+matchId). */
      const dup = store.crashReports.some((r) =>
        r.crashUnix === rec.crashUnix && rec.crashUnix > 0 &&
        r.matchId === rec.matchId);
      if (!dup) {
        store.crashReports.push(rec);
        if (store.crashReports.length > 500)
          store.crashReports = store.crashReports.slice(-500);
        saveStore();
        adminLog("warn", "crash report " + rec.matchId +
          " " + rec.mode + "/" + rec.arena +
          " sec=" + rec.matchSec);
      }
      sendJson(res, { ok: true, duplicate: dup });
    });
    req.on("error", () => {});
    return;
  }
  if (pathname === "/admin/crashes") {
    if (!adminReadGate(req, res)) return;
    const q = String(query.get("search") || query.get("q") || "")
      .toUpperCase().trim();
    let list = (store.crashReports || []).slice().reverse();
    if (q) list = list.filter((r) =>
      (r.matchId || "").toUpperCase().includes(q) ||
      (r.mode || "").toUpperCase().includes(q) ||
      (r.arena || "").toUpperCase().includes(q) ||
      (r.deviceModel || "").toUpperCase().includes(q));
    list = list.slice(0, 100);
    sendJson(res, { ok: true, version: VERSION,
      serverTime: now(), count: list.length, crashes: list });
    return;
  }
  if (pathname === "/admin/logs") {
    if (!adminReadGate(req, res)) return;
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
    if (!adminReadGate(req, res)) return;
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
      /* Default khaali: pehle "4.3.0" (Godot version) pada tha,
         game 1.6.8 hai — koi client ise padhe to hamesha
         force-update loop. Asal latest env se hi aayega. */
      latestVersion: process.env.LATEST_GAME_VERSION || "",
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

  if (pathname === "/servers" && req.method === "GET") {
    /* public: game server list padhta hai (sirf naam+URL, no secret) */
    const mode = serverMode();
    sendJson(res, { ok: true, version: VERSION, serverTime: now(),
      mode: mode.mode, manualId: mode.manualId,
      servers: serverList().filter((x) => x.enabled !== false)
        .map(serverView) });
    return;
  }
  if (pathname === "/admin/push") {
    if (!adminGate(req, res)) return;
    v27Store();
    if (req.method === "GET") {
      sendJson(res, { ok: true,
        registered: Object.keys(store.fcmTokens).length,
        queued: (store.pushQueue || [])
          .filter((x) => !x.sent && !x.done).length,
        online: clients.size,
        offlineRegistered: Object.keys(store.fcmTokens)
          .filter((u) => !clients.has(u)).length,
        delivery: Fcm.configured() ? "fcm"
          : "queued_only_no_fcm_credential",
        fcmConfigured: Fcm.configured() });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 4096, (d) => {
        const title = String(d.title || "").trim().slice(0, 80);
        const body = String(d.body || d.message || "").trim().slice(0, 300);
        if (!title || !body) {
          sendJsonStatus(res, 400, { ok: false,
            error: "title and message required" });
          return;
        }
        const target = resolvePushTarget(
          d.target ?? d.uid ?? d.gaming_uid ?? d.name ?? "all");
        if (target === "") {
          sendJsonStatus(res, 404, { ok: false,
            error: "player not found" });
          return;
        }
        let queued = 0, onlineNotified = 0;
        const uids = target ? [target]
          : [...new Set([...Object.keys(store.fcmTokens),
              ...clients.keys()])];
        for (const uid of uids) {
          const r = pushNotify(uid, title, body);
          if (r.queued) queued++;
          if (r.online) onlineNotified++;
        }
        audit("admin_push", (target || "all") + " q=" + queued);
        const tAcc = target ? accountByUid(target) : null;
        sendJson(res, { ok: true, target: target || "all",
          uid: target || null,
          gaming_uid: target ? gamingUidOf(target) : null,
          name: target ? ((tAcc && (tAcc.name || tAcc.username)) ||
            (store.players[target] || {}).name || null) : null,
          queued, onlineNotified,
          offlineQueued: uids.filter((u) => !clients.has(u) &&
            store.fcmTokens[u]).length,
          delivery: Fcm.configured() ? "fcm"
            : "queued_only_no_fcm_credential",
          fcmConfigured: Fcm.configured(),
          registered: Object.keys(store.fcmTokens).length });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/admin/servers") {
    if (!adminGate(req, res)) return;
    if (req.method === "GET") {
      const mode = serverMode();
      sendJson(res, { ok: true, mode: mode.mode,
        manualId: mode.manualId,
        servers: serverList().map(serverView) });
      return;
    }
    if (req.method === "DELETE") {
      const id = String(query.get("id") || "");
      const before = serverList().length;
      store.servers = serverList().filter((x) => x.id !== id);
      if (store.servers.length === before) {
        sendJsonStatus(res, 404, { ok: false, error: "server not found" });
        return;
      }
      const mode = serverMode();
      saveStore(); audit("server_delete", id);
      sendJson(res, { ok: true, deleted: id, mode: mode.mode,
        manualId: mode.manualId,
        servers: store.servers.map(serverView) });
      return;
    }
    if (req.method === "POST") {
      readJsonBody(req, res, 4096, (d) => {
        if (d.action === "set_mode") {
          const mode = String(d.mode || "");
          if (!["auto", "manual", "off"].includes(mode)) {
            sendJsonStatus(res, 400, { ok: false,
              error: "mode must be auto, manual or off" });
            return;
          }
          let manualId = serverMode().manualId || "";
          if (mode === "manual") {
            const item = serverList().find(
              (x) => x.id === String(d.id || ""));
            if (!item || item.enabled === false) {
              sendJsonStatus(res, 400, { ok: false,
                error: "manual mode needs an enabled server id" });
              return;
            }
            manualId = item.id;
          }
          store.serverMode = { mode, manualId };
          saveStore(); audit("server_mode", mode + " " + manualId);
          if (mode === "off") {
            /* Live notice: jo player game me hai use bata kar
               connection band — agla boot/connect bhi rukega. */
            clients.forEach((c) => {
              send(c, { t: "error", code: "maintenance",
                msg: "Server is off. Please try again later." });
              try { c.close(); } catch (e) {}
            });
          }
          sendJson(res, { ok: true, mode, manualId,
            servers: serverList().map(serverView) });
          return;
        }
        if (d.action === "toggle" || d.action === "disable" ||
            d.action === "enable") {
          const item = serverList().find((x) => x.id === String(d.id || ""));
          if (!item) {
            sendJsonStatus(res, 404, { ok: false, error: "server not found" });
            return;
          }
          item.enabled = d.action === "enable" ? true
            : d.action === "disable" ? false : item.enabled === false;
          const mode = serverMode();
          saveStore(); audit("server_toggle", item.id + " " + item.enabled);
          sendJson(res, { ok: true, server: serverView(item),
            mode: mode.mode, manualId: mode.manualId,
            servers: serverList().map(serverView) });
          return;
        }
        const name = String(d.name || "").trim().slice(0, 40);
        const url = cleanServerUrl(d.url);
        if (!name || !url) {
          sendJsonStatus(res, 400, { ok: false,
            error: "name and https URL required" });
          return;
        }
        if (serverList().some((x) => x.url === url)) {
          sendJsonStatus(res, 409, { ok: false,
            error: "server already in list" });
          return;
        }
        /* Pehle test, sahi jawab aaye tabhi save. */
        testServerUrl(url, (okTest) => {
          if (!okTest && d.force !== true) {
            sendJsonStatus(res, 422, { ok: false,
              error: "test failed: server did not answer /health" });
            return;
          }
          const item = { id: crypto.randomBytes(8).toString("hex"),
            name, url, enabled: true, addedAt: now() };
          serverList().push(item);
          saveStore(); audit("server_add", name + " " + url);
          const mode = serverMode();
          sendJson(res, { ok: true, tested: okTest,
            server: serverView(item), mode: mode.mode,
            manualId: mode.manualId,
            servers: serverList().map(serverView) });
        });
      });
      return;
    }
    sendJsonStatus(res, 405, { ok: false, error: "method not allowed" });
    return;
  }
  if (pathname === "/health") {
    /* admin server-list ping is measured client-side against
       this endpoint: keep it uncached (no false-fast cached
       reply / stale counts) and expose resource timing
       cross-origin. Body stays small + synchronous. */
    res.writeHead(200, { "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Timing-Allow-Origin": "*" });
    res.end(JSON.stringify({
      ok: true, game: "last-zone", role: ROLE, version: VERSION,
      caps: CAPS, rooms: rooms.size, playersOnline: clients.size,
      accounts: Object.keys(store.accounts).length,
      maintenance: maintenanceOn(),
      redeemCodes: Array.isArray(store.redeemCodes)
        ? store.redeemCodes.length : 0,
      catalogItems: Array.isArray(store.catalogItems)
        ? store.catalogItems.length : 0,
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
  try { flushPushQueue(); } catch (e) {} /* offline push retry */
  console.log(`LAST ZONE ${ROLE} server on ws://${HOST}:${PORT}  health http://${HOST}:${PORT}/health`);
  /* Admin writes (suspend/ban/messages/...) need ADMIN_TOKEN env on
     the host; without it every admin write returns 503. Warn loudly
     at boot (never print the value) so host logs show the cause. */
  if (!process.env.ADMIN_TOKEN)
    console.log("WARNING: ADMIN_TOKEN env is NOT set — all admin " +
      "write actions (suspend/ban/messages/...) will fail with 503. " +
      "Set ADMIN_TOKEN in the host variables (Railway: service -> " +
      "Variables) to the same token saved in the GRENYTE Admin app, " +
      "then redeploy/restart.");
});
