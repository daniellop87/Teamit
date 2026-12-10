"""Genera los iconos de Teamit (aplicación de Windows y panel web) a partir de un único dibujo.

Uso:  python3 install/windows/app/hacer-iconos.py      (necesita Pillow)

El dibujo es el de Teamit de escritorio (desktop/icons/icon.png) y el de public/icon.svg: un cuadrado teja de esquinas
redondeadas con un punto claro en el centro (el punto de presencia). Es el único icono de Teamit: el de Teamit.exe, el del
icono junto al reloj, el del instalador, los accesos directos, la ficha de desinstalación y el de la página web.
Los ficheros generados se guardan en el repositorio; solo hay que volver a ejecutarlo si cambia el dibujo.
"""
from pathlib import Path

from PIL import Image, ImageDraw

RAIZ = Path(__file__).resolve().parents[3]
TEJA = (194, 65, 12, 255)    # #C2410C
CREMA = (255, 247, 240, 255)  # #FFF7F0


def dibujo(lado: int) -> Image.Image:
    """El icono a `lado` píxeles, dibujado a 4x y reducido para que los bordes queden suaves."""
    n = lado * 4
    img = Image.new('RGBA', (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    u = n / 512  # el dibujo está pensado sobre una rejilla de 512
    d.rounded_rectangle([0, 0, n - 1, n - 1], radius=112 * u, fill=TEJA)
    d.ellipse([170 * u, 170 * u, 342 * u, 342 * u], fill=CREMA)  # el punto de presencia
    return img.resize((lado, lado), Image.LANCZOS)


def main() -> None:
    publico = RAIZ / 'public'
    app = RAIZ / 'install' / 'windows' / 'app'
    dibujo(192).save(publico / 'icon-192.png', optimize=True)
    dibujo(512).save(publico / 'icon-512.png', optimize=True)
    base = dibujo(256)
    base.save(publico / 'favicon.ico', sizes=[(16, 16), (32, 32), (48, 48)])
    tallas = [(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]
    base.save(app / 'teamit.ico', sizes=tallas)
    print('Iconos generados.')


if __name__ == '__main__':
    main()
