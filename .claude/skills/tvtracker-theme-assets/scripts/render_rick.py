#!/usr/bin/env python3
"""
render_rick.py — asset del tema Rick and Morty (il garage e il multiverso), procedurali.

Scena: spazio profondo, luce fredda dall'alto a sinistra, la luce verde viene dagli oggetti stessi.
  space   cielo stellato con nebulose e due pianeti illuminati (sfondo a tutto campo)
  vortex  vortice di energia verde, disegnato da zero (non il portale della serie): bagliore
  slime   melma verde che cola dal bordo della barra, ripetuta in orizzontale
  flask   beuta di vetro con liquido verde luminoso e bollicine (oggetto nella barra)

Uso:  python render_rick.py --out .asset-src/rick [--only space flask]
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from render_kit import (F, HALF, LIGHT, emit, fbm, glass_vessel, glow, grid, liquid_volume, normals,
                        poly_mask, rng, save_rgba, shade_liquid, smin, smoothstep, sphere, value_noise)

SLIME_ABSORB = np.array([3.2, 0.32, 2.9], F)     # assorbe rosso e blu: resta il verde


def planet(h, w, cx, cy, r, palette, seed, bands=True, ring_light=(0.5, 0.9, 0.6)):
    n, inside, d2 = sphere(h, w, cx, cy, r)
    y, x = grid(h, w)
    if bands:
        tex = fbm(h, w, max(4, int(r / 3)), seed, 4)
        lat = (y - cy) / r
        t = np.clip(0.5 + 0.5 * np.sin(lat * 9 + tex * 5), 0, 1)
    else:
        t = fbm(h, w, max(4, int(r / 4)), seed, 5)
    a, b = np.asarray(palette[0], F), np.asarray(palette[1], F)
    col = a * (1 - t[..., None]) + b * t[..., None]
    ndl = np.clip((n * LIGHT).sum(2), 0, 1)
    term = smoothstep(-0.05, 0.35, (n * LIGHT).sum(2))           # terminatore morbido
    rgb = col * (0.04 + 0.96 * ndl * term)[..., None]
    rim = (1 - n[..., 2]) ** 3 * smoothstep(-0.2, 0.4, (n * LIGHT).sum(2))
    rgb += rim[..., None] * np.asarray(ring_light, F) * 0.6
    atm = glow(inside, r * 0.06, 1.0) * (1 - inside) * 0.5
    return rgb, inside, atm


def render_space(out: Path, W=1920, H=1080, seed=60625):
    S = 2
    h, w = H // S, W // S
    y, x = grid(h, w)
    r = rng(seed)
    sky = np.zeros((h, w, 3), F) + np.array([0.012, 0.016, 0.035], F)
    neb1 = smoothstep(0.52, 0.85, fbm(h, w, 220, seed, 5))
    neb2 = smoothstep(0.55, 0.9, fbm(h, w, 160, seed + 3, 5))
    sky += neb1[..., None] * np.array([0.03, 0.10, 0.08], F) + neb2[..., None] * np.array([0.08, 0.03, 0.10], F)
    # stelle: tante piccole, poche grandi con alone
    stars = np.zeros((H, W), F)
    for _ in range(2600):
        sx, sy = int(r.uniform(0, W)), int(r.uniform(0, H))
        stars[sy, sx] = r.uniform(0.25, 1.0) ** 2
    big = np.zeros((H, W), F)
    for _ in range(46):
        sx, sy = int(r.uniform(0, W)), int(r.uniform(0, H))
        big[sy, sx] = r.uniform(0.8, 1.0)
    st = cv2.GaussianBlur(stars, (0, 0), 0.7) * 3.2 + cv2.GaussianBlur(big, (0, 0), 1.2) * 18 + cv2.GaussianBlur(big, (0, 0), 6) * 40
    sky_full = cv2.resize(sky, (W, H), interpolation=cv2.INTER_CUBIC)
    sky_full += np.clip(st, 0, 1.2)[..., None] * np.array([0.85, 0.92, 1.0], F)
    # pianeta grande in basso a destra, mezzo fuori quadro; luna verdina in alto a sinistra
    p_rgb, p_in, p_atm = planet(H, W, W * 0.9, H * 1.02, 300, ((0.55, 0.22, 0.30), (0.90, 0.55, 0.35)), seed + 5,
                                ring_light=(0.9, 0.6, 0.7))
    sky_full = sky_full * (1 - p_in[..., None]) + p_rgb * p_in[..., None] + p_atm[..., None] * np.array([0.6, 0.35, 0.45], F)
    m_rgb, m_in, m_atm = planet(H, W, W * 0.1, H * 0.16, 54, ((0.32, 0.45, 0.28), (0.55, 0.7, 0.42)), seed + 9,
                                bands=False, ring_light=(0.6, 0.9, 0.6))
    sky_full = sky_full * (1 - m_in[..., None]) + m_rgb * m_in[..., None] + m_atm[..., None] * np.array([0.3, 0.6, 0.3], F)
    save_rgba(sky_full * 0.85, np.ones((H, W), F), out / "space.png")


def render_vortex(out: Path, W=640, H=640, seed=137):
    y, x = grid(H, W)
    cx, cy = W / 2, H / 2
    dx, dy = (x - cx) / (W * 0.42), (y - cy) / (H * 0.42)
    rad = np.sqrt(dx * dx + dy * dy) + 1e-4
    ang = np.arctan2(dy, dx)
    sw = ang + 2.6 / (rad + 0.25)                                 # torsione che stringe verso il centro
    u = (np.cos(sw) * rad * 3 + 3) * 40
    v = (np.sin(sw) * rad * 3 + 3) * 40
    # rumore campionato nelle coordinate ritorte
    base = fbm(H * 2, W * 2, 26, seed, 4)
    mapx = np.clip(u * 2, 0, W * 2 - 1).astype(F)
    mapy = np.clip(v * 2, 0, H * 2 - 1).astype(F)
    swirl = cv2.remap(base, mapx, mapy, cv2.INTER_LINEAR)
    streak = 0.5 + 0.5 * np.sin(sw * 5 + swirl * 6)
    disc = smoothstep(1.0, 0.55, rad) * (0.55 + 0.45 * streak) * (0.6 + 0.6 * swirl)
    core = smoothstep(0.42, 0.0, rad)
    energy = np.clip(disc + core * 1.2, 0, 2)
    halo = glow(smoothstep(1.0, 0.7, rad), 26, 0.55)
    green = np.array([0.30, 1.0, 0.25], F)
    pale = np.array([0.85, 1.0, 0.75], F)
    rgb = green * (energy * 0.75)[..., None] + pale * (core ** 2 * 0.9)[..., None] + green * (halo * 0.5)[..., None]
    rgb *= smoothstep(1.25, 0.9, rad)[..., None]
    c, a = emit(np.clip(rgb, 0, 1.2))
    save_rgba(c, a, out / "vortex.png")


def render_slime(out: Path, W=1280, H=260, seed=9):
    """come le colature di Dexter, ma melma: più spessa, verde, con un po' di luce propria"""
    r = rng(seed)
    y, x = grid(H, W)
    wav = (fbm(1, W, 64, seed, 3, tile=True)[0] - 0.5) * 16 + 22
    sdf = y - wav[None, :]
    k = 0
    while k < W:
        k += int(r.integers(70, 150))
        if k >= W - 10:
            break
        cx = float(k + r.normal(0, 6))
        length = float(r.choice([r.uniform(20, 50), r.uniform(50, 110), r.uniform(110, 190)], p=[0.45, 0.35, 0.2]))
        wdt = float(r.uniform(18, 30))
        bulb = wdt * float(r.uniform(0.7, 0.9))
        tip = 20 + length
        dx = np.minimum(np.abs(x - cx), W - np.abs(x - cx))
        taper = wdt * (1 - 0.25 * np.clip((y - 20) / max(length, 1), 0, 1))
        neck = np.where(y < tip - bulb, dx - taper * 0.5, np.hypot(dx, y - (tip - bulb)) - taper * 0.5)
        ball = np.hypot(dx, y - (tip - bulb * 1.05)) - bulb
        seg = np.where(y < 8, 1e3, smin(neck, ball, bulb * 0.9))
        sdf = smin(sdf, seg, 14.0)
    sdf = cv2.GaussianBlur(sdf, (0, 0), 1.0)
    h = liquid_volume(sdf, 22) * (0.85 + 0.3 * fbm(H, W, 40, seed + 3, 3, tile=True))
    h = cv2.GaussianBlur(h, (0, 0), 1.2) * 1.3
    rgb, a = shade_liquid(h, sdf, absorb=SLIME_ABSORB, floor=0.15, gloss=1.0)
    rgb = rgb * np.array([0.7, 1.0, 0.6], F) + (smoothstep(0.2, 1.0, h) * 0.12)[..., None] * np.array([0.3, 1.0, 0.2], F)
    save_rgba(rgb, a, out / "slime.png")


