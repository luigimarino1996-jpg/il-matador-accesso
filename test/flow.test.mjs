import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const data = new Map();
mock.module("@netlify/blobs", {
  namedExports: {
    getStore: () => ({
      setJSON: async (key, value) => void data.set(key, structuredClone(value)),
      get: async (key) => data.get(key) ?? null,
      delete: async (key) => void data.delete(key),
      list: async ({ prefix = "" } = {}) => ({ blobs: [...data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
    }),
  },
});

Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "TOKEN", META_PIXEL_ID: "999", META_ACCESS_TOKEN: "META" });
const secret = createHash("sha256").update("webhook:TOKEN").digest("hex");

const calls = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ url: String(url), body });
  if (String(url).includes("createChatInviteLink")) return Response.json({ ok: true, result: { invite_link: "https://t.me/+abc" } });
  if (String(url).includes("getMe")) return Response.json({ ok: true, result: { id: 1, username: "mybot" } });
  if (String(url).includes("getChatMember")) return Response.json({ ok: true, result: { status: "administrator", can_invite_users: true } });
  if (String(url).includes("graph.facebook.com")) return Response.json({ events_received: 1 });
  if (String(url).includes("business-api.tiktok.com")) return Response.json({ code: 0, message: "OK" });
  return Response.json({ ok: true, result: true });
};
const metaCalls = () => calls.filter((c) => c.url.includes("graph.facebook.com"));

