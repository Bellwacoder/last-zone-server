"use strict";
/* ============================================================
   CliffFall game config (admin editors) — one config object,
   persisted by server.js in store.gameConfig.
   Defaults = current game values:
   - missions: server MISSIONS + game missions.gd titles/rewards
   - weapons: game loot_table.gd dmg/mag; fire_rate = shots/sec
     from match.gd fire cooldown by category (AR/SMG/LMG 0.11s,
     SHOTGUN 0.85, SNIPER 1.4, DMR 0.35, PISTOL 0.28,
     CROSSBOW 1.6, melee 1); reload_time 1.6s (match.gd)
   - heal: loot_table.gd HEALTH; grenade: grenade_system.gd
   - granitePacks: s_currency.gd packs + bonus tab
   - airdrop 4/match first at 75s (match.gd AIRDROP_TIMES),
     bots 69 (Classic kul 70; Quick 40/Longshot 30 mode cap se), spawns vehicles 30-40 (mid 35) / horses 8
   - matchReward/rank: server match_result formula mapped to
     schema (participation 50 coins, kill 20, win 200 ~ old
     placement term at #1, top10 100; rank kill 10, win 100,
     top10 91 ~ old 101-placement; xp was 0 before)
   - welcome/nameChange/dailyLogin: no prior system, defaults
     keep current behaviour (0 / 0 / off) except dailyLogin
     rewards (new, modest ladder). referral asal system hai
     (boss 2 Jan 2027): default dono ko 500 coins.
   ============================================================ */

