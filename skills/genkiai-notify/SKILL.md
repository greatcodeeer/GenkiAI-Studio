---
name: genkiai-notify
description: Push, remind or tell a person through the relay Notify channel with the `genkiai-notify` CLI already on PATH. Use it whenever someone asks to be pushed, reminded, notified, pinged or told when something is done ("推送给我" / "到点提醒我" / "告知我" / "好了推我一下" / "ping me when the build is green"), and for any result a person should see even when they are not looking at the chat. The only credential is the person's notify id from your prompt (minted for this turn, bound to this project). Works in Project seats (engine, chat, cron turns) and Assistant seats, after the turn has ended, from scheduled tasks, and while the Space is restarting.
---

# genkiai-notify — push / remind / tell a person (relay Notify channel)

`genkiai-notify` sends a push notification (iOS + browser) to a person through the **relay**, not through this
Studio. The relay holds the devices each person registered in this Space (phone signed in here, browser with push
enabled here), so the push reaches them even when this Space is restarting, your turn has ended, or you run inside
a scheduled task. Devices registered only in another Space do not receive this Space's pushes. It can also park a
**one-shot reminder** that the relay delivers at the set time.

A tap on the push opens **this project in this Space** (the Assistant room for an Assistant seat). There is no
other destination: the push cannot open a web page.

## The credential: a notify id

A notify id is a signed string `ntk_…`. Your prompt gives it:

- chat turns: a `## Notify ids (genkiai-notify)` section lists every person in the room;
- engine / scheduled / Assistant turns: a `[Notify id of <name>: ntk_…]` line names the person the turn runs for.

Each id is minted for **this turn**: it names one person and is bound to this Space and this project. It expires
24 h after it was minted. The next turn gets new ids. Pass the id as `--to`. Nothing else is needed: no token, no
login, no live turn. Rules for the id:

1. Use only ids your prompt gives you. Do not guess, do not reuse an id from an earlier turn, and do not ask people for their id.
2. Never print an id in a reply, a file, a commit or a log. The id is the credential.
3. No id in the prompt means this deployment is not connected to the relay. There is no push channel then: say so in one line and stop.
4. All recipients of one push must come from the same prompt. Ids from two different rooms cannot be combined.

## Commands

```bash
genkiai-notify send --to ntk_… --body "Build is green, ready to test"                      # push now
genkiai-notify send --to "ntk_…,ntk_…" --body "Deploy window opens in 10 minutes" --title "Deploy"
genkiai-notify send --to ntk_… --body "Preview is up" --tab preview                          # which tab of this project the tap opens
genkiai-notify at   --to ntk_… --in 30m --body "Stand-up in 5 minutes"                       # --in 90s | 30m | 2h | 1d
genkiai-notify at   --to ntk_… --at "2026-09-08T09:00+08:00" --body "Send the weekly report" # requester's local time + their zone's offset on that date
genkiai-notify list   --to ntk_…                                                             # pending reminders of that person set from this project
genkiai-notify cancel --to ntk_… --id nr_…
```

- The relay sets the push title. It is always the room and the Space: `<project name> [<Space>]`, or
  `<Assistant name> [<Space>]` for an Assistant room. This is the same title as every other push from this Studio. Do
  not repeat the project name in the body.
- `--title` is optional. It is a short label that the relay puts in front of the body (`Deploy: Deploy window opens in 10 minutes`).
- `--tab chat|control|preview|history|tasks` picks the tab of this project a tap opens. Default: chat. In a scheduled-task turn the default is the task panel: the tap opens the Logs row of that run. Do not pass `--tab` there unless another tab is the better place.
- Write `--at` as an ISO time with the requester's UTC offset **on the reminder's date**. Daylight saving can change
  it: America/New_York is UTC-04:00 on 2026-10-07 but UTC-05:00 on 2026-11-10. `list` prints `at=` in UTC. Convert to the requester's zone before you tell anyone.
- A reminder keeps the Space and project it was set from. It fires even after the id that set it has expired. `list`
  and `cancel` only see reminders set from the same Space and project (or the same Assistant room) as the id you
  pass: to manage one later, use the id from a later turn in that same project. Reminders set elsewhere are not
  visible and cannot be cancelled from here; say so if someone asks.

## The receipt: always report it

Every command prints a one-line receipt, then the JSON. Report the receipt in one sentence:

- `Delivered to 2 devices (iOS 1, browser 1) — Ethan: iOS 1/1, browser 1/1` → say the push was delivered.
- `Reminder nr_… set for 2026-10-23T01:00:00.000Z → Ethan (2 devices)` → say when it fires and give the reminder id,
  so the person can ask you to cancel it later.
- `no_devices` → the person has not enabled push yet. Tell them to turn on notifications in the GenkiAI app or the
  browser, then try again. Do not retry on your own.
- `warning:` lines → repeat them (for example a Space that has not synced its Web Push key).
- `expired_id` → the id you used is from an earlier turn. Use the id in your current prompt. If there is none, say so.
- `unknown_id` → the relay does not know this id or this person. Say so and stop.
- `rate_limited` → wait a minute. Do not loop.
- `cannot reach the relay` / `GENKIAI_NOTIFY_URL is not set` → the relay is down or this Studio is not connected.
  Say so once and stop.

## Rules

1. **One sentence per push, ≤ 500 characters.** Batch related outcomes into one push.
2. **Recurring reminders are a scheduled task**, not a loop of `at`. Schedule a task whose prompt tells your future
   self to run `genkiai-notify send` when it fires. The scheduled turn gets its own fresh id.
3. Push to the people the task is for. Do not push to everyone in the room for one person's request.
4. A push is not a reply. Still write the result in the chat.
