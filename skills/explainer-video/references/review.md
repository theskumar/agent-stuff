# Review with the user

## Review page (comments pinned to frames)

1. Start `python3 scripts/review.py out/<name>-vN.mp4 --no-open` in a background shell, and share `http://127.0.0.1:30178/`.
2. For a phone, add `--allow-origin https://<host>.<tailnet>.ts.net` and run `tailscale serve --bg --set-path /review http://localhost:30178`. The link is `https://<host>.<tailnet>.ts.net/review/`. Leave pi-web on `/` as it is. You can't test the link from the same Mac.
3. `python3 scripts/review.py --poll` waits until the reviewer clicks Send. Read `_work/review/notes.md` and every frame it lists.
4. Fix, render v(N+1), rerun step 1 with the new file (the open page reloads), then `--ack <batch_id>` and poll again. Stop when a batch arrives with `approved: true`.
5. When done: `tailscale serve --set-path /review off`, then stop the server.

## Plain link for sharing a finished file

1. Copy the video into a `phone/` folder with `-movflags +faststart`, and add an `index.html` with a `<video poster>` and a download link.
2. Run `node scripts/serve_preview.mjs <phone dir> 30177 /video`.
3. Run `tailscale serve --bg --set-path /video http://localhost:30177`. macOS Tailscale can't serve a folder directly. Leave pi-web on `/` as it is.
4. The link is `https://<host>.<tailnet>.ts.net/video/`. Add `?dl=1` to a file URL to download it to Files, then share it to Slack.
5. You can't test the link from the same Mac. When you're done, run `tailscale serve --set-path /video off` and stop the server.
