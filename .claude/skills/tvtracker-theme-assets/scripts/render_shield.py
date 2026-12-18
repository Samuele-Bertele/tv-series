#!/usr/bin/env python3
"""
render_shield.py — asset del tema Agents of S.H.I.E.L.D. (centro operativo), procedurali.

Scena: sala comando in penombra, luce fredda dall'alto a sinistra, ologrammi azzurri che fanno luce
propria. Niente aquila né stemmi: solo oggetti e schermi generici.
  globe   globo olografico a reticolo con continenti a puntini e anelli di scansione (bagliore)
  rail    bordo di consolle in metallo spazzolato scuro con viti e una spia (bordo basso della barra)
  folder  fascicolo di cartoncino con i fogli che sporgono e un timbro senza scritte (piede)

Uso:  python render_shield.py --out .asset-src/shield [--only globe]
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np

from render_kit import (F, HALF, LIGHT, emit, fbm, glow, grid, normals, over, poly_mask, rng, save_rgba,
                        shade_diffuse, shade_metal, smoothstep)


def render_globe(out: Path, W=620, H=620, seed=1403):
    y, x = grid(H, W)
    cx, cy, R = W / 2, H / 2, W * 0.34
    dx, dy = (x - cx) / R, (y - cy) / R
    d2 = dx * dx + dy * dy
    inside = d2 <= 1
    z = np.sqrt(np.clip(1 - d2, 0, 1))
    # coordinate sferiche ruotate (asse inclinato)
    tilt = 0.35
    yy = dy * np.cos(tilt) - z * np.sin(tilt)
    zz = dy * np.sin(tilt) + z * np.cos(tilt)
    lat = np.arcsin(np.clip(-yy, -1, 1))
    lon = np.arctan2(dx, zz) + 0.6
    # reticolo: paralleli e meridiani sottili
    gl = np.minimum(np.abs(((lat / np.pi * 12) % 1) - 0.5), np.abs(((lon / np.pi * 12) % 1) - 0.5))
    gridl = smoothstep(0.5 - 0.035, 0.5 - 0.005, 0.5 - gl) * inside
    # continenti finti: rumore sulla sfera, resi a puntini
    u = ((lon / (2 * np.pi)) % 1) * 512
    v = (lat / np.pi + 0.5) * 256
    land_tex = fbm(256, 512, 40, seed, 5, tile=True)
    land = cv2.remap(land_tex, u.astype(F), v.astype(F), cv2.INTER_LINEAR) > 0.55
    dots = (np.abs(((lon / np.pi * 90) % 1) - 0.5) < 0.18) & (np.abs(((lat / np.pi * 60) % 1) - 0.5) < 0.22)
    landd = (land & dots & inside).astype(F)
    rim = (1 - z) ** 2 * inside
    # anelli di scansione attorno al globo
    rr = np.sqrt(d2)
    ring1 = np.exp(-((rr - 1.18) / 0.008) ** 2) * (0.5 + 0.5 * np.cos(np.arctan2(dy, dx) * 3))
    ring2 = np.exp(-((rr - 1.3) / 0.004) ** 2) * ((np.arctan2(dy, dx) % 0.4) < 0.28)
    blue = np.array([0.35, 0.65, 1.0], F)
    white = np.array([0.8, 0.92, 1.0], F)
    face = z * 0.35 + 0.65                                        # la parte davanti più luminosa
    light = (gridl * 0.55 * face + landd * 0.9 * face + rim * 0.5)
    rgb = blue * light[..., None] + white * (landd * 0.3)[..., None]
    rgb += blue * (ring1 * 0.7 + ring2 * 0.8)[..., None]
    halo = glow(inside.astype(F), 30, 0.25) * (1 - inside)
    rgb += blue * halo[..., None]
    rgb += blue * (inside * 0.05)[..., None]
    c, a = emit(np.clip(rgb, 0, 1.2))
    save_rgba(c, a, out / "globe.png")


def render_rail(out: Path, W=1280, H=48, seed=7):
    y, x = grid(H, W)
    brushed = cv2.GaussianBlur(rng(seed).random((H, W)).astype(F), (0, 0), sigmaX=40, sigmaY=0.5)
    prof = np.where(y < 8, y / 8 * 3, 3 - (y - 8) / (H - 8) * 1.5)        # smusso in alto
    hgt = prof * 4 + (brushed - 0.5) * 1.2
    rgb, _ = shade_metal(hgt, base=(0.30, 0.33, 0.37), strength=1.0, rough=0.35, spec_pow=60, env_gain=0.8)
    # fessure dei pannelli e viti a croce
    for sx in range(160, W, 320):
        seam = np.exp(-((x - sx) / 0.9) ** 2) * (y > 8)
        rgb *= (1 - seam * 0.7)[..., None]
    for vx in range(40, W, 160):
        d = np.hypot(x - vx, y - 28)
        m = smoothstep(5.5, 4.5, d)
        hh = np.sqrt(np.clip(1 - (d / 5) ** 2, 0, 1)) * 4
        slot = (np.minimum(np.abs(x - vx), np.abs(y - 28)) < 0.9) & (d < 4)
        v_rgb, _ = shade_metal(hh * 2, base=(0.55, 0.58, 0.62), rough=0.3)
        v_rgb *= (1 - slot * 0.8)[..., None]
        rgb = rgb * (1 - m[..., None]) + v_rgb * m[..., None]
    # spia azzurra accesa a destra di ogni pannello
    for lx in range(290, W, 320):
        d = np.hypot((x - lx) / 6, y - 28)
        led = smoothstep(1.0, 0.7, d)
        rgb = rgb * (1 - led[..., None]) + np.array([0.5, 0.8, 1.0], F) * led[..., None]
        rgb += (glow(led, 4, 1.4) * (1 - led))[..., None] * np.array([0.2, 0.45, 0.8], F)
    save_rgba(rgb, np.ones((H, W), F), out / "rail.png")


def render_folder(out: Path, W=460, H=330, seed=11):
    y, x = grid(H, W)
    paper_tex = fbm(H, W, 3, seed, 3)
    fib = cv2.GaussianBlur(rng(seed).random((H, W)).astype(F), (0, 0), sigmaX=2.5, sigmaY=0.6)
    rgb = np.zeros((H, W, 3), F)
    a = np.zeros((H, W), F)
    # fogli che sporgono, leggermente sfalsati
    for k, (dx, dy) in enumerate(((22, -18), (8, -8))):
        m = poly_mask(H, W, [(60 + dx, 70 + dy), (400 + dx, 62 + dy), (404 + dx, 290 + dy), (64 + dx, 298 + dy)])
        p_rgb, _ = shade_diffuse((paper_tex - 0.5) * 1.2 + (fib - 0.5) * 0.4, (0.90, 0.90, 0.87), ambient=0.7)
        lines = (np.abs(((y - 90 - dy) % 14) - 7) < 0.6) & (x > 90 + dx) & (x < 370 + dx) & (y < 140 + dy)
        p_rgb *= (1 - lines * 0.35)[..., None]
        rgb, a = over(rgb, a, p_rgb, m)
    # cartella color avana, con linguetta
    fm = poly_mask(H, W, [(40, 96), (160, 96), (176, 80), (300, 80), (314, 96), (420, 96), (424, 318), (36, 322)])
    edge = cv2.distanceTransform((fm > 0.5).astype(np.uint8), cv2.DIST_L2, 3).astype(F)
    hgt = (paper_tex - 0.5) * 2 + smoothstep(0, 5, edge) * 2
    f_rgb, _ = shade_diffuse(hgt, (0.80, 0.66, 0.42), ambient=0.55)
    f_rgb *= (0.88 + 0.12 * fib)[..., None]
    # piega orizzontale del dorso in basso
    f_rgb *= (1 - np.exp(-((y - 300) / 2.0) ** 2) * 0.25)[..., None]
    # timbro: doppia cornice rossa consumata, senza lettere
    sx0, sy0, sx1, sy1 = 210, 150, 380, 214
    box = np.maximum(np.abs(x - (sx0 + sx1) / 2) - (sx1 - sx0) / 2, np.abs(y - (sy0 + sy1) / 2) - (sy1 - sy0) / 2)
    frame = (np.abs(box) < 3.0) | (np.abs(box + 9) < 1.4)
    bar = (np.abs(y - (sy0 + sy1) / 2) < 6) & (x > sx0 + 18) & (x < sx1 - 18)
    wear = fbm(H, W, 3, seed + 4, 2) > 0.42
    stamp = ((frame | bar) & wear).astype(F) * 0.85
    stamp = cv2.GaussianBlur(stamp, (0, 0), 0.6)
    f_rgb = f_rgb * (1 - stamp[..., None]) + np.array([0.62, 0.10, 0.10], F) * stamp[..., None]
    rgb, a = over(rgb, a, f_rgb, fm)
    save_rgba(rgb, a, out / "folder.png")


RENDERERS = {"globe": render_globe, "rail": render_rail, "folder": render_folder}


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
