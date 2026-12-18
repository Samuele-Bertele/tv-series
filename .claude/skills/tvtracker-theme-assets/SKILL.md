---
name: tvtracker-theme-assets
description: Standard e pipeline per la grafica dei temi per serie di TVTRACKER (Dexter, Breaking Bad, Peaky Blinders...) - asset fotorealistici generati con AI, post-produzione, integrazione CSS, budget di peso, service worker e verifica visiva. Usala ogni volta che crei o modifichi un tema visivo o aggiungi immagini decorative al sito.
---

# TVTRACKER — asset grafici dei temi

Questa skill definisce COME si fa la grafica dei temi. Il prompt di lavoro dice COSA fare.
Le regole del repo (README.md, test in `tests/run.js`) hanno sempre la precedenza: se qualcosa
qui le contraddice, segui il repo e segnalalo.

## 1. Regola di base: quale tecnica per quale elemento

| Elemento | Tecnica | Perché |
|---|---|---|
| Oggetti fisici (coltelli, strumenti, sacchetti prove, vetrini, etichette di carta) | Immagine raster fotorealistica con alpha | CSS/SVG non rende materiali, riflessi, micro-dettagli |
| Liquidi e macchie (sangue, schizzi, colature, gocce) | Raster generato su bianco puro + `--alpha white` | Bordi semitrasparenti naturali, nessun alone |
| Luce, bagliori, neon, fumo chiaro | Raster generato su nero puro + `--alpha black`, oppure gradienti CSS | Se è solo una sfumatura di colore, basta il CSS |
| Texture di fondo (cemento, carta, metallo, grana pellicola) | Raster a tutto campo, piastrellabile se possibile | Pesa poco, alza molto la qualità percepita |
| Vignettature, scrim per leggibilità, gradienti | CSS | È il loro lavoro |
| Icone, bordi, linee, maschere, animazioni | CSS / SVG | Nitidi a ogni risoluzione |

Se ti trovi a disegnare un oggetto realistico con `clip-path`, decine di `box-shadow` o path SVG
fatti a mano: fermati, quello è un asset raster.

## 2. Struttura dei file

```
assets/themes/<theme-id>/          # pubblicato su GitHub Pages
  manifest.json                     # generato da scripts/process_asset.py
  <nome>@<larghezza>.webp           # es. drip-header@800.webp, drip-header@1600.webp
  <nome>@<larghezza>.avif           # opzionale
.asset-src/<theme-id>/              # sorgenti grezzi + prompt: NON committare (aggiungi a .gitignore)
  <nome>.png
  <nome>.prompt.txt
```

Nomi in kebab-case che descrivono il ruolo, non il contenuto generico (`card-splatter`, non `blood2`).

## 3. Da dove prendere gli asset (costo zero)

Il progetto non usa servizi a pagamento. In ordine di preferenza:

1. **Render procedurale**: liquidi, vetro, metallo, legno, cemento, sagome, ologrammi. Forma da
   campo di altezza + luce calcolata (assorbimento, speculare, riflesso di una finestra), sempre
   con la luce dall'alto a sinistra (`LIGHT`). Gli strumenti stanno in due moduli:
   - `scripts/render_dexter.py`: `shade_liquid`, `liquid_volume`, `env_studio`, rumore;
   - `scripts/render_kit.py`: `poly_mask` (antialias), `tube` (fili, corde, cavi), `shade_metal`
     e `rust_mix`, `shade_diffuse` (legno, carta, cemento), `sphere`, `glow`/`emit` (neon,
     ologrammi), `glass_vessel` (beute, boccali), `silhouette_layer` (skyline e rovine con
     luce di contorno), `over`.
   Ogni tema ha il suo `render_<tema>.py` (dexter, prison, rick, disincanto, twd, shield): si
   lancia dalla radice del repo e scrive in `.asset-src/<tema>/`. Per un tema nuovo parti da
   quello più simile.
2. **Texture CC0** da Poly Haven o ambientCG (metallo, cemento, carta, tessuto).
3. **Foto gratuite** da Unsplash o Pexels per oggetti complessi (attrezzi, scatole, oggetti di scena
   generici), meglio se su sfondo semplice: si scontornano con `--alpha rembg`.
