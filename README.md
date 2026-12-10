# Pokédex della Festa

Caccia al tesoro con tag NFC: ogni tag nascosto in casa è un Pokémon di prima generazione.
Chi lo trova affronta una sfida e, se la supera, lo cattura. **Ogni Pokémon può essere catturato da un solo giocatore**.

### Come funzionano le sfide

- **Una sfida alla volta.** Chi scansiona un tag preme *Affronta la sfida* ed entra in coda. Finché la sfida in corso non finisce, gli altri vedono solo la loro posizione in coda e non il testo della loro sfida: lo vedono quando tocca a loro (il telefono vibra).
- **Esito.** Il giocatore preme *Sfida superata* (cattura) o *Non ce l'ho fatta*. L'admin può decidere al suo posto dalla scheda **Sfide**.
- **Sfida fallita.** La sfida passa a un altro giocatore scelto a caso, che la trova in cima al suo Pokédex. Chi ha meno catture ha più probabilità di riceverla: peso = (catture del primo in classifica − catture del giocatore) + 1. Sono esclusi i giocatori che hanno già fallito o rifiutato quel Pokémon. Se non resta nessuno, il Pokémon torna libero.
- **Rinuncia** (mentre si è in coda): se la sfida era stata trovata col tag, il Pokémon torna libero; se era stata ricevuta, passa a un altro giocatore.

| Pagina | Per chi | Cosa fa |
|---|---|---|
| `/` | Giocatori | Login (codice festa + nome + PIN) e Pokédex personale |
| `/c/<codice>` | Giocatori | Si apre avvicinando il telefono a un tag: incontro, sfida, cattura |
| `/s/<id>` | Giocatori | Una sfida in coda o ricevuta da un altro giocatore (si apre dal Pokédex) |
| `/admin` | Tu | Eventi in diretta, annulla/ripristina catture, sfide, URL dei tag, giocatori, apri/chiudi caccia |
| `/tv` | TV | Classifica in tempo reale con popup a ogni cattura e QR code per entrare nel gioco |

## Avvio con Docker

```bash
cp .env.example .env      # poi modifica PARTY_CODE, ADMIN_PASSWORD, PUBLIC_URL
docker compose up -d --build
```

A ogni push su `main` GitHub pubblica l'immagine `ghcr.io/tomas97186/pokedex-game:latest` (amd64 e arm64).
Per usarla senza compilare: `docker compose pull && docker compose up -d --no-build`.

Il database SQLite è nel volume `pokedex-data` e resta salvato anche se ricostruisci o riavvii il container.

### Tunnel Cloudflare

- **Hai già cloudflared**: punta il Public Hostname a `http://<host>:3000`.
- **Vuoi usare il compose**: inserisci `TUNNEL_TOKEN` nel `.env`, imposta il servizio del Public Hostname su `http://pokedex:3000` e avvia con:

  ```bash
  docker compose --profile tunnel up -d --build
  ```

## Scrivere le sfide

Ogni Pokémon ha la sua sfida a tema in [server/challenges.js](server/challenges.js), associata per nome: `Pikachu: '...'`.
Le sfide già presenti sono solo una proposta: modificale liberamente.
Dopo averle cambiate, esegui `docker compose up -d --build`.

- A ogni avvio vengono aggiornate solo le sfide che hai cambiato nel file.
- Puoi ritoccare una sfida anche dall'admin (**Pokémon & Tag**): la modifica resta finché non cambi di nuovo la sfida di quel Pokémon nel file.
- Se scrivi male un nome (es. `Mr Mime` invece di `Mr. Mime`), il log del container lo segnala.
- Nell'admin i Pokémon attivi senza sfida sono evidenziati con **⚠ manca la sfida**.

## Musica sulla TV

La pagina `/tv` suona un tema durante la classifica e uno più incalzante quando c'è una sfida in corso.
Si accende e si spegne con il pulsante **Musica** (o il tasto **M**), e la scelta viene ricordata.
I browser non fanno partire l'audio da soli: se vedi 🔇, premi il pulsante.

I temi inclusi sono brevi motivi 8-bit originali. Per usare i tuoi brani, metti `classifica.mp3` e `sfida.mp3`
nella cartella `music/` accanto a `docker-compose.yml`, poi ricarica la pagina della TV.

