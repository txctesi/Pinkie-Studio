# Pinkie Studio — build complet din surse (Electron + electron-builder)

Proiectul ăsta face installerul `Pinkie-Studio-0.13.7-Setup.exe` din surse, cu Electron, logo-ul nou pe `.exe`, pe installer și pe fereastră, și toate update-urile până la 0.13.7.

## O singură dată, pe PC-ul cu Windows

1. Instalează **Node.js 22 LTS** de pe https://nodejs.org (varianta „LTS”, cu opțiunile implicite).
2. Dezarhivează proiectul, de exemplu în `D:\Pinkie-Studio-Build`.
3. **FFmpeg:** copiază tot conținutul folderului `resources\encoder` din Pinkie Studio instalat acum în `build\encoder` din proiect (trebuie să ajungă `build\encoder\ffmpeg.exe`). Folderul ăla îl găsești cu click dreapta pe scurtătura Pinkie Studio → **Open file location** → `resources\encoder`.
4. **Versiunea Electron:** click dreapta pe `Pinkie Studio.exe` (din folderul instalat acum) → **Properties → Details → Product version**. Dacă nu e `45.1.0`, scrie exact versiunea de acolo în `package.json`, la `"electron": "…"`. Așa build-ul nou rulează pe același Electron/Chromium ca acum și nu schimbă nimic la audio, YouTube sau captură.
5. Deschide **Command Prompt** în folderul proiectului (în bara de adrese din Explorer scrie `cmd` și Enter) și rulează:
   ```
   npm install
   ```

## Testare fără instalare

```
npm start
```
Pornește Pinkie Studio direct din surse. Folosește aceleași setări ca versiunea instalată (`%APPDATA%\Pinkie Studio`): SAM, conturi, desktopuri, Auto/Manual. Închide întâi versiunea instalată.

## Installerul

```
npm run dist
```
Rezultatul: `dist\Pinkie-Studio-0.13.7-Setup.exe`. (`npm run pack` face doar folderul `dist\win-unpacked`, fără installer, pentru verificări rapide.)

Installerul:
- întreabă pentru cine instalează: **pentru toți utilizatorii** (implicit, în Program Files, cere drepturi de administrator) sau **doar pentru mine** (în `%LOCALAPPDATA%\Programs`, fără admin), apoi unde;
- pune scurtături pe Desktop și în Start Menu, cu logo-ul nou;
- la dezinstalare **păstrează** setările din `%APPDATA%\Pinkie Studio`;
- un installer nou se instalează peste cel vechi (același `appId`).

După ce instalezi build-ul nou și verifici că merge, vechea instalare (folderul de acum) poate fi ștearsă. Setările sunt în `%APPDATA%`, nu în folderul ăla.

## La o versiune nouă

1. Modifici fișierele (sau pui peste ele fișierele dintr-un update).
2. Crești `"version"` în `package.json`.
3. `npm run dist`.

## Ce conține proiectul

| Ce | Unde |
|---|---|
| Codul aplicației (0.13.7) | fișierele `.cjs`, `.js`, `.html`, `.css` din rădăcină |
| Captura audio (NAudio + PowerShell) | `audio\` |
| ID-urile aplicației Twitch și Google | `oauth-apps.json` (intră în installer; nu conține contul tău) |
| Logo | `build\icon.ico` (exe, installer, scurtături), `icon.png` (fereastra aplicației) |
| FFmpeg | `build\encoder\` → `resources\encoder\` în aplicația instalată |

Aplicația nu e împachetată într-o arhivă asar (`"asar": false`): fișierele rămân pe disc ca în versiunea de acum, pentru că PowerShell trebuie să poată rula `audio\loopback.ps1` și `NAudio.dll`.

## De știut

- **SmartScreen:** installerul nu e semnat, deci Windows arată „Windows protected your PC” → **More info → Run anyway**. Pentru semnare e nevoie de un certificat de code signing (se adaugă în `package.json`, la `win`).
- **FFmpeg** e distribuit sub licența lui (LGPL/GPL, după build). Păstrează fișierele de licență din `resources\encoder` lângă `ffmpeg.exe` când îl copiezi în `build\encoder`.
- Kitul Inno Setup trimis înainte nu mai e necesar; installerul ăsta îl înlocuiește.

## Build automat pe GitHub (Actions)

Pinkie Studio este open source (AGPL-3.0), ca Pink Live Chat. Proiectul are `.github/workflows/build.yml`: GitHub face installerul pe un Windows al lor.

1. Pe GitHub: **New repository** → `Pinkie-Studio` → **Public**.
2. Urci conținutul acestui folder. `.gitignore` oprește `oauth-apps.json`, `node_modules`, `dist` și `ffmpeg.exe` — **verifică înainte de primul push că `oauth-apps.json` NU apare** în `git status`. Codul e public, cheile aplicațiilor OAuth nu trebuie să fie.
3. Repo → **Settings → Secrets and variables → Actions → New repository secret**: nume `OAUTH_APPS_JSON`, valoare = tot conținutul fișierului tău `oauth-apps.json`.
4. Fiecare push pe `main` face installerul: **Actions → Build → rularea → Artifacts → Pinkie-Studio-windows**.
5. Pentru o versiune publică: schimbi `version` în `package.json`, apoi `git tag v0.17.0` și `git push --tags` → apare un **Release** cu `Pinkie-Studio-0.17.0-Setup.exe`, descărcabil de oricine.

FFmpeg se descarcă la fiecare build (build LGPL de la BtbN, cu NVENC, AAC, MP3 și Opus). `npm install` aduce și `tiktok-live-connector` (chatul TikTok).

## Semnare digitală gratuită (SignPath Foundation)

Fiind open source, proiectul se poate înscrie la SignPath Foundation (https://signpath.org), care semnează gratuit installerele proiectelor open source. După aprobare, adăugăm în workflow pasul de semnare și dispare „Windows protected your PC”.
