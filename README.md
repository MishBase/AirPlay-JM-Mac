# AirPlay JM for macOS

An Electron app for controlling [UxPlay](https://github.com/FDH2/UxPlay) on Apple Silicon macOS. The app opens a desktop window and launches UxPlay for AirPlay mirroring. UxPlay displays mirrored video in its own window.

## Requirements

- Apple Silicon macOS 12 or later

The built app includes UxPlay, FFmpeg, and the GStreamer plugins it uses. The person opening the app does not need Homebrew, Python, or Node.js.

## Run from source

From source, install Node.js, Homebrew, CMake, pkgconf, libplist, GStreamer, and FFmpeg. Clone the official UxPlay source into `.runtime-src/UxPlay`, then run `npm install`, `npm run bundle:runtime`, and `npm start` from this folder. The build script applies `patches/uxplay-phone-capture.patch` and compiles UxPlay.

## Build a Mac app

```sh
cd mac
npm run dist
```

The `.dmg`, `.zip`, and unpacked `.app` are written to `mac/dist/`. The local build uses an ad-hoc signature. For distribution to other Macs without Gatekeeper warnings, sign with a Developer ID Application certificate and notarize with Apple.

When transferring the ZIP to another Apple Silicon Mac, send the finished `.zip` file and extract it there. If macOS blocks this unnotarized build, try opening it once, then go to **System Settings → Privacy & Security → Open Anyway**. A build that opens without that approval requires Developer ID signing and notarization.

The app uses only its bundled media runtime when packaged. It saves settings in the macOS app data directory and captures in `~/Movies/AirPlay JM`. **Screenshot** captures the visible UxPlay phone window. It requires macOS Screen Recording permission for AirPlay JM. **Record Phone** asks the phone for a fresh video keyframe, then saves its incoming video and AirPlay audio directly to MP4. It does not record the Mac display or microphone. Enable AirPlay Audio in the app to include the phone's audio; audio is present only when the phone sends it. The keyframe request uses the AirPlay event-channel implementation adapted from [RosellaView's UxPlay fork](https://github.com/regulad/UxPlay/tree/rosella/lib), whose `raop_events` files retain their original LGPL copyright notice.
