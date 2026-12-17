---
title: Stats and usage alerts
description: Per-build players, rooms, reconnects, errors, tick cost, where rooms' time goes and rooms' memory in the dashboard, and alerts before a project reaches its spending caps.
section: Hosting
order: 7
---

The dashboard's **Stats** tab shows each build's numbers a minute at a
time, as tables, for the last 14 days. Use it to see how a new build
behaves next to the one before it.

## What's counted

| Column | Meaning |
|---|---|
| Peak players | The most connections at once in the minute or range. Each router counts its connections about every second, and each room counts the most it had since the count before, so a connection shorter than a second still counts. A player who moves between rooms within one count counts once in each room. Rooms on different routers are added up |
| Peak rooms | The most active rooms at once |
| Reconnects | Connections from a player who left the same room in the last minute, or who connected again before their last connection was seen to drop |
| Errors | Lines the room SDK logs at level `error`, such as a hook that threw |
| Ticks | Ticks run |
| Average tick, longest tick | Time spent in a tick |
| Tick load | Time spent in ticks as a share of the time between them: 20 ms of ticks a second at 20 ticks a second is 2% |
| Peak tick load | The longest tick as a share of its room's time between ticks. Over 100% means a tick was still running when the next one was due, so the room fell behind |
| Ticks run | The ticks rooms ran as a share of the ticks their tick rate asks for. A room that falls behind catches up a few ticks and then drops the rest, so under 100% means its game ran slow |

A room without ticks has no tick load, and its row shows `–`. Tick
times are times, not CPU: a room held to its CPU reservation takes
longer over each tick than the CPU it uses, so the CPU graph below says
better whether a room's code needs more.

Numbers marked **approximate**, here and in the graphs, are your rooms'
own measurements: good for debugging, and never used for billing. See
[Limits](/docs/hosting/limits) for what's billed.

A build's row in a range shows the highest per-minute peak and the totals
of the rest. Click a build to see its last hour minute by minute.

## Build health

The **Builds** page shows each build's numbers for the last 14 days next
to it, so a build that's worse than the ones before it stands out:

| Figure | Meaning |
|---|---|
| Crashes per 100 active room-hours | Times your code stopped a room or its room host, per 100 hours of active rooms. A room host that crashes counts once, however many rooms it ran |
| Reconnects per player-hour | Reconnects, as above, per hour of play |

A figure turns orange or red past these defaults:

| Figure | Orange | Red |
|---|---|---|
| Crashes per 100 active room-hours | 2, and at least 2 crashes | 20, and at least 3 crashes |
| Reconnects per player-hour | 2 | 6 |

Crashes are only shown as a rate once a build has 2 hours of active
rooms, and reconnects once it has 5 hours of play; before that, the page
shows the number of crashes. A build whose rooms crash as they start may
never count as active, so before 2 hours it turns red at 3 crashes, and
it's listed, with no other numbers, here and on the Stats tab. Hover over a figure for the counts behind it and the last
crash's message.

The hours are estimates from each minute's peaks: a room active for part
of a minute counts the whole minute, so they run a little high. They
aren't the room-hours you're billed for, which the Usage page shows.

## Graphs

Below the table, graphs show where rooms' time goes and how much memory
they use, a column at a time: a minute a column over the last hour, and
wider columns over longer ranges. They show every build added together;
pick one build from the **Build** menu above them to see only its rooms.
The graphs cover at most the last 24 hours, so over 7 or 14 days they
show the last day. Hover a column, or focus a graph and use the arrow
keys, for its numbers then, and open a graph's table view for all of
them.

### Where rooms' time goes

Rooms' time, split into the parts of a room's work and stacked in each
column. Its scale is milliseconds of room code a second, added up over
the rooms; 1,000 ms a second is a room host's whole event loop. A table
view also gives each build's total per part over the whole range.

| Part | What it counts |
|---|---|
| onTick and stepper | Your `onTick()` and the stepper's `step()` |
| Bots | Every bot behaviour's `tick` |
| Interest | Working out what each connection sees: interest keys, `sees` and `priority` |
| State update | Saving what changed and sending state updates, apart from interest |
| Owner writes | Applying owner writes, write handlers included |
| Hooks and calls | `onJoin()`, `onLeave()`, `onMessage()`, `onPlayerLeave()`, `onAlarm()` and call handlers |
| Timers | Work run by the clock: presence grace, alarm checks, mute expiry, bot fill, bases and sleep |
| Other tick work | The rest of a tick, outside the parts above |

Each part counts only its own time: a hook that runs inside the timers
counts as a hook, and interest isn't counted again in the state update,
so the parts add up to the rooms' whole time. Async hooks and calls
count only up to their first `await`. A lobby or party reports only its
ticks, which all count as other tick work.

### Per room

Three graphs, each with a line for the largest room and one for the
average room, as a share of what the room's size gives it, sampled
every second:

