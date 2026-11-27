"""Generate the TCP Chat favicon set from the existing app icon.

Run with the bundled Python (Pillow is installed there):
    <python> scripts/make-favicons.py

The PNG/ICO files are exact downscales of renderer/assets/icon.png; favicon.svg
is the same design redrawn as vectors so the tab icon stays crisp at any size.
"""

from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "renderer" / "assets" / "icon.png"
WEB = ROOT / "web"

icon = Image.open(SOURCE).convert("RGBA")
if icon.size != (256, 256):
    icon = icon.resize((256, 256), Image.LANCZOS)

# PNG favicon for browsers that do not take SVG.
icon.resize((32, 32), Image.LANCZOS).save(WEB / "favicon-32.png", optimize=True)
# iOS home-screen tile.
icon.resize((180, 180), Image.LANCZOS).save(WEB / "apple-touch-icon.png", optimize=True)
# Manifest icons: browsers that offer "install app" want 192 and 512. The
# source is 256 px, so the 512 is an upscale — it is a flat-coloured tile, so
# LANCZOS keeps it clean, and the SVG entry in the manifest covers vector use.
icon.resize((192, 192), Image.LANCZOS).save(WEB / "icon-192.png", optimize=True)
icon.resize((512, 512), Image.LANCZOS).save(WEB / "icon-512.png", optimize=True)
# Legacy multi-size icon.
icon.save(WEB / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])

favicon_svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" role="img" aria-label="TCP Chat">
  <defs>
    <linearGradient id="tile" x1="32" y1="16" x2="232" y2="248" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#3f80e0"/>
      <stop offset="1" stop-color="#2559b6"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="58" fill="url(#tile)"/>
  <path fill="#ffffff" d="M128 50c-45.6 0-82.5 30.9-82.5 69 0 21.8 12.2 41.2 31.2 53.7-2.1 13.7-10 25.5-21.5 32.8-2.7 1.7-1.6 5.9 1.5 6.2 20.6 2.1 39-6.5 50.9-19.8 6.6 1.5 13.5 2.2 20.4 2.2 45.6 0 82.5-30.9 82.5-69S173.6 50 128 50z"/>
  <circle cx="89" cy="122" r="10.5" fill="#2f6ccc"/>
  <circle cx="128" cy="122" r="10.5" fill="#2f6ccc"/>
  <circle cx="167" cy="122" r="10.5" fill="#2f6ccc"/>
</svg>
"""
(WEB / "favicon.svg").write_text(favicon_svg, encoding="utf-8")

print(
    "wrote",
    WEB / "favicon.svg",
    WEB / "favicon-32.png",
    WEB / "favicon.ico",
    WEB / "apple-touch-icon.png",
    WEB / "icon-192.png",
    WEB / "icon-512.png",
)
