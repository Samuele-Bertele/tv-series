#!/usr/bin/env python3
"""
render_disincanto.py — asset del tema Disincanto (il regno di Dreamland), procedurali.

Scena: notte, luna in alto a destra che fa da luce di contorno, candele calde alle finestre.
Gli oggetti in primo piano restano illuminati dall'alto a sinistra come negli altri temi.
  castle     colline a strati con un castello turrito, finestre accese, luna e foschia (fondo pagina)
  bunting    festone di stendardi di stoffa su una corda, ripetuto in orizzontale (barra)
  tankard    boccale di peltro con la schiuma che trabocca (oggetto nella barra)
  parchment  pergamena per i nastri dei nomi delle categorie

Uso:  python render_disincanto.py --out .asset-src/disincanto [--only castle]
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from render_kit import (F, HALF, LIGHT, fbm, glow, grid, normals, over, poly_mask, rng, save_rgba,
                        shade_diffuse, shade_metal, silhouette_layer, smoothstep, sphere, value_noise)


def ridge(w, base, amp, cell, seed):
    return base + (fbm(1, w, cell, seed, 4)[0] - 0.5) * 2 * amp


def render_castle(out: Path, W=1920, H=640, seed=73021):
    y, x = grid(H, W)
    rgb = np.zeros((H, W, 3), F)
    a = np.zeros((H, W), F)
    # luna con crateri e alone
    mx, my, mr = W * 0.8, 150.0, 66.0
    n, m_in, _ = sphere(H, W, mx, my, mr)
    crat = smoothstep(0.55, 0.75, fbm(H, W, 12, seed, 3))
    moon = np.array([0.95, 0.92, 0.82], F) * (0.75 + 0.25 * n[..., 2] - 0.18 * crat)[..., None]
    halo = glow(m_in, 40, 1.0) * (1 - m_in)
    rgb, a = over(rgb, a, np.broadcast_to(np.array([0.75, 0.7, 0.85], F), (H, W, 3)), np.clip(halo * 0.5, 0, 1))
    rgb, a = over(rgb, a, moon, m_in)
    # colline lontane
    r1 = ridge(W, 330, 60, 260, seed + 1)
    far = smoothstep(r1[None, :] - 1, r1[None, :] + 1, y)
    rgb, a = over(rgb, a, silhouette_layer(far, (0.16, 0.11, 0.24), (0.5, 0.45, 0.65), rim_from=(1, -1), rim_w=2,
                                           rim_gain=0.35), far * 0.95)
    # foschia tra le colline
    fog = smoothstep(r1[None, :] - 20, r1[None, :] + 140, y) * 0.35
    rgb, a = over(rgb, a, np.broadcast_to(np.array([0.30, 0.22, 0.40], F), (H, W, 3)), fog)
    # collina del castello e castello
    r2 = ridge(W, 470, 30, 300, seed + 2)
    hill_top = 400.0
    peak = np.exp(-((x - 860) / 260) ** 2)
    r2 = r2 - peak[0] * (r2 - hill_top) * 0 + 0
    hill_line = r2[None, :] - peak * 70
    hill = smoothstep(hill_line - 1, hill_line + 1, y)
    parts = []
    base_y = float(hill_line[0, 860]) + 8
    def box(x0, x1, top):
        return [(x0, base_y), (x0, top), (x1, top), (x1, base_y)]
    # mura con merli
    wall = [(700, base_y), (700, base_y - 70)]
    for k in range(700, 1020, 20):
        wall += [(k, base_y - 70), (k, base_y - 82), (k + 10, base_y - 82), (k + 10, base_y - 70)]
    wall += [(1020, base_y - 70), (1020, base_y)]
    parts.append(wall)
    towers = [(690, 36, 150), (760, 30, 190), (840, 46, 260), (930, 34, 210), (1010, 40, 160)]
    for tx, tw, th in towers:
        parts.append(box(tx - tw / 2, tx + tw / 2, base_y - th))
        parts.append([(tx - tw / 2 - 6, base_y - th), (tx, base_y - th - tw * 1.5), (tx + tw / 2 + 6, base_y - th)])
        parts.append([(tx, base_y - th - tw * 1.5), (tx, base_y - th - tw * 1.5 - 22)])
    cast = np.zeros((H, W), F)
    for p in parts:
        if len(p) >= 3:
            cast = np.maximum(cast, poly_mask(H, W, p))
    # bandierine in cima alle torri
    for tx, tw, th in towers:
        ty = base_y - th - tw * 1.5 - 22
        cast = np.maximum(cast, poly_mask(H, W, [(tx, ty), (tx + 16, ty + 5), (tx, ty + 10)]))
        d = np.abs(x - tx)
        cast = np.maximum(cast, smoothstep(1.4, 0.6, d) * smoothstep(ty - 1, ty, y) * smoothstep(ty + 23, ty + 22, y))
    # il colle su cui poggia il castello
    mound = smoothstep(1.0, 0.96, ((x - 860) / 330) ** 2 + ((y - (base_y + 95)) / 110) ** 2)
    mid = np.maximum(np.maximum(hill, cast), mound)
    mid_rgb = silhouette_layer(mid, (0.07, 0.05, 0.11), (0.55, 0.5, 0.72), rim_from=(1, -1), rim_w=2.0, rim_gain=0.3)
    # finestre accese (calde) con alone
    r = rng(seed + 5)
    win = np.zeros((H, W), F)
    for tx, tw, th in towers:
        for k in range(int(th // 46)):
            wy = base_y - th + 24 + k * 46 + r.uniform(-3, 3)
            if r.random() < 0.7:
                win = np.maximum(win, poly_mask(H, W, [(tx - 4, wy + 10), (tx - 4, wy), (tx, wy - 5), (tx + 4, wy), (tx + 4, wy + 10)]))
    for k in range(9):
        wx = 715 + k * 34 + r.uniform(-4, 4)
        win = np.maximum(win, poly_mask(H, W, [(wx, base_y - 30), (wx, base_y - 42), (wx + 4, base_y - 46),
                                              (wx + 8, base_y - 42), (wx + 8, base_y - 30)]) * (r.random() < 0.6))
    candle = np.array([1.0, 0.68, 0.28], F)
    mid_rgb = mid_rgb * (1 - win[..., None]) + candle * win[..., None]
    rgb, a = over(rgb, a, mid_rgb, mid)
    wg = glow(win, 6, 1.6) * (1 - win)
    rgb, a = over(rgb, a, np.broadcast_to(candle, (H, W, 3)), np.clip(wg * 0.55, 0, 1))
    # colline vicine, quasi nere, con alberi
    r3 = ridge(W, 560, 26, 180, seed + 3)
    trees = (fbm(1, W, 9, seed + 4, 2)[0] > 0.62) * 18 * (fbm(1, W, 5, seed + 6, 2)[0])
    near_line = r3 - trees
    near = smoothstep(near_line[None, :] - 1, near_line[None, :] + 1, y)
    rgb, a = over(rgb, a, silhouette_layer(near, (0.035, 0.025, 0.06), (0.4, 0.36, 0.55), rim_from=(1, -1),
                                           rim_w=1.5, rim_gain=0.3), near)
    save_rgba(rgb, a, out / "castle.png")


def render_bunting(out: Path, W=1280, H=170, seed=21):
    y, x = grid(H, W)
    span = 320.0
    t = (x % span) / span
    rope_y = 16 + 34 * (1 - (2 * t - 1) ** 2)
    slope = 34 * (-4 * (2 * t - 1)) / span                        # derivata per inclinare gli stendardi
    d = np.abs(y - rope_y)
    rope_h = np.sqrt(np.clip(1 - (d / 3.2) ** 2, 0, 1)) * 3.2
    twist = 0.5 + 0.5 * np.sin((x + y * 0.8) * 0.9)
    rope_rgb, _ = shade_diffuse(rope_h * 3 + twist * 0.6, (0.42, 0.30, 0.18), ambient=0.4)
    rope_a = smoothstep(3.4, 2.6, d)
    colors = [(0.56, 0.11, 0.23), (0.18, 0.42, 0.31), (0.72, 0.56, 0.17), (0.29, 0.18, 0.43)]
    rgb = np.zeros((H, W, 3), F)
    a = np.zeros((H, W), F)
    fab_noise = fbm(H, W, 3, seed, 2, tile=True)
    k = 0
    px = 40.0
    while px < W:
        tt = (px % span) / span
        py = 16 + 34 * (1 - (2 * tt - 1) ** 2)
        ang = np.arctan(34 * (-4 * (2 * tt - 1)) / span)
        L, Wd = 92.0, 52.0
        ca, sa = np.cos(ang), np.sin(ang)
        def rot(dx, dy):
            return (px + dx * ca - dy * sa, py + dx * sa + dy * ca)
        sway = (k % 3 - 1) * 4
        pts = [rot(-Wd / 2, 0), rot(Wd / 2, 0), rot(sway, L)]
        m = poly_mask(H, W, pts)
        # pieghe verticali nella stoffa + trama
        u = (x - px) / Wd
        folds = np.sin(u * 9 + k) * 0.6 + np.sin(u * 23 + 2 * k) * 0.2
        hgt = (folds + (fab_noise - 0.5) * 0.3) * 2.0
        col = np.asarray(colors[k % len(colors)], F)
        f_rgb, _ = shade_diffuse(hgt, col, strength=1.0, ambient=0.45, gloss=0.08, spec_pow=20)
        # orlo più scuro
        inner = cv2.distanceTransform((m > 0.5).astype(np.uint8), cv2.DIST_L2, 3).astype(F)
        f_rgb *= (0.78 + 0.22 * smoothstep(0, 5, inner))[..., None]
        # stemma semplice: un rombo chiaro al centro
        cxm, cym = rot(sway * 0.3, L * 0.38)
        dm = np.abs(x - cxm) / 9 + np.abs(y - cym) / 12
        emb = smoothstep(1.05, 0.95, dm) * m
        f_rgb = f_rgb * (1 - emb[..., None] * 0.7) + (np.array([0.93, 0.85, 0.55], F) * 0.8) * emb[..., None] * 0.7
        rgb, a = over(rgb, a, f_rgb, m)
        px += 80.0
        k += 1
    rgb, a = over(rgb, a, rope_rgb, rope_a)
    save_rgba(rgb, a, out / "bunting.png")


def render_tankard(out: Path, W=330, H=360, seed=31):
    y, x = grid(H, W)
    cx, R = 145.0, 82.0
    top, bot = 92.0, 320.0
    body = poly_mask(H, W, [(cx - R, top), (cx + R, top), (cx + R + 6, bot), (cx - R - 6, bot)])
    nx = np.clip((x - cx) / (R + 6), -1, 1)
    hgt = np.sqrt(1 - nx ** 2) * 60
    for by in (top + 16, bot - 18, (top + bot) / 2):
        hgt += np.exp(-((y - by) / 3.2) ** 2) * 4.5                 # anelli in rilievo
    hammer = cv2.GaussianBlur(rng(seed).random((H, W)).astype(F), (0, 0), 2.5)
    hgt += (hammer - 0.5) * 9
    rgb, _ = shade_metal(hgt, base=(0.62, 0.63, 0.66), strength=1.0, rough=0.45, spec_pow=50)
    # manico a C
    d = np.abs(np.hypot((x - (cx + R)) / 1.0, (y - 205) / 1.55) - 52)
    handle = smoothstep(9, 7, d) * (x > cx + R - 4)
    hh = np.sqrt(np.clip(1 - (d / 9) ** 2, 0, 1)) * 9
    h_rgb, _ = shade_metal(hh * 3, base=(0.62, 0.63, 0.66), rough=0.4)
    out_rgb, out_a = over(np.zeros((H, W, 3), F), np.zeros((H, W), F), h_rgb, handle)
    out_rgb, out_a = over(out_rgb, out_a, rgb, body)
    # schiuma che trabocca, con due colate sul fianco
    foam_line = top - 18 - 14 * fbm(1, W, 18, seed + 2, 3)[0]
    foam = smoothstep(foam_line[None, :] - 1, foam_line[None, :] + 1, y) * smoothstep(top + 10, top + 8, y)
    foam *= smoothstep(cx - R - 12, cx - R - 4, x) * smoothstep(cx + R + 12, cx + R + 4, x)
    for dxp, ln in ((-48, 46), (30, 30)):
        dd = np.abs(x - (cx + dxp))
        foam = np.maximum(foam, smoothstep(9, 6, dd) * smoothstep(top + ln + 1, top + ln, y) * (y > top - 4))
        foam = np.maximum(foam, smoothstep(10, 8, np.hypot(x - (cx + dxp), y - (top + ln))))
    bub = fbm(H, W, 4, seed + 3, 2)
    fh = cv2.GaussianBlur(foam, (0, 0), 3) * 10 + (bub - 0.5) * 4
    f_rgb, _ = shade_diffuse(fh, (0.97, 0.93, 0.82), strength=1.0, ambient=0.55, gloss=0.15, spec_pow=25)
    out_rgb, out_a = over(out_rgb, out_a, f_rgb, foam)
    save_rgba(out_rgb, out_a, out / "tankard.png")


def render_parchment(out: Path, W=640, H=128, seed=5):
    y, x = grid(H, W)
    base = np.array([0.80, 0.70, 0.52], F)
    blot = fbm(H, W, 40, seed, 4)
    fib = cv2.GaussianBlur(rng(seed).random((H, W)).astype(F), (0, 0), sigmaX=4, sigmaY=0.7)
    rgb, _ = shade_diffuse((blot - 0.5) * 6 + (fib - 0.5) * 1.5, base, ambient=0.6)
    rgb *= (0.82 + 0.3 * blot)[..., None]
    edge = np.minimum(np.minimum(x, W - x), np.minimum(y, H - y) * 3)
    burn = smoothstep(0, 60, edge + (fbm(H, W, 18, seed + 1, 3) - 0.5) * 40)
    rgb *= (0.45 + 0.55 * burn)[..., None]
    save_rgba(rgb * 0.92, np.ones((H, W), F), out / "parchment.png")


RENDERERS = {"castle": render_castle, "bunting": render_bunting, "tankard": render_tankard, "parchment": render_parchment}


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
