---
title: Who runs IRT
description: Who operates IRT, where to see its status and incidents, what changed in each release, what's promised on uptime and support, and where its open-source code is.
section: Hosting
order: 10
---

IRT is built by Alexander Fredstie, in Norway. This page says where to
see how the service is doing, what changed in each release, what IRT promises about uptime and support,
where its open-source code is and how to take your data elsewhere.

## Operator

Alexander Fredstie builds and runs IRT from Norway. The
[terms of service](/legal/terms) name the business you contract with,
and the [privacy policy](/legal/privacy) the one responsible for your
data. The terms are governed by Norwegian law.

Payments go through Creem, IRT's reseller and merchant of record:
Creem sells you credit and subscriptions, adds any VAT or sales tax
and sends the receipt. See [Plans](/docs/hosting/plans#managing-a-subscription).

## Status and incidents

The status page at [status.irt.io](https://status.irt.io) shows the
service as it is now and over time:

- the current state of gameplay, of project changes, and of IRT
  overall
- a bar for each area by day over the last 30 days, each day up,
  degraded or down, with its minutes down and degraded when you hover
  over or tap it
- a notice above the areas while an incident affects players or
  tenants, and once it's resolved

The status page runs apart from the machines that host rooms, so it
stays up when they're down. Uptime has been recorded since
November 25, 2026, so the bars start there.

Your own project's health is on the dashboard: players, rooms,
reconnects and errors by build, and alerts before a spending cap; see
[Stats and usage alerts](/docs/hosting/stats).

## Changelog

The [changelog](/changelog) lists what changed in each release of the
`@irtio` npm packages, newest first. The packages are released at one
version with each deploy of IRT that changes them, so the changelog
also shows when hosted IRT changed in a way a game or its developer can
notice. Each package's versions are on npm, such as
[`@irtio/client`](https://www.npmjs.com/package/@irtio/client?activeTab=versions).

A page that loads the client from `https://irt.io/client/5.js` gets each
5.x release when it ships. A page that bundles `@irtio/client` from npm
keeps the version it was built with until you update it.

## Uptime and support

IRT makes no service level commitment: there's no SLA and no uptime
figure it promises. The
[status page](https://status.irt.io) shows the uptime it measures. The
[terms of service](/legal/terms) are the full statement, including the
limit on liability.

What IRT does promise:

- **Notice before changes.** Changes to prices, and changes that take
  away something you rely on, are emailed to you at least 30 days
  ahead. [Free usage](/docs/hosting/plans#free-usage) and what Hobby
  includes each day can change without notice, and free usage runs on
  spare capacity, so its rooms can stop when the capacity is needed.
- **Running out of credit never deletes a room.** Rooms stop waking
  and hibernate, and a top-up brings them back at once; see
  [Credit](/docs/hosting/limits#credit).
- **Rooms lose at most 30 seconds when a machine fails.** Room state is
  written to object storage every 30 seconds when it has changed, so a
  failed machine loses at most the changes since, unless object storage
  can't be reached; see [Hibernate and wake](/docs/room/guides/hibernation).
- **Your content stays yours.** You keep all rights to your code, sites
  and room state. After an account closes, its content is deleted
  within 30 days.

For support, email [hello@irt.io](mailto:hello@irt.io): questions,
account and billing problems, raising a limit, and requests about your
personal data. Report abuse to [abuse@irt.io](mailto:abuse@irt.io), as
[Acceptable use](/docs/hosting/acceptable-use) describes.

## Open source

The client SDK, the room SDK and room host, and IRT's tools are open
source under the MIT licence, and published to npm under `@irtio`:

- `@irtio/client`, the Client API
- `@irtio/room`, the Room API and the room host that
  [self-hosting](/docs/tools/self-hosting) runs
- `@irtio/protocol`, the wire formats rooms and clients share
- `@irtio/physics`, Rapier physics as a stepper for rooms and client
  prediction
- `@irtio/input`, actions and axes over keyboard, mouse, gamepad and
  touch
- `@irtio/testing`, rooms in tests, with real clients and a controlled
  clock
- `@irtio/cli`, the `irt` command
- `@irtio/playtest`, playtests in which a coding agent plays your game

A build runs on the open-source room host as it does on IRT, so a
project can move between them by changing its project URL. Running
rooms across machines, isolating each account's rooms and hibernating
rooms to object storage are part of hosted IRT and aren't open source.

The code is in the public repository at
[github.com/irt-io/irt](https://github.com/irt-io/irt), with its
licence and the self-hosting Dockerfile. Its contributing guide says
how pull requests are taken.

## Exporting your data

What you can read out of a project, and how, is in
[Exporting your data](/docs/hosting/export).

## See also

- [Room limits](/docs/hosting/room-limits), for every cap on rooms and
  players in one table
- [Plans](/docs/hosting/plans), for what each plan costs and includes
- [Limits](/docs/hosting/limits), for every other number
- [Terms of service](/legal/terms)
