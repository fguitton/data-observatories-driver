#!/usr/bin/env sh
set -eu

log() {
  printf '[boot-deps] %s\n' "$*"
}

normalize_wrapped_env() {
  key="$1"
  raw="$(printenv "$key" 2>/dev/null || true)"
  if [ -z "$raw" ]; then
    return 0
  fi

  cleaned="$(printf '%s' "$raw" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
  if [ "$cleaned" != "$raw" ]; then
    export "$key=$cleaned"
    log "Normalized quoted env: $key"
  fi
}

normalize_runtime_env() {
  normalize_wrapped_env SERVER_DATABASE_URL
  normalize_wrapped_env SERVER_AUTH_SECRET
  normalize_wrapped_env SERVER_CONFIG_ENCRYPTION_KEY
  normalize_wrapped_env VITE_BASE_URL
  normalize_wrapped_env ALLOWED_HOSTS
  normalize_wrapped_env TRUSTED_ORIGINS
}

as_app() {
  if [ "$(id -u)" = "0" ]; then
    gosu app "$@"
    return
  fi
  "$@"
}

run_as_app() {
  if [ "$(id -u)" = "0" ]; then
    exec gosu app "$@"
  fi
  exec "$@"
}

start_as_app_background() {
  if [ "$(id -u)" = "0" ]; then
    gosu app "$@" &
    return
  fi
  "$@" &
}

normalize_runtime_env

APP_PID=""
CHROMIUM_INSTALL_PID=""

shutdown() {
  signal="$1"
  log "Received ${signal}; forwarding to child processes"

  if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
    kill -TERM "$APP_PID" 2>/dev/null || true
  fi
  if [ -n "$CHROMIUM_INSTALL_PID" ] && kill -0 "$CHROMIUM_INSTALL_PID" 2>/dev/null; then
    kill -TERM "$CHROMIUM_INSTALL_PID" 2>/dev/null || true
  fi
}

trap 'shutdown TERM' TERM
trap 'shutdown INT' INT
trap 'shutdown QUIT' QUIT
# tini -g also delivers the drain request directly to Bun. Keep the parent alive.
trap ':' USR2

# FFmpeg and Chromium are not shipped in the image. They are downloaded at start and kept in the
# data volume, so each download happens once per version.
DEPS_ROOT="${APP_DATA_DIR:-/app/data}"
UPLOAD_PATH="${UPLOAD_DIR:-$DEPS_ROOT/uploads}"
TMP_PATH="${TMP_DIR:-$DEPS_ROOT/tmp}"
ASSET_PATH="${ASSET_DIR:-$DEPS_ROOT/assets}"
FFMPEG_BIN="${FFMPEG_PATH:-$DEPS_ROOT/bin/ffmpeg}"
BIN_PATH="$(dirname "$FFMPEG_BIN")"
PW_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$DEPS_ROOT/playwright}"

# A static GPL build of FFmpeg and FFprobe, pinned by checksum. BtbN keeps month-end builds.
FFMPEG_RELEASE=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45
case "$(uname -m)" in
  x86_64)
    FFMPEG_ARCHIVE=ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz
    FFMPEG_SHA256=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da ;;
  aarch64)
    FFMPEG_ARCHIVE=ffmpeg-n8.1.3-1018-g945159fc5b-linuxarm64-gpl-8.1.tar.xz
    FFMPEG_SHA256=ecc3b94e08441bbb1d1ed4e1d27c6000d8f8e7069a74661db639b8228fce6fdd ;;
  *)
    FFMPEG_ARCHIVE=""
    FFMPEG_SHA256="" ;;
esac

