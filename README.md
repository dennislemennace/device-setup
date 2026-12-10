# Device setup

A web page that looks after a LilyGO T-Deck Plus over a USB cable, from Chrome or Microsoft Edge on a computer. There is nothing to install and no account, and nothing is sent anywhere: the page talks only to the device, through the browser's Web Serial.

**Open it:** https://dennislemennace.github.io/device-setup/

## What it does
1. **Connect** and show the device's software version, the timetables and the voice it holds.
2. **Update the software** from a signed update file (`.bcup`). The device checks the signature and that the file is meant for it before changing anything, and keeps the new software only if it starts properly.
3. **Send a route pack** (`.bcpk`). The device checks it and keeps its old one if the new one is damaged.
4. **Send a voice pack** (`.bcvp`): the device's spoken words, including every stop name in its route packs. When a route pack adds or renames stops, a new voice pack is made and sent here; the page shows whether every stop can be said.
5. **Save and restore a backup** of the device's settings. Never Wi-Fi details. A backup shows the places its owner goes: keep it private.

## What it needs
Chrome or Edge on Windows, macOS, Linux or ChromeOS (Web Serial). Not phones, Firefox or Safari. Only one program can use the device's USB port at a time, so close any other serial program first.

## Run it yourself
Web Serial needs a secure page, and `localhost` counts:
```
python3 -m http.server 8000
```
then open http://localhost:8000/ in Chrome or Edge.

## Tests
`node --test 'tests/*.test.mjs'` checks the parts that need no browser: CRC-32, the update file's header, the device's replies, backups and the voice pack status.

## Accessibility
Large type (18 px base), strong contrast in light and dark, every control at least 44 px and usable by keyboard, progress and results announced to screen readers, and nothing shown by colour alone ("Done:" and "Not done:" are written out).

## Licence
MIT: see [LICENSE](LICENSE).
