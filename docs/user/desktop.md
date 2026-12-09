# Desktop app

> **This repository is the TikLive Multichat fork.** It adds Twitch, a unified
> chat, a new dashboard and OBS WebSocket scene control. See
> [multichat.md](./multichat.md) for the Windows installer, setup and known
> limitations. The upstream notes below describe the original dashboard, which
> the fork keeps.

The desktop app is a Tauri v2 shell (`apps/tauri-desktop`, Rust + WebView2). It starts the tiklive server as a
sidecar process on `127.0.0.1:8090` and shows the Multichat dashboard in its window. OBS browser sources keep
working while the app is open. The old Electron shell was removed; Tauri is the only desktop app in this repo.

## Install

There is no published installer feed yet. Build the installer locally (see
[Build it yourself](#build-it-yourself)): `bun run tauri:sidecars` then `bun run tauri:build` produce an NSIS
installer and an MSI under `apps/tauri-desktop/src-tauri/target/release/bundle/`. The builds are not code-signed
yet, so Windows SmartScreen warns when you run them. Click **More info**, then **Run anyway**.

Your data lives in `%APPDATA%\app.tiklive.desktop` (server state, media, settings), separate from the
command-line server's directory.

The app is single-instance: starting it a second time does not open another one. Closing the window quits the app
and stops the sidecar. A tray icon offers quick access, including **Recargar atajos** to reload the soundboard
global shortcuts.

## Port 8090

The app serves on `127.0.0.1:8090`, deliberately different from the command-line server's 8080 so both can run
side by side. Set `TIKLIVE_DESKTOP_PORT` to change it. If the sidecar cannot bind the port, the window shows an
error; free the port or change the variable.

## Stable or nightly

The project has two release channels (see [the release runbook](../operations/release.md)): **stable** releases
and **nightly** prereleases, published on GitHub Releases and as the `latest` / `nightly` dist-tags of the
`tiklive` npm package. There is no in-app updater: to move between channels, download and run the installer for
the version you want from [GitHub Releases](https://github.com/talkaboutdesign/tiklive/releases).

## Dashboard

The dashboard is the view to keep open while you're live. It shows who's live and the room's numbers at the top,
your chat in the middle, and gifts on the right. Likes, joins and other noise stay out of it.

- **Filters** (above the chat): show everyone, only followers, or only friends (people you follow back). The
  Filters button opens the rest: hide strangers with fewer than a set number of followers, hide messages with
  certain words, show gifts and follows in the chat, and the Silenced list. Moderators and your own messages always show. Gifts and new subscribers stand out in the chat, and
  follows can be turned on.
- **Gifts** (right column): the latest gifts, newest first, your top gifters, and the coins so far. Big gifts are
  highlighted.
- **Goal** (top of the right column): the streamer's latest LIVE goal, with progress bars and the top three
  contributors. It appears once a goal arrives during the session, and stays hidden until then.
- **Gifter levels**: chat rows show a viewer's gifter level as a small "Lv 36" badge, when TikTok sends it. Level 30
  and up stands out.
- **Resize the right column** by dragging its left edge. Double-click the edge to reset it. With the keyboard, tab to
  the edge and use the arrow keys. The width is remembered.
- **Silence** (the eye button on a message): hides that person in tiklive only. They can still chat on TikTok, and
  everyone else still sees their messages. Undo it from the Silenced list under Filters.
- **Preview** (the video button, top right): plays your stream the way viewers see it, a few seconds behind. It's
  muted until you turn the sound on.

tiklive doesn't log in to TikTok, so it can't delete comments or block people. Do that in TikTok LIVE Studio or the
TikTok app, or ask a moderator.

## Floating HUD

The app can open a small transparent window that stays on top while you work in another app. It shows the viewer
count per platform and the live feed, and it can appear automatically when you minimize the main window. You set
it up in the dashboard, in the sidebar section **HUD Flotante**, and the section also has the buttons to refresh
or restart the window. See [overlays.md](./overlays.md#floating-hud-overlayshudhtml) for the options.

## Using it with OBS

The app serves the same dashboard and overlays as the command-line server, at http://127.0.0.1:8090/. Use the
URLs in [overlays.md](./overlays.md).

## Sounds and speech

The dashboard's webview plays action sounds and text-to-speech through your computer's speakers or default audio
output. You don't click anything to enable it, and you don't set anything up in OBS. To hear it on your stream,
capture the computer's audio: with TikTok LIVE Studio or OBS's desktop-audio capture, or by streaming from a phone
with the sound from the room. Soundboard pads can also be fired from anywhere with their global keyboard
shortcuts, registered by the Tauri shell and refreshed periodically.

- **Sidebar controls:** the bottom of the sidebar has them on every page, and **Settings → Sounds** has the same
  controls. The switch turns sounds and speech on or off, and the slider sets the volume. While an action is playing or waiting, a chip shows its name and how
  many are queued. **Skip** stops the action that's playing and moves to the next one. **Clear** drops everything
  waiting and stops what's playing, for when chat spams speech.
- **OBS:** use the Actions player link from **Overlays**. The app plays sounds and speech, so the link leaves them
  out (`sounds=0&speech=0`) and OBS shows only pictures, GIFs, videos and scene switches. To have OBS play sounds and
  speech too, turn on **OBS plays sounds and speech too** in the Actions player's settings on **Overlays**, and turn off app
  sound in the sidebar.
- **Links:** web links open in your default browser.

## Build it yourself

From a checkout:

```sh
bun install
bun run tauri:sidecars   # builds the server + native sidecars into src-tauri/binaries/
bun run tauri:dev        # runs the app against the repo server
bun run tauri:build      # NSIS + MSI under src-tauri/target/release/bundle/
```

Details, environment variables and the installed layout are in
[apps/tauri-desktop/README.md](../../apps/tauri-desktop/README.md) and
[the release runbook](../operations/release.md).
