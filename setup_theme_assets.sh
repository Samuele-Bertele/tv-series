#!/usr/bin/env bash
# setup_theme_assets.sh — installa nel repo tv-series la skill tvtracker-theme-assets,
# la configurazione di Claude Code (plugin + Higgsfield MCP) e fa commit + push.
# Uso: dalla cartella del repo ->  bash setup_theme_assets.sh
set -euo pipefail

[ -d .git ] || { echo "ERRORE: lancia lo script dalla cartella principale del repo tv-series"; exit 1; }
[ -f sw.js ] || { echo "ERRORE: non trovo sw.js, sei nel repo giusto?"; exit 1; }

D=.claude/skills/tvtracker-theme-assets
mkdir -p "$D/scripts" "$D/references"

cat > "$D/SKILL.md" <<'__SKILL_EOF__'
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

## 3. Generazione degli asset

Strumento preferito in Claude Code: **Higgsfield MCP** (`generate_image`, `estimate_image_cost`).
Se non è connesso: prepara i prompt e chiedi all'utente di generare le immagini a mano
(Higgsfield web, Midjourney, Firefly) mettendole in `.asset-src/<theme-id>/`. Non ripiegare su
disegni in CSS/SVG e non usare placeholder spacciandoli per definitivi.

Prima di generare:
1. Stima il costo di tutto il lotto e mostralo all'utente con il totale. Non superare il budget dichiarato nel prompt.
2. Per ogni asset genera 2–4 varianti, scegli la migliore e scrivi in una riga perché.
3. Salva il prompt usato in `.asset-src/<theme-id>/<nome>.prompt.txt`.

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
  --manifest assets/themes/dexter/manifest.json --source "higgsfield:<modello>" \
  --role header-drip --prompt-file .asset-src/dexter/drip-header.prompt.txt
```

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
__SKILL_EOF__

cat > "$D/references/dexter-asset-brief.md" <<'__BRIEF_EOF__'
# Brief di esempio — tema Dexter

Esempio di lista asset per il caso pilota. Claude Code deve verificarla contro il tema reale
(Fase A) e adattarla: aggiungere ciò che serve davvero, togliere ciò che non ha un posto nel layout.

## Direzione di scena (ripetere in ogni prompt)

- Luce: una sola luce principale dura dall'alto a sinistra, controluce freddo (ciano) a destra
- Temperatura: neri profondi, rossi saturi ma scuri (sangue ossidato, non rosso "pomodoro")
- Lente: fotografia macro/prodotto, 85–100mm, profondità di campo ridotta
- Mood: laboratorio forense notturno a Miami — pulito, clinico, ordinato, inquietante
- Mai: testo, loghi, volti, mani, riferimenti a poster o grafiche ufficiali della serie

## Lista asset

| # | Nome | Ruolo nel layout | Alpha | Larghezze | Budget |
|---|---|---|---|---|---|
| 1 | `bg-lab-texture` | fondo a tutto schermo | none | 1280, 2560 | 150 KB |
| 2 | `drip-header` | colature dal bordo inferiore dell'header | white | 800, 1600 | 90 KB |
| 3 | `splatter-card` | schizzo dietro alcune card, opacità bassa | white | 400, 800 | 40 KB |
| 4 | `drops-scatter` | gocce singole sparse | white | 300, 600 | 20 KB |
| 5 | `knife-hero` | oggetto hero, solo desktop | rembg | 400, 800 | 80 KB |
| 6 | `evidence-tag` | etichetta prove per badge/voti | rembg | 200, 400 | 30 KB |
| 7 | `blood-slide` | vetrino da laboratorio, dettaglio decorativo | rembg | 200, 400 | 30 KB |
| 8 | `red-glow` | alone di luce rossa ambientale | black | 800, 1600 | 40 KB |

## Prompt di partenza

1. **bg-lab-texture**
   `Seamless dark forensic lab surface, black brushed stainless steel with subtle scratches and faint dried stains, top-down flat lay, even low-key lighting with soft red ambient tint, photorealistic texture, high detail, no objects, no text, no logos`

2. **drip-header**
   `Thick dark oxidized blood dripping downward from a perfectly straight horizontal top edge, several long irregular drips of different lengths with rounded drops at the tips, glossy wet highlights from a single light upper left, isolated on a pure flat white background #FFFFFF, no shadow, photorealistic macro photography, high detail, no text, no logos`

3. **splatter-card**
   `Single realistic blood spatter on a pure flat white background #FFFFFF, impact pattern with satellite droplets and directional streaks, dark oxidized red, glossy wet center, top-down view, isolated, no shadow, photorealistic forensic photography, no text, no logos`

4. **drops-scatter**
   `Five small round blood drops of different sizes, slightly domed and glossy, scattered with generous spacing on a pure flat white background #FFFFFF, top-down macro photography, no shadow, photorealistic, no text`

