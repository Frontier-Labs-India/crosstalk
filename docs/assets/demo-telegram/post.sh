#!/usr/bin/env bash
# Post-production for the phone recording. Needs ffmpeg (FFMPEG=/path/to/ffmpeg to choose one). See README.md, step 6.
#   post.sh IN.mp4 [--out DIR] [--trim START,END]... [--preset iphone|android] [--crop X,Y,W,H] [--blur X,Y,W,H]...
#               [--fill X,Y,W,H]... [--captions FILE.srt] [--poster-at SECONDS]
#   post.sh IN.mp4 --preview SECONDS [same options]   one PNG: the frame after crop, blur boxes outlined in red
#   post.sh --check FILE                               leak check: fails on any tag outside a short allowlist or any
#                                                      stream but one video stream; contact sheets (a frame a second)
# --trim keeps a range in seconds; give it more than once to keep several and cut the waits between them (the
# captions are timed against the cut result). Rectangles are fractions of the frame (0 to 1): X,Y = top-left corner,
# W,H = size. --crop is taken from the rotated source; --blur and --fill (a solid black box: use it for codes and
# names, blurred text can sometimes be read back) from the frame after the crop. Writes telegram-demo.mp4, .webm,
# .gif (<= 1.5 MB) and telegram-demo-poster.png into DIR (default: a new private dir, mktemp -d /var/tmp/telegram-demo-*).
# A given DIR must be yours, private and not a symlink (or not exist yet); files are written there under temporary
# names and renamed into place.
# No audio, no metadata (GPS/location included).
set -euo pipefail
FF=${FFMPEG:-ffmpeg}
die() { echo "post.sh: $1" >&2; exit 2; }
command -v "$FF" >/dev/null || die "needs ffmpeg (or FFMPEG=/path/to/ffmpeg)"
ffq() { "$FF" -hide_banner -nostdin -loglevel error "$@"; }
# Writes with no metadata, no chapters, no encoder tags. -map_metadata -1 drops the global tags (where phones put
# location: com.apple.quicktime.location.ISO6709, location, location-eng); filtered streams carry none of their own.
STRIP=(-map_metadata -1 -map_chapters -1 -fflags +bitexact -flags:v +bitexact -an -sn -dn)

if [ "${1:-}" = --check ]; then
  f=${2:?usage: post.sh --check FILE}; [ -f "$f" ] || die "no $f"
  # MP4/MOV: also expose XMP (a uuid box ffmpeg otherwise ignores); other demuxers reject the option.
  xmp=(); case $f in *.mp4 | *.mov | *.m4v | *.MP4 | *.MOV) xmp=(-export_xmp 1) ;; esac
  info=$("$FF" -hide_banner -nostdin ${xmp[@]+"${xmp[@]}"} -i "file:$f" 2>&1 || true)  # ffmpeg exits 1 with no output file named; the dump is what we want
  echo "== $f:"; sed -n '/^Input/,$p' <<<"$info" | grep -v 'At least one output' || true
  # Allowlist, not a denylist: every tag line must be one of the few a post.sh output carries, with its expected value,
  # and the file must hold exactly one stream, a video stream.
  bad=$(sed -n '/^Input/,$p' <<<"$info" | awk '
    /At least one output/ || /^Input #/ || /^ *Duration:/ || /^ *Metadata:$/ { next }
    /^ *Stream #/ { n++; if ($0 !~ /: Video: /) print "not a video stream: " $0; next }
    {
      line = $0; sub(/^ +/, "", line); k = line; sub(/ *:.*/, "", k); v = line; sub(/^[^:]*: */, "", v); k = tolower(k)
      if (k == "major_brand" && v ~ /^[a-z0-9 ]{4}$/) next
      if (k == "minor_version" && v ~ /^[0-9]+$/) next
      if (k == "compatible_brands" && v ~ /^([a-z0-9]{4})+$/) next
      if (k == "handler_name" && v == "VideoHandler") next
      if (k == "vendor_id" && v == "[0][0][0][0]") next
      if (k == "encoder" && v ~ /^Lav[cf]( [A-Za-z0-9_-]+)?$/) next
      if (k == "duration" && v ~ /^[0-9]+:[0-9][0-9]:[0-9][0-9]\.[0-9]+$/) next
      print "unexpected: " line
    }
    END { if (n != 1) print "streams: " n+0 " (want exactly one video stream)" }')
  if [ -n "$bad" ]; then printf '%s\n' "$bad"; echo "FOUND: do not publish this file"; exit 1; fi
  echo "== tags and streams: only the allowed ones"
  case $f in *.png) exit 0 ;; esac
  sheets=$(mktemp -d "${TMPDIR:-/var/tmp}/telegram-demo-check-XXXXXX")
  ffq -y -i "file:$f" -vf "fps=1,scale=216:-2,tile=6x5:padding=4" -fps_mode vfr "file:$sheets/sheet-%02d.png"
  echo "== contact sheets (a frame every second): $sheets/sheet-*.png  Look at every one: names, numbers, codes, notifications."
  exit 0
