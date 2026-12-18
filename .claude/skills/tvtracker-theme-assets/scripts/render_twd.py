#!/usr/bin/env python3
"""
render_twd.py — asset del tema The Walking Dead (dopo la caduta), procedurali.

Scena: cielo coperto al tramonto, luce piatta e calda dall'alto a sinistra, colori sbiaditi.
  ruins   città in rovina e cavalcavia spezzato nella foschia, corvi (fondo pagina)
  planks  due assi di legno inchiodate, ripetute in orizzontale (bordo basso della barra)
  plank   un'asse sola, per i nomi delle categorie
  katana  katana con la tempra ondulata e sangue rappreso sulla lama (oggetto nella barra)
  marks   segni dei sopravvissuti a vernice spray: una X e una freccia, con colature

Uso:  python render_twd.py --out .asset-src/twd [--only katana]
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from render_kit import (DRIED_ABSORB, F, HALF, LIGHT, env_studio, fbm, glow, grid, normals, over, poly_mask,
                        rng, rust_mix, save_rgba, seg_dist, shade_diffuse, shade_liquid, shade_metal,
                        silhouette_layer, smoothstep, value_noise)


def render_ruins(out: Path, W=1920, H=600, seed=1402):
    y, x = grid(H, W)
    r = rng(seed)
    rgb = np.zeros((H, W, 3), F)
    a = np.zeros((H, W), F)
    # due file di palazzi: lontana (chiara, nella foschia) e vicina (scura); cime spezzate
    for layer, (base, hmin, hmax, col, haze) in enumerate((
            (470, 120, 330, (0.20, 0.21, 0.17), 0.45), (560, 60, 230, (0.085, 0.09, 0.075), 0.0))):
        mask = np.zeros((H, W), F)
        px = -20.0
        while px < W:
            bw = r.uniform(50, 140)
            bh = r.uniform(hmin, hmax)
            top = base - bh
            # cima rotta: spezzata irregolare
            pts = [(px, base + 60), (px, top + r.uniform(0, 30))]
            n = int(r.integers(2, 6))
            for k in range(1, n):
                pts.append((px + bw * k / n, top + r.uniform(-12, 40) * (1 if r.random() < 0.6 else -0.3)))
            pts += [(px + bw, top + r.uniform(0, 40)), (px + bw, base + 60)]
            mask = np.maximum(mask, poly_mask(H, W, pts))
            # finestre vuote (fori) sui palazzi vicini
            if layer == 1:
                for wy in np.arange(top + 22, base - 10, 20):
                    for wx in np.arange(px + 7, px + bw - 9, 13):
                        if r.random() < 0.4:
                            ww, wh = r.uniform(3, 6), r.uniform(5, 9)
                            hole = poly_mask(H, W, [(wx, wy), (wx + ww, wy + r.uniform(-1, 1)), (wx + ww, wy + wh), (wx, wy + wh)])
                            mask = mask * (1 - hole * r.uniform(0.4, 0.8))
            px += bw + r.uniform(-8, 20)
        lay_rgb = silhouette_layer(mask, col, (0.55, 0.45, 0.30), rim_from=(-1, -1), rim_w=1.5, rim_gain=0.18)
        tex = 0.8 + 0.35 * fbm(H, W, 7, seed + layer, 3) + 0.25 * (fbm(H, W, 70, seed + 9 + layer, 2) - 0.5)
        lay_rgb = lay_rgb * tex[..., None] * (0.75 + 0.35 * smoothstep(200, 560, y))[..., None]
        if haze:
            lay_rgb = lay_rgb * (1 - haze) + np.array([0.42, 0.40, 0.32], F) * haze
        rgb, a = over(rgb, a, lay_rgb, mask * (0.9 if layer == 0 else 1.0))
    # cavalcavia spezzato in primo piano a sinistra, con i ferri che escono
    deck = poly_mask(H, W, [(0, 430), (520, 408), (560, 418), (548, 446), (0, 466)])
    pier = poly_mask(H, W, [(180, 460), (214, 456), (222, 600), (172, 600)])
    rebar = np.zeros((H, W), F)
    for k in range(7):
        d, t = seg_dist(x, y, 540, 414 + k * 4.5, 590 + r.uniform(0, 30), 380 + r.uniform(-20, 60))
        rebar = np.maximum(rebar, smoothstep(1.6, 0.6, d))
    near = np.maximum(np.maximum(deck, pier), rebar)
    rgb, a = over(rgb, a, silhouette_layer(near, (0.07, 0.07, 0.06), (0.6, 0.5, 0.35), rim_from=(-1, -1),
                                           rim_w=1.5, rim_gain=0.25), near)
    # corvi in volo
    for _ in range(9):
        cx, cy, s = r.uniform(600, 1800), r.uniform(60, 260), r.uniform(5, 10)
        wing = r.uniform(-0.4, 0.4)
        pts = [(cx - 2.2 * s, cy - s * (0.6 + wing)), (cx - 0.6 * s, cy - 0.1 * s), (cx, cy + 0.3 * s),
               (cx + 0.6 * s, cy - 0.1 * s), (cx + 2.2 * s, cy - s * (0.6 - wing)), (cx + 0.5 * s, cy + 0.25 * s),
               (cx, cy + 0.6 * s), (cx - 0.5 * s, cy + 0.25 * s)]
        m = poly_mask(H, W, pts)
        rgb, a = over(rgb, a, np.broadcast_to(np.array([0.06, 0.06, 0.05], F), (H, W, 3)), m * 0.9)
    # foschia al piede della città
    fog = smoothstep(380, 600, y) * 0.35 * (0.7 + 0.6 * fbm(H, W, 120, seed + 3, 3))
    rgb, a = over(rgb, a, np.broadcast_to(np.array([0.30, 0.29, 0.23], F), (H, W, 3)), np.clip(fog, 0, 1) * a)
    save_rgba(rgb, a, out / "ruins.png")


def wood(h, w, seed, base=(0.36, 0.27, 0.18), knots=2):
    y, x = grid(h, w)
    r = rng(seed)
    warp = fbm(h, w, 60, seed, 3) * 30
    rings = np.sin((y + warp) * 0.28 + fbm(h, w, 120, seed + 1, 2) * 14)
    grain = cv2.GaussianBlur(r.random((h, w)).astype(F), (0, 0), sigmaX=40, sigmaY=0.7)
    grain2 = cv2.GaussianBlur(r.random((h, w)).astype(F), (0, 0), sigmaX=12, sigmaY=0.5)
    hgt = rings * 0.12 + (grain - 0.5) * 5 + (grain2 - 0.5) * 2
    for _ in range(knots):
        kx, ky = r.uniform(0.1, 0.9) * w, r.uniform(0.3, 0.7) * h
        dk = np.hypot((x - kx) / 2.2, y - ky)
        hgt += np.sin(dk * 1.1) * smoothstep(16, 0, dk) * 1.2 - smoothstep(5, 0, dk) * 1.5
    streaky = cv2.GaussianBlur(r.random((h, w)).astype(F), (0, 0), sigmaX=80, sigmaY=2.5)
    tone = 0.7 + 0.3 * fbm(h, w, 60, seed + 2, 3) + 0.06 * rings + (streaky - 0.5) * 1.4
    rgb, _ = shade_diffuse(hgt * 1.5, np.asarray(base, F), ambient=0.5)
    rgb *= tone[..., None]
    # legno vecchio: grigio e scolorito verso i bordi
    gray = rgb.mean(axis=2, keepdims=True)
    rgb = rgb * 0.7 + gray * 0.3
    return rgb


def nail(h, w, cx, cy, seed):
    y, x = grid(h, w)
    d = np.hypot(x - cx, y - cy)
    m = smoothstep(5.2, 4.2, d)
    hh = np.sqrt(np.clip(1 - (d / 5) ** 2, 0, 1)) * 5
    rgb, _ = shade_metal(hh * 2, base=(0.45, 0.44, 0.42), rough=0.5)
    rgb = rust_mix(rgb, smoothstep(0.4, 0.7, fbm(h, w, 3, seed, 2)) * m, seed)
    streak = cv2.GaussianBlur(((np.abs(x - cx) < 2.5) & (y > cy) & (y < cy + 40)).astype(F), (0, 0), 1.5) * 0.45
    return rgb, m, streak


def render_planks(out: Path, W=1280, H=96, seed=5):
    y, x = grid(H, W)
    rgb = np.zeros((H, W, 3), F)
    a = np.zeros((H, W), F)
    for k, (y0, y1, ang) in enumerate(((6, 46, 0.0), (50, 90, 0.0))):
        wtex = wood(H, W, seed + k * 7, knots=4)
        top = y0 + (value_noise(1, W, 160, seed + k)[0] - 0.5) * 3
        bot = y1 + (value_noise(1, W, 160, seed + k + 3)[0] - 0.5) * 3
        m = smoothstep(top[None, :] - 0.8, top[None, :] + 0.8, y) * smoothstep(bot[None, :] + 0.8, bot[None, :] - 0.8, y)
        edge = np.minimum(y - top[None, :], bot[None, :] - y)
        wtex *= (0.7 + 0.3 * smoothstep(0, 5, edge))[..., None]
        rgb, a = over(rgb, a, wtex, m)
        for nx in range(80, W, 320):
            n_rgb, n_m, streak = nail(H, W, nx + k * 30, (y0 + y1) / 2, seed + nx)
            rgb = rgb * (1 - (streak * m)[..., None] * np.array([0.3, 0.55, 0.7], F))
            rgb, a = over(rgb, a, n_rgb, n_m)
    save_rgba(rgb, a, out / "planks.png")


def render_plank(out: Path, W=520, H=64, seed=19):
    y, x = grid(H, W)
    wtex = wood(H, W, seed, knots=2)
    m = poly_mask(H, W, [(4, 6), (W - 10, 3), (W - 4, H - 8), (8, H - 4)])
    edge = cv2.distanceTransform((m > 0.5).astype(np.uint8), cv2.DIST_L2, 3).astype(F)
    wtex *= (0.62 + 0.38 * smoothstep(0, 6, edge))[..., None]
    rgb, a = wtex * 0.78, m
    for nx in (22, W - 24):
        n_rgb, n_m, _ = nail(H, W, nx, H / 2, seed + nx)
        rgb, a = over(rgb, a, n_rgb, n_m)
    save_rgba(rgb, a, out / "plank.png")


def render_katana(out: Path, W=840, H=120, seed=13):
    y, x = grid(H, W)
    # lama leggermente curva: il dorso sale verso la punta
    x0, x1 = 250.0, 826.0
    u = np.clip((x - x0) / (x1 - x0), 0, 1)
    curve = -26 * u ** 2
    spine = 52 + curve
    edge = 74 + curve - 22 * smoothstep(0.86, 1.0, u) ** 1.2
    tip_cut = smoothstep(1.0, 0.985, u)
    blade = ((x >= x0) & (y >= spine) & (y <= edge)).astype(F) * tip_cut
    blade = cv2.GaussianBlur(blade, (0, 0), 0.7)
    across = np.clip((y - spine) / np.maximum(edge - spine, 1), 0, 1)
    shinogi = smoothstep(0.25, 0.45, across)
    hb = (1 - shinogi * 0.8) + 0.06 * (1 - across)
    nb = normals(cv2.GaussianBlur(hb * 30, (0, 0), 1.0), 1.0)
    env = env_studio(nb)
    diag = (x - x0) * 0.8 + (y - 52) * 4.0
    studio = (0.35 + 0.5 * np.exp(-((diag - 180) / 90) ** 2) + 0.3 * np.exp(-((diag - 420) / 40) ** 2))
    env = env * 0.5 + studio
    steel = np.array([0.78, 0.80, 0.82], F)
    rgb_b = steel * env[..., None]
    # hamon: linea di tempra ondulata, più chiara e lattiginosa verso il filo
    wave = 0.62 + 0.08 * np.sin(x * 0.11) + 0.04 * np.sin(x * 0.037 + 1)
    hamon = smoothstep(wave - 0.04, wave + 0.04, across)
    rgb_b = rgb_b * (1 - hamon[..., None] * 0.25) + np.array([0.86, 0.88, 0.9], F) * hamon[..., None] * 0.25
    ndh = np.clip((nb * HALF).sum(2), 0, 1)
    rgb_b += ((ndh ** 90) * 0.8)[..., None]
    # sangue rappreso a strisciate nella metà verso la punta
    streaks = cv2.GaussianBlur(rng(seed).random((H, W)).astype(F), (0, 0), sigmaX=35, sigmaY=1.0)
    streaks = (streaks - streaks.mean()) / (streaks.std() + 1e-6)
    along = smoothstep(0.3, 0.5, u) * smoothstep(0.98, 0.85, u)
    band = smoothstep(0.5, 1.3, streaks) * along * smoothstep(0.2, 0.6, across)
    bh = cv2.GaussianBlur(band, (0, 0), 0.6) * 0.35
    b_rgb, _ = shade_liquid(bh, np.where(bh > 0.02, -3.0, 3.0).astype(F), gloss=0.4, strip=0.0,
                            absorb=DRIED_ABSORB, floor=0.6)
    b_a = smoothstep(0.03, 0.12, bh) * 0.85
    rgb_b = rgb_b * (1 - b_a[..., None]) + b_rgb * b_a[..., None]
    # tsuba (guardia) ovale e scura
    dg = np.hypot((x - 236) / 9.0, (y - 63) / 34.0)
    guard = smoothstep(1.02, 0.96, dg)
    gh = np.sqrt(np.clip(1 - dg ** 2, 0, 1)) * 6
    g_rgb, _ = shade_metal(gh * 3, base=(0.20, 0.18, 0.16), rough=0.6)
    # manico con l'intreccio a rombi
    hx0, hx1 = 18.0, 226.0
    handle = ((x >= hx0) & (x <= hx1) & (np.abs(y - 63) <= 15 - 2 * smoothstep(hx0 + 30, hx0, x))).astype(F)
    handle = cv2.GaussianBlur(handle, (0, 0), 0.7)
    cross = np.minimum(np.abs(((x + (y - 63) * 1.1) % 34) - 17), np.abs(((x - (y - 63) * 1.1) % 34) - 17))
    wrap = smoothstep(9, 5, cross)                                  # 1 = cordino, 0 = pelle sotto
    hc = np.clip((y - 48) / 30, 0, 1)
    hh = np.sqrt(np.clip(1 - (2 * hc - 1) ** 2, 0, 1)) * 10 + wrap * 2
    h_rgb, _ = shade_diffuse(hh, (0.12, 0.10, 0.09), ambient=0.4, gloss=0.1, spec_pow=20)
    skin = shade_diffuse(hh, (0.78, 0.74, 0.64), ambient=0.45)[0]
    h_rgb = h_rgb * wrap[..., None] + skin * (1 - wrap[..., None])
    rgb, a = over(np.zeros((H, W, 3), F), np.zeros((H, W), F), rgb_b, blade)
    rgb, a = over(rgb, a, h_rgb, handle)
    rgb, a = over(rgb, a, g_rgb, guard)
    save_rgba(rgb, a, out / "katana.png")


def spray_stroke(h, w, pts, width, seed):
    y, x = grid(h, w)
    d = np.full((h, w), 1e3, F)
    for (x0, y0), (x1, y1) in zip(pts[:-1], pts[1:]):
        dd, _ = seg_dist(x, y, x0, y0, x1, y1)
        d = np.minimum(d, dd)
    n = (fbm(h, w, 6, seed, 3) - 0.5) * width * 0.5
    core = smoothstep(width * 0.5 + 1, width * 0.5 - 2, d + n)
    over_spray = np.exp(-(d / (width * 0.9)) ** 2) * 0.35
    speck = (rng(seed + 1).random((h, w)) < 0.06 * np.exp(-(d / (width * 1.6)) ** 2)).astype(F)
    return np.clip(core + over_spray * 0.6 + speck * 0.7, 0, 1)


def render_marks(out: Path, W=420, H=300, seed=3):
    y, x = grid(H, W)
    m = spray_stroke(H, W, [(40, 40), (180, 190)], 22, seed)
    m = np.maximum(m, spray_stroke(H, W, [(180, 36), (44, 196)], 22, seed + 3))
    m = np.maximum(m, spray_stroke(H, W, [(236, 130), (380, 130)], 18, seed + 5))
    m = np.maximum(m, spray_stroke(H, W, [(338, 92), (386, 130), (338, 168)], 18, seed + 7))
    # colature di vernice sotto i tratti
    r = rng(seed + 9)
    for dx, y0, ln in ((60, 60, 70), (172, 186, 60), (110, 120, 90), (300, 140, 55), (370, 138, 40)):
        dd = np.abs(x - dx)
        drip = smoothstep(3.2, 1.6, dd) * smoothstep(y0, y0 + 4, y) * smoothstep(y0 + ln, y0 + ln - 6, y)
        drip = np.maximum(drip, smoothstep(4.5, 3.0, np.hypot(x - dx, y - (y0 + ln - 3))))
        m = np.maximum(m, drip)
    paint = np.array([0.50, 0.12, 0.08], F)
    tone = 0.85 + 0.25 * fbm(H, W, 20, seed + 11, 3)
    rgb = paint * tone[..., None]
    save_rgba(rgb, m * 0.92, out / "marks.png")


RENDERERS = {"ruins": render_ruins, "planks": render_planks, "plank": render_plank,
             "katana": render_katana, "marks": render_marks}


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