const SECTIONS = ["missions", "storeSale", "granitePacks",
  "dailyLogin", "matchReward", "rank", "weapons", "heal",
  "zone", "airdrop", "bots", "spawns", "loot", "banner",
  "loadingTips", "modes", "welcome", "nameChange",
  "scheduledMails", "features", "vehicleStats", "character",
  "grenade", "referral", "matchmaking", "spawnIsland", "xpCurve",
  "emoteStore", "leavePenalty", "socialLinks"];

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function defaultGameConfig() {
  return {
    missions: [
      { id: "daily_0", title: "PLAY 1 BATTLE ROYALE MATCH", desc: "", target: 1, reward_coins: 0, reward_xp: 0, period: "daily", reward_granite: 0, stat: "matchesDay" },
      { id: "daily_1", title: "DEAL 1,000 DAMAGE", desc: "", target: 1000, reward_coins: 0, reward_xp: 0, period: "daily", reward_granite: 0, stat: "damageDay" },
      { id: "daily_2", title: "ELIMINATE 5 ENEMIES", desc: "", target: 5, reward_coins: 0, reward_xp: 0, period: "daily", reward_granite: 0, stat: "killsDay" },
      { id: "daily_3", title: "SURVIVE FOR 20 MINUTES", desc: "", target: 20, reward_coins: 0, reward_xp: 0, period: "daily", reward_granite: 0, stat: "surviveDay" },
      { id: "daily_4", title: "LOGIN TO THE GAME", desc: "", target: 1, reward_coins: 0, reward_xp: 0, period: "daily", reward_granite: 0, stat: "loginsDay" },
      { id: "weekly_0", title: "WIN 3 BATTLE ROYALE MATCHES", desc: "", target: 3, reward_coins: 0, reward_xp: 0, period: "weekly", reward_granite: 0, stat: "winsWeek" },
      { id: "weekly_1", title: "DEAL 10,000 TOTAL DAMAGE", desc: "", target: 10000, reward_coins: 0, reward_xp: 0, period: "weekly", reward_granite: 0, stat: "damageWeek" },
      { id: "weekly_2", title: "ELIMINATE 25 ENEMIES", desc: "", target: 25, reward_coins: 0, reward_xp: 0, period: "weekly", reward_granite: 0, stat: "killsWeek" },
      { id: "weekly_3", title: "PLAY 10 SQUAD MATCHES", desc: "", target: 10, reward_coins: 0, reward_xp: 0, period: "weekly", reward_granite: 0, stat: "squadWeek" },
      { id: "weekly_4", title: "REVIVE 5 TEAMMATES", desc: "", target: 5, reward_coins: 0, reward_xp: 0, period: "weekly", reward_granite: 0, stat: "revivesWeek" },
      { id: "ach_0", title: "SHARPSHOOTER III", desc: "LAND 100 HEADSHOT ELIMINATIONS", target: 100, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "headshots" },
      { id: "ach_1", title: "VETERAN II", desc: "DEAL 50,000 TOTAL DAMAGE", target: 50000, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "damage" },
      { id: "ach_2", title: "CHAMPION II", desc: "WIN 25 BATTLE ROYALE MATCHES", target: 25, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "wins" },
      { id: "ach_3", title: "SURVIVOR IV", desc: "SURVIVE 500 MINUTES TOTAL", target: 500, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "surviveMin" },
      { id: "ach_4", title: "TEAM PLAYER I", desc: "PLAY 10 MATCHES WITH SQUAD", target: 10, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "squadMatches" },
      { id: "event_0", title: "WIN 1 BATTLE ROYALE MATCH", desc: "", target: 1, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "wins" },
      { id: "event_1", title: "ELIMINATE 15 ENEMIES WITH RIFLES", desc: "", target: 15, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "rifleKills" },
      { id: "event_2", title: "FINISH TOP 10 IN 5 MATCHES", desc: "", target: 5, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "top10" },
      { id: "event_3", title: "PLAY 3 DEATHMATCH ROUNDS", desc: "", target: 3, reward_coins: 0, reward_xp: 0, period: "event", reward_granite: 0, stat: "dmRounds" }
    ],
    storeSale: { discount_percent: 0, ends_at: null, tags: {}, order: [] },
    granitePacks: [
      { id: "pack_199", granite: 199, bonus: 0 },
      { id: "pack_1099", granite: 1099, bonus: 100 },
      { id: "pack_2299", granite: 2299, bonus: 300 },
      { id: "pack_12499", granite: 12499, bonus: 2500 }
    ],
    dailyLogin: [
      { day: 1, coins: 0, granite: 0, item_id: "" },
      { day: 2, coins: 0, granite: 0, item_id: "" },
      { day: 3, coins: 0, granite: 0, item_id: "" },
      { day: 4, coins: 0, granite: 0, item_id: "" },
      { day: 5, coins: 0, granite: 0, item_id: "" },
      { day: 6, coins: 0, granite: 0, item_id: "" },
      { day: 7, coins: 0, granite: 0, item_id: "" }
    ],
    xpCurve: { base: 100, growth: 50, max_level: 100 },
    matchReward: { win_coins: 270, win_xp: 150, kill_coins: 20,
      kill_xp: 10, top10_coins: 80, top10_xp: 50,
      participation_coins: 50, participation_xp: 30 },
    /* Rank points (owner 31 Dec 2026): Ranked Classic me
       placement + kills se points badhte/ghat-te hain, rank
       Rookie I .. Legend III -> CLIFF KING (rank_system.js).
       70 player field: #1 +50, #2-4 +35, #5-7 +25,
       #8-18 +12, #19-35 -5, #36-53 -12, #54-70 -20,
       har kill +3. Admin se badle. */
    rank: { win_points: 50, kill_points: 3, top5_points: 35,
      top10_points: 25, top25_points: 12, mid_points: -5,
      low_points: -12, bottom_points: -20,
      season_end: null, reset_requested: false },
    weapons: {
      ak47: { damage: 98, fire_rate: 9.09, mag_size: 30, reload_time: 1.6 },
      m4a1: { damage: 82, fire_rate: 9.09, mag_size: 30, reload_time: 1.6 },
      scar_l: { damage: 82, fire_rate: 9.09, mag_size: 30, reload_time: 1.6 },
      hk416: { damage: 82, fire_rate: 9.09, mag_size: 30, reload_time: 1.6 },
      aug: { damage: 86, fire_rate: 9.09, mag_size: 30, reload_time: 1.6 },
      p90: { damage: 78, fire_rate: 9.09, mag_size: 50, reload_time: 1.6 },
      mp5: { damage: 66, fire_rate: 9.09, mag_size: 32, reload_time: 1.6 },
      vector: { damage: 68, fire_rate: 9.09, mag_size: 33, reload_time: 1.6 },
      uzi: { damage: 52, fire_rate: 9.09, mag_size: 25, reload_time: 1.6 },
      benelli_m4: { damage: 48, fire_rate: 1.18, mag_size: 7, reload_time: 1.6 },
      remington_870: { damage: 48, fire_rate: 1.18, mag_size: 5, reload_time: 1.6 },
      spas12: { damage: 44, fire_rate: 1.18, mag_size: 8, reload_time: 1.6 },
      awm: { damage: 210, fire_rate: 0.71, mag_size: 5, reload_time: 1.6 },
      barrett_m82: { damage: 200, fire_rate: 0.71, mag_size: 5, reload_time: 1.6 },
      m24: { damage: 158, fire_rate: 0.71, mag_size: 5, reload_time: 1.6 },
      dragunov: { damage: 116, fire_rate: 2.86, mag_size: 10, reload_time: 1.6 },
      sr25: { damage: 106, fire_rate: 2.86, mag_size: 20, reload_time: 1.6 },
      vss: { damage: 82, fire_rate: 2.86, mag_size: 20, reload_time: 1.6 },
      m249: { damage: 88, fire_rate: 9.09, mag_size: 100, reload_time: 1.6 },
      pkm: { damage: 98, fire_rate: 9.09, mag_size: 75, reload_time: 1.6 },
      crossbow: { damage: 210, fire_rate: 0.63, mag_size: 1, reload_time: 1.6 },
      glock17: { damage: 70, fire_rate: 3.57, mag_size: 17, reload_time: 1.6 },
      desert_eagle: { damage: 124, fire_rate: 3.57, mag_size: 7, reload_time: 1.6 },
      knife: { damage: 110, fire_rate: 1, mag_size: 0, reload_time: 0 },
      machete: { damage: 130, fire_rate: 1, mag_size: 0, reload_time: 0 },
      axe: { damage: 140, fire_rate: 1, mag_size: 0, reload_time: 0 },
      bat: { damage: 120, fire_rate: 1, mag_size: 0, reload_time: 0 },
      pan: { damage: 160, fire_rate: 1, mag_size: 0, reload_time: 0 }
    },
    heal: { bandage: 30, bandage_max: 160, first_aid: 120,
      medikit: 200, painkiller_boost: 80, energy_boost: 20 },
    zone: { time_scale: 1, damage_scale: 1 },
    airdrop: { count: 4, first_delay_sec: 75, loot_tier: 1 },
    bots: { difficulty: "normal", count: 69, damage_scale: 1 },
    spawns: { vehicles: 35, horses: 8 },
    loot: { gun_scale: 1, ammo_scale: 1, supply_scale: 1,
      attachment_scale: 1, scope_scale: 1, sniper_scale: 1 },
    banner: { enabled: false, image_url: "", title: "",
      subtitle: "", action: "none" },
    /* Social links (owner order 31 Dec 2026): Settings
       PRIVACY & SOCIAL ke Instagram/YouTube/Discord/Website
       logo inhi par khulte hain. Admin app Social Links se
       edit hota hai; khali = game me COMING SOON. Website
       default asal Blogger page hai. */
    /* Official link (boss 31 Dec 2026, client game_config.gd
       OFFICIAL_SOCIAL_LINKS wahi): pehle yahan khaali +
       purana Blogger tha, client fallback se official khulta
       tha par Admin me galat dikhta tha. Discord abhi nahi. */
    socialLinks: {
      instagram: "https://www.instagram.com/clifffallgrenyte",
      youtube: "https://www.youtube.com/@clifffallgrenyte",
      discord: "",
      website: "https://grenyte-clifffall.cloud.run" },
    loadingTips: [
      "Land away from the plane path for safer loot.",
      "Headshots deal extra damage.",
      "Stay inside the zone — outside damage grows every phase.",
      "Airdrops carry the best weapons. Watch for the green beam.",
      "Revive teammates before looting."
    ],
    /* new_map_6km = naye 6km map ka launch switch (owner
       31 Dec 2026): Admin app Modes me ON/OFF, default OFF =
       game me COMING SOON (sirf Ranked/Unranked). */
    modes: { classic: true, quick: true, longshot: true,
      tdm: true, map_island: true, new_map_6km: false },
    welcome: { coins: 0, granite: 0, item_id: "" },
    nameChange: { price_granite: 499 },
    emoteStore: { gesture_granite: 299, dance_granite: 499 },
    scheduledMails: [],
    features: { voice: true, squad: true, store: true,
      redeem: true, world_chat: true, missions: true, pass: true },
    vehicleStats: { speed_scale: 1, fuel_scale: 1, brake_scale: 1 },
    character: { run_speed_scale: 1, jump_scale: 1, swim_scale: 1 },
    grenade: { frag_damage: 180, frag_radius: 8, smoke_duration: 12,
      flash_duration: 1.2, molotov_damage: 130, molotov_radius: 5 },
    referral: { enabled: true, inviter_coins: 500, invitee_coins: 500 },
    matchmaking: { wait_min_sec: 4, wait_max_sec: 5,
      max_timer_min: 5 },
    spawnIsland: { timer_sec: 30 },
    /* Early leaver penalty (owner 30 Dec 2026, PUBG/Free Fire
       jaisa): merit kata, ranked points kate, coin/XP sirf
       participation ka hissa, baar-baar par ranked cooldown.
       Admin se edit hota hai. */
    leavePenalty: { merit_max: 100, merit_deduct: 5,
      ranked_points_deduct: 25, reward_scale_percent: 50,
      strike_window_hours: 24, cooldown_2nd_min: 10,
      cooldown_3rd_min: 30, cooldown_max_min: 120 }
  };
}

