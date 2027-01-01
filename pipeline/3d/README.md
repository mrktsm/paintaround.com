# 3D data

A place with 3D data has a folder `client/public/deep-layers/<id>/` with

- `distance.f32`: how far away everything is. 2048 × 1024 32-bit floats; 0 is sky. `dive.f32` is a small one for
  diving in from the map.
- `surface-….f16`: the light, with the surfaces' own pattern still in it. 2048 × 1024 × 3 16-bit floats (linear
  RGB). Its file name is in `client/src/data/paint-materials.json`.
- `opaque-clay2.png` and `-tint.png`: what takes that pattern out again, so paint is lit but nothing shows through it.
  `opaque.png` is an older one, used where these are missing.
- `material.png`, `albedo.jpg`: what each surface is (stone, metal, leaves, …) and its own colour. Only the scripts
  here use these.
- `surfaces.pack`, `light.pack`: what the site downloads, made from the files above and the photo: where surfaces
  are and which way they face, and the light on them (2 MB instead of 24).

Without the folder, strokes in that place are flat. Everything else works.

## Making it

On a machine with an NVIDIA GPU. The photos are the 4096 px ones from `client/public/panorama-pool`. First the base,
enough to draw on surfaces, about 25 seconds per place plus the lighting:

```sh
bash pod_setup.sh                                        # once: libraries and models
python batch_view_lighting.py PHOTOS LIGHT               # the lighting of 14 views per place
python build_layers.py PHOTOS LIGHT OUT REPOS            # depth, sky, and everything put together
```

Then copy `OUT` to `client/public/deep-layers` and run `node pipeline/3d/add-to-catalog.mjs OUT`.

Last, make the two `.pack` files. Run this again whenever a place's files change. Where they're missing the site
works everything out from the files themselves as the place opens, which takes seconds.

```sh
node scripts/pack-layers.ts client/public/deep-layers client/public/panorama-pool
```

What the site uses goes further. Each script's first lines say what it does, why, and how to run it:

1. `sharp_depth.py`: much sharper depth, from [MoGe-2](https://github.com/microsoft/MoGe) on 82 narrow views.
2. `batch_materials.py`: what each surface is, and its colour.
3. `finalize.py`: puts these together with the base above, and makes `opaque.png` (`bake_photo_light.py`).
4. The clay picture: [Qwen-Image-Edit](https://huggingface.co/Qwen/Qwen-Image-Edit-2511) repaints the photo as if
   everything were matte white clay, which keeps the light and drops every pattern (`opaque-clay.png`).
5. `bake_clay_strength.py`: makes the clay's light as strong as the photo's (`opaque-clay2.png`).

About the base:

- Depth comes from [DA360](https://github.com/Insta360-Research-Team/DA360).
- Lighting comes from [Marigold IID Lighting](https://huggingface.co/prs-eth/marigold-iid-lighting-v1-1).
  It works on normal camera views, so `merge_view_lighting.py` evens out their brightness and blends them.
- `sky_mask.py` finds the sky.

The models have their own licenses; look at them before using the data for anything commercial.
