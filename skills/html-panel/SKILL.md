---
name: html-panel
description: Draw one HTML page that appears as a block in the chat, with the `genkiai-panel` CLI already on PATH. Use it on your own whenever a page shows the content faster than text does (comparisons, tables with many numbers, timelines, phased plans, architecture or flow diagrams, status dashboards, option trade-offs), or when a person asks for a web page or an HTML page to look at. A separate drawing session draws the page from your brief; your reply continues without waiting. Works only in a chat turn a person started, in the main chat.
---

# html-panel — a page in the chat (genkiai-panel)

`genkiai-panel draw` puts one HTML page into the chat as a block. A separate drawing session draws it from your
**brief**. The command returns at once with the panel id; the block shows `Drawing…` and changes to the page by
itself when the drawing is done. Do not wait for it and do not poll it: keep writing your reply.

## When to draw

Draw when a page shows the content faster than text does:

- comparisons of options, products or versions (side by side, with the trade-offs);
- tables with many numbers; status dashboards; metrics against targets;
- timelines and plans with phases, owners and dates;
- architecture, data-flow or process diagrams.

Do not draw for short answers, a single list, code, or anything the person must copy as text (commands, config,
addresses). Text is better there. You decide by yourself; a person can also ask for a page.

## When a person asks for a page

A request such as "draw a web page", "make an HTML so I can see it", "画个网页" or "做个 html 我看看" usually means a
page to look at in the chat. Draw a panel. Do not write an `.html` file and send it as an attachment, unless the
person asks for a file.

If you are not sure which one the person wants, ask before you do the work. Call
`mcp__genkiai-ask-user__ask_user` with one question and two options: a panel shown in the chat, or an HTML file to
download. Do not ask when the request is clear.

A figure that needs exact geometry (a chart wheel, a map, a plot of calculated data) cannot be drawn from words:
the drawing session cannot calculate. Make the figure yourself as a PNG, and give it to the panel with `--asset`.

## Writing the brief

The drawing session cannot read files, the chat, the project or the web. It sees only your brief (and the assets
you name). So the brief must contain everything the page shows.

1. **Purpose** in one line: what the page is for and who reads it.
2. **All content**: every fact, number, unit, date, name and label, and the exact wording that matters. Nothing may
   be left for the drawing session to look up or guess.
3. **Structure**: what goes where, for example "a 3-column comparison, then a timeline of 4 phases, then a
   one-line recommendation at the bottom". Name what to emphasise.

Rules:

- **Never put passwords, private keys, API keys or tokens in a brief.** A brief and a page must never contain them.
- Pages are static. Do not ask for scripts, buttons that do something, links, external images or web fonts.
  Charts and diagrams are drawn with SVG and CSS.
- Design for the width of the screen. The page uses at most 95% of the screen width, and it cannot scroll
  sideways. Do not ask for anything wider. The page can be shown on a phone (about 390px wide): a table has at most
  4 short columns there. For more columns, ask for one small card for each row, or for two tables.
- The chat shows the page at its full height and scrolls it. Nothing scrolls inside the page, and the page does
  not react to a tap or a click. Do not ask for a scrolling area, tabs, or a part that opens.
- Do not set layout or language. Studio sets them: portrait for a phone, landscape for a browser, and the
  language of the person who started the turn. Write the brief in any language; technical terms may stay as they are.
- A long brief is fine (up to 24,000 characters). Use `--brief-file <path>` for long or multi-line briefs.

## Commands

```bash
genkiai-panel draw --title "Hosting options" --brief "…"                 # new panel
genkiai-panel draw --brief-file /tmp/brief.md --asset docs/arch.png      # brief from a file, one image asset
genkiai-panel draw --id hp_… --brief "Make the cost row bold; add a 4th option: Fly.io, \$31/month"   # adjust
genkiai-panel status --id hp_…                                           # state: drawing | ready | failed
```

`draw` prints one JSON line: `{"id":"hp_…","version":1,"state":"drawing","queued":false}`. `queued: true` means
a drawing of that panel is still running; your change is drawn after it.

## Adjusting a panel

- `draw --id <id> --brief "what to change"` draws a new version. It appears as a **new block** in the chat; the
  old block keeps the old version. The drawing session keeps the previous version, so the brief only needs the
  change (and any new facts).
- Keep the same id while it is the same page. Start a new panel (no `--id`) when the subject is different.
- Ids stay valid across turns and restarts. Earlier panels appear in the chat history as
  `[HTML panel hp_… vN] title`; take the id from there when someone asks to change "the table above".

## Your reply

Write one or two sentences that say what the panel shows, so the answer is still clear on a client that cannot
show the page and in a push notification. Do not repeat the whole content in text. Do not print the panel id
unless someone asks for it.

## Assets and limits

- `--asset <path>` (may repeat) adds an image the page shows: PNG, JPEG, GIF or WebP, at most 1.5 MB each, at most
  6 per panel (across all its versions). The path is relative to the room root: the project root, or the
  Assistant's working directory. Refer to each asset in the brief by its file name.
- Works only in a chat turn a person started, in the main chat. Not in scheduled tasks, Auto-Run, or replies in a
  task's Logs.
- It is a shell command. In a read-only turn (a run or a scheduled task holds the project while you answer) you
  have no shell: answer in text.

## Errors

Errors print to stderr as `genkiai-panel: <code>: <message>` with exit code 1.

| Code | What to do |
|---|---|
| `no_live_turn`, `panel_main_chat_only` | No panel is possible in this turn. Answer in text. |
| `demo_refused` | Panels are not available in the demo account. Answer in text. |
| `panel_brief_empty`, `panel_brief_too_long` | Fix the brief (shorten it, or move detail into fewer words) and run again. |
| `panel_bad_id`, `panel_not_found` | The id is wrong or belongs to another room. Check the history, or start a new panel. |
| `panel_version_limit` | This panel has too many versions. Start a new panel with the full brief. |
| `panel_queue_full` | Changes are already waiting for this panel and this one does not fit with them. Wait until `status` shows `ready`, then send it again. Nothing of this call was kept. |
| `panel_asset_unreadable`, `panel_asset_too_large`, `panel_asset_not_image`, `panel_too_many_assets` | Fix or drop that asset (smaller PNG/JPEG, path relative to the room root) and run again. |
| `stale_seat`, `bad_session`, `cannot reach Studio gateway` | Say in one line that the panel could not be drawn, and answer in text. |

If `status` later shows `state: "failed"`, try once more with a clearer brief; if it fails again, answer in text.

## Example

A person asks which of three hosting options to pick for a small API.

```bash
genkiai-panel draw --title "Hosting options for the orders API" --brief "Purpose: help the team pick a host for the orders API (about 40 req/s peak, Postgres 20 GB).
Content:
- Render: \$48/month (web \$25 + Postgres \$23), deploy from git, managed backups daily, region Frankfurt, cold start none.
- Railway: \$39/month estimated (usage based), deploy from git, backups manual, region Amsterdam, cold start none.
- Hetzner VPS CX32: \$9/month + \$4 backups, deploy by our own script, we run Postgres ourselves, region Nuremberg.
Recommendation: Render, because backups are managed and nobody on the team wants to run Postgres.
Structure: a 3-column comparison (rows: monthly cost, deploy, backups, region, who runs the database), the cheapest cost in each row marked, then the recommendation in one highlighted line at the bottom."
```

Reply: "The panel puts the three options side by side. Render costs the most, but it is the only one with
managed backups, so I recommend it."
