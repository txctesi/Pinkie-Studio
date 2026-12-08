# Pinkie Studio

Live production for Windows: scenes and sources, music decks with Auto DJ and the SAM Broadcaster library,
radio encoders, multi-platform streaming (YouTube, Twitch, TikTok, Kick) and a merged live chat.

Website: https://pinkie-studio.eu · Contact: contact@pinkie-studio.eu

## License

GNU Affero General Public License v3.0 only — see [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Build

Windows, Node.js 22:

```
npm install
npm start        # run from source
npm run dist     # installer in dist/
```

The OAuth apps (YouTube, Twitch, TikTok, Kick) are read from `oauth-apps.json`, which is **not** in this repository.
Without it, every user can enter their own client IDs in Settings → Accounts → Advanced.
GitHub Actions builds the installer on every push (`.github/workflows/build.yml`), creating `oauth-apps.json`
from the `OAUTH_APPS_JSON` repository secret, and publishes a Release for every `v*` tag.
