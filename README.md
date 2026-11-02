# desk-deck

Your Claude chats on a LilyGo T4-S3, from Windows. The board runs the unmodified
[agents-deck](https://github.com/brushknight/agents-deck) `t4s3-panel` firmware; this
program plays the Mac daemon's side of its USB protocol (Deck Link v1) and feeds it
the chats it reads from `~/.claude/projects`.

```bash
npm install
npm test          # a fake T4-S3 talks to the bridge
npm run dry       # no board: print what the screen would show
npm start         # find the board on USB and run
node deck.mjs --list           # serial ports
node deck.mjs --port COM5      # if auto-detect misses it
```

## When the board arrives

1. Install PlatformIO (VS Code extension "PlatformIO IDE"). The first build downloads
   ESP-IDF, about 1 GB.
2. `git clone https://github.com/brushknight/agents-deck` somewhere outside this folder.
3. Plug the board in, then:
   `pio run -d firmware/devices/t4s3-panel -t upload --upload-port COMx`
   (if it can't connect: hold BOOT, tap RST, let go of BOOT, try again).
4. `npm start` here. The screen fills with your chats.

## What it shows

| on screen | from the transcript |
|---|---|
| working + pose | last entry is your prompt, a tool call or a tool result; pose is the tool |
| needs you (orange) | an AskUserQuestion with no answer yet |
| done, unread (striped) | Claude finished its reply in the last 30 min |
| idle | finished longer ago, or a turn with no write for 10 min. Chats untouched for 24h drop off |
| hat | brand at the front of the tab name: Acme, Globex, WM, OS, Personal |

The board's buttons (answer, focus, interrupt) get "not on Windows yet": scope is
view-only until permission hooks are wired.

## Starts by itself

A logon task, `DeskDeck`, runs `start.vbs` (the bridge, no window, output in `deck.out`).
Remove it with `Unregister-ScheduledTask DeskDeck -Confirm:$false`.
