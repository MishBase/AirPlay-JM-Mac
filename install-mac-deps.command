#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"

if ! command -v brew >/dev/null 2>&1; then
  echo "Homebrew is not installed. Install it from https://brew.sh first."
  read -p "Press Enter to exit..."
  exit 1
fi

echo "Installing/updating UxPlay, GStreamer plugins (VideoToolbox hardware decode), and FFmpeg..."
brew install uxplay gstreamer ffmpeg

echo ""
echo "Done! Open AirPlay JM.app, or run 'npm start' from the mac folder."
read -p "Press Enter to close..."
