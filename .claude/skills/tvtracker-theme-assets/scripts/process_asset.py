#!/usr/bin/env python3
"""
process_asset.py — post-produzione degli asset grafici dei temi TVTRACKER.

Prende un'immagine generata (foto Unsplash/Pexels, texture Poly Haven, Bing/Gemini, render procedurale...)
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
      --manifest assets/themes/dexter/manifest.json --source "unsplash:<url>" \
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
    ap.add_argument("--source", default="", help="provenienza, es. unsplash:<url>, polyhaven:<nome>, procedurale:<script>")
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
        # "files": nomi relativi alla cartella del tema (lo controlla tests/run.js)
        entry = {"name": args.name, "role": args.role, "alpha": args.alpha, "source": args.source,
                 "prompt": prompt, "created": date.today().isoformat(),
                 "files": [Path(f["path"]).name for f in report["files"]],
                 "kb": round(sum(f["kb"] for f in report["files"]), 1)}
        manifest["assets"] = [a for a in manifest.get("assets", []) if a.get("name") != args.name] + [entry]
        manifest["assets"].sort(key=lambda a: a["name"])
        manifest["total_kb"] = round(sum(a.get("kb", 0) for a in manifest["assets"]), 1)
        args.manifest.parent.mkdir(parents=True, exist_ok=True)
        args.manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        report["manifest"] = args.manifest.as_posix()

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if report["warnings"] and any("oltre il budget" in w for w in report["warnings"]) else 0


if __name__ == "__main__":
    sys.exit(main())
