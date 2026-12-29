"""Original Field Station pixel artwork. Run with Python 3 to redraw the PNGs."""
import math
import random
import struct
import zlib
from functools import lru_cache
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[2] / "electron" / "ui" / "assets"


@lru_cache(None)
def rgba(color):
    return bytes.fromhex(color.lstrip("#") + "ff")


class Canvas:
    def __init__(self, w, h):
        self.w, self.h = w, h
        self.rows = [bytearray(w * 4) for _ in range(h)]

    def rect(self, x, y, w, h, color):
        left, right = max(0, int(x)), min(self.w, int(x + w))
        if left >= right:
            return
        stripe = rgba(color) * (right - left)
        for row in self.rows[max(0, int(y)):max(0, int(y + h))]:
            row[4 * left:4 * right] = stripe

    def poly(self, points, color):
        for y in range(min(p[1] for p in points), max(p[1] for p in points)):
            hits = []
            for (ax, ay), (bx, by) in zip(points, points[1:] + points[:1]):
                if min(ay, by) <= y + 0.5 < max(ay, by):
                    hits.append(ax + (y + 0.5 - ay) * (bx - ax) / (by - ay))
            hits.sort()
            for a, b in zip(hits[::2], hits[1::2]):
                left, right = math.ceil(a - 0.5), math.ceil(b - 0.5)
                self.rect(left, y, right - left, 1, color)

    def ellipse(self, cx, cy, rx, ry, color):
        for dy in range(-ry, ry + 1):
            dx = round(rx * math.sqrt(max(0, 1 - (dy / ry) ** 2)))
            self.rect(cx - dx, cy + dy, dx * 2 + 1, 1, color)

    def png(self, width, height):
        def chunk(tag, data):
            return (struct.pack(">I", len(data)) + tag + data
                    + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff))
        # Nearest-neighbor scaling preserves the pixel edges at each OS icon size.
        columns = [4 * (x * self.w // width) for x in range(width)]
        rows = [b"\0" + b"".join(row[x:x + 4] for x in columns) for row in self.rows]
        raw = b"".join(rows[y * self.h // height] for y in range(height))
        header = struct.pack(">2I5B", width, height, 8, 6, 0, 0, 0)
        return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")

    def save(self, name, scale=1):
        (ASSETS / name).write_bytes(self.png(self.w * scale, self.h * scale))


def save_app_icons(canvas):
    icons = Path(__file__).resolve().parent / "icons"
    icons.mkdir(exist_ok=True)
    # Windows requests a 20 px small icon on a 125% display. Supplying it
    # directly keeps the same hard pixel edges as the 16 and 32 px versions.
    win_sizes = (16, 20, 24, 32, 48, 64, 128, 256)
    sizes = win_sizes + (512, 1024)
    images = {size: canvas.png(size, size) for size in sizes}
    (ASSETS / "station.png").write_bytes(images[1024])

    directory = bytearray(struct.pack("<HHH", 0, 1, len(win_sizes)))
    offset = 6 + 16 * len(win_sizes)
    for size in win_sizes:
        length = len(images[size])
        directory.extend(struct.pack("<4B2H2I", size % 256, size % 256, 0, 0, 1, 32, length, offset))
        offset += length
    (icons / "station.ico").write_bytes(directory + b"".join(images[size] for size in win_sizes))

    mac_types = [(b"icp4", 16), (b"icp5", 32), (b"icp6", 64), (b"ic07", 128),
                 (b"ic08", 256), (b"ic09", 512), (b"ic10", 1024)]
    entries = b"".join(tag + struct.pack(">I", 8 + len(images[size])) + images[size]
                       for tag, size in mac_types)
    (icons / "station.icns").write_bytes(b"icns" + struct.pack(">I", 8 + len(entries)) + entries)


def landscape():
    c = Canvas(528, 128)
    rng = random.Random(294)
    # Banded evening sky, with small cloud banks catching the last light.
    sky = [(0, "505377"), (12, "6d6584"), (25, "998098"), (37, "c091a0"),
           (49, "e0a29a"), (61, "f4bb98"), (74, "f5cc9d")]
    for y, color in sky:
        c.rect(0, y, c.w, c.h - y, color)
    for y, color in sky[1:]:
        for _ in range(35):
            c.rect(rng.randrange(c.w), y + rng.choice([-2, -1, 0]), rng.randrange(3, 18), 1, color)
    for x, y in [(212, 10), (252, 18), (321, 7), (379, 13), (485, 11), (506, 21)]:
        c.rect(x, y, 1, 1, "e6d2c2")
    c.ellipse(347, 46, 20, 20, "f1b89a")
    c.ellipse(347, 46, 17, 17, "ffdc9a")
    c.ellipse(347, 45, 15, 15, "ffe9b4")
    for y, w in [(53, 8), (57, 23), (60, 16)]:
        c.rect(325, y, w, 1, "efbd9d")
    for x, y, size in [(55, 21, 54), (154, 37, 54), (233, 18, 37),
                        (305, 32, 23), (379, 19, 51), (451, 35, 37), (502, 12, 25)]:
        c.rect(x - 8, y + 4, size + 11, 1, "d5a6ab")
        c.rect(x, y + 2, size, 2, "d9a9aa")
        c.rect(x + size // 3, y, size // 2, 2, "d6a6aa")
        c.rect(x + size // 2, y + 5, size // 2 + 6, 1, "efb6a5")

    def ridge(points, color):
        c.poly(points + [(c.w, c.h), (0, c.h)], color)

    ridge([(0, 57), (22, 55), (40, 44), (54, 52), (79, 34), (91, 42),
           (106, 38), (131, 56), (152, 54), (181, 33), (206, 50), (219, 43),
           (241, 57), (268, 48), (281, 33), (290, 36), (307, 20), (314, 20),
           (330, 41), (348, 55), (369, 42), (380, 49), (405, 30), (428, 53),
           (451, 39), (480, 60), (498, 42), (528, 56)], "a28caa")
    c.poly([(278, 38), (307, 20), (314, 20), (322, 31), (313, 27),
            (309, 29), (305, 26), (294, 38), (293, 34), (283, 40)], "eac0bd")
    c.poly([(393, 40), (405, 30), (414, 39), (408, 37), (405, 39), (402, 36)], "e0b3b5")
    ridge([(0, 57), (27, 60), (58, 49), (77, 55), (101, 45), (145, 69),
           (179, 50), (191, 51), (208, 34), (223, 48), (230, 49), (250, 67),
           (267, 63), (296, 45), (302, 46), (313, 36), (335, 55), (351, 62),
           (373, 56), (391, 64), (417, 43), (432, 52), (449, 49), (469, 63),
           (499, 48), (528, 64)], "797c99")
    c.poly([(299, 48), (313, 36), (331, 52), (321, 49), (315, 43),
            (313, 49), (309, 45), (303, 51)], "baa0ad")
    ridge([(0, 69), (21, 71), (52, 59), (82, 68), (110, 61), (148, 77),
           (169, 64), (185, 67), (207, 55), (222, 57), (246, 71), (265, 72),
           (291, 61), (309, 62), (328, 70), (354, 66), (374, 69), (401, 58),
           (437, 68), (464, 58), (485, 64), (511, 54), (528, 61)], "586e86")
    # A far tree line is broken by inlets. The lake reflects the sun in short steps.
    c.rect(0, 76, 528, 52, "809799")
    for y, col in [(78, "739298"), (85, "688c92"), (98, "527e85"), (114, "456c78")]:
        c.rect(0, y, 528, 128 - y, col)
    for _ in range(450):
        y = rng.randint(77, 127)
        x = rng.randrange(528)
        c.rect(x, y, rng.randint(2, 13), 1, rng.choice(["829d9f", "688992", "a4aaaa"]))
    for _ in range(97):
        y = rng.randint(76, 117)
        x = int(345 + rng.gauss(0, 5 + (y - 75) * .5))
        c.rect(x, y, rng.randint(2, 13), 1, rng.choice(["e4bba0", "d7b5a1", "c2ada3"]))

    def pine(x, foot, height, shadow, light=None):
        half = max(2, height // 4)
        tip = foot - height
        c.rect(x - 1, tip + 2, 2, height - 1, shadow)
        for start, depth, width in [(0, .45, .50), (.19, .48, .78), (.37, .5, 1)]:
            y = tip + round(start * height)
            end = y + round(depth * height)
            w = max(1, round(half * width))
            c.poly([(x, y), (x + w + 1, end), (x + 1, end - 1),
                    (x - w, end + 1)], shadow)
            if light and w >= 3:
                c.poly([(x, y + 1), (x - w, end), (x - 1, end - 2)], light)

    for a, b, foot in [(0, 128, 80), (154, 240, 76), (267, 316, 77), (378, 528, 77)]:
        c.poly([(a - 6, foot + 1), (a + 9, foot - 3), (b - 12, foot - 4),
                (b + 8, foot), (b + 18, foot + 1)], "48697b")
        for x in range(a, b, 3):
            pine(x, foot - 1, rng.randint(4, 11), "49687a")

    # Exposed rock and a grassy shelf supporting the timber lookout.
    ridge([(0, 109), (19, 106), (41, 111), (66, 108), (96, 120), (129, 124),
           (151, 128), (298, 128), (317, 123), (336, 122), (349, 115), (360, 112),
           (373, 100), (382, 94), (394, 91), (401, 85), (420, 84), (429, 81),
           (447, 83), (461, 77), (483, 80), (498, 74), (528, 73)], "3c5360")
    c.poly([(334, 123), (370, 105), (384, 94), (397, 92), (404, 86), (437, 83),
            (448, 86), (441, 89), (428, 89), (416, 94), (394, 95), (381, 106),
            (369, 107), (359, 117)], "9a9381")
    c.poly([(373, 107), (389, 96), (412, 93), (401, 102), (386, 105),
            (380, 112), (362, 119)], "656f6c")
    for x, y, w in [(398, 96, 12), (384, 106, 6), (410, 91, 8), (363, 117, 5)]:
        c.rect(x, y, w, 1, "a49a80")
    for x in range(459, 528, 4):
        pine(x, rng.randrange(78, 87), rng.randrange(13, 31), "3a6267", "587c75")
    c.poly([(392, 92), (402, 84), (425, 80), (448, 80), (465, 78), (482, 83),
            (447, 86), (422, 85), (407, 88)], "9a9c76")
    c.rect(404, 85, 21, 1, "d0ba8c")

    # Raised, glazed ranger tower: four pilings, cross-braces, shutters, kettle roof.
    dark, wood, honey = "394450", "795d55", "ba8a66"
    for x in [416, 421, 437, 442]:
        c.rect(x, 63, 2, 21, dark)
        c.rect(x, 64, 1, 19, wood)
    for x, step in [(417, 1), (438, -1)]:
        for i in range(16):
            c.rect(x + step * i, 65 + i, 2, 1, honey)
    c.rect(412, 62, 35, 3, dark)
    c.rect(414, 60, 31, 2, honey)
    c.rect(417, 47, 25, 13, dark)
    c.rect(419, 49, 21, 9, wood)
    for x in [420, 426, 432, 437]:
        c.rect(x, 49, 3, 7, "ffd491")
        c.rect(x, 49, 3, 2, "e9ae79")
        c.rect(x, 56, 3, 1, "a76f58")
    c.rect(415, 46, 29, 2, wood)
    c.poly([(411, 46), (417, 42), (425, 36), (433, 36), (448, 46),
            (446, 48), (413, 48)], dark)
    c.poly([(414, 45), (425, 37), (432, 37), (438, 42), (427, 40), (420, 45)], "bb7d68")
    c.rect(420, 44, 20, 1, "946656")
    c.rect(429, 28, 1, 9, dark)
    c.poly([(430, 28), (440, 29), (437, 32), (430, 31)], "edb779")
    for x in range(412, 448, 5):
        c.rect(x, 57, 1, 5, wood)
    c.rect(411, 57, 37, 1, honey)
    c.rect(426, 68, 2, 15, wood)
    c.rect(431, 68, 1, 15, wood)
    for y in range(69, 83, 3):
        c.rect(427, y, 4, 1, honey)

    for x, foot, height in [(382, 99, 17), (398, 92, 18), (452, 91, 25),
                            (468, 91, 38), (485, 94, 32), (510, 91, 47)]:
        pine(x, foot, height, "304d54", "527267")
    ridge([(0, 88), (29, 95), (51, 95), (78, 108), (109, 110), (141, 122),
           (177, 128), (327, 128), (359, 122), (374, 123), (394, 115),
           (408, 114), (429, 102), (449, 101), (468, 94), (491, 95),
           (515, 88), (528, 91)], "2d4851")
    for x in range(0, 123, 8):
        pine(x, min(123, 94 + x // 4), rng.randrange(12, 34), "263e49", "38544f")
    for x, f, h in [(8, 109, 55), (50, 107, 36), (88, 121, 29), (117, 125, 25),
                    (369, 126, 16), (399, 121, 26), (415, 120, 33), (460, 113, 36),
                    (481, 106, 31), (493, 107, 53), (516, 101, 49), (526, 100, 72)]:
        pine(x, f, h, "243b43", "3a5755")
    for _ in range(95):
        x = rng.randint(366, 527)
        y = rng.randint(max(103, 128 - (x - 360) // 4), 127)
        c.rect(x, y, rng.randint(1, 3), 1, rng.choice(["496059", "53665b", "304a4e"]))
    for x, y in [(314, 39), (322, 36), (372, 33), (378, 35), (382, 30)]:
        c.rect(x, y, 2, 1, "655d73")
        c.rect(x + 2, y + 1, 2, 1, "655d73")
        c.rect(x + 4, y, 1, 1, "655d73")
    c.save("lookout.png")


def sprites():
    outline = "25343e"

    # Mossback: a broad, whiskered ground dweller with a fan of leaf plates.
    c = Canvas(36, 36)
    c.poly([(4,21),(2,18),(2,15),(7,16),(9,11),(13,11),(15,8),(19,9),(23,6),
            (26,7),(26,11),(29,11),(30,15),(32,16),(32,20),(35,22),(34,26),
            (30,27),(29,31),(25,31),(24,28),(17,29),(15,32),(11,32),(10,29),
            (6,28),(4,25)], outline)
    c.poly([(4,18),(8,19),(9,14),(15,12),(23,12),(27,14),(30,19),(33,22),
            (32,25),(27,26),(26,29),(24,26),(15,27),(14,30),(12,30),(11,27),
            (7,26),(5,23)], "658b67")
    c.poly([(7,19),(14,16),(25,16),(29,19),(32,23),(28,25),(21,26),(16,24),
            (10,25),(7,23)], "a6c879")
    c.poly([(18,21),(23,19),(27,19),(31,23),(30,25),(24,26),(21,25)], "dce3a0")
    for pts, fill in [
        ([(7,18),(9,12),(11,8),(14,12),(13,16)],"438067"),
        ([(10,15),(12,9),(16,5),(17,5),(18,11),(16,15)],"8bbe70"),
        ([(14,16),(18,9),(24,5),(26,5),(25,11),(21,15)],"548b63"),
        ([(18,13),(21,8),(25,6),(24,10)],"b3d67b"),
        ([(20,16),(24,11),(30,10),(30,12),(26,16)],"79ab69")]:
        c.poly(pts,fill)
    c.rect(22,19,3,3,outline); c.rect(24,19,1,1,"f4f1c2")
    c.rect(30,21,2,2,outline); c.rect(27,25,3,1,"667a5a")
    c.rect(14,22,3,1,"7b9c69"); c.rect(8,23,2,1,"d1d394")
    c.save("main.png")

    # Cinderhorn: a small coal-grey ram with plated copper horns and a wool ruff.
    c = Canvas(36, 36)
    c.poly([(3,20),(6,16),(7,12),(14,10),(18,11),(21,8),(25,6),(30,7),(32,11),
            (32,15),(30,18),(33,21),(33,24),(29,26),(25,26),(24,32),(20,32),
            (19,28),(13,28),(12,32),(8,32),(7,27),(4,27)],outline)
    c.poly([(5,20),(9,16),(17,14),(23,16),(27,22),(24,27),(22,30),(21,26),
            (12,26),(10,30),(9,26),(5,25)],"805e58")
    c.poly([(6,19),(8,14),(16,12),(22,15),(24,18),(21,21),(18,21),(16,24),
            (12,22),(9,24),(8,21),(5,22)],"d58c60")
    c.poly([(6,18),(10,12),(14,12),(16,9),(20,11),(20,14),(16,15),
            (15,18),(12,17),(9,20)],"f7b879")
    c.poly([(19,15),(24,13),(29,16),(29,19),(32,21),(31,24),(26,25),
            (22,23),(20,19)],"a69b91")
    c.poly([(24,20),(27,19),(31,21),(31,23),(27,24)],"e3c59f")
    c.rect(26,17,3,3,outline); c.rect(27,17,1,1,"fff0c8"); c.rect(30,21,2,1,outline)
    c.ellipse(23,12,7,7,outline); c.ellipse(23,12,5,5,"c77c56")
    c.poly([(18,12),(19,8),(23,7),(27,8),(27,10),(23,9),(20,11),(20,14)],"f3b56e")
    c.rect(22,11,4,2,"855849"); c.rect(24,12,2,3,"855849"); c.rect(21,14,3,1,"ffd38e")
    c.rect(6,18,3,1,"ffe1a3"); c.rect(15,20,2,1,"f2ac75")
    c.save("farm-1.png")

    # Brookbill: a long-billed blue wader, balancing on two gold legs.
    c = Canvas(36, 36)
    c.rect(15,24,2,7,outline); c.rect(21,24,2,6,outline)
    c.rect(16,25,1,5,"e6ac72"); c.rect(22,25,1,4,"e6ac72")
    c.rect(13,31,6,1,outline); c.rect(20,30,6,1,outline)
    c.poly([(2,17),(10,17),(15,14),(17,9),(15,6),(21,7),(23,5),(27,7),
            (28,10),(35,12),(34,14),(27,15),(26,20),(23,25),(17,28),
            (10,26),(8,23),(3,24),(5,20)],outline)
    c.poly([(4,18),(12,19),(17,15),(19,10),(18,8),(23,9),(25,7),(27,11),
            (25,15),(25,20),(21,24),(16,26),(11,24),(10,21),(5,22)],"568da4")
    c.poly([(17,14),(19,10),(23,9),(26,10),(25,13),(21,13),(19,16)],"86cccf")
    c.poly([(16,20),(20,17),(23,14),(26,14),(24,20),(21,24),(16,25),
            (14,23)],"e2d8ae")
    c.poly([(4,18),(11,17),(14,14),(20,14),(20,17),(17,20),(9,23),
            (11,20),(5,21)],"477b96")
    c.poly([(8,18),(15,15),(19,15),(15,18),(10,20)],"7cc2c3")
    c.rect(23,10,2,2,outline); c.rect(23,10,1,1,"e3f7da")
    c.poly([(27,11),(34,12),(28,14),(26,14)],"e9b573")
    c.rect(16,22,2,1,"f1e7be")
    c.save("farm-2.png")

    # Cavern snail: an asymmetrical cluster of amethyst grows from its shell.
    c = Canvas(36, 36)
    c.poly([(2,25),(5,22),(5,18),(8,14),(12,13),(13,10),(17,9),(22,13),
            (25,16),(25,21),(28,19),(29,16),(31,16),(31,20),(34,21),(34,25),
            (31,28),(25,30),(13,30),(8,28),(3,28)],outline)
    c.poly([(4,25),(8,22),(15,25),(22,23),(26,23),(29,20),(32,21),(33,24),
            (30,26),(24,28),(13,28),(9,26),(4,27)],"81a3a3")
    c.poly([(13,27),(21,26),(26,24),(30,22),(32,23),(30,25),(23,28),(14,28)],"bad2bb")
    c.rect(29,21,2,2,outline); c.rect(31,17,1,3,"acc7bd")
    c.ellipse(15,19,9,8,outline); c.ellipse(15,19,7,6,"927eaf")
    c.ellipse(15,19,4,4,"655d83"); c.rect(14,17,4,2,"c1a4d4"); c.rect(17,19,2,2,"ac91c2")
    for pts,fill in [
        ([(7,16),(6,9),(9,7),(14,13),(13,17)],"7f71a7"),
        ([(8,10),(9,9),(12,13),(9,14)],"bea8e1"),
        ([(12,14),(12,8),(16,3),(20,6),(19,13),(16,16)],"947ebe"),
        ([(13,9),(16,5),(17,5),(16,13),(14,14)],"d1b9e9"),
        ([(18,15),(20,9),(24,7),(25,10),(23,16)],"8375a8"),
        ([(20,13),(22,9),(24,8),(23,12)],"bba5d5")]:
        c.poly(pts,fill)
    c.rect(10,21,2,1,"b49ac4"); c.rect(24,26,2,1,"dbe0c3")
    c.save("farm-3.png")


def mark():
    c = Canvas(32, 32)
    c.poly([(10,1),(23,1),(30,8),(30,22),(23,30),(9,30),(2,23),(2,9)],"233338")
    c.poly([(10,2),(22,2),(29,9),(29,21),(22,28),(10,28),(4,22),(4,10)],"c8e2a4")
    c.poly([(11,5),(21,5),(26,10),(26,20),(21,25),(11,25),(7,20),(7,11)],"314c49")
    c.poly([(7,20),(12,12),(17,18),(20,13),(26,20),(21,25),(11,25)],"87af79")
    c.poly([(9,21),(12,16),(15,20),(17,19),(13,24),(11,24)],"afcf89")
    c.poly([(17,24),(20,17),(24,20),(21,24)],"557e69")
    c.rect(19,8,3,3,"f4d79b"); c.rect(18,9,5,1,"f4d79b")
    c.rect(13,26,7,1,"63866c")
    save_app_icons(c)


def wordmark():
    # Seven-pixel title lettering. Each number is one row of a five-column glyph.
    forms = {
        "F": [31, 16, 16, 30, 16, 16, 16], "S": [15, 16, 16, 14, 1, 1, 30],
        "a": [0, 0, 14, 1, 15, 17, 15], "d": [1, 1, 15, 17, 17, 17, 15],
        "e": [0, 0, 14, 17, 31, 16, 15], "i": [4, 0, 12, 4, 4, 4, 14],
        "l": [12, 4, 4, 4, 4, 4, 14], "n": [0, 0, 30, 17, 17, 17, 17],
        "o": [0, 0, 14, 17, 17, 17, 14], "t": [0, 8, 30, 8, 8, 9, 6],
    }
    title = []
    blank = [0] * 7
    for ch in "Field Station":
        if ch == " ":
            title.extend([blank] * 3)
            continue
        columns = [[row & (16 >> col) for row in forms[ch]] for col in range(5)]
        occupied = [i for i, column in enumerate(columns) if any(column)]
        title.extend(columns[occupied[0]:occupied[-1] + 1])
        title.append(blank)
    c = Canvas(len(title) - 1, 7)
    for x, column in enumerate(title[:-1]):
        for y, filled in enumerate(column):
            if filled:
                c.rect(x, y, 1, 1, "fff2cd")
    c.save("field-station.png")


if __name__ == "__main__":
    ASSETS.mkdir(parents=True, exist_ok=True)
    landscape()
    sprites()
    mark()
    wordmark()
