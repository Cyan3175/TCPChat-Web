#!/usr/bin/env python3
"""Generate the iOS home-screen and monochrome web-app icons for TCP Chat.

Why this exists
---------------
The base favicon set (scripts/make-favicons.py) is made from the desktop app
icon with its rounded, transparent corners kept. That is right for a browser
tab but wrong for a Home Screen icon:

  * Apple asks for a square, fully opaque 180x180 apple-touch-icon. iOS applies
    its own rounded mask; transparent areas are filled with black and confuse
    the automatic dark / tinted / clear ("Liquid Glass") icon appearances that
    iOS 18+ derives from the artwork. So the install icons are re-cut here as
    full-bleed opaque squares, which is the only icon lever a web app has on
    those modes (see the comment in web/index.html).
  * The manifest also gets a purpose:"monochrome" icon set (transparent
    background, single solid colour glyph, 10% safe padding). iOS ignores it
    today, but platforms that implement themed/monochrome icons use it, and it
    is the artwork an OS would want if the appearance API ever reaches the web.

Run with the bundled Python (Pillow is installed there):
    <python> scripts/make-ios-icons.py

Run this *after* scripts/make-favicons.py: the older script still re-cuts
apple-touch-icon / icon-192 / icon-512 from the rounded source (the transparent
corners are wanted for the tab icons it also writes), so it puts the pre-rounded
install artwork back. The two scripts could be merged, but make-favicons.py also
owns the tab-icon files that this one deliberately leaves untouched.
"""

from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "renderer" / "assets" / "icon.png"
WEB = ROOT / "web"
PREVIEW = ROOT / ".shots" / "tmp" / "webui-ipad"


def load_source() -> np.ndarray:
    icon = Image.open(SOURCE).convert("RGBA")
    if icon.size != (256, 256):
        icon = icon.resize((256, 256), Image.LANCZOS)
    return np.array(icon)


def full_bleed_rgba(src: np.ndarray) -> Image.Image:
    """Re-cut the rounded tile as a clean, fully opaque square.

    The desktop icon is a rounded square with a diagonal linear gradient (plus
    a slight vignette baked into its edge) and a white chat bubble. iOS applies
    its own rounded mask, so a Home Screen icon has to be a full square with no
    transparency; the cleanest way is to fit the tile's gradient from the opaque
    pixels, repaint a square with it, and composite the white glyph back on top
    from its measured coverage. The rendered result has no corner seams, which a
    nearest-colour or extrapolated fill leaves behind.
    """
    h, w = src.shape[:2]
    rgb = src[:, :, :3].astype(np.float64)
    alpha = src[:, :, 3]
    lum = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]

    # Fit the tile gradient on opaque, non-glyph pixels (normalised coordinates
    # so the square can be painted at any output size).
    tile = (alpha >= 240) & (lum < 170)
    ys, xs = np.where(tile)
    a = np.stack([xs / w, ys / h, np.ones_like(xs, dtype=np.float64)], axis=1)
    grid_y, grid_x = np.mgrid[0:h, 0:w]
    grid = np.stack([grid_x / w, grid_y / h, np.ones_like(grid_x, dtype=np.float64)], axis=-1)
    tile_rgb = np.empty_like(rgb)
    for channel in range(3):
        coeffs, *_ = np.linalg.lstsq(a, rgb[ys, xs, channel], rcond=None)
        tile_rgb[:, :, channel] = np.clip(grid @ coeffs, 0, 255)
    tile_lum = 0.2126 * tile_rgb[:, :, 0] + 0.7152 * tile_rgb[:, :, 1] + 0.0722 * tile_rgb[:, :, 2]

    # Coverage of the white glyph against the tile it sits on; the threshold
    # band drops the tile's own vignette noise while keeping the anti-aliased
    # bubble edge.
    raw = (lum - tile_lum) / np.maximum(255.0 - tile_lum, 1.0)
    coverage = np.clip((raw - 0.35) / 0.5, 0.0, 1.0)

    # Repaint at 4x the source resolution for a crisp downscale afterwards.
    out = 1024
    tile_img = Image.fromarray(tile_rgb.astype(np.uint8), "RGB").resize((out, out), Image.LANCZOS)
    cov = Image.fromarray((coverage * 255).astype(np.uint8), "L").resize((out, out), Image.LANCZOS)
    white = Image.new("RGBA", (out, out), (255, 255, 255, 255))
    full = Image.new("RGBA", (out, out), (0, 0, 0, 0))
    full.paste(white, (0, 0), cov)
    result = Image.alpha_composite(tile_img.convert("RGBA"), full)
    return result


