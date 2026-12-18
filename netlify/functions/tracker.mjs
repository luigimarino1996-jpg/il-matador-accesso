import { getStore } from "@netlify/blobs";
import { createHash, randomBytes } from "node:crypto";

export const config = { path: ["/api/join", "/api/telegram", "/api/setup", "/api/config", "/vai", "/entra", "/api/scegli", "/risposte", "/apri", "/uscite"] };

const env = (key) => process.env[key] ?? "";
const db = () => getStore({ name: "tracker", consistency: "strong" });
const sha256 = (value) => createHash("sha256").update(String(value)).digest("hex");
// Derived from the bot token, so there is no extra secret to configure.
const webhookSecret = () => sha256(`webhook:${env("TELEGRAM_BOT_TOKEN")}`);
// Extra pixels: EXTRA_PIXEL_ID and EXTRA_ACCESS_TOKEN hold comma-separated lists, paired by position.
const extraPixels = () => {
  const tokens = env("EXTRA_ACCESS_TOKEN").split(",").map((t) => t.trim());
  return env("EXTRA_PIXEL_ID").split(",").map((id) => id.trim())
    .map((id, i) => ({ pixel: id, token: tokens[i] || "" }))
    .filter((p) => /^\d{10,20}$/.test(p.pixel));
};
// Where the visitor is, from Netlify's geo data: sent to Meta (hashed) to help match the person.
const geoOf = (context) => {
  const g = context?.geo ?? {};
  return {
    paese: (g.country?.code ?? "").toLowerCase(),
    citta: g.city ?? "",
    regione: (g.subdivision?.code ?? "").toLowerCase(),
    cap: g.postalCode ?? "",
  };
};
const clean = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : "");

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export default async (req, context) => {
  const { pathname } = new URL(req.url);
  if (pathname === "/api/join") return join(req, context);
  if (pathname === "/vai") return direct(req, context, "vai");
  if (pathname === "/entra") return direct(req, context, "entra");
  // The Pixel ID is public by nature; the access token never leaves the server.
  if (pathname === "/api/config") {
    return json({
      pixelId: env("META_PIXEL_ID"),
      clickEvent: env("CLICK_EVENT_NAME"),
      clarityId: env("CLARITY_ID"),
      // Second pixel, browser only: gets PageView and the click event, not Subscribe.
      extraPixelIds: extraPixels().map((p) => p.pixel),
      tiktokPixelId: env("TIKTOK_PIXEL_ID"),
      tiktokClickEvent: env("TIKTOK_PIXEL_ID") ? env("TIKTOK_CLICK_EVENT") || "ClickButton" : "",
    });
  }
  if (pathname === "/api/telegram") return telegram(req);
  if (pathname === "/apri") return apri(req, context);
  if (pathname === "/api/scegli") return scegli(req, context);
  if (pathname === "/risposte") return risposte(req);
  if (pathname === "/uscite") return uscite(req);
  if (pathname === "/api/setup") return setup(req);
  return json({ error: "not_found" }, 404);
};

