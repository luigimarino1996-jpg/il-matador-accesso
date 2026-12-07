// Telegram join buttons, shared by the landings.
// On tap: the click event fires in the browser, and a new page opens on /apri, which creates
// the personal invite link on the server, sends the same click event (same id, so Meta keeps
// one) and goes to Telegram. The landing does nothing after the tap, so it does not matter if
// Safari on iPhone pauses it when the new page comes to the front.
// If the new page can't open (some in-app browsers block it), /apri opens in the same page.
//
// Usage: TGJoin.init({ buttons, getClickEvent: () => "Lead", onError: () => {...} })
(function () {
  const cookie = (name) =>
    document.cookie.split("; ").find((c) => c.startsWith(name + "="))?.split("=")[1] ?? "";
  const newEventId = () => "click-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  // TikTok click id: from the address, or remembered from an earlier page of the visit.
  const ttclidNow = new URLSearchParams(location.search).get("ttclid");
  try { if (ttclidNow) sessionStorage.setItem("ttclid", ttclidNow); } catch {}
  const ttclid = () => { try { return ttclidNow || sessionStorage.getItem("ttclid") || ""; } catch { return ttclidNow || ""; } };

  function init({ buttons, getClickEvent = () => "", getTikTokClickEvent = () => "" }) {
    let busy = false;

    buttons.forEach((button) => button.addEventListener("click", (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      setTimeout(() => { busy = false; }, 1500);

      const eventId = newEventId();
      const clickEvent = getClickEvent();
      if (clickEvent && window.fbq) fbq("track", clickEvent, {}, { eventID: eventId });
      const tiktokEvent = getTikTokClickEvent();
      if (tiktokEvent && window.ttq) ttq.track(tiktokEvent, {}, { event_id: eventId });

      const fbclid = new URLSearchParams(location.search).get("fbclid");
      const params = new URLSearchParams({
        e: eventId,
        u: location.href,
        fbp: cookie("_fbp"),
        fbc: cookie("_fbc") || (fbclid ? `fb.1.${Date.now()}.${fbclid}` : ""),
      });
      if (ttclid()) params.set("tt", ttclid());
      if (cookie("_ttp")) params.set("ttp", decodeURIComponent(cookie("_ttp")));
      const target = "/apri?" + params.toString();

      // Must happen inside the tap, otherwise the browser blocks the new page.
      const tab = window.open(target, "_blank");
      if (!tab) {
        location.href = target;
        return;
      }
      // Some in-app browsers return a page that never shows: if this page is still in front
      // after a moment, open it here too (same event id, so Meta still counts one click).
      setTimeout(() => { if (!document.hidden) location.href = target; }, 1500);
    }));
  }

  window.TGJoin = { init };
})();
