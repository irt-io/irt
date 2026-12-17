---
title: Plans
description: What Hobby, Indie and Pro cost, what each includes, the limits each plan sets, and free usage for trying IRT with no credit.
section: Hosting
order: 5
---

Every account is on a plan, Hobby, Indie or Pro, which sets its project
and data limits. Hobby includes room-hours and voice each day, and
Indie and Pro include room-hours, voice and build-minutes each month.
An account on Hobby with no credit runs on free usage.

## Free usage

You can try IRT for free. A new account is on Hobby with no credit,
and runs on **free usage**: Hobby's [daily allowance](#daily-allowance)
with tighter limits, and nothing to pay. Free usage runs on spare
capacity: your daily room-hours run when IRT has capacity to spare, so
your rooms can stop when the capacity is needed.

Free usage has these limits:

- 1 room awake at a time across your projects
- rooms of `standard` size or smaller; a room whose size is `large` or
  `extra-large` doesn't wake
- 4 connections in a room
- 2 room-hours and 1 voice participant-hour a day, reset at 00:00 UTC
- 2 projects
- 1 MB of global and player data per project, and 1 MB of room-scoped
  entries and 1 MB of files per project in each region
- 3 collections per project
- no hosted builds, where IRT builds your pushes from a linked GitHub
  repository; deploying with `irt deploy`, sites and `irt dev` work