## Preparare i tag NFC

1. Apri `https://tuodominio/admin` e vai su **Pokémon & Tag**.
2. Premi **Disattiva tutti**, poi attiva solo i Pokémon per cui nascondi un tag. Scrivi o modifica la loro sfida: si salva da sola quando esci dal campo.
3. **Il modo più veloce** (telefono Android con Chrome, sito in HTTPS): premi **Scrivi tag in sequenza** e avvicina un tag dopo l'altro.
   In alternativa (anche iPhone), con l'app gratuita **NFC Tools** (Android e iOS) scegli *Scrivi → Aggiungi record → URL/URI*, incolla l'URL del Pokémon (pulsante **Copia URL**) e avvicina il tag.
   Con **Esporta CSV** o **Stampa** ottieni l'elenco completo, utile per sapere dove hai messo ogni tag.
4. Prova un tag con il telefono, poi, prima della festa, vai in **Impostazioni → Azzera partita** per cancellare giocatori e catture di prova.

Tag consigliati: NTAG213 o NTAG215, che vanno bene sia con iPhone sia con Android.
Gli iPhone leggono i tag senza aprire nessuna app (da iPhone XS in poi), purché lo schermo sia sbloccato.
Su Android l'NFC deve essere attivo.

> Il codice nell'URL è casuale: indovinare l'URL di un altro Pokémon è praticamente impossibile.
> Se un URL viene condiviso, usa **Nuovo codice** e riscrivi il tag.

## Durante la festa

- **Sfide**: la sfida in corso, la coda e le ultime concluse. Se un giocatore si blocca o va via, premi **Superata**, **Fallita** o **Annulla** per sbloccare la coda.
- **Eventi**: ogni scansione e cattura in tempo reale. Se qualcuno non ha davvero superato la sfida, premi **Annulla**: il Pokémon torna libero e il tag funziona di nuovo.
- **Caccia aperta/chiusa** (Impostazioni): chiudila per mettere in pausa le catture, per esempio durante la cena o a fine gioco.
- **Giocatori**: puoi reimpostare un PIN dimenticato, sospendere o eliminare un giocatore. Se elimini un giocatore, i suoi Pokémon tornano liberi.
- **TV**: apri `/tv` sul browser della TV (o di un PC collegato) e inserisci il codice festa.
- **Fine del gioco**: in **Impostazioni → 🏆 Concludi caccia**.
  - Le catture si bloccano e la TV avvia la premiazione (~11 secondi): "E il vincitore è…", poi 3°, 2° e 1° posto con coriandoli e i Pokémon del vincitore.
  - Sui telefoni compare il vincitore insieme alla posizione di ogni giocatore.
  - **Ripeti sulla TV** rifà l'annuncio; **Annulla conclusione** riporta la TV alla classifica.
  - Prima di concludere, controlla negli Eventi che non ci siano catture da annullare.
- **Classifica**: vince chi ha più catture; a parità, chi ci è arrivato prima.

## Note

- Il login resta salvato nel browser del giocatore.
  Se il telefono apre il tag in un altro browser, basta rientrare con lo stesso nome e PIN.
- Gli sprite dei Pokémon vengono caricati da GitHub (repository PokeAPI), quindi serve una connessione a Internet.

## Sviluppo locale (senza Docker)

Serve Node.js 22.5 o superiore: l'app usa il modulo integrato `node:sqlite` e non ha dipendenze npm.

```powershell
# Windows (PowerShell)
$env:PARTY_CODE="TEST"; $env:ADMIN_PASSWORD="secret"; npm start
```

```bash
# macOS / Linux
PARTY_CODE=TEST ADMIN_PASSWORD=secret npm start
```

Apri http://localhost:3000. I dati vengono salvati nella cartella `data/`: cancellala per ripartire da zero.

Per provare dal telefono, che deve essere sulla stessa rete Wi-Fi:

- apri l'admin con l'IP del PC (es. `http://192.168.1.50:3000/admin`, l'IP lo trovi con `ipconfig`), così anche gli URL dei tag useranno quell'indirizzo;
- se Windows lo chiede, consenti Node.js nel firewall per le reti private.
