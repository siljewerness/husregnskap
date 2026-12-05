# Husregnskap

Nettleserapp for privat husholdningsregnskap (erstatter mobilappen 1Money). Brukeren er regnskapsfører: begreper som bilag, avstemming, inngående/utgående saldo og resultat/balanse skal brukes riktig. All tekst i appen og all kommunikasjon med brukeren er på norsk bokmål.

Publiseres med GitHub Pages fra `main` (rot): https://siljewerness.github.io/husregnskap/ – det som merges til `main` er live etter 1–2 minutter.

## Personvern – viktig
- Repoet er **offentlig**. Ingen regnskapsdata, beløp, kontonavn, personnavn eller e-postadresser skal inn i kode, commits, tester eller eksempler.
- `data/` (lokal 1Money-historikk, `startdata.js`) er i `.gitignore` og finnes bare på brukerens PC. Personnavn til importen ligger der (`window.START_PERSONS`).
- Brukerdataene ligger i nettleseren (IndexedDB) og synkroniseres til brukerens egen OneDrive (app-mappe). Det fins ingen server.

## Filer
- `index.html` – skall: sidemeny/bunnmeny, `#main`, modal, toast. Laster `config.js`, `onedrive.js`, `app.js`.
- `app.js` – hele appen (vanilla JS, ingen biblioteker, ingen byggesteg).
- `app.css` – stil med CSS-variabler, mørk modus via `prefers-color-scheme`, mobilvisning i `@media (max-width: 700px)` nederst.
- `onedrive.js` – innlogging (OAuth2 auth code + PKCE direkte mot Microsoft) og synk via Microsoft Graph til `special/approot:/husregnskap.json.gz` (gzip). Treveis sammenslåing per id (`OD.merge`) med `syncBase` i IndexedDB.
- `config.js` – `clientId` for appregistreringen i Microsoft Entra (SPA, redirect-URI = Pages-adressen).
- `sw.js`, `manifest.webmanifest`, `icon*` – installerbar app (PWA), nettverk først med cache som reserve. Øk `CACHE`-versjonen i `sw.js` ved endring av fillisten.

## Datamodell (`db`)
- `accounts {id, name, type, opening, archived, order, note}` – typer i `ACC_TYPES` (eiendel/gjeld).
- `categories {id, name, kind 'E'|'I', parent, archived, alloc}` – to nivåer (hoved/under).
- `persons {id, name, color}`.
- `tx {id, no, date 'YYYY-MM-DD', type 'E'|'I'|'T', acc, to, amount, text, lines:[{cat, amt, alloc}], rec, rec2}` – `no` = bilagsnummer, `T` = overføring (ingen linjer).
- Fordeling på person per linje: `alloc = {m: 'p'|'k', w: {personId: vekt}}`, `null` = felles/ufordelt.
- `budget[år][catId] = [12 månedsbeløp]`, `seq {id, no}`, `settings`, `modified`.
- Nye id-er lages med `nid(prefiks)` (tidsstempel + tilfeldig, unikt på tvers av enheter).

## Mønstre i `app.js`
- Endring av data: muter `db`, kall `commit('melding')` → lagrer i IndexedDB og planlegger OneDrive-synk.
- `ix()` gir indekser/oppslag (cache; nullstilles av `invalidate()`).
- Visninger er funksjoner som returnerer HTML-strenger: `vOversikt`, `vForinger`, `vKontoer`/`vLedger`, `vRapporter`, `vBudsjett`, `vOppsett`. `render()` tegner alt, `rerenderKeep()` beholder scroll.
- Hendelser via delegering: `data-act="navn"` → `ACT.navn(el, e)`; `data-f` = filter i Føringer; `data-ui` = sti i `ui`; flervalg-filtre `data-ms`.
- Escape all brukertekst med `esc()` i HTML-strenger. Beløp formateres med `kr()`/`kr0()`, datoer med `fdate()`.

## Testing
Ingen testrammeverk. Test i nettleser (lokalt: serv mappen over http på localhost; OneDrive-innlogging virker bare på Pages-adressen). Sjekk både PC-bredde og mobil (375 px). Uten lokale data starter appen tom – lag testdata i nettleserkonsollen, aldri i repoet.