fi

IN=${1:?usage: post.sh IN.mp4 [options] (see the top of this file)}; shift
[ -f "$IN" ] || die "no input $IN"
OUT=""; TRIMS=(); CROP=""; BLURS=(); FILLS=(); CAPS=""; POSTER_AT=3; PREVIEW=""
frac='(0|1|0?\.[0-9]+)'; rect="^$frac,$frac,$frac,$frac\$"
checkrect() { # value: four fractions, inside the frame
  [[ $1 =~ $rect ]] || die "$1: give X,Y,W,H as fractions from 0 to 1, e.g. 0,0.06,1,0.9"
  awk -F, '{ exit !($3 > 0 && $4 > 0 && $1 + $3 <= 1.0001 && $2 + $4 <= 1.0001) }' <<<"$1" || die "$1: the rectangle leaves the frame"
}
while [ $# -gt 0 ]; do
  case $1 in
    --out) OUT=${2:?}; shift ;;
    --trim) TRIMS+=("${2:?}"); shift ;;
    --crop) checkrect "${2:?}"; CROP=$2; shift ;;
    --blur) checkrect "${2:?}"; BLURS+=("$2"); shift ;;
    --fill) checkrect "${2:?}"; FILLS+=("$2"); shift ;;
    --captions) CAPS=${2:?}; shift ;;
    --poster-at) POSTER_AT=${2:?}; shift ;;
    --preview) PREVIEW=${2:?}; shift ;;
    # Portrait screen recordings. Crop drops the status bar (time, carrier, battery) and the home/navigation bar; the
    # blur covers the chat header (bot avatar and name). Check with --preview and adjust: see README.md, step 6.
    --preset)
      case ${2:?} in
        iphone) CROP=0,0.065,1,0.895; BLURS+=(0,0,1,0.085) ;;
        android) CROP=0,0.045,1,0.915; BLURS+=(0,0,1,0.075) ;;
        *) die "--preset is iphone or android" ;;
      esac; shift ;;
    *) die "unknown option $1" ;;
  esac; shift
done
num='^[0-9]+(\.[0-9]+)?$'
[[ $POSTER_AT =~ $num ]] || die "--poster-at takes seconds"
sel=""
for t in ${TRIMS[@]+"${TRIMS[@]}"}; do
  [[ $t =~ ^([0-9]+(\.[0-9]+)?),([0-9]+(\.[0-9]+)?)$ ]] || die "--trim takes START,END in seconds, e.g. 2.5,48"
  sel+="${sel:++}between(t\\,${BASH_REMATCH[1]}\\,${BASH_REMATCH[3]})"
done
if [ -n "$CAPS" ]; then
  [ -f "$CAPS" ] || die "no captions file $CAPS"
  # The path goes inside a filter expression: allow only plain characters rather than escape.
  [[ $CAPS =~ ^[A-Za-z0-9/._-]+$ ]] || die "captions path: use letters, digits and / . _ - only"
fi

# Filter: 30 fps -> kept ranges, joined -> crop -> at most 1080 wide, even sizes -> each blur box -> captions.
f() { awk -F, -v i="$2" '{ print $i }' <<<"$1"; }
vf="[0:v]fps=30,"
[ -z "$sel" ] || [ -n "$PREVIEW" ] || vf+="select=$sel,setpts=N/30/TB,"
[ -z "$CROP" ] || vf+="crop=trunc(iw*$(f "$CROP" 3)/2)*2:trunc(ih*$(f "$CROP" 4)/2)*2:iw*$(f "$CROP" 1):ih*$(f "$CROP" 2),"
vf+="scale='min(1080,iw)':-2:flags=lanczos,setsar=1[v0]"
k=0
for b in ${BLURS[@]+"${BLURS[@]}"}; do
  x=$(f "$b" 1) y=$(f "$b" 2) w=$(f "$b" 3) h=$(f "$b" 4)
  if [ -n "$PREVIEW" ]; then
    vf+=";[v$k]drawbox=x=iw*$x:y=ih*$y:w=iw*$w:h=ih*$h:color=red:t=4[v$((k + 1))]"
  else
    vf+=";[v$k]split[m$k][c$k];[c$k]crop=trunc(iw*$w/2)*2:trunc(ih*$h/2)*2:iw*$x:ih*$y,boxblur=luma_radius=min(w\\,h)/4:luma_power=4:chroma_radius=min(cw\\,ch)/4:chroma_power=4[b$k];[m$k][b$k]overlay=x=main_w*$x:y=main_h*$y[v$((k + 1))]"
  fi
  k=$((k + 1))
done
for b in ${FILLS[@]+"${FILLS[@]}"}; do
  vf+=";[v$k]drawbox=x=iw*$(f "$b" 1):y=ih*$(f "$b" 2):w=iw*$(f "$b" 3):h=ih*$(f "$b" 4):color=black:t=fill[v$((k + 1))]"; k=$((k + 1))
