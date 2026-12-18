#!/usr/bin/env python3
"""
render_kit.py — pezzi comuni ai render procedurali dei temi (v27).

Si appoggia a render_dexter.py (rumore, normali, luce, liquidi, ambiente da studio) e aggiunge
quello che serve agli altri temi: poligoni con antialiasing, tubi (fili, corde, cerchi metallici),
metallo con ruggine, vetro con liquido, sfere illuminate (pianeti, lune), luce emessa (bagliori,
ologrammi) e sagome con foschia (paesaggi di sfondo).

Convenzioni: luce principale dall'alto a sinistra (LIGHT), colori lineari 0..1, alpha 0..1.
Le immagini che emettono luce si salvano già premoltiplicate sul nero e si usano con
mix-blend-mode: screen, oppure così come sono (il nero diventa trasparente).
"""
from __future__ import annotations

import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from render_dexter import (  # noqa: E402,F401
    DRIED_ABSORB, F, HALF, LIGHT, dome, env_studio, fbm, liquid_volume, normals, rng,
    save_rgba, shade_liquid, smin, smoothstep, softbox, value_noise,
)


def grid(h, w):
    y, x = np.mgrid[0:h, 0:w].astype(F)
    return y, x


def poly_mask(h, w, pts, ss=4):
    """copertura antialiasata di un poligono (punti in px)"""
    big = np.zeros((h * ss, w * ss), np.uint8)
    p = np.round(np.asarray(pts, np.float64) * ss).astype(np.int32)
    cv2.fillPoly(big, [p], 255, lineType=cv2.LINE_AA)
    return cv2.resize(big, (w, h), interpolation=cv2.INTER_AREA).astype(F) / 255.0


def seg_dist(x, y, x0, y0, x1, y1):
    """distanza dal segmento e posizione lungo il segmento (0..1)"""
    dx, dy = x1 - x0, y1 - y0
    L2 = dx * dx + dy * dy + 1e-6
    t = np.clip(((x - x0) * dx + (y - y0) * dy) / L2, 0, 1)
    return np.hypot(x - (x0 + t * dx), y - (y0 + t * dy)), t


def tube(d, r):
    """sezione di un tubo: altezza 0..r (cilindro visto dall'alto)"""
    return np.sqrt(np.clip(1 - (d / r) ** 2, 0, 1)) * r


def zmerge(hs):
    """unisce più campi di altezza tenendo quello più alto (fili che passano sopra/sotto)"""
    out = hs[0]
    for h in hs[1:]:
        out = np.maximum(out, h)
    return out


def shade_metal(height, base=(0.72, 0.74, 0.76), strength=1.0, rough=0.0, spec_pow=70, env_gain=1.0):
    """metallo: riflesso dello studio + speculare; rough sporca il riflesso"""
    n = normals(height, strength)
    env = env_studio(n) * env_gain
    ndh = np.clip((n * HALF).sum(2), 0, 1)
    ndl = np.clip((n * LIGHT).sum(2), 0, 1)
    b = np.asarray(base, F)
    rgb = b * (env * (1 - rough) + ndl * 0.55 * rough + 0.05)[..., None]
    rgb += ((ndh ** spec_pow) * (0.8 - 0.6 * rough))[..., None]
    return rgb, n


def rust_mix(rgb, mask, seed=3):
    """ruggine a chiazze sopra il metallo"""
    h, w = mask.shape
    tone = fbm(h, w, 6, seed, 3)
    rust = np.dstack([0.30 + 0.18 * tone, 0.13 + 0.07 * tone, 0.06 + 0.03 * tone]).astype(F)
    m = np.clip(mask, 0, 1)[..., None]
    return rgb * (1 - m) + rust * m


def shade_diffuse(height, albedo, strength=1.0, ambient=0.35, gloss=0.0, spec_pow=40):
    """materiale opaco (carta, legno, stoffa, cemento) con un filo di lucido opzionale"""
    n = normals(height, strength)
    ndl = np.clip((n * LIGHT).sum(2), 0, 1)
    ndh = np.clip((n * HALF).sum(2), 0, 1)
    a = np.asarray(albedo, F)
    if a.ndim == 1:
        a = a[None, None, :]
    rgb = a * (ambient + (1 - ambient) * ndl)[..., None] + ((ndh ** spec_pow) * gloss)[..., None]
    return rgb, n


def sphere(h, w, cx, cy, r):
    """normali e maschera di una sfera vista di fronte"""
    y, x = grid(h, w)
    dx, dy = (x - cx) / r, (y - cy) / r
    d2 = dx * dx + dy * dy
    inside = smoothstep(1.0 + 1.5 / r, 1.0 - 1.5 / r, np.sqrt(d2))
    nz = np.sqrt(np.clip(1 - d2, 0, 1))
    n = np.dstack([dx, dy, nz]).astype(F)
    return n, inside, d2


def glow(mask, sigma, gain=1.0):
    """alone morbido attorno a una forma luminosa"""
    return cv2.GaussianBlur(mask.astype(F), (0, 0), sigma) * gain


