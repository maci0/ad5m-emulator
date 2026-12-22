#!/bin/sh
# Compresses the raw Blender output into the files the page loads.
# usage: pack.sh RAW_DIR   (run from web/)
set -eu
raw=$1
out=src/scene/model
# The page assigns surfaces by material name, so equal materials stay separate.
bunx @gltf-transform/cli@4.5.1 dedup --materials false "$raw/printer-raw.glb" "$raw/a.glb" >/dev/null
bunx @gltf-transform/cli@4.5.1 weld "$raw/a.glb" "$raw/b.glb" >/dev/null
bunx @gltf-transform/cli@4.5.1 meshopt "$raw/b.glb" "$out/printer.glb" --level high >/dev/null
# Grayscale PNG, because the leak scanner looks into PNG but not into WebP. A
# median removes bake noise and 64 levels are enough under the surface detail.
gray() {
  in=$1; name=$2; shift 2
  [ -f "$raw/$in.png" ] || return 0
  magick "$raw/$in.png" "$@" -statistic median 3x3 +dither -posterize 64 -strip -depth 8 \
    -define png:color-type=0 -define png:exclude-chunks=all \
    -define png:compression-level=9 -define png:compression-filter=5 "$out/$name.png"
}
gray ao-body ao-body -channel R -separate
gray ao-body ao-body-sky -channel G -separate -resize 50%
for g in tool bed elec ground; do gray "ao-$g" "ao-$g" -colorspace Gray; done
ls -la "$out"