done
[ -z "$CAPS" ] || { vf+=";[v$k]subtitles=filename=$CAPS:force_style='FontSize=11,Outline=1.5,MarginV=30'[v$((k + 1))]"; k=$((k + 1)); }

# The output dir: a fresh private one, or the owner's own private dir. Never a shared or pre-planted path.
mine() { [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ] && [ -z "$(find "$1" -maxdepth 0 \( -perm -020 -o -perm -002 \))" ]; }
if [ -z "$OUT" ]; then OUT=$(mktemp -d "/var/tmp/telegram-demo-XXXXXX")
else
  while [[ $OUT == */ ]]; do OUT=${OUT%/}; done; [ -n "$OUT" ] || die "--out / is not an output dir"
  if [ -e "$OUT" ] || [ -L "$OUT" ]; then
    mine "$OUT" || die "$OUT must be your own directory, not a symlink, not writable by group or others"
    [ -n "$(find "$OUT" -maxdepth 0 -perm 700)" ] || die "$OUT must be private (chmod 700 $OUT): previews are not blurred"
  else mkdir -m 700 -- "$OUT"; fi
  # No symlink anywhere on the way: the resolved path must be the given one.
  abs=$(cd -- "$OUT" && pwd -L) && real=$(cd -P -- "$OUT" && pwd -P) && [ "$abs" = "$real" ] || die "$OUT goes through a symlink; give the real path"
fi
noclobber() { for o in "$@"; do
  { [ -e "$o" ] && { [ "$o" -ef "$IN" ] || { [ -n "$CAPS" ] && [ "$o" -ef "$CAPS" ]; }; }; } && die "$o is an input; choose another --out"
  [ ! -L "$o" ] || die "$o is a symlink; not writing through it"
done; }

if [ -n "$PREVIEW" ]; then
  [[ $PREVIEW =~ $num ]] || die "--preview takes seconds"
  P="$OUT/preview-$PREVIEW.png"; noclobber "$P"
  ffq -y -ss "$PREVIEW" -i "file:$IN" -filter_complex "$vf" -map "[v$k]" -frames:v 1 "${STRIP[@]}" "file:$OUT/.part-preview.png"
  mv -f -- "$OUT/.part-preview.png" "$P"
  echo "$P (red boxes = what --blur covers, black = --fill)"; exit 0
fi

MP4="$OUT/telegram-demo.mp4" WEBM="$OUT/telegram-demo.webm" GIF="$OUT/telegram-demo.gif" PNG="$OUT/telegram-demo-poster.png"
noclobber "$MP4" "$WEBM" "$GIF" "$PNG"
# Work under temporary names in the private dir; rename into place only when all four are done.
tM="$OUT/.part-demo.mp4" tW="$OUT/.part-demo.webm" tG="$OUT/.part-demo.gif" tP="$OUT/.part-poster.png"
rm -f -- "$tM" "$tW" "$tG" "$tP"
ffq -y -i "file:$IN" -filter_complex "$vf" -map "[v$k]" "${STRIP[@]}" \
  -c:v libx264 -preset slow -crf 23 -pix_fmt yuv420p -threads 4 -movflags +faststart "file:$tM"
# Everything else comes from the finished MP4, so crop, blur and captions are applied in one place.
ffq -y -i "file:$tM" "${STRIP[@]}" -c:v libvpx-vp9 -crf 38 -b:v 0 -deadline good -cpu-used 2 -row-mt 0 -threads 1 "file:$tW"
ffq -y -ss "$POSTER_AT" -i "file:$tM" -frames:v 1 "${STRIP[@]}" "file:$tP"
[ -s "$tP" ] || die "no poster frame at ${POSTER_AT}s: --poster-at is past the end of the (trimmed) clip"
max=$((1536 * 1024)); fit=""
for fps in 12 10 8; do for w in 480 400 360 320 280 240; do
  ffq -y -i "file:$tM" -filter_complex "fps=$fps,scale=$w:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" \
    -loop 0 "${STRIP[@]}" "file:$tG"
  [ "$(wc -c < "$tG")" -le $max ] && { fit="${w}px, ${fps} fps"; break 2; }
done; done
[ -n "$fit" ] || { rm -f -- "$tG"; die "no GIF under 1.5 MB even at 240px/8fps: trim the clip (--trim) and run again"; }
mv -f -- "$tM" "$MP4"; mv -f -- "$tW" "$WEBM"; mv -f -- "$tG" "$GIF"; mv -f -- "$tP" "$PNG"
ls -l "$MP4" "$WEBM" "$GIF" "$PNG" | awk '{ print $5, $NF }'
echo "GIF at $fit. Now run: bash $(dirname "$0")/post.sh --check $MP4   (and on the .webm, .gif and poster; look at every contact sheet)"