4. **Generatori gratuiti** (Bing Image Creator, Gemini app) con i prompt qui sotto. Bing: solo uso
   personale. Per i liquidi scrivi "dark red paint" e non "blood": i filtri bloccano spesso la
   seconda parola, il risultato visivo è lo stesso.

Le immagini scaricate dall'utente arrivano in `.asset-src/<theme-id>/` (non committata), con un
file `<nome>.source.txt` che dice da dove vengono (URL e licenza).
Mai disegni in CSS/SVG al posto di un oggetto realistico, mai placeholder spacciati per definitivi.

Per ogni asset scegli la versione migliore e scrivi in una riga perché.

Template di prompt (in inglese, i generatori rendono meglio):

```
[soggetto preciso], [materiale e stato: wet, glossy, worn, brushed steel...],
[composizione: isolated, centered, top-down / 3/4 view, full object in frame, generous margin],
[luce: single hard key light from upper left, cool rim light, low-key],
[sfondo: on a pure flat white background #FFFFFF | pure black background #000000 | seamless texture],
photorealistic, macro product photography, 85mm, shallow depth of field, high detail,
no text, no letters, no logos, no watermark, no people, no faces, no hands
```

Regole sullo sfondo, decise dalla modalità alpha che userai in post-produzione:
- sangue, inchiostro, macchie scure → **bianco puro**, niente ombra portata (`--alpha white`)
- luci, scintille, bagliori → **nero puro** (`--alpha black`)
- oggetti solidi → sfondo neutro uniforme e contrastato con l'oggetto (`--alpha rembg`)
- texture di fondo → nessuno sfondo, inquadratura a tutto campo (`--alpha none`)

Coerenza di scena (vale per tutti gli asset di un tema): stessa direzione della luce, stessa
temperatura colore, stessa "lente" (prospettiva e profondità di campo simili). Annota queste
scelte in cima alla lista asset e ripetile in ogni prompt.

Vedi `references/dexter-asset-brief.md` come esempio di brief completo.

## 4. Post-produzione

```bash
python .claude/skills/tvtracker-theme-assets/scripts/process_asset.py \
  .asset-src/dexter/drip-header.png --out assets/themes/dexter --name drip-header \
  --alpha white --widths 800 1600 --max-kb 90 \
  --manifest assets/themes/dexter/manifest.json --source "unsplash:<url-della-foto>" \
  --role header-drip --prompt-file .asset-src/dexter/drip-header.prompt.txt
```

Per i render procedurali (già con trasparenza): `--alpha keep`, e `--no-trim` per le strisce che si
ripetono in orizzontale (il ritaglio romperebbe la ripetizione).
Nel manifest `files` sono nomi relativi alla cartella del tema (lo controlla `tests/run.js`).
Lo script non ingrandisce mai: se il sorgente è più stretto della larghezza 2x, il file "@2x" resta
alla larghezza del sorgente.

Exit code 1 = file oltre il budget → rigenera con una composizione più semplice o riduci le larghezze.
Dipendenze: `pip install pillow numpy` (+ `"rembg[cpu]"` solo per `--alpha rembg`).

Budget di peso (alla larghezza maggiore):

| Tipo | Max |
|---|---|
| Texture di fondo a tutto schermo | 150 KB |
| Oggetto hero (es. coltello) | 80 KB |
| Colature, schizzi, decorazioni | 90 KB |
| Piccoli dettagli (etichette, gocce) | 30 KB |
| **Totale per tema, caricato al primo render** | **≤ 400 KB** |

Controlla sempre il risultato su sfondo scuro (aloni chiari ai bordi = alpha sbagliata).

## 5. Integrazione nel sito

- **Caricamento solo quando serve.** Il browser scarica un `background-image` solo se il selettore
  corrisponde: lega ogni asset al selettore del tema (es. `[data-theme="dexter"]`) e i temi non attivi
  non pesano nulla. Niente `<img>` decorativi nell'HTML.
