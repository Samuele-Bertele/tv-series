#!/usr/bin/env python3
"""
render_dexter.py — asset raster del tema Dexter renderizzati in modo procedurale.

Costo zero e nessun servizio esterno: ogni oggetto nasce da un campo di altezza
(forma + volume), da cui si ricavano le normali e si calcola la luce come in un
render 3D semplificato:
  - liquidi (sangue): assorbimento di Beer-Lambert (più spesso = più scuro),
    riflesso speculare stretto, riflesso di una "finestra" (softbox) e Fresnel;
  - metallo: riflesso di un ambiente a fasce (studio fotografico) + spazzolatura;
  - vetro: quasi trasparente, bordi e riflessi pieni;
  - plastica: pieghe e grinze che catturano la luce, il resto trasparente.

La luce principale arriva sempre dall'alto a sinistra (coerenza di scena).

Uso:
  python render_dexter.py --out .asset-src/dexter            # tutti
  python render_dexter.py --out .asset-src/dexter --only drips knife

Poi ogni PNG passa da process_asset.py con --alpha keep.
Dipendenze: numpy, opencv-python-headless (cv2), pillow.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

F = np.float32
LIGHT = np.array([-0.45, -0.62, 0.64], F)          # alto a sinistra, verso chi guarda
LIGHT /= np.linalg.norm(LIGHT)
VIEW = np.array([0.0, 0.0, 1.0], F)
HALF = (LIGHT + VIEW) / np.linalg.norm(LIGHT + VIEW)


# ---------------------------------------------------------------- utilità
def rng(seed: int) -> np.random.Generator:
    return np.random.default_rng(seed)


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def smin(a, b, k):
    """unione morbida di due distanze con segno (colli organici fra le forme)"""
    h = np.clip(0.5 + 0.5 * (b - a) / k, 0.0, 1.0)
    return b * (1 - h) + a * h - k * h * (1 - h)


def value_noise(h, w, cell, seed, tile=False):
    """rumore liscio: griglia casuale ingrandita con interpolazione cubica"""
    r = rng(seed)
    gh, gw = max(2, int(np.ceil(h / cell)) + 3), max(2, int(np.ceil(w / cell)) + 3)
    g = r.random((gh, gw)).astype(F)
    if tile:
        gw2 = int(round(w / cell))
        g = r.random((gh, gw2)).astype(F)
        g = np.concatenate([g[:, -2:], g, g[:, :3]], axis=1)
        big = cv2.resize(g, ((gw2 + 5) * cell, gh * cell), interpolation=cv2.INTER_CUBIC)
        return big[:h, 2 * cell:2 * cell + w]
    big = cv2.resize(g, (gw * cell, gh * cell), interpolation=cv2.INTER_CUBIC)
    return big[cell:cell + h, cell:cell + w]


def fbm(h, w, cell, seed, octaves=4, tile=False):
    out, amp, tot = np.zeros((h, w), F), 1.0, 0.0
    for o in range(octaves):
        c = max(2, cell >> o)
        if tile:  # la cella deve dividere la larghezza per restare piastrellabile
            while w % c:
                c -= 1
        out += amp * value_noise(h, w, c, seed + 17 * o, tile=tile)
        tot += amp
        amp *= 0.5
    return out / tot


def normals(height, strength=1.0):
    gx = cv2.Sobel(height, cv2.CV_32F, 1, 0, ksize=3) / 8.0 * strength
    gy = cv2.Sobel(height, cv2.CV_32F, 0, 1, ksize=3) / 8.0 * strength
    n = np.dstack([-gx, -gy, np.ones_like(height)])
    return n / np.linalg.norm(n, axis=2, keepdims=True)


def softbox(n, cx=-0.38, cy=-0.5, w=0.22, h=0.13, soft=0.05):
    """riflesso di una finestra rettangolare: è ciò che fa sembrare 'vero' un liquido lucido"""
    rx = n[..., 0] - cx * (1 - n[..., 2]) * 2.2
    ry = n[..., 1] - cy * (1 - n[..., 2]) * 2.2
    a = smoothstep(w + soft, w, np.abs(n[..., 0] - cx)) * smoothstep(h + soft, h, np.abs(n[..., 1] - cy))
    return a.astype(F) * (1 - 0 * rx * ry)


def save_rgba(rgb, alpha, path):
    rgb = np.clip(rgb, 0, 1)
    a = np.clip(alpha, 0, 1)
    img = np.dstack([rgb, a[..., None]]) * 255
    Image.fromarray(img.round().astype(np.uint8), "RGBA").save(path)
    print(f"  {path.name}: {img.shape[1]}x{img.shape[0]}")


# ---------------------------------------------------------------- liquido
BLOOD_ABSORB = np.array([0.42, 3.9, 3.4], F)       # assorbimento RGB per unità di spessore
BLOOD_TINT = np.array([0.92, 0.10, 0.10], F)
DRIED_ABSORB = np.array([1.1, 4.6, 4.4], F)          # sangue rappreso: più bruno, più coprente


def shade_liquid(height, sdf, px_aa=1.0, thick_scale=1.0, gloss=1.0, strip=1.0, absorb=None, floor=0.3):
    """height: spessore (unità arbitrarie, 0..~1.5); sdf: distanza con segno in px (<0 dentro)"""
    n = normals(height * 34.0)
    t = height * thick_scale
    ab = BLOOD_ABSORB if absorb is None else absorb
    trans = np.exp(-ab[None, None, :] * (floor + 2.4 * t)[..., None])
    base = BLOOD_TINT * 0.16 + trans * 0.95                       # colore attraverso lo spessore
    ndl = np.clip((n * LIGHT).sum(2), 0, 1)[..., None]
    col = base * (0.45 + 0.8 * ndl)
    ndh = np.clip((n * HALF).sum(2), 0, 1)
    spec = (ndh ** 220) * 2.2 + (ndh ** 40) * 0.18
    box = (softbox(n, w=0.10, h=0.06, soft=0.03) * 0.9                                  # finestra: piccoli lampi
           + softbox(n, cx=-0.30, cy=0.0, w=0.05, h=0.5, soft=0.12) * 0.28 * strip)   # striscia verticale morbida
    rim = (1 - np.clip(n[..., 2], 0, 1)) ** 2 * 0.25
    edge_dark = smoothstep(0, 5, -sdf)[..., None]                 # bordo che "beve" il supporto
    col = col * (0.6 + 0.4 * edge_dark) + rim[..., None] * np.array([0.35, 0.02, 0.03], F)
    hi = (spec + box) * gloss * smoothstep(0.15, 0.45, height)
    rgb = col + hi[..., None] * np.array([1.0, 0.93, 0.92], F)
    alpha = smoothstep(px_aa, -px_aa, sdf)
    alpha = np.maximum(alpha * (0.88 + 0.12 * smoothstep(0, 0.2, height)), 0)
    return rgb, alpha


def dome(sdf, radius):
    """sezione di una goccia appoggiata: cupola dal bordo verso l'interno"""
    d = np.clip(-sdf / radius, 0, 1)
    return np.sqrt(1 - (1 - d) ** 2)


