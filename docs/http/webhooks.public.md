---
title: Webhooks
description: Events IRT sends to your backend when rooms and players change, and how to verify them.
section: HTTP API
order: 2
---

Set a project's `webhookUrl` and IRT sends it an HTTP `POST` for each
event in the project's rooms, and when the project nears a spending cap.
Set it in the dashboard, with `irt webhooks set <url>` or with
`PATCH /projects/{p}` and `{"settings": {"webhookUrl": "https://..."}}`.
The URL must be https. A local or staging stack whose control server
sets `webhooks.allow_private_addresses` also accepts http and private
addresses, so a backend on the same machine can receive events.
`irt dev` and a self-hosted room host send them too; see
[From irt dev and a self-hosted room host](#from-irt-dev-and-a-self-hosted-room-host).

## Events

| Type | Sent when |
|---|---|
| `room.created` | A room is created; `data` is `{type, public, joinCode, retention}`, where `type` is its room type and `retention` is the room's own retention from `POST /rooms`, or `null` when it follows its type's `retention` and the project's `rooms.retention` |
| `room.active` | A room has started or woken and is running; `data` is `{generation}` |
| `room.hibernated` | A room has hibernated; `data` is `{generation}` |
| `room.restored` | A room woke on a build older than its room state, after a rollback, and started from its room state from before the migration; `data` is `{generation, build, fromVersion, version}` |
| `room.deleted` | A room is deleted; `data` is `{reason}`: `"api"` when deleted through the API, the CLI or the dashboard, `"expired"` when its [retention](/docs/room/guides/hibernation#retention) passed while hibernated, which a room created with its ID within 30 days sees in [`onCreate()`](/docs/room/room-definition/oncreate) as `previous` with reason `"retention"`, `"retention"` when it emptied with retention `"none"`, and `"refused"` when its [`onCreate()`](/docs/room/room-definition/oncreate) threw `CallRejected` as it first started |
| `player.joined` | A player's connection joins a room; `data` is `{player, connection}` |
| `player.left` | A player's connection leaves a room; `data` is `{player, connection, code}`, with the close code: 1000 when the client left with `leave()`, 1006 when the network dropped or the client closed any other way, else the router's or room's code, such as 4006 for a kick |
| `build.rolled_back` | The live build crash-looped and the build it replaced went live again; `room` is `null` and `data` is `{build, to, reason, crashes}`. See [Automatic rollback](/docs/hosting/builds#automatic-rollback) |
| `usage.alert` | The project passed 80% of a spending cap, at most once per cap per UTC day; `room` is `null` and `data` is `{limit, used, max, day}`, with `limit` `maxRoomHoursPerDay` or `maxActiveRooms`. See [Stats and usage alerts](/docs/hosting/stats) |
| `billing.low_balance` | Your account's credit dropped below the low-balance threshold; sent to every project, once per drop, with `room` `null` and `data` `{balance, threshold, graceEndsAt}`. `graceEndsAt` is when projects stop waking rooms, if the balance is already at zero. See [Limits](/docs/hosting/limits#credit) |

The body is JSON:

```json
{
  "id": "3f9a0c1e5b7d4e2a8c6b1d0e9f7a5c3b",
  "type": "player.joined",
  "project": "my-game",
  "room": "forest-7",
  "url": "https://rooms.irt.io/my-game/forest-7",
  "at": "2026-11-04T10:00:00Z",
  "data": { "player": "u_42" }
}
```

`id` is the event's ID, unique per event. `url` is the room's URL,
which clients connect to, and `null` when `room` is.

## Delivery

Each event is sent once, best effort. There are no retries, so a webhook
that is down misses events. Treat webhooks as hints and read the
[HTTP API](/docs/http) when you need the current truth, for example
`GET /projects/{p}/rooms/{id}` for a room's status.

Events normally arrive well under a second after they happen. A burst
waits on your endpoint, which gets up to 32 deliveries at once, and
events held while IRT's services catch up after an outage arrive late,
up to minutes. Order isn't guaranteed. A room hibernates 30 seconds
after its last `player.left`, so a read of the room on that event finds
it running; a read that arrives late can wake it again.

Respond quickly with a `2xx`; do slow work after responding.

## Order

Events aren't delivered in order. Different parts of IRT send them: the
router sends `room.created`, `room.deleted` from the API and the player
events, and the host running the room sends `room.active`,
`room.hibernated`, `room.restored` and a refused room's `room.deleted`.
So a room created and started at once often sends `room.active` before
`room.created`, and a refused one can send `room.deleted` before it. Order a room's
events by `at`, and by `generation` where they have one.

`generation` grows by one at each attempt to start the room, including
attempts that fail, so it can skip numbers. A room that failed to wake
four times and then woke reports `room.active` with a generation four
higher than its last.

## Verifying a webhook

Webhooks follow [Standard Webhooks](https://www.standardwebhooks.com/),
so any of its libraries verifies them. Every request has three headers:

```text
webhook-id: 3f9a0c1e5b7d4e2a8c6b1d0e9f7a5c3b
webhook-timestamp: 1793786400
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=
```

`webhook-id` is the event's ID, the same as `id` in the body.
`webhook-timestamp` is when the request was signed, in Unix seconds.
`webhook-signature` is `v1,` and the base64 HMAC-SHA256 of the ID, the
timestamp and the raw request body, joined by dots, keyed with the
bytes your webhook secret's base64 decodes to after `whsec_`.

The `standardwebhooks` npm package checks the signature in constant
time, and rejects a timestamp more than 5 minutes from your clock, which
stops a captured request being replayed later:

```ts
import { Webhook } from "standardwebhooks";

const webhook = new Webhook(process.env.IRT_WEBHOOK_SECRET!);

export function verifyWebhook(rawBody: string, headers: Record<string, string>): unknown {
  // Throws a WebhookVerificationError when the signature or timestamp is wrong.
  return webhook.verify(rawBody, headers);
}
```

Pass the body exactly as received, before parsing it, and the request's
headers with lowercase names. Without the library, in Node:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyWebhook(rawBody: string, headers: Record<string, string>, secret: string): boolean {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (!id || !timestamp || !signatures) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return signatures.split(" ").some((s) => {
    const given = Buffer.from(s.replace(/^v1,/, ""), "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

`webhook-signature` can hold several signatures separated by spaces,
as the standard allows; accept the request when any of them matches.

## From irt dev and a self-hosted room host

[`irt dev`](/docs/tools/cli#irt-dev---port-7350) and a
[self-hosted room host](/docs/tools/self-hosting) send webhooks to the
URL in the `IRT_WEBHOOK_URL` environment variable they start with,
`http` or `https`, any address:

```sh
IRT_WEBHOOK_URL=http://127.0.0.1:8787/irt-webhook npx irt dev
```

They send the events the room host sees: `room.created`, `room.active`,
`room.hibernated`, `room.deleted`, `player.joined` and `player.left`.
`room.deleted` has the reasons `"expired"` and `"retention"`, since
nothing deletes a room through an API there. `project` is the project
slug the client named, and `url` is the room's URL on the room host,
such as `http://127.0.0.1:7350/my-game/forest-7`.

The body, headers and signature are the hosted ones, so the same
verification code works. They're signed with the secret in
`IRT_WEBHOOK_SECRET`, or without it, with a secret the room host makes
on first use and keeps in `.irt/data/webhook-secret` for `irt dev`, or
`$IRT_DATA/webhook-secret` when self-hosted. It prints that secret when
it starts; give it to your backend as its webhook secret.

Delivery is as hosted: once, with no retries, up to 32 at once, each
given 5 seconds to answer. A delivery that fails is logged, at most one
line a minute with how many failed since the last.

## Webhook secret

Rotate the secret in the dashboard, with `irt webhooks rotate-secret`
or with `POST /projects/{p}/webhook-secret`. The new secret is shown once and
signs every event from then on, so update your backend straight away.

A secret is `whsec_` and 32 random bytes in standard base64. Secrets
made before 26 November 2026 are in URL-safe base64 instead, which
Standard Webhooks libraries refuse. They still sign events with the
same bytes, so either rotate the secret, or convert yours: replace `-`
with `+` and `_` with `/`, then add `=` to make its length after
`whsec_` a multiple of 4.