- **Icone sotto i ~40px** restano SVG: un oggetto fotografico rimpicciolito diventa una macchia.
- **Densità.** Usa `image-set()` per 1x/2x e, se hai l'AVIF, per il formato:
  `image-set(url("…@800.avif") type("image/avif") 1x, url("…@800.webp") type("image/webp") 1x, …)`
  con un `background-image` WebP semplice prima, come fallback.
- **Percorsi relativi.** Il sito è servito da una sottocartella (`/tv-series/`): niente percorsi che
  iniziano con `/`. Nel CSS gli URL sono relativi al file CSS.
- **Livelli decorativi.** Pseudo-elementi o contenitori dedicati con `pointer-events: none`,
  `aria-hidden="true"` se sono elementi DOM, z-index da token. Non devono mai coprire controlli,
  testo o menu (i menu flottanti restano montati su `<body>` tramite `openFloatingMenu`).
- **Integrazione nella scena.** Le colature partono da un bordo reale (header, card), gli schizzi
  stanno *dietro* il contenuto con opacità controllata, gli oggetti hanno un'ombra coerente con la luce
  dichiarata. Valuta `mix-blend-mode` (`multiply` per macchie su superfici chiare, `screen` per luci).
- **Colori.** Tutti i colori passano dai token CSS, nessun hex hardcoded (c'è un test che lo controlla).
- **Leggibilità.** Ogni testo sopra un'immagine ha uno scrim (gradiente da token) e contrasto
  ≥ 4.5:1 misurato sul punto peggiore dello sfondo, non a occhio.
- **Mobile.** Sotto i 600px togli o riduci gli oggetti hero, tieni texture e dettagli leggeri.
  Nessun overflow orizzontale.
- **Movimento.** Ogni animazione è disattivata o ridotta con `@media (prefers-reduced-motion: reduce)`.
  Niente `transition: all`.
- **Layout stabile.** Nessun asset deve spostare il layout al caricamento (CLS): dimensioni o
  `aspect-ratio` fissati.
- **Service worker.** Non mettere in precache gli asset di tutti i temi. Usa una cache runtime
  dedicata per `assets/themes/` (cache-first con limite di voci, o stale-while-revalidate) e
  incrementa `VERSION` in `sw.js` con il commento di changelog.

## 6. Verifica visiva (obbligatoria, non opzionale)

Usa la skill `webapp-testing` (Playwright) o il browser disponibile. Avvia un server statico
(`python -m http.server`) e cattura, per il tema e per un tema neutro di confronto:

- 390×844 (mobile) e 1440×900 (desktop)
- home, scheda serie, un pannello/menu aperto
- PRIMA e DOPO le modifiche, con lo stesso stato dei dati

Guarda davvero gli screenshot e rispondi per iscritto, asset per asset:
1. Sembra una foto/oggetto vero o una clipart/emoji?
2. Bordi puliti, senza aloni o ritagli visibili?
3. Scala coerente con l'interfaccia e con gli altri oggetti?
4. Luce e ombre coerenti con la direzione dichiarata?
5. È integrato nella scena o "appoggiato sopra"?
6. Testo leggibile e controlli non coperti?
7. Su mobile è ancora pulito e leggero?

Qualsiasi "no" → correggi e ricattura. Massimo 3 giri per asset, poi segnala il problema invece di insistere.

## 7. Test da mantenere in `tests/run.js`

Aggiungi (o aggiorna) test statici che blocchino le regressioni:
- ogni file elencato nei `manifest.json` esiste, ed esiste ogni URL in `assets/themes/` citato nel CSS
- il peso totale per tema rispetta il budget
- nessun URL assoluto (`url("/`) verso gli asset
- i livelli decorativi dei temi hanno `pointer-events: none`
- esiste una regola `prefers-reduced-motion` per le animazioni dei temi

## 8. Proprietà intellettuale

Ispirazione all'atmosfera della serie, mai riproduzione: niente poster, fotogrammi, loghi, titoli
nel font ufficiale, volti o somiglianze degli attori, oggetti di scena riconoscibili come marchio della
serie. Solo asset generati da zero o con licenza verificata. La provenienza di ogni asset resta nel
`manifest.json` (campo `source` e `prompt`).
