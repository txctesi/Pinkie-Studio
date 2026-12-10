# Third-party software in Pinkie Studio

Pinkie Studio is free software under the GNU Affero General Public License v3.0 only (see LICENSE).
Source code: https://github.com/txctesi/Pinkie-Studio

It includes or uses:

| Component | License | Use |
|---|---|---|
| Electron (Chromium, Node.js) | MIT and others | application runtime |
| tiktok-live-connector 2.5.0 | AGPL-3.0-only | TikTok LIVE chat |
| mysql2 | MIT | SAM Broadcaster database |
| NAudio | MIT (audio/NAudio-LICENSE.txt) | Windows audio capture and volume |
| onnxruntime-node 1.23.0 | MIT | Supertonic 3 voice (TTS) |
| Supertonic Node.js helper (tts/supertonic.mjs, adapted) | MIT, © Supertone Inc. | Supertonic 3 voice (TTS) |
| URW Base35 sans font (overlays/assets/sans.otf) | AGPL-3.0 with font exception (overlays/assets/URW-FONTS-LICENSE.txt) | alerts overlay |
| FFmpeg (LGPL build, resources/encoder) | LGPL-2.1-or-later (FFmpeg-LICENSE.txt) | encoding, tags, silence detection |

Live chat code for YouTube, Twitch and Kick is adapted from Pink Live Chat (same author, AGPL-3.0).

TTS, alerts, the Gift Jar and the Top 5 likes are ported from Pinkie LIVE and the Pinkie TikTok agent (same author).

The Supertonic 3 voice model is not included in the installer. On first use it is read from an installed Pinkie LIVE,
or downloaded from Hugging Face (Supertone/supertonic-3, or a verbatim mirror) into the Pinkie Studio data folder.
The model weights are licensed by Supertone Inc. under the BigScience Open RAIL-M License, with its use restrictions.