async function tg(method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${env("TELEGRAM_BOT_TOKEN")}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? res.status}`);
  return data.result;
}

// The channel is the first one where the bot is made admin (or TELEGRAM_CHANNEL_ID if set).
async function isOurChannel(chatId) {
  const channel = await getChannel();
  const ids = [channel?.id, env("ENTRA_CHANNEL_ID")].filter(Boolean).map(String);
  return ids.includes(String(chatId));
}

async function getChannel() {
  if (env("TELEGRAM_CHANNEL_ID")) return { id: env("TELEGRAM_CHANNEL_ID"), title: "" };
  return db().get("config/channel", { type: "json" });
}

// ── /api/join ── called by the landing: saves the click, returns a one-time invite link
async function join(req, context) {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const body = await req.json().catch(() => ({}));
  const result = await createJoin(req, context, body);
  return result.link ? json({ link: result.link }) : json({ error: result.error }, result.status);
}

// ── /apri ── opened by the landing button in the NEW page: it creates the personal link here and
// goes straight to Telegram. The landing page itself does nothing after the tap, so it does not
// matter if Safari on iPhone pauses it when the new page comes to the front.
async function apri(req, context) {
  const url = new URL(req.url);
  const q = url.searchParams;
  let back = new URL("/", req.url).toString();
  try {
    const page = new URL(q.get("u") ?? "");
    if (page.host === url.host) back = page.toString();
  } catch {}
  const go = (to) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });
  if (isMetaBot(req.headers.get("user-agent") ?? "")) return go(back);
  const result = await createJoin(req, context, {
    url: q.get("u") ?? "", fbp: q.get("fbp") ?? "", fbc: q.get("fbc") ?? "", event_id: q.get("e") ?? "",
    ttclid: q.get("tt") ?? "", ttp: q.get("ttp") ?? "",
  });
  return go(result.link ?? back);
}

async function createJoin(req, context, body) {
  const channel = await getChannel();
  if (!channel) return { error: "channel_not_configured", status: 503 };

  const clickId = randomBytes(12).toString("hex");
  let invite;
  try {
    invite = await createInvite(channel, clickId);
  } catch (err) {
    console.error(err);
    return { error: "invite_failed", status: 502 };
  }

  const click = {
    ts: new Date().toISOString(),
    url: clean(body.url, 1000),
    fbp: clean(body.fbp),
    fbc: clean(body.fbc, 600),
    ttclid: clean(body.ttclid, 500),
    ttp: clean(body.ttp, 200),
    ip: context?.ip ?? "",
    ua: clean(req.headers.get("user-agent") ?? "", 500),
    geo: geoOf(context),
  };
  try {
    const page = new URL(String(body.url ?? "")).pathname.replace(/^\/|\.html$/g, "");
    if (/^[a-z]{2,20}$/.test(page)) click.route = page;
  } catch {}
  await db().setJSON(`click/${clickId}`, click);

  // Optional event on the button click (CLICK_EVENT_NAME, e.g. Lead). The landing fires the
  // same event in the browser with the same id, so Meta keeps one and drops the other.
  const clickEvent = env("CLICK_EVENT_NAME");
  const tiktokClick = env("TIKTOK_PIXEL_ID") ? env("TIKTOK_CLICK_EVENT") || "ClickButton" : "";
  if (clickEvent || tiktokClick) {
    const eventId = /^[\w-]{8,64}$/.test(body.event_id ?? "") ? body.event_id : `click-${clickId}`;
    const sending = Promise.allSettled([
      clickEvent && sendMetaEvent({ eventName: clickEvent, eventId, click, label: `clic ${clickId}` }),
      tiktokClick && sendTikTokEvent({ eventName: tiktokClick, eventId, click, label: `clic ${clickId}` }),
    ]).then((results) => results.forEach((r) => r.status === "rejected" && console.error(r.reason)));
    // Don't make the visitor wait for Meta before opening Telegram.
    if (context?.waitUntil) context.waitUntil(sending);
    else await sending;
  }
  return { link: invite.invite_link };
}

// ── /vai ── direct link: the visitor goes straight to Telegram with a personal invite link;
// the click event is sent from the server (no browser pixel on this route).
// VAI_SOLO_PAESE (e.g. "IT" or "IT,SM"): only visitors from those countries go direct,
// everyone else is sent to the landing ("/", query string kept).
//
// GET answers with an empty page whose script POSTs back from the visitor's own phone.
// Facebook and Instagram often preload ad links from Meta's servers (US addresses): deciding
// on that request sent Italian visitors to the foreign page with no invite link. The preload
// now only gets the empty page; the country is read on the phone's own request.
const DIRECT_PAGE = `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Telegram</title><style>html,body{margin:0;background:#fff}</style></head><body><script>
(function(){var back="/"+location.search;
fetch(location.pathname,{method:"POST",headers:{"content-type":"application/json"},
body:JSON.stringify({url:location.href}),cache:"no-store"})
.then(function(r){return r.json()}).then(function(d){location.replace(d&&d.to?d.to:back)})
.catch(function(){location.replace(back)});})();
</script></body></html>`;

const isMetaBot = (ua) => /facebookexternalhit|meta-externalads|facebookcatalog|Facebot/i.test(ua);

async function direct(req, context, route = "vai") {
  if (req.method !== "POST") {
    return new Response(DIRECT_PAGE, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const body = await req.json().catch(() => ({}));
  // The page's own address (with fbclid and utm), only if it is on this site.
  let url = new URL(req.url);
  try {
    const page = new URL(String(body.url ?? ""));
    // Also the home page, when HOME_DIRETTA=1 makes it work like /vai.
    if (page.host === url.host && (page.pathname === url.pathname || page.pathname === "/")) url = page;
  } catch {}
  // Where to go if there is no invite: the landing ("/"), or the one the home page asks for.
  let back = new URL("/" + url.search, req.url).toString();
  if (typeof body.back === "string" && /^\/[a-z0-9-]+(\?|$)/i.test(body.back)) back = new URL(body.back, req.url).toString();
  const redirect = (to) => json({ to });

  if (isMetaBot(req.headers.get("user-agent") ?? "")) return redirect(back);

  const countries = env("VAI_SOLO_PAESE").toUpperCase().split(",").map((c) => c.trim()).filter(Boolean);
  if (countries.length) {
    const country = (context?.geo?.country?.code ?? "").toUpperCase();
    if (!countries.includes(country)) return redirect(back);
  }

  // /entra: same flow, second channel (ENTRA_CHANNEL_ID), to compare channels.
  const channel = route === "entra"
    ? (env("ENTRA_CHANNEL_ID") ? { id: env("ENTRA_CHANNEL_ID"), title: "" } : null)
    : await getChannel();
  if (!channel) return redirect(back);

  const fbclid = clean(url.searchParams.get("fbclid") ?? "", 500);
  const clickId = randomBytes(12).toString("hex");
  const click = {
    ts: new Date().toISOString(),
    url: clean(url.toString(), 1000),
    fbp: "",
    fbc: fbclid ? `fb.1.${Date.now()}.${fbclid}` : "",
    ttclid: clean(url.searchParams.get("ttclid") ?? "", 500),
    ip: context?.ip ?? "",
    ua: clean(req.headers.get("user-agent") ?? "", 500),
    direct: true,
    route,
    geo: geoOf(context),
  };

  let invite;
  try {
    [invite] = await Promise.all([
      createInvite(channel, clickId, route),
      db().setJSON(`click/${clickId}`, click),
    ]);
  } catch (err) {
    console.error(err);
    return redirect(back); // something went wrong: show the landing instead of an error
  }

  // Click event from the server: Meta (CLICK_EVENT_NAME) and/or TikTok (TIKTOK_PIXEL_ID).
  const clickEvent = env("CLICK_EVENT_NAME");
  const tiktokClick = env("TIKTOK_PIXEL_ID") ? env("TIKTOK_CLICK_EVENT") || "ClickButton" : "";
  if (clickEvent || tiktokClick) {
    const label = `link diretto /${route} ${clickId}`;
    const sending = Promise.allSettled([
      clickEvent && sendMetaEvent({ eventName: clickEvent, eventId: `click-${clickId}`, click, label }),
      tiktokClick && sendTikTokEvent({ eventName: tiktokClick, eventId: `click-${clickId}`, click, label }),
    ]).then((results) => results.forEach((r) => r.status === "rejected" && console.error(r.reason)));
    if (context?.waitUntil) context.waitUntil(sending);
    else await sending;
  }
  return redirect(invite.invite_link);
}

// ── /api/telegram ── webhook: when someone joins, send Subscribe to Meta
async function telegram(req) {
  if (req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return json({ error: "forbidden" }, 403);
  }
  const update = await req.json().catch(() => ({}));
  try {
    log("notifica", describe(update));
    if (update.my_chat_member) await rememberChannel(update.my_chat_member);
    if (update.chat_join_request) await handleJoinRequest(update.chat_join_request);
    if (update.chat_member) await handleJoin(update.chat_member);
  } catch (err) {
    console.error(err); // still answer 200, or Telegram retries the same update forever
  }
  return json({ ok: true });
}

// Short summary of a Telegram update for the logs (no message content).
function describe(update) {
  const kind = Object.keys(update).find((k) => k !== "update_id") ?? "?";
  const e = update[kind] ?? {};
  return JSON.stringify({
    tipo: kind,
    chat: e.chat?.id,
    utente: e.from?.id ?? e.new_chat_member?.user?.id,
    da: e.old_chat_member?.status,
    a: e.new_chat_member?.status,
    link: e.invite_link?.name ?? (e.invite_link ? "(senza nome)" : undefined),
    via_richiesta: e.via_join_request,
  });
}

async function rememberChannel(event) {
  if (event.chat.type !== "channel") return;
  if (event.new_chat_member?.status !== "administrator") return;
  if (await getChannel()) return; // first channel wins
  await db().setJSON("config/channel", { id: event.chat.id, title: event.chat.title ?? "" });
}

// Every decision is logged, so the Netlify function logs show why an event was or wasn't sent.
// INGRESSO_DIRETTO=1: plain invite link ("Unisciti"), one person per link, no approval.
// Otherwise: join request link, approved by the bot.
// ENTRA_RICHIESTA_ACCESSO=1: /entra always uses join requests, whatever INGRESSO_DIRETTO says.
function createInvite(channel, clickId, route) {
  const direct = process.env.INGRESSO_DIRETTO === "1" &&
    !(route === "entra" && process.env.ENTRA_RICHIESTA_ACCESSO === "1");
  return tg("createChatInviteLink", {
    chat_id: channel.id,
    name: clickId,
    expire_date: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60,
    ...(direct ? { member_limit: 1 } : { creates_join_request: true }),
  });
}

const log = (...parts) => console.log("[tracker]", ...parts);

const isClickId = (name) => /^[0-9a-f]{24}$/.test(name ?? "");

// Join request through a landing link: approve it and send the event. The link stays valid for 7 days.
async function handleJoinRequest(event) {
  if (!(await isOurChannel(event.chat.id))) return;

  const clickId = event.invite_link?.name;
  const userId = event.from.id;
  if (!isClickId(clickId)) {
    log(`richiesta di ${userId}: link non della landing ("${clickId ?? "nessun nome"}"), ignorata`);
    return;
  }

  // Only links created by this project: another bot in the same channel handles its own.
  if (!(await db().get(`click/${clickId}`, { type: "json" }))) {
    log(`richiesta di ${userId}: link ${clickId} non creato da questo progetto, ignorata`);
    return;
  }

  try {
    await tg("approveChatJoinRequest", { chat_id: event.chat.id, user_id: userId });
    log(`richiesta di ${userId} approvata (link ${clickId})`);
  } catch (err) {
    // Someone else (another bot or an admin) approved first: the person still joined through our link.
    if (!String(err.message).includes("USER_ALREADY_PARTICIPANT")) throw err;
    log(`richiesta di ${userId} già approvata da altri (link ${clickId}), invio comunque l'evento`);
  }
  await recordSubscribe({ clickId, userId, person: event.from, eventTime: event.date, chatId: event.chat.id });
}

