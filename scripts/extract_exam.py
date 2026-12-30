import hashlib
import io
import json
import os
import re
import sys
from collections import Counter
from pathlib import Path

import pymupdf
from PIL import Image

PDF_PATH = r"E:\AntyGravity\200-301 Cisco Exam - Free Actual Questions and Answers _ ExamTopics.pdf"
OUT_DIR = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(r"E:\AntyGravity\cisco-exam")
ASSETS_DIR = OUT_DIR / "assets"
DATA_DIR = OUT_DIR / "data"


def extract_and_save_image(doc: pymupdf.Document, xref: int, smask: int, hash_to_file: dict) -> str | None:
    if smask and smask > 0:
        pix0 = pymupdf.Pixmap(doc, xref)
        mask = pymupdf.Pixmap(doc, smask)
        if pix0.n - pix0.alpha < 3:
            pix0 = pymupdf.Pixmap(pymupdf.csRGB, pix0)
        pix = pymupdf.Pixmap(pix0, mask)
        raw_bytes = pix.tobytes("png")
        img = Image.open(io.BytesIO(raw_bytes))
    else:
        info = doc.extract_image(xref)
        if not info or not info.get("image"):
            return None
        raw_bytes = info["image"]
        try:
            img = Image.open(io.BytesIO(raw_bytes))
        except Exception:
            pix = pymupdf.Pixmap(doc, xref)
            if pix.n > 4:
                pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
            raw_bytes = pix.tobytes("png")
            img = Image.open(io.BytesIO(raw_bytes))

    h = hashlib.sha256(raw_bytes).hexdigest()[:16]
    if h in hash_to_file:
        return hash_to_file[h]

    # Convert to WebP (lossless for crisp text/diagrams if small, high-quality otherwise)
    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGBA" if "transparency" in img.info else "RGB")

    fname = f"img_{len(hash_to_file) + 1:04d}.webp"
    fpath = ASSETS_DIR / fname
    # WebP quality 90 keeps CLI text and network diagrams sharp while shrinking size dramatically
    img.save(fpath, "WEBP", quality=90, method=4)
    rel = f"assets/{fname}"
    hash_to_file[h] = rel
    return rel


def parse_community_votes(lines: list[str]) -> list[dict]:
    """Parse ExamTopics community vote distribution labels and percentages."""
    tokens = []
    for line in lines:
        s = line.strip()
        if not s:
            continue
        if s.lower().startswith("community vote"):
            continue
        # Handle same-line e.g. "D 100%" or "AD 90%" or "Other 5%"
        m = re.match(r"^([A-F]+|Other)\s+(\d+)%$", s)
        if m:
            tokens.append(("pair", m.group(1), int(m.group(2))))
        elif re.match(r"^([A-F]+|Other)$", s):
            tokens.append(("label", s))
        elif re.match(r"^(\d+)%$", s):
            tokens.append(("pct", int(s[:-1])))

    votes = []
    labels = []
    pcts = []
    for tok in tokens:
        if tok[0] == "pair":
            votes.append({"answer": tok[1], "percent": tok[2]})
        elif tok[0] == "label":
            labels.append(tok[1])
        elif tok[0] == "pct":
            pcts.append(tok[1])

    for lbl, pct in zip(labels, pcts):
        votes.append({"answer": lbl, "percent": pct})

    # Deduplicate preserving order and sort descending by percent
    seen = set()
    uniq = []
    for v in votes:
        if v["answer"] not in seen:
            seen.add(v["answer"])
            uniq.append(v)
    uniq.sort(key=lambda x: -x["percent"])
    return uniq


def clean_most_voted(text: str) -> tuple[str, bool]:
    """Remove trailing or standalone 'Most Voted' badge from option text."""
    mv = False
    if re.search(r"(?:^|\s)Most Voted\s*$", text):
        mv = True
        text = re.sub(r"(?:^|\s)Most Voted\s*$", "", text).strip()
    return text, mv


