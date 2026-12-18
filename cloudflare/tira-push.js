// tira-push: Cloudflare Worker for מ.כ. צעירי טירה push notifications (backup copy of the deployed code)
// Dashboard: Workers & Pages > tira-push. URL: https://tira-push.dib-arkan.workers.dev/
// - POST /  (Authorization: Bearer <GitHub token of "dibdrive", or Firebase ID token of a site admin>) body {cat, snd?, team?, he:{title,body}, ar:{title,body}} -> instant push
//   team: id from teams.js ("kc", "nc", ...); topics are "<team>_<cat>_<lang>", ילדים ב׳ (kb / no team) keeps "<cat>_<lang>"
// - Cron "*/15 * * * *": every quarter hour (Israel time) it sends what is due:
//     07:00 = "game today" reminder;
//     training reminders at each training's own reminder time ("remind", set by the coach), or by default
//     11:00 for trainings from 13:00 on and 2 hours before earlier ones (not before 06:00).
//   One-off trainings live in _train.extra [{date:"YYYY-MM-DD",time,place,remind}], weekly ones in _train.slots.
// - GET /?dry=game|training|HH:MM  -> shows what would be sent today (nothing is sent)
// - Cron also syncs league game dates/times from football.org.il (see "game times" below); GET /?dry=ifa&team=kb previews it
// Secret FIREBASE_SA = full JSON of a Firebase service-account key (Settings > Variables and Secrets).
const PROJECT = "tira-kids";
const ADMIN = "dibdrive";
const CATS = ["live", "result", "remind", "ann"];
const SNDS = ["goal_us", "goal_them", "whistle"];
const SND_CH = { goal_us: "tira_us", goal_them: "tira_them", whistle: "tira_whistle" };
// how long Google keeps a notification for a phone that is offline (or behind a VPN that blocks it)
const TTL = { live: 7200, result: 7200, ann: 86400, remind: 21600 };
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const okTokens = new Map();
const gTok = {}; // OAuth tokens by scope: {tok, exp}
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = s => b64u(new TextEncoder().encode(s));
async function sha(s) { return b64u(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))); }

