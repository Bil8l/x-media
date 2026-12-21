# X.com Consistent Volume & Auto-Unmute

Stops X.com from resetting video volume and re-muting every time you scroll to a new video. Set your volume once (either in X.com's own video player or in the settings panel) and every video stays locked to that volume and automatically unmuted.

Both a **Tampermonkey userscript** and a **standalone Chrome/Edge/Brave extension** are included — pick whichever you prefer.

---

## Option 1: Tampermonkey Userscript (Easiest)

File: `x-consistent-volume.user.js`

1. Install **Tampermonkey** (or Violentmonkey) in your browser.
2. Click the Tampermonkey icon → **Create a new script…**
3. Delete the placeholder template, paste the entire contents of `x-consistent-volume.user.js`, and press **Ctrl+S** to save.
4. Refresh `x.com`.

### How to use (Tampermonkey)
- **Adjust volume directly on X.com:** Move the volume slider on any X.com video — it automatically saves that volume and applies it to every video as you scroll.
- **Open the Settings panel:** Click the Tampermonkey toolbar icon on `x.com` → **⚙️ Volume Settings** to set an exact percentage, use presets (`25% / 50% / 75% / 100%`), toggle global mute, or configure options.

---

## Option 2: Standalone Browser Extension (Chrome / Edge / Brave)

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder (`X.com`).
4. Pin **X.com Consistent Volume** to your toolbar and refresh `x.com`.

---

## Features

- **Control directly from X.com's player:** Dragging X.com's vertical volume slider (knob or track) immediately saves and locks that volume across all videos and open tabs.
- **Audio leveling & interactive meter controls:** Single shared-bus `AudioWorklet` mastering processor (`5 ms` lookahead peak limiter, C¹ soft-knee feed-forward compressor with zero hidden makeup gain, stereo ITU-R BS.1770-4 K-weighted upward quiet booster) controlled directly on the live Green-Yellow-Red volume meter: drag the **purple Boost line** (`-46` to `-6 dB`, default `-18.0 dB`; slide all the way left to disable, click/drag from the left edge to re-enable) to lift only low-volume media up to a comfortable level, and drag the **yellow Limiter line** (`-42` to `-0.5 dB`, default `-3.0 dB`, `Soft` / `Pro` / `Firm` modes; slide all the way right for no limit, click/drag from the right edge to re-enable) to cap loud peaks cleanly.
- **Video quality preset selector:** Choose `Auto`, `Max`, `1080p`, `720p`, `480p`, or `360p` (intercepts X.com's HLS `.m3u8` master playlists over both `fetch` and `XMLHttpRequest` so videos start immediately at your chosen resolution).
- **Search-only right sidebar:** Optionally hides right-sidebar clutter (Trends, Premium, Who to follow, Footer) while keeping the search bar and typeahead dropdown clean and accessible (collapses completely on pages with no sidebar search bar like `/explore` or `/search`).
- **Hide duplicate controls:** Strips and hides the overlapping native browser `<video controls>` bar while keeping X.com's custom video player controls clean.
- **Zero volume spikes or icon flicker:** Intercepts `HTMLMediaElement.prototype.volume` and `muted` at `document_start`, blocking X.com's programmatic resets before they happen while keeping X's player UI in sync.
- **Auto-unmute on scroll:** Automatically unmutes every new or recycled video in the feed, replies, and full-screen modal.
- **Smart per-video mute:** By default, muting a single annoying clip on X.com mutes only that clip while new videos you scroll to still unmute automatically (configurable via *Always unmute new videos*).
- **Autoplay-policy safe:** If your browser blocks unmuted autoplay on a fresh tab before your first click, videos keep playing silently instead of stalling, and audio unlocks automatically on your very first click or keypress.
- **Skips GIFs & non-video audio:** Ignores silent X.com GIFs (`tweet_video`) and `<audio>` elements.