5. **knife-hero**
   `Clean surgical-grade steel knife with a dark polymer handle, a thin line of dark blood along the edge of the blade, three-quarter view, full object in frame with generous margin, single hard key light from upper left, cool cyan rim light, isolated on a flat mid-grey background, photorealistic product photography, 100mm macro, high detail, no text, no logos, no hands`

6. **evidence-tag**
   `Blank forensic evidence tag made of off-white card stock with a red string through a reinforced hole, slightly creased, a small dark red smudge in one corner, three-quarter view, isolated on a flat mid-grey background, single light from upper left, photorealistic macro photography, no text, no letters, no logos`

7. **blood-slide**
   `Single glass microscope slide with one small drop of dark blood sealed under a cover slip, glass edges catching a cool rim light, three-quarter view, isolated on a flat dark grey background, photorealistic macro photography, high detail, no text, no labels, no logos`

8. **red-glow**
   `Soft diffuse red light bloom with gentle volumetric haze, centered, fading smoothly to black at the edges, on a pure black background #000000, no objects, no text`

## Integrazione prevista

- `bg-lab-texture` sul contenitore principale del tema, con vignettatura CSS da token
- `drip-header` agganciato al bordo inferiore dell'header (pseudo-elemento), altezza limitata su mobile
- `splatter-card` dietro 1 card su N (`:nth-child`), opacità 0.25–0.4, `mix-blend-mode` da valutare
- `knife-hero` solo ≥ 1024px, mai sopra testo o controlli
- `evidence-tag` come sfondo di un badge esistente solo se il testo resta leggibile, altrimenti decorazione accanto
- `red-glow` come livello ambientale dietro l'header, eventualmente con pulsazione lentissima (disattivata con reduced motion)
__BRIEF_EOF__

cat > "$D/scripts/process_asset.py" <<'__PY_EOF__'
#!/usr/bin/env python3
"""
process_asset.py — post-produzione degli asset grafici dei temi TVTRACKER.

Prende un'immagine generata (Higgsfield, Midjourney, Firefly, foto, render Blender...)
e produce file WebP (e opzionalmente AVIF) pronti per il web:

  1. estrae la trasparenza (alpha) se richiesto
  2. ritaglia i bordi trasparenti
  3. ridimensiona alle larghezze richieste (1x / 2x)
  4. comprime rispettando un budget in KB (abbassa la qualità a step)
  5. stampa un report JSON e, se richiesto, aggiorna il manifest del tema

Modalità alpha:
  none   -> nessuna trasparenza (sfondi, texture a tutto campo)
  white  -> "un-multiply" da sfondo bianco puro: ideale per sangue, inchiostro,
            macchie, fumo scuro generati su #FFFFFF (bordi semitrasparenti perfetti)
  black  -> "un-multiply" da sfondo nero puro: ideale per luci, bagliori, neon,
            scintille generati su #000000
  rembg  -> scontorno con rete neurale (pip install "rembg[cpu]"): oggetti solidi
            come coltelli, strumenti, sacchetti prove, etichette
  keep   -> mantiene l'alpha già presente nel file sorgente (PNG trasparente)

Esempi:
  python process_asset.py raw/blood-drip.png --out assets/themes/dexter \
      --name drip-header --alpha white --widths 800 1600 --max-kb 90

  python process_asset.py raw/knife.png --out assets/themes/dexter \
      --name knife --alpha rembg --widths 400 800 --max-kb 60 \
      --manifest assets/themes/dexter/manifest.json --source "higgsfield:<model>" \
      --prompt-file raw/knife.prompt.txt

Exit code: 0 = ok, 1 = almeno un file oltre il budget (rigenera più semplice o riduci le larghezze).

Dipendenze: Pillow (>=10, con WebP), numpy. Opzionali: rembg, supporto AVIF in Pillow.
"""
from __future__ import annotations

import argparse
import io
import json
import sys
from datetime import date
from pathlib import Path

try:
    import numpy as np
    from PIL import Image, features
except ImportError:  # pragma: no cover
    sys.exit("Servono Pillow e numpy: pip install pillow numpy")


# (qualità colore, qualità alpha): l'alpha con bordi morbidi pesa più del colore,
# quindi scende per prima
QUALITY_STEPS = [(86, 90), (84, 75), (80, 60), (76, 50), (72, 40), (66, 32), (58, 25)]