def liquid_volume(sdf, max_r=40):
    """spessore di un liquido versato: ogni rivolo è un mezzo cilindro largo quanto è largo lui.
    Il raggio locale è il massimo della distanza dal bordo nei dintorni (asse mediano)."""
    inside = (sdf < 0).astype(np.uint8)
    d = cv2.distanceTransform(inside, cv2.DIST_L2, cv2.DIST_MASK_PRECISE).astype(F)
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * max_r + 1, 2 * max_r + 1))
    R = cv2.dilate(d, k)
    R = cv2.GaussianBlur(R, (0, 0), 4.0) + 0.5
    t = np.clip(d / R, 0, 1)
    prof = np.sqrt(1 - (1 - t) ** 2)
    return prof * (R / max_r) ** 0.45


# ---------------------------------------------------------------- colature
def render_drips(out: Path, W=1280, H=300, seed=7):
    r = rng(seed)
    y, x = np.mgrid[0:H, 0:W].astype(F)
    # bordo superiore: fascia con margine ondulato (piastrellabile in orizzontale)
    wav = (fbm(1, W, 64, seed, 3, tile=True)[0] - 0.5) * 14 + 24
    sdf = y - wav[None, :]
    k = 0
    while k < W:
        k += int(r.integers(40, 110))
        if k >= W - 10:
            break
        cx = float(k + r.normal(0, 6))
        length = float(r.choice([r.uniform(25, 60), r.uniform(60, 140), r.uniform(140, 240)], p=[0.42, 0.36, 0.22]))
        wdt = float(r.uniform(12, 22))
        bulb = wdt * float(r.uniform(0.62, 0.82))
        tip = 22 + length
        dx = np.minimum(np.abs(x - cx), W - np.abs(x - cx))      # distanza con avvolgimento
        taper = wdt * (1 - 0.32 * np.clip((y - 22) / max(length, 1), 0, 1))
        wob = (value_noise(H, 1, 18, int(cx))[:, 0] - 0.5)[:, None] * 2.5
        neck = np.where(y < tip - bulb, np.abs(dx + wob) - taper * 0.5, np.hypot(dx, y - (tip - bulb)) - taper * 0.5)
        ball = np.hypot(dx, y - (tip - bulb * 1.05)) - bulb
        seg = smin(neck, ball, bulb * 0.9)
        seg = np.where(y < 8, 1e3, seg)
        sdf = smin(sdf, seg, 10.0)
    sdf = cv2.GaussianBlur(sdf, (0, 0), 0.8)
    h = liquid_volume(sdf, 18) * (0.85 + 0.3 * fbm(H, W, 40, seed + 3, 3, tile=True))
    h = cv2.GaussianBlur(h, (0, 0), 1.0) * 1.2
    # la fascia in alto è una pozza quasi piatta: lucida ma senza grandi riflessi a chiazze
    gloss = 0.3 + 0.7 * smoothstep(30.0, 46.0, y)
    rgb, a = shade_liquid(h, sdf, gloss=gloss)
    save_rgba(rgb, a, out / "drips.png")