At one of these limits, a connection is refused or closed with close
code 4016, whose reason names the limit, and the server API answers
`429` with the code `free_usage`; see
[Errors and close codes](/docs/client/errors). When today's room-hours
are used up, your rooms' players are disconnected and rooms don't wake
until 00:00 UTC. When today's voice is used up, players who connect
after that don't get voice, and calls already going keep going. Either
stop comes within about 5 minutes of the allowance running out, and
what runs in those minutes is free. Free usage doesn't limit traffic:
no room has a traffic limit, as [Limits](/docs/hosting/limits#messages-and-connections)
says.

Adding credit lifts free usage's limits at once, and your account runs
on Hobby's; see [Credit](#credit). Credit from a gift link counts the
same as credit you buy.

## Hobby, Indie and Pro

Every account starts on Hobby. You subscribe to Indie or Pro on the
dashboard's Billing page.

| | Hobby | Indie | Pro |
|---|---|---|---|
| Price | $0 | $5 a month | $15 a month |
| Included | 2 standard room-hours and 1 voice participant-hour each day | 500 standard room-hours, 500 voice participant-hours and 100 build-minutes each month | 1500 standard room-hours, 1500 voice participant-hours and 300 build-minutes each month |
| Projects | 2 | 8 | 50 |
| Global and player data per project | 10 MB | 1 GB | 5 GB |
| Room-scoped entries per project, in each region | 10 MB | 1 GB | 5 GB |
| Files per project, in each region | 10 MB | 20 GB | 40 GB |
| Collections per project | 3 | 32 | 64 |
| Data calls per project, in each region | 50 a second | 2000 a second | 4000 a second |
| Shared clips per project | 10 at once | no plan limit | no plan limit |
| Grace period when credit runs out | none | 24 hours | 24 hours |

Each project runs up to its own `limits.maxActiveRooms` on every plan.
Sites, voice, room sizes, hosted builds and spending caps are the same
on all three, except on [free usage](#free-usage).
[Limits](/docs/hosting/limits) has every other number. If you need
more than 50 projects on Pro, email
[hello@irt.io](mailto:hello@irt.io).

## Daily allowance

Hobby includes, free, each UTC day:

- 2 standard room-hours. A room-hour of another size counts by its
  price: a large one as 2 standard room-hours, an extra-large one as 4,
  and a lobby's or party's as 0.2.
- 1 voice participant-hour.

Usage inside the daily allowance costs nothing and never touches your
credit. Past it, usage is paid from credit, or on free usage, stops
until the next day. It resets at 00:00 UTC, and what's left of a day
doesn't carry over. Indie and Pro don't have a daily allowance: they
include more each month.

The dashboard's Billing page shows how much of each is used today, such
as "1.2 of 2 room-hours today".

## New accounts

For 30 days from an account's first credit or payment, its projects
can have at most 5 rooms awake between them. Each project's own
`limits.maxActiveRooms` still applies under that. A room past it is
refused with close code 4009, as at a project's own limit, and the
owner gets the usual active-rooms alert. You can set a project's limit
higher before then; it applies once the 30 days are over. If you need
more rooms sooner, email [hello@irt.io](mailto:hello@irt.io).
[Room limits](/docs/hosting/room-limits) shows how this cap combines
with the others.

## Included usage

Each month of Indie or Pro starts when its payment goes through, and
includes, on Indie and on Pro:

- 500 or 1500 standard room-hours. A room-hour of another size counts
  by its price: a large one as 2 standard room-hours, an extra-large
  one as 4, and a lobby's or party's as 0.2.
- 500 or 1500 voice participant-hours.
- 100 or 300 build-minutes of hosted builds.

Usage inside what's included costs nothing and never touches your
credit. Past it, usage is paid from credit at the prices on the
[pricing page](/pricing). Traffic and storage are free, so they aren't
counted against what's included. Usage counts in the month it ended
in, even when its record arrives later, and what's left of a month
doesn't carry over to the next.

The dashboard's Billing page shows how much of each is used this month,
such as "312 of 500 room-hours".

## Switching between Indie and Pro

The Billing page switches a subscription between the two:

- **Upgrade to Pro** takes effect at once. Creem charges the
  difference in price for what's left of the month, and the month's
  included usage grows by Pro's extra for that share of it, for usage
  from the upgrade on.
- **Switch to Indie** takes effect when the month renews; Pro stays on
  until then. **Stay on Pro** undoes it before the renewal, with no
  charge.

## Managing a subscription

Creem, IRT's reseller, takes the payment, adds any sales tax or VAT
and sends the receipt. **Manage subscription** on the Billing page opens
Creem's customer portal, where you cancel or change your card.

- A cancelled subscription keeps its plan until the end of the month
  you paid for.
- When a renewal payment fails, the plan stays on for 3 days after the
  month ends while the payment is retried.
- A refunded payment ends that month's included usage from the refund
  on. Usage before it stays free.
- A payment that's charged back ends the plan at once, and what its
  included usage covered is charged to your credit.
- Deleting your account cancels the subscription first, with no refund
  of the month paid.

## When a subscription ends

Your account goes back to Hobby's limits, or free usage's with no
credit, or Indie's after switching down from Pro. They bind on the way
in, so nothing you already have is deleted:

- Projects past the plan's keep running, but you can't create another
  until you have fewer.
- A settings change or deploy that declares more collections than the
  plan allows, and more than the project already has, is refused.
- On Hobby, shared clips past 10 are kept but not shared, and your
  project's logs say so.
- A project storing more than the plan allows can't write more: a
  write that adds bytes is `E_QUOTA`. After 7 days over, every data
  call but deletes is `E_QUOTA` until the project is back under, so
  read your data out or delete it in those 7 days.

## Credit

Usage past what your plan includes is paid from prepaid credit, which
you add on the dashboard's Billing page, or that a gift link gives
you. A new account has none, and runs on
[free usage](#free-usage) until you add some or subscribe. `irt whoami`
prints your balance.

On Hobby, when the balance reaches zero, your account goes back to free
usage at once, with no grace period. Its limits apply to what's new, so
nothing is deleted: rooms already awake keep running, but no other room
wakes while one is, and a project storing more than 1 MB can't write
more, as in [When a subscription ends](#when-a-subscription-ends). The
room-hours your account used today count, so once it has used 2, its
rooms stop until 00:00 UTC. Adding credit lifts free usage's limits at
once.

On Indie or Pro with no credit of your own, your projects run inside
what's included, at a balance of exactly zero. Once usage passes it,
the balance goes below zero and the 24-hour grace period that
[Limits](/docs/hosting/limits#credit) describes starts.

## See also

- [Limits](/docs/hosting/limits), for every other number
- [Room limits](/docs/hosting/room-limits), for how free usage, the new-account cap and each project's caps combine
- [Pricing](/pricing), for what each meter costs
