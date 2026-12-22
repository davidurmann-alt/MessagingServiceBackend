# Messaging contract

What Guided Boost gives the messaging service: Nishka's relay between a
guest on WhatsApp and an agent on Telegram. Agreed with David on Nov 30
2026 and built on Dec 2 2026. Phase 1 is Himalayan Wonders' WhatsApp number
relayed to one agent.

The service owns the transport: Meta, Telegram, retries, the 24 hour
window, media. Guided Boost owns who the guest is, the lead, its owner and
the record of what was said. The service adds no tables to Guided Boost
and calls no other endpoints.

**Added Dec 16 2026, for the assistant** (the plan of Dec 14 and Nishka's
reply): identify now says which of the five cases a message is and who is
shown it, and there are calls to claim a guest, list an agent's chats, link
a guest by email, read trips and knowledge, and report what the assistant
observed. These are in the second half of this page, from
[The five cases](#the-five-cases). Nothing that existed changed shape:
every earlier field is still there.

## At a glance

| Call | What it does |
|---|---|
| `POST /api/messaging/identify` | Who is writing. Returns the conversation, the lead (made if there is none), the owner, a booked trip, and whether an agent is around |
| `POST /api/messaging/messages` | Records one message, inbound or outbound, once |
| `POST /api/messaging/message-status` | Records a delivery update |
| `GET /api/messaging/agents` | Where each agent is reached: app and chat |
| `GET /api/messaging/activity` | Whether an agent has been active in the last 45 minutes |
| `POST /api/messaging/agent-link` | Connects an agent's own chat, when their number is one approved in advance |
| `POST /api/messaging/relay-messages` | Records one line between the bot and an agent |
| `POST /api/messaging/claim` | An agent claims a guest. First come; answers who has them |
| `POST /api/messaging/release` | An agent gives back a guest who turned out not to be theirs |
| `GET /api/messaging/conversations` | An agent's chats, the ones nobody owns, or the ones where a guest is waiting |
| `POST /api/messaging/link-email` | Routes an unrecognised guest to their agent by the address they give |
| `GET /api/messaging/trips` | The trips the assistant may talk about, with published prices and dates |
| `GET /api/messaging/knowledge` | The approved questions and answers, or what changed since a time |
| `POST /api/messaging/knowledge` | Proposes an entry. A person approves it |
| `POST /api/messaging/knowledge-use` | Counts that an entry was used |
| `POST /api/messaging/conversation-facts` | What the assistant observed in a chat |

All on the funnel host, the same one the caller's API is on, under
`/api/messaging/`. JSON in and out. Errors
are `{ "error": "..." }` with a 4xx or 5xx status.

## Authentication

One header on every call:

| Header | Value |
|---|---|
| `X-Lead-API-Key` | the service's own key, the secret `LEAD_API_KEY_MESSAGING` in the funnel project. David sends it directly, never through chat |

The key may make the calls on this page and nothing else. It reads
`/api/messaging/*` only, so no lead, person or booking read is open to it,
and it may perform no other write. `X-Agent-Email` is **not** required on
these calls: the service writes for a guest, and the agent who replied is
named in the body. Its rules are in code (`KEY_RULES` in
`lead-api.server.ts`), not in secrets beside the key.

| Status | Meaning |
|---|---|
| 401 | missing or wrong key |
| 403 | the key may not make this call |
| 400 | the body is wrong; `fields` names what |
| 404 | (message-status) the message has not been recorded yet |
| 409 | (claim) another agent has the guest. The body says who |
| 503 | Guided Boost is not ready (a migration is not applied). Keep the message and retry |
| 5xx | keep the message and retry |

## `POST /api/messaging/identify`

Call it for every inbound message, before recording it. It is safe to
repeat: the same guest gets the same conversation and the same lead.

```json
{
  "brand": "HW",
  "phone": "+15550001111",
  "text": "Hi! Is the March trek open? (Ref 0193a1b2-9f3c)",
  "profile_name": "Maya Lindqvist"
}
```

| Field | | |
|---|---|---|
| `brand` | required | `HW`, or the brand's domain |
| `phone` | required | the guest's number as Meta gives it, with country code |
| `text` | optional | the guest's message, **unchanged**. The session reference is read from it |
| `profile_name` | optional | the name on the guest's WhatsApp profile |
| `channel` | optional | `whatsapp`, the default |
| `test_case` | optional | 1 to 5. For a test number only: answer as that case. See [Testing](#testing) |

Answer, 200:

```json
{
  "asOf": "2026-12-02T12:00:00.000Z",
  "brand": "HW",
  "reference": "0193a1b2-9f3c",
  "conversation_id": "11111111-1111-4111-8111-111111111111:HW",
  "matched_by": "reference",
  "person_id": "11111111-1111-4111-8111-111111111111",
  "guest": { "name": "Maya Lindqvist", "first_name": "Maya", "linked_by_email": false },
  "lead": {
    "lead_id": "22222222-2222-4222-8222-222222222222",
    "status": "New Lead",
    "created": false,
    "created_at": "2026-12-02T11:00:00Z",
    "crm_url": "https://alaskanroads.com/leads/22222222-2222-4222-8222-222222222222"
  },
  "case": { "number": 3, "name": "assigned_quiet", "mode": "converse" },
  "routing": { "...": "see Who is shown a message" },
  "brief": { "...": "see The brief" },
  "owner": { "name": "Latisha", "email": "latisha@himalayanwonders.com" },
  "trip": { "name": "Everest Base Camp Trek 14 Days", "starts_on": "2027-03-16", "ends_on": "2027-03-29", "state": "upcoming" },
  "agents": {
    "active": true,
    "last_active_at": "2026-12-02T11:50:00Z",
    "window_minutes": 45
  }
}
```

| Field | |
|---|---|
| `conversation_id` | the person and the brand. Every message of this chat is recorded under it. A guest who inquires again gets a new lead and keeps this id |
| `matched_by` | `reference`: the session reference in the text. `phone`: the number is on a person's record. `new`: nobody we knew |
| `lead` | the lead the chat is filed on. `created` is true when this call made it |
| `owner` | the agent the guest belongs to on this brand, or `null` when unassigned. For the Telegram line "Latisha's lead" or "unassigned" |
| `trip` | a trip booked and still ahead or under way, or `null`. `state` is `upcoming` or `travelling` |
| `brand`, `reference` | the brand's code, and the website reference found in the text (or `null`) |
| `lead.lead_id` | always present. Every guest has a lead: identify makes one when there is none |
| `case`, `routing`, `brief` | added Dec 16 2026: [The five cases](#the-five-cases) |
| `lead.crm_url` | the link to the lead in the CRM, for the agent's card |
| `agents.active` | an agent did something in the last 45 minutes |

**How a guest is matched**, in this order:

1. **The session reference.** The website puts a short reference in the
   prefilled text, `Ref` followed by 8 and 4 characters. It names the
   visit the guest was on, so a visitor we already know by email is matched
   and we learn their number.
2. **The phone number**, against every person on record, including guests
   who have only ever rung.
3. **A new lead.** Status `Phone Lead`, unassigned. The guest's first
   message is its text.

The service never sets or changes a status, an owner or an assignment on
its own. An agent's claim is the one change of owner it carries, through
[claim](#post-apimessagingclaim).

## `POST /api/messaging/messages`

One message, inbound or outbound. Send it after identify, with what
identify returned.

```json
{
  "conversation_id": "11111111-1111-4111-8111-111111111111:HW",
  "lead_id": "22222222-2222-4222-8222-222222222222",
  "direction": "inbound",
  "provider_message_id": "wamid.HBgLMTU1NTAwMDExMTEVAgASGBQzQTdC",
  "text": "Hi! Is the March trek open?",
  "sent_at": "2026-12-02T11:59:58Z"
}
```

| Field | | |
|---|---|---|
| `conversation_id` | required | from identify |
| `direction` | required | `inbound` or `outbound` |
| `provider_message_id` | required | Meta's id for the message. This is what makes a repeat safe |
| `lead_id` | optional | from identify. Without it the message is filed on the person's newest lead for the brand |
| `text` | one of these | the message |
| `media` | one of these | `[{ "type": "image", "provider_media_id": "...", "mime_type": "image/jpeg", "filename": null, "caption": null }]`. References only: Guided Boost does not store the file |
| `sent_at` | optional | when Meta says it was sent |
| `agent_email` | outbound | the agent who wrote the reply |
| `status` | optional | defaults to `received` for inbound, `sent` for outbound |
| `template` | outbound | the template's name, when the reply went out after the 24 hour window |

Answer: `201` the first time, `200` with `"created": false` when the same
`provider_message_id` arrives again.

```json
{
  "asOf": "...",
  "message_id": "…",
  "created": true,
  "conversation_id": "…:HW",
  "lead_id": "…",
  "status": "received"
}
```

A photo, voice note or document with no text is recorded with its
`media`. Nothing is dropped.

## `POST /api/messaging/message-status`

```json
{ "provider_message_id": "wamid.…", "status": "delivered", "at": "2026-12-02T12:00:05Z" }
```

`status` is one of `received`, `sent`, `delivered`, `read`, `failed`. With
`failed`, add `"error": "…"` with what Meta said.

Answer, 200: `{ "message_id": "…", "status": "delivered", "changed": true }`.

Updates arrive out of order and more than once. One that does not move the
message forward is answered 200 with `"changed": false` and the status on
record: a message already read is not set back to delivered, and a failed
one stays failed. `404` means the message itself has not been recorded
yet: record it, then send the status again.

## `GET /api/messaging/agents`

```json
{
  "asOf": "...",
  "agents": [
    {
      "agent_email": "latisha@himalayanwonders.com",
      "name": "Latisha",
      "urgent": false,
      "brands": ["HW", "AH"],
      "app": "telegram",
      "chat_id": "123456789",
      "enabled": true
    }
  ]
}
```

Agents on the team only. Empty until someone is set up. `urgent` is true
for the people told at once about an urgent message (David and Pablo).
This list is how Telegram identifies an agent: the `chat_id` a reply came
from names the `agent_email` to send on claim. It is set with `PUT /api/messaging/agents` (`{ agent_email, app,
chat_id, enabled }`), which is the CRM's call and closed to the service's
key.

## Connecting an agent

`POST /api/messaging/agent-link`. The bot talks only to people approved
in advance (David, Dec 21 2026): the agents on the team, each known by the
WhatsApp number on their record. Everyone else gets no conversation.

1. Someone messages the bot from a chat that is not in the agent list.
   The bot answers with one thing only: a button that shares their phone
   number (Telegram's `request_contact`).
2. Telegram sends the contact. Accept it only when `contact.user_id`
   equals the sender's own id: that is Telegram vouching that the number
   is theirs. Never accept a number someone typed or forwarded.
3. Send it here:

```json
{ "phone": "+15550004444", "chat_id": "987654" }
```

Approved, `200`:

```json
{
  "asOf": "...",
  "linked": true,
  "agent": {
    "agent_email": "sue@himalayanwonders.com",
    "name": "Sue",
    "urgent": false,
    "brands": ["HW", "AH"],
    "app": "telegram",
    "chat_id": "987654",
    "enabled": true
  }
}
```

The chat is saved and is in `GET /api/messaging/agents` from then on. Tell
the agent they are connected. Not approved: `{ "linked": false, "agent": null }`,
with no reason. Say nothing more to that chat, and do not relay anything
to or from it. An agent who changes phone shares their number again and
the new chat replaces the old one.

## The relay log

`POST /api/messaging/relay-messages`. Guided Boost records the guest's
side of a chat through `messages`. This records the other half: every line
between the bot and an agent in the agent's private chat, as the agent saw
it. David and the service's developer read it on the CRM's relay page, so
a test can be followed end to end. Added Dec 21 2026.

Send one for **every** message the bot sends to an agent and every message
an agent sends to the bot: cards, a guest's message relayed, the agent's
reply, "Sue has this lead", alerts, questions, commands.

```json
{
  "chat_id": "987654",
  "direction": "to_agent",
  "kind": "card",
  "provider_message_id": "41",
  "text": "HW · Maya · new guest\nHi! Is the March trek open?",
  "conversation_id": "11111111-1111-4111-8111-111111111111:HW",
  "lead_id": "22222222-2222-4222-8222-222222222222",
  "sent_at": "2026-12-21T11:00:00Z"
}
```

| Field | | |
|---|---|---|
| `chat_id` | required | the agent's private chat with the bot |
| `direction` | required | `to_agent`: the bot wrote. `from_agent`: the agent wrote |
| `provider_message_id` | required | Telegram's `message_id`. It is unique within the chat, and that is enough: the same line sent twice is stored once |
| `kind` | optional | `card`, `guest_message`, `reply`, `claim`, `release`, `notice`, `alert`, `question`, `command`, `signup` or `other` (the default). For reading the log; no rule hangs on it |
| `text` | optional | the line as the agent saw it |
| `conversation_id`, `lead_id` | optional | the guest's chat the line is about, when it is about one |
| `sent_at` | optional | when Telegram says it was sent |

Answer: `201` the first time, `200` with `"created": false` on a repeat.

```json
{ "message_id": "…", "created": true, "agent_email": "sue@himalayanwonders.com", "recorded": true }
```

The agent is worked out from the chat. A chat that belongs to no agent
answers `200` with `"recorded": false` and nothing is kept: the bot has no
conversation with anyone else. This call is a record, never a gate: if it
fails, deliver the message anyway and retry the record.

## `GET /api/messaging/activity`

```json
{
  "asOf": "...",
  "agents": {
    "active": false,
    "last_active_at": "2026-12-02T10:40:00Z",
    "window_minutes": 45
  }
}
```

The same `agents` object identify returns, for asking again while a guest
waits. There are no office hours: a message always goes to the agent, and
this says whether anyone is likely to answer soon.

## The five cases

Guided Boost decides the case on every identify call. The service does not
judge it from what the guest wrote: it reads `case` and acts on `mode`.

| `number` | `name` | Who it is | `mode` |
|---|---|---|---|
| 1 | `new` | Nobody we knew. This call made the lead, unassigned | `converse` |
| 2 | `known_unclaimed` | A lead with no agent, or whose agent has left the team | `converse` |
| 3 | `assigned_quiet` | Has an agent, and nothing has really been said yet | `converse` |
| 4 | `assigned_live` | Has an agent, and the guest has replied, had or booked a call, or been sent a quote | `take_message` |
| 5 | `booked` | Has a trip booked, still ahead or under way | `take_message` |

`converse` is the full conversation. `take_message` is the answering
machine: nothing about the booking or the quote, and nothing is changed.

The case can change between two messages of the same chat (an agent
claims, a quote goes out), so read it from the identify call for the
message in hand, never from an earlier one. Before the assistant sends a
reply it was slow to write, call identify again and check `owner` and
`case` still say the same.

### Who is shown a message

```json
"routing": {
  "to": "owner",
  "recipients": [
    { "agent_email": "latisha@himalayanwonders.com", "name": "Latisha" }
  ],
  "unanswered": {
    "after_minutes": 960,
    "tell": [
      { "agent_email": "davidurmann@himalayanwonders.com", "name": "David Urmann" },
      { "agent_email": "info@himalayanwonders.com", "name": "Pablo Maior" }
    ]
  },
  "urgent": {
    "recipients": [
      { "agent_email": "latisha@himalayanwonders.com", "name": "Latisha" },
      { "agent_email": "davidurmann@himalayanwonders.com", "name": "David Urmann" },
      { "agent_email": "info@himalayanwonders.com", "name": "Pablo Maior" }
    ]
  },
  "travelling_now": false
}
```

| Field | |
|---|---|
| `to` | `brand_agents`: nobody owns the guest, so every agent of the brand gets the card, each in their own chat, and the first to answer claims. `owner`: the guest's agent alone. `admins`: a booked guest whose agent has left |
| `recipients` | who gets the card now |
| `unanswered` | cases 4 and 5 only, else `null`. When the guest's message has had no agent's reply after `after_minutes`, send the people in `tell` one Telegram line: "a message from a booked guest (or one close to booking) is unanswered", with the guest's first name, the owner and `lead.crm_url`. Once per waiting message, not repeated |
| `urgent.recipients` | when a message is urgent, send it to these people at once and skip the wait: the owner, David and Pablo. Never every agent |
| `travelling_now` | the guest is on their trip today. Treat every message as urgent |

**Each agent has their own chat with the bot.** There is no shared group
and no pooled conversation. A card goes to each person in `recipients`
in their private chat, and to nobody else: an agent sees their own guests
and the unassigned guests of their brands, never another agent's. When
one agent claims, tell the others that the guest is taken.

**The owner handles their own guests.** In cases 3, 4 and 5 the message
goes to the owner and stays with the owner for as long as it takes. It is
not urgent, there is no wait after which other agents see it, and no other
agent answers in the owner's place. The `unanswered` line tells the admins
so they can take it up with the agent; it is not an invitation to reply.

Whether a message is urgent is the assistant's judgement, except
`travelling_now`, which is ours. Each `agent_email` is found in
`GET /api/messaging/agents` for its Telegram chat; a recipient with no
chat set up there cannot be reached on Telegram yet.

### The brief

For a guest we recognised by the reference or by their own number. It is
what the agent's card shows, and what the assistant need not ask again.
`null` for a new guest and for one linked only by an address.

```json
"brief": {
  "stage": "Engaged",
  "enquiries": 2,
  "trip_of_interest": "Everest Base Camp",
  "last_contact": { "at": "2026-12-14T09:30:00Z", "kind": "sent_email" },
  "call": { "starts_at": "2026-12-18T15:00:00Z", "agent_name": "Latisha" },
  "booking": { "name": "Everest Base Camp Trek 14 Days", "starts_on": "2027-03-16", "ends_on": "2027-03-29", "state": "upcoming" }
}
```

| Field | |
|---|---|
| `stage` | the lead's status |
| `enquiries` | how many times this guest has enquired with the brand |
| `trip_of_interest` | the trip page they enquired from, when it names one |
| `last_contact` | the last thing an agent did on the lead, and when |
| `call` | a call with an agent still ahead |
| `booking` | the booked trip, the same as `trip` |

## `POST /api/messaging/claim`

An agent replied to an unassigned guest's card, or pressed Claim. Both are
this one call. Send it **before** relaying the agent's message to the
guest, and relay only on `200`.

```json
{
  "conversation_id": "11111111-1111-4111-8111-111111111111:HW",
  "lead_id": "22222222-2222-4222-8222-222222222222",
  "agent_email": "sue@himalayanwonders.com"
}
```

| Field | | |
|---|---|---|
| `conversation_id` | required | from identify |
| `agent_email` | required | the agent who answered, from the agent list |
| `lead_id` | optional | from identify |
| `reason` | optional | only when the agent means to take a guest who is another agent's. See below |

Won, `200`:

```json
{
  "claimed": true,
  "conversation_id": "…:HW",
  "lead_id": "…",
  "owner": { "name": "Sue", "email": "sue@himalayanwonders.com" },
  "also_assigned": 1
}
```

Lost, `409`:

```json
{
  "claimed": false,
  "why": "owned",
  "error": "Latisha has this guest. To take them, give a reason; Latisha will be told.",
  "owner": { "name": "Latisha", "email": "latisha@himalayanwonders.com" }
}
```

| | |
|---|---|
| First come | The database decides who was first. Two agents answering at the same moment get one `200` and one `409` |
| On `409` | Do **not** send that agent's message to the guest. Show them "`owner.name` has this lead" |
| `already: true` | The agent already had the guest. `200`, nothing changed, relay as usual |
| `also_assigned` | The guest's other open enquiries followed the agent |
| Claiming is not taking over | A claim sets the owner and nothing else. Whether the assistant or the agent is speaking is the service's own state: the assistant goes quiet when the owner's first message to the guest is sent, and resumes when the owner hands back |

`why` on a lost claim:

| `why` | Meaning |
|---|---|
| `owned` | another agent has the guest |
| `reserved` | a returning guest is kept for the agent they had before |
| `call` | the lead is held for the agent of its booked call |
| `held` | the AI caller is working the lead. Try again later |

**An agent keeps a guest.** Once a guest has an agent, they stay with that
agent however often they enquire again. A guest changes hands in three
ways only: their agent leaves the team (identify then returns no owner,
and the next claim wins as usual), another agent takes them with a
reason, or their agent gives them back with a note
([release](#post-apimessagingrelease)). To take, send the same call with `reason` (what
the agent typed). The answer adds `taken_from` and `previous_notified`:
the agent they were taken from is told by email. Never send a `reason`
for an ordinary reply to a card.

`403`: the address is not an agent on the team, or the agent does not take
that brand's guests.

## `POST /api/messaging/release`

A WhatsApp guest arrives as a number alone, so we may not match them to
the enquiry they already made. The agent who claimed them can find out
mid-chat that the guest is another agent's. This call is how they give
the guest back. Only the agent who has the guest can make it, and always
with a note.

```json
{
  "conversation_id": "…:HW",
  "agent_email": "sue@himalayanwonders.com",
  "note": "This is Rafael's guest from October",
  "guest_email": "maya@example.org"
}
```

| Field | | |
|---|---|---|
| `conversation_id` | required | from identify |
| `agent_email` | required | the agent giving the guest back |
| `note` | required | why, in the agent's words. Put it on the card the next agent sees |
| `guest_email` | one of these three | the address the guest enquired with |
| `to_agent_email` | one of these three | the colleague the guest is with, when the agent knows who and not the address |
| `unknown` | one of these three | `true`: the agent knows neither |
| `lead_id` | optional | from identify |

**Guided Boost asks when it cannot tell.** Send what the agent said. If
that is not enough to place the guest, nothing changes and the answer is a
question to put to the agent on Telegram:

```json
{
  "released": false,
  "conversation_id": "…:HW",
  "lead_id": "…",
  "ask": {
    "question": "Whose guest is this? Send the email address they enquired with, or the agent they are with. If you know neither, say so and the guest goes back to the team.",
    "answers": ["guest_email", "to_agent_email", "unknown"],
    "agents": [ { "agent_email": "rafael@himalayanwonders.com", "name": "Rafael" } ]
  }
}
```

Show `ask.question`, offer `ask.agents` as the colleagues to choose from,
and call release again with the agent's answer in the matching field. The
same happens when a `guest_email` has no agent behind it.

Released, `200`:

```json
{
  "released": true,
  "to": "owner",
  "conversation_id": "…:HW",
  "lead_id": "…",
  "owner": { "name": "Rafael", "email": "rafael@himalayanwonders.com" },
  "note": "This is Rafael's guest from October",
  "routing": { "to": "owner", "recipients": [ { "agent_email": "rafael@himalayanwonders.com", "name": "Rafael" } ] }
}
```

| `to` | What happened | What to do |
|---|---|---|
| `owner` | `guest_email` belongs to a guest who has an agent. The lead went straight to that agent, who is also told by email with the note | Send the card and the note to `routing.recipients` |
| `agent` | The agent named a colleague. The lead is unassigned, and shown to that colleague alone | Send the card and the note to `routing.recipients`. They claim it by answering, like any unassigned guest. Nobody is handed a guest they have not taken |
| `pool` | The agent did not know. The lead is unassigned again | Send the card and the note to `routing.recipients` (the brand's other agents). The first to answer claims |

The agent who released is not kept as the guest's previous agent, so the
next claim is not held for them. `409`: the caller is not the agent who
has the guest, or the lead has a call still booked (the call is moved or
cancelled first). `400`: no note, or `to_agent_email` is not an agent who
takes that brand's guests.

This is not the hand back to the assistant. An agent who wants the
assistant to carry on stays the owner; that is the service's own speaking
state and needs no call here.

## `GET /api/messaging/conversations`

`?agent_email=sue@himalayanwonders.com` for an agent's own chats (the
"mine" command), `?unassigned=1` for the ones nobody owns, or
`?awaiting=1` for every chat where the guest wrote last, whoever owns it
(for the admins). Optional
`brand=HW` and `days=` (14 by default, 90 at most). Chats with a message
in that time, newest first.

```json
{
  "asOf": "...",
  "conversations": [
    {
      "conversation_id": "…:HW",
      "lead_id": "…",
      "brand": "HW",
      "guest_first_name": "Maya",
      "guest_name": "Maya Lindqvist",
      "stage": "Engaged",
      "trip_of_interest": "Everest Base Camp",
      "last_message_at": "2026-12-16T11:00:00Z",
      "last_direction": "inbound",
      "awaiting_reply": true,
      "waiting_minutes": 95,
      "owner": { "name": "Sue", "email": "sue@himalayanwonders.com" },
      "crm_url": "https://alaskanroads.com/leads/…"
    }
  ]
}
```

The owner is read from the lead at the time of the call.

## `POST /api/messaging/link-email`

A guest we did not recognise is asked whether they have enquired before,
and gives an address.

```json
{ "conversation_id": "…:HW", "email": "maya@example.org" }
```

Answer, `200`:

```json
{
  "asOf": "...",
  "conversation_id": "…:HW",
  "linked": true,
  "owner": { "name": "Latisha", "email": "latisha@himalayanwonders.com" }
}
```

`linked: false` and `owner: null` when the address is nobody's. That is
all this call ever returns.

Anyone can type someone else's address, so a link proves nothing:

- From the next identify on, the chat is routed to that guest's agent:
  `owner` is set, `guest.linked_by_email` is `true`, and `case` follows
  that guest's standing (so a booked guest gets `take_message`).
- `brief` stays `null` and `trip` stays `null`. The assistant gives out
  nothing about a lead or a booking on the strength of an address.
- The WhatsApp number is not put on that guest's record. The agent sees a
  note on the lead ("said they enquired before as …, not verified") and
  joins the two records in the CRM once they know it is the same person.

## `GET /api/messaging/trips`

`?brand=HW`, and `&package_code=NP-EBC` for one trip. The trips the assistant may talk about: only those a person
has approved a card for. David chooses which trips, so the list is empty
until the first five are approved.

```json
{
  "asOf": "...",
  "brand": "HW",
  "trips": [
    {
      "package_code": "NP-EBC",
      "name": "Everest Base Camp Trek 14 Days",
      "url": "https://www.himalayanwonders.com/…",
      "days": 14,
      "country": "Nepal",
      "trip_type": "Trekking",
      "group_size": "2-12",
      "published_price": 1850,
      "retired": false,
      "package_fetched_at": "2026-12-15T03:00:00Z",
      "card": { "difficulty": "Moderate to hard" },
      "card_version": 2,
      "card_approved_at": "2026-12-10T00:00:00Z",
      "departures": [
        {
          "departure_id": "…",
          "starts_on": "2027-03-16",
          "ends_on": "2027-03-29",
          "published_price": 1850,
          "currency": "USD",
          "availability": "likely_available",
          "fetched_at": "2026-12-15T03:00:00Z"
        }
      ]
    }
  ]
}
```

| Field | |
|---|---|
| `published_price` | the price printed on the brand's website. The only price the assistant may give |
| `departures` | dates still ahead that this brand lists, each with its published price |
| `availability` | `likely_available`: the website shows seats on this date. The assistant may give the date and say seats are likely available **and that an agent will confirm**. `on_request`: an agent has to check with the local team. `not_available`: sold out or closed; do not offer it. `unknown`: say nothing about seats. Never a number of seats, and never a confirmed place |
| `retired` | the website no longer lists the trip. Do not offer it |
| `package_fetched_at`, `fetched_at` | when we last read each record from its source. Packages and departures are re-read daily. If a refresh on your side fails, do not present an old price as current |
| `card` | the trip card. Its fields are yours to define. `card_version` goes up by one each time a new card is approved: cache by `brand` + `package_code` + `card_version` |

**Proposing a card.** `PUT /api/messaging/trips` with
`{ "brand": "HW", "package_code": "NP-EBC", "card": { … } }`. It is stored
as a draft and waits for a person. For a trip already approved, the card
in use stays in use until the new one is approved. `404` when the package
code is not one of ours. Approving (`PATCH`, `status: approved | off`) is
the CRM's call and closed to the service's key.

## Knowledge

The approved questions and answers too detailed or too rare for a trip
page. All of it lives in Guided Boost. Nothing reaches the assistant until
a person has approved it. A fact a trip page or a departure holds is never
copied here.

### `GET /api/messaging/knowledge`

`?brand=HW` (and `&topic=visa` to narrow) returns the approved entries for
the brand: its own, and the ones approved as shared (`brand` is `ALL`). An answer for one brand is
never returned for another.

```json
{
  "asOf": "2026-12-16T12:00:00.000Z",
  "entries": [
    {
      "id": "…",
      "brand": "HW",
      "question": "Do I need a visa for Nepal?",
      "answer": "…",
      "topic": "visa",
      "source": "agent_answer",
      "status": "approved",
      "review_on": "2027-03-01",
      "review_due": false,
      "version": 3,
      "uses": 12,
      "needed_agent": 2,
      "asked": 15,
      "approved_by": "davidurmann@himalayanwonders.com",
      "approved_at": "…",
      "updated_at": "…"
    }
  ]
}
```

**Keeping a cache current.** There is no push. Call
`?brand=HW&updated_since=<the asOf of your last call>`. It returns every
entry that changed since then, including ones a person retired or sent
back to draft. Those come with `status` `retired` or `draft` and
`answer: null`: drop them. Use an entry only while its `status` is
`approved`. `version` goes up with every change of wording or status.

`review_due: true` means an approved entry has passed its review day
(permits, fees, anything seasonal). It is still returned; treat it with
care and expect it to change.

### `POST /api/messaging/knowledge`

```json
{
  "brand": "HW",
  "question": "Can I rent a sleeping bag in Lukla?",
  "answer": "Yes, …",
  "topic": "gear",
  "source": "agent_answer",
  "review_on": null
}
```

`source` is `guest_email`, `agent_answer`, `unanswered` or `manual`.
Without an `answer` the entry is a question waiting for one. `201` when
new, `200` when the same question is already on record for the brand: it
is counted (`asked`) and an approved answer is never overwritten. The
service cannot approve, edit or retire: a person does, in the CRM
(`PATCH`, closed to the service's key).

### `POST /api/messaging/knowledge-use`

```json
{ "uses": [ { "id": "…", "needed_agent": false } ] }
```

Send it when an entry actually went into an answer. `needed_agent: true`
when the guest still needed a person afterwards. Two counters, so we can
tell an entry that answers the question from one that is merely popular.
Counting does not change `updated_at`, so it does not disturb a cache.

## `POST /api/messaging/conversation-facts`

What the assistant observed. Facts, never a score: Guided Boost turns them
into points with fixed rules.

```json
{
  "conversation_id": "…:HW",
  "lead_id": "…",
  "version": 1,
  "at": "2026-12-16T12:00:00Z",
  "learned": {
    "dates": "March 2027",
    "days_available": "about two weeks",
    "who_is_coming": "two adults",
    "fitness": null,
    "comfort": null,
    "budget": null,
    "holding_back": "unsure about altitude"
  },
  "contact": { "name": "Maya Lindqvist", "email": "maya@example.org" },
  "intent": { "trip": "Everest Base Camp", "month": "March", "asked_price": true, "asked_how_to_book": false },
  "outcome": { "call_booked": false, "returned_another_day": false, "went_silent": false },
  "assistant": { "handed_to_person": false, "unanswered": ["Can I rent a sleeping bag in Lukla?"] },
  "messages": { "inbound": 6, "outbound": 5 },
  "summary": "Two adults, March, first high trek. Asked the price."
}
```

| Group | |
|---|---|
| `learned` | the seven questions. Each is what the guest said, in a few words, or `null` when it did not come up |
| `contact` | the name and address the guest gave. Recorded here only: the agent confirms them on the lead |
| `intent` | the trip and month they named, and whether they asked the price or how to book |
| `outcome` | what happened. Who claimed and how fast is ours already, from the claim call |
| `assistant.unanswered` | every question it could not answer, in the guest's words. Each is logged in the knowledge base as a question waiting for an answer |
| `messages` | counts. Recorded, never scored |
| `summary` | the running summary on the agent's card |

**When to send it.** Whenever something in it changes, and again when the
chat goes quiet. One report is kept per lead and the newest replaces the
one before, so send the whole report each time, not a difference. A
report whose `at` is older than the one on record changes nothing
(`changed: false`). Repeating a report is safe: a question already logged
for the lead is not counted twice.

Answer, `200`:
`{ "conversation_id": "…", "lead_id": "…", "changed": true, "learned": 3, "questions_logged": 1 }`.

## Testing

There is one Guided Boost, and no staging copy. Testing is done against
it with test numbers.

- A number on `INBOUND_QA_NUMBERS` (David adds them) gets its own test
  lead, hidden from the agents and from every report, and removable.
- For such a number, identify takes `"test_case": 1` to `5` and answers
  with that case and its mode, so all five can be tried without five real
  guests. Routing is computed from the test lead as it stands: claim it,
  or have it released, to see the owner paths. A real number ignores
  `test_case`.
- Claim, release, messages, facts and knowledge proposals all work on a
  test lead as on a real one. A knowledge proposal made while testing is a
  draft nobody approves; say which ones to delete.
- Set `GUIDED_BOOST_MODE=http` in the service's production environment.
  Its default is `fake`, which writes nothing here.

## Notes on the service's implementation plan of Dec 16

| In the plan | Here |
|---|---|
| Identify must always return a stable `lead_id` | It does, for a brand-new guest too |
| Release (capability 3) | [Release](#post-apimessagingrelease). It gives a mistaken claim back. It is not the hand back to the assistant, which needs no call |
| Phase 4: after a wait, cover by another agent | Dropped. See [Who is shown a message](#who-is-shown-a-message): the owner handles it and the admins are told |
| Urgent or travelling notifies the team | The owner, David and Pablo only |
| Link by email returns `lead_id`, owner and brand | The owner only. The brand is in `conversation_id`. The other guest's lead is not given out |
| Trips: availability status | `availability` on each departure. Likely available is the most the assistant says, always with "an agent will confirm". No seat counts |
| Shared Telegram intake group | None (David, Dec 17 2026). Each agent talks to the bot in their own chat. Send a card to each of `routing.recipients` privately |
| The owner on a card | Route by `owner.email`. The existing client keeps only the owner's name |
| Facts at conversation end | Also at each change: an agent's card shows them while the chat is live |

## Answers to the questions of Dec 14

| Question | Answer |
|---|---|
| The owner-first wait in cases 4 and 5 | There is none. The owner handles it, and no other agent is shown it. After `routing.unanswered.after_minutes` with no reply, the admins are told |
| Does urgent or travelling skip the wait | Always. It goes to `routing.urgent.recipients` at once: the owner, David and Pablo |
| States for unclaimed, claimed, speaking, released, handed back | Guided Boost holds one thing: the owner. Unclaimed is `owner: null`. Who is speaking (assistant, or the owner after their first message, or the assistant again after a hand back) is the service's state, since it relays every message. Released is `POST /api/messaging/release`: back to no owner, or straight to the guest's own agent |
| What claim returns in a race | `200` for the winner. `409` with `claimed: false`, `why` and `owner` for everyone else |
| How Telegram identifies the agent | The agent list gives each agent's `chat_id`. Bind a reply to its card on your side, then send that agent's `agent_email` |
| Trip fields and freshness | [Trips](#get-apimessagingtrips). Each record carries when it was last read |
| How knowledge changes reach you | `updated_since`, no push. Retired and unapproved entries are in the feed |
| The facts schema, and when | [Conversation facts](#post-apimessagingconversation-facts). At every change and when the chat goes quiet |
| When Guided Boost does not answer | Relay the message to the agents with no assistant reply, keep it, and retry the record calls. Never answer the guest from a guess |

## What the CRM reads

`GET /api/messaging/conversation?lead_id=<uuid>` (or `?conversation_id=`)
returns the chat oldest first: direction, text, media references, the
agent who replied, status and times. It is for the lead card in the CRM.

The relay page (David and the service's developer) reads three things:

| Call | |
|---|---|
| `GET /api/messaging/roster` | everyone on the team: `connected` (has a chat with the bot), `enabled`, `connected_at`, `urgent`, `brands`, and `last_message_at` / `last_direction` of their last line with the bot |
| `GET /api/messaging/relay-messages?agent_email=` | one agent's chat with the bot, newest first. `?conversation_id=` instead for the lines about one guest's chat. `limit` (100, at most 500) and `before=<next_before>` page back |
| `GET /api/messaging/conversations?tests=1` | the test chats (numbers on `INBOUND_QA_NUMBERS`), which no other list shows. Each one's messages come from `GET /api/messaging/conversation?conversation_id=` |

`GET /api/messaging/conversation-facts?lead_id=<uuid>` returns what the
assistant observed on that lead. `GET /api/messaging/knowledge?brand=HW&all=1`
(or `&status=question`) lists every entry, unanswered questions first by
how often they were asked; `PATCH` on it approves, edits or retires one,
and `PATCH /api/messaging/trips` approves a trip or switches it off. Both
need the action `knowledge`, which the CRM's key has and the service's
does not.

## Rules on our side

| Rule | Detail |
|---|---|
| A chat belongs to the person and the brand | Not to one lead |
| A new WhatsApp guest is a `Phone Lead` | Unassigned. Once we have their email the lead leaves that status, and the agent chooses New Lead or Processing Sales |
| Nothing is assigned automatically | The relay does not change who owns a lead. An agent's own claim does |
| An agent keeps a guest | Until they leave the team, another agent takes the guest with a reason, or they give the guest back with a note |
| The owner handles their own guests | No other agent covers a message in cases 3 to 5. The admins are told when one in cases 4 and 5 sits unanswered for sixteen hours |
| Urgent goes to three people | The owner, David and Pablo, at once. Not every agent |
| A lead made from a tracked visit keeps that visit | Its session and page, so its source is known. A lead with no visit behind it is on the page `whatsapp` and reports no ad conversions, as a phone lead does |
| Test numbers | A number on `INBOUND_QA_NUMBERS` gets its own test lead, hidden from agents |

## Technical reference

- Tables: `channel_messages`, `agent_messaging_settings` (migration
  `20261209090000_messaging.sql`, applied Dec 2 2026). For the assistant:
  `messaging_links`, `knowledge_entries`, `trip_cards`,
  `conversation_facts` (migration `20261216100000_messaging_assistant.sql`,
  applied and verified Dec 17 2026: columns, keys, row level security and
  the service role's grant). All four are copied to the warehouse.
- The relay log is `relay_messages` (migration
  `20261221090000_relay_messages.sql`, applied and verified Dec 21 2026),
  copied to the warehouse.
  Code: `messaging-relay.server.ts`.
- Code: `src/lib/messaging.shared.ts` (rules), `messaging.server.ts`
  (identify, messages), `messaging-ownership.server.ts` (claim, list, link
  by email), `messaging-knowledge.server.ts` (trips, knowledge, facts),
  `src/routes/api/messaging/*`. Tests: `messaging.test.ts`,
  `messaging-assistant.test.ts`.
- A lead is live (case 4) when its status is Semi Engaged, Engaged or
  Ready to Book, or the guest has a call on record, or an invoice.
- The people told about an urgent or an unanswered message hold the role
  `admin` or `accounting_admin` (`URGENT_ROLES`). The sixteen hours are
  `UNANSWERED_ALERT_MINUTES`.
- The reference is the first 8 and last 4 characters of the session id
  (`chatReference`). The id is time-ordered, so its first 8 characters are
  shared by every visit of the same minute, and the last 4 tell them
  apart. A reference that fits no visit, or more than one, is ignored and
  the number decides.

## Not built yet

- The website button that writes the reference into the prefilled text.
- The chat on the CRM's lead card.
- An agent starting a chat from the CRM, which needs an approved template
  and the guest's consent.
- The assistant writing first to a new lead. Not approved. Nothing above
  assumes the guest always writes first: a conversation id exists for any
  person and brand, and an outbound message is recorded the same way.
- The CRM screens for approving knowledge entries and trip cards, and for
  showing the conversation facts on the lead card. The calls exist.
- Scoring the conversation facts.
- A hint when the guest has an agent at another brand.
