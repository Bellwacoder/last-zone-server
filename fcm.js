/* FCM HTTP v1 sender (owner 30 Dec 2026): admin push asal me
   phone tak bhejne wala hissa. Pehle server sirf pushQueue me
   daal deta tha, Firebase ko kabhi bheja hi nahi -- isliye admin
   app se test push kabhi aaya hi nahi.

   Credential: Firebase service account JSON, sirf env se:
     FCM_SERVICE_ACCOUNT_JSON = poora JSON (Railway variable)
     FCM_SERVICE_ACCOUNT_FILE = file ka path (local test)
   Ye secret hai: kabhi code/chat/repo me nahi. Na ho to
   configured() false rehta hai aur server sach bolta hai
   (queue + online notice hi hoga, phone delivery nahi).

   Zero dependencies: JWT RS256 Node crypto se, HTTPS built-in.
   Test ke liye FCM_TOKEN_URL / FCM_API_BASE override ho sakte
   hain (local mock server), production me set mat karo. */
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const https = require("https");
const http = require("http");

let account = null;
let accountError = "";
try {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON || "";
  const file = process.env.FCM_SERVICE_ACCOUNT_FILE || "";
  const text = raw || (file ? fs.readFileSync(file, "utf8") : "");
  if (text) {
    const parsed = JSON.parse(text);
    if (parsed && parsed.project_id && parsed.client_email &&
        parsed.private_key) {
      account = parsed;
    } else {
      accountError = "service account JSON incomplete";
    }
  }
} catch (e) {
  accountError = "service account parse failed";
  account = null;
}

function configured() {
  return !!account;
}
function projectId() {
  return account ? account.project_id : "";
}
function configError() {
  return accountError;
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* OAuth2 access token ke liye service-account JWT. */
function makeJwt(nowSec) {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: process.env.FCM_TOKEN_URL ||
      "https://oauth2.googleapis.com/token",
    iat: nowSec,
    exp: nowSec + 3600
  }));
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(header + "." + claims);
  const signature = b64url(signer.sign(account.private_key));
  return header + "." + claims + "." + signature;
}

function postJson(urlString, headers, bodyText) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(urlString); } catch (e) { reject(e); return; }
    const lib = url.protocol === "http:" ? http : https;
    const req = lib.request({
      method: "POST",
      hostname: url.hostname,
      port: url.port || (url.protocol === "http:" ? 80 : 443),
      path: url.pathname + url.search,
      headers: { ...headers,
        "Content-Length": Buffer.byteLength(bodyText) },
      timeout: 15000
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) { /* khaali */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(bodyText);
  });
}

let cachedToken = "";
let cachedTokenExpMs = 0;

async function accessToken() {
  if (cachedToken && Date.now() < cachedTokenExpMs - 60000) {
    return cachedToken;
  }
  const jwt = makeJwt(Math.floor(Date.now() / 1000));
  const body = "grant_type=" +
    encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") +
    "&assertion=" + encodeURIComponent(jwt);
  const r = await postJson(
    process.env.FCM_TOKEN_URL || "https://oauth2.googleapis.com/token",
    { "Content-Type": "application/x-www-form-urlencoded" }, body);
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    throw new Error("FCM auth failed HTTP " + r.status);
  }
  cachedToken = r.json.access_token;
  cachedTokenExpMs = Date.now() +
    (Number(r.json.expires_in || 3600) * 1000);
  return cachedToken;
}

function buildMessage(token, title, body) {
  return {
    message: {
      token,
      notification: { title, body },
      data: { title, body },
      android: {
        priority: "HIGH",
        /* Offline banda (owner 31 Dec 2026): phone ka internet band
           ho to Google ye message 7 din tak rok kar rakhta hai,
           phone wapas online aate hi tray me aa jata hai. App band/
           kill ho tab bhi notification payload system tray me
           dikhta hai, game khula hona zaroori nahi. */
        ttl: "604800s",
        notification: {
          channel_id: "clifffall_default",
          sound: "default"
        }
      }
    }
  };
}

/* Ek phone par bhejo. Jawab: {ok, status, errorCode, invalidToken}
   invalidToken true = token mar chuka (app uninstall/refresh),
   server use store se hata de. */
async function sendPush(token, title, body) {
  if (!account) {
    return { ok: false, status: 0, errorCode: "NOT_CONFIGURED",
      invalidToken: false };
  }
  const access = await accessToken();
  const base = (process.env.FCM_API_BASE ||
    "https://fcm.googleapis.com").replace(/\/+$/, "");
  const url = base + "/v1/projects/" +
    encodeURIComponent(account.project_id) + "/messages:send";
  const r = await postJson(url, {
    "Content-Type": "application/json",
    Authorization: "Bearer " + access
  }, JSON.stringify(buildMessage(token, title, body)));
  if (r.status === 200) {
    return { ok: true, status: 200, errorCode: "",
      invalidToken: false };
  }
  const err = (r.json && r.json.error) || {};
  const details = Array.isArray(err.details) ? err.details : [];
  const fcmCode = (details.find((d) => d && d.errorCode) || {})
    .errorCode || "";
  const code = fcmCode || err.status || ("HTTP_" + r.status);
  return {
    ok: false,
    status: r.status,
    errorCode: String(code),
    invalidToken: code === "UNREGISTERED" ||
      code === "INVALID_ARGUMENT"
  };
}

module.exports = { configured, projectId, configError, sendPush,
  buildMessage };
