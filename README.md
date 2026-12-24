# Pop Islands

Plays Poptropica's old Flash islands in a window of their own, with [Ruffle](https://ruffle.rs). No game files are in here: the islands are read from your own [Flashpoint](https://flashpointarchive.org) folder, where nothing is changed. Not connected with Poptropica or its owners.

- `app/server.mjs`: a small web server for this PC only; answers for the game's old addresses out of Flashpoint's zip files. `saves/log.txt` lists what is missing.
- `app/index.html`: the menu and the player. `setup.ps1`: the installer for Windows. `test/`: a pretend Flashpoint folder with a tiny movie of its own.