// Site admins who sign in with Google send their Firebase ID token. The token counts as admin
// only if Firestore lets it write the probe doc, so the Firestore rules are the one list of admins.
// League table from the Israel Football Association site (football.org.il), cached for 15 minutes.
// GET /table?ifa=<league_id>[&s=<season_id>] -> {rows:[{pos,team,tid,p,w,d,l,gf,ga,pts}], at}
async function ifaTable(league, season, ctx) {
  const cache = caches.default, key = new Request("https://push.dibdrive.com/table?ifa=" + league + "&s=" + season);
  const hit = await cache.match(key); if (hit) return hit;
  const src = "https://www.football.org.il/Components.asmx/LeagueTable?league_id=" + league + "&season_id=" + season + "&box=40&componentTitle=x&round_id=-1";
  let html;
  try {
    const r = await fetch(src, { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "text/xml,text/html" } });
    if (!r.ok) return json({ error: "ifa " + r.status }, 502);
    html = (await r.text()).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  } catch (e) { return json({ error: "ifa fetch" }, 502); }
  const rows = [];
  for (const part of html.split("table_row link_url").slice(1)) {
    const tid = +((part.match(/team_id=(\d+)/) || [])[1] || 0);
    const f = {}; for (const m of part.matchAll(/sr-only'>([^<]+)<\/span>([^<]*)</g)) f[m[1].trim()] = m[2].trim();
    if (!f["קבוצה"]) continue;
    const g = (f["שערים"] || "0-0").split("-").map(Number);
    rows.push({ pos: +f["מיקום"] || rows.length + 1, team: f["קבוצה"], tid, p: +f["משחקים"] || 0, w: +f["ניצחונות"] || 0, d: +f["תיקו"] || 0, l: +f["הפסדים"] || 0, gf: g[1] || 0, ga: g[0] || 0, pts: +f["נקודות"] || 0 });
  }
  if (!rows.length) return json({ error: "no rows" }, 502);
  const res = new Response(JSON.stringify({ rows, at: Date.now() }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=900" } });
  if (ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// League table from vole.one.co.il (ONE), same shape as ifaTable, cached for 15 minutes.
// GET /table?vole=<league_id>
async function voleTable(league, ctx) {
  const cache = caches.default, key = new Request("https://push.dibdrive.com/table?vole=" + league);
  const hit = await cache.match(key); if (hit) return hit;
  let j;
  try {
    const r = await fetch("https://vole.one.co.il/api/leagues/standings?league_id=" + league, { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "application/json" } });
    if (!r.ok) return json({ error: "vole " + r.status }, 502);
    j = await r.json();
  } catch (e) { return json({ error: "vole fetch" }, 502); }
  const teams = ((j.standings || [])[0] || {}).teams || [];
  const rows = teams.map((t, i) => { const s = t.stats || {}, g = s.goals || {}; return { pos: i + 1, team: (t.one || {}).name || "", tid: 0, p: s.games || 0, w: s.wins || 0, d: s.draws || 0, l: s.losses || 0, gf: g.for || 0, ga: g.against || 0, pts: s.points || 0 }; }).filter(r => r.team);
  if (!rows.length) return json({ error: "no rows" }, 502);
  const res = new Response(JSON.stringify({ rows, at: Date.now() }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=900" } });
  if (ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function isFbAdmin(tok) {
  const h = await sha(tok), now = Date.now();
  if ((okTokens.get(h) || 0) > now) return true;
  const url = "https://firestore.googleapis.com/v1/projects/tira-kids/databases/(default)/documents/photoFull/_pushauth?updateMask.fieldPaths=ts";
  const r = await fetch(url, { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { ts: { integerValue: String(now) } } }) });
  if (!r.ok) return false;
  okTokens.set(h, now + 10 * 60 * 1000);
  return true;
}

// A coach may send pushes (live, result, announcements) only for his own team:
// the Firestore rules let him write coachAuth/<his team> and nothing for other teams.
async function isFbCoach(tok, team) {
  if (!/^ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(tok) || tok.length >= 4096) return false;
  const h = (await sha(tok)) + "|" + team, now = Date.now();
  if ((okTokens.get(h) || 0) > now) return true;
  const url = "https://firestore.googleapis.com/v1/projects/tira-kids/databases/(default)/documents/coachAuth/" + team + "?updateMask.fieldPaths=ts";
  const r = await fetch(url, { method: "PATCH", headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: JSON.stringify({ fields: { ts: { integerValue: String(now) } } }) });
  if (!r.ok) return false;
  okTokens.set(h, now + 10 * 60 * 1000);
  return true;
}

async function isAdmin(tok) {
  if (/^ey[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(tok) && tok.length < 4096) return isFbAdmin(tok);
  if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(tok)) return false;
  const h = await sha(tok), now = Date.now();
  if ((okTokens.get(h) || 0) > now) return true;
  const r = await fetch("https://api.github.com/user", { headers: { Authorization: "Bearer " + tok, "User-Agent": "tira-push", Accept: "application/vnd.github+json" } });
  if (!r.ok) return false;
  const u = await r.json();
  if (String(u.login || "").toLowerCase() !== ADMIN) return false;
  okTokens.set(h, now + 15 * 60 * 1000);
  return true;
}

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging", FS_SCOPE = "https://www.googleapis.com/auth/datastore";
async function accessToken(env, scope = FCM_SCOPE) {
  if (gTok[scope] && gTok[scope].exp > Date.now() + 60000) return gTok[scope].tok;
  let sa; try { sa = JSON.parse(env.FIREBASE_SA || "{}"); } catch { throw new Error("FIREBASE_SA is not valid JSON (len " + String(env.FIREBASE_SA || "").length + ")"); }
  if (!sa.client_email || !sa.private_key) throw new Error("FIREBASE_SA secret is missing");
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  let der; try { der = Uint8Array.from(atob(pem), c => c.charCodeAt(0)); } catch { throw new Error("private_key is not valid base64"); }
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64uStr(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64uStr(JSON.stringify({
    iss: sa.client_email, scope,
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const sig = b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + sig }) });
  const j = await r.json();
  if (!j.access_token) throw new Error("google token error: " + (j.error || "") + " " + (j.error_description || ""));
  gTok[scope] = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return j.access_token;
}

async function sendAll(env, msgs) {
  const at = await accessToken(env);
  return Promise.all(msgs.map(async m => {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
      method: "POST", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" },
      body: JSON.stringify({ message: { topic: m.topic, data: { team: (/^([a-z][a-z0-9]{0,9})_(live|result|remind|ann)_/.exec(m.topic) || [])[1] || "kb" }, // team -> the app opens that team when the notification is tapped
        notification: { title: m.title, body: m.body },
        android: { priority: "high", ttl: (m.ttl || 86400) + "s", notification: { sound: m.snd || "default", channel_id: SND_CH[m.snd] || "tira" } },
        apns: { headers: { "apns-priority": "10", "apns-expiration": String(Math.floor(Date.now() / 1000) + (m.ttl || 86400)) }, payload: { aps: { sound: m.snd ? m.snd + ".wav" : "default" } } } } }) });
    if (!r.ok) console.error("fcm " + m.topic + " " + r.status + " " + (await r.text()).slice(0, 300));
    return { topic: m.topic, status: r.status };
  }));
}

// ---------- daily reminders ----------
function fsVal(v) {
  if (!v) return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return +v.integerValue;
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("mapValue" in v) { const o = {}; for (const [k, x] of Object.entries(v.mapValue.fields || {})) o[k] = fsVal(x); return o; }
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fsVal);
  return undefined;
}
async function loadResults() {
  const out = {}; let page = "";
  do {
    const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/results?pageSize=300${page ? "&pageToken=" + page : ""}`);
    const j = await r.json();
    for (const d of j.documents || []) out[d.name.split("/").pop()] = fsVal({ mapValue: { fields: d.fields || {} } });
    page = j.nextPageToken || "";
  } while (page);
  return out;
}
async function loadSite() {
  const raw = f => fetch("https://raw.githubusercontent.com/dibdrive/tira/main/" + f, { cf: { cacheTtl: 300 } }).then(r => r.text());
  const [html, tjs] = await Promise.all([raw("index.html"), raw("teams.js")]);
  const nf = html.includes("const FIX = (TD?TD.fix:["), a = nf ? html.indexOf("const FIX = (TD?TD.fix:[") + 23 : html.indexOf("const FIX = [") + 12;
  const teams = { kb: { he: "ילדים ב׳", ar: "الأولاد ب׳",
    fix: JSON.parse(html.slice(a, html.indexOf(nf ? "]).map(([r,d,o,h,tm,od])" : "].map(([r,d,o,h,tm,od])") + 1)),
    oppAr: JSON.parse(html.match(/const OPP_AR=(?:TD\?TD\.oppAr:)?(\{[^\n]*?\});/)[1]),
    town: JSON.parse(html.match(/const TOWN=(?:TD\?TD\.town:)?(\{[^\n]*?\});/)[1]) } };
  try { const T = JSON.parse(tjs.slice(tjs.indexOf("window.TEAMS=") + 13, tjs.lastIndexOf(";"))); for (const id in T) if (id !== "kb") teams[id] = T[id]; } catch (e) { console.error("teams.js: " + e.message); }
  return teams;
}
const isoFromDmy = s => { const [d, m, y] = s.split("/"); return `20${y}-${m}-${d}`; };
// seconds from now until hh:mm today in Israel (at least 30 min; 6 h when there is no time)
const ttlUntil = hhmm => { const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || ""); if (!m) return 21600; const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map(x => [x.type, x.value])); return Math.max(1800, ((+m[1]) * 60 + (+m[2]) - (+p.hour * 60 + +p.minute)) * 60); };
// Israel date + quarter-hour tick ("HH:MM", minutes floored to 00/15/30/45) for a given moment
const ilAt = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map(x => [x.type, x.value])); return { date: `${p.year}-${p.month}-${p.day}`, tick: `${p.hour}:${String(Math.floor(+p.minute / 15) * 15).padStart(2, "0")}` }; };
const q15 = hhmm => { const m = /^(\d{1,2}):(\d{2})/.exec(hhmm || ""); if (!m) return ""; return `${String(+m[1]).padStart(2, "0")}:${String(Math.floor(+m[2] / 15) * 15).padStart(2, "0")}`; };
// when a training's reminder goes out: its own "remind", else 11:00 (training from 13:00) or 2 h before (not before 06:00)
const trainRemindAt = s => { if (s.remind) return q15(s.remind); const m = /^(\d{1,2}):(\d{2})/.exec(s.time || ""); if (!m) return "11:00"; const t = +m[1] * 60 + +m[2]; if (t >= 13 * 60) return "11:00"; const r = Math.max(6 * 60, t - 120); return q15(`${Math.floor(r / 60)}:${r % 60}`); };
const ilNow = () => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map(x => [x.type, x.value])); return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour }; };

// tick: "HH:MM" quarter hour, or "*" = every training reminder of the day (dry run)
async function reminderMsgs(tick, today, pre) {
  const [teams, all] = pre || await Promise.all([loadSite(), loadResults()]);
  const msgs = [];
  for (const id in teams) {
    const pre = id === "kb" ? "" : id + "__", res = {};
    for (const k in all) { if (id === "kb" ? !k.includes("__") : k.startsWith(pre)) res[k.slice(pre.length)] = all[k]; }
    msgs.push(...teamReminder(tick, today, id, teams[id], res));
  }
  return msgs;
}
function teamReminder(tick, today, id, team, res) {
  const { fix, oppAr = {}, town = {} } = team, tp = (id === "kb" ? "" : id + "_") + "remind_", lbl = l => " · " + (team[l] || "");
  const S = team.s || { he: { leagueFull: "ליגת ילדים ב׳", cupFull: "גביע ילדים ב׳" }, ar: { leagueFull: "دوري الأولاد ب׳", cupFull: "كأس الأولاد ب׳" } };
  const games = [];
  for (const [r, d, o, h, tm] of fix) {
    const x = res["r" + r] || {};
    games.push({ comp: "league", r, o, home: typeof x.home === "boolean" ? x.home : !!h, date: x.date || isoFromDmy(d), time: x.time || tm || "", x });
  }
  for (const x of Object.values(res)) if (x && x.comp === "lg" && x.date) games.push({ comp: "league", r: x.round || "", o: x.opponent || "", home: !!x.home, date: x.date, time: x.time || "", x });
  for (const x of Object.values(res)) if (x && x.comp === "cup" && x.date) games.push({ comp: "cup", o: x.opponent || "", home: !!x.home, date: x.date, time: x.time || "", stage: x.stage || "", x });
  const todays = games.filter(g => g.date === today && !(g.x.us != null && g.x.them != null));
  const msgs = [];
  if (tick === "07:00") {
    for (const g of todays) {
      const heWhere = g.x.venue || (g.home ? "אצטדיון טירה" : (town[g.o] || [])[0] || "");
      const arWhere = g.x.venue || (g.home ? "ملعب الطيرة" : (town[g.o] || [])[1] || "");
      const heComp = g.comp === "cup" ? `${S.he.cupFull}${g.stage ? " · " + g.stage : ""}` : (g.r ? `${S.he.leagueFull} · מחזור ${g.r}` : S.he.leagueFull);
      const arComp = g.comp === "cup" ? S.ar.cupFull : (g.r ? `${S.ar.leagueFull} · المرحلة ${g.r}` : S.ar.leagueFull);
      const ttl = ttlUntil(g.time);
      msgs.push({ topic: tp + "he", ttl, title: `⚽ היום משחק!${g.time ? " " + g.time : ""}${lbl("he")}`,
        body: `צעירי טירה מול ${g.o} · ${g.home ? "בית" : "חוץ"}${heWhere ? " · " + heWhere : ""}\n${heComp} · בהצלחה! 💙` });
      msgs.push({ topic: tp + "ar", ttl, title: `⚽ مباراة اليوم!${g.time ? " " + g.time : ""}${lbl("ar")}`,
        body: `شباب الطيرة ضد ${oppAr[g.o] || g.x.opponentAr || g.o} · ${g.home ? "على أرضنا" : "خارج أرضنا"}${arWhere ? " · " + arWhere : ""}\n${arComp} · بالتوفيق! 💙` });
    }
  }
  {
    const tr = res._train || {};
    const dow = new Date(today + "T12:00:00Z").getUTCDay();
    const DAY_HE = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
    const DAY_AR = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
    // weekly trainings are skipped on game days; one-off trainings always count
    const weekly = todays.length ? [] : (tr.slots || []).filter(s => +s.d === dow);
    const once = (tr.extra || []).filter(s => s.date === today);
    const trs = [...weekly, ...once].filter(s => !(tr.cancel || {})[today + "_" + (s.time || "")] && (tick === "*" || trainRemindAt(s) === tick)).sort((a, b) => (a.time || "").localeCompare(b.time || ""));
    for (const s of trs) {
      const ttl = ttlUntil(s.time);
      msgs.push({ topic: tp + "he", ttl, title: `🗓️ היום אימון${s.time ? " ב-" + s.time : ""}${lbl("he")}`, body: `צעירי טירה · יום ${DAY_HE[dow]}${s.place ? " · " + s.place : ""}\nנתראה במגרש! 💙` });
      msgs.push({ topic: tp + "ar", ttl, title: `🗓️ اليوم تدريب${s.time ? " الساعة " + s.time : ""}${lbl("ar")}`, body: `شباب الطيرة · ${DAY_AR[dow]}${s.place ? " · " + s.place : ""}\nنلتقي في الملعب! 💙` });
    }
  }
  return msgs;
}


// ---------- game times from the Israel Football Association ----------
// The cron checks one team every quarter hour (all teams about every 75 min, 06:00-22:59) on its
// football.org.il team page. When the IFA date or time of a league game changes, it writes the new
// value to Firestore results/<key> and keeps what it saw in ifaDate/ifaTime. A manual edit on the
// site stays until the IFA itself changes that game again (the latest change wins).
// Games in the next 10 days also get a push ("remind" topic).
// GET /?dry=ifa&team=kb -> what was read from the IFA page and what would change (nothing is written)
const IFA_SEASON = 28, IFA_KB = 3840;
const ifaTeams = teams => Object.entries(teams).map(([id, t]) => [id, id === "kb" ? IFA_KB : t.ifa]).filter(([, n]) => n);
const norm = s => String(s || "").replace(/["'״׳`.\-–,()]/g, "").replace(/\s+/g, " ").trim();
async function ifaGames(tid) {
  const r = await fetch(`https://www.football.org.il/team-details/?team_id=${tid}&season_id=${IFA_SEASON}`, { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "text/html" } });
  if (!r.ok) throw new Error("ifa " + r.status);
  const html = (await r.text()).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  const out = [];
  for (const part of html.split(/class=["'][^"']*table_row/).slice(1)) {
    const chunk = part.slice(0, 4000), f = {};
    for (const m of chunk.matchAll(/sr-only['"]?>\s*([^<]+?)\s*<\/span>\s*([^<]*)/g)) f[m[1].trim()] = m[2].trim();
    const text = chunk.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " | ").replace(/\s+/g, " ");
    const d = (f["תאריך"] || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/) || text.match(/(\d{1,2})\/(\d{1,2})\/(20\d{2})/);
    if (!d) continue;
    const tm = (f["שעה"] || "").match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/) || text.replace(/\d{1,2}\/\d{1,2}\/\d{2,4}/g, "").match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    const rm = (f["מחזור"] || "").match(/(\d+)/) || text.match(/מחזור\s*\|?\s*(\d+)/), rd = rm ? +rm[1] : 0;
    const y = d[3].length === 2 ? "20" + d[3] : d[3];
    out.push({ date: `${y}-${d[2].padStart(2, "0")}-${d[1].padStart(2, "0")}`, time: tm && tm[0] !== "00:00" ? `${tm[1].padStart(2, "0")}:${tm[2]}` : "", round: rd, venue: (f["אצטדיון"] || "").trim(), text: norm(text) });
  }
  return out;
}
// changes for one team: [{key, r, o, date, time, prev:{date,time}, set:{...}, notify}]
function ifaPlan(id, team, res, games, today) {
  const pre = id === "kb" ? "" : id + "__", plan = [];
  const lim = new Date(Date.parse(today + "T12:00:00Z") + 10 * 864e5).toISOString().slice(0, 10);
  for (const [r, d, o, h, tm] of team.fix || []) {
    const key = "r" + r, x = res[key] || {};
    if (x.us != null && x.them != null) continue;
    const on = norm(o);
    const cand = games.filter(g => on && g.text.includes(on));
    const g = cand.find(g => g.round === r) || (cand.length === 1 && !cand[0].round ? cand[0] : null);
    if (!g || g.date < today || (g.date === today && g.time && g.time <= ilAt(Date.now()).tick)) continue; // skip games already played
    const curDate = x.date || isoFromDmy(d), curTime = x.time || tm || "";
    const set = {};
    if (g.date !== (x.ifaDate || "")) { set.ifaDate = g.date; if (g.date !== curDate) set.date = g.date; }
    if (g.time && g.time !== (x.ifaTime || "")) { set.ifaTime = g.time; if (g.time !== curTime) set.time = g.time; }
    if (!Object.keys(set).length) continue;
    const changed = "date" in set || "time" in set;
    plan.push({ key: pre + key, r, o, date: set.date || curDate, time: set.time || curTime, prev: { date: curDate, time: curTime }, set, notify: changed && (set.date || curDate) <= lim, newTime: !curTime });
  }
  return plan;
}
async function fsPatch(env, key, set) {
  const at = await accessToken(env, FS_SCOPE);
  const mask = Object.keys(set).map(k => "updateMask.fieldPaths=" + k).join("&");
  const fields = {}; for (const k in set) fields[k] = { stringValue: String(set[k]) };
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/results/${encodeURIComponent(key)}?${mask}`, { method: "PATCH", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (!r.ok) throw new Error("firestore " + r.status + " " + (await r.text()).slice(0, 200));
}
function ifaPushes(id, team, p) {
  const tp = (id === "kb" ? "" : id + "_") + "remind_", oppAr = team.oppAr || {};
  const DAY_HE = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"], DAY_AR = ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"];
  const dt = new Date(p.date + "T12:00:00Z"), dow = dt.getUTCDay(), dm = `${p.date.slice(8)}/${p.date.slice(5, 7)}`;
  const heT = p.newTime ? "🕐 נקבעה שעה למשחק" : "🕐 עדכון במועד המשחק", arT = p.newTime ? "🕐 تحدّد موعد المباراة" : "🕐 تعديل في موعد المباراة";
  const ttl = Math.max(3600, Math.min(86400, Math.floor((Date.parse(p.date + "T20:00:00Z") - Date.now()) / 1000)));
  return [
    { topic: tp + "he", ttl, title: `${heT} · ${team.he || ""}`, body: `צעירי טירה מול ${p.o} · יום ${DAY_HE[dow]} ${dm}${p.time ? " · " + p.time : ""}` },
    { topic: tp + "ar", ttl, title: `${arT} · ${team.ar || ""}`, body: `شباب الطيرة ضد ${oppAr[p.o] || p.o} · ${DAY_AR[dow]} ${dm}${p.time ? " · " + p.time : ""}` },
  ];
}
function teamRes(id, all) { const pre = id === "kb" ? "" : id + "__", res = {}; for (const k in all) { if (id === "kb" ? !k.includes("__") : k.startsWith(pre)) res[k.slice(pre.length)] = all[k]; } return res; }
async function ifaSync(env, id, teams, all, today, write) {
  const tid = id === "kb" ? IFA_KB : (teams[id] || {}).ifa;
  if (!tid) return { id, error: "no ifa id" };
  const games = await ifaGames(tid);
  const plan = ifaPlan(id, teams[id], teamRes(id, all), games, today);
  if (write) {
    for (const p of plan) await fsPatch(env, p.key, p.set);
    const msgs = plan.filter(p => p.notify).flatMap(p => ifaPushes(id, teams[id], p));
    if (msgs.length) await sendAll(env, msgs);
    if (plan.length) console.log("ifa", id, JSON.stringify(plan.map(p => [p.key, p.set])));
  }
  return { id, ifa: tid, games: games.map(({ text, ...g }) => g), plan };
}
// football.org.il answers 403 to the cron, so the sync rides on the app's own visits: every app open
// asks /table, and that request checks the next team whose last check is over 20 minutes old (06:00-22:59).
async function ifaDue(env) {
  try {
    const n = ilAt(Date.now()), hh = +n.tick.slice(0, 2);
    if (hh < 6 || hh > 22) return;
    const cache = caches.default, mark = id => new Request("https://push.dibdrive.com/ifasync/" + id);
    const teams = await loadSite(), list = ifaTeams(teams);
    for (const [id] of list) {
      if (await cache.match(mark(id))) continue;
      await cache.put(mark(id), new Response("1", { headers: { "Cache-Control": "public, max-age=1200" } }));
      await ifaSync(env, id, teams, await loadResults(), n.date, true);
      return;
    }
  } catch (e) { console.error("ifa sync: " + String(e.message || e)); }
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (req.method === "GET") {
      const tq = new URL(req.url).searchParams;
      if (new URL(req.url).pathname === "/table") ctx.waitUntil(ifaDue(env));
      if (new URL(req.url).pathname === "/table" && /^\d{1,6}$/.test(tq.get("ifa") || "")) return ifaTable(tq.get("ifa"), /^\d{1,3}$/.test(tq.get("s") || "") ? tq.get("s") : "28", ctx);
      if (new URL(req.url).pathname === "/table" && /^\d{1,6}$/.test(tq.get("vole") || "")) return voleTable(tq.get("vole"), ctx);
      const dry = new URL(req.url).searchParams.get("dry");
      if (dry === "ifa") { const id = tq.get("team") || "kb"; const n = ilAt(Date.now()); const [teams, all] = await Promise.all([loadSite(), loadResults()]); if (!teams[id]) return json({ error: "team", teams: Object.keys(teams) }, 400); try { return json({ dry, today: n.date, ...(await ifaSync(env, id, teams, all, n.date, false)) }); } catch (e) { return json({ error: String(e.message || e) }, 502); } }
      if (dry === "game" || dry === "training" || /^\d{2}:\d{2}$/.test(dry || "")) { const n = ilAt(Date.now()); const tick = dry === "game" ? "07:00" : dry === "training" ? "*" : q15(dry); return json({ dry, today: n.date, now: n.tick, tick, msgs: await reminderMsgs(tick, n.date) }); }
      return json({ ok: true, service: "tira-push" });
    }
    if (req.method !== "POST") return json({ error: "method" }, 405);
    const tok = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    let p; try { p = await req.json(); } catch { return json({ error: "bad json" }, 400); }
    if (!(await isAdmin(tok))) {
      const ct = /^[a-z][a-z0-9]{0,9}$/.test((p && p.team) || "") ? p.team : "kb";
      if (!(p && await isFbCoach(tok, ct))) return json({ error: "unauthorized" }, 401);
    }
    const cat = CATS.includes(p.cat) ? p.cat : "live";
    const snd = SNDS.includes(p.snd) ? p.snd : undefined;
    const team = /^[a-z][a-z0-9]{0,9}$/.test(p.team || "") && p.team !== "kb" ? p.team + "_" : "";
    const msgs = ["he", "ar"].filter(l => p[l] && p[l].title).map(l => ({ topic: `${team}${cat}_${l}`, title: String(p[l].title).slice(0, 120), body: String(p[l].body || "").slice(0, 300), snd, ttl: TTL[cat] }));
    if (!msgs.length) return json({ error: "empty" }, 400);
    let out; try { out = await sendAll(env, msgs); } catch (e) { console.error("send failed: " + String(e.message || e)); return json({ error: String(e.message || e) }, 500); }
    const ok = out.every(o => o.status === 200);
    return json({ ok, out }, ok ? 200 : 502);
  },
  async scheduled(event, env, ctx) {
    const n = ilAt(event.scheduledTime || Date.now());
    const pre = await Promise.all([loadSite(), loadResults()]);
    const msgs = await reminderMsgs(n.tick, n.date, pre);
    if (msgs.length) console.log("reminder", n.date, n.tick, msgs.length + " msgs");
    if (msgs.length) await sendAll(env, msgs);
  },
};
