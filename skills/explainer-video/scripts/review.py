"""Open a render on the frame-pinned review page (review_page.py). Stdlib only; run from the video work dir.

Usage: python3 review.py out/name-vN.mp4 [--timeline timeline.json] [--port 30178] [--no-open]
                         [--allow-origin https://host.tailnet.ts.net] [--prefix /review] [--timeout 7200]
       python3 review.py --poll [--timeout 3600]     block until the reviewer clicks Send; prints the batch JSON
       python3 review.py --ack BATCH_ID              mark a batch as applied, then poll again
       python3 review.py --status
Notes land in _work/review/notes.md (plus batches/ and frames/). Run the server in the background; rerun it with a
new video to swap the video in the running server (the open page reloads itself).
"""
# Modelled on build_review_page in petergyang/video-explainer (MIT, Copyright (c) 2026 Peter Yang), scripts/review.py
import argparse, json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from review_page import acknowledge, agent_status, poll_feedback, probe, serve, write_page

WORK = os.path.join("_work", "review")


def load_scenes(tl_path, dur):
    """[(id, start, end, [lineIds])] from timeline.json "scenes", else scenes.json next to it, else one scene."""
    d = json.load(open(tl_path)) if tl_path and os.path.isfile(tl_path) else {"T": {}}
    T, end = d["T"], d.get("total", dur)
    sj = os.path.join(os.path.dirname(os.path.abspath(tl_path or ".")), "scenes.json")
    groups = dict((n, ls) for n, ls in json.load(open(sj))) if os.path.isfile(sj) else {}
    if d.get("scenes"):
        out = [(s, a, b, groups.get(s, [])) for s, a, b in d["scenes"]]
    else:
        starts = sorted((T.get(n, T.get(ls[0], 0.0) if ls else 0.0), n) for n, ls in groups.items())
        out = [(n, a, starts[i + 1][0] if i + 1 < len(starts) else end, groups[n]) for i, (a, n) in enumerate(starts)]
    if not out:
        return [("video", 0.0, dur, [])], d
    if out[0][1] > 0.05:  # lead-in title card that scenes.json does not list
        lead = next((k for k, v in T.items() if v == 0 and k not in groups), "intro")
        out.insert(0, (lead, 0.0, out[0][1], []))
    return out, d


def build_review_page(video, tl_path, work):
    dur = probe(video)[0]
    scenes, d = load_scenes(tl_path, dur)
    lines = {l["id"]: l.get("text", "") for l in json.load(open("narration/lines.json"))} if os.path.isfile("narration/lines.json") else {}
    lines.update(d.get("L", {}))
    if d.get("W"):  # word timings: the notes quote the exact words around each comment
        words = [{"text": w, "start": a, "end": b} for ws in d["W"].values() for w, a, b in ws]
    else:  # caption cues stand in for words
        words = [{"text": txt, "start": a, "end": b} for a, b, txt in d.get("caps", [])]
    words.sort(key=lambda w: w["start"])
    rows = [{"id": s, "start": a, "end": b, "layout": " ".join(ls), "visual": s,
             "spoken": " ".join(lines.get(l, "") for l in ls)} for s, a, b, ls in scenes]
    write_page(work, video, rows, words)
    return rows


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("video", nargs="?")
    ap.add_argument("--timeline", default="timeline.json")
    ap.add_argument("--port", type=int, default=30178)
    ap.add_argument("--no-open", action="store_true")
    ap.add_argument("--allow-origin", action="append", default=[], help="extra Origin to accept, e.g. the tailnet URL")
    ap.add_argument("--prefix", default="/review", help="path prefix stripped from requests (tailscale --set-path)")
    ap.add_argument("--work", default=WORK)
    ap.add_argument("--timeout", type=float)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--poll", action="store_true")
    g.add_argument("--ack", metavar="BATCH_ID")
    g.add_argument("--status", action="store_true")
    a = ap.parse_args()
    if a.poll or a.ack or a.status:
        r = poll_feedback(a.work, a.timeout or 3600) if a.poll else acknowledge(a.work, a.ack) if a.ack else agent_status(a.work)
        return print(json.dumps(r), flush=True)
    if not a.video or not os.path.isfile(a.video):
        sys.exit("usage: python3 review.py out/name-vN.mp4 [...]  (video not found)")
    scenes = build_review_page(os.path.abspath(a.video), a.timeline, a.work)
    print(f"{len(scenes)} scenes: " + ", ".join(f"{s['id']}@{s['start']:.1f}" for s in scenes), flush=True)
    serve(a.work, a.port, not a.no_open, a.timeout or 7200, a.prefix, a.allow_origin)


if __name__ == "__main__":
    main()
