#!/usr/bin/env python3
"""
render_prison.py — asset del tema Prison Break (Fox River), renderizzati in modo procedurale.

Scena: luce fredda da neon, principale dall'alto a sinistra, ambiente scuro.
  concrete  muro di cemento gettato: fori dei tiranti, riprese di getto, porosità (sfondo)
  barbed    filo spinato a due trefoli ritorti con i nodi a quattro punte (bordo della barra)
  fence     rete metallica a maglia romboidale, intrecciata (fondo della pagina)
  crane     gru di origami in carta bianca, pieghe a facce piane (oggetto nella barra)

Uso:  python render_prison.py --out .asset-src/prison [--only concrete crane]
Poi ogni PNG passa da process_asset.py (--alpha none per concrete, keep per gli altri).
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from render_kit import (F, LIGHT, fbm, grid, normals, poly_mask, rng, rust_mix, save_rgba, seg_dist,
                        shade_diffuse, shade_metal, smoothstep, tube, value_noise)


def render_concrete(out: Path, W=1920, H=1080, seed=2288):
    S = 2
    h, w = H // S, W // S
    y, x = grid(h, w)
    r = rng(seed)
    base = fbm(h, w, 160, seed, 5) * 0.6 + fbm(h, w, 12, seed + 1, 3) * 0.4
    hgt = (base - 0.5) * 0.8
    # porosità: piccoli crateri
    pits = np.zeros((h, w), F)
    for _ in range(900):
        cx, cy, rad = r.uniform(0, w), r.uniform(0, h), r.uniform(0.6, 2.6)
        x0, x1 = int(max(cx - 6, 0)), int(min(cx + 6, w))
        y0, y1 = int(max(cy - 6, 0)), int(min(cy + 6, h))
        if x1 <= x0 or y1 <= y0:
            continue
        d = np.hypot(x[y0:y1, x0:x1] - cx, y[y0:y1, x0:x1] - cy)
        pits[y0:y1, x0:x1] = np.minimum(pits[y0:y1, x0:x1], -np.clip(1 - d / rad, 0, 1))
    hgt += pits * 1.2
    # riprese di getto orizzontali e fori dei tiranti in griglia (il muro di un carcere)
    lift = 135
    for yy in range(lift, h, lift):
        hgt -= np.exp(-((y - yy - (value_noise(1, w, 90, seed + yy)[0] - 0.5) * 3) / 1.3) ** 2)[..., :] * 0.9
    holes = np.zeros((h, w), F)
    for yy in range(lift // 2, h, lift):
        for xx in range(60 + (yy // lift % 2) * 90, w, 180):
            d = np.hypot(x - xx, y - yy)
            holes = np.minimum(holes, -smoothstep(9.5, 5.5, d) * (1 - 0.3 * smoothstep(5.5, 0, d)))
    hgt += holes * 2.2
    rgb, _ = shade_diffuse(cv2.GaussianBlur(hgt, (0, 0), 0.7) * 6.0,
                           np.array([0.36, 0.37, 0.37], F), strength=1.0, ambient=0.45)
    stain = fbm(h, w, 220, seed + 7, 3)
    rgb *= (0.75 + 0.5 * stain)[..., None]
    # colature d'acqua scure sotto i fori
    streak = cv2.GaussianBlur(np.clip(-holes, 0, 1), (0, 0), sigmaX=2, sigmaY=40)
    rgb *= (1 - 0.35 * smoothstep(0.0, 0.25, streak))[..., None]
    # neon freddo in alto a sinistra, stanza che si spegne verso il basso a destra
    fall = 0.55 + 0.6 * smoothstep(h * 1.2, 0, y) * smoothstep(w * 1.4, 0, x)
    rgb *= fall[..., None] * np.array([0.92, 0.98, 1.0], F)
    rgb = cv2.resize(rgb, (W, H), interpolation=cv2.INTER_CUBIC)
    save_rgba(rgb * 0.62, np.ones((H, W), F), out / "concrete.png")


def render_barbed(out: Path, W=1280, H=96, seed=31):
    """due trefoli ritorti (elica) con un nodo di quattro punte ogni 160 px; si ripete in orizzontale"""
    y, x = grid(H, W)
    cy, A, P, r = H * 0.5, 2.4, 26.0, 2.3
    hs = []
    for ph in (0.0, np.pi):
        ang = 2 * np.pi * x / P + ph
        yc = cy + A * np.sin(ang)
        z = A * np.cos(ang)                                        # davanti/dietro nella torsione
        d = np.abs(y - yc)
        hs.append(np.where(d < r, np.sqrt(np.clip(1 - (d / r) ** 2, 0, 1)) * r + z, -1e3))
    # punte: segmenti che girano attorno al trefolo
    rr = rng(seed)
    for k in range(int(W // 160)):
        kx = k * 160 + 80
        for (dx, dy, z) in ((-17, -19, 3), (18, -16, -2), (-16, 18, -3), (19, 19, 2)):
            jx, jy = dx + rr.normal(0, 1.5), dy + rr.normal(0, 1.5)
            d, t = seg_dist(x, y, kx - jx * 0.15, cy, kx + jx, cy + jy)
            hb = np.where(d < 1.9, np.sqrt(np.clip(1 - (d / 1.9) ** 2, 0, 1)) * 1.9 + z * (1 - t) + 2, -1e3)
            hs.append(hb)
        # il nodo avvolto
        d = np.hypot((x - kx) / 1.6, y - cy)
        hs.append(np.where(d < 4.8, np.sqrt(np.clip(1 - (d / 4.8) ** 2, 0, 1)) * 4.8 + 3.5, -1e3))
    hgt = np.max(np.stack(hs), axis=0)
    alpha = smoothstep(-200, -50, hgt) * 0 + (hgt > -100).astype(F)
    alpha = cv2.GaussianBlur(alpha, (0, 0), 0.6)
    hfield = np.where(hgt > -100, hgt, -2).astype(F)
    rgb, _ = shade_metal(cv2.GaussianBlur(hfield, (0, 0), 0.6), base=(0.66, 0.69, 0.71), strength=1.4,
                         rough=0.25, spec_pow=60)
    rust = smoothstep(0.55, 0.75, fbm(H, W, 20, seed + 4, 3, tile=True))
    rgb = rust_mix(rgb, rust * 0.45, seed + 5)
    # ombra di contatto in basso (la barra è dietro)
    save_rgba(rgb, alpha, out / "barbed.png")


def render_fence(out: Path, W=1280, H=420, seed=41):
    """rete a maglia romboidale: fili diagonali intrecciati sopra/sotto, tubo in alto"""
    y, x = grid(H, W)
    s = 40.0
    r = 2.1
    u = (x + y) / np.sqrt(2)
    v = (x - y) / np.sqrt(2)
    sp = s / np.sqrt(2)
    du = np.abs(((u + sp / 2) % sp) - sp / 2)
    dv = np.abs(((v + sp / 2) % sp) - sp / 2)
    # intreccio: alterna chi sta sopra a ogni incrocio
    iu = np.floor((u + sp / 2) / sp)
    iv = np.floor((v + sp / 2) / sp)
    over = ((iu + iv) % 2 == 0)
    zu = np.where(over, 1.2, -1.2)
    hu = np.where(du < r, np.sqrt(np.clip(1 - (du / r) ** 2, 0, 1)) * r + zu, -1e3)
    hv = np.where(dv < r, np.sqrt(np.clip(1 - (dv / r) ** 2, 0, 1)) * r - zu, -1e3)
    # tubo orizzontale di sostegno
    rail_y, rr = 26.0, 7.5
    hr = np.where(np.abs(y - rail_y) < rr, np.sqrt(np.clip(1 - ((y - rail_y) / rr) ** 2, 0, 1)) * rr + 4, -1e3)
    hgt = np.maximum(np.maximum(hu, hv), hr)
    alpha = cv2.GaussianBlur((hgt > -100).astype(F), (0, 0), 0.55)
    hf = np.where(hgt > -100, hgt, -2).astype(F)
    rgb, _ = shade_metal(cv2.GaussianBlur(hf, (0, 0), 0.5), base=(0.58, 0.61, 0.63), strength=1.3,
                         rough=0.35, spec_pow=50)
    rust = smoothstep(0.6, 0.8, fbm(H, W, 32, seed, 3, tile=True)) * smoothstep(0, H, y)
    rgb = rust_mix(rgb, rust * 0.8, seed + 1)
    # più buia lontano dal neon (in basso)
    rgb *= (0.55 + 0.45 * smoothstep(H, 0, y))[..., None]
    save_rgba(rgb, alpha, out / "fence.png")


def render_crane(out: Path, W=560, H=420, seed=51):
    """gru di origami: ogni faccia piana ha la sua normale; carta bianca con fibre"""
    # (punti, normale) — facce disegnate da dietro in avanti
    facets = [
        ([(276, 234), (352, 70), (350, 252)], (0.35, -0.2, 0.92)),      # ala posteriore, lato in ombra
        ([(276, 234), (352, 70), (300, 226)], (-0.15, -0.5, 0.85)),     # ala posteriore, lato in luce
        ([(214, 262), (96, 112), (226, 246)], (-0.45, -0.45, 0.77)),    # collo, lato in luce
        ([(214, 262), (96, 112), (204, 272)], (0.25, 0.3, 0.92)),       # collo, lato in ombra
        ([(96, 112), (58, 146), (104, 122)], (-0.55, 0.1, 0.83)),       # testa
        ([(350, 258), (486, 118), (362, 270)], (0.3, -0.35, 0.89)),     # coda
        ([(350, 258), (486, 118), (340, 248)], (-0.2, -0.55, 0.81)),    # coda, lato in luce
        ([(204, 272), (292, 226), (300, 300)], (-0.4, -0.25, 0.88)),    # corpo, davanti
        ([(292, 226), (366, 268), (300, 300)], (0.35, -0.1, 0.93)),     # corpo, dietro
        ([(204, 272), (300, 300), (290, 316)], (0.05, 0.6, 0.8)),       # pancia
        ([(300, 300), (366, 268), (290, 316)], (0.4, 0.45, 0.8)),
        ([(258, 244), (226, 48), (300, 232)], (-0.5, -0.35, 0.79)),     # ala anteriore, lato in luce
        ([(258, 244), (226, 48), (212, 252)], (0.2, -0.15, 0.97)),      # ala anteriore, piega
    ]
    y, x = grid(H, W)
    fib = cv2.GaussianBlur(rng(seed).random((H, W)).astype(F), (0, 0), sigmaX=3, sigmaY=0.6)
    grain = fbm(H, W, 6, seed + 1, 3)
    rgb = np.zeros((H, W, 3), F)
    a = np.zeros((H, W), F)
    paper = np.array([0.93, 0.92, 0.88], F)
    for pts, nrm in facets:
        m = poly_mask(H, W, pts)
        n = np.asarray(nrm, F)
        n /= np.linalg.norm(n)
        ndl = max(float(n @ LIGHT), 0.0)
        shade = 0.38 + 0.72 * ndl
        col = paper * shade * (0.96 + 0.05 * (grain - 0.5) + 0.04 * (fib - 0.5))[..., None]
        # leggero scurimento sulle pieghe (bordi della faccia)
        inner = cv2.distanceTransform((m > 0.5).astype(np.uint8), cv2.DIST_L2, 3).astype(F)
        col *= (0.9 + 0.1 * smoothstep(0, 4, inner))[..., None]
        rgb = rgb * (1 - m[..., None]) + col * m[..., None]
        a = np.maximum(a, m)
    save_rgba(rgb, a, out / "crane.png")


RENDERERS = {"concrete": render_concrete, "barbed": render_barbed, "fence": render_fence, "crane": render_crane}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--only", nargs="*", choices=sorted(RENDERERS))
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    for name in a.only or RENDERERS:
        print(f"render {name}")
        RENDERERS[name](a.out)


if __name__ == "__main__":
    main()
