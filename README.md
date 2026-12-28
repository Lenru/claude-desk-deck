# desk-deck

My Claude Code chats on a small touchscreen on my desk, from Windows.

I usually have several Claude Code chats running in different VS Code windows. When one stops
for a permission prompt or a question, it waits until I notice. The deck shows every chat as a
tile (working, needs you, done or idle), and I can answer the prompt on the deck itself. I can
also type to a chat or leave it a voice note from there. Unplugged from the PC, it works over
home Wi-Fi, and over a phone's hotspot through Tailscale.

The board is a LilyGo T4-S3 running [agents-deck](https://github.com/brushknight/agents-deck)
firmware, which comes with a host program for the Mac. This repo is the Windows side: it plays
the Mac daemon's part of the USB protocol (Deck Link v1) and feeds the board the chats it reads
from `~/.claude/projects`.

```bash
npm install       # also builds link.proto (see About this repo)
npm test          # a fake T4-S3 talks to the bridge
npm run dry       # no board: print what the screen would show
npm start         # find the board on USB and run
node deck.mjs --list           # serial ports
node deck.mjs --port COM5      # if auto-detect misses it
```

## When the board arrives

1. Install PlatformIO (VS Code extension "PlatformIO IDE"). The first build downloads
   ESP-IDF, about 1 GB.
2. `git clone https://github.com/brushknight/agents-deck` somewhere outside this folder, then
   `git checkout 4baae45`, the Deck Link version this bridge speaks.
3. Stop the bridge first, it holds the port. Then, from `firmware/devices/lilygo-t4-s3/idf5`:
   `pio run -e idf5 -t upload --upload-port COMx`
   (if it can't connect: hold BOOT, tap RST, let go of BOOT, try again).
4. `npm start` here. The screen fills with your chats.

Stock firmware shows your chats and takes your answers to prompts. A few things need my
firmware patches, which aren't published (see About this repo): typing and voice notes from
the deck, Tailscale, more than one saved Wi-Fi network, the red hat, and
exact colours.

## What it shows

| on screen | from the transcript |
|---|---|
| usage (first row) | 5-hour and weekly limits, one tile per account in `ACCOUNTS` in `usage.mjs` (mine are WM in `~/.claude` and Work in `~/.claude-work`; edit the list for yours). The numbers come from Claude Code's own copy in `.claude.json`; when that is over 5 minutes old, the bridge sends the account's saved login to the endpoint Claude Code's `/usage` uses. The token is never stored or logged |
| working + pose | last entry is your prompt, a tool call or a tool result; pose is the tool |
| needs you (orange) | an AskUserQuestion with no answer yet |
| done, unread (striped) | Claude finished its reply in the last 30 min |
| idle | finished longer ago, or a turn with no write for 10 min. Chats untouched for 24h drop off |
| hat | brand at the front of the tab name: Acme, Globex, WM, OS, Personal |
| looks | optional: with `~/.desk-deck/looks.json` (`{ url, key, token }`) the bridge polls my own dashboard (a Supabase RPC, `hub.deck_looks_read`, not in this repo) for a body colour and exact hat colour per tab-name group or chat, cached in `looks-cache.json`. Without it, the hats above |

## Act from the deck

```bash
node deck-hook.mjs --install     # adds a PermissionRequest hook to ~/.claude/settings.json (backs it up first)
node deck-hook.mjs --uninstall   # removes only that hook
```

With the hook in, a VS Code chat that asks for permission or asks you a question shows
on the deck too, floated to the top under the usage tiles. Tap allow, deny or an answer there, or click in
VS Code as usual: whichever comes first wins, and the other side clears.

- `--install` needs `~/.claude/settings.json` to exist. If Claude Code hasn't written one yet,
  create it containing `{}` first.
- Plans (ExitPlanMode) show on the deck as "plan ready" but are approved in VS Code.
- Only chats in the VS Code extension go to the deck. `claude -p` and the terminal CLI
  are untouched.
- Bridge off or board unplugged: the hook steps aside in under half a second.
- The hook path is absolute. Uninstall before moving this folder, then install again.
- Focus brings VS Code forward with that chat open (at the desk; from bed it changes nothing
  you can see). Interrupt still says "not on Windows yet".

## On Wi-Fi

Unplug the deck from the PC and plug it into any USB-C charger in the house: it finds
the bridge over home Wi-Fi and shows the same screen. Plug it back into the PC and it
goes back to the cable by itself. The PC has to be on (the chats run there).

Once, with the deck on the PC's USB and the bridge running:

1. Pairing is automatic: the bridge prints `board paired` (in the terminal under `npm start`,
   or in `deck.out` when the logon task below runs it).
2. Mark the PC's network Private, or Windows blocks the deck: Start > Settings >
   Network & Internet > Ethernet > click the network name > Network profile: Private.
3. Give the deck the Wi-Fi: `node deck.mjs --wifi`, type the network name and the
   password (it does not show). It prints `joined <name> (<address>)`.
4. The first time the deck connects, Windows may ask whether Node.js may accept
   connections: tick Private networks, click Allow access.

- Only a deck this bridge paired can connect: TLS 1.3, its own certificate, port 7341.
  The keys live in `~/.desk-deck/`, never in this folder.
- The password goes to the deck over the cable and nowhere else: not saved, not logged.
- `node deck.mjs --forget-board` unpairs; the deck pairs again next time it is on USB.
- If the PC's address changes the deck pairs again on its next USB visit. A DHCP
  reservation for the PC on the router avoids that (optional).
- The deck says "pair again over USB": plug it into the PC for a few seconds.
- Stock firmware keeps one network: running `--wifi` again replaces it. With my firmware
  patches the deck remembers up to 4 (home, a phone's hotspot, ...): run `--wifi` once for
  each, and it joins whichever it finds, the last one that worked first.

## Away from home

Over a phone's hotspot the deck reaches the PC through Tailscale (this needs my firmware
patches). The PC must be on Tailscale and switched on; the deck tries the home addresses
first and Tailscale only when they don't answer.

Once, with the deck on the PC's USB and the bridge running:

1. At [Tailscale keys](https://login.tailscale.com/admin/settings/keys): Generate auth key,
   description `desk-deck`, Reusable off, Ephemeral off, 1 day. Click Copy.
2. `node deck.mjs --tailscale`: it reads the key from the clipboard and clears it after.
   It prints `saved`.
3. On the phone: Settings > Personal Hotspot, Allow Others to Join on, **Maximize
   Compatibility on** (the deck only sees 2.4 GHz). Give the deck the hotspot with
   `node deck.mjs --wifi` (the name is the phone's name exactly, e.g. `MyiPhone`).
4. The first time it is away the deck joins the tailnet (about 10 s) and drops the key.
   At [Tailscale machines](https://login.tailscale.com/admin/machines), on `desk-deck`:
   ⋯ > Disable key expiry, or it drops off in 180 days.

- An iPhone only shows its hotspot to a new device while the Personal Hotspot screen is
  open. If the deck says "network not found", open that screen, or turn the hotspot off
  and on.
- The key goes over the cable only and the deck forgets it once joined; the deck keeps
  its own Tailscale identity after that.

## Starts by itself

A logon task, `DeskDeck`, runs `wscript.exe //B start.vbs` from this folder (the bridge, no window, output in `deck.out`; without `//B` it can hang).
Create it once, in PowerShell from this folder:

```powershell
$here = (Get-Location).Path
$action = New-ScheduledTaskAction -Execute wscript.exe -Argument "//B `"$here\start.vbs`"" -WorkingDirectory $here
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask DeskDeck -Action $action -Trigger $trigger -Settings $settings
```

Remove it with `Unregister-ScheduledTask DeskDeck -Confirm:$false`.

## About this repo

This is the bridge from my own desk, with its git history kept. Commit dates are real. Client
names and local paths were replaced throughout, and my working notes were left out.

Two things are not in this repo, because they build on agents-deck's code and agents-deck has
no license file:

- `link.proto`, its message schema. `npm install` downloads it from agents-deck at the commit
  I built on, adds my messages (Say, Voice, TailnetConfig and two colour fields) and checks both
  hashes. The code is in `tools/link-proto.mjs`.
- My 20 firmware patches. They keep the deck on the next question after you answer, let you pick
  Wi-Fi and type to a chat on the deck itself, run Tailscale on the board over WireGuard, and
  record voice notes from the deck's mic over I2S.