# ---------------------------------------------------------------- goccia singola
def render_drop(out: Path, W=96, H=136):
    y, x = np.mgrid[0:H, 0:W].astype(F)
    cx, cy, R = W / 2, H * 0.64, W * 0.36
    circle = np.hypot(x - cx, y - cy) - R
    # punta: cono che si unisce morbidamente al cerchio
    tip_y = H * 0.06
    t = np.clip((y - tip_y) / (cy - tip_y), 0, 1)
    cone = np.abs(x - cx) - R * t ** 1.25
    cone = np.where(y < tip_y, np.hypot(x - cx, y - tip_y), cone)
    cone = np.where(y > cy, 1e3, cone)
    sdf = cv2.GaussianBlur(smin(circle, cone, 6.0), (0, 0), 2.0)
    h = liquid_volume(sdf, int(R) + 2) * 1.3
    h = cv2.GaussianBlur(h, (0, 0), 2.2)
    rgb, a = shade_liquid(h, sdf, px_aa=1.2, thick_scale=0.9, gloss=1.1, strip=0.0)
    save_rgba(rgb, a, out / "drop.png")


# ---------------------------------------------------------------- metallo
def env_studio(n):
    """ambiente da studio fotografico: soffitto chiaro, pavimento scuro, una striscia di luce"""
    ny = n[..., 1]
    env = 0.14 + 0.75 * smoothstep(0.35, -0.55, ny)             # più chiaro verso l'alto
    env += 0.9 * np.exp(-((ny + 0.18) / 0.07) ** 2)              # striscia di luce orizzontale
    env += 0.25 * np.exp(-((n[..., 0] + 0.5) / 0.25) ** 2)       # rimbalzo da sinistra
    return env