/* ---------- validation helpers ---------- */
function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function err(msg) { return { error: msg }; }
function num(v, min, max, intOnly) {
  if (typeof v === "boolean" || v === null || v === undefined ||
      v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  if (intOnly && !Number.isInteger(n)) return null;
  return n;
}
function str(v, max, allowEmpty) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if ((!allowEmpty && !s) || s.length > max) return null;
  return s;
}
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function idStr(v, allowEmpty) {
  if (allowEmpty && (v === "" || v === null || v === undefined))
    return "";
  return (typeof v === "string" && ID_RE.test(v.trim()))
    ? v.trim() : null;
}
/* null, epoch ms number, or parseable date string (kept as given) */
function dateOrNull(v, required) {
  if (v === null || v === undefined || v === "")
    return required ? undefined : null;
  if (typeof v === "number") {
    return (Number.isFinite(v) && v > 946684800000 &&
      v < 4102444800000) ? v : undefined;
  }
  if (typeof v === "string" && v.length <= 40) {
    const t = Date.parse(v);
    if (Number.isFinite(t) && t > 946684800000 &&
        t < 4102444800000) return v;
  }
  return undefined;
}
function noUnknown(obj, allowed, where) {
  for (const k of Object.keys(obj))
    if (!allowed.includes(k))
      return where + ": unknown key " + k.slice(0, 40);
  return null;
}
/* flat numeric/bool/enum section spec:
   {key: ["int"|"num", min, max] | ["bool"] | ["enum", [...]] |
         ["date"] | ["str", max, allowEmpty] | ["url"]} */