// Member updates: covers joins approved by someone else before our bot saw the request.
// recordSubscribe drops the duplicate when the request was already handled above.
async function handleJoin(event) {
  if (!(await isOurChannel(event.chat.id))) return;

  const wasOutside = ["left", "kicked"].includes(event.old_chat_member?.status);
  const wasInside = ["member", "administrator", "restricted"].includes(event.old_chat_member?.status);
  if (wasInside && ["left", "kicked"].includes(event.new_chat_member?.status)) {
    await recordLeave(event.new_chat_member.user.id, event.chat.id, event.date);
    return;
  }
  const isInside = ["member", "administrator", "creator"].includes(event.new_chat_member?.status);
  if (!wasOutside || !isInside) return;

  const clickId = event.invite_link?.name;
  if (!isClickId(clickId)) {
    log(`utente ${event.new_chat_member.user.id} entrato senza un link della landing`);
    return;
  }
  log(`utente ${event.new_chat_member.user.id} entrato dal link ${clickId}`);
  await recordSubscribe({ clickId, userId: event.new_chat_member.user.id, person: event.new_chat_member.user, eventTime: event.date, chatId: event.chat.id });
}

async function recordSubscribe({ clickId, userId, person, eventTime, chatId }) {
  const click = await db().get(`click/${clickId}`, { type: "json" });
  if (!click) {
    log(`utente ${userId}: clic ${clickId} non trovato, nessun evento`);
    return;
  }
  // No per-person limit across links, but one join through one link counts once:
  // Telegram can report the same join twice (join request + member update).
  const sentKey = `sent/${clickId}-${userId}`;
  if (await db().get(sentKey, { type: "json" })) {
    log(`utente ${userId}: evento per il link ${clickId} già inviato, salto il doppione`);
    return;
  }
  await db().setJSON(sentKey, { ts: new Date().toISOString() });
  log(`ingresso da /${click.route ?? "landing"} (utente ${userId}, link ${clickId})`);
  await saveMember({ userId, clickId, route: click.route, chatId, ts: eventTime }).catch((err) => console.error(err));
  if (click.visit) await markVisit(click.visit, { entrato: true }).catch((err) => console.error(err));
  await sendSubscribe({ click, clickId, userId, person, eventTime });
}