| Graph | Meaning |
|---|---|
| CPU | Each room's CPU time as a share of the CPU its size reserves. Its room host measures its own CPU time and splits it across its rooms by the time each one's code took. Sizes reserve a quarter of a core for `standard`, half a core for `large` and a core for `extra-large`. Hover a column for the busiest room's ID. Rooms of a build share their room host's CPU, so a room can go over 100% with time its neighbours didn't use, and then slows them when they need it. `small` rooms, such as lobbies and parties of up to 32 players, reserve none and aren't shown |
| Room state | Each room's room state as a share of its size's limit: 8 MB for `standard`, 16 MB for `large`, 32 MB for `extra-large`. A room whose room state reaches the limit stops; see [Limits](/docs/hosting/limits) |
| Heap | An estimate of each room's share of its room host's heap limit. Rooms in a room host share one JavaScript heap, so no room's own heap can be measured: each room host's used heap is split across its rooms in proportion to their room state. Lobbies and parties have none |

A room that runs under 90% of its ticks for 10 seconds is noted in the
project's logs, with the CPU it used and what its size reserves:

```
room arena-7 ran 9 of its 30 ticks a second for 10 s, so its game ran
slow: its ticks need more CPU than the 25% of a core its size gives; it
used 25%. A larger size, or less work a tick, keeps it at its rate
```

When the room used less than its size gives, the note says so, and
names the other rooms in its room host when they were using what they
reserve.

A room over its CPU reservation is noted too, once each time it goes
over and stays over:

- after 30 seconds, if its room host has other rooms and they're
  together using more than 90% of what they reserve, so it's slowing
  the others: `room <id>: its code used 140% of the CPU its size
  reserves for 30 s, while its room host's rooms used 96% of theirs;
  rooms in a room host share its CPU, so it's slowing the others`
- after 2 minutes, whatever the other rooms use: `room <id>: its code
  used 140% of the CPU its size reserves for 2 minutes; rooms in a room
  host share its CPU, so it slows the others when they're busy`. A room
  alone in its room host gets the first half only.

The percentage is the room's average since it went over. A room that
drops back under its reservation, or back to its tick rate, can be
noted again the next time. A room host's heap limit is its share of its VM's
memory. A room host whose heap reaches its limit stops, with all its
rooms, which restart from their room state.

`irt stats` prints the same table in a terminal, and
`irt stats --build <id>` one build minute by minute; see
[`irt stats`](/docs/tools/cli#irt-stats). Tick cost is a build's average and longest
tick over all its rooms. For one room's cost per hook, such as how much
of a tick `onTick()` or the state update takes, run the room under
`irt dev` and open its [inspector](/docs/tools/dev-tools#inspector), which shows the
tick profile as p50, p95 and max.

## From your backend

The same numbers are in the HTTP API's
[stats calls](/docs/http#logs-and-usage), with an API key: each build
over a range, one build per minute, or every build added together per
minute. A minute looks like this:

```json
{
  "minute": "2026-11-04T10:05:00Z",
  "peakPlayers": 42,
  "peakRooms": 7,
  "reconnects": 3,
  "roomStateShareAvg": 0.02,
  "roomStateShareMax": 0.11,
  "reportedByRooms": {
    "errors": 0,
    "ticks": 8400,
    "tickMsAvg": 1.2,
    "tickMsMax": 9.5,
    "tickLoad": 0.024,
    "tickLoadMax": 0.19,
    "ticksRun": 0.98,
    "phaseMs": { "onTick": 6100, "bots": 1800, "interest": 950, "flush": 640, "tick": 590 },
    "heapShareAvg": 0.01,
    "heapShareMax": 0.04,
    "cpuShareAvg": 0.31,
    "cpuShareMax": 1.4,
    "cpuMaxRoom": "arena-7"
  }
}
```

`roomStateShareAvg` and `roomStateShareMax` are the average and largest
room's room state as a share of its limit, and `heapShareAvg` and
`heapShareMax` the same for the heap. `cpuShareAvg` and
`cpuShareMax` are the same for CPU, with `cpuMaxRoom` the ID of the
busiest room. Each is `null` for a minute without samples. `tickMsAvg` and `tickMsMax` are `null` for a
minute with no ticks, and
`tickLoad`, `tickLoadMax` and `ticksRun` for one with no ticks from
rooms with a tick rate. `phaseMs` gives each phase's own milliseconds, keyed by the
phase names of the [tick profiler](/docs/tools/dev-tools#tick-profiler);
a phase that didn't run is left out.

## Usage alerts

When a project passes 80% of `limits.maxRoomHoursPerDay` or
`limits.maxActiveRooms`, IRT sends a `usage.alert`
[webhook](/docs/http/webhooks) and the dashboard shows a banner on the
project's pages. Each limit alerts at most once per UTC day, so raise the
cap in the project's settings if the project is meant to grow past it.
Room-hours count from room periods that ended today, as the cap does, and
active rooms from the router's count in the last few minutes.

The HTTP API's [alerts call](/docs/http#logs-and-usage) lists today's
alerts:

```json
{ "alerts": [{ "limit": "maxRoomHoursPerDay", "used": 164.2, "max": 200, "day": "2026-11-04", "at": "2026-11-04T15:20:00Z" }] }
```