const { default: handler } = await import("../netlify/functions/tracker.mjs");
const post = (path, body, headers = {}) =>
  handler(new Request(`https://site.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "UA", ...headers },
    body: JSON.stringify(body),
  }), { ip: "1.2.3.4" });
const hook = (update, s = secret) => post("/api/telegram", update, { "x-telegram-bot-api-secret-token": s });
const joinUpdate = (userId, name, chatId = -100123) => ({
  chat_member: {
    chat: { id: chatId, type: "channel" }, date: 1794000000,
    old_chat_member: { status: "left" },
    new_chat_member: { status: "member", user: { id: userId } },
    invite_link: name ? { name } : undefined,
  },
});

// The phone opens the empty page, whose script POSTs back; returns it like a redirect.
const tap = async (href, ctx, ua = "UA") => {
  const page = await handler(new Request(href, { headers: { "user-agent": ua } }), ctx);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const res = await handler(new Request(href.split("?")[0], {
    method: "POST", headers: { "content-type": "application/json", "user-agent": ua },
    body: JSON.stringify({ url: href }),
  }), ctx);
  const { to } = await res.json();
  return { status: 302, headers: { get: (k) => (k === "location" ? to : null) } };
};

test("setup before the bot is in the channel asks to add it", async () => {
  const res = await handler(new Request("https://site.test/api/setup"));
  const out = await res.json();
  assert.equal(out.ok, false);
  assert.match(out.prossimoPasso, /@mybot/);
  const hookCall = calls.find((c) => c.url.includes("setWebhook")).body;
  assert.equal(hookCall.url, "https://site.test/api/telegram");
  assert.deepEqual(hookCall.allowed_updates, ["chat_member", "my_chat_member", "chat_join_request"]);
});

test("join before the channel is known fails cleanly", async () => {
  assert.equal((await post("/api/join", {})).status, 503);
});

test("bot made admin → channel remembered, first one wins", async () => {
  const admin = (id, title) => ({ my_chat_member: { chat: { id, type: "channel", title }, new_chat_member: { status: "administrator" } } });
  await hook(admin(-100123, "Mio canale"));
  await hook(admin(-100999, "Altro"));
  assert.equal(data.get("config/channel").id, -100123);
  const out = await (await handler(new Request("https://site.test/api/setup"))).json();
  assert.equal(out.ok, true);
  assert.equal(out.canale, "Mio canale");
});

test("click → join → Subscribe sent to Meta once", async () => {
  const res = await post("/api/join", { fbp: "fb.1.1.2", fbc: "fb.1.1.xyz", url: "https://landing.test/?x=1" });
  assert.equal((await res.json()).link, "https://t.me/+abc");
  assert.equal((await (await handler(new Request("https://site.test/api/config"))).json()).pixelId, "999");
  const invite = calls.find((c) => c.url.includes("createChatInviteLink")).body;
  assert.equal(invite.chat_id, -100123);
  assert.equal(invite.creates_join_request, true);
  assert.equal(invite.member_limit, undefined);
  const days = (invite.expire_date - Date.now() / 1000) / 86400;
  assert.ok(days > 6.99 && days <= 7);
  assert.ok(invite.name.length <= 32);

  await hook(joinUpdate(7, invite.name));
  assert.equal(metaCalls().length, 1);
  assert.ok(metaCalls()[0].url.includes("/999/events"));
  const event = metaCalls()[0].body.data[0];
  assert.equal(event.event_name, "Subscribe");
  assert.equal(event.user_data.fbp, "fb.1.1.2");
  assert.equal(event.user_data.fbc, "fb.1.1.xyz");
  assert.equal(event.user_data.client_ip_address, "1.2.3.4");
  assert.equal(event.user_data.client_user_agent, "UA");

  // Every join counts, even from the same person.
  await post("/api/join", { fbp: "fb.1.1.2" });
  const second = calls.filter((c) => c.url.includes("createChatInviteLink")).at(-1).body.name;
  await hook(joinUpdate(7, second));
  assert.equal(metaCalls().length, 2);
  assert.notEqual(metaCalls()[0].body.data[0].event_id, metaCalls()[1].body.data[0].event_id);
});

test("joins not from the landing, other chats, wrong secret → nothing sent", async () => {
  const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
  await hook(joinUpdate(8, null));
  await hook(joinUpdate(9, name, -100555));
  assert.equal((await hook(joinUpdate(10, name), "wrong")).status, 403);
  assert.equal(metaCalls().length, 2);
});

test("join request from a landing link → approved, event sent, link kept", async () => {
  calls.length = 0;
  await post("/api/join", { fbp: "fb.1.5.6" });
  const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
  const request = (userId, linkName) => ({
    chat_join_request: {
      chat: { id: -100123, type: "channel" }, from: { id: userId }, date: 1794000500,
      invite_link: { name: linkName, invite_link: "https://t.me/+abc" },
    },
  });
  process.env.META_EVENT_NAME = "Lead";
  await hook(request(20, name));
  delete process.env.META_EVENT_NAME;
  const approve = calls.find((c) => c.url.includes("approveChatJoinRequest")).body;
  assert.deepEqual(approve, { chat_id: -100123, user_id: 20 });
  assert.equal(metaCalls().length, 1);
  assert.equal(metaCalls()[0].body.data[0].user_data.fbp, "fb.1.5.6");
  assert.equal(metaCalls()[0].body.data[0].event_name, "Lead");
  assert.equal(calls.some((c) => c.url.includes("revokeChatInviteLink")), false);

  // The chat_member update that follows an approval must not send a second event.
  const follow = joinUpdate(20, name); follow.chat_member.via_join_request = true;
  await hook(follow);
  assert.equal(metaCalls().length, 1);

  // If someone else approved first, the lead still counts (once).
  calls.length = 0;
  await post("/api/join", { fbp: "fb.1.7.8" });
  const name2 = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes("approveChatJoinRequest")
    ? Response.json({ ok: false, description: "Bad Request: USER_ALREADY_PARTICIPANT" })
    : realFetch(url, init);
  await hook(request(30, name2));
  globalThis.fetch = realFetch;
  assert.equal(metaCalls().length, 1);
  // ...and the member update Telegram sends right after is not a second lead.
  await hook(joinUpdate(30, name2));
  assert.equal(metaCalls().length, 1);
  assert.equal(metaCalls()[0].body.data[0].user_data.fbp, "fb.1.7.8");

  // Requests through links not created by the landing are left alone.
  calls.length = 0;
  await hook(request(21, "Link manuale"));
  assert.equal(calls.length, 0);

  // Same for links created by another project's bot (valid format, unknown click).
  await hook(request(22, "0123456789abcdef01234567"));
  assert.equal(calls.length, 0);
});

test("CLICK_EVENT_NAME sends an event on the button click with the browser's id", async () => {
  process.env.CLICK_EVENT_NAME = "Lead";
  const config = await (await handler(new Request("https://site.test/api/config"))).json();
  assert.equal(config.clickEvent, "Lead");
  assert.equal(config.clarityId, "");
  assert.deepEqual(config.extraPixelIds, []);
  calls.length = 0;
  await post("/api/join", { fbp: "fb.1.9.9", event_id: "click-abc123xyz" });
  delete process.env.CLICK_EVENT_NAME;
  assert.equal(metaCalls().length, 1);
  const event = metaCalls()[0].body.data[0];
  assert.equal(event.event_name, "Lead");
  assert.equal(event.event_id, "click-abc123xyz");
  assert.equal(event.user_data.fbp, "fb.1.9.9");
  assert.equal(event.user_data.external_id, undefined);

  // Without the variable, a click sends nothing.
  calls.length = 0;
  await post("/api/join", { fbp: "fb.1.9.9" });
  assert.equal(metaCalls().length, 0);
});

test("EXTRA_PIXEL_ID + EXTRA_ACCESS_TOKEN: server events go to both pixels with the same id", async () => {
  process.env.CLICK_EVENT_NAME = "Lead";
  process.env.EXTRA_PIXEL_ID = "1446956473565497, 1714879203539607";
  process.env.EXTRA_ACCESS_TOKEN = "EXTRA,EXTRA2";
  const cfg = await (await handler(new Request("https://site.test/api/config"))).json();
  assert.deepEqual(cfg.extraPixelIds, ["1446956473565497", "1714879203539607"]);
  calls.length = 0;
  await post("/api/join", { fbp: "fb.1.2.3", event_id: "click-xyz12345" });
  const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
  await hook({ chat_join_request: { chat: { id: -100123, type: "channel" }, from: { id: 77 }, date: 1794000900,
    invite_link: { name, invite_link: "https://t.me/+abc" } } });
  for (const k of ["CLICK_EVENT_NAME", "EXTRA_PIXEL_ID", "EXTRA_ACCESS_TOKEN"]) delete process.env[k];
  const who = (c) => c.url.includes("/1446956473565497/") ? "extra1" : c.url.includes("/1714879203539607/") ? "extra2" : "main";
  const sent = metaCalls().map((c) => [who(c), c.body.data[0].event_name, c.body.data[0].event_id]);
  const lead = sent.filter((x) => x[1] === "Lead");
  const sub = sent.filter((x) => x[1] === "Subscribe");
  assert.deepEqual(lead.map((x) => x[0]).sort(), ["extra1", "extra2", "main"]);
  assert.equal(new Set(lead.map((x) => x[2])).size, 1);
  assert.deepEqual(sub.map((x) => x[0]).sort(), ["extra1", "extra2", "main"]);
  assert.ok(metaCalls().some((c) => c.url.includes("/1714879203539607/") && c.url.includes("access_token=EXTRA2")));
});

test("/vai: direct link redirects to a personal invite and tracks the ad click", async () => {
  process.env.CLICK_EVENT_NAME = "Lead";
  calls.length = 0;
  const res = await tap("https://site.test/vai?fbclid=AbC123", { ip: "5.6.7.8" });
  delete process.env.CLICK_EVENT_NAME;
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "https://t.me/+abc");
  const invite = calls.find((c) => c.url.includes("createChatInviteLink")).body;
  assert.equal(invite.creates_join_request, true);
  const ev = metaCalls()[0].body.data[0];
  assert.equal(ev.event_name, "Lead");
  assert.match(ev.user_data.fbc, /^fb\.1\.\d+\.AbC123$/);
  assert.equal(ev.user_data.client_ip_address, "5.6.7.8");
  // The join through that link is then tracked like any other.
  const stored = data.get(`click/${invite.name}`);
  assert.equal(stored.direct, true);
});

test("/vai with VAI_SOLO_PAESE: Italy goes direct, other countries go to the landing", async () => {
  process.env.VAI_SOLO_PAESE = "IT";
  calls.length = 0;
  const abroad = await tap("https://site.test/vai?fbclid=X1&utm_source=fb", { ip: "1.1.1.1", geo: { country: { code: "AE" } } });
  assert.equal(abroad.status, 302);
  assert.equal(abroad.headers.get("location"), "https://site.test/?fbclid=X1&utm_source=fb");
  assert.equal(calls.length, 0);
  const italy = await tap("https://site.test/vai?fbclid=X2", { ip: "2.2.2.2", geo: { country: { code: "IT" } } });
  assert.equal(italy.headers.get("location"), "https://t.me/+abc");
  delete process.env.VAI_SOLO_PAESE;
});

test("INGRESSO_DIRETTO=1: plain link for one person, join sends Subscribe", async () => {
  process.env.INGRESSO_DIRETTO = "1";
  try {
    calls.length = 0;
    await post("/api/join", { fbp: "fb.1.1.9" });
    const invite = calls.find((c) => c.url.includes("createChatInviteLink")).body;
    assert.equal(invite.creates_join_request, undefined);
    assert.equal(invite.member_limit, 1);
    const days = (invite.expire_date - Date.now() / 1000) / 86400;
    assert.ok(days > 6.99 && days <= 7);

    await hook(joinUpdate(42, invite.name));
    const subs = metaCalls().filter((c) => c.body.data[0].event_name === "Subscribe");
    assert.equal(subs.length, 1);
    assert.equal(subs[0].body.data[0].user_data.fbp, "fb.1.1.9");

    calls.length = 0;
    const res = await tap("https://site.test/vai?fbclid=abc", { ip: "1.2.3.4", geo: { country: { code: "IT" } }, waitUntil: () => {} });
    assert.equal(res.status, 302);
    assert.equal(calls.find((c) => c.url.includes("createChatInviteLink")).body.member_limit, 1);
  } finally {
    delete process.env.INGRESSO_DIRETTO;
  }
});

test("/entra: invite in the second channel, join there sends Subscribe", async () => {
  process.env.ENTRA_CHANNEL_ID = "-100777";
  try {
    calls.length = 0;
    const res = await tap("https://site.test/entra?fbclid=zz", { ip: "1.2.3.4", geo: { country: { code: "IT" } }, waitUntil: () => {} });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://t.me/+abc");
    const invite = calls.find((c) => c.url.includes("createChatInviteLink")).body;
    assert.equal(String(invite.chat_id), "-100777");
    assert.equal(data.get(`click/${invite.name}`).route, "entra");

    calls.length = 0;
    await hook(joinUpdate(55, invite.name, -100777));
    const subs = metaCalls().filter((c) => c.body.data[0].event_name === "Subscribe");
    assert.equal(subs.length, 1);
    assert.match(subs[0].body.data[0].user_data.fbc, /zz$/);

    // /vai still uses the main channel
    calls.length = 0;
    await tap("https://site.test/vai", { ip: "1.2.3.4", geo: { country: { code: "IT" } }, waitUntil: () => {} });
    assert.equal(calls.find((c) => c.url.includes("createChatInviteLink")).body.chat_id, -100123);
  } finally {
    delete process.env.ENTRA_CHANNEL_ID;
  }
});

test("/entra without ENTRA_CHANNEL_ID goes to the landing", async () => {
  const res = await tap("https://site.test/entra?a=1", { ip: "1.2.3.4", geo: { country: { code: "IT" } } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "https://site.test/?a=1");
});

test("ENTRA_RICHIESTA_ACCESSO=1: /entra uses join requests approved by the bot, /vai stays direct", async () => {
  Object.assign(process.env, { ENTRA_CHANNEL_ID: "-100777", INGRESSO_DIRETTO: "1", ENTRA_RICHIESTA_ACCESSO: "1" });
  try {
    const ctx = { ip: "1.2.3.4", geo: { country: { code: "IT" } }, waitUntil: () => {} };
    calls.length = 0;
    await tap("https://site.test/entra", ctx);
    const entra = calls.find((c) => c.url.includes("createChatInviteLink")).body;
    assert.equal(entra.creates_join_request, true);
    assert.equal(entra.member_limit, undefined);

    calls.length = 0;
    await hook({ chat_join_request: { chat: { id: -100777, type: "channel" }, from: { id: 66 }, date: 1794000000, invite_link: { name: entra.name } } });
    assert.ok(calls.some((c) => c.url.includes("approveChatJoinRequest") && c.body.chat_id === -100777));
    assert.equal(metaCalls().filter((c) => c.body.data[0].event_name === "Subscribe").length, 1);

    calls.length = 0;
    await tap("https://site.test/vai", ctx);
    assert.equal(calls.find((c) => c.url.includes("createChatInviteLink")).body.member_limit, 1);
  } finally {
    for (const k of ["ENTRA_CHANNEL_ID", "INGRESSO_DIRETTO", "ENTRA_RICHIESTA_ACCESSO"]) delete process.env[k];
  }
});

test("direct links: the preload gets only the page, Meta bots get no invite link", async () => {
  calls.length = 0;
  const page = await handler(new Request("https://site.test/vai?fbclid=pre"), { ip: "2a03:2880::1", geo: { country: { code: "US" } } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /fetch\(location\.pathname/);
  assert.equal(calls.length, 0);

  const bot = await tap("https://site.test/vai?x=1", { ip: "1.2.3.4", geo: { country: { code: "IT" } } }, "facebookexternalhit/1.1");
  assert.equal(bot.headers.get("location"), "https://site.test/?x=1");
  assert.equal(calls.filter((c) => c.url.includes("createChatInviteLink")).length, 0);
});

test("/scegli: Italy gets the question; Sì → Telegram link + Lead, join counted; No → WhatsApp + Lead; /risposte shows it", async () => {
  Object.assign(process.env, { VAI_SOLO_PAESE: "IT", WHATSAPP_URL: "https://wa.me/message/TEST", CLICK_EVENT_NAME: "Lead" });
  try {
    const api = (body, ctx, ua = "UA") => handler(new Request("https://site.test/api/scegli", {
      method: "POST", headers: { "content-type": "application/json", "user-agent": ua }, body: JSON.stringify(body),
    }), { ip: "9.9.9.9", waitUntil: () => {}, ...ctx }).then((r) => r.json());
    const it = { geo: { country: { code: "IT" } } };
    const page = "https://site.test/scegli?fbclid=FB1&utm_source=fb";

    // abroad and Meta bots: straight to the landing, no visit saved
    assert.deepEqual(await api({ azione: "apri", url: page }, { geo: { country: { code: "US" } } }), { to: "https://site.test/?fbclid=FB1&utm_source=fb" });
    assert.ok((await api({ azione: "apri", url: page }, it, "facebookexternalhit/1.1")).to);

    calls.length = 0;
    const a = await api({ azione: "apri", url: page }, it);
    assert.match(a.id, /^\d{4}-\d{2}-\d{2}\/[0-9a-f]{24}$/);
    const si = await api({ azione: "si", id: a.id }, it);
    assert.equal(si.to, "https://t.me/+abc");
    const invite = calls.find((c) => c.url.includes("createChatInviteLink")).body;
    assert.equal(invite.chat_id, -100123);
    const lead = metaCalls().find((c) => c.body.data[0].event_name === "Lead").body.data[0];
    assert.match(lead.user_data.fbc, /FB1$/);

    await hook(joinUpdate(77, invite.name));
    assert.equal(data.get(`scegli/${a.id}`).entrato, true);
    assert.equal(metaCalls().filter((c) => c.body.data[0].event_name === "Subscribe").length, 1);

    calls.length = 0;
    const b = await api({ azione: "apri", url: page }, it);
    assert.deepEqual(await api({ azione: "no", id: b.id }, it), { to: "https://wa.me/message/TEST" });
    assert.equal(metaCalls().filter((c) => c.body.data[0].event_name === "Lead").length, 1);
    await api({ azione: "apri", url: page }, it); // opened, no answer

    // forged ids are refused
    assert.ok((await api({ azione: "si", id: "../../config/channel" }, it)).to);

    const { createHash: h } = await import("node:crypto");
    const k = h("sha256").update("risposte:TOKEN").digest("hex").slice(0, 16);
    assert.equal((await handler(new Request("https://site.test/risposte?k=wrong"))).status, 404);
    const html = await (await handler(new Request(`https://site.test/risposte?k=${k}`))).text();
    // Totale row: 3 opened, 1 Sì, 1 entered, 1 No, 1 no answer
    assert.match(html, /<tr class="tot"><td>Totale<\/td><td>3<\/td><td>1<small>33%<\/small><\/td><td>1<small>100%<\/small><\/td><td>1<small>33%<\/small><\/td><td>1<small>33%<\/small><\/td><\/tr>/);

    const reset = await handler(new Request(`https://site.test/risposte?k=${k}`, { method: "POST" }));
    assert.equal(reset.status, 303);
    assert.equal([...data.keys()].filter((key) => key.startsWith("scegli/")).length, 0);
    assert.equal((await handler(new Request("https://site.test/risposte?k=wrong", { method: "POST" }))).status, 404);
    assert.match(await (await handler(new Request(`https://site.test/risposte?k=${k}`))).text(), /Ancora nessuna visita/);
  } finally {
    for (const key of ["VAI_SOLO_PAESE", "WHATSAPP_URL", "CLICK_EVENT_NAME"]) delete process.env[key];
  }
});