function flatSection(value, spec, where) {
  if (!isObj(value)) return err(where + ": object required");
  const bad = noUnknown(value, Object.keys(spec), where);
  if (bad) return err(bad);
  const out = {};
  for (const k of Object.keys(spec)) {
    if (!(k in value)) return err(where + "." + k + " required");
    const s = spec[k], v = value[k];
    if (s[0] === "int" || s[0] === "num") {
      const n = num(v, s[1], s[2], s[0] === "int");
      if (n === null)
        return err(where + "." + k + " must be " +
          (s[0] === "int" ? "an integer " : "a number ") +
          s[1] + ".." + s[2]);
      out[k] = n;
    } else if (s[0] === "bool") {
      if (typeof v !== "boolean")
        return err(where + "." + k + " must be true/false");
      out[k] = v;
    } else if (s[0] === "enum") {
      if (!s[1].includes(v))
        return err(where + "." + k + " must be one of " +
          s[1].join("|"));
      out[k] = v;
    } else if (s[0] === "date") {
      const d = dateOrNull(v, false);
      if (d === undefined)
        return err(where + "." + k +
          " must be null or a valid date/time");
      out[k] = d;
    } else if (s[0] === "str") {
      const t = str(v, s[1], s[2]);
      if (t === null)
        return err(where + "." + k + " must be text, max " +
          s[1] + " chars" + (s[2] ? "" : ", not empty"));
      out[k] = t;
    } else if (s[0] === "url") {
      const t = str(v, 500, true);
      if (t === null || (t && !/^https?:\/\/[^\s]+$/i.test(t)))
        return err(where + "." + k +
          " must be empty or an http(s) URL");
      out[k] = t;
    } else if (s[0] === "itemid") {
      const t = idStr(v, true);
      if (t === null)
        return err(where + "." + k + " must be empty or an item id");
      out[k] = t;
    }
  }
  return { value: out };
}