# Install FFmpeg and FFprobe once, and only after they encode a test video.
install_ffmpeg() {
  if [ -x "$FFMPEG_BIN" ] && [ -x "$BIN_PATH/ffprobe" ] &&
    [ "$(cat "$BIN_PATH/ffmpeg.sha256" 2>/dev/null)" = "$FFMPEG_SHA256" ]; then
    log "FFmpeg present"
    return 0
  fi
  if [ -z "$FFMPEG_ARCHIVE" ]; then
    log "No FFmpeg build for $(uname -m). Videos wait in the queue."
    return 1
  fi
  mkdir -p "$BIN_PATH" "$TMP_PATH"
  work="$(mktemp -d "$TMP_PATH/ffmpeg.XXXXXX")"
  log "Downloading FFmpeg"
  if ! curl -fsSL --connect-timeout 20 --max-time 90 -o "$work/archive.tar.xz" \
    "$FFMPEG_RELEASE/$FFMPEG_ARCHIVE"; then
    log "FFmpeg download failed. Videos wait in the queue until a restart installs it."
  elif ! echo "$FFMPEG_SHA256  $work/archive.tar.xz" | sha256sum -c - >/dev/null 2>&1; then
    log "FFmpeg download has the wrong checksum. Not installed."
  elif ! tar -xJf "$work/archive.tar.xz" -C "$work" --strip-components=2 --wildcards \
    '*/bin/ffmpeg' '*/bin/ffprobe' ||
    ! "$work/ffmpeg" -v error -f lavfi -i color=size=32x32 -frames:v 1 -c:v libx264 \
      -pix_fmt yuv420p "$work/check.mp4" ||
    [ "$("$work/ffprobe" -v error -select_streams v:0 -show_entries stream=codec_name \
      -of csv=p=0 "$work/check.mp4")" != h264 ]; then
    log "Downloaded FFmpeg does not run. Not installed."
  else
    rm -f "$BIN_PATH/ffmpeg.sha256"
    mv "$work/ffmpeg" "$FFMPEG_BIN"
    mv "$work/ffprobe" "$BIN_PATH/ffprobe"
    echo "$FFMPEG_SHA256" > "$BIN_PATH/ffmpeg.sha256"
    rm -rf "$work"
    log "FFmpeg installed"
    return 0
  fi
  rm -rf "$work"
  return 1
}

# Studio launches Chromium headless only, so install just its headless shell. Playwright downloads
# the build matching its version, and skips one already present.
install_chromium() {
  if bun /app/node_modules/playwright/cli.js install --only-shell chromium >/dev/null; then
    log "Chromium ready"
  else
    log "Chromium download failed. Stills and slide previews wait until a restart installs it."
  fi
}

# The installers run as their own process, without the parent's signal handling.
case "${1:-}" in
  install-ffmpeg|install-chromium) trap - TERM INT QUIT USR2 ;;
esac
case "${1:-}" in
  install-ffmpeg) install_ffmpeg; exit $? ;;
  install-chromium) install_chromium; exit 0 ;;
esac

# Create writable runtime folders on every boot.
mkdir -p "$DEPS_ROOT" "$UPLOAD_PATH" "$TMP_PATH" "$ASSET_PATH" "$BIN_PATH" "$PW_PATH"
if [ "$(id -u)" = "0" ]; then
  chown -R app:app "$DEPS_ROOT" "$UPLOAD_PATH" "$TMP_PATH" "$ASSET_PATH" "$BIN_PATH" \
    "$PW_PATH" >/dev/null 2>&1 || true
fi

# Studio needs FFprobe before it starts: the upgrade migration checks videos with it.
# The capture worker needs only Chromium.
if [ "${VIZZY_CAPTURE_WORKER:-}" != "only" ]; then
  as_app "$0" install-ffmpeg || true
fi
start_as_app_background "$0" install-chromium
CHROMIUM_INSTALL_PID="$!"

if [ "${VIZZY_CAPTURE_WORKER:-}" = "only" ]; then
    log "Starting presentation capture worker"
    start_as_app_background bun .output/capture-worker/worker.mjs
else
    log "Starting app server"
    start_as_app_background bun --dns-result-order="${DNS_RESULT_ORDER:-ipv4first}" .output/server/index.mjs
fi
APP_PID="$!"

set +e
while :; do
  wait "$APP_PID"
  APP_EXIT_CODE="$?"
  # A trapped signal interrupts wait before the server has finished draining.
  if ! kill -0 "$APP_PID" 2>/dev/null; then break; fi
done
set -e

if [ -n "$CHROMIUM_INSTALL_PID" ] && kill -0 "$CHROMIUM_INSTALL_PID" 2>/dev/null; then
  wait "$CHROMIUM_INSTALL_PID" 2>/dev/null || true
fi

exit "$APP_EXIT_CODE"