test("/canale button: route saved; Subscribe carries hashed geo and Telegram names", async () => {
  const { createHash: h } = await import("node:crypto");
  const sh = (v) => h("sha256").update(v).digest("hex");
  calls.length = 0;
  const ctx = { ip: "1.2.3.4", geo: { country: { code: "IT" }, city: "Reggio Calabria", subdivision: { code: "RC" }, postalCode: "89100" } };
  const res = await handler(new Request("https://site.test/api/join", {
    method: "POST", headers: { "content-type": "application/json", "user-agent": "UA" },
    body: JSON.stringify({ url: "https://site.test/canale?fbclid=x", fbp: "fb.1.1.42", event_id: "click-abcdefgh12" }),
  }), ctx);
  assert.equal((await res.json()).link, "https://t.me/+abc");
  const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
  assert.equal(data.get(`click/${name}`).route, "canale");

  calls.length = 0;
  await hook({ chat_member: {
    chat: { id: -100123, type: "channel" }, date: 1794000000,
    old_chat_member: { status: "left" },
    new_chat_member: { status: "member", user: { id: 991, first_name: "Mario José", last_name: "Rossi" } },
    invite_link: { name },
  } });
  const sub = metaCalls().find((c) => c.body.data[0].event_name === "Subscribe").body.data[0].user_data;
  assert.deepEqual(sub.country, [sh("it")]);
  assert.deepEqual(sub.ct, [sh("reggiocalabria")]);
  assert.deepEqual(sub.st, [sh("rc")]);
  assert.deepEqual(sub.zp, [sh("89100")]);
  assert.deepEqual(sub.fn, [sh("mariojose")]);
  assert.deepEqual(sub.ln, [sh("rossi")]);
  assert.equal(sub.fbp, "fb.1.1.42");
});

