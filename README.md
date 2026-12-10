# Subscribe Telegram → Meta

Quando qualcuno arriva dalla tua landing ed entra nel canale Telegram, Meta
riceve un evento `Subscribe` (Conversions API). Nient'altro.

- Landing: `public/index.html` (foto in `public/avatar.jpg`)
- Backend: `netlify/functions/tracker.mjs`

## Passi

1. **Bot**: su Telegram apri @BotFather → `/newbot` → copia il token.
2. **Meta**: Gestione eventi → il tuo Pixel → Impostazioni → Conversions API →
   "Genera token di accesso". Copia token e ID del Pixel.
3. **Netlify**: pubblica questa cartella e imposta tre variabili d'ambiente:
   - `TELEGRAM_BOT_TOKEN`
   - `META_PIXEL_ID`
   - `META_ACCESS_TOKEN`

   Poi rifai il deploy, così le variabili vengono lette.
4. **Collega il bot**: apri `https://il-matador-accesso.netlify.app/api/setup`.
5. **Canale**: aggiungi il bot al canale come amministratore con il permesso
   "Invitare utenti tramite link". Fallo dopo il passo 4.
6. **Verifica**: ricarica `/api/setup`. Deve dire `ok: true` e il nome del canale.
7. **Landing**: è già collegata. Pulsante e Meta Pixel funzionano da soli.
8. **Annuncio**: in Meta scegli `Subscribe` come evento di conversione.

## Link diretto per le inserzioni

`https://SITO/vai` porta chiunque direttamente su Telegram con un link personale. Risponde con una pagina vuota che chiede il link dal telefono della persona (Facebook e Instagram pre-caricano i link dai server di Meta, che risultano negli USA). Lead parte dal server al clic, Subscribe all'ingresso come sempre. Con `VAI_SOLO_PAESE=IT` solo chi è in Italia va diretto su Telegram, gli altri vedono la landing.

`https://SITO/entra` fa lo stesso di `/vai` ma porta nel canale `ENTRA_CHANNEL_ID` (stesso bot, che deve essere amministratore anche lì). Con `ENTRA_RICHIESTA_ACCESSO=1` i link di /entra sono con richiesta di accesso (approvata dal bot) anche se `INGRESSO_DIRETTO=1`. Serve per confrontare due canali: nei log ogni ingresso riporta se arriva da /vai o da /entra.

`INGRESSO_DIRETTO=1` crea link d'invito normali (pulsante "Unisciti", nessuna approvazione), validi 7 giorni e per 1 sola persona. Il Subscribe parte quando la persona entra nel canale. Senza questa variabile i link restano con richiesta di accesso approvata dal bot.

## Test

Imposta la variabile `META_TEST_EVENT_CODE` con il codice della scheda "Eventi
di test" di Meta, rifai il deploy, passa dalla landing ed entra nel canale con
un account che non ne fa parte. L'evento deve comparire in pochi secondi.
Toglila quando hai finito.

## Da sapere

- Il link d'invito è con approvazione, dura 7 giorni: il bot approva da solo ogni richiesta che arriva da quel link.
- Ogni ingresso da un nuovo link della landing genera un evento, anche se è la stessa persona.
- Chi entra con un link non creato dalla landing non viene inviato a Meta.
- `CLICK_EVENT_NAME` (facoltativo, es. `Lead`) invia un evento anche al tocco del pulsante.
- `META_EVENT_NAME` cambia l'evento inviato (predefinito `Subscribe`, es. `Lead`).
- `LANDING_IT` + `LANDING_ESTERO` mostrano una landing a chi arriva dall'Italia e un'altra a tutti gli altri, sullo stesso indirizzo (anteprima con `?anteprima=it` o `?anteprima=estero`).
- `AGGIORNA_SOLO_SU_RICHIESTA=1` salta gli aggiornamenti automatici di quel progetto (risparmia crediti). Nel messaggio del commit: `[solo: nome1, nome2]` aggiorna solo i progetti indicati, `[tutti]` li aggiorna tutti.
- `EXTRA_PIXEL_ID` aggiunge uno o più Pixel (separati da virgola): dal browser ricevono PageView e l'evento sul clic. Con `EXTRA_ACCESS_TOKEN` (i token nello stesso ordine, separati da virgola) ricevono dal server anche l'evento sul clic e Subscribe.
- `CLARITY_ID` attiva Microsoft Clarity sulle landing del progetto; ogni sessione ha il tag `landing` con il nome della pagina.
- `LANDING` sceglie la landing del progetto tra i file in `landings/` (predefinita `classica`, es. `dynamo`).
- Variabili facoltative: `TELEGRAM_CHANNEL_ID` (per forzare un canale preciso),
  `META_API_VERSION` (predefinita `v24.0`).

## Pagina "Hai Telegram?" (/scegli)

`https://SITO/scegli` chiede "Hai Telegram?". La pagina resta nascosta finché il telefono non conferma il paese (come /vai): estero e bot di Meta vanno sulla landing.
- **Sì** → link personale nel canale principale (come /vai), Lead al tocco, Subscribe all'ingresso.
- **No** → `WHATSAPP_URL`, Lead al tocco.

Le risposte si vedono su `https://SITO/risposte?k=CHIAVE` (la chiave sono i primi 16 caratteri dello sha256 di `risposte:` + token del bot).

## Landing corta (/canale)

`https://SITO/canale`: landing di una schermata (Pixel, Clarity, pulsante Telegram in nuova pagina), visibile a tutti. Gli ingressi nei log risultano "da /canale".

Tutti gli eventi verso Meta includono, criptati, paese, città, regione e CAP del visitatore (dati geo di Netlify); il Subscribe anche nome e cognome del profilo Telegram.

## TikTok

Con `TIKTOK_PIXEL_ID` e `TIKTOK_ACCESS_TOKEN` (Events API) il progetto manda gli eventi anche a TikTok:
pixel sulla landing (visualizzazione pagina + `TIKTOK_CLICK_EVENT`, default ClickButton, sul pulsante) e,
dal server, lo stesso clic e il `TIKTOK_EVENT_NAME` (default Subscribe) all'ingresso, con ttclid e cookie _ttp.
Senza `META_PIXEL_ID` il progetto è solo TikTok. `LANDING=canale` usa la landing corta anche come home page.

## Entrati e usciti (/uscite)

`https://SITO/uscite?k=CHIAVE` (stessa chiave di /risposte): persone entrate dai link del sito, quante sono uscite, quante sono ancora dentro e dopo quanto escono, per giorno e per link. Le uscite si registrano quando Telegram le segnala; il pulsante "Verifica chi è ancora dentro" chiede a Telegram lo stato di chi è entrato prima (senza data di uscita).
