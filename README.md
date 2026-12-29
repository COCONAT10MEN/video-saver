<div align="center">

<picture>
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg" />
  <img src="assets/logo.svg" width="108" alt="Video Saver" />
</picture>

# Video Saver

[![Version](https://img.shields.io/badge/Version-1.0.0-00687A?style=for-the-badge&labelColor=0B1214)](src-tauri/Cargo.toml)
[![Platforms](https://img.shields.io/badge/Platforms-Windows_%7C_Linux-3DB3CE?style=for-the-badge&labelColor=0B1214)](#install)
[![Chrome](https://img.shields.io/badge/Chrome-MV3_Extension-3DB3CE?style=for-the-badge&labelColor=0B1214)](#how-it-works)
[![Build](https://img.shields.io/github/actions/workflow/status/COCONAT10MEN/video-saver/release.yml?style=for-the-badge&labelColor=0B1214&label=Build)](https://github.com/COCONAT10MEN/video-saver/actions/workflows/release.yml)

</div>

A native Rust desktop app and Chrome extension for saving videos on Windows and Linux. Install it once and you're
done — no Developer Mode, no separate FFmpeg setup, and no extra browser tabs popping up while it saves.
Normal videos download straight over your connection; protected videos record quietly in the background
across several workers depending on what your PC can handle right now.

## See it

<table>
<tr>
<td width="50%"><img src="docs/screenshots/dashboard_downloads.png" alt="Downloads" /><br /><sub>Downloads</sub></td>
<td width="50%"><img src="docs/screenshots/dashboard_library.png" alt="Library" /><br /><sub>Library</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/dashboard_settings.png" alt="Settings (Dark)" /><br /><sub>Settings (Dark, Teal)</sub></td>
<td width="50%"><img src="docs/screenshots/settings_violet_light.png" alt="Settings (Light)" /><br /><sub>Settings (Light, Violet)</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/dashboard_extension.png" alt="Extension" /><br /><sub>Chrome Extension</sub></td>
<td width="50%"><img src="docs/screenshots/setup_1_welcome.png" alt="Setup — Welcome" /><br /><sub>Setup — Welcome</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/screenshots/setup_2_disclosure.png" alt="Setup — Chrome notice" /><br /><sub>Setup — Chrome notice</sub></td>
<td width="50%"><img src="docs/screenshots/setup_3_location.png" alt="Setup — Folders and shortcuts" /><br /><sub>Setup — Folders & shortcuts</sub></td>
</tr>
</table>

## What it does

- **Fast downloads for normal videos.** Works with direct MP4/WebM links, HLS (`.m3u8`), and DASH (`.mpd`), including separate-audio playlists at the exact resolution you pick.
- **Background saving for protected players.** Longer protected videos get split across hidden, low-priority Chrome workers and joined back together automatically. Nothing opens on your screen.
- **Picks the right speed for your PC.** Checks whether you're plugged in or on battery, battery level, Battery Saver / power profile, live wattage on laptops, free CPU, free RAM, GPU, CPU temperature, and free disk space, then runs anywhere from 1 to 8 workers at once.
- **Frosted glass UI with custom colors.** Switch between dark and light mode, tone down blur to solid surfaces if you prefer, and pick any accent color (or follow your system color).
- **Same setup wizard on Windows and Linux.** Both platforms open the same four-step installer where you read the Chrome notice, pick your install and save folders, choose shortcuts, and finish in one click.
- **Simple Chrome extension.** Pick a resolution, preview the video, and hit save — or jump straight into the desktop app from the popup.
- **Saved library built in.** Keeps track of everything inside your save folder, with search and one-click Play or Show in folder.
- **One installer, automatic updates.** Sets up the app, FFmpeg/FFprobe (bundled on Windows), the Chrome extension, optional start-on-login, and alerts you when a new version is out on GitHub.

## Install

Download the file for your system from [**Releases**](https://github.com/COCONAT10MEN/video-saver/releases/latest):

| Platform | File | Steps |
| --- | --- | --- |
| **Windows 10 / 11** | `VideoSaver-Setup-1.0.0.exe` | Run the setup file, read the Chrome notice, pick your folders and shortcuts, click **Install Video Saver** |
| **Linux (x86_64)** | `VideoSaver-Linux-1.0.0.tar.gz` | Extract the archive and run `./install.sh` to open the same setup wizard |

```bash
# Linux
tar -xzf VideoSaver-Linux-1.0.0.tar.gz
cd VideoSaver
./install.sh
```

> [!NOTE]
> **Chrome will say "Managed by your organization".** That happens because Video Saver adds a single local policy entry to install its extension automatically without making you enable Developer Mode. It only touches the Video Saver extension (`cdpcomfdponhpnpdhmmkhlpnjjkkhomm`), doesn't watch your browsing or change any other Chrome settings, and gets removed if you uninstall the app.

## How fast it is

Rough times for a **1.5-hour (90-minute)** video:

| Video / PC | Method | Workers | Typical time |
| --- | --- | --- | --- |
| Unprotected MP4 / HLS / DASH | Direct download | Full connection | **~30 s – 2 min** |
| Desktop on AC (10C/16T+, ≥12 GB free RAM, dedicated GPU) | Background parallel | **8** | **~16–18 min** |
| Laptop on AC (6C/12T, 8–16 GB RAM) | Background parallel | **4–5** | **~22–28 min** |
| Unplugged on battery (≥25%) | Background parallel | **3** | **~34–38 min** |
| Busy (≥65% CPU) or warm (≥80 °C) | Background parallel | **2–4** | **~28–50 min** |
| Battery Saver, low battery (<25%), or single-stream site | Single tab | **1** | **~92–95 min** |

If you want to cap it yourself, go to **Settings → Max parallel sections** and pick `Auto` or `1×`–`8×`.

## Updating & uninstalling

- **Updates:** When automatic updates are on, the app checks GitHub Releases and shows a banner at the top with **Update now**.
- **Uninstall on Windows:** Go to **Settings → Apps → Video Saver → Uninstall**. It cleans up the app, shortcuts, startup entry, and Chrome policy.
- **Uninstall on Linux:** Run `~/.local/opt/video-saver/VideoSaver --uninstall`. It removes the Chrome policy, startup entry, shortcuts, settings, and app folder.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Extension says "Needs repair" | Open **Extension** in the app, click **Repair extension**, then reopen Chrome |
| Extension icon doesn't show up | Close all Chrome windows and open Chrome again |
| A site won't let multiple workers play at once | It drops back to single-tab recording on its own, or you can set **Max parallel sections** to `1×` in Settings |
| Laptop is slow to save on battery | It lowers workers to 1–3 on battery, Battery Saver, or high CPU temps; plug in power for full speed |

## How it works

- **`src-tauri/`** — Native Rust desktop app and Tauri v2 backend: system tray, local HTTP server on `127.0.0.1:8782`, hidden parallel Chrome recorder, audio-overlap FFmpeg stitcher, CRX3 packer and Chrome policy installer, power and hardware checks, cross-platform installer/uninstaller, and GitHub Releases updater.
- **`src/`** — The app interface and shared four-step setup wizard, with Material 3 Expressive shapes, dynamic theme colors, frosted glass surfaces, and spring animations.
- **`extension/`** — Chrome MV3 extension that finds videos on the page, switches quality, handles previews, and sends jobs to the local app.
- **`installer/`** — Pure-Rust self-extracting Windows setup launcher (`windows/sfx/`) and Linux launcher (`linux/install.sh`).

Video Saver does not decrypt or bypass DRM. Unencrypted streams download directly, and protected players are saved through normal playback in local browser sessions.