def main():
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    doc = pymupdf.open(PDF_PATH)
    print(f"Opened PDF: {len(doc)} pages")

    # Pass 1: Collect ordered text & image items across all pages
    items = []
    xref_to_rel = {}
    hash_to_file = {}

    for pno in range(len(doc)):
        page = doc[pno]
        page_items = []

        # Text blocks (fast, no image bytes)
        tdict = page.get_text("dict", flags=pymupdf.TEXTFLAGS_TEXT)
        for b in tdict["blocks"]:
            if b["type"] != 0:
                continue
            lines = []
            for l in b["lines"]:
                line_txt = "".join(s["text"] for s in l["spans"]).strip()
                if line_txt:
                    lines.append(line_txt)
            if lines:
                page_items.append((b["bbox"][1], b["bbox"][0], "txt", lines))

        # Image placements with xrefs
        for im in page.get_image_info(xrefs=True):
            xref = im["xref"]
            if xref == 0:
                continue
            bbox = im["bbox"]
            w, h = im["width"], im["height"]
            y = bbox[1]
            # Filter ExamTopics header logo on page 1
            if pno == 0 and y < 80 and w == 1280 and h == 340:
                continue
            # Filter tiny bullet icons (<25px)
            if w < 25 and h < 25:
                continue

            if xref not in xref_to_rel:
                # Find smask from page.get_images(full=True) if needed
                smask = 0
                for g in page.get_images(full=True):
                    if g[0] == xref:
                        smask = g[1]
                        break
                rel = extract_and_save_image(doc, xref, smask, hash_to_file)
                xref_to_rel[xref] = rel

            rel = xref_to_rel[xref]
            if rel:
                page_items.append((y, bbox[0], "img", rel))

        page_items.sort(key=lambda x: (round(x[0], 1), round(x[1], 1)))
        for it in page_items:
            items.append((pno + 1, it[2], it[3]))

    print(f"Extracted {len(hash_to_file)} unique optimized images from {len(xref_to_rel)} xrefs")

    # Pass 2: Segment into questions
    raw_questions = []
    cur = None
    for pno, kind, val in items:
        if kind == "txt":
            joined = " ".join(val)
            m = re.search(r"Question #(\d+)", joined)
            if m and ("Topic 1" in joined or "(Topic:" in joined):
                # Strip standalone "Topic 1" if it had been appended to previous question
                if cur and cur["items"] and cur["items"][-1][1] == "txt":
                    prev_lines = cur["items"][-1][2]
                    if prev_lines == ["Topic 1"]:
                        cur["items"].pop()
                if cur:
                    raw_questions.append(cur)
                cur = {"id": int(m.group(1)), "page": pno, "items": []}
                continue
        if cur is not None:
            cur["items"].append((pno, kind, val))
    if cur:
        raw_questions.append(cur)

    print(f"Segmented {len(raw_questions)} questions")

    # Pass 3: Parse each question
    parsed = []
    issues = []

    for rq in raw_questions:
        qid = rq["id"]
        # Split into pre-answer and post-answer items
        pre_items = []
        post_items = []
        correct_raw = ""
        community_answer = ""
        in_post = False

        for pno, kind, val in rq["items"]:
            if not in_post and kind == "txt":
                # Check if any line in this block starts with Correct Answer:
                ca_idx = None
                for idx, line in enumerate(val):
                    if "Correct Answer:" in line:
                        ca_idx = idx
                        break
                if ca_idx is not None:
                    if ca_idx > 0:
                        pre_items.append((pno, "txt", val[:ca_idx]))
                    ca_line = val[ca_idx]
                    m_ca = re.search(r"Correct Answer:[ \t]*([A-F]+)", ca_line)
                    if m_ca:
                        correct_raw = m_ca.group(1)
                    m_cv = re.search(r"Community vote currently supports Answer[ \t]+([A-F]+)", ca_line)
                    if m_cv:
                        community_answer = m_cv.group(1)
                    if ca_idx + 1 < len(val):
                        post_items.append((pno, "txt", val[ca_idx + 1:]))
                    in_post = True
                    continue

            if in_post:
                post_items.append((pno, kind, val))
            else:
                pre_items.append((pno, kind, val))

        # Parse post_items: answerImages, communityVotes, communityAnswer, answerText
        answer_images = []
        vote_lines = []
        answer_text_lines = []
        in_votes = False

        for _, kind, val in post_items:
            if kind == "img":
                answer_images.append(val)
            else:
                for line in val:
                    s = line.strip()
                    if not s or s == "Topic 1":
                        continue
                    if s.startswith("Community vote currently supports Answer"):
                        m_cv = re.search(r"Community vote currently supports Answer[ \t]+([A-F]+)", s)
                        if m_cv and not community_answer:
                            community_answer = m_cv.group(1)
                        continue
                    if s.startswith("Community vote distribution"):
                        in_votes = True
                        continue
                    if in_votes:
                        vote_lines.append(s)
                    else:
                        # Sometimes Correct Answer letter is on the very next line after "Correct Answer:"
                        if not correct_raw and re.match(r"^[A-F]{1,4}$", s):
                            correct_raw = s
                        else:
                            answer_text_lines.append(s)

        community_votes = parse_community_votes(vote_lines)

        # Inspect pre_items text to determine type
        pre_text_all = "\n".join(line for _, k, v in pre_items if k == "txt" for line in v)
        is_drag = "DRAG DROP" in pre_text_all
        is_sim = "SIMULATION" in pre_text_all

        if is_drag or is_sim:
            qtype = "drag_drop" if is_drag else "simulation"
            prompt_lines = []
            prompt_images = []
            for _, kind, val in pre_items:
                if kind == "img":
                    prompt_images.append(val)
                else:
                    for line in val:
                        s = line.strip()
                        if s in ("DRAG DROP", "SIMULATION", "Select and Place:"):
                            continue
                        prompt_lines.append(s)

            q_obj = {
                "id": qid,
                "page": rq["page"],
                "type": qtype,
                "prompt": "\n".join(prompt_lines).strip(),
                "images": prompt_images,
                "options": [],
                "correctAnswer": [],
                "answerImages": answer_images,
                "answerText": "\n".join(answer_text_lines).strip(),
                "communityAnswer": "",
                "communityVotes": community_votes,
            }
            if not answer_images and not q_obj["answerText"]:
                issues.append(f"Q#{qid} ({qtype}): no answer image or answer text")
            parsed.append(q_obj)
            continue

        # Standard single / multi choice question
        prompt_lines = []
        prompt_images = []
        options = []
        cur_opt = None
        expected_next_ord = ord("A")

        for _, kind, val in pre_items:
            if kind == "img":
                if cur_opt is not None:
                    cur_opt["images"].append(val)
                else:
                    prompt_images.append(val)
                continue

            for line in val:
                s = line.strip()
                if not s:
                    continue
                if s == "Most Voted" and cur_opt is not None:
                    cur_opt["mostVoted"] = True
                    continue

                m_opt = re.match(r"^([A-F])\.(?:\s+(.*))?$", s)
                if m_opt and ord(m_opt.group(1)) == expected_next_ord:
                    letter = m_opt.group(1)
                    body = (m_opt.group(2) or "").strip()
                    body, mv = clean_most_voted(body)
                    cur_opt = {
                        "letter": letter,
                        "text": body,
                        "images": [],
                        "mostVoted": mv,
                    }
                    options.append(cur_opt)
                    expected_next_ord += 1
                elif cur_opt is not None:
                    clean_s, mv = clean_most_voted(s)
                    if mv:
                        cur_opt["mostVoted"] = True
                    if clean_s:
                        cur_opt["text"] = (cur_opt["text"] + "\n" + clean_s).strip()
                else:
                    prompt_lines.append(s)

        correct_list = sorted(set(correct_raw))
        # Determine most voted answer from votes or option badges
        if not community_answer and community_votes:
            top = community_votes[0]
            if top["answer"] != "Other":
                community_answer = top["answer"]

        qtype = "multi" if len(correct_list) > 1 else "single"
        prompt_text = "\n".join(prompt_lines).strip()
        choose_count = len(correct_list)

        opt_letters = {o["letter"] for o in options}
        if len(options) < 2:
            issues.append(f"Q#{qid}: only {len(options)} options parsed")
        if not correct_list:
            issues.append(f"Q#{qid}: missing correctAnswer")
        elif not set(correct_list).issubset(opt_letters):
            issues.append(f"Q#{qid}: correctAnswer {correct_list} not in options {sorted(opt_letters)}")

        q_obj = {
            "id": qid,
            "page": rq["page"],
            "type": qtype,
            "chooseCount": choose_count,
            "prompt": prompt_text,
            "images": prompt_images,
            "options": options,
            "correctAnswer": correct_list,
            "answerImages": answer_images,
            "answerText": "\n".join(answer_text_lines).strip(),
            "communityAnswer": sorted(set(community_answer)) if community_answer else [],
            "communityVotes": community_votes,
        }
        parsed.append(q_obj)

    # Stats
    type_counts = Counter(q["type"] for q in parsed)
    with_imgs = sum(1 for q in parsed if q["images"] or q["answerImages"] or any(o["images"] for o in q["options"]))
    total_img_bytes = sum(f.stat().st_size for f in ASSETS_DIR.glob("*.webp"))

    print("\n=== EXTRACTION SUMMARY ===")
    print(f"Total questions: {len(parsed)}")
    print(f"By type: {dict(type_counts)}")
    print(f"Questions with images: {with_imgs}")
    print(f"Unique images saved: {len(hash_to_file)} ({total_img_bytes / 1024 / 1024:.2f} MB)")
    print(f"Issues found: {len(issues)}")
    for iss in issues[:30]:
        print("  ISSUE:", iss)

    # Save JSON and JS bundle
    payload = {
        "exam": "Cisco 200-301 CCNA",
        "source": "200-301 Cisco Exam - ExamTopics",
        "totalQuestions": len(parsed),
        "counts": dict(type_counts),
        "questions": parsed,
    }

    json_path = DATA_DIR / "questions.json"
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=None, separators=(",", ":"))

    js_path = DATA_DIR / "questions.js"
    with open(js_path, "w", encoding="utf-8") as f:
        f.write("window.EXAM_DATA = ")
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n")

    print(f"Saved {json_path} ({json_path.stat().st_size / 1024:.1f} KB)")
    print(f"Saved {js_path} ({js_path.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
