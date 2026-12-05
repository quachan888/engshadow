#!/bin/sh
# YouTube breaks yt-dlp regularly; grab the latest release on every start
# (set YTDLP_AUTO_UPDATE=0 to disable).
if [ "${YTDLP_AUTO_UPDATE:-1}" = "1" ]; then
  pip install -q -U "yt-dlp[default]" || echo "yt-dlp update failed, using bundled version"
fi
exec "$@"
