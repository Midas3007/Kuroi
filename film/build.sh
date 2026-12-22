#!/usr/bin/env bash
# Builds both cuts into out/: score, picture in two parts each, then sound at -14 LUFS and a poster of the last card.
# Needs Node with Playwright, ffmpeg, and Python with numpy.
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p out
python3 score.py out/score.wav
render() { local at=0 n=$1; for p in a b; do START=$at END=$((at + 624)) node render.cjs "$2" "$3" "out/$n-$p.mp4" & pids+=($!); at=$((at + 624)); done; }
pids=(); render wide 1920 1080; render vertical 1080 1920
for p in "${pids[@]}"; do wait "$p"; done
gain=$(ffmpeg -hide_banner -nostats -i out/score.wav -af loudnorm=I=-14:TP=-1.5:print_format=json -f null - 2>&1 |
  python3 -c "import sys,json,re; j=json.loads(re.search(r'\{[^{}]*\}', sys.stdin.read()).group()); print('measured_I=%s:measured_TP=%s:measured_LRA=%s:measured_thresh=%s:offset=%s' % tuple(j[k] for k in ('input_i','input_tp','input_lra','input_thresh','target_offset')))")
for n in wide vertical; do
  printf "file '%s-a.mp4'\nfile '%s-b.mp4'\n" "$n" "$n" > "out/$n.txt"
  ffmpeg -v error -y -f concat -i "out/$n.txt" -i out/score.wav -map 0:v -map 1:a -c:v copy \
    -af "loudnorm=I=-14:TP=-1.5:LRA=11:$gain:linear=true,aresample=48000" -c:a aac -b:a 192k -shortest -movflags +faststart "out/kuroi-teaser-$n.mp4"
  ffmpeg -v error -y -ss 40.5 -i "out/kuroi-teaser-$n.mp4" -frames:v 1 -q:v 2 "out/poster-$n.jpg"
done
