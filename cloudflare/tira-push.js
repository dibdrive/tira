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
// - Every quarter hour (cron) it syncs, two teams at a time, league game dates/times from football.org.il and fills in missing results
//   (football.org.il for נערים ג׳, vole.one.co.il for the children's leagues); GET /?dry=ifa|results&team=kb previews it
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
// League table from the Israel Football Association site (football.org.il), cached for 5 minutes.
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
  const res = new Response(JSON.stringify({ rows, at: Date.now() }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
  if (ctx) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

// League table from vole.one.co.il (ONE), same shape as ifaTable, cached for 5 minutes.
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
  const res = new Response(JSON.stringify({ rows, at: Date.now() }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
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
// updateTime of each results doc as last read; a write that must happen once (it sends a push) is made
// conditional on it, so two worker copies running at once (different data centers) cannot both send the push.
const UT = {};
// reads go with the service account's token: anonymous reads from Cloudflare are rate-limited (429)
let ENV = null;
const fsAuth = async () => ENV ? { headers: { Authorization: "Bearer " + await accessToken(ENV, FS_SCOPE) } } : {};
async function loadResults() {
  const out = {}; let page = "";
  do {
    const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/results?pageSize=300${page ? "&pageToken=" + page : ""}`, await fsAuth());
    // a failed read must stop the sync: an empty list would look like "no results yet" and resend everything
    if (!r.ok) throw new Error("firestore list " + r.status);
    const j = await r.json();
    if (j.error) throw new Error("firestore list " + (j.error.status || j.error.code));
    for (const d of j.documents || []) { const k = d.name.split("/").pop(); out[k] = fsVal({ mapValue: { fields: d.fields || {} } }); UT[k] = d.updateTime; }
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
    out.push({ date: `${y}-${d[2].padStart(2, "0")}-${d[1].padStart(2, "0")}`, time: tm && tm[0] !== "00:00" ? `${tm[1].padStart(2, "0")}:${tm[2]}` : "", round: rd, venue: (f["אצטדיון"] || "").trim(), gid: +((chunk.match(/game_id=(\d+)/) || [])[1] || 0), game: (f["משחק"] || "").trim(), res: ((f["תוצאה"] || "").match(/^(\d+)\s*-\s*(\d+)$/) || []).slice(1, 3).map(Number), text: norm(text) });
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
async function fsPatch(env, key, set, once) {
  const at = await accessToken(env, FS_SCOPE);
  let mask = Object.keys(set).map(k => "updateMask.fieldPaths=" + k).join("&");
  if (once) mask += UT[key] ? "&currentDocument.updateTime=" + encodeURIComponent(UT[key]) : "&currentDocument.exists=false";
  const fields = {}; for (const k in set) fields[k] = toFs(set[k]);
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/results/${encodeURIComponent(key)}?${mask}`, { method: "PATCH", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" }, body: JSON.stringify({ fields }) });
  if (once && (r.status === 400 || r.status === 409 || r.status === 412)) { console.log("skip (already done elsewhere) " + key); return false; }
  if (!r.ok) throw new Error("firestore " + r.status + " " + (await r.text()).slice(0, 200));
  if (once) { try { UT[key] = (await r.json()).updateTime || UT[key]; } catch {} }
  return true;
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
function ifaPushesMany(id, team, ps) {
  const tp = (id === "kb" ? "" : id + "_") + "remind_", oppAr = team.oppAr || {};
  const line = (p, ar) => { const dm = `${p.date.slice(8)}/${p.date.slice(5, 7)}`; return `${ar ? (oppAr[p.o] || p.o) : p.o} · ${dm}${p.time ? " · " + p.time : ""}`; };
  const ttl = Math.max(3600, Math.min(86400, Math.floor((Date.parse(ps[0].date + "T20:00:00Z") - Date.now()) / 1000)));
  return [
    { topic: tp + "he", ttl, title: `🕐 עודכנו ${ps.length} משחקים · ${team.he || ""}`, body: ps.map(p => line(p, false)).join("\n") },
    { topic: tp + "ar", ttl, title: `🕐 تحديث ${ps.length} مباريات · ${team.ar || ""}`, body: ps.map(p => line(p, true)).join("\n") },
  ];
}
function teamRes(id, all) { const pre = id === "kb" ? "" : id + "__", res = {}; for (const k in all) { if (id === "kb" ? !k.includes("__") : k.startsWith(pre)) res[k.slice(pre.length)] = all[k]; } return res; }
async function ifaSync(env, id, teams, all, today, write) {
  const tid = id === "kb" ? IFA_KB : (teams[id] || {}).ifa;
  if (!tid) return { id, error: "no ifa id" };
  const games = await ifaGames(tid);
  const plan = ifaPlan(id, teams[id], teamRes(id, all), games, today);
  if (write) {
    for (const p of plan) p.done = await fsPatch(env, p.key, p.set, true);
    const due = plan.filter(p => p.notify && p.done);
    // several games updated at once -> one message per language for the team, listing them all
    const msgs = due.length > 1 ? ifaPushesMany(id, teams[id], due) : due.flatMap(p => ifaPushes(id, teams[id], p));
    if (msgs.length) await sendAll(env, msgs);
    if (plan.length) console.log("ifa", id, JSON.stringify(plan.map(p => [p.key, p.set])));
  }
  return { id, ifa: tid, games: games.map(({ text, ...g }) => g), plan };
}
// ---------- results ----------
// A finished league game that has no score in the app gets one: נערים ג׳ from its football.org.il game page
// (score, scorers, line-up, subs, yellow cards), the children's leagues from vole.one.co.il (score only).
// A game that already has a score (typed by hand or kept live by a coach) is never touched.
// A game from the last day also gets a "result" push. GET /?dry=results&team=kb previews it.
// ---------- auto-live (teams with "autoLive": true in teams.js) ----------
// During a game it reads the IFA game page every minute and writes the score, goals, cards and subs
// into results/<team>__r<N> as a live game (live.auto = true), with the same pushes as a manual live game.
// If an admin or coach starts the live game by hand (live without auto), the worker leaves the game alone.
const ilOff = ms => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jerusalem", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms)).map(x => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000; };
const ilTs = (date, time) => { const u = Date.parse(`${date}T${time}:00Z`); return u - ilOff(u - 2 * 3600e3); };
async function fsGet(key) { const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/results/${encodeURIComponent(key)}`, await fsAuth()); if (r.status === 404) { delete UT[key]; return {}; } if (!r.ok) throw new Error("firestore get " + r.status); const j = await r.json(); UT[key] = j.updateTime; return fsVal({ mapValue: { fields: j.fields || {} } }) || {}; }
async function autoLive(env, ms, write) {
  const tjs = await fetch("https://raw.githubusercontent.com/dibdrive/tira/main/teams.js", { cf: { cacheTtl: 300 } }).then(r => r.text());
  const T = JSON.parse(tjs.slice(tjs.indexOf("window.TEAMS=") + 13, tjs.lastIndexOf(";")));
  const today = ilAt(ms).date, out = [], hh = +ilAt(ms).tick.slice(0, 2);
  if (write && (hh < 7 || hh > 23)) return { today, games: out };
  for (const [id, team] of Object.entries(T)) {
    if (!team.autoLive || !team.ifa) continue;
    const HL = team.half || 45, BK = team.brk || 15;
    for (const [r, d, o, h, tm] of team.fix || []) {
      const fd = isoFromDmy(d);
      if (Math.abs(Date.parse(fd) - Date.parse(today)) > 12 * 864e5) continue;
      const key = id + "__r" + r;
      // keep database reads low: remember each game's date for 30 minutes and read the game itself only on its day
      const ck = new Request("https://push.dibdrive.com/autolive-date/" + key), hit = await caches.default.match(ck);
      if (hit) { const c = await hit.json(); if (c.date !== today) continue; }
      const x = await fsGet(key);
      const date = x.date || fd, time = x.time || tm;
      if (!hit) await caches.default.put(ck, new Response(JSON.stringify({ date }), { headers: { "Cache-Control": "public, max-age=1800" } }));
      if (date !== today || !time) continue;
      const kick = ilTs(date, time), el = (ms - kick) / 60000;
      if (el < -1 || el > 360) continue;
      const L = x.live || null;
      if (L && !L.auto) { out.push({ key, skip: "manual live" }); continue; }
      if (L && L.st === "FT") continue;
      if (!L && x.us != null) continue;
      const home = typeof x.home === "boolean" ? x.home : !!h;
      const games = await ifaGames(team.ifa);
      const g = games.find(g => g.round === r) || games.find(g => g.date === date && g.text.includes(norm(o)));
      const fin = g && g.res && g.res.length === 2 ? (home ? { us: g.res[1], them: g.res[0] } : { us: g.res[0], them: g.res[1] }) : null;
      let rec = null;
      if (g && g.gid) { try { const p = await fetch("https://www.football.org.il/leagues/games/game/?game_id=" + g.gid, { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "text/html" } }); if (p.ok) rec = ifaGameRec(await p.text(), { home, gid: g.gid }, team.roster, HL); } catch (e) { console.error("autolive game " + g.gid + ": " + e.message); } }
      const ev = rec ? rec.events : (x.events || []), xev = rec ? rec.xev : (x.xev || []);
      const us = fin ? fin.us : ev.filter(e => e.side === "us").length, them = fin ? fin.them : ev.filter(e => e.side === "them").length;
      const t1 = kick, e1 = kick + (HL + 2) * 60000, t2 = e1 + BK * 60000;
      let st = el < 0 ? "pre" : el < HL + 2 ? "1H" : el < HL + 2 + BK ? "HT" : "2H";
      if (fin) st = "FT";
      if (!fin && el > 300) { // IFA never showed a final score: hand the game back to the normal result import
        if (write && L) await fsPatch(env, key, { live: null, us: null, them: null });
        out.push({ key, giveUp: true }); continue; }
      const live = { st, t1, auto: true }; if (st !== "1H" && st !== "pre") live.e1 = e1; if (st === "2H" || st === "FT") live.t2 = t2; if (st === "FT") live.e2 = (L && L.e2) || ms;
      const set = { live, us, them, events: ev, xev };
      if (rec) { set.squad = rec.squad.length ? rec.squad : (x.squad || []); if (rec.captain != null) set.captain = rec.captain; set.scorers = rec.scorers; }
      if (st === "FT" && !rec) set.scorers = x.scorers || [];
      const prevSt = L ? L.st : null, prevEv = x.events || [], prevX = x.xev || [];
      const changed = prevSt !== st || x.us !== us || x.them !== them || prevEv.length !== ev.length || prevX.length !== xev.length;
      out.push({ key, el: Math.round(el), st, us, them, events: ev.length, xev: xev.length, gid: g ? g.gid : null, changed });
      if (!write || !changed) continue;
      if (!(await fsPatch(env, key, set, true))) continue;
      const oAr = (team.oppAr || {})[o] || x.opponentAr || o, nmHe = "צעירי טירה " + (team.he || ""), nmAr = "شباب الطيرة " + (team.ar || "");
      const sc = `${them}:${us}`, msgs = [];
      const both = (cat, he, ar, snd) => { msgs.push({ topic: `${id}_${cat}_he`, ttl: TTL[cat], title: he[0], body: he[1], snd }); msgs.push({ topic: `${id}_${cat}_ar`, ttl: TTL[cat], title: ar[0], body: ar[1], snd }); };
      const pn = no => { const p = (team.roster || []).find(q => q[0] === no); return p ? `${p[1]} (${no})` : `#${no}`; };
      const pnAr = no => { const a = (team.arNames || {})[no]; return a ? `${a} (${no})` : pn(no); };
      if (prevSt !== st && st !== "pre") {
        if (st === "1H") both("live", ["🟢 המשחק התחיל!", `${nmHe} – ${o}`], ["🟢 بدأت المباراة!", `${nmAr} – ${oAr}`], "whistle");
        if (st === "HT") both("live", [`⏸ מחצית: ${nmHe} ${sc} ${o}`, "לפי אתר ההתאחדות"], [`⏸ استراحة: ${nmAr} ${sc} ${oAr}`, "حسب موقع الاتحاد"], "whistle");
        if (st === "2H" && prevSt) both("live", ["▶️ המחצית השנייה התחילה", `${nmHe} ${sc} ${o}`], ["▶️ بدأ الشوط الثاني", `${nmAr} ${sc} ${oAr}`], "whistle");
        if (st === "FT") both("result", [`🏁 סיום: ${nmHe} ${sc} ${o}`, us > them ? "ניצחון! 💙" : us === them ? "תיקו" : "הפסד"], [`🏁 النهاية: ${nmAr} ${sc} ${oAr}`, us > them ? "فوز! 💙" : us === them ? "تعادل" : "خسارة"], "whistle");
      }
      if (st !== "FT") {
        const seen = new Set(prevEv.map(e => e.side + "|" + e.min + "|" + (e.no ?? "")));
        for (const e of ev) { if (seen.has(e.side + "|" + e.min + "|" + (e.no ?? ""))) continue;
          if (e.side === "us") both("live", [`⚽ גול! ${nmHe} ${sc}`, `${e.no != null ? pn(e.no) + " " : ""}${e.min}' · מול ${o}`], [`⚽ هدف! ${nmAr} ${sc}`, `${e.no != null ? pnAr(e.no) + " " : ""}${e.min}' · ضد ${oAr}`], "goal_us");
          else both("live", [`גול ל${o}`, `${nmHe} ${sc} · ${e.min}'`], [`هدف لـ${oAr}`, `${nmAr} ${sc} · ${e.min}'`], "goal_them"); }
        const seenX = new Set(prevX.map(e => e.t + "|" + e.min + "|" + (e.no ?? e.in ?? "")));
        for (const e of xev) { if (seenX.has(e.t + "|" + e.min + "|" + (e.no ?? e.in ?? ""))) continue;
          if (e.t === "sub") both("live", [`🔄 חילוף ${e.min}' · ${nmHe}`, `⬆ ${pn(e.in)}  ⬇ ${pn(e.out)} · מול ${o}`], [`🔄 تبديل ${e.min}' · ${nmAr}`, `⬆ ${pnAr(e.in)}  ⬇ ${pnAr(e.out)} · ضد ${oAr}`]);
          else both("live", [`${e.t === "r" ? "🟥 כרטיס אדום" : "🟨 כרטיס צהוב"} ${e.min}' · ${nmHe}`, `${pn(e.no)} · מול ${o}`], [`${e.t === "r" ? "🟥 بطاقة حمراء" : "🟨 بطاقة صفراء"} ${e.min}' · ${nmAr}`, `${pnAr(e.no)} · ضد ${oAr}`]); }
      }
      if (msgs.length) await sendAll(env, msgs);
      console.log("autolive", key, st, us + "-" + them, msgs.length + " msgs");
    }
  }
  return { today, games: out };
}
const VOLE_KB = 1256;
const voleId = (id, t) => id === "kb" ? VOLE_KB : +((String((t || {}).table || "").match(/vole\.one\.co\.il\/league\/(\d+)/) || [])[1] || 0);
const normT = s => norm(s).replace(/צו פיוס/g, "").replace(/\s+/g, " ").trim();
const sameTeam = (a, b) => { a = normT(a); b = normT(b); const inc = (x, y) => x.includes(y) && !/\d/.test(x.replace(y, "")); return !!a && !!b && (a === b || inc(a, b) || inc(b, a)); };
const isUs = s => normT(s).includes("צעירי טירה");
const toFs = v => v === null || v === undefined ? { nullValue: null } : typeof v === "boolean" ? { booleanValue: v } : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : Array.isArray(v) ? { arrayValue: { values: v.map(toFs) } } : typeof v === "object" ? { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toFs(x)])) } } : { stringValue: String(v) };
async function voleGames(league, tid) {
const get = r => fetch("https://vole.one.co.il/api/leagues/rounds?league_id=" + league + (r != null ? "&round=" + r : ""), { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "application/json" } }).then(r => r.ok ? r.json() : null).catch(() => null);
const cur = await get(null); if (!cur) return [];
const n = ((cur.league || {}).round || {}).number || 1;
const more = await Promise.all([n - 2, n - 3].filter(r => r >= 0).map(get));
const out = [];
for (const j of [cur, ...more]) for (const g of (j && j.games) || []) {
const h = g.home || {}, a = g.away || {}, hid = ((h.team || {}).provider || {}).id, aid = ((a.team || {}).provider || {}).id;
if (!g.is_finished || (hid !== tid && aid !== tid) || typeof h.goals !== "number" || typeof a.goals !== "number") continue;
const home = hid === tid, o = home ? a : h;
out.push({ date: ilAt(Date.parse(g.date)).date, opp: ((o.team || {}).provider || {}).name || ((o.team || {}).one || {}).name || "", home, us: home ? h.goals : a.goals, them: home ? a.goals : h.goals });
}
return out;
}
// IFA team page rows: game "home - away", result "away-home"
function ifaFinished(games) {
return games.filter(g => g.res && g.res.length === 2 && g.game.includes(" - ")).map(g => {
const [hn, an] = g.game.split(" - "), home = isUs(hn) && !isUs(an);
return { date: g.date, opp: (home ? an : hn).trim(), home, us: home ? g.res[1] : g.res[0], them: home ? g.res[0] : g.res[1], gid: g.gid };
});
}
// the fixture a finished game belongs to: the closest-dated game against that opponent (within 45 days); only if it has no score
function resultPlan(id, team, res, fin) {
const pre = id === "kb" ? "" : id + "__", plan = [], used = new Set();
for (const g of fin) {
let best = null;
for (const [r, d, o] of team.fix || []) {
if (!sameTeam(o, g.opp)) continue;
const x = res["r" + r] || {}, dd = Math.abs(Date.parse(x.date || isoFromDmy(d)) - Date.parse(g.date)) / 864e5;
if (!best || dd < best.dd) best = { r, o, x, dd };
}
if (!best || best.dd > 45 || used.has(best.r)) continue;
const done = best.x.us != null || best.x.them != null;
// already has a score but no cards/subs yet: fill those in from the IFA game page (no push)
if (done && (best.x.xev != null || !(g.gid > 0) || best.x.us !== g.us)) continue;
used.add(best.r);
plan.push({ key: pre + "r" + best.r, r: best.r, o: best.o, g, fill: done });
}
return plan;
}
function ifaGameRec(html, g, roster, half) {
const H = ["ביתית הרכב פותח", "אורחת הרכב פותח", "ביתית מחליפים", "אורחת מחליפים", "ביתית לא שותפו"];
const pos = H.map(h => { const m = new RegExp("<h2[^>]*>\\s*" + h + "\\s*</h2>").exec(html); return m ? m.index : -1; });
if (pos.some(p => p < 0)) return null;
const seg = i => html.slice(pos[i], pos[i + 1]);
const players = s => [...s.matchAll(/<span class="number">\s*מס'\s*(\d+)\s*<\/span>\s*<span class="name">\s*<b>([^<]+)<\/b>([^<]*)<\/span>\s*<span class="moves">([\s\S]*?)<\/div>/g)].map(m => ({
no: +m[1], name: m[2].trim(), cap: /\(C\)/.test(m[3]),
ev: [...m[4].matchAll(/<span class="sr-only[^"]*">([^<]+)<\/span>\s*<span class="sr-only">דקה<\/span>\s*(\d+)/g)].map(e => [e[1].trim(), +e[2]]) }));
const hxi = players(seg(0)), axi = players(seg(1)), hsub = players(seg(2)), asub = players(seg(3));
const [xi0, sub0, oxi, osub] = g.home ? [hxi, hsub, axi, asub] : [axi, asub, hxi, hsub];
const all = [...xi0, ...sub0], oall = [...oxi, ...osub], R = Object.fromEntries((roster || []).map(([n, nm]) => [n, nm]));
const nm = p => (R[p.no] || p.name) + " (" + p.no + ")";
const h = m => m <= (half || 40) ? 1 : 2, ts = m => 1794000000000 + m;
let n = 0; const id = () => "ifa" + g.gid + "_" + (++n);
const events = [], tally = {}, xev = [];
for (const p of all) for (const [t, m] of p.ev) if (t === "שער") { events.push({ id: id(), side: "us", no: p.no, name: nm(p), min: m, h: h(m), ts: ts(m) }); tally[p.no] = (tally[p.no] || 0) + 1; }
for (const p of oall) for (const [t, m] of p.ev) if (t === "שער עצמי") events.push({ id: id(), side: "us", no: null, name: "שער עצמי", min: m, h: h(m), ts: ts(m) });
for (const p of oall) for (const [t, m] of p.ev) if (t === "שער") events.push({ id: id(), side: "them", no: null, name: "", min: m, h: h(m), ts: ts(m) });
for (const p of all) for (const [t, m] of p.ev) if (t === "שער עצמי") events.push({ id: id(), side: "them", no: null, name: "", min: m, h: h(m), ts: ts(m) });
for (const p of all) for (const [t, m] of p.ev) if (/^כרטיס (צהוב|אדום)/.test(t)) xev.push({ id: id(), t: /אדום/.test(t) ? "r" : "y", no: p.no, min: m, h: h(m), ts: ts(m) });
const outs = all.flatMap(p => p.ev.filter(e => e[0] === "יצא").map(e => [e[1], p.no])).sort((a, b) => a[0] - b[0]);
const ins = sub0.flatMap(p => p.ev.filter(e => e[0] === "נכנס").map(e => [e[1], p.no])).sort((a, b) => a[0] - b[0]);
for (const [m, inNo] of ins) { const k = outs.findIndex(o => o[0] === m); if (k >= 0) { xev.push({ id: id(), t: "sub", in: inNo, out: outs[k][1], min: m, h: h(m), ts: ts(m) }); outs.splice(k, 1); } }
const xi = xi0.map(p => p.no).sort((a, b) => a - b), cap = (xi0.find(p => p.cap) || {}).no;
return { scorers: Object.entries(tally).map(([no, c]) => ({ name: nm(all.find(p => p.no === +no)), goals: c })), events, xev, xi, squad: [...new Set(xi.concat(ins.map(i => i[1])))].sort((a, b) => a - b), captain: cap == null ? null : cap, assists: [] };
}
async function resultSync(env, id, teams, all, games, today, write) {
const team = teams[id], tid = id === "kb" ? IFA_KB : team.ifa, res = teamRes(id, all);
const vid = voleId(id, team);
const fin = vid ? await voleGames(vid, tid) : ifaFinished(games || []);
const plan = resultPlan(id, team, res, fin);
const yday = new Date(Date.parse(today + "T12:00:00Z") - 864e5).toISOString().slice(0, 10);
for (const p of plan) {
const x = res["r" + p.r] || {};
if (p.fill) {
if (vid) continue;
try { const r = await fetch("https://www.football.org.il/leagues/games/game/?game_id=" + p.g.gid, { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "text/html" } }); if (r.ok) { const d = ifaGameRec(await r.text(), p.g, team.roster, id === "bg" ? 45 : 40); if (d && d.events.filter(e => e.side === "us").length === x.us) { p.rec = { xev: d.xev }; if (!x.events) p.rec.events = d.events; } else p.rec = { xev: [] }; } } catch (e) { console.error("fill " + p.key + ": " + e.message); }
if (write && p.rec) await fsPatch(env, p.key, p.rec);
continue;
}
let rec = { us: p.g.us, them: p.g.them, date: p.g.date, scorers: x.scorers || [] };
if (!vid && p.g.gid > 0) {
try { const r = await fetch("https://www.football.org.il/leagues/games/game/?game_id=" + p.g.gid, { headers: { "User-Agent": "Mozilla/5.0 (compatible; tira-push)", "Accept": "text/html" } }); if (r.ok) { const d = ifaGameRec(await r.text(), p.g, team.roster, id === "bg" ? 45 : 40); if (d) { const sum = d.events.filter(e => e.side === "us").length; if (sum === p.g.us) Object.assign(rec, d); } } } catch (e) { console.error("ifa game " + p.g.gid + ": " + e.message); }
}
p.rec = rec; p.push = p.g.date >= yday;
if (!write) continue;
if (!(await fsPatch(env, p.key, rec, true))) continue;
if (p.push) {
const oAr = (team.oppAr || {})[p.o] || p.o, tp = (id === "kb" ? "" : id + "_") + "result_";
await sendAll(env, [
{ topic: tp + "he", ttl: TTL.result, title: `🏁 סיום · ${team.he || ""}`, body: `צעירי טירה ${p.g.us} – ${p.g.them} ${p.o}` },
{ topic: tp + "ar", ttl: TTL.result, title: `🏁 نهاية المباراة · ${team.ar || ""}`, body: `شباب الطيرة ${p.g.us} – ${p.g.them} ${oAr}` }]);
}
}
if (write && plan.length) console.log("results", id, JSON.stringify(plan.map(p => [p.key, p.g.us + "-" + p.g.them])));
return { id, finished: fin, plan: plan.map(({ key, o, g, rec, push, fill }) => fill ? ({ key, fill: true, xev: rec && rec.xev ? rec.xev.length : null }) : ({ key, o, us: g.us, them: g.them, date: g.date, push, scorers: rec ? rec.scorers.length : 0 })) };
}

// football.org.il answers 403 to the cron, so the sync rides on requests to /table: every app open, plus the home router
// (GL-MT6000 crontab, every 4 min). Each request and that request checks the next team whose last check is over 20 minutes old (06:00-22:59).
async function fsSet(env, path, fields, merge) {
  const at = await accessToken(env, FS_SCOPE), f = {}; for (const k in fields) f[k] = toFs(fields[k]);
  const mask = merge ? "?" + Object.keys(fields).map(k => "updateMask.fieldPaths=" + k).join("&") : "";
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${path}${mask}`, { method: "PATCH", headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" }, body: JSON.stringify({ fields: f }) });
  if (!r.ok) console.error("fsSet " + path + " " + r.status);
}
// Every quarter hour (07:00-22:45) two teams in turn get their dates/times and missing results checked, from the
// one read of the results that the reminders already made (each team every 45 minutes; a run stays well under
// the 50 outside requests a Worker may make). The outcome goes to sys/status (GET /status, shown to admins).
async function syncAll(env, ms, results, teams) {
  const n = ilAt(ms), list = ifaTeams(teams).map(t => t[0]), per = 2, slots = Math.ceil(list.length / per);
  const pick = list.slice((Math.floor(ms / 900000) % slots) * per).slice(0, per), st = { ts: ms };
  for (const id of pick) {
    try { const sync = await ifaSync(env, id, teams, results, n.date, true); const rs = await resultSync(env, id, teams, results, sync.games, n.date, true);
      st["t_" + id] = { ok: true, at: ms, dates: (sync.plan || []).length, results: (rs.plan || []).length };
    } catch (e) { st["t_" + id] = { ok: false, at: ms, err: String(e.message || e).slice(0, 120) }; console.error("sync " + id + ": " + String(e.message || e)); }
  }
  await fsSet(env, "sys/status", st, true);
}
async function ifaDue(env, colo) {
  try {
    const n = ilAt(Date.now()), hh = +n.tick.slice(0, 2);
    if (hh < 6 || hh > 22) return;
    const cache = caches.default, mark = id => new Request("https://push.dibdrive.com/ifasync/" + id);
    const teams = await loadSite(), list = ifaTeams(teams);
    for (const [id] of list) {
      if (await cache.match(mark(id))) continue;
      await cache.put(mark(id), new Response("1", { headers: { "Cache-Control": "public, max-age=1200" } }));
      const results = await loadResults(), sync = await ifaSync(env, id, teams, results, n.date, true);
      await resultSync(env, id, teams, results, sync.games, n.date, true);
      return;
    }
  } catch (e) { console.error("ifa sync (" + colo + "): " + String(e.message || e)); }
}

export default {
  async fetch(req, env, ctx) {
    ENV = env;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (req.method === "GET") {
      const tq = new URL(req.url).searchParams;
      if (new URL(req.url).pathname === "/status") { try { const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/sys/status`, await fsAuth()); const j = await r.json(); return json(fsVal({ mapValue: { fields: j.fields || {} } }) || {}); } catch (e) { return json({ error: String(e.message || e) }, 502); } }
      if (new URL(req.url).pathname === "/table" && /^\d{1,6}$/.test(tq.get("ifa") || "")) return ifaTable(tq.get("ifa"), /^\d{1,3}$/.test(tq.get("s") || "") ? tq.get("s") : "28", ctx);
      if (new URL(req.url).pathname === "/table" && /^\d{1,6}$/.test(tq.get("vole") || "")) return voleTable(tq.get("vole"), ctx);
      const dry = new URL(req.url).searchParams.get("dry");
      if (dry === "results") { const id = tq.get("team") || "kb"; const n = ilAt(Date.now()); const [teams, all] = await Promise.all([loadSite(), loadResults()]); if (!teams[id]) return json({ error: "team", teams: Object.keys(teams) }, 400); try { const tid = id === "kb" ? IFA_KB : teams[id].ifa; const games = voleId(id, teams[id]) ? [] : await ifaGames(tid); return json({ dry, today: n.date, ...(await resultSync(env, id, teams, all, games, n.date, false)) }); } catch (e) { return json({ error: String(e.message || e) }, 502); } }
      if (dry === "autolive") { try { return json({ dry, ...(await autoLive(env, +(tq.get("at") || Date.now()), false)) }); } catch (e) { return json({ error: String(e.message || e) }, 502); } }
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
    ENV = env;
    const ms = event.scheduledTime || Date.now();
    // the cron may run every minute (for auto-live); reminders still go out once per quarter hour
    try { await autoLive(env, ms, true); } catch (e) { console.error("autolive: " + String(e.message || e)); }
    const mm = new Date(ms).getUTCMinutes();
    if (mm % 15) return;
    const n = ilAt(ms), hh = +n.tick.slice(0, 2);
    const pre = await Promise.all([loadSite(), loadResults()]);
    if (hh >= 7 && hh <= 22) { try { await syncAll(env, ms, pre[1], pre[0]); } catch (e) { console.error("syncAll: " + String(e.message || e)); } }
    if (n.tick === "03:00") { try { await fsSet(env, "backup/" + n.date, { at: ms, data: JSON.stringify(pre[1]) }); } catch (e) { console.error("backup: " + String(e.message || e)); } }
    const msgs = await reminderMsgs(n.tick, n.date, pre);
    if (msgs.length) console.log("reminder", n.date, n.tick, msgs.length + " msgs");
    if (msgs.length) await sendAll(env, msgs);
  },
};