test("/apri: creates the link in the new page, sends the click event with the page's id, goes to Telegram", async () => {
  process.env.CLICK_EVENT_NAME = "Lead";
  try {
    calls.length = 0;
    const q = new URLSearchParams({ e: "click-abc12345", u: "https://site.test/canale?fbclid=zz", fbp: "fb.1.1.7", fbc: "" });
    const res = await handler(new Request(`https://site.test/apri?${q}`, { headers: { "user-agent": "UA" } }),
      { ip: "1.2.3.4", geo: { country: { code: "IT" } }, waitUntil: () => {} });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://t.me/+abc");
    const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
    const click = data.get(`click/${name}`);
    assert.equal(click.route, "canale");
    assert.equal(click.fbp, "fb.1.1.7");
    const lead = metaCalls().find((c) => c.body.data[0].event_name === "Lead").body.data[0];
    assert.equal(lead.event_id, "click-abc12345");

    // Meta's bots never get a link; a page from another site falls back to the home page
    calls.length = 0;
    const bot = await handler(new Request(`https://site.test/apri?${q}`, { headers: { "user-agent": "facebookexternalhit/1.1" } }), {});
    assert.equal(bot.headers.get("location"), "https://site.test/canale?fbclid=zz");
    assert.equal(calls.length, 0);
  } finally {
    delete process.env.CLICK_EVENT_NAME;
  }
});