def render_knife(out: Path, W=760, H=150, seed=11):
    y, x = np.mgrid[0:H, 0:W].astype(F)
    r = rng(seed)
    # profilo laterale: dorso dritto, filo curvo che sale alla punta
    x0, x1 = 300.0, 742.0                                         # lama
    spine_y = 52.0
    u = np.clip((x - x0) / (x1 - x0), 0, 1)
    edge_y = 112 - 6 * u - 52 * u ** 3.2                         # filo
    top_y = spine_y + 10 * smoothstep(0.78, 1.0, u) ** 1.4 * 4.5 * u ** 6
    inside_blade = (x >= x0) & (x <= x1) & (y >= top_y) & (y <= edge_y)
    blade = inside_blade.astype(F)
    # manico con guardia (bolster)
    hx0, hx1 = 22.0, 290.0
    hy0, hy1 = 46.0, 104.0
    hround = np.clip(1 - ((np.maximum(hx0 + 26 - x, 0) / 26) ** 2), 0, 1)
    handle = ((x >= hx0) & (x <= hx1) & (y >= hy0 + (1 - hround) * 22) & (y <= hy1 - (1 - hround) * 18)).astype(F)
    bolster = ((x >= 284) & (x <= 312) & (y >= 44) & (y <= 112)).astype(F)
    aa = lambda m: cv2.GaussianBlur(m, (0, 0), 0.7)
    blade, handle, bolster = aa(blade), aa(handle), aa(bolster)

    # --- lama: piatto + smusso verso il filo + spazzolatura
    across = np.clip((y - top_y) / np.maximum(edge_y - top_y, 1), 0, 1)
    bevel = smoothstep(0.55, 1.0, across)
    hb = (1 - bevel * 0.9) * 1.0 + 0.08 * smoothstep(0.0, 0.12, across)
    brushed = fbm(H, W, 3, seed, 2)
    brushed = cv2.GaussianBlur(brushed, (0, 0), sigmaX=24, sigmaY=0.6)
    hb = hb + (brushed - 0.5) * 0.06
    nb = normals(cv2.GaussianBlur(hb * 40, (0, 0), 1.2), 1.0)
    env = env_studio(nb)
    # acciaio lucido: riflette lo studio, quindi fasce chiare e scure diagonali lungo la lama
    diag = (x - x0) * 0.9 + (y - spine_y) * 3.2
    studio = (0.30 + 0.55 * np.exp(-((diag - 150) / 70) ** 2) + 0.35 * np.exp(-((diag - 330) / 28) ** 2)
              - 0.12 * np.exp(-((diag - 250) / 40) ** 2))
    env = env * 0.55 + studio * 0.9
    steel = np.array([0.80, 0.84, 0.87], F)
    ndh = np.clip((nb * HALF).sum(2), 0, 1)
    blade_rgb = steel * env[..., None] * (0.9 + 0.2 * (brushed - 0.5))[..., None]
    blade_rgb += ((ndh ** 90) * 0.9)[..., None]
    blade_rgb += (smoothstep(0.93, 1.0, across) * 0.35)[..., None]          # filo lucidato
    # sangue sul filo, sottile, lungo la metà verso la punta
    streaks = cv2.GaussianBlur(rng(seed + 5).random((H, W)).astype(F), (0, 0), sigmaX=40, sigmaY=0.9)
    streaks = (streaks - streaks.mean()) / (streaks.std() + 1e-6)
    along = smoothstep(0.34, 0.5, u) * smoothstep(0.96, 0.84, u)
    edge_line = smoothstep(0.86, 0.95, across) * smoothstep(0.35, 0.7, fbm(H, W, 50, seed + 6, 2))
    wipe = smoothstep(0.45, 0.9, across) * smoothstep(0.6, 1.4, streaks)
    blood_band = np.maximum(edge_line, wipe * 0.8) * along
    bh = cv2.GaussianBlur(blood_band, (0, 0), 0.6) * 0.35
    b_rgb, _ = shade_liquid(bh, np.where(bh > 0.02, -3.0, 3.0).astype(F), gloss=0.5, strip=0.0,
                            absorb=DRIED_ABSORB, floor=0.55)
    b_a = smoothstep(0.03, 0.12, bh) * 0.9
    blade_rgb = blade_rgb * (1 - b_a[..., None]) + b_rgb * b_a[..., None]

    # --- manico: polimero nero, sezione cilindrica, grana fine
    hc = np.clip((y - hy0) / (hy1 - hy0), 0, 1)
    grain = cv2.GaussianBlur(rng(seed + 9).random((H, W)).astype(F), (0, 0), 0.6)
    hh = np.sqrt(np.clip(1 - (2 * hc - 1) ** 2, 0, 1)) + (grain - 0.5) * 0.012
    nh = normals(hh * 30, 1.0)
    ndl = np.clip((nh * LIGHT).sum(2), 0, 1)
    ndh = np.clip((nh * HALF).sum(2), 0, 1)
    handle_rgb = np.array([0.045, 0.048, 0.052], F) * (0.5 + 0.9 * ndl)[..., None]
    handle_rgb += ((ndh ** 30) * 0.22 + (ndh ** 160) * 0.30)[..., None]
    # rivetti
    for rx in (90.0, 160.0, 230.0):
        d = np.hypot(x - rx, y - 75)
        m = smoothstep(7.5, 6.3, d)
        hr = np.sqrt(np.clip(1 - (d / 7.0) ** 2, 0, 1))
        nr = normals(hr * 9, 1.0)
        rv = steel * env_studio(nr)[..., None] + ((np.clip((nr * HALF).sum(2), 0, 1) ** 60) * 1.0)[..., None]
        handle_rgb = handle_rgb * (1 - m[..., None]) + rv * m[..., None]
    # --- guardia: acciaio lucido arrotondato
    gc = np.clip((x - 284) / 28, 0, 1)
    gh = np.sqrt(np.clip(1 - (2 * gc - 1) ** 2, 0, 1))
    ng = normals(gh * 22, 1.0)
    guard_rgb = steel * env_studio(ng)[..., None] + ((np.clip((ng * HALF).sum(2), 0, 1) ** 80) * 0.8)[..., None]

    rgb = blade_rgb * blade[..., None]
    a = blade.copy()
    for part_rgb, m in ((handle_rgb, handle), (guard_rgb, bolster)):
        rgb = rgb * (1 - m[..., None]) + part_rgb * m[..., None]
        a = np.maximum(a, m)
    rgb = np.where(a[..., None] > 1e-4, rgb / np.maximum(a[..., None], 1e-4) * np.minimum(a[..., None] * 1e4, 1), 0)
    save_rgba(rgb, a, out / "knife.png")


