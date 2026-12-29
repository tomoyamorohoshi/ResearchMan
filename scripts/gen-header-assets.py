"""ヘッダー用の素材を生成する(Windows の Bahnschrift が必要。フォント自体は配信しない)。

  public/rm-logo-header.svg        public/rm-logo.svg のパスを「人 + Research / Man の左揃え2段」に再配置
  src/components/tabOutlines.ts    タブの5語を輪郭(SVGパス)にしたもの(wdth 87.5 = SemiCondensed, wght 350/400/600)

usage: python scripts/gen-header-assets.py
"""
import json
import re
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = Path(__file__).resolve().parent.parent
FONT = Path("C:/Windows/Fonts/bahnschrift.ttf")
TABS = {"cases": "Case Study", "tech": "Technology", "exhibition": "Exhibition", "visit": "Visit", "ideas": "Ideas"}
WEIGHTS = (350, 400, 600)
TRACK = 0.005  # em
# 承認された試作(CSS font-stretch:75%)を Edge が描いた幅は SemiCondensed。"Case Study" 30px = 130.8px
WDTH = 87.5


def num(v):
    return f"{v:.0f}"


def kern_pairs(font):
    """GPOS の kern (PairPos) を読み、(左, 右) -> 送り幅の補正量 を返す関数にする。"""
    if "GPOS" not in font:
        return lambda a, b: 0
    gpos = font["GPOS"].table
    ids = sorted({i for r in gpos.FeatureList.FeatureRecord if r.FeatureTag == "kern" for i in r.Feature.LookupListIndex})
    subs = [getattr(st, "ExtSubTable", st) for i in ids for st in gpos.LookupList.Lookup[i].SubTable]

    def get(a, b):
        for st in subs:
            cov = st.Coverage.glyphs
            if a not in cov:
                continue
            if st.Format == 1:
                for pv in st.PairSet[cov.index(a)].PairValueRecord:
                    if pv.SecondGlyph == b:
                        return getattr(pv.Value1, "XAdvance", 0) if pv.Value1 else 0
                continue
            c1 = st.ClassDef1.classDefs.get(a, 0)
            c2 = st.ClassDef2.classDefs.get(b, 0)
            v = st.Class1Record[c1].Class2Record[c2].Value1
            return getattr(v, "XAdvance", 0) if v else 0
        return 0

    return get


def outlines():
    result = {key: {} for key in TABS}
    units = None
    for wght in WEIGHTS:
        font = instantiateVariableFont(TTFont(FONT), {"wght": wght, "wdth": WDTH})
        units = font["head"].unitsPerEm
        glyphs, cmap, kern = font.getGlyphSet(), font.getBestCmap(), kern_pairs(font)
        for key, word in TABS.items():
            x, prev, parts = 0.0, None, []
            for ch in word:
                name = cmap[ord(ch)]
                if prev:
                    x += kern(prev, name)
                pen = SVGPathPen(glyphs, ntos=num)
                glyphs[name].draw(TransformPen(pen, (1, 0, 0, -1, x, 0)))  # ベースライン原点・y下向き
                parts.append(pen.getCommands())
                x += glyphs[name].width + TRACK * units
                prev = name
            result[key][str(wght)] = {"width": round(x - TRACK * units), "d": "".join(parts)}
    return units, result


def write_tabs():
    units, data = outlines()
    body = json.dumps(data, indent=2)
    (ROOT / "src/components/tabOutlines.ts").write_text(
        "// scripts/gen-header-assets.py が生成。手で編集しない。\n"
        "// 原点はベースラインの左端、y は下向き、単位はフォントの units。\n"
        f"export const UNITS_PER_EM = {units};\n\n"
        f"export const TAB_OUTLINES = {body} as const;\n",
        encoding="utf-8", newline="\n",
    )


def write_logo():
    src = (ROOT / "public/rm-logo.svg").read_text(encoding="utf-8")
    inner = re.sub(r"^<svg[^>]*>", "", src)
    man, research, man_word = re.findall(r"<g transform[\s\S]*?</g></g>|<path fill[^>]*/>", inner)

    def place(part, x, y, k):
        return f'<g transform="translate({x:.2f} {y:.2f}) scale({k})">{part}</g>'

    # 足元(y=466) = Man の下端。Research の下端は 300
    k, x, line2, line1 = 1.34, 424, 466, 300
    width = x + 370 * k + 2
    (ROOT / "public/rm-logo-header.svg").write_text(
        f'<svg role="img" aria-label="ResearchMan" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width:.1f} 466">'
        + place(man, -1051.3 + 6, -90 + 6, 1)
        + place(research, x - 579.6 * k, line1 - 424.8 * k, k)
        + place(man_word, x - 790.7 * k, line2 - 550 * k, k)
        + "</svg>\n",
        encoding="utf-8", newline="\n",
    )


if __name__ == "__main__":
    write_logo()
    write_tabs()
