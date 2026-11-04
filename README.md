# desk-deck

Your Claude chats on a LilyGo T4-S3, from Windows. The board runs [agents-deck](https://github.com/brushknight/agents-deck) firmware
(`firmware/devices/lilygo-t4-s3/idf5`, one small patch, below); this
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
3. Apply this repo's fixes: `git am <this folder>/firmware-patches/*.patch` (after you answer,
   the deck stays on the next question or on that chat; plans say "approve it in VS Code").
   On this PC they are already on agents-deck's `next-question-stays` branch.
4. Stop the bridge first, it holds the port. Then, from `firmware/devices/lilygo-t4-s3/idf5`:
   `pio run -e idf5 -t upload --upload-port COMx`
   (if it can't connect: hold BOOT, tap RST, let go of BOOT, try again).
5. `npm start` here. The screen fills with your chats.

## What it shows

| on screen | from the transcript |
|---|---|
| working + pose | last entry is your prompt, a tool call or a tool result; pose is the tool |
| needs you (orange) | an AskUserQuestion with no answer yet |
| done, unread (striped) | Claude finished its reply in the last 30 min |
| idle | finished longer ago, or a turn with no write for 10 min. Chats untouched for 24h drop off |
| hat | brand at the front of the tab name: Acme, Globex, WM, OS, Personal |

## Act from the deck

```bash
node deck-hook.mjs --install     # adds a PermissionRequest hook to ~/.claude/settings.json (backs it up first)
node deck-hook.mjs --uninstall   # removes only that hook
```

With the hook in, a VS Code chat that asks for permission or asks you a question shows
on the deck too, floated to the top. Tap allow, deny or an answer there, or click in
VS Code as usual: whichever comes first wins, and the other side clears.

- Plans (ExitPlanMode) show on the deck as "plan ready" but are approved in VS Code.
- Only chats in the VS Code extension go to the deck. `claude -p` and the terminal CLI
  are untouched.
- Bridge off or board unplugged: the hook steps aside in under half a second.
- The hook path is absolute. Uninstall before moving this folder, then install again.
- Focus and interrupt still say "not on Windows yet".

## Starts by itself

A logon task, `DeskDeck`, runs `start.vbs` (the bridge, no window, output in `deck.out`).
Remove it with `Unregister-ScheduledTask DeskDeck -Confirm:$false`.
