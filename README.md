<p align="center">
  <img src="store-assets/promo-marquee-1400x560.png" alt="X Media — X video controls. Finally consistent." width="100%" />
</p>

<h1 align="center">X Media</h1>

<p align="center">
  <strong>Consistent volume, studio-grade audio leveling, instant 1080p quality presets, and clean feed sizing for X.com.</strong>
</p>

<p align="center">
  <a href="https://github.com/Bil8l/x-media/releases/latest">
    <img src="https://img.shields.io/github/v/release/Bil8l/x-media?style=for-the-badge&color=1d9bf0&label=Download" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/Manifest-V3-0f172a?style=for-the-badge" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Privacy-100%25%20Local-16a34a?style=for-the-badge" alt="100% Local" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-334155?style=for-the-badge" alt="MIT License" />
  </a>
</p>

---

Stops X.com from resetting your volume, re-muting every clip as you scroll, blasting loud audio spikes, or starting videos in blurry 360p. Set your preferences once and enjoy a clean, consistent player across every video and open tab.

Both a **standalone browser extension** (Chrome, Edge, Brave, Arc, Vivaldi, Opera) and a **Tampermonkey userscript** are included — free and open source.

---

## Install

### Option 1: Browser Extension (Recommended — Chrome / Edge / Brave / Arc / Vivaldi)

1. Download **`x-media-v1.1.1.zip`** from the [**Latest Release**](https://github.com/Bil8l/x-media/releases/latest) and extract the folder.
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted folder.
5. Pin **X Media** to your toolbar and refresh `x.com`.

### Option 2: Tampermonkey / Violentmonkey Userscript (1-Click)

1. Install **Tampermonkey** or **Violentmonkey** in your browser.
2. Click [**Install `x-consistent-volume.user.js`**](https://raw.githubusercontent.com/Bil8l/x-media/main/x-consistent-volume.user.js) and confirm installation.
3. Refresh `x.com`.

---

## Highlights

| Consistent Volume & Auto-Unmute | Studio-Grade Audio Leveler |
| :---: | :---: |
| ![Consistent Volume](store-assets/screenshot-1-volume.png) | ![Audio Leveler](store-assets/screenshot-2-leveler.png) |

| Instant HLS Video Quality | Distraction-Free Wide Feed |
| :---: | :---: |
| ![Instant Quality](store-assets/screenshot-3-quality.png) | ![Clean Wide Feed](store-assets/screenshot-4-feed.png) |

---

## Features

- **Consistent volume & X player sync:** Dragging X.com's own vertical volume slider (or the popup slider / `25 / 50 / 75 / 100` presets) immediately locks that volume across every video and open tab with zero spikes or icon flicker.
- **Auto-unmute on scroll (smart per-video mute):** Automatically unmutes every new or recycled video in the timeline, replies, and full-screen modal. Muting a single annoying clip mutes only that clip while the next video unmutes automatically.
- **Studio-grade Audio Leveler (`AudioWorklet` DSP):** Real-time Green–Yellow–Red volume meter with draggable threshold handles:
  - **Purple Quiet Boost** (`-46` to `-6 dB`, default `-18.0 dB`): stereo ITU-R BS.1770-4 K-weighted upward booster that lifts whispered clips smoothly without boosting background noise.
  - **Yellow Peak Limiter** (`-42` to `-0.5 dB`, default `-3.0 dB`, `Soft` / `Pro` / `Firm` modes): `5 ms` lookahead mastering limiter + C¹ soft-knee compressor that caps sudden blasts cleanly.
- **Instant HLS video quality presets:** Choose `Auto`, `360`, `480`, `720`, `1080`, or `Best` — intercepts X.com's `.m3u8` master playlists over both `fetch` and `XMLHttpRequest` so videos start sharp on frame one.
- **Search-only right sidebar & feed width scaling:** Strip sidebar distractions (Trends, Premium promos, Who to follow, footer) while keeping the Search bar intact, and scale feed width smoothly from `100%` up to `200%`.
- **Smart playback & layout toggles:**
  - **Captions on mute:** Automatically enables closed captions when muted or at `0%`, and hides them when volume is raised.
  - **Pause away / Resume back:** Automatically pauses videos when switching tabs or leaving the window (with optional auto-resume on return).
  - **No extra bar:** Strips overlapping native browser `<video controls>` while keeping X.com's custom player intact.
  - **Autoplay-policy safe & skips silent GIFs:** Never stalls on fresh tabs before your first click, and ignores silent GIF loops (`tweet_video`).

![Smart Controls](store-assets/screenshot-5-toggles.png)

---

## Privacy

**100% local.** X Media does not collect, transmit, or share any personal data, analytics, or browsing history. All preferences are stored strictly on your device using `chrome.storage.local`. See [PRIVACY.md](PRIVACY.md) for details.

---

## License

Released under the [MIT License](LICENSE).  
*X Media is an independent open-source project and is not affiliated with X Corp.*