def emit(rgb, alpha_hint=None):
    """immagine di luce su nero -> RGBA con alpha = luminanza (per i bagliori senza blend)"""
    lum = np.clip(rgb.max(axis=2), 0, 1)
    a = lum if alpha_hint is None else np.maximum(lum, alpha_hint)
    col = np.where(a[..., None] > 1e-4, rgb / np.maximum(a[..., None], 1e-4), 0)
    return np.clip(col, 0, 1), np.clip(a, 0, 1)


def glass_vessel(h, w, outline_mask, liquid_mask, liquid_rgb, glow_rgb=None, seed=5):
    """vetro trasparente con liquido dentro: bordi e riflessi pieni, centro quasi invisibile.
    outline_mask: sagoma del contenitore (0..1); liquid_mask: dove c'è liquido."""
    y, x = grid(h, w)
    inside = (outline_mask > 0.5).astype(np.uint8)
    d = cv2.distanceTransform(inside, cv2.DIST_L2, 5).astype(F)
    edge = smoothstep(7.0, 1.0, d) * outline_mask                    # spessore del vetro di bordo
    thick = np.clip(d / 26.0, 0, 1)
    hgt = np.sqrt(1 - (1 - thick) ** 2) * 20                          # sezione arrotondata
    n = normals(hgt, 1.0)
    ndh = np.clip((n * HALF).sum(2), 0, 1)
    spec = (ndh ** 120) * 1.2
    box = softbox(n, cx=-0.35, cy=-0.1, w=0.06, h=0.5, soft=0.06) * 0.7
    rgb = np.broadcast_to(np.array([0.80, 0.90, 0.92], F), (h, w, 3)).copy()
    a = outline_mask * 0.07 + edge * 0.6 + (spec + box) * outline_mask
    # liquido: colore proprio, più scuro verso i bordi, menisco lucido in alto
    lm = liquid_mask
    ld = cv2.distanceTransform((lm > 0.5).astype(np.uint8), cv2.DIST_L2, 5).astype(F)
    depth = smoothstep(0, 22, ld)
    lrgb = np.asarray(liquid_rgb, F)
    noise = fbm(h, w, 14, seed, 3)
    liquid = lrgb * (0.55 + 0.45 * depth + 0.2 * (noise - 0.5))[..., None]
    top = np.where(lm > 0.5, y, 1e9).min(axis=0)
    menisc = np.exp(-((y - top[None, :]) / 1.8) ** 2) * (lm > 0.02)
    liquid += (menisc * 0.8)[..., None] * np.array([0.9, 1.0, 0.9], F)
    rgb = rgb * (1 - lm[..., None]) + liquid * lm[..., None]
    a = np.maximum(a, lm * 0.92)
    # bollicine
    r = rng(seed + 11)
    for _ in range(14):
        ys, xs = np.nonzero(lm > 0.9)
        if len(ys) == 0:
            break
        i = r.integers(0, len(ys))
        br = r.uniform(1.6, 4.2)
        bd = np.hypot(x - xs[i], y - ys[i])
        ring = smoothstep(br, br - 1.0, bd) * smoothstep(br - 2.2, br - 1.2, bd)
        rgb += (ring * 0.6)[..., None]
    # riflessi del vetro sopra a tutto
    hl = np.clip(spec + box + edge * 0.35, 0, 1.5) * outline_mask
    rgb = rgb + hl[..., None] * 0.9
    if glow_rgb is not None:
        g = glow(lm, 18, 0.55)
        a = np.maximum(a, g * (1 - outline_mask * 0.0))
        rgb = np.where((lm < 0.05)[..., None] & (outline_mask < 0.05)[..., None], np.asarray(glow_rgb, F), rgb)
    return rgb, np.clip(a, 0, 1)


def silhouette_layer(mask, color, rim_color=None, rim_from=(-1, -1), rim_w=3.0, rim_gain=0.6):
    """sagoma piatta con un filo di luce sul bordo rivolto alla sorgente"""
    h, w = mask.shape
    rgb = np.broadcast_to(np.asarray(color, F), (h, w, 3)).copy()
    if rim_color is not None:
        dx, dy = rim_from
        M = np.float32([[1, 0, dx * rim_w], [0, 1, dy * rim_w]])
        shifted = cv2.warpAffine(mask, M, (w, h), borderMode=cv2.BORDER_REPLICATE)
        rim = cv2.GaussianBlur(np.clip(mask - shifted, 0, 1), (0, 0), 0.8) * rim_gain
        rgb = rgb + rim[..., None] * np.asarray(rim_color, F)
    return rgb


def over(dst_rgb, dst_a, src_rgb, src_a):
    """composizione 'sopra' con alpha non premoltiplicato"""
    sa = src_a[..., None]
    da = dst_a[..., None]
    out_a = sa + da * (1 - sa)
    out = (src_rgb * sa + dst_rgb * da * (1 - sa)) / np.maximum(out_a, 1e-5)
    return out, out_a[..., 0]
