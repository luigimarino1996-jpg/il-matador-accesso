// Runs at build time on Netlify and picks the landing(s) from landings/ (names without .html).
//
// - LANDING_IT + LANDING_ESTERO: visitors from Italy get LANDING_IT, everyone else
//   LANDING_ESTERO, on the same address. Preview the Italian one from anywhere with ?anteprima=it
// - otherwise LANDING (default "classica") for everyone.
import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";

function source(name) {
  if (/^[a-z0-9-]+$/.test(name)) {
    if (existsSync(`landings/${name}.html`)) return `landings/${name}.html`;
    // Pages that also live at their own address (e.g. canale → /canale) can be the home page too.
    if (existsSync(`public/${name}.html`)) return `public/${name}.html`;
  }
  console.error(`Landing "${name}" non trovata in landings/ né in public/`);
  process.exit(1);
}

const italy = process.env.LANDING_IT;
const abroad = process.env.LANDING_ESTERO;
rmSync("public/it.html", { force: true });
rmSync("public/_redirects", { force: true });

if (italy && abroad) {
  copyFileSync(source(abroad), "public/index.html");
  copyFileSync(source(italy), "public/it.html");
  // Rewrites (200): the address stays the same and the query string (fbclid, utm) is kept.
  writeFileSync("public/_redirects", [
    "/  anteprima=it      /it.html     200!",
    "/  anteprima=estero  /index.html  200!",
    "/  /it.html  200!  Country=it",
    "",
  ].join("\n"));
  console.log(`Landing per paese: Italia → ${italy}, estero → ${abroad}`);
} else if (process.env.HOME_DIRETTA === "1") {
  // HOME_DIRETTA=1: the home page goes straight to Telegram, like /vai (same tracking).
  // The landing (LANDING) stays reachable at its own address and is shown if anything fails.
  const name = process.env.LANDING || "classica";
  let fallback = `/${name}`;
  if (!existsSync(`public/${name}.html`)) {
    copyFileSync(source(name), "public/landing.html");
    fallback = "/landing";
  }
  writeFileSync("public/index.html", `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Telegram</title><style>html,body{margin:0;background:#fff}</style></head><body><script>
(function(){var back=${JSON.stringify(fallback)}+location.search;
fetch("/vai",{method:"POST",headers:{"content-type":"application/json"},
body:JSON.stringify({url:location.href,back:back}),cache:"no-store"})
.then(function(r){return r.json()}).then(function(d){location.replace(d&&d.to?d.to:back)})
.catch(function(){location.replace(back)});})();
</script></body></html>
`);
  console.log(`Home diretta su Telegram; se qualcosa va storto: ${fallback} (${name})`);
} else {
  const name = process.env.LANDING || "classica";
  copyFileSync(source(name), "public/index.html");
  console.log(`Landing pubblicata: ${name}`);
}
