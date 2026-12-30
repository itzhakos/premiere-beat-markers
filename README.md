# Beat Markers – Premiere Pro panel

Select a music clip in the timeline, click **Analyze**, and the panel detects the beats
locally (no internet, no external services) and adds markers on the beat.

## Features
- Beat tracking (spectral-flux onset detection + autocorrelation tempo + dynamic-programming
  beat tracker, same family of algorithms as librosa). Typical accuracy: a few ms.
- **Steady-tempo detection**: most produced music keeps one tempo. The panel then fits an exact,
  even grid straight to the audio (e.g. 109.00 BPM, not 109.23) and puts the beats on the
  kick/bass, even when a hi-hat between the beats is louder. Songs whose tempo drifts fall
  back to the beat tracker. The line under the waveform says which case applies.
- BPM estimate with ×2 / ÷2 buttons, alternative candidates, and an editable BPM field
  (a typed tempo is kept to the digit).
- **½ beat** button: moves every beat by half a beat, for the rare song where the markers land
  exactly between the beats. Click again to undo.
- Three marker modes:
  - **Beats** – the detected beats: the even grid for steady songs, tracked beats otherwise.
    Covers only the part of the file where music was found.
  - **BPM grid** – a perfectly even grid from the BPM + first-beat position (editable).
  - **Transients** – every hit/onset regardless of tempo (with a sensitivity slider).
- Every 1 / 2 / 4 / 8 / 16 / 32 beats, with an automatic (or manual) downbeat choice.
- Markers on the **clip** (stored on the media, show on every copy) or on the **sequence**
  (snapped to frames). Colour, name prefix, numbering, offset in ms.
- Replaces markers it created earlier instead of piling them up.
- Decoding: macOS `afconvert` (built in), then `ffmpeg` if installed, then Web Audio.
  Handles wav / mp3 / aac / m4a / aif / caf / mp4 / mov etc.
- Settings are remembered between sessions.

## Install with Homebrew (macOS)
```bash
brew install --cask itzhakos/beat-markers/beat-markers
```
Then restart Premiere Pro and open **Window ▸ Extensions ▸ Beat Markers**.

- Update: `brew update && brew upgrade --cask beat-markers`, then reopen the panel.
- Remove: `brew uninstall --cask beat-markers`

The cask copies the panel to `~/Library/Application Support/Adobe/CEP/extensions/com.goat.beatmarkers`.
The panel is not signed, so the cask also turns on Adobe's `PlayerDebugMode` for CSXS 9–13,
the setting that lets Adobe apps load unsigned extension panels.

## Install from source (development)
```bash
./install.sh
```
Same result as the cask, straight from this folder, plus `extension/.debug` (a local
remote-debugging port, see Development). To remove: `./uninstall.sh`.

Windows: copy `extension/` to `%APPDATA%\Adobe\CEP\extensions\com.goat.beatmarkers` and set the
registry value `HKEY_CURRENT_USER\Software\Adobe\CSXS.12\PlayerDebugMode` (string) to `1`.
Install ffmpeg (on PATH) for decoding compressed formats.

## Usage
1. Click a clip in the timeline (audio clip, or a video clip with audio).
2. **Analyze** – a 4-minute song takes about a second; progress is shown.
3. Check the BPM. If it is an octave off, use **÷2 / ×2** or click another candidate.
   If the markers sit between the beats, click **½ beat**.
4. Choose mode, density (every N beats), target (clip/sequence), colour, name.
5. **Add markers**. "Will add N markers" shows the count before you commit.
6. Markers from an earlier run are replaced when *Replace markers made by this panel* is on.
   *Advanced ▸ Remove this panel's markers* deletes them without adding new ones.

Tips
- The grid mode is best for electronic music with a fixed tempo; *Beats* follows live drummers.
- *Offset* nudges all markers (e.g. −10 ms to compensate a soft attack).
- *BPM range* (Advanced) controls octave folding; default 70–150. Set 120–240 for drum & bass.
- Clip markers only cover the media range used in the sequence by default; untick
  *Only the part used in the sequence* to mark the whole file.

## Project layout
```
extension/
  CSXS/manifest.xml   CEP manifest (Premiere Pro 13+, CSXS 9+, Node enabled)
  index.html          panel UI
  css/style.css
  js/cep.js           tiny bridge to __adobe_cep__ (evalScript, theme, node modules)
  js/beat-engine.js   DSP: FFT, mel spectrogram, SuperFlux onsets, tempo, DP beat tracker
  js/decode.js        media -> mono PCM via afconvert / ffmpeg / Web Audio
  js/main.js          panel controller
  jsx/host.jsx        ExtendScript: read selection, create/delete markers
test/test-engine.js   node test/test-engine.js [audio files...]
scripts/release.sh    cut a release and update the Homebrew cask
install.sh / uninstall.sh
```

## Development
- `node test/test-engine.js` runs synthetic-tempo tests and the decoder round trip; pass audio
  files as arguments to print their detected tempo and first beats.
- Open `extension/index.html?mock=1` in a browser to exercise the UI without Premiere.
- Remote-debug the live panel at http://localhost:8092 (see `extension/.debug`).
- After editing files run `./install.sh` again and reopen the panel (Window ▸ Extensions).
  Premiere does not need a restart for HTML/JS changes, only for `manifest.xml` changes.
- The panel runs with Node enabled (`--enable-nodejs --mixed-context`), so `window` **and**
  `module`/`require` exist at the same time. Scripts shared with Node must attach to `window`
  when it exists; a plain UMD wrapper ("if module exists, export") leaves the global undefined.
  The browser mock mode does not catch this, so check changes in the real panel.

## Releasing
```bash
scripts/release.sh 1.2.0
```
Stamps the version, runs the tests, tags, uploads `BeatMarkers-1.2.0.zip` to a GitHub release
and updates `Casks/beat-markers.rb` in [homebrew-beat-markers](https://github.com/itzhakos/homebrew-beat-markers).
Needs `gh` logged in and a clean working tree.

## Known limits
- On-beat vs off-beat is decided by where the bass/kick sits. Music with the bass between the
  beats (some reggae, ska, psytrance) can come out half a beat off: use **½ beat**.
- Marker times are about 7 ms early relative to the exact attack (well under one video frame).
- Tempo octave ambiguity (70 vs 140 BPM) is inherent; the panel folds into the chosen BPM
  range and offers ×2 / ÷2.
- Downbeat ("Start on beat") detection is a heuristic based on low-frequency energy; check
  the first bar and pick the beat manually if needed.
- Nested sequences and merged clips have no media file on disk and cannot be analysed;
  analyse the source audio clip instead.
- Reverse-speed clips are not handled.