# ---------------------------------------------------------------- vetrino
def render_slide(out: Path, W=560, H=190, seed=21):
    y, x = np.mgrid[0:H, 0:W].astype(F)
    m = 6.0
    box = np.maximum(np.abs(x - W / 2) - (W / 2 - m), np.abs(y - H / 2) - (H / 2 - m))
    inside = smoothstep(0.8, -0.8, box)
    edge = smoothstep(-5.5, -1.5, box) * inside                    # spessore del vetro visto di bordo
    # riflesso diagonale ampio, molto tenue
    diag = (x * 0.55 - y) / W
    streak = np.exp(-((diag - 0.12) / 0.06) ** 2) * 0.22 + np.exp(-((diag + 0.2) / 0.02) ** 2) * 0.18
    # etichetta smerigliata a sinistra
    lab = smoothstep(0.8, -0.8, np.maximum(np.abs(x - 72) - 58, np.abs(y - H / 2) - (H / 2 - 14)))
    frost = 0.86 + 0.1 * fbm(H, W, 3, seed, 3)
    # vetrino coprioggetto (quadrato) con lo striscio di sangue
    cs = smoothstep(0.8, -0.8, np.maximum(np.abs(x - 345) - 74, np.abs(y - H / 2) - 74))
    cs_edge = smoothstep(-3, -0.5, np.maximum(np.abs(x - 345) - 74, np.abs(y - H / 2) - 74)) * cs
    # striscio: goccia schiacciata, sottile e irregolare
    d = np.hypot((x - 342) / 1.12, y - H / 2 - 1)
    blob = d - (36 + 5 * (fbm(H, W, 46, seed + 4, 2) - 0.5) * 2)
    blob = cv2.GaussianBlur(blob, (0, 0), 1.0)
    ring = np.exp(-((blob + 3.0) / 2.6) ** 2) * 0.35             # anello di essiccazione
    sh = smoothstep(0, -5, blob) * 0.30 + dome(blob, 22) * 0.08 + ring
    b_rgb, b_a = shade_liquid(sh, blob, gloss=0.25, thick_scale=1.0, strip=0.0, absorb=DRIED_ABSORB, floor=0.5)

    glass = np.array([0.82, 0.90, 0.92], F)
    rgb = np.broadcast_to(glass, (H, W, 3)).copy()
    a = inside * 0.10 + edge * 0.55 + streak * inside + cs_edge * 0.18
    # etichetta
    rgb = rgb * (1 - lab[..., None]) + (np.array([0.93, 0.94, 0.93], F) * frost[..., None]) * lab[..., None]
    a = np.maximum(a, lab * 0.96)
    # sangue sotto il coprioggetto (il vetro sopra lo schiarisce appena)
    b_a = b_a * 0.95
    rgb = rgb * (1 - b_a[..., None]) + (b_rgb * 0.92 + 0.04) * b_a[..., None]
    a = np.maximum(a, b_a)
    # bordo lucido in alto a sinistra, scuro in basso a destra
    rim = edge * (0.6 + 0.4 * smoothstep(H * 0.7, 0, y)) * smoothstep(W * 0.9, 0, x)
    rgb = rgb + (rim * 0.45 + streak * inside * 0.6)[..., None]
    a = np.clip(a * inside, 0, 1)
    save_rgba(rgb, a, out / "slide.png")