test("TikTok-only project: no Meta calls; ClickButton + Subscribe to TikTok with ttclid/ttp, same ids as the browser", async () => {
  const saved = { META_PIXEL_ID: process.env.META_PIXEL_ID, META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN, CLICK_EVENT_NAME: process.env.CLICK_EVENT_NAME };
  delete process.env.META_PIXEL_ID; delete process.env.META_ACCESS_TOKEN; delete process.env.CLICK_EVENT_NAME;
  Object.assign(process.env, { TIKTOK_PIXEL_ID: "CTEST123456789", TIKTOK_ACCESS_TOKEN: "TT_TOKEN" });
  try {
    const cfg = await (await handler(new Request("https://site.test/api/config"))).json();
    assert.equal(cfg.tiktokPixelId, "CTEST123456789");
    assert.equal(cfg.tiktokClickEvent, "ClickButton");

    calls.length = 0;
    const q = new URLSearchParams({ e: "click-tt123456", u: "https://site.test/?ttclid=E.C.P.abc", tt: "E.C.P.abc", ttp: "ttp-cookie-1" });
    const res = await handler(new Request(`https://site.test/apri?${q}`, { headers: { "user-agent": "UA" } }), { ip: "1.2.3.4", waitUntil: () => {} });
    assert.equal(res.headers.get("location"), "https://t.me/+abc");
    const tt = () => calls.filter((c) => c.url.includes("business-api.tiktok.com"));
    assert.equal(metaCalls().length, 0);
    const click = tt()[0];
    assert.equal(click.body.event_source_id, "CTEST123456789");
    assert.equal(click.body.data[0].event, "ClickButton");
    assert.equal(click.body.data[0].event_id, "click-tt123456");
    assert.equal(click.body.data[0].user.ttclid, "E.C.P.abc");
    assert.equal(click.body.data[0].user.ttp, "ttp-cookie-1");

    const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
    calls.length = 0;
    await hook(joinUpdate(555, name));
    assert.equal(metaCalls().length, 0);
    const sub = tt()[0].body.data[0];
    assert.equal(sub.event, "Subscribe");
    assert.equal(sub.event_id, `sub-${name}-555`);
    assert.equal(sub.user.ttclid, "E.C.P.abc");
  } finally {
    delete process.env.TIKTOK_PIXEL_ID; delete process.env.TIKTOK_ACCESS_TOKEN;
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
});

test("/uscite: past joins rebuilt, live exits recorded, Telegram check for the rest", async () => {
  const { createHash: h } = await import("node:crypto");
  const k = h("sha256").update("risposte:TOKEN").digest("hex").slice(0, 16);
  // an old join, from before exits were tracked
  data.set("sent/aaaaaaaaaaaaaaaaaaaaaaaa-111", { ts: "2026-12-01T10:00:00Z" });
  data.set("click/aaaaaaaaaaaaaaaaaaaaaaaa", { route: "vai" });
  // a new join through the landing, then that person leaves
  calls.length = 0;
  await handler(new Request("https://site.test/api/join", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://site.test/canale" }) }), { ip: "1.1.1.1" });
  const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
  await hook(joinUpdate(222, name));
  assert.equal(data.get("utente/222").stato, "dentro");
  await hook({ chat_member: { chat: { id: -100123, type: "channel" }, date: 1796000000,
    old_chat_member: { status: "member" }, new_chat_member: { status: "left", user: { id: 222 } } } });
  assert.equal(data.get("utente/222").stato, "uscito");
  // someone who never came from us leaves: ignored
  await hook({ chat_member: { chat: { id: -100123, type: "channel" }, date: 1796000000,
    old_chat_member: { status: "member" }, new_chat_member: { status: "left", user: { id: 999 } } } });
  assert.equal(data.get("utente/999"), undefined);

  assert.equal((await handler(new Request("https://site.test/uscite?k=no"))).status, 404);
  const page = await (await handler(new Request(`https://site.test/uscite?k=${k}`))).text();
  assert.equal(data.get("utente/111").stato, "da verificare");
  assert.match(page, /\/canale/);
  assert.match(page, /\/vai/);

  // "Verifica": Telegram says 111 left
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes("getChatMember")
    ? Response.json({ ok: true, result: { status: "left" } }) : realFetch(url, init);
  const res = await handler(new Request(`https://site.test/uscite?k=${k}`, { method: "POST" }));
  globalThis.fetch = realFetch;
  assert.equal(res.status, 303);
  assert.equal(data.get("utente/111").stato, "uscito");
  const after = await (await handler(new Request(`https://site.test/uscite?k=${k}`))).text();
  assert.match(after, /<td>\/vai<\/td><td>1<\/td><td>1<small>100%/);
});

test("/vai on a TikTok-only project: ttclid from the ad link, ClickButton and Subscribe to TikTok", async () => {
  const saved = { META_PIXEL_ID: process.env.META_PIXEL_ID, META_ACCESS_TOKEN: process.env.META_ACCESS_TOKEN, CLICK_EVENT_NAME: process.env.CLICK_EVENT_NAME };
  delete process.env.META_PIXEL_ID; delete process.env.META_ACCESS_TOKEN; delete process.env.CLICK_EVENT_NAME;
  Object.assign(process.env, { TIKTOK_PIXEL_ID: "CTEST123456789", TIKTOK_ACCESS_TOKEN: "TT_TOKEN" });
  try {
    calls.length = 0;
    const res = await tap("https://site.test/vai?ttclid=E.C.P.vai", { ip: "9.9.9.9", waitUntil: () => {} });
    assert.equal(res.headers.get("location"), "https://t.me/+abc");
    const tt = () => calls.filter((c) => c.url.includes("business-api.tiktok.com"));
    assert.equal(metaCalls().length, 0);
    const name = calls.find((c) => c.url.includes("createChatInviteLink")).body.name;
    const click = tt()[0].body.data[0];
    assert.equal(click.event, "ClickButton");
    assert.equal(click.event_id, `click-${name}`);
    assert.equal(click.user.ttclid, "E.C.P.vai");
    assert.equal(click.user.ip, "9.9.9.9");
    calls.length = 0;
    await hook(joinUpdate(556, name));
    const sub = tt()[0].body.data[0];
    assert.equal(sub.event, "Subscribe");
    assert.equal(sub.user.ttclid, "E.C.P.vai");
  } finally {
    delete process.env.TIKTOK_PIXEL_ID; delete process.env.TIKTOK_ACCESS_TOKEN;
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
});

test("HOME_DIRETTA: the home page posts to /vai with its own address (ttclid kept) and a fallback landing", async () => {
  Object.assign(process.env, { TIKTOK_PIXEL_ID: "CTEST123456789", TIKTOK_ACCESS_TOKEN: "TT_TOKEN" });
  try {
    calls.length = 0;
    const res = await handler(new Request("https://site.test/vai", {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "UA" },
      body: JSON.stringify({ url: "https://site.test/?ttclid=E.C.P.home", back: "/vertex?ttclid=E.C.P.home" }),
    }), { ip: "8.8.8.8", waitUntil: () => {} });
    assert.equal((await res.json()).to, "https://t.me/+abc");
    const click = calls.find((c) => c.url.includes("business-api.tiktok.com")).body.data[0];
    assert.equal(click.user.ttclid, "E.C.P.home");
    // A Meta preload bot gets the fallback landing, not the home page again (no loop).
    const bot = await handler(new Request("https://site.test/vai", {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "facebookexternalhit/1.1" },
      body: JSON.stringify({ url: "https://site.test/", back: "/vertex" }),
    }), {});
    assert.equal((await bot.json()).to, "https://site.test/vertex");
  } finally {
    delete process.env.TIKTOK_PIXEL_ID; delete process.env.TIKTOK_ACCESS_TOKEN;
  }
});