async function sendSubscribe({ click, clickId, userId, person, eventTime }) {
  const common = { eventId: `sub-${clickId}-${userId}`, eventTime, click, externalId: userId, person, label: `utente ${userId}` };
  const [meta, tiktok] = await Promise.allSettled([
    sendMetaEvent({ ...common, eventName: env("META_EVENT_NAME") || "Subscribe" }),
    sendTikTokEvent({ ...common, eventName: env("TIKTOK_EVENT_NAME") || "Subscribe" }),
  ]);
  if (tiktok.status === "rejected") console.error(tiktok.reason);
  if (meta.status === "rejected") throw meta.reason;
}

// Meta's normalisation before hashing: lowercase, no spaces/punctuation (names and city).
const norm = (v) => String(v ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
const hashed = (v) => (norm(v) ? [sha256(norm(v))] : undefined);

async function sendMetaEvent({ eventName, eventId, eventTime, click, externalId, person, label }) {
  const userData = {};
  if (externalId) userData.external_id = [sha256(externalId)];
  const geo = click.geo ?? {};
  for (const [field, value] of [["country", geo.paese], ["ct", geo.citta], ["st", geo.regione], ["zp", geo.cap],
    ["fn", person?.first_name], ["ln", person?.last_name]]) {
    const h = hashed(value);
    if (h) userData[field] = h;
  }
  if (click.ip) userData.client_ip_address = click.ip;
  if (click.ua) userData.client_user_agent = click.ua;
  if (click.fbp) userData.fbp = click.fbp;
  if (click.fbc) userData.fbc = click.fbc;

  const body = {
    data: [{
      event_name: eventName,
      event_time: eventTime ?? Math.floor(Date.now() / 1000),
      event_id: eventId,
      action_source: "website",
      event_source_url: click.url || undefined,
      user_data: userData,
    }],
  };
  if (env("META_TEST_EVENT_CODE")) body.test_event_code = env("META_TEST_EVENT_CODE");

  // Main pixel, plus every extra pixel that has its own token. No Meta pixel set (e.g. a
  // TikTok-only project): nothing to send.
  const main = { pixel: env("META_PIXEL_ID"), token: env("META_ACCESS_TOKEN") };
  const targets = main.pixel ? [main] : [];
  for (const extra of extraPixels()) if (extra.token) targets.push(extra);
  const results = await Promise.allSettled(targets.map((t) => postToMeta(t, body, eventName, label)));
  // Only a failure on the main pixel is an error; extra pixels are best effort (logged).
  if (main.pixel && results[0].status === "rejected") throw results[0].reason;
}

// ── TikTok Events API ── same events as Meta when TIKTOK_PIXEL_ID + TIKTOK_ACCESS_TOKEN are set.
// The click on the landing button goes as TIKTOK_CLICK_EVENT (default ClickButton), the join as
// TIKTOK_EVENT_NAME (default Subscribe); same event_id as the browser pixel, so TikTok keeps one.
async function sendTikTokEvent({ eventName, eventId, eventTime, click, externalId, label }) {
  const pixel = env("TIKTOK_PIXEL_ID");
  const token = env("TIKTOK_ACCESS_TOKEN");
  if (!pixel || !token || !eventName) return;
  const user = {};
  if (click.ttclid) user.ttclid = click.ttclid;
  if (click.ttp) user.ttp = click.ttp;
  if (externalId) user.external_id = sha256(String(externalId));
  if (click.ip) user.ip = click.ip;
  if (click.ua) user.user_agent = click.ua;
  const body = {
    event_source: "web",
    event_source_id: pixel,
    data: [{
      event: eventName,
      event_time: eventTime ?? Math.floor(Date.now() / 1000),
      event_id: eventId,
      user,
      page: click.url ? { url: click.url } : undefined,
    }],
  };
  if (env("TIKTOK_TEST_EVENT_CODE")) body.test_event_code = env("TIKTOK_TEST_EVENT_CODE");
  const res = await fetch("https://business-api.tiktok.com/open_api/v1.3/event/track/", {
    method: "POST",
    headers: { "content-type": "application/json", "Access-Token": token },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  log(`TikTok ${eventName} per ${label} (pixel ${pixel}): HTTP ${res.status} ${text.slice(0, 200)}`);
  let ok = res.ok;
  try { ok = ok && JSON.parse(text).code === 0; } catch {}
  if (!ok) throw new Error(`TikTok ${res.status}: ${text.slice(0, 200)}`);
}

async function postToMeta({ pixel, token }, body, eventName, label) {
  const version = env("META_API_VERSION") || "v24.0";
  const res = await fetch(
    `https://graph.facebook.com/${version}/${pixel}/events?access_token=${encodeURIComponent(token)}`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  );
  const result = await res.json().catch(() => ({}));
  log(`Meta ${eventName} per ${label} (pixel ${pixel}): HTTP ${res.status}`,
    JSON.stringify({ events_received: result.events_received, fbtrace_id: result.fbtrace_id, error: result.error?.message }));
  if (!res.ok) throw new Error(`Meta ${pixel}: ${result.error?.message ?? res.status}`);
}

// ── /api/setup ── open in the browser: connects the bot and tells you what is missing
async function setup(req) {
  // Meta or TikTok (or both): at least one pixel with its token.
  const required = env("TIKTOK_PIXEL_ID") && !env("META_PIXEL_ID")
    ? ["TELEGRAM_BOT_TOKEN", "TIKTOK_PIXEL_ID", "TIKTOK_ACCESS_TOKEN"]
    : ["TELEGRAM_BOT_TOKEN", "META_PIXEL_ID", "META_ACCESS_TOKEN"];
  const missing = required.filter((k) => !env(k));
  if (missing.length) {
    return json({ ok: false, problema: `Variabili mancanti su Netlify: ${missing.join(", ")}` }, 500);
  }
  try {
    const origin = new URL(req.url).origin;
    await tg("setWebhook", {
      url: `${origin}/api/telegram`,
      secret_token: webhookSecret(),
      allowed_updates: ["chat_member", "my_chat_member", "chat_join_request"],
    });
    const me = await tg("getMe");
    const channel = await getChannel();
    if (!channel) {
      return json({
        ok: false,
        bot: `@${me.username}`,
        prossimoPasso: `Aggiungi @${me.username} al canale come amministratore (permesso "Invitare utenti tramite link"), poi ricarica questa pagina.`,
      });
    }
    const member = await tg("getChatMember", { chat_id: channel.id, user_id: me.id });
    const ready = member.status === "administrator" && member.can_invite_users === true;
    return json({
      ok: ready,
      bot: `@${me.username}`,
      canale: channel.title || String(channel.id),
      prossimoPasso: ready
        ? "Tutto pronto. Incolla lo snippet nella landing."
        : 'Dai al bot il permesso "Invitare utenti tramite link" nel canale, poi ricarica.',
    });
  } catch (err) {
    return json({ ok: false, problema: err.message }, 500);
  }
}

// ── /scegli ── "Hai Telegram?" page (public/scegli.html, static). Its script talks to /api/scegli:
//   apri → country/bot check from the phone; Italy gets a visit id, everyone else the landing
//   si   → personal invite to the main channel (like /vai), Lead sent
//   no   → WHATSAPP_URL, Lead sent
// Every visit is saved under scegli/<day>/<id>; /risposte?k=… shows the totals per day.
const romeDay = (date = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
const risposteKey = () => sha256(`risposte:${env("TELEGRAM_BOT_TOKEN")}`).slice(0, 16);
const isVisitRef = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}\/[0-9a-f]{24}$/.test(v);

async function markVisit(ref, changes) {
  const key = `scegli/${ref}`;
  const visit = await db().get(key, { type: "json" });
  if (!visit) return null;
  const updated = { ...visit, ...changes };
  await db().setJSON(key, updated);
  return updated;
}

async function scegli(req, context) {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const body = await req.json().catch(() => ({}));
  const site = new URL(req.url);
  const backFor = (pageUrl) => {
    try {
      const page = new URL(String(pageUrl ?? ""));
      if (page.host === site.host) return new URL("/" + page.search, req.url).toString();
    } catch {}
    return new URL("/", req.url).toString();
  };

  if (body.azione === "apri") {
    const back = backFor(body.url);
    if (isMetaBot(req.headers.get("user-agent") ?? "")) return json({ to: back });
    const countries = env("VAI_SOLO_PAESE").toUpperCase().split(",").map((c) => c.trim()).filter(Boolean);
    const country = (context?.geo?.country?.code ?? "").toUpperCase();
    if (countries.length && !countries.includes(country)) return json({ to: back });

    let pageUrl = "";
    try { pageUrl = new URL(String(body.url)).host === site.host ? String(body.url) : ""; } catch {}
    const fbclid = pageUrl ? clean(new URL(pageUrl).searchParams.get("fbclid") ?? "", 500) : "";
    const ref = `${romeDay()}/${randomBytes(12).toString("hex")}`;
    await db().setJSON(`scegli/${ref}`, {
      ts: new Date().toISOString(),
      url: clean(pageUrl, 1000),
      fbc: fbclid ? `fb.1.${Date.now()}.${fbclid}` : "",
      fbp: clean(body.fbp ?? "", 200),
      ip: context?.ip ?? "",
      ua: clean(req.headers.get("user-agent") ?? "", 500),
      paese: country,
      geo: geoOf(context),
      risposta: null,
    });
    return json({ id: ref });
  }

  if (body.azione !== "si" && body.azione !== "no") return json({ error: "azione" }, 400);
  if (!isVisitRef(body.id)) return json({ to: backFor(body.url) });
  const visit = await db().get(`scegli/${body.id}`, { type: "json" });
  if (!visit) return json({ to: backFor(body.url) });
  const back = backFor(visit.url);
  const leadName = env("CLICK_EVENT_NAME") || "Lead";
  const send = (promise) => {
    const sending = promise.catch((err) => console.error(err));
    if (context?.waitUntil) context.waitUntil(sending);
    return sending;
  };

  if (body.azione === "no") {
    const to = env("WHATSAPP_URL");
    await markVisit(body.id, { risposta: "no", rispostaTs: new Date().toISOString() });
    log(`scegli: risposta NO (${body.id})`);
    const sending = send(sendMetaEvent({ eventName: leadName, eventId: `no-${body.id.split("/")[1]}`, click: visit, label: `scegli NO ${body.id}` }));
    if (!context?.waitUntil) await sending;
    return json({ to: to || back });
  }

  const channel = await getChannel();
  if (!channel) return json({ to: back });
  const clickId = randomBytes(12).toString("hex");
  const click = { ts: new Date().toISOString(), url: visit.url, fbp: visit.fbp, fbc: visit.fbc, ip: visit.ip, ua: visit.ua, geo: visit.geo, direct: true, route: "scegli", visit: body.id };
  let invite;
  try {
    [invite] = await Promise.all([createInvite(channel, clickId, "scegli"), db().setJSON(`click/${clickId}`, click)]);
  } catch (err) {
    console.error(err);
    return json({ to: back });
  }
  await markVisit(body.id, { risposta: "si", rispostaTs: new Date().toISOString(), clickId });
  log(`scegli: risposta SÌ (${body.id}, link ${clickId})`);
  const sending = send(sendMetaEvent({ eventName: leadName, eventId: `click-${clickId}`, click, label: `scegli SÌ ${clickId}` }));
  if (!context?.waitUntil) await sending;
  return json({ to: invite.invite_link });
}

// ── /risposte?k=… ── private page with the answers per day (key derived from the bot token).
async function risposte(req) {
  const url = new URL(req.url);
  if (url.searchParams.get("k") !== risposteKey()) return new Response("Not found", { status: 404 });
  if (req.method === "POST") {
    // "Azzera": deletes every saved answer (e.g. after own tests), then back to the page.
    const { blobs: all } = await db().list({ prefix: "scegli/" });
    await Promise.all(all.map(({ key }) => db().delete(key)));
    log(`risposte azzerate (${all.length})`);
    return new Response(null, { status: 303, headers: { location: url.pathname + url.search, "cache-control": "no-store" } });
  }
  const { blobs } = await db().list({ prefix: "scegli/" });
  const days = new Map();
  for (const { key } of blobs) {
    const visit = await db().get(key, { type: "json" });
    if (!visit) continue;
    const day = key.split("/")[1];
    const d = days.get(day) ?? { aperture: 0, si: 0, no: 0, entrati: 0 };
    d.aperture++;
    if (visit.risposta === "si") d.si++;
    if (visit.risposta === "no") d.no++;
    if (visit.entrato) d.entrati++;
    days.set(day, d);
  }
  const rows = [...days.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  const tot = rows.reduce((t, [, d]) => ({ aperture: t.aperture + d.aperture, si: t.si + d.si, no: t.no + d.no, entrati: t.entrati + d.entrati }), { aperture: 0, si: 0, no: 0, entrati: 0 });
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "–");
  const fmtDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("it-IT", { weekday: "short", day: "numeric", month: "short" });
  const row = (label, d, cls = "") => `<tr class="${cls}"><td>${label}</td><td>${d.aperture}</td><td>${d.si}<small>${pct(d.si, d.aperture)}</small></td><td>${d.entrati}<small>${pct(d.entrati, d.si)}</small></td><td>${d.no}<small>${pct(d.no, d.aperture)}</small></td><td>${d.aperture - d.si - d.no}<small>${pct(d.aperture - d.si - d.no, d.aperture)}</small></td></tr>`;
  const html = `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Risposte – Hai Telegram?</title>
<style>body{margin:0;background:#0a0b0d;color:#f4f5f7;font-family:Inter,system-ui,-apple-system,sans-serif;padding:22px 14px}
h1{font-size:22px;margin:0 0 4px}p{color:#9aa1ab;font-size:13px;margin:0 0 18px}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:520px;font-size:14px}
th,td{padding:10px 8px;text-align:right;border-bottom:1px solid #23272e;white-space:nowrap}th:first-child,td:first-child{text-align:left}
th{color:#9aa1ab;font-weight:600;font-size:12px}small{display:block;color:#9aa1ab;font-size:11px}
tr.tot td{font-weight:800;color:#e8b84a;border-bottom:2px solid #e8b84a}
form{margin-top:28px}button{background:transparent;color:#ff5d5d;border:1px solid #ff5d5d;border-radius:12px;padding:10px 16px;font:inherit;font-size:14px}</style></head><body>
<h1>Hai Telegram? – risposte</h1><p>Solo visitatori dall'Italia. "Entrati" = tra chi ha risposto Sì, quanti sono entrati nel canale. Aggiorna la pagina per i dati nuovi.</p>
<div class="wrap"><table><tr><th>Giorno</th><th>Aperture</th><th>Sì</th><th>Entrati</th><th>No → WhatsApp</th><th>Nessuna risposta</th></tr>
${rows.length ? row("Totale", tot, "tot") + rows.map(([day, d]) => row(fmtDay(day), d)).join("") : '<tr><td colspan="6">Ancora nessuna visita.</td></tr>'}
</table></div>
<form method="post" onsubmit="return confirm('Cancellare tutte le risposte salvate? Non si possono recuperare.')"><button type="submit">Azzera tutte le risposte</button></form>
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

// ── Who leaves ── every person who joined through one of our links is saved under
// utente/<userId>; when Telegram reports they left the channel, the exit is recorded.
// /uscite?k=… (same key as /risposte) shows joins, exits and who is still inside, per day and per link.
// Joins from before this existed are rebuilt from the sent/ keys; for them only the current
// status is known (asked to Telegram), not the day they left.
async function saveMember({ userId, clickId, route, chatId, ts, backfill = false }) {
  const key = `utente/${userId}`;
  const prev = (await db().get(key, { type: "json" })) ?? { joins: [] };
  if (prev.joins.some((j) => j.clickId === clickId)) return prev;
  const join = { clickId, route: route ?? "landing", chat: chatId ? String(chatId) : "", ts: ts ?? Math.floor(Date.now() / 1000) };
  const record = { ...prev, joins: [...prev.joins, join], stato: backfill ? prev.stato ?? "da verificare" : "dentro", uscita: backfill ? prev.uscita : null };
  await db().setJSON(key, record);
  return record;
}

async function recordLeave(userId, chatId, ts) {
  const key = `utente/${userId}`;
  const record = await db().get(key, { type: "json" });
  if (!record) return; // not one of ours
  if (!record.joins.some((j) => !j.chat || j.chat === String(chatId))) return;
  await db().setJSON(key, { ...record, stato: "uscito", uscita: ts ?? Math.floor(Date.now() / 1000), uscitaNota: true });
  log(`uscita di ${userId} (entrato da /${record.joins.at(-1).route})`);
}

// Past joins (sent/<clickId>-<userId>) → utente/ records, once.
async function backfillMembers() {
  if (await db().get("config/uscite-backfill", { type: "json" })) return 0;
  const { blobs } = await db().list({ prefix: "sent/" });
  // Read in parallel batches (hundreds of keys), then write one record per person in order.
  const found = [];
  const keys = blobs.map((b) => b.key).filter((k) => /^sent\/[0-9a-f]{24}-\d+$/.test(k));
  for (let i = 0; i < keys.length; i += 25) {
    found.push(...await Promise.all(keys.slice(i, i + 25).map(async (key) => {
      const [, clickId, userId] = /^sent\/([0-9a-f]{24})-(\d+)$/.exec(key);
      const [sent, click] = await Promise.all([db().get(key, { type: "json" }), db().get(`click/${clickId}`, { type: "json" })]);
      return { userId, clickId, route: click?.route, chatId: click?.route === "entra" ? env("ENTRA_CHANNEL_ID") : "",
        ts: sent?.ts ? Math.floor(Date.parse(sent.ts) / 1000) : undefined };
    })));
  }
  found.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  const byUser = new Map();
  for (const f of found) byUser.set(f.userId, [...(byUser.get(f.userId) ?? []), f]);
  const users = [...byUser.values()];
  for (let i = 0; i < users.length; i += 25) {
    await Promise.all(users.slice(i, i + 25).map(async (list) => {
      for (const f of list) await saveMember({ ...f, backfill: true });
    }));
  }
  const n = found.length;
  await db().setJSON("config/uscite-backfill", { ts: new Date().toISOString(), n });
  return n;
}

// Asks Telegram whether each person not known to have left is still in the channel.
async function checkMembers() {
  const main = await getChannel();
  const { blobs } = await db().list({ prefix: "utente/" });
  let checked = 0;
  const todo = blobs.map((b) => b.key);
  for (let i = 0; i < todo.length; i += 20) {
    await Promise.all(todo.slice(i, i + 20).map(async (key) => {
      const record = await db().get(key, { type: "json" });
      if (!record || record.stato === "uscito") return;
      const chat = record.joins.at(-1).chat || (main ? String(main.id) : "");
      if (!chat) return;
      try {
        const member = await tg("getChatMember", { chat_id: chat, user_id: Number(key.split("/")[1]) });
        const inside = ["member", "administrator", "creator", "restricted"].includes(member.status);
        await db().setJSON(key, inside ? { ...record, stato: "dentro" } : { ...record, stato: "uscito", uscita: record.uscita ?? null, uscitaNota: false });
        checked++;
      } catch (err) {
        console.error(err);
      }
    }));
  }
  await db().setJSON("config/uscite-verifica", { ts: new Date().toISOString(), checked });
  return checked;
}

async function uscite(req) {
  const url = new URL(req.url);
  if (url.searchParams.get("k") !== risposteKey()) return new Response("Not found", { status: 404 });
  if (req.method === "POST") {
    await backfillMembers();
    const checked = await checkMembers();
    log(`uscite: verificati ${checked} iscritti`);
    return new Response(null, { status: 303, headers: { location: url.pathname + url.search, "cache-control": "no-store" } });
  }
  await backfillMembers();
  const { blobs } = await db().list({ prefix: "utente/" });
  const records = (await Promise.all(blobs.map(({ key }) => db().get(key, { type: "json" })))).filter(Boolean);
  const verify = await db().get("config/uscite-verifica", { type: "json" });

  const blank = () => ({ entrati: 0, usciti: 0, dentro: 0, verificare: 0, durate: [] });
  const add = (d, r) => {
    d.entrati++;
    if (r.stato === "uscito") {
      d.usciti++;
      if (r.uscitaNota && r.uscita) d.durate.push(r.uscita - r.joins.at(-1).ts);
    } else if (r.stato === "dentro") d.dentro++;
    else d.verificare++;
  };
  const days = new Map(), routes = new Map(), tot = blank();
  for (const r of records) {
    const j = r.joins.at(-1);
    const day = romeDay(new Date(j.ts * 1000));
    if (!days.has(day)) days.set(day, blank());
    if (!routes.has(j.route)) routes.set(j.route, blank());
    add(days.get(day), r); add(routes.get(j.route), r); add(tot, r);
  }
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "–");
  const dur = (list) => {
    if (!list.length) return "–";
    const h = list.reduce((a, b) => a + b, 0) / list.length / 3600;
    return h < 48 ? `${Math.round(h)} ore` : `${Math.round(h / 24)} giorni`;
  };
  const fmtDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString("it-IT", { weekday: "short", day: "numeric", month: "short" });
  const row = (label, d, cls = "") => `<tr class="${cls}"><td>${label}</td><td>${d.entrati}</td><td>${d.usciti}<small>${pct(d.usciti, d.entrati)}</small></td><td>${d.dentro}<small>${pct(d.dentro, d.entrati)}</small></td><td>${d.verificare || "–"}</td><td>${dur(d.durate)}</td></tr>`;
  const head = '<tr><th></th><th>Entrati</th><th>Usciti</th><th>Ancora dentro</th><th>Da verificare</th><th>Tempo medio prima di uscire</th></tr>';
  const routeName = (r) => (r === "landing" ? "landing (/)" : `/${r}`);
  const html = `<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Entrati e usciti</title>
<style>body{margin:0;background:#0a0b0d;color:#f4f5f7;font-family:Inter,system-ui,-apple-system,sans-serif;padding:22px 14px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:26px 0 8px;color:#e8b84a}p{color:#9aa1ab;font-size:13px;margin:0 0 14px;line-height:1.45}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:560px;font-size:14px}
th,td{padding:10px 8px;text-align:right;border-bottom:1px solid #23272e;white-space:nowrap}th:first-child,td:first-child{text-align:left}
th{color:#9aa1ab;font-weight:600;font-size:12px}small{display:block;color:#9aa1ab;font-size:11px}
tr.tot td{font-weight:800;color:#e8b84a;border-bottom:2px solid #e8b84a}
form{margin:18px 0 4px}button{background:#e8b84a;color:#111;border:0;border-radius:12px;padding:11px 16px;font:inherit;font-size:14px;font-weight:700}</style></head><body>
<h1>Entrati e usciti dalle campagne</h1>
<p>Solo persone entrate dai link di questo sito. Le uscite vengono registrate quando succedono; per gli ingressi più vecchi lo stato ("ancora dentro" o "uscito") si aggiorna con il pulsante, ma non si conosce il giorno dell'uscita.${verify ? ` Ultima verifica: ${new Date(verify.ts).toLocaleString("it-IT", { timeZone: "Europe/Rome" })}.` : ""}</p>
<form method="post"><button type="submit">Verifica chi è ancora dentro</button></form>
<h2>Per giorno di ingresso</h2>
<div class="wrap"><table>${head}${records.length ? row("Totale", tot, "tot") + [...days.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([d, v]) => row(fmtDay(d), v)).join("") : '<tr><td colspan="6">Ancora nessun ingresso.</td></tr>'}</table></div>
<h2>Per link</h2>
<div class="wrap"><table>${head}${[...routes.entries()].sort((a, b) => b[1].entrati - a[1].entrati).map(([r, v]) => row(routeName(r), v)).join("")}</table></div>
</body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
