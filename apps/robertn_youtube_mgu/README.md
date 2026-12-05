# YouTube MGU

The standard app uses the native search and player. Its experimental web
view is disabled by default and is not an installable ID8 browser solution.
It expects a separately implemented, UID-authorized browser service at
`/var/opt/mgu-youtube-browser/data/backend.sock`; the ID7-only upstream
service is neither modified nor used.

The experimental view handles browser frames, foreground gating, touch and
controller messages. It requests the Turkish YouTube page at a browser size
derived from the renderer's available area. It requests fullscreen once per
page when video starts, and keeps the browser frame's aspect ratio. The browser
backend must support viewport resizing and fullscreen controls.

The isolated service core validates its client identity
through an injected peer-UID reader and stops on foreground or heartbeat loss.
The view reconnects after a service interruption only while requested and
waits for a fresh renderer foreground state before restarting the browser.
It is not a deployable service. A kernel-backed peer reader, compatible
sandboxed runtime, on-screen text entry, vehicle audio, resource qualification
and real ID8 tests are still required before release. Computer tests simulate
peer identity and the renderer and do not establish car compatibility.

## ID8 audio

[BeeMTube2](https://github.com/waliworld/iDrive8-RideTube) reports sound on
two iDrive 8 cars using its `jap-ridetube-d` media service. The service plays
its own fetched audio files through a vehicle audio route; its control
protocol does not accept live Chromium audio. It is not a dependency of this
app and does not provide audio to the experimental web view.

The web view still needs a compatible browser audio bridge and an ID8
audio-focus adapter. The route and its release on focus loss must be verified
on the target head unit before enabling or publishing vehicle audio.