const COINS = ["int", 0, 1000000];
const XP = ["int", 0, 1000000];
const GRANITE = ["int", 0, 100000];
const SCALE = ["num", 0, 10];
const FLAT_SPECS = {
  matchReward: { win_coins: COINS, win_xp: XP, kill_coins: COINS,
    kill_xp: XP, top10_coins: COINS, top10_xp: XP,
    participation_coins: COINS, participation_xp: XP },
  rank: { win_points: ["int", -100000, 100000],
    kill_points: ["int", -100000, 100000],
    top5_points: ["int", -100000, 100000],
    top10_points: ["int", -100000, 100000],
    top25_points: ["int", -100000, 100000],
    mid_points: ["int", -100000, 100000],
    low_points: ["int", -100000, 100000],
    bottom_points: ["int", -100000, 100000],
    season_end: ["date"], reset_requested: ["bool"] },
  heal: { bandage: ["num", 0, 1000], bandage_max: ["num", 0, 1000],
    first_aid: ["num", 0, 1000], medikit: ["num", 0, 1000],
    painkiller_boost: ["num", 0, 1000],
    energy_boost: ["num", 0, 1000] },
  zone: { time_scale: ["num", 0.1, 10], damage_scale: SCALE },
  airdrop: { count: ["int", 0, 20],
    first_delay_sec: ["num", 0, 3600], loot_tier: ["int", 1, 5] },
  /* "test" (owner 31 Dec 2026): bot fire nahi karega,
     sirf map par ghumega — Admin Bot level me TEST chip. */
  bots: { difficulty: ["enum",
      ["easy", "normal", "hard", "pro", "test"]],
    count: ["int", 0, 69], damage_scale: SCALE },
  spawns: { vehicles: ["int", 0, 200], horses: ["int", 0, 100] },
  loot: { gun_scale: SCALE, ammo_scale: SCALE, supply_scale: SCALE,
    attachment_scale: SCALE, scope_scale: SCALE,
    sniper_scale: SCALE },
  banner: { enabled: ["bool"], image_url: ["url"],
    title: ["str", 120, true], subtitle: ["str", 300, true],
    action: ["enum", ["none", "store", "event", "pass"]] },
  socialLinks: { instagram: ["url"], youtube: ["url"],
    discord: ["url"], website: ["url"] },
  modes: { classic: ["bool"], quick: ["bool"],
    longshot: ["bool"], tdm: ["bool"], map_island: ["bool"],
    new_map_6km: ["bool"] },
  welcome: { coins: COINS, granite: GRANITE, item_id: ["itemid"] },
  nameChange: { price_granite: COINS },
  emoteStore: { gesture_granite: COINS, dance_granite: COINS },
  features: { voice: ["bool"], squad: ["bool"], store: ["bool"],
    redeem: ["bool"], world_chat: ["bool"], missions: ["bool"],
    pass: ["bool"] },
  vehicleStats: { speed_scale: ["num", 0.1, 5],
    fuel_scale: ["num", 0.1, 5], brake_scale: ["num", 0.1, 5] },
  character: { run_speed_scale: ["num", 0.1, 5],
    jump_scale: ["num", 0.1, 5], swim_scale: ["num", 0.1, 5] },
  grenade: { frag_damage: ["num", 0, 10000],
    frag_radius: ["num", 0, 100], smoke_duration: ["num", 0, 300],
    flash_duration: ["num", 0, 60],
    molotov_damage: ["num", 0, 10000],
    molotov_radius: ["num", 0, 100] },
  referral: { enabled: ["bool"], inviter_coins: COINS,
    invitee_coins: COINS },
  spawnIsland: { timer_sec: ["num", 5, 120] },
  xpCurve: { base: ["int", 1, 100000], growth: ["int", 0, 100000],
    max_level: ["int", 1, 1000] },
  leavePenalty: { merit_max: ["int", 1, 10000],
    merit_deduct: ["int", 0, 10000],
    ranked_points_deduct: ["int", 0, 100000],
    reward_scale_percent: ["int", 0, 100],
    strike_window_hours: ["int", 1, 720],
    cooldown_2nd_min: ["int", 0, 10080],
    cooldown_3rd_min: ["int", 0, 10080],
    cooldown_max_min: ["int", 0, 10080] }
};

