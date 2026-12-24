# Poptropica Islands

Plays Poptropica's old Flash islands (2007 to 2013) in a window of their own, with [Ruffle](https://ruffle.rs). No game files are in here: the app fetches them once, about 210 MB, from [Flashpoint Archive](https://flashpointarchive.org) to your own PC. Not connected with Poptropica or its owners.

Windows, in PowerShell: `irm https://raw.githubusercontent.com/coye2/ube/pop/setup.ps1 | iex`

- `app/server.mjs`: a small web server for this PC only. Fetches and checks the islands, then answers for the game's old site out of that one zip. `saves/log.txt` has its notes.
- `app/index.html`: the window. `app/game.js`: stands in for the old Flash plugin in the game's own page and draws at window size. F11 or Alt+Enter: full screen. F10: wide view or the old blue frame.
- `app/fix.js`: corrections made to the movies while they are handed out (scene changes; graphics memory and speed). `app/site.js`: the old site's few small programs. `app/saves.js`: keeps saves readable for old and newer Flash code.
- `app/pad.js`: controllers (left stick walks, A jumps, right stick moves the pointer, X uses what you stand at, Y map, LB bag, RB clothes, B closes, Menu pauses).
- `setup.ps1`: the installer.
- `web/`: the phone version (a web app). The same parts in a service worker; each scene's files come from the Internet Archive's copy when first needed, are checked (`web/files.txt`) and stay on the phone. `node web/build.mjs` makes `web/dist`; the `recomp-deploy` workflow on the `recomp` branch publishes it.