def glyph_mask(src: np.ndarray) -> np.ndarray:
    """The white chat bubble as a solid silhouette.

    The bubble is white on a blue tile; the three dots are blue holes in it.
    Threshold on luminance, then flood-fill the outside so the dot holes are
    filled and the result is one solid single-colour shape.
    """
    rgb = src[:, :, :3].astype(np.float64)
    alpha = src[:, :, 3]
    lum = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
    mask = (alpha > 128) & (lum > 200)

    h, w = mask.shape
    outside = np.zeros_like(mask, dtype=bool)
    queue = deque()
    for x in range(w):
        for y in (0, h - 1):
            if not mask[y, x] and not outside[y, x]:
                outside[y, x] = True
                queue.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if not mask[y, x] and not outside[y, x]:
                outside[y, x] = True
                queue.append((y, x))
    while queue:
        y, x = queue.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and not mask[ny, nx] and not outside[ny, nx]:
                outside[ny, nx] = True
                queue.append((ny, nx))
    return mask | (~mask & ~outside)


def monochrome_image(mask: np.ndarray, size: int, color=(0, 0, 0, 255)) -> Image.Image:
    """Centre the glyph at 80% of the canvas (10% safe padding each side)."""
    ys, xs = np.where(mask)
    glyph = mask[ys.min() : ys.max() + 1, xs.min() : xs.max() + 1]
    src = Image.fromarray((glyph * 255).astype(np.uint8), "L")
    target = int(round(size * 0.8))
    scale = min(target / src.width, target / src.height)
    resized = src.resize(
        (max(1, int(round(src.width * scale))), max(1, int(round(src.height * scale)))),
        Image.LANCZOS,
    )
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    solid = Image.new("RGBA", resized.size, color)
    solid.putalpha(resized)
    canvas.paste(solid, ((size - resized.width) // 2, (size - resized.height) // 2), solid)
    return canvas


def monochrome_svg() -> str:
    """The same solid bubble as the PNG set, from the favicon's vector path."""
    # favicon.svg's bubble path, in its 256x256 viewBox, scaled to 80% around
    # the centre so the glyph keeps the same 10% safe padding as the PNGs.
    bubble = (
        "M128 50c-45.6 0-82.5 30.9-82.5 69 0 21.8 12.2 41.2 31.2 53.7-2.1 "
        "13.7-10 25.5-21.5 32.8-2.7 1.7-1.6 5.9 1.5 6.2 20.6 2.1 39-6.5 50.9-19.8 "
        "6.6 1.5 13.5 2.2 20.4 2.2 45.6 0 82.5-30.9 82.5-69S173.6 50 128 50z"
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" '
        'role="img" aria-label="TCP Chat">\n'
        '  <path fill="#000000" d="' + bubble + '"/>\n'
        "</svg>\n"
    )


def main() -> None:
    src = load_source()
    bleed = full_bleed_rgba(src)

    # Home Screen tile (iOS) and install icons: square, opaque, no transparency.
    # RGB on purpose: Apple's guidance is "no transparency", and an opaque RGBA
    # is accepted but RGB is the unambiguous form (the file carries no alpha
    # channel at all, so no pipeline can fill it with black).
    bleed.resize((180, 180), Image.LANCZOS).convert("RGB").save(WEB / "apple-touch-icon.png", optimize=True)
    bleed.resize((192, 192), Image.LANCZOS).convert("RGB").save(WEB / "icon-192.png", optimize=True)
    bleed.resize((512, 512), Image.LANCZOS).convert("RGB").save(WEB / "icon-512.png", optimize=True)

    # Monochrome / themed icon set: transparent background, solid glyph.
    mask = glyph_mask(src)
    big = monochrome_image(mask, 512)
    big.save(WEB / "icon-monochrome-512.png", optimize=True)
    monochrome_image(mask, 192).save(WEB / "icon-monochrome-192.png", optimize=True)
    (WEB / "icon-monochrome.svg").write_text(monochrome_svg(), encoding="utf-8")

    # Contact sheet for the report: the three appearances these files feed.
    PREVIEW.mkdir(parents=True, exist_ok=True)
    tile = 160
    sheet = Image.new("RGBA", (tile * 4, tile * 2), (255, 255, 255, 255))
    colored = bleed.resize((tile - 16, tile - 16), Image.LANCZOS)
    mono = monochrome_image(mask, tile - 16)

    def paste(img: Image.Image, col: int, row: int, bg: tuple) -> None:
        cell = Image.new("RGBA", (tile, tile), bg)
        cell.alpha_composite(img, ((tile - img.width) // 2, (tile - img.height) // 2))
        sheet.paste(cell, (col * tile, row * tile))

    # Light / dark / tinted (approx) / clear (approx) — the last two are our
    # simulation, not Apple's renderer; they stand in for the appearance modes.
    paste(colored, 0, 0, (255, 255, 255, 255))
    paste(colored, 1, 0, (28, 28, 30, 255))
    tinted = Image.new("RGBA", colored.size, (0, 0, 0, 0))
    tinted.alpha_composite(colored)
    gray = tinted.convert("L").convert("RGBA")
    gray.putalpha(colored.getchannel("A"))
    tint_layer = Image.new("RGBA", colored.size, (214, 214, 220, 255))
    tinted_sim = Image.blend(Image.new("RGBA", colored.size, (64, 64, 72, 255)), gray, 0.55)
    tinted_sim.putalpha(colored.getchannel("A"))
    paste(tinted_sim, 2, 0, (214, 214, 220, 255))
    clear_bg = Image.new("RGBA", colored.size, (120, 140, 180, 60))
    clear = Image.blend(tinted_sim, clear_bg, 0.55)
    paste(clear, 3, 0, (90, 110, 150, 255))

    # Second row: the monochrome asset on light, dark, tinted, and at 48 px.
    paste(mono, 0, 1, (255, 255, 255, 255))
    paste(mono, 1, 1, (28, 28, 30, 255))
    tint_mono = Image.new("RGBA", mono.size, (0, 0, 0, 0))
    tint_mono.alpha_composite(mono)
    blue = Image.new("RGBA", mono.size, (77, 107, 254, 255))
    blue.putalpha(mono.getchannel("A"))
    paste(blue, 2, 1, (214, 214, 220, 255))
    tiny = mono.resize((48, 48), Image.LANCZOS)
    paste(tiny, 3, 1, (255, 255, 255, 255))
    sheet.save(PREVIEW / "icons-appearance-sheet.png", optimize=True)

    print(
        "wrote",
        *[
            WEB / name
            for name in (
                "apple-touch-icon.png",
                "icon-192.png",
                "icon-512.png",
                "icon-monochrome.svg",
                "icon-monochrome-192.png",
                "icon-monochrome-512.png",
            )
        ],
        "and",
        PREVIEW / "icons-appearance-sheet.png",
    )
    print("monochrome glyph bbox in source:", np.where(mask)[1].min(), np.where(mask)[1].max(),
          np.where(mask)[0].min(), np.where(mask)[0].max())


if __name__ == "__main__":
    main()