function validateMissions(v) {
  if (!Array.isArray(v) || v.length > 50)
    return err("missions: array required, max 50");
  const seen = new Set(), out = [];
  for (const m of v) {
    if (!isObj(m)) return err("missions: each mission object required");
    const bad = noUnknown(m, ["id", "title", "desc", "target",
      "reward_coins", "reward_xp", "reward_granite", "period",
      "stat"], "missions");
    if (bad) return err(bad);
    const id = idStr(m.id, false);
    if (!id) return err("missions: bad id");
    if (seen.has(id)) return err("missions: duplicate id " + id);
    seen.add(id);
    const title = str(m.title, 120, false);
    const desc = m.desc === undefined ? "" : str(m.desc, 300, true);
    const target = num(m.target, 1, 10000000, true);
    const rc = num(m.reward_coins, 0, 1000000, true);
    const rx = num(m.reward_xp, 0, 1000000, true);
    const rg = m.reward_granite === undefined ? 0
      : num(m.reward_granite, 0, 100000, true);
    const stat = m.stat === undefined ? ""
      : (typeof m.stat === "string" ? m.stat.trim() : null);
    if (title === null) return err("missions." + id + ".title required, max 120");
    if (desc === null) return err("missions." + id + ".desc max 300");
    if (target === null) return err("missions." + id + ".target must be integer 1..10000000");
    if (rc === null) return err("missions." + id + ".reward_coins must be integer 0..1000000");
    if (rx === null) return err("missions." + id + ".reward_xp must be integer 0..1000000");
    if (rg === null) return err("missions." + id + ".reward_granite must be integer 0..100000");
    if (stat === null || stat.length > 64 ||
        (stat && !/^[A-Za-z][A-Za-z0-9_]*$/.test(stat)))
      return err("missions." + id + ".stat must be a stat name (letters/numbers/underscore, max 64)");
    if (!["daily", "weekly", "event"].includes(m.period))
      return err("missions." + id + ".period must be daily|weekly|event");
    out.push({ id, title, desc, target, reward_coins: rc,
      reward_xp: rx, reward_granite: rg, period: m.period,
      stat });
  }
  return { value: out };
}
function validateStoreSale(v) {
  if (!isObj(v)) return err("storeSale: object required");
  const bad = noUnknown(v,
    ["discount_percent", "ends_at", "tags", "order"], "storeSale");
  if (bad) return err(bad);
  const discount = num(v.discount_percent, 0, 90, false);
  if (discount === null)
    return err("storeSale.discount_percent must be 0..90");
  const ends = dateOrNull(v.ends_at, false);
  if (ends === undefined)
    return err("storeSale.ends_at must be null or a valid date/time");
  if (!isObj(v.tags) || Object.keys(v.tags).length > 500)
    return err("storeSale.tags: object required, max 500");
  const tags = {};
  for (const k of Object.keys(v.tags)) {
    if (!ID_RE.test(k)) return err("storeSale.tags: bad item id " + k.slice(0, 40));
    if (!["HOT", "NEW", ""].includes(v.tags[k]))
      return err("storeSale.tags." + k + " must be HOT|NEW|\"\"");
    tags[k] = v.tags[k];
  }
  if (!Array.isArray(v.order) || v.order.length > 500)
    return err("storeSale.order: array required, max 500");
  const order = [];
  for (const id of v.order) {
    if (!idStr(id, false))
      return err("storeSale.order: bad item id");
    if (!order.includes(id)) order.push(id);
  }
  return { value: { discount_percent: discount, ends_at: ends,
    tags, order } };
}
function validateGranitePacks(v) {
  if (!Array.isArray(v) || v.length > 20)
    return err("granitePacks: array required, max 20");
  const seen = new Set(), out = [];
  for (const p of v) {
    if (!isObj(p)) return err("granitePacks: each pack object required");
    const bad = noUnknown(p, ["id", "granite", "bonus"], "granitePacks");
    if (bad) return err(bad);
    const id = idStr(p.id, false);
    if (!id) return err("granitePacks: bad id");
    if (seen.has(id)) return err("granitePacks: duplicate id " + id);
    seen.add(id);
    const g = num(p.granite, 0, 1000000, true);
    const b = num(p.bonus, 0, 1000000, true);
    if (g === null) return err("granitePacks." + id + ".granite must be integer 0..1000000");
    if (b === null) return err("granitePacks." + id + ".bonus must be integer 0..1000000");
    out.push({ id, granite: g, bonus: b });
  }
  return { value: out };
}
function validateDailyLogin(v) {
  if (!Array.isArray(v) || v.length !== 7)
    return err("dailyLogin: exactly 7 days required");
  const seen = new Set(), out = [];
  for (const d of v) {
    if (!isObj(d)) return err("dailyLogin: each day object required");
    const bad = noUnknown(d, ["day", "coins", "granite", "item_id"],
      "dailyLogin");
    if (bad) return err(bad);
    const day = num(d.day, 1, 7, true);
    if (day === null || seen.has(day))
      return err("dailyLogin: days must be 1..7, each once");
    seen.add(day);
    const coins = num(d.coins, 0, 1000000, true);
    const granite = num(d.granite, 0, 100000, true);
    const item = idStr(d.item_id, true);
    if (coins === null) return err("dailyLogin day " + day + " coins must be integer 0..1000000");
    if (granite === null) return err("dailyLogin day " + day + " granite must be integer 0..100000");
    if (item === null) return err("dailyLogin day " + day + " item_id bad");
    out.push({ day, coins, granite, item_id: item });
  }
  out.sort((a, b) => a.day - b.day);
  return { value: out };
}
function validateWeapons(v) {
  if (!isObj(v) || !Object.keys(v).length ||
      Object.keys(v).length > 100)
    return err("weapons: object required, 1..100 weapons");
  const out = {};
  for (const id of Object.keys(v)) {
    if (!ID_RE.test(id)) return err("weapons: bad weapon id " + id.slice(0, 40));
    const r = flatSection(v[id], {
      damage: ["num", 0, 10000], fire_rate: ["num", 0, 100],
      mag_size: ["int", 0, 1000], reload_time: ["num", 0, 60]
    }, "weapons." + id);
    if (r.error) return r;
    out[id] = r.value;
  }
  return { value: out };
}
function validateLoadingTips(v) {
  if (!Array.isArray(v) || v.length > 50)
    return err("loadingTips: array required, max 50");
  const out = [];
  for (const t of v) {
    const s = str(t, 200, false);
    if (s === null)
      return err("loadingTips: each tip text 1..200 chars");
    out.push(s);
  }
  return { value: out };
}
function validateScheduledMails(v) {
  if (!Array.isArray(v) || v.length > 100)
    return err("scheduledMails: array required, max 100");
  const seen = new Set(), out = [];
  for (const m of v) {
    if (!isObj(m)) return err("scheduledMails: each mail object required");
    const bad = noUnknown(m, ["id", "title", "body", "send_at",
      "coins", "granite", "sent"], "scheduledMails");
    if (bad) return err(bad);
    const id = idStr(m.id, false);
    if (!id) return err("scheduledMails: bad id");
    if (seen.has(id)) return err("scheduledMails: duplicate id " + id);
    seen.add(id);
    const title = str(m.title, 120, false);
    const body = m.body === undefined ? "" : str(m.body, 1000, true);
    const sendAt = dateOrNull(m.send_at, true);
    const coins = num(m.coins, 0, 1000000, true);
    const granite = num(m.granite, 0, 100000, true);
    if (title === null) return err("scheduledMails." + id + ".title required, max 120");
    if (body === null) return err("scheduledMails." + id + ".body max 1000");
    if (sendAt === undefined) return err("scheduledMails." + id + ".send_at must be a valid date/time");
    if (coins === null) return err("scheduledMails." + id + ".coins must be integer 0..1000000");
    if (granite === null) return err("scheduledMails." + id + ".granite must be integer 0..100000");
    if (m.sent !== undefined && typeof m.sent !== "boolean")
      return err("scheduledMails." + id + ".sent must be true/false");
    out.push({ id, title, body, send_at: sendAt, coins, granite,
      sent: !!m.sent });
  }
  return { value: out };
}

