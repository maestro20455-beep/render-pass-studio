"""Generates a synthetic Corona-like multilayer EXR for testing Render Pass Studio.

Usage: python tools/make_test_exr.py OUT_DIR [--width W --height H]
Writes scene_<compression>.exr files and samples.json with reference pixel values.
Requires: pip install OpenEXR numpy mmh3
"""
import argparse, json, os, struct
import numpy as np
import OpenEXR
import mmh3

# name, albedo (linear), id color, object
MATERIALS = [
    ("Стена_краска", (0.62, 0.60, 0.55), (1, 0, 0), "Walls"),
    ("Пол_ламинат", (0.38, 0.24, 0.13), (0, 1, 0), "Floor"),
    ("Шкаф_фасад", (0.70, 0.58, 0.42), (0, 0, 1), "Cabinet"),
    ("Диван_ткань", (0.15, 0.35, 0.20), (1, 1, 0), "Sofa"),
    ("Окно_рама", (0.85, 0.85, 0.85), (1, 0, 1), "Window"),
]


def crypto_hash(name):
    h = mmh3.hash(name, signed=False)
    exp = (h >> 23) & 255
    if exp == 0 or exp == 255:
        h ^= 1 << 23
    return h, struct.unpack("<f", struct.pack("<I", h))[0]


