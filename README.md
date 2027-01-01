<p align="center">
  <img src=".github/sara.webp" alt="SARA" width="160">
</p>

<h1 align="center">SARA</h1>

<p align="center">
  <strong>SARA remembers. SARA thinks ahead. You decide.</strong><br>
  An open-source AI assistant for productive work and everyday life, on your own server.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#see-sara-at-work">See SARA at work</a> ·
  <a href="#what-works-today">What works today</a> ·
  <a href="#under-the-hood">Under the hood</a> ·
  <a href="scripts/foss/README.md">Operations guide</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0b7a6f" alt="License: AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/status-early-b45309" alt="Status: early">
  <img src="https://img.shields.io/badge/interface-international%20%28i18n%29-57534e" alt="International interface, English and German included">
</p>

![Today on a desktop with the appointments of the day, and a chat with sources on a phone](.github/hero.webp)

Most assistants start from zero and wait for a prompt. SARA lives where your work is: your mail, calendar, contacts, tasks, notes and files sit in one workspace, and she knows her way around it. She prepares your day before you open it, answers with links to her sources, and sends no mail without your click.

She is part business partner, part help in daily life: she keeps an eye on the deadline your client moved, and on your wedding anniversary.

> [!NOTE]
> **Early state.** I use the hosted version of this code every day. Installing it yourself is new, so start with test data. SARA [does not carry out tasks or routines on her own yet](#known-limitations) in this version.

## See SARA at work

The pictures show a fictional design studio that is about to launch a lamp.

### Ask, and check the answer

SARA turns a meeting note into a checklist. Each `[1]` opens the note it came from, so you can check a point instead of trusting it.

![Chat: a three-point checklist, each point linked to the original meeting note](.github/chat.webp)

### Know what a mail wants before you read it

A supplier needs a decision. SARA has already read the mail and says what it is about. You decide what to answer.

![Inbox: SARA's summary stands above the supplier's message](.github/mail.webp)

### Keep the work in the same place

Tasks, boards and the calendar belong to the workspace SARA reads. Ask her about them without copying anything into a chat.

![Board with tasks in the columns To do, In progress and Review](.github/board.webp)

### Take it with you

Today tells you what is worth knowing: the photo shoot is at 14:00, and Noel asks you to bring the dimmer. In the chat, SARA answers from the mail and says which number is still missing.

On the phone, a floating bar holds what you need on the current page. Swipe it sideways for the other areas, pull it up for tools and history.

<p align="center">
  <img src=".github/today-mobile.webp" alt="Today on a phone: what is worth knowing, with the next step for each task" width="31%">
  <img src=".github/chat-mobile.webp" alt="Chat on a phone: SARA answers from a mail and asks for the missing number" width="31%">
  <img src=".github/calendar-mobile.webp" alt="Calendar on a phone with the floating bar" width="31%">
</p>

## Why SARA

| You want | What SARA does |
| --- | --- |
| **To stop repeating yourself** | She takes notes from your chats and uses them in later ones. |
| **To start the day prepared** | Today brings appointments, due tasks and mail that needs a reply into one overview. She prepares it in the background. |
| **Answers you can trust** | Answers link to the mail, note or file behind them. |
| **Less switching between apps** | Mail, calendar, contacts, companies, tasks, boards, notes and files share one workspace. |
| **To keep control** | Your server, your database, your choice of model. Outgoing mail and changes in connected services wait for your click. |

## What works today

| Area | In this version |
| --- | --- |
| **Chat** | Answers from your workspace with sources, across mail, notes, tasks, calendar and files |
| **Companion** | SARA beside the page you are on. Continue the conversation in Chat |
| **Memory** | Notes from chats, found again in later chats |
| **Today** | Daily overview, appointments and open tasks, prepared in the background |
| **Mail** | Inbox with summaries, sorting and an optional spam filter. Drafts you approve before they are sent |
| **Work** | Tasks, projects and boards with list, timeline and calendar views |
| **Contacts and companies** | The people and organizations you work with |
| **Notes and media** | Notes, documents and files that SARA can read |
| **Languages** | International by default: the interface uses i18n. English and German are included |
| **Members** | Invite people. Chats and mailboxes stay separate for each member, notes are shared |

### Connect what you already use

| Service | What you connect |
| --- | --- |
| Google | Gmail, Calendar, Contacts (read only) |
| Microsoft 365 | Outlook mail, Calendar, Contacts |
| Any mail provider with IMAP | Mailbox, with a password or app password |
| CalDAV | Calendar |
| HubSpot, Pipedrive | CRM data |

Google, Microsoft, HubSpot and Pipedrive need [an OAuth application of your own](scripts/foss/README.md#connect-gmail-or-outlook). IMAP is the quickest way to start.

## SARA, OpenClaw or Hermes Agent?

[OpenClaw](https://github.com/openclaw/openclaw) and [Hermes Agent](https://github.com/NousResearch/hermes-agent) are excellent open-source assistants with a different starting point. They come to you in the messengers and terminals you already use. SARA gives you the workspace itself.

| | SARA | OpenClaw | Hermes Agent |
| --- | --- | --- | --- |
| **Where you meet it** | A web app with mail, calendar, tasks and contacts | Messengers such as WhatsApp, Slack and Telegram, plus native apps | Terminal, desktop and mobile apps, messengers |
| **Best at** | Knowing your work and showing where an answer comes from | Reaching you on every channel and acting on your devices | Running jobs on a schedule and learning new skills |
| **Runs on** | A Linux server | macOS, Linux, Windows | macOS, Linux, Windows |

Choose one of the others if you want an agent that runs commands on your computer or automates jobs today. Choose SARA if you want your mail, people and projects in one place, with an assistant that already knows them.

<sub>Based on the public READMEs of both projects, December 2026. Corrections are welcome.</sub>

## Under the hood

<details>
<summary><strong>Atomic Units</strong> · one fact changes, the rest stays</summary>

<br>

SARA does not keep her knowledge as one long summary. She stores single statements, called **Atomic Units**. Each one points to its source and to the person or project it is about.

A client asks for a draft by Friday and names Alba as the reviewer. Two days later they write: "Let's move it to Monday."

| Statement | Before | After | Source |
| --- | --- | --- | --- |
| Who reviews the draft? | Alba | Alba | First mail |
| When is it due? | Friday | **Monday** | Second mail |

Only the deadline is replaced. Alba's role keeps its original source, and the old deadline stays traceable.

[Reading the evidence](apps/core/src/db/repositories/atomicUnitEvidencePeek.ts) · [Tracing a correction](apps/core/src/db/repositories/atomicUnitCorrectionEvidence.ts)

</details>

<details>
<summary><strong>Long chats</strong> · condensed, with the original one step away</summary>

<br>

When a chat fills 80 percent of the model's context window, SARA condenses its older files and tool results. You can change that share in the settings. She builds the condensed history so that its beginning stays the same from one request to the next, and the model provider can reuse it from its cache.

- What you and SARA said stays in order, and the latest steps stay complete.
- Older tool results shrink to one line each. SARA can open the original again when she needs it.
- The stored chat is not changed. Access rights are checked again when an original is reopened.

Condensing is new. In an unfinished offline test of an earlier build, SARA answered 6 of 9 questions about the condensed part correctly and 1 partly, and 2 were stopped after 20 rounds. The current build has not been measured yet. I will publish the next measurement together with its method.

[Building the condensed history](apps/core/src/ai-employees/canonical/runtime/compactProjection.ts) · [Writing the note](apps/core/src/ai-employees/canonical/runtime/compactNote.ts)

</details>

<details>
<summary><strong>Architecture</strong> · what runs on your server</summary>

<br>

```mermaid
flowchart LR
    B[Browser] --> C[Caddy]
    C --> W[Web app<br>Next.js]
    C --> A[Core<br>Fastify API]
    A --> P[(PostgreSQL<br>Supabase)]
    A --> R[(Redis)]
    R --> K[Worker<br>mail, notes, Today]
    K --> P
    A --> M[Your model provider<br>or local server]
    K --> M
    K --> S[Mail and calendar<br>services]
```

Core is the only backend. It checks workspace, member and access rights, and PostgreSQL enforces the separation of workspaces with row-level security. The worker does the background work.

</details>

## Your data and your model

Your data is stored in your own database. What SARA needs for an answer goes to the model provider you choose. [With a model on your own machine](scripts/foss/README.md#with-a-model-on-your-own-machine), chat, notes and mail text can stay in your house, as long as you set no fallback model and add no key at another provider.

| Function | What it needs |
| --- | --- |
| Chat, notes, summaries, mail sorting | One model that can call tools: a provider with an API key, or your own OpenAI-compatible server |
| Search by words | Nothing |
| Search by meaning | An OpenAI key for embeddings. Stored chat and mail text is then sent to OpenAI |
| Spam filter (optional) | Rspamd, included. It [asks public block lists](scripts/foss/README.md#spam-filter) about senders and links, not about the text |

SARA is free. You pay for your server and for the model you use.

## Install

You need a Linux server with systemd, 4 CPU cores, 40 GB of free disk space and 12 GB of memory. 8 GB is the minimum, [with swap space](scripts/foss/README.md#what-you-need). Install Git, Docker with Compose, Node.js 22, pnpm 10.28.2 and Caddy first. The guide has [the commands for Ubuntu](scripts/foss/README.md#what-you-need).

```bash
git clone https://github.com/SARA-official/sara.git && cd sara
pnpm install --frozen-lockfile

scripts/foss/start configure https://sara.example.com   # your address
scripts/foss/start fresh                                # creates the database, asks about the spam filter
scripts/foss/start build
scripts/foss/start up                                   # starts SARA, now and after every reboot
scripts/foss/start onboarding                           # opens the first conversation with SARA
```

Plan about 30 minutes on a server with 4 cores, longer if it is busy. Most of it is the build. PostgreSQL, Supabase and Redis come along in Docker, and the first account needs no mail server.

To try SARA on one machine without a domain, run `configure` without an address. She then runs at `http://127.0.0.1:23110`.

**Later:** [update](scripts/foss/README.md#update) · [backup and restore](scripts/foss/README.md#backup-and-restore) · [your own model server](scripts/foss/README.md#your-own-model-server) · [forgotten password](scripts/foss/README.md#the-first-account-and-its-password)

## Known limitations

**Not there yet**

- SARA and the other AI employees do not carry out tasks or routines on their own yet. If you assign a task to SARA or start it, she says so and the task stays with you. This comes with an update.
- There are no private notes. Every member of a workspace can read all notes, and SARA can use them in every member's chat.
- A mail server inside your own network cannot be connected.
- With a small model on your own machine, SARA did not finish the written overview on Today in our tests. We have not tried a larger local model yet.
- With one model on your own machine, background work can hold up the chat, because both wait for the same model.

**Good to know**

- Condensing long chats is new and has not run in daily use yet. SARA can then miss a detail from the early part. Only older files and tool results get shorter, your messages and SARA's answers do not. A very long chat of text alone does not get smaller: when it fills the whole window, the answer fails. With a local model, condensing can hold up the chat for up to two minutes.
- On a computer without a graphics card, a local model can need more than three minutes before an answer starts. SARA then ends the reply with an error. In our last test with a small model on four processor cores, most replies ended that way.
- Until your mails are ready for search by meaning, SARA can miss a mail. A mail search for an exact word also finds its regular forms in English and German, such as “carton” for “cartons”. It misses irregular ones, such as “bought” for “buy”.
- A copied chat starts more slowly than a new one, and a long chat can start a few seconds later. A search in old chats sometimes finds only exact words and can then take more than ten seconds.

<details>
<summary>Smaller gaps</summary>

<br>

- If a protected scratchpad entry prevents you from deleting a chat, you can archive the chat instead.
- The media library does not generate first-page thumbnails for PDFs. Reading text in photos requires an image model.
- If your model server is offline, a failed chat can leave only your question visible. Check the connection under Settings, Integrations, AI & search.
- Some older screens mix English and German. Timeline can show event codes. The board marks sections that lack project data.
- Some Activity, Runtime and settings panels can show permission notices or unavailable data, depending on your role.
- Not every test runs here. Some belong to files that stay in my private repository, others follow a part of the chat that is being rebuilt.

</details>

## What comes next

1. Tasks and routines that SARA carries out herself, also on self-hosted installations.
2. Your choice, for each kind of action, whether SARA asks first or acts on her own. That includes mail.
3. A new measurement of condensed chats, published with its method.

Is something missing that would make SARA useful for you? Open an issue and tell me about your day, not only about the feature.

## Repository layout

| Folder | Content |
| --- | --- |
| `apps/web` | Web app (Next.js) |
| `apps/core` | Server and background workers |
| `apps/plugin-gateway`, `apps/plugin-runner`, `plugins` | Plugins and the services that run them |
| `packages` | Shared contracts, types and clients |
| `database` | Schema and migrations (PostgreSQL) |
| `scripts/foss` | Commands for your own installation |

## Why I built SARA

I run my own business, and too much of it lived only in my head: who is waiting for an answer, what we agreed on, what is due next. I wanted a colleague who knows all that and keeps things going when I can't.

Stefan

## Contributing and security

Bug reports and small fixes are welcome. This repository is an export of my development repository, so I take accepted changes over there and they come back with the next update. [CONTRIBUTING.md](CONTRIBUTING.md) explains how.

Please report a vulnerability in private, as described in [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 Stefan Krajczar

SARA is licensed under the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only). You may use, modify and share it, also commercially. If you modify it and let other people use your version over a network, you have to offer them its source code. The packages and fonts SARA uses keep their own licenses.

The copyright holder named above created the pictures, avatars and logos in this repository. All people shown are AI-generated, no real person is depicted. As far as rights in them exist, they are under the same license.