function validateMatchmaking(v) {
  const r = flatSection(v, {
    wait_min_sec: ["num", 0, 60], wait_max_sec: ["num", 0, 120],
    max_timer_min: ["num", 0.01, 30]
  }, "matchmaking");
  if (r.error) return r;
  /* Boss 2 Jan 2027 18:54 IST: purana default 10-13s fake
     timer ab 4-5s. Stored config me purana default pada ho
     to migration se 4/5; Admin ka aur custom number chalega. */
  if (r.value.wait_min_sec === 10 && r.value.wait_max_sec === 13) {
    r.value.wait_min_sec = 4;
    r.value.wait_max_sec = 5;
  }
  if (r.value.wait_max_sec < r.value.wait_min_sec)
    return err("matchmaking.wait_max_sec must be >= wait_min_sec");
  if (r.value.max_timer_min * 60 < r.value.wait_min_sec)
    return err("matchmaking.max_timer_min too small for wait_min_sec");
  return r;
}
/* Rank (31 Dec 2026): purana stored/Admin config jisme naye
   placement field (top5/top25/mid/low/bottom) nahi hain, woh
   default se bhar jayenge — purana Admin app save fail nahi
   hoga. Purane hollow default (win/kill/top10 teeno 0) asal
   default se badal jayenge, warna rank kabhi badhega hi nahi. */
function validateRank(v) {
  if (!isObj(v)) return err("rank: object required");
  const d = defaultGameConfig().rank;
  const filled = Object.assign({}, d, v);
  if (!filled.win_points && !filled.kill_points &&
      !filled.top10_points) {
    filled.win_points = d.win_points;
    filled.kill_points = d.kill_points;
    filled.top5_points = d.top5_points;
    filled.top10_points = d.top10_points;
    filled.top25_points = d.top25_points;
    filled.mid_points = d.mid_points;
    filled.low_points = d.low_points;
    filled.bottom_points = d.bottom_points;
  }
  return flatSection(filled, FLAT_SPECS.rank, "rank");
}
/* Bots (31 Dec shaam Classic kul 70; raat Quick 40 /
   Longshot 30 alag): bots.count Classic ki had hai (69),
   Quick/Longshot me client+server mode ke kul par bot
   rokte hain. Purana stored/Admin count 99 aaye to error
   ki jagah 69 clamp — difficulty/damage_scale bache. */
function validateBots(v) {
  if (!isObj(v)) return err("bots: object required");
  const filled = Object.assign({}, v);
  if (Number(filled.count) > 69 &&
      Number(filled.count) <= 99) filled.count = 69;
  return flatSection(filled, FLAT_SPECS.bots, "bots");
}
/* Match reward (audit 1 Jan 2027): live stored config me
   matchReward sab 0 pada tha — client all-zero ko asal
   default (jeet 320 coin/180 XP) maan kar result par dikhata
   tha, server 0 deta tha. Rank hollow wala hi niyam: sab
   zero = kabhi set hi nahi hua, asal default. Admin kuch
   bhi non-zero set kare to wahi chalega. */