def material_index(x, y, w, h):
    """Material index for sub-pixel coordinates (arrays), simple room layout."""
    u, v = x / w, y / h
    idx = np.zeros_like(u, dtype=np.int32)
    idx[v > 0.62] = 1  # floor
    win = (u > 0.62) & (u < 0.9) & (v > 0.12) & (v < 0.5)
    idx[win] = 4
    cab = (u > 0.08) & (u < 0.36) & (v > 0.2) & (v < 0.8)
    idx[cab] = 2
    # sofa: ellipse-ish blob for antialiased curved edges
    sofa = ((u - 0.62) / 0.2) ** 2 + ((v - 0.74) / 0.1) ** 2 < 1
    idx[sofa] = 3
    return idx


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--width", type=int, default=480)
    ap.add_argument("--height", type=int, default=300)
    a = ap.parse_args()
    w, h = a.width, a.height
    os.makedirs(a.out, exist_ok=True)

    ss = 4
    ys, xs = np.mgrid[0:h * ss, 0:w * ss]
    sub = material_index((xs + 0.5) / ss, (ys + 0.5) / ss, w, h)
    sub = sub.reshape(h, ss, w, ss).transpose(0, 2, 1, 3).reshape(h, w, ss * ss)
    n_mat = len(MATERIALS)
    cov = np.stack([(sub == i).mean(axis=2) for i in range(n_mat)], axis=2)  # h,w,n

    yy, xx = np.mgrid[0:h, 0:w]
    u, v = (xx + 0.5) / w, (yy + 0.5) / h
    albedo = np.einsum("hwn,nc->hwc", cov, np.array([m[1] for m in MATERIALS]))
    light = 0.4 + 1.4 * np.exp(-(((u - 0.75) / 0.35) ** 2 + ((v - 0.3) / 0.5) ** 2))
    shadow = 1 - 0.5 * np.exp(-(((u - 0.62) / 0.25) ** 2 + ((v - 0.86) / 0.05) ** 2))
    raw = np.repeat((light * shadow)[..., None], 3, axis=2) * np.array([1.0, 0.97, 0.9])
    reflect = cov[..., 1:2] * 0.08 * light[..., None] * np.array([1, 1, 1])
    beauty = albedo * raw + reflect
    center = sub[..., 5]
    idcol = np.array([m[2] for m in MATERIALS], dtype=np.float32)[center]

    def crypto(names_per_index, cov_n):
        hashes = [crypto_hash(nm) for nm in names_per_index]
        order = np.argsort(-cov_n, axis=2)
        layers = {}
        for rank in range(6):
            if rank >= cov_n.shape[2]:
                z = np.zeros(cov_n.shape[:2], np.float32)
                layers[rank] = (z, z)
                continue
            mi = order[..., rank]
            c = np.take_along_axis(cov_n, mi[..., None], axis=2)[..., 0]
            idf = np.array([hh[1] for hh in hashes], dtype=np.float32)[mi]
            idf = np.where(c > 0, idf, 0).astype(np.float32)
            layers[rank] = (idf, c.astype(np.float32))
        manifest = {nm: "%08x" % hh[0] for nm, hh in zip(names_per_index, hashes)}
        return layers, manifest

    mat_layers, mat_manifest = crypto([m[0] for m in MATERIALS], cov)
    obj_names = [m[3] for m in MATERIALS]
    obj_layers, obj_manifest = crypto(obj_names, cov)

    world = np.stack([u * 500, (1 - v) * 300, np.zeros_like(u)], axis=2)
    world[v > 0.62] = np.stack([u * 500, np.zeros_like(u), (v - 0.62) * 900], axis=2)[v > 0.62]
    uvw = np.stack([u * 4, v * 3, np.zeros_like(u)], axis=2)
    zdepth = 200 + 300 * (1 - v)

    half = lambda a3: {c: a3[..., i].astype(np.float16) for i, c in enumerate("RGB")}
    chans = {}
    for k, arr in half(beauty).items():
        chans[k] = arr
    chans["A"] = np.ones((h, w), np.float16)
    for prefix, arr in [
        ("CShading_SourceColor", albedo), ("CShading_RawComponent", raw),
        ("CESSENTIAL_Reflect", reflect), ("CMasking_ID", idcol),
    ]:
        for k, v16 in half(arr).items():
            chans[f"{prefix}.{k}"] = v16
    for prefix, arr in [("CGeometry_WorldPosition", world), ("CGeometry_UvwCoords", uvw)]:
        for i, c in enumerate("RGB"):
            chans[f"{prefix}.{c}"] = arr[..., i].astype(np.float32)
    chans["CGeometry_ZDepth.R"] = zdepth.astype(np.float32)

    def add_crypto(name, layers):
        for li in range(3):
            r0, r1 = layers[li * 2], layers[li * 2 + 1]
            for c, arr in zip("RGBA", [r0[0], r0[1], r1[0], r1[1]]):
                chans[f"{name}{li:02d}.{c}"] = arr

    add_crypto("CryptoMaterial", mat_layers)
    add_crypto("CryptoObject", obj_layers)

    def key(name):
        return "%07x" % (mmh3.hash(name, signed=False) & 0xFFFFFFF)

    meta = {}
    for name, manifest in [("CryptoMaterial", mat_manifest), ("CryptoObject", obj_manifest)]:
        k = key(name)
        meta[f"cryptomatte/{k}/name"] = name
        meta[f"cryptomatte/{k}/hash"] = "MurmurHash3_32"
        meta[f"cryptomatte/{k}/conversion"] = "uint32_to_float32"
        meta[f"cryptomatte/{k}/manifest"] = json.dumps(manifest, ensure_ascii=False)

    comps = {
        "none": OpenEXR.NO_COMPRESSION, "rle": OpenEXR.RLE_COMPRESSION, "zips": OpenEXR.ZIPS_COMPRESSION,
        "zip": OpenEXR.ZIP_COMPRESSION, "piz": OpenEXR.PIZ_COMPRESSION, "pxr24": OpenEXR.PXR24_COMPRESSION,
        "b44": OpenEXR.B44_COMPRESSION, "dwaa": OpenEXR.DWAA_COMPRESSION, "dwab": OpenEXR.DWAB_COMPRESSION,
    }
    for cname, comp in comps.items():
        header = {"compression": comp, "type": OpenEXR.scanlineimage, **meta}
        use = dict(chans)
        with OpenEXR.File(header, use) as f:
            f.write(os.path.join(a.out, f"scene_{cname}.exr"))
    # tiled variant
    tiles = OpenEXR.TileDescription()
    tiles.xSize, tiles.ySize, tiles.mode = 64, 64, OpenEXR.ONE_LEVEL
    header = {"compression": OpenEXR.ZIP_COMPRESSION, "type": OpenEXR.tiledimage,
              "tiles": tiles, **meta}
    with OpenEXR.File(header, dict(chans)) as f:
        f.write(os.path.join(a.out, "scene_tiled.exr"))

    pts = [(10, 10), (w // 2, h // 2), (w - 3, h - 2), (int(w * 0.2), int(h * 0.5)), (int(w * 0.62), int(h * 0.74))]
    samples = {"width": w, "height": h, "points": []}
    for x, y in pts:
        samples["points"].append({"x": x, "y": y, "values": {k: float(v[y, x]) for k, v in chans.items()}})
    samples["materials"] = mat_manifest
    with open(os.path.join(a.out, "samples.json"), "w", encoding="utf-8") as f:
        json.dump(samples, f, ensure_ascii=False)
    print("written", a.out)


if __name__ == "__main__":
    main()
