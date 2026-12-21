# Privacy Policy for X Media

**Last updated:** December 22, 2026

X Media is a browser extension that improves media playback and layout controls on X.com (`x.com` and `twitter.com`). Your privacy is important, and X Media is designed to work **100% locally in your browser**.

## Data Collection

**X Media does not collect, store, transmit, sell, or share any personal or browsing data.**

- No analytics, telemetry, crash reporting, or tracking scripts are included.
- No audio, video, browsing history, account details, or page content ever leaves your device.
- X Media makes **zero** network requests to external developer servers.

## Local Storage

X Media uses Chrome's built-in `chrome.storage.local` API solely to save your preferences on your device, including:

- Preferred video volume percentage and mute state
- Audio leveler settings (quiet boost threshold, peak limiter ceiling, and limiter mode)
- Video quality preset and feed width scaling percentage
- Playback and layout toggles (auto-unmute, captions on mute, hide sidebar, pause on tab switch, hide duplicate browser controls)

These settings remain strictly on your device and can be cleared at any time by removing the extension or clearing extension storage in your browser.

## Permissions Used

- **`storage`**: Required to persist your playback, audio leveler, and layout preferences locally across sessions and open X.com tabs.
- **Host access (`https://x.com/*`, `https://*.x.com/*`, `https://twitter.com/*`, `https://*.twitter.com/*`)**: Required exclusively so X Media can apply your chosen volume, audio leveling, video quality presets, and feed layout settings directly on X.com pages.

## Contact

If you have questions about this privacy policy, please open an issue on the extension's repository or contact the developer via the Chrome Web Store support tab.
