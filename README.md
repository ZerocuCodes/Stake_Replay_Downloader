# Stake Replay Recorder

Userscript that turns third-party slot replays from Stake's bet modal into mp4 files. Open a bet, hit **Render replay**, keep browsing, and the video downloads when it's done.

Works on stake.us and stake.com, desktop and mobile.

## Install

| Platform | Script manager |
|---|---|
| Chrome / Edge / Firefox (desktop) | Tampermonkey or Violentmonkey |
| Android | Edge + Tampermonkey |
| iPhone / iPad | Userscripts app (Safari 26+) |

Add `stake-replay-recorder.user.js` to the manager and reload Stake. The script has no `@require` and fetches nothing external, so content blockers like Privacy Badger don't get in the way.

## Use

1. Open any third-party slot bet on Stake (the `?modal=bet&iid=…` popup).
2. A **🎬 Render replay** button appears bottom-right.
3. Click it. The job joins a queue and renders in a hidden frame while you keep using the site.
4. The mp4 downloads when it's done. On phones, tap **💾 Save** to open the share sheet (choose Save Video).

Queue controls:

- **⏹** stops a render early and saves what's done so far
- **↻** retries a failed job
- **✕** removes a job from the list
- **Shift+click** the main button to copy the replay URL instead

## Settings (⚙)

| Setting | Default (desktop / mobile) | |
|---|---|---|
| mode | background | `background` renders hidden; `live popup` records a visible window in real time |
| output | 1920×1080 / 1280×720 | 720p, 1080p or 1440p |
| fps | 60 / 30 | |
| Mbps | 10 / 6 | video bitrate |
| max length (min) | 8 | hard stop for runaway renders |
| bet stamp | off | burns game, user and bet amount into the corner |

## Modes

**Background** (default) loads the replay in a hidden iframe and steps the game frame by frame on its own clock. Frames are encoded with WebCodecs (H.264), and the game's sound calls are logged and mixed offline (AAC, or Opus where the browser has no AAC encoder). The output is smooth no matter how fast the machine renders, nothing plays out loud, and the idle tail after the round is trimmed.

**Live popup** opens the replay in a window and records it in real time with MediaRecorder. Use it on browsers without WebCodecs (it's picked automatically there). Click the overlay to start. F9 toggles recording.

## Supported games

The script records providers whose replays run on Stake Engine (`*.engine.io`, `*.stake-engine.com`). Tested:

| Game | Provider | Notes |
|---|---|---|
| The Regent | Terminal Games | continue modal, "tap to continue" bonus screens auto-tapped |
| Pineapple Express | PIG Gaming | START REPLAY card, "YOU HAVE WON" screen tapped through |
| Sugar Nana | Titan Gaming | "CLICK TO CONTINUE" splash dismissed before recording |

Other Stake Engine games usually work through the same START REPLAY flow. Stake Originals have no replay (they render in the modal itself). For bets where Stake has no replay, the button shows **— Stake has no replay for this round**.

## How a round ends

The render stops on the first of these:

- the game's replay card or continue modal comes back
- the game goes quiet (no new sounds and a still screen, after two taps to get past any "click to continue" screen)
- you press ⏹
- max length

## Troubleshooting

Open DevTools and filter the console by `zrec`. Every step the script takes is logged there with the `[zrec]` prefix.

| Symptom | What to look for |
|---|---|
| Black video | the `bg render … src canvas#… webgl` line shows which canvas was captured; `game canvas still blank after 30s` means the game never drew |
| Video is just the idle game | `no START REPLAY` or `clicked start replay` lines show whether the replay was started |
| `stalled in …` in the queue | the hidden frame stopped reporting for 2 minutes; the message names the phase it stopped in |
| `blocked … override` warning | another userscript (a speed/animation script) tried to take over the render frame's timers; it was blocked |
| `recorder isn't running on <host>` | that provider's host isn't in the script's `@match` list |
| Missing sounds | `audio node X not rebuilt` / `param op X not rebuilt` name the Web Audio feature the game used that isn't handled yet |

When reporting a game that doesn't capture, send the `[zrec]` console lines and, if you can, a HAR of opening the bet and its replay. A HAR contains your Stake session token, so only share it with someone you trust.

## Debug handle

Inside the replay frame, `window.__zrec` exposes the current settings, render state, clock and audio log.

## Author

Zerocu, [ZerocuCodes](https://github.com/ZerocuCodes)
