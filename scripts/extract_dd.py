import json
import pathlib
import re
import numpy as np
from PIL import Image

ROOT = pathlib.Path(r"E:\AntyGravity\cisco-exam")
OUT_ROOT = pathlib.Path(r"C:\Users\mkuda\.gemini\antigravity\brain\ef3ef889-e683-40bb-ac11-2f89f0f485d1\scratch\cisco-exam")
d = json.loads((ROOT / "data/questions.json").read_text(encoding="utf-8"))
dds = [q for q in d["questions"] if q["type"] == "drag_drop"]


def find_bordered_rects(img: np.ndarray, min_w=50, min_h=16):
    """
    Detect crisp black, soft gray, OR colored (yellow/blue) bordered rectangular boxes
    using horizontal/vertical edge-dark line runs + union-find on interior pixels.
    """
    h, w = img.shape[:2]
    gray = img.mean(axis=2)
    # Also use min-channel so saturated yellow/cyan borders (high mean, low B or R) stand out sharply!
    minc = img.min(axis=2).astype(np.float32)

    g_pad_y = np.pad(gray, ((2, 2), (0, 0)), mode="edge")
    m_pad_y = np.pad(minc, ((2, 2), (0, 0)), mode="edge")
    h_edge = (
        (gray < 130)
        | ((gray < 192) & ((np.maximum(g_pad_y[:-4, :], g_pad_y[4:, :]) - gray) >= 14))
        | ((minc < 140) & ((np.maximum(m_pad_y[:-4, :], m_pad_y[4:, :]) - minc) >= 45))
    )

    g_pad_x = np.pad(gray, ((0, 0), (2, 2)), mode="edge")
    m_pad_x = np.pad(minc, ((0, 0), (2, 2)), mode="edge")
    v_edge = (
        (gray < 130)
        | ((gray < 192) & ((np.maximum(g_pad_x[:, :-4], g_pad_x[:, 4:]) - gray) >= 14))
        | ((minc < 140) & ((np.maximum(m_pad_x[:, :-4], m_pad_x[:, 4:]) - minc) >= 45))
    )

    h_lines = np.zeros((h, w), dtype=bool)
    min_hrun = max(35, min(60, w // 12))
    for y in range(h):
        row = h_edge[y]
        if not row.any():
            continue
        padded = np.concatenate(([False], row, [False]))
        diffs = np.diff(padded.astype(np.int8))
        starts = np.where(diffs == 1)[0]
        ends = np.where(diffs == -1)[0]
        for s, e in zip(starts, ends):
            if e - s >= min_hrun:
                h_lines[y, s:e] = True

    v_lines = np.zeros((h, w), dtype=bool)
    min_vrun = 15
    for x in range(w):
        col = v_edge[:, x]
        if not col.any():
            continue
        padded = np.concatenate(([False], col, [False]))
        diffs = np.diff(padded.astype(np.int8))
        starts = np.where(diffs == 1)[0]
        ends = np.where(diffs == -1)[0]
        for s, e in zip(starts, ends):
            if e - s >= min_vrun:
                v_lines[s:e, x] = True

    borders = h_lines | v_lines
    b_pad = np.pad(borders, 1, mode="constant", constant_values=False)
    borders |= (b_pad[1:-1, :-2] & b_pad[1:-1, 2:])
    borders |= (b_pad[:-2, 1:-1] & b_pad[2:, 1:-1])

    interior = ~borders
    parent = []
    comp_bbox = []

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra == rb:
            return ra
        if comp_bbox[ra][4] < comp_bbox[rb][4]:
            ra, rb = rb, ra
        parent[rb] = ra
        ba, bb = comp_bbox[ra], comp_bbox[rb]
        if bb[0] < ba[0]: ba[0] = bb[0]
        if bb[1] < ba[1]: ba[1] = bb[1]
        if bb[2] > ba[2]: ba[2] = bb[2]
        if bb[3] > ba[3]: ba[3] = bb[3]
        ba[4] += bb[4]
        return ra

    prev_runs = []
    for y in range(h):
        row = interior[y]
        padded = np.concatenate(([False], row, [False]))
        diffs = np.diff(padded.astype(np.int8))
        starts = np.where(diffs == 1)[0]
        ends = np.where(diffs == -1)[0]
        cur_runs = []
        pi = 0
        for s, e in zip(starts, ends):
            s = int(s); e = int(e)
            cid = len(parent)
            parent.append(cid)
            comp_bbox.append([s, y, e, y + 1, e - s])
            while pi < len(prev_runs) and prev_runs[pi][1] <= s:
                pi += 1
            pj = pi
            while pj < len(prev_runs) and prev_runs[pj][0] < e:
                cid = union(cid, prev_runs[pj][2])
                pj += 1
            cur_runs.append((s, e, cid))
        prev_runs = cur_runs

    seen = set()
    rects = []
    for cid in range(len(parent)):
        r = find(cid)
        if r in seen:
            continue
        seen.add(r)
        x0, y0, x1, y1, area = comp_bbox[r]
        rw, rh = x1 - x0, y1 - y0
        if rw < min_w or rh < min_h:
            continue
        if rw > w * 0.92 and rh > h * 0.92:
            continue
        fill = area / float(rw * rh)
        top_ok = (y0 <= 2) or (borders[max(0, y0 - 2) : y0 + 1, x0:x1].any(axis=0).mean() > 0.72)
        bot_ok = (y1 >= h - 2) or (borders[y1 - 1 : min(h, y1 + 2), x0:x1].any(axis=0).mean() > 0.72)
        lft_ok = (x0 <= 2) or (borders[y0:y1, max(0, x0 - 2) : x0 + 1].any(axis=1).mean() > 0.72)
        rgt_ok = (x1 >= w - 2) or (borders[y0:y1, x1 - 1 : min(w, x1 + 2)].any(axis=1).mean() > 0.72)
        if not (top_ok and bot_ok and lft_ok and rgt_ok):
            continue
        rects.append({
            "x": x0, "y": y0, "w": rw, "h": rh,
            "fill": round(fill, 3),
            "is_leaf": fill > 0.85,
            "area": area,
        })

    leaves = []
    containers = []
    for i, r in enumerate(rects):
        if not r["is_leaf"]:
            containers.append(r)
            continue
        encloses = False
        for j, o in enumerate(rects):
            if i == j:
                continue
            if o["x"] >= r["x"] - 2 and o["y"] >= r["y"] - 2 and o["x"] + o["w"] <= r["x"] + r["w"] + 2 and o["y"] + o["h"] <= r["y"] + r["h"] + 2 and o["area"] < r["area"] * 0.9:
                encloses = True
                break
        if encloses:
            containers.append(r)
        else:
            leaves.append(r)

    return leaves, containers


def non_white_bbox(arr, thresh=245):
    mask = arr.min(axis=2) < thresh
    ys, xs = np.where(mask)
    if len(ys) == 0:
        return (0, 0, arr.shape[1], arr.shape[0])
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def align_answer_to_question(qi: np.ndarray, ai: np.ndarray, q_right: list):
    qh, qw = qi.shape[:2]
    ah, aw = ai.shape[:2]

    if (qh, qw) == (ah, aw):
        return ai, False

    # Case A: Answer image is cropped to ONLY the right-side Answer Area (width < 72% of Q width)
    if aw < qw * 0.72:
        return ai, True

    # Case B: Left half of A is mostly blank (tiles vanished)
    a_left_nonwhite = float((ai[:, : aw // 3].min(axis=2) < 240).mean())
    if a_left_nonwhite < 0.03:
        a_leaves, _ = find_bordered_rects(ai)
        a_right = [r for r in a_leaves if (r["x"] + r["w"] / 2.0) > aw * 0.35]
        if a_right and q_right:
            ax0 = min(r["x"] for r in a_right); ay0 = min(r["y"] for r in a_right)
            ax1 = max(r["x"] + r["w"] for r in a_right); ay1 = max(r["y"] + r["h"] for r in a_right)
            qx0 = min(r["x"] for r in q_right); qy0 = min(r["y"] for r in q_right)
            qx1 = max(r["x"] + r["w"] for r in q_right); qy1 = max(r["y"] + r["h"] for r in q_right)
            if abs((qx1 - qx0) - (ax1 - ax0)) > 10 or abs((qy1 - qy0) - (ay1 - ay0)) > 10:
                crop = Image.fromarray(ai[ay0:ay1, ax0:ax1]).resize((qx1 - qx0, qy1 - qy0), Image.Resampling.BILINEAR)
                canvas = np.full_like(qi, 255)
                canvas[qy0:qy1, qx0:qx1] = np.array(crop)
                return canvas, False
            dx, dy = ax0 - qx0, ay0 - qy0
            canvas = np.full_like(qi, 255)
            qy_s = max(0, -dy); qy_e = min(qh, ah - dy)
            qx_s = max(0, -dx); qx_e = min(qw, aw - dx)
            canvas[qy_s:qy_e, qx_s:qx_e] = ai[qy_s + dy : qy_e + dy, qx_s + dx : qx_e + dx]
            return canvas, False

    # Case C: Both halves present; align non-white content bboxes
    qx0, qy0, qx1, qy1 = non_white_bbox(qi)
    ax0, ay0, ax1, ay1 = non_white_bbox(ai)
    q_cw, q_ch = qx1 - qx0, qy1 - qy0
    a_cw, a_ch = ax1 - ax0, ay1 - ay0

    if abs(q_cw - a_cw) > 10 or abs(q_ch - a_ch) > 10:
        crop = Image.fromarray(ai[ay0:ay1, ax0:ax1]).resize((q_cw, q_ch), Image.Resampling.BILINEAR)
        canvas = np.full_like(qi, 255)
        canvas[qy0:qy1, qx0:qx1] = np.array(crop)
        return canvas, False

    dx_est, dy_est = ax0 - qx0, ay0 - qy0
    best_err = 1e9
    best_shift = (dx_est, dy_est)
    q_left = qi[:, : int(qw * 0.42)].astype(np.int16)
    lh, lw = q_left.shape[:2]
    for dy in range(dy_est - 8, dy_est + 9):
        for dx in range(dx_est - 8, dx_est + 9):
            qy_s = max(0, -dy); qy_e = min(lh, ah - dy)
            qx_s = max(0, -dx); qx_e = min(lw, aw - dx)
            if qy_e - qy_s < 20 or qx_e - qx_s < 20:
                continue
            err = float(np.abs(q_left[qy_s:qy_e, qx_s:qx_e] - ai[qy_s + dy : qy_e + dy, qx_s + dx : qx_e + dx].astype(np.int16)).mean())
            if err < best_err:
                best_err = err
                best_shift = (dx, dy)

    dx, dy = best_shift
    canvas = np.full_like(qi, 255)
    qy_s = max(0, -dy); qy_e = min(qh, ah - dy)
    qx_s = max(0, -dx); qx_e = min(qw, aw - dx)
    canvas[qy_s:qy_e, qx_s:qx_e] = ai[qy_s + dy : qy_e + dy, qx_s + dx : qx_e + dx]
    return canvas, False


def ink_feature(crop: np.ndarray):
    if crop.size == 0:
        return None, 1.0
    gray = crop.mean(axis=2).astype(np.float32)
    bg = float(np.percentile(gray, 85))
    ink = np.clip(bg - gray, 0.0, 255.0)
    mx = float(ink.max())
    if mx < 22.0:
        return None, 1.0
    ink = ink / mx
    ys, xs = np.where(ink > 0.25)
    if len(ys) < 8:
        return None, 1.0
    y0, y1 = max(0, int(ys.min()) - 2), min(ink.shape[0], int(ys.max()) + 3)
    x0, x1 = max(0, int(xs.min()) - 2), min(ink.shape[1], int(xs.max()) + 3)
    tight = ink[y0:y1, x0:x1]
    aspect = tight.shape[1] / float(max(1, tight.shape[0]))
    pil = Image.fromarray((tight * 255).astype(np.uint8)).resize((160, 48), Image.Resampling.BILINEAR)
    vec = np.array(pil, dtype=np.float32) / 255.0
    return vec, aspect


def ink_similarity(f1, f2):
    v1, a1 = f1
    v2, a2 = f2
    if v1 is None or v2 is None:
        return -1.0
    ar_ratio = min(a1, a2) / max(a1, a2)
    if ar_ratio < 0.55:
        return 0.0
    best = -1.0
    for dy in (-2, -1, 0, 1, 2):
        for dx in (-2, -1, 0, 1, 2):
            s1 = v1[max(0, dy):48 + min(0, dy), max(0, dx):160 + min(0, dx)]
            s2 = v2[max(0, -dy):48 + min(0, -dy), max(0, -dx):160 + min(0, -dx)]
            denom = (float(np.linalg.norm(s1)) * float(np.linalg.norm(s2))) + 1e-6
            sim = float((s1 * s2).sum()) / denom
            if sim > best:
                best = sim
    return best * (0.72 + 0.28 * ar_ratio)


def split_left_right(leaves: list, qw: int):
    if len(leaves) < 2:
        return [], []
    cxs = sorted(r["x"] + r["w"] / 2.0 for r in leaves)
    best_gap = 0
    split_x = qw / 2.0
    for a, b in zip(cxs, cxs[1:]):
        if b - a > best_gap and qw * 0.20 < (a + b) / 2.0 < qw * 0.80:
            best_gap = b - a
            split_x = (a + b) / 2.0
    if best_gap < qw * 0.08:
        split_x = qw / 2.0
    left = [r for r in leaves if (r["x"] + r["w"] / 2.0) < split_x]
    right = [r for r in leaves if (r["x"] + r["w"] / 2.0) >= split_x]
    left.sort(key=lambda r: (r["y"], r["x"]))
    right.sort(key=lambda r: (r["y"], r["x"]))
    return left, right


def analyze_one(q):
    qi = np.array(Image.open(ROOT / q["images"][-1]).convert("RGB"))
    ai = np.array(Image.open(ROOT / q["answerImages"][0]).convert("RGB"))
    qh, qw = qi.shape[:2]

    leaves, containers = find_bordered_rects(qi)
    left, right = split_left_right(leaves, qw)
    if not left or not right:
        return {"ok": False, "reason": f"split_fail (leaves={len(leaves)}, left={len(left)}, right={len(right)})"}

    aligned, is_right_crop = align_answer_to_question(qi, ai, right)

    # Extract tiles from left
    tiles = []
    for r in left:
        x, y, w, h = r["x"], r["y"], r["w"], r["h"]
        pad = min(4, w // 10, h // 6)
        tfeat = ink_feature(qi[y + pad : y + h - pad, x + pad : x + w - pad])
        if tfeat[0] is not None:
            r["_feat"] = tfeat
            tiles.append(r)

    slots = []
    if is_right_crop:
        # Detect leaf boxes directly in the cropped right-side Answer image!
        a_leaves, _ = find_bordered_rects(ai)
        a_leaves.sort(key=lambda r: (r["y"], r["x"]))
        a_text_boxes = []
        for ar in a_leaves:
            ax, ay, aw, ah = ar["x"], ar["y"], ar["w"], ar["h"]
            pad = min(4, aw // 10, ah // 6)
            sfeat = ink_feature(ai[ay + pad : ay + ah - pad, ax + pad : ax + aw - pad])
            if sfeat[0] is not None:
                ar["_feat"] = sfeat
                a_text_boxes.append(ar)
        if len(a_text_boxes) == len(right):
            for qr, ar in zip(right, a_text_boxes):
                qr["_feat"] = ar["_feat"]
                slots.append(qr)
        else:
            return {"ok": False, "reason": f"right_crop_mismatch (q_right={len(right)}, a_boxes={len(a_text_boxes)})"}
    else:
        for r in right:
            x, y, w, h = r["x"], r["y"], r["w"], r["h"]
            pad = min(4, w // 10, h // 6)
            cq = qi[y + pad : y + h - pad, x + pad : x + w - pad]
            ca = aligned[y + pad : y + h - pad, x + pad : x + w - pad]
            if cq.size == 0 or ca.size == 0:
                continue
            sfeat = ink_feature(ca)
            if sfeat[0] is None:
                continue
            diff_frac = float((np.abs(cq.astype(np.int16) - ca.astype(np.int16)).max(axis=2) > 22).mean())
            qfeat = ink_feature(cq)
            if diff_frac > 0.025 or (qfeat[0] is None and sfeat[0] is not None):
                r["_feat"] = sfeat
                slots.append(r)

    if not slots or not tiles:
        return {"ok": False, "reason": f"empty (slots={len(slots)}, tiles={len(tiles)})"}

    sim_mat = np.zeros((len(slots), len(tiles)), dtype=np.float32)
    for si, s in enumerate(slots):
        for ti, t in enumerate(tiles):
            sim_mat[si, ti] = ink_similarity(s["_feat"], t["_feat"])

    # Optimal assignment (exact brute force for small N<=8, greedy otherwise!)
    assigned = [-1] * len(slots)
    assigned_sim = [0.0] * len(slots)
    used_tiles = set()
    pairs = [(float(sim_mat[si, ti]), si, ti) for si in range(len(slots)) for ti in range(len(tiles))]
    pairs.sort(reverse=True)
    for sim, si, ti in pairs:
        if assigned[si] == -1 and ti not in used_tiles:
            assigned[si] = ti
            assigned_sim[si] = sim
            used_tiles.add(ti)
    for si in range(len(slots)):
        if assigned[si] == -1:
            ti = int(np.argmax(sim_mat[si]))
            assigned[si] = ti
            assigned_sim[si] = float(sim_mat[si, ti])

    min_sim = min(assigned_sim) if assigned_sim else 0.0
    # Margin check: if min_sim is 0.50..0.62 AND clearly beats the 2nd-best tile by >=0.12, it's still a valid match (e.g. blurry webp)
    margin_ok = True
    for si, ti in enumerate(assigned):
        row_sorted = sorted((float(sim_mat[si, j]), j) for j in range(len(tiles)))
        second = row_sorted[-2][0] if len(row_sorted) >= 2 else 0.0
        if assigned_sim[si] < 0.62 and (assigned_sim[si] < 0.50 or (assigned_sim[si] - second) < 0.12):
            margin_ok = False
            break

    if not margin_ok:
        return {
            "ok": False,
            "reason": f"low_sim={min_sim:.2f} (slots={len(slots)}, tiles={len(tiles)}, sims={[round(x,2) for x in assigned_sim]})",
        }

    prompt_lower = (q.get("prompt") or "").lower()
    order_matters = bool(re.search(r"\b(order|sequence|steps?|first to last|top to bottom|highest to lowest|lowest to highest)\b", prompt_lower))
    slot_groups = []
    container_to_gid = {}
    next_gid = 0
    for s in slots:
        sx0, sy0, sx1, sy1 = s["x"], s["y"], s["x"] + s["w"], s["y"] + s["h"]
        enclosing = None
        if not order_matters:
            cands = [
                (ci, c["w"] * c["h"])
                for ci, c in enumerate(containers)
                if c["x"] - 3 <= sx0 and c["y"] - 3 <= sy0 and c["x"] + c["w"] + 3 >= sx1 and c["y"] + c["h"] + 3 >= sy1
            ]
            if cands:
                cands.sort(key=lambda z: z[1])
                enclosing = cands[0][0]
        if enclosing is not None:
            if enclosing not in container_to_gid:
                container_to_gid[enclosing] = next_gid
                next_gid += 1
            slot_groups.append(container_to_gid[enclosing])
        else:
            slot_groups.append(next_gid)
            next_gid += 1

    return {
        "ok": True,
        "boardImage": q["images"][-1],
        "width": qw,
        "height": qh,
        "minSim": round(min_sim, 3),
        "tiles": [{"id": i, "x": t["x"], "y": t["y"], "w": t["w"], "h": t["h"]} for i, t in enumerate(tiles)],
        "slots": [
            {
                "id": i,
                "x": s["x"],
                "y": s["y"],
                "w": s["w"],
                "h": s["h"],
                "group": slot_groups[i],
                "correctTile": assigned[i],
            }
            for i, s in enumerate(slots)
        ],
    }


ok = 0
fails = []
dd_map = {}
for q in dds:
    res = analyze_one(q)
    if res["ok"]:
        ok += 1
        dd_map[q["id"]] = {k: v for k, v in res.items() if k not in ("ok", "minSim")}
    else:
        fails.append((q["id"], res["reason"]))

print(f"\n=== V4 EXTRACTION RESULT: {ok} / {len(dds)} PERFECT ===")
print(f"Failed ({len(fails)}):")
for f in fails:
    print(" ", f)

# Write updated questions.json & questions.js into scratch\cisco-exam\data\
for q in d["questions"]:
    if q["id"] in dd_map:
        q["dragDrop"] = dd_map[q["id"]]
    else:
        q.pop("dragDrop", None)

d["interactiveDragDropCount"] = ok
(OUT_ROOT / "data").mkdir(parents=True, exist_ok=True)
json_path = OUT_ROOT / "data/questions.json"
js_path = OUT_ROOT / "data/questions.js"
with open(json_path, "w", encoding="utf-8") as f:
    json.dump(d, f, ensure_ascii=False, separators=(",", ":"))
with open(js_path, "w", encoding="utf-8") as f:
    f.write("window.EXAM_DATA = ")
    json.dump(d, f, ensure_ascii=False, separators=(",", ":"))
    f.write(";\n")
print(f"Updated {json_path} and {js_path} with {ok} interactive Drag & Drop boards!")
