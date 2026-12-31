"use strict";
/* Rank system (owner order 31 Dec 2026): Rookie -> Warrior ->
   Hunter -> Elite -> Champion -> Master -> Legend, har tier ke
   I / II / III, sabse upar CLIFF KING (Roman nahi). Kul 22 rank.
   Rank asal rankPoints se banta hai — points badhe to rank upar,
   points ghate (kharab placement / early leave) to rank neeche.
   Points sirf Ranked Classic match se milte/kat-te hain.
   Game client par yahi ladder rank_system.gd me hai — dono
   jagah threshold hamesha ek jaise rakho. */
const LADDER = [
  ["ROOKIE I", "rookie", 0],
  ["ROOKIE II", "rookie", 100],
  ["ROOKIE III", "rookie", 200],
  ["WARRIOR I", "warrior", 350],
  ["WARRIOR II", "warrior", 500],
  ["WARRIOR III", "warrior", 650],
  ["HUNTER I", "hunter", 850],
  ["HUNTER II", "hunter", 1050],
  ["HUNTER III", "hunter", 1250],
  ["ELITE I", "elite", 1500],
  ["ELITE II", "elite", 1750],
  ["ELITE III", "elite", 2000],
  ["CHAMPION I", "champion", 2300],
  ["CHAMPION II", "champion", 2600],
  ["CHAMPION III", "champion", 2900],
  ["MASTER I", "master", 3300],
  ["MASTER II", "master", 3700],
  ["MASTER III", "master", 4100],
  ["LEGEND I", "legend", 4600],
  ["LEGEND II", "legend", 5100],
  ["LEGEND III", "legend", 5600],
  ["CLIFF KING", "cliff_king", 6200],
];

/* Points -> poori rank jaankari (client rank_system.gd jaisi). */
function rankInfo(points) {
  const pts = Math.max(0, Math.floor(Number(points) || 0));
  let idx = 0;
  for (let i = 0; i < LADDER.length; i++)
    if (pts >= LADDER[i][2]) idx = i;
  const floor = LADDER[idx][2];
  const isKing = idx === LADDER.length - 1;
  const nextAt = isKing ? -1 : LADDER[idx + 1][2];
  return {
    points: pts, index: idx,
    name: LADDER[idx][0], badge: LADDER[idx][1],
    floor, next_name: isKing ? "" : LADDER[idx + 1][0],
    next_at: nextAt,
    to_next: isKing ? 0 : Math.max(nextAt - pts, 0),
    progress: isKing ? 1
      : Math.min(1, Math.max(0, (pts - floor) /
          Math.max(nextAt - floor, 1))),
    is_king: isKing,
  };
}

/* Rank rewards (owner 31 Dec 2026): har rank par pahunchne par
   ek baar coins. Index LADDER jaisa hi (0=ROOKIE I .. 21=CLIFF
   KING). Claim server par hota hai (rank_reward_claim), peak
   rank (sabse uncha points kabhi) se khulta hai — points girne
   par reward band nahi hota. Client rank_system.gd mirror. */
const REWARD_COINS = [
  200, 300, 500,        /* ROOKIE I II III */
  700, 1000, 1400,      /* WARRIOR */
  1900, 2500, 3200,     /* HUNTER */
  4200, 5400, 6800,     /* ELITE */
  8500, 10500, 13000,   /* CHAMPION */
  16000, 19500, 23500,  /* MASTER */
  28500, 34500, 42000,  /* LEGEND */
  60000,                /* CLIFF KING */
];
function rewardCoins(index) {
  const i = Math.floor(Number(index));
  return (i >= 0 && i < REWARD_COINS.length) ? REWARD_COINS[i] : 0;
}

/* Ek Ranked Classic match ke rank points (placement + kills).
   Jeet/top placement par badhte hain, neeche placement par
   kat-te hain — isiliye rank upar-neeche dono hota hai.
   cfg = game-config rank section (Admin se badal sakta hai);
   client GameConfig.rank_points_for bilkul yahi hisaab hai. */
function rankPointsFor(cfg, kills, placement) {
  const r = cfg || {};
  const num = (v, d) => Number.isFinite(Number(v)) ? Number(v) : d;
  /* Kul 70: placement 70 se upar kabhi nahi. */
  const p = Math.min(70, Math.max(1,
    Math.floor(Number(placement) || 70)));
  let pts = Math.max(0, Math.floor(Number(kills) || 0)) *
    num(r.kill_points, 3);
  if (p === 1) pts += num(r.win_points, 50);
  /* 70 field ke band (purane 100 band hisse hisaab se):
     #2-4, #5-7, #8-18, #19-35, #36-53, #54-70.
     Client GameConfig.rank_points_for mirror yahi hai. */
  else if (p <= 4) pts += num(r.top5_points, 35);
  else if (p <= 7) pts += num(r.top10_points, 25);
  else if (p <= 18) pts += num(r.top25_points, 12);
  else if (p <= 35) pts += num(r.mid_points, -5);
  else if (p <= 53) pts += num(r.low_points, -12);
  else pts += num(r.bottom_points, -20);
  return Math.round(pts);
}

module.exports = { LADDER, REWARD_COINS, rewardCoins, rankInfo, rankPointsFor };