def unmultiply(img: Image.Image, bg: str) -> Image.Image:
    """Ricava alpha e colore assumendo che l'immagine sia composta su bianco o nero puro."""
    rgb = np.asarray(img.convert("RGB")).astype(np.float32) / 255.0
    if bg == "white":
        # c = a*f + (1-a)*1  ->  a = max(1 - c) ; f = (c - (1-a)) / a
        alpha = np.max(1.0 - rgb, axis=2)
        safe = np.maximum(alpha, 1e-4)[..., None]
        fg = (rgb - (1.0 - alpha)[..., None]) / safe
    else:
        # c = a*f  ->  a = max(c) ; f = c / a
        alpha = np.max(rgb, axis=2)
        safe = np.maximum(alpha, 1e-4)[..., None]
        fg = rgb / safe
    fg = np.clip(fg, 0.0, 1.0)
    # rumore quasi-zero dello sfondo -> trasparente pieno
    alpha = np.where(alpha < 0.02, 0.0, alpha)
    # colore costante dove è tutto trasparente: comprime molto meglio
    fg = np.where(alpha[..., None] == 0.0, 0.0, fg)
    out = np.dstack([fg, alpha[..., None]]) * 255.0
    return Image.fromarray(out.round().astype(np.uint8), "RGBA")


def remove_bg_rembg(img: Image.Image) -> Image.Image:
    try:
        from rembg import remove  # type: ignore
    except ImportError:
        sys.exit('Modalità rembg: installa con  pip install "rembg[cpu]"  (oppure usa --alpha white/black)')
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "PNG")
    return Image.open(io.BytesIO(remove(buf.getvalue()))).convert("RGBA")


def trim_transparent(img: Image.Image, pad: int) -> Image.Image:
    if img.mode != "RGBA":
        return img
    bbox = img.getchannel("A").point(lambda v: 255 if v > 3 else 0).getbbox()
    if not bbox:
        return img
    l, t, r, b = bbox
    l, t = max(0, l - pad), max(0, t - pad)
    r, b = min(img.width, r + pad), min(img.height, b + pad)
    return img.crop((l, t, r, b))


def encode(img: Image.Image, fmt: str, quality: int, alpha_q: int) -> bytes:
    buf = io.BytesIO()
    if fmt == "webp":
        img.save(buf, "WEBP", quality=quality, method=6, alpha_quality=alpha_q if img.mode == "RGBA" else 100)
    else:
        img.save(buf, "AVIF", quality=quality, speed=4)
    return buf.getvalue()


def encode_within_budget(img: Image.Image, fmt: str, max_kb: float | None):
    data, q = b"", QUALITY_STEPS[0][0]
    for q, aq in QUALITY_STEPS:
        data = encode(img, fmt, q, aq)
        if max_kb is None or len(data) / 1024 <= max_kb:
            return data, q, True
    return data, q, False


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("src", type=Path)
    ap.add_argument("--out", type=Path, required=True, help="cartella di destinazione, es. assets/themes/dexter")
    ap.add_argument("--name", required=True, help="nome base kebab-case, es. drip-header")
    ap.add_argument("--alpha", choices=["none", "white", "black", "rembg", "keep"], default="none")
    ap.add_argument("--widths", type=int, nargs="+", default=[800, 1600], help="larghezze in px (1x 2x)")
    ap.add_argument("--max-kb", type=float, default=None, help="budget per file alla larghezza maggiore")
    ap.add_argument("--avif", action="store_true", help="genera anche AVIF (se supportato da Pillow)")
    ap.add_argument("--no-trim", action="store_true", help="non ritagliare i bordi trasparenti")
    ap.add_argument("--pad", type=int, default=4, help="margine (px) lasciato dopo il ritaglio")
    ap.add_argument("--manifest", type=Path, help="manifest.json del tema da aggiornare")
    ap.add_argument("--source", default="", help="provenienza, es. higgsfield:<modello> o blender")
    ap.add_argument("--prompt-file", type=Path, help="file di testo con il prompt usato")
    ap.add_argument("--role", default="", help="ruolo nel layout, es. header-drip, card-splatter, hero-object")
    args = ap.parse_args()

    if not args.src.is_file():
        sys.exit(f"File non trovato: {args.src}")
    if args.avif and not features.check("avif"):
        print("! AVIF non supportato da questa build di Pillow: genero solo WebP", file=sys.stderr)
        args.avif = False

    img = Image.open(args.src)
    img.load()
    if args.alpha == "white":
        img = unmultiply(img, "white")
    elif args.alpha == "black":
        img = unmultiply(img, "black")
    elif args.alpha == "rembg":
        img = remove_bg_rembg(img)
    elif args.alpha == "keep":
        img = img.convert("RGBA")
    else:
        img = img.convert("RGB")

    if img.mode == "RGBA" and not args.no_trim:
        img = trim_transparent(img, args.pad)

    args.out.mkdir(parents=True, exist_ok=True)
    widths = sorted(set(args.widths))
    largest = widths[-1]
    report = {"name": args.name, "src": str(args.src), "alpha": args.alpha,
              "source_size": [img.width, img.height], "files": [], "warnings": []}

    if img.width < largest:
        report["warnings"].append(
            f"sorgente larga {img.width}px < {largest}px richiesti: niente upscaling, uso {img.width}px")

    for w in widths:
        tw = min(w, img.width)
        th = round(img.height * tw / img.width)
        resized = img if tw == img.width else img.resize((tw, th), Image.LANCZOS)
        budget = args.max_kb if w == largest else (args.max_kb * (w / largest) ** 1.6 if args.max_kb else None)
        for fmt in (["webp", "avif"] if args.avif else ["webp"]):
            data, q, ok = encode_within_budget(resized, fmt, budget)
            suffix = "" if w == widths[0] and len(widths) == 1 else f"@{w}"
            path = args.out / f"{args.name}{suffix}.{fmt}"
            path.write_bytes(data)
            kb = round(len(data) / 1024, 1)
            report["files"].append({"path": path.as_posix(), "format": fmt, "width": tw, "height": th,
                                    "kb": kb, "quality": q, "within_budget": ok})
            if not ok:
                report["warnings"].append(f"{path.name}: {kb} KB oltre il budget ({round(budget, 1)} KB) anche a q={q}")

    if args.manifest:
        manifest = {"theme": args.out.name, "assets": []}
        if args.manifest.is_file():
            manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
        prompt = args.prompt_file.read_text(encoding="utf-8").strip() if args.prompt_file else ""
        entry = {"name": args.name, "role": args.role, "alpha": args.alpha, "source": args.source,
                 "prompt": prompt, "created": date.today().isoformat(),
                 "files": [{k: f[k] for k in ("path", "format", "width", "height", "kb")} for f in report["files"]]}
        manifest["assets"] = [a for a in manifest.get("assets", []) if a.get("name") != args.name] + [entry]
        manifest["total_kb"] = round(sum(f["kb"] for a in manifest["assets"] for f in a["files"]), 1)
        args.manifest.parent.mkdir(parents=True, exist_ok=True)
        args.manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        report["manifest"] = args.manifest.as_posix()

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if report["warnings"] and any("oltre il budget" in w for w in report["warnings"]) else 0