function validateMatchReward(v) {
  if (!isObj(v)) return err("matchReward: object required");
  const d = defaultGameConfig().matchReward;
  const filled = Object.assign({}, d, v);
  if (Object.keys(d).every((k) => !Number(filled[k])))
    Object.assign(filled, d);
  return flatSection(filled, FLAT_SPECS.matchReward,
    "matchReward");
}
/* Modes: quick/longshot toggle baad me jude (audit 1 Jan
   2027) — purana stored/Admin config inke bina aaye to
   default ON bhar jayega, save fail nahi hoga. Client
   mode_enabled bhi missing ko ON maanta hai. */
function validateModes(v) {
  if (!isObj(v)) return err("modes: object required");
  const filled = Object.assign({}, defaultGameConfig().modes, v);
  return flatSection(filled, FLAT_SPECS.modes, "modes");
}
/* Social links: purana stored khaali/Blogger official se
   badlo (client fallback wahi karta hai) taaki Admin me bhi
   asal link dikhe. Admin asal naya link set kare to wahi
   rahega; discord khaali = COMING SOON waisa hi. */
function validateSocialLinks(v) {
  if (!isObj(v)) return err("socialLinks: object required");
  const d = defaultGameConfig().socialLinks;
  const filled = Object.assign({}, d, v);
  for (const k of ["instagram", "youtube", "website"]) {
    const val = String(filled[k] || "").trim();
    if (!val || val ===
        "https://grenyteclifffall.blogspot.com/")
      filled[k] = d[k];
  }
  return flatSection(filled, FLAT_SPECS.socialLinks,
    "socialLinks");
}
const VALIDATORS = {
  bots: validateBots,
  rank: validateRank,
  matchReward: validateMatchReward,
  modes: validateModes,
  socialLinks: validateSocialLinks,
  missions: validateMissions,
  storeSale: validateStoreSale,
  granitePacks: validateGranitePacks,
  dailyLogin: validateDailyLogin,
  weapons: validateWeapons,
  loadingTips: validateLoadingTips,
  scheduledMails: validateScheduledMails,
  matchmaking: validateMatchmaking
};
function validateSection(name, value) {
  if (VALIDATORS[name]) return VALIDATORS[name](value);
  if (FLAT_SPECS[name]) return flatSection(value, FLAT_SPECS[name], name);
  return err("unknown section " + name);
}

/* Partial merge: input may carry any subset of sections. Object
   sections merge per key over current; weapons merge per weapon
   per field; array sections replace whole. Returns the full
   validated config or {error}. Nothing is mutated. */
function mergeGameConfig(current, input) {
  if (!isObj(input)) return err("game config object required");
  const keys = Object.keys(input);
  if (!keys.length) return err("no config sections given");
  for (const k of keys)
    if (!SECTIONS.includes(k))
      return err("unknown section " + k.slice(0, 40));
  const next = clone(current);
  for (const k of keys) {
    let merged = input[k];
    if (k === "weapons" && isObj(input[k])) {
      merged = clone(current.weapons || {});
      for (const wid of Object.keys(input[k])) {
        if (!isObj(input[k][wid]))
          return err("weapons." + wid + ": object required");
        merged[wid] = Object.assign({}, merged[wid], input[k][wid]);
      }
    } else if (FLAT_SPECS[k] || k === "storeSale" ||
        k === "matchmaking") {
      if (!isObj(input[k])) return err(k + ": object required");
      merged = Object.assign({}, current[k], input[k]);
    }
    const r = validateSection(k, merged);
    if (r.error) return r;
    next[k] = r.value;
  }
  return { config: next, changed: keys };
}
function resetGameConfig(current, sections) {
  const defaults = defaultGameConfig();
  if (!sections) return { config: defaults, changed: SECTIONS.slice() };
  if (!Array.isArray(sections) || !sections.length)
    return err("section required");
  const next = clone(current);
  for (const s of sections) {
    if (!SECTIONS.includes(s))
      return err("unknown section " + String(s).slice(0, 40));
    next[s] = clone(defaults[s]);
  }
  return { config: next, changed: sections.slice() };
}
/* Stored config -> safe full config: valid stored sections kept,
   missing/invalid sections fall back to defaults (per section). */
function normalizeStored(stored) {
  const defaults = defaultGameConfig();
  if (!isObj(stored)) return defaults;
  const out = clone(defaults);
  /* Referral migration (2 Jan 2027): purana dummy default
     (band + 0/0) stored hai to asal default lage; Admin ne
     jaan-boojh kar kuch aur set kiya ho to wahi rahega. */
  if (isObj(stored.referral) && stored.referral.enabled === false &&
      !stored.referral.inviter_coins && !stored.referral.invitee_coins)
    delete stored.referral;
  for (const k of SECTIONS) {
    if (!(k in stored)) continue;
    const r = validateSection(k, stored[k]);
    if (!r.error) out[k] = r.value;
  }
  return out;
}

module.exports = { SECTIONS, defaultGameConfig, validateSection,
  mergeGameConfig, resetGameConfig, normalizeStored, clone };
