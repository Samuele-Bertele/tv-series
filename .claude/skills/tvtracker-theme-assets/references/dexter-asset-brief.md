# Brief di esempio — tema Dexter

> Stato v26: `plastic`, `drips`, `drop`, `slide`, `knife` sono fatti (render procedurale,
> vedi `assets/themes/dexter/manifest.json`). Restano SVG e aspettano una foto gratuita:
> `tools` (rotolo degli attrezzi) e `slidebox` (scatola dei vetrini). Per i generatori gratuiti
> sostituisci "blood" con "dark red paint" nei prompt.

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