def render_flask(out: Path, W=380, H=460, seed=77):
    y, x = grid(H, W)
    cx = W / 2
    # beuta di Erlenmeyer: collo stretto, corpo conico, fondo arrotondato
    neck_w, body_w = 34.0, 150.0
    top, shoulder, bottom = 40.0, 170.0, 420.0
    pts = [(cx - neck_w - 8, top - 8), (cx + neck_w + 8, top - 8), (cx + neck_w + 8, top + 4), (cx + neck_w, top + 6),
           (cx + neck_w, shoulder), (cx + body_w, bottom - 26), (cx + body_w - 10, bottom), (cx - body_w + 10, bottom),
           (cx - body_w, bottom - 26), (cx - neck_w, shoulder), (cx - neck_w, top + 6), (cx - neck_w - 8, top + 4)]
    outline = poly_mask(H, W, pts)
    inner = cv2.erode(outline, np.ones((7, 7), np.uint8))
    level = 250.0
    wave = (value_noise(1, W, 30, seed)[0] - 0.5) * 3
    liquid = inner * smoothstep(level - 1 + wave[None, :], level + 1 + wave[None, :], y)
    lrgb = np.array([0.30, 0.95, 0.28], F)
    rgb, a = glass_vessel(H, W, outline, liquid, lrgb, seed=seed)
    # il liquido fa luce: alone verde attorno, dietro al vetro
    halo = glow(liquid, 22, 0.65) * (1 - outline)
    rgb = rgb * (1 - halo[..., None]) + np.array([0.35, 1.0, 0.3], F) * halo[..., None]
    a = np.maximum(a, halo * 0.6)
    save_rgba(rgb, a, out / "flask.png")


RENDERERS = {"space": render_space, "vortex": render_vortex, "slime": render_slime, "flask": render_flask}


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