if __name__ == "__main__":
    sys.exit(main())
__PY_EOF__

cat > "$D/requirements.txt" <<'__REQ_EOF__'
pillow>=10
numpy
playwright
rembg[cpu]
__REQ_EOF__

# Plugin consigliati: Claude Code propone di installarli quando apri il progetto
if [ -f .claude/settings.json ]; then
  echo "ATTENZIONE: .claude/settings.json esiste già, non lo sovrascrivo."
  echo "Aggiungi a mano le chiavi extraKnownMarketplaces/enabledPlugins indicate nelle istruzioni."
else
cat > .claude/settings.json <<'__SET_EOF__'
{
  "extraKnownMarketplaces": {
    "anthropic-agent-skills": {
      "source": { "source": "github", "repo": "anthropics/skills" }
    }
  },
  "enabledPlugins": {
    "frontend-design@claude-plugins-official": true,
    "example-skills@anthropic-agent-skills": true
  }
}
__SET_EOF__
fi

# Higgsfield MCP a livello di progetto (Claude Code chiede conferma e login al primo uso)
if [ -f .mcp.json ]; then
  echo "ATTENZIONE: .mcp.json esiste già, non lo sovrascrivo. Aggiungi il server higgsfield a mano."
else
cat > .mcp.json <<'__MCP_EOF__'
{
  "mcpServers": {
    "higgsfield": {
      "type": "http",
      "url": "https://mcp.higgsfield.ai/mcp"
    }
  }
}
__MCP_EOF__
fi

touch .gitignore
grep -qxF ".asset-src/" .gitignore || printf '\n# sorgenti grezzi degli asset dei temi (non pubblicare)\n.asset-src/\n' >> .gitignore
grep -qxF "__pycache__/" .gitignore || printf '__pycache__/\n' >> .gitignore

git add "$D" .claude/settings.json .mcp.json .gitignore
if git diff --cached --quiet; then
  echo "Niente da committare: tutto già presente."
else
  git commit -m "Aggiunge skill tvtracker-theme-assets e configurazione Claude Code

- .claude/skills/tvtracker-theme-assets: standard e pipeline per gli asset dei temi
- .claude/settings.json: plugin frontend-design e webapp-testing
- .mcp.json: server Higgsfield per la generazione immagini
- .gitignore: esclude .asset-src/

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01SLnSpcodk5VyNwK7yUrhZ1"
  git push
fi

echo
echo "Fatto. Ora installa le dipendenze Python:"
echo "  pip install -r $D/requirements.txt && python -m playwright install chromium"
