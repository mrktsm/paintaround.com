# Dive headings

The compass bearing of each photo's middle, for the dive from the map (client/src/explore/dive.ts).

1. `heading.py`: the photo's ground seen from above (a flat floor: depth only says what is ground)
   against Esri's satellite picture, every heading and GPS offset scored.
2. `orient.py`: the streets' direction, from both pictures' edge directions (good to a half turn).
3. `sun.py`: the sun's bearing from the photo's time and place, against where the photo's light puts it
   (finalize.py's fit, saved as `sun` in meta.json).
4. `final.py ID...`: the street direction, the side by the sun when it's up and the fit is good, else
   by the ground's match. Indoors only the street direction (the building hides the room).

Needs each place's dive.f32 in `dive/<id>/`, `places.json` (id -> lat, lon) and the metas in `../metas`.
Checked against the seven Palermo places lined up by eye: the street direction within about 8°.