# ---------------------------------------------------------------- telo di plastica
def render_plastic(out: Path, W=1920, H=1080, seed=31):
    """teli di plastica appesi: grandi pieghe con spigoli vivi che catturano la luce, il resto trasparente"""
    r = rng(seed)
    S = 2                                                        # calcolo a metà risoluzione
    h_, w_ = H // S, W // S
    y, x = np.mgrid[0:h_, 0:w_].astype(F)
    hgt = np.zeros((h_, w_), F)
    for _ in range(16):
        x0 = r.uniform(-0.05, 1.05) * w_
        slope = r.normal(0, 0.18)
        sway = r.uniform(8, 30) * np.sin(y / r.uniform(90, 220) + r.uniform(0, 6.28))
        cx = x0 + slope * y + sway
        width = r.uniform(25, 90) * (0.7 + 0.6 * y / h_)
        amp = r.uniform(0.5, 1.0)
        t = (x - cx) / width
        if r.random() < 0.5:
            hgt += amp * np.exp(-t ** 2)                         # piega morbida
        else:
            hgt += amp * np.clip(1 - np.abs(t), 0, 1) ** 1.6     # piega con spigolo
    wrink = cv2.GaussianBlur(fbm(h_, w_, 60, seed + 2, 3), (0, 0), sigmaX=6, sigmaY=26)
    hgt += (wrink - 0.5) * 0.9
    n = normals(cv2.GaussianBlur(hgt, (0, 0), 1.2) * 14.0, 1.0)
    ndh = np.clip((n * HALF).sum(2), 0, 1)
    sheen = (ndh ** 140) * 1.0 + (ndh ** 30) * 0.10
    sheen += softbox(n, cx=-0.2, cy=-0.25, w=0.05, h=0.35, soft=0.05) * 0.35
    fres = (1 - np.clip(n[..., 2], 0, 1)) ** 2 * 0.35
    light_fall = 0.45 + 0.55 * smoothstep(h_ * 1.1, 0, y) * smoothstep(w_ * 1.3, w_ * 0.05, x)
    a = np.clip((sheen + fres) * light_fall + 0.03, 0, 0.85)
    a = cv2.resize(a, (W, H), interpolation=cv2.INTER_CUBIC)
    rgb = np.broadcast_to(np.array([0.82, 0.89, 0.93], F), (H, W, 3))
    save_rgba(rgb, a, out / "plastic.png")


RENDERERS = {"drips": render_drips, "drop": render_drop, "knife": render_knife,
             "slide": render_slide, "plastic": render_plastic}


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
