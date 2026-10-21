# DJ Booth cloud crate: handling Muse requests

Requests from Muse arrive in the DJ Booth thread as messages starting with "📱 Request from Muse"
(sent by `.amp/plugins/djbooth-muse.ts`). The owner is not technical: reply in a few plain
sentences that say what was added, what was not found, and anything they need to do.

## The crate

- Library: `~/djbooth-crate/master.db` (headless Rekordbox-compatible library, no Rekordbox needed).
  Create it once with `pnpm rekordbox db create ~/djbooth-crate/master.db` if it is missing.
- Audio: `~/djbooth-crate/tracks` (always set `DJBOOTH_LIBRARY_ROOT` to this).
- Request snapshots: `~/djbooth-crate/requests/*.json`.
- Tools the orb needs: `djbooth-rs` on PATH (build with
  `cargo build --manifest-path rust/Cargo.toml --locked --release -p djbooth-rs`), `yt-dlp`, `ffmpeg`.

## Adding songs or a Spotify playlist

No Spotify API key is needed: write the track list as a provider playlist snapshot, then import it.

1. Find each song's Spotify track link (from the message, or by searching the web for
   `open.spotify.com/track <artist> <title>`). For a Spotify playlist link, read the public
   playlist page for its tracks in order.
2. Write `~/djbooth-crate/requests/<yyyy-mm-dd>-<slug>.json`:

   ```json
   {
     "provider": "spotify",
     "id": "<unique request id>",
     "title": "<playlist title>",
     "url": "<source URL: the playlist link, or the first track link for single songs>",
     "tracks": [
       {
         "provider": "spotify",
         "order": 1,
         "title": "...",
         "artists": ["..."],
         "album": "...",
         "durationMs": 300000,
         "id": "<22-char id>",
         "uri": "spotify:track:<id>",
         "url": "https://open.spotify.com/track/<id>"
       }
     ]
   }
   ```

3. Import (rerun the same command to resume after a failure):

   ```sh
   DJBOOTH_LIBRARY_ROOT=~/djbooth-crate/tracks pnpm --silent djbooth import "<same url>" \
     --provider-playlist-file ~/djbooth-crate/requests/<file>.json \
     --db-path ~/djbooth-crate/master.db --reference-ytdlp \
     --folder-name "From Muse" --playlist-name "<Mon D · short title>" \
     --progress always --format json
   ```

   A playlist belongs to one source, so every request gets its own playlist in the
   "From Muse" folder. For a Spotify playlist, use its own name as the playlist name.

DJ set links (YouTube/SoundCloud mixes) use the normal `import <set url>` route with the same
`--db-path`, `DJBOOTH_LIBRARY_ROOT`, and `--reference-ytdlp`.

## Setlist from a mix (YouTube, SoundCloud, Mixcloud, or an audio file)

1. Look for a published tracklist first (1001Tracklists, MixesDB, the video's description and
   comments). 1001Tracklists usually blocks the orb, so don't spend long there.
2. Otherwise identify it from the audio. Run in tmux (about 1 minute per 3–4 minutes of audio;
   rerunning the same command resumes from saved samples):

   ```sh
   uv run .amp/tools/setlist.py "<set url>" --work /tmp/setlist-<slug>
   ```

   It prints the setlist and writes `setlist.txt` and `tracklist.json` in the work folder. If it
   logs "recognizer busy", it is throttled and waits on its own; don't start a second copy.
3. Reply with the setlist. Explain plainly: a track is listed only when two samples in a row agree;
   "ID" rows are unidentified stretches (often unreleased music) and "maybe" names are single,
   unconfirmed matches. Timestamps are approximate (± the printed resolution).
4. If the owner wants the tracks, import the confirmed ones like any other song request.

## Answering questions

Use `pnpm --silent rekordbox db search <text> --path ~/djbooth-crate/master.db --format json` and
`... db table djmdPlaylist ...` to answer what is in the crate. BPM is stored ×100.

## Limits to tell the owner when relevant

- Without Soulseek credentials, audio comes from YouTube (~128 kbps AAC): fine for previewing,
  not club quality. Buying tracks is not supported.
- Getting the crate into Rekordbox on the Mac or onto a USB is not built yet.
