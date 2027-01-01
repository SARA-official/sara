# Your own SARA

This guide leads from an empty server to your first conversation with SARA, and through updates and backups. `scripts/foss/start` is the only command you need. It keeps the settings of your installation in `~/.local/state/sara-foss`, outside the code.

## What you need

- A Linux server with systemd, tested with Ubuntu 24.04 on x86-64. We recommend 12 GB of RAM or more, 4 cores and 40 GB of free disk space. The minimum is 8 GB together with 4 GiB of swap (see below). In an earlier test, SARA and her services used 3 to 3.5 GB of RAM when idle, with an almost empty database. The database needs more as your mail and files grow. SARA keeps running while an update builds the new version. Programs, images and one version take 11 GB, and each further version, your mail, your files and backups come on top.
- For access from other devices: a domain name that points to the server, and open ports 80 and 443. Nothing else has to be reachable from outside.
- A language model: an API key of a provider, or [your own model server](#your-own-model-server).

Install the programs. On Ubuntu:

```bash
sudo apt-get update && sudo apt-get install -y git curl openssl caddy poppler-utils imagemagick tesseract-ocr tesseract-ocr-deu tesseract-ocr-eng
sudo systemctl disable --now caddy             # SARA starts her own
curl -fsSL https://get.docker.com | sudo sh    # Docker with the Compose plugin
sudo usermod -aG docker "$USER"                # then sign out and in again
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt-get install -y nodejs
sudo npm install -g pnpm@10.28.2
```

Poppler reads PDFs. ImageMagick prepares images for Tesseract, which reads the text using the English and German language packs. For document photos, SARA also needs a model that can read images. Choose it under [Automations](#which-providers-the-functions-need).

Use a normal user, not `root`, who may use `sudo`.

In our test with 8 GiB of RAM and 4 GiB of swap, both webpack builds used the full 8 GiB including the file cache. Swap usage peaked at 0.28 GiB during the first build and 1.22 GiB during the update with SARA running. Both builds finished without running out of memory. The database was almost empty, so this is the lower end. If your server has less than 12 GB of RAM and no swap, these commands add 4 GiB on Ubuntu.

```bash
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## Install

```bash
git clone <address of this repository> sara && cd sara
pnpm install --frozen-lockfile

scripts/foss/start configure https://sara.example.com   # your address
scripts/foss/start fresh                                # creates the database, asks about the spam filter
scripts/foss/start build
scripts/foss/start up                                   # starts SARA, now and after every reboot
scripts/foss/start onboarding                           # opens the first conversation
```

`scripts/foss/start build` took 23 minutes 23 seconds on our 4-core test server. The same webpack build in a fresh folder took 22 minutes 49 seconds while SARA was running without user traffic. These times cover the build alone. Allow extra time for downloads, installation and database setup.

- `configure` without an address sets up SARA for `http://127.0.0.1:23110`, for a browser on the same machine. Over SSH you reach that with `ssh -L 23110:127.0.0.1:23110 <server>`.
- `configure` creates all passwords and keys and starts PostgreSQL, Supabase Auth, REST and Storage, and Redis in Docker. A second run changes nothing. To use your own Supabase services instead, see [Your own Supabase services](#your-own-supabase-services).
- `fresh` works only in a new, empty database. An interrupted run can be repeated.
- Caddy gets the certificate for your address by itself, which needs the DNS record and the open ports. The server itself must reach that address too, and `up` checks it. In a network without a public name, set `SARA_FOSS_TLS`, see [Change the address](#change-the-address-or-the-certificate).

`onboarding` takes up to two minutes. Then it names a file, for example `/tmp/sara-onboarding-abc123/welcome.html`. On a server without a desktop, copy it to your computer and open it there in the browser:

```bash
scp <server>:/tmp/sara-onboarding-abc123/welcome.html . 
```

The file works once and for 30 minutes. Delete both copies afterwards. If you lose it or the browser session, run `scripts/foss/start onboarding --recover`, see [First use and recovery](#first-use-and-recovery).

## Every day

| What | Command |
| --- | --- |
| Is she running? | `systemctl status 'sara-foss-*'` |
| What does she say? | `journalctl -u sara-foss-core -f`, also `-web`, `-worker`, `-gateway` |
| Stop, start again | `scripts/foss/start down`, `scripts/foss/start up` |
| Database and other services | `docker ps -a --filter label=com.docker.compose.project=sara-foss`, then `docker logs <container>` |

After a reboot everything starts by itself. In our test SARA answered again after 33 seconds.

## Update

```bash
scripts/foss/start update
```

It loads the new version into a folder beside this one and builds it there while SARA keeps running. Then it stops her, makes a backup, migrates the database and starts the new version. In our test SARA was away for two and a half minutes. With much data the backup takes longer.

If a step fails or you stop it with Ctrl+C, the old version comes back with the data from before the update. The backup and the old folder stay until you delete them. After the update, use the new folder that the command names.

If the server lost power during an update, run the same command again, in the new folder if there is one (not yet tried).

An installation that was set up before `configure` existed updates like this. Open a shell with the variables of the installation, then:

```bash
git clone <address of this repository> sara-new && cd sara-new
scripts/foss/start configure                    # stores the variables of this shell, creates nothing
scripts/foss/start update <old folder>          # asks you to stop core, web, worker and gateway at the right moment
```

## Backup and restore

```bash
scripts/foss/start backup                       # into ~/sara-backups/<date>, SARA keeps running
scripts/foss/start backup /mnt/disk/sara-1      # or into a new folder of your choice
```

A backup is one folder with the database, all files, and the settings with their keys. **Whoever has it can read everything**, so keep it as safe as the server, and keep a copy on another machine. Work that is waiting in the queue at that moment and the spam filter are not included.

For a backup every night, run `crontab -e` and add this line. `current` always points to the running version. Nothing deletes old backups:

```
15 3 * * * "$HOME/.local/state/sara-foss/current/scripts/foss/start" backup
```

To restore on a new server, install the programs from above, then:

```bash
git clone <address of this repository> sara && cd sara
pnpm install --frozen-lockfile
scripts/foss/start restore /path/to/the/backup  # instead of configure and fresh
scripts/foss/start build
scripts/foss/start up
```

Accounts, passwords, conversations, connections and the address are the same as before. Let the DNS record point to the new server. To put a backup back on the same server, use `restore --replace`. Everything newer than the backup is then gone.

## Change the address or the certificate

1. In `~/.local/state/sara-foss/install.env`, change the address in `PUBLIC_URL` and in `SUPABASE_JWT_ISSUER`.
2. Run `scripts/foss/start build` and `scripts/foss/start up`.

Everybody signs in again after that.

Without a public name, add one of these lines to `install.env` and run `up`:

| Line | Certificate |
| --- | --- |
| `SARA_FOSS_TLS=tls internal` | Caddy makes its own. Every device has to trust `~/.local/share/caddy/pki/authorities/local/root.crt`. |
| `SARA_FOSS_TLS=tls /path/cert.pem /path/key.pem` | Yours |

This server and every device have to trust the authority behind the certificate, and Node.js has to be version 22.19 or newer. Otherwise the password is accepted, but the sign-in page comes back. On the server, for `tls internal`, and then run `scripts/foss/start up` once more:

```bash
sudo cp ~/.local/share/caddy/pki/authorities/local/root.crt /usr/local/share/ca-certificates/sara.crt
sudo update-ca-certificates
```

## Mail server and invitations

SARA needs no mail server to run. Supabase Auth uses one for "Forgot password?" and to let invited people confirm their address. Add these lines to `~/.local/state/sara-foss/install.env`, then run `scripts/foss/start up`: `SARA_FOSS_SMTP_HOST`, `SARA_FOSS_SMTP_PORT` (587), `SARA_FOSS_SMTP_USER`, `SARA_FOSS_SMTP_PASSWORD`, `SARA_FOSS_SMTP_FROM`.

To let invited people create their account, add `SARA_FOSS_SIGNUP_CLOSED=false` as well, but only after your own account exists: the setup refuses to start with open registration. Core checks the invitation and email address before creating the account. In this mode the gateway blocks direct signup, OTP requests and magic links because all three can create accounts. Password sign-in, email confirmation and password reset remain available. The included Auth service has no external sign-in providers enabled.

When you create an invitation, copy the link and give it to the invited person yourself. SARA does not email the invitation. The confirmation email comes after the person follows the link and registers with the invited address.

## Connect Gmail or Outlook

Register your own OAuth application for each provider you use. For IMAP servers that accept a password or app password, you can connect the mailbox without an OAuth application.

1. As a workspace administrator, open **Settings → Integrations → Mail, calendar & chat → Credentials for Microsoft, Google and Telegram**.
2. Register a [Google web application](https://developers.google.com/identity/protocols/oauth2/web-server) or a [Microsoft Entra application](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) with a [Web redirect URI](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri). Use the address shown under **Redirect URI**, replacing `…` with your SARA host.
3. In SARA, enter the client ID, client secret and the exact same redirect URI. For Microsoft, enter the Azure tenant ID for a single-tenant app or leave it blank for `common`. Choose **Save credential**, then connect your account.

| Provider | Redirect URI example | Scopes SARA requests when you connect |
| --- | --- | --- |
| Google | `https://sara.example.com/api/integrations/google/callback` | `openid`, `email`, `profile`, `https://www.googleapis.com/auth/calendar`, `https://www.googleapis.com/auth/contacts.readonly`, `https://www.googleapis.com/auth/gmail.modify` (with offline access) |
| Microsoft 365 | `https://sara.example.com/api/integrations/microsoft/callback` | `offline_access`, `Calendars.ReadWrite`, `Calendars.ReadWrite.Shared`, `Contacts.ReadWrite`, `Contacts.ReadWrite.Shared`, `Mail.ReadWrite`, `Mail.Send`, `User.Read` |

## What SARA can do in your installation

Your SARA has the same functions switched on as the hosted one. The list is one file, [`switches.conf`](switches.conf), and Core and the worker read it when they start. To switch something off, add a line to `~/.local/state/sara-foss/install.env`, for example `CASE_RESEARCH_ENABLED=false`, and run `scripts/foss/start up`.

If a function needs something you have not connected, it reports that and the rest keeps working. Changes in connected services and outgoing mail always need your click.

| Switch | Value | What it does | What it needs |
| --- | --- | --- | --- |
| `AGENT_RUNTIME_DURABILITY_ENABLED` | true | Stores each answer safely and resumes interrupted work. | nothing |
| `AI_MODEL_GATEWAY_ENABLED` | true | Sends model calls through one place with budget and log. | nothing |
| `AI_TOOL_ADAPTERS_ENABLED` | true | Lets models use SARA's tools in their own format. | nothing |
| `AI_TOOL_ADAPTER_CANONICAL_AGENT_ENABLED` | true | The same for the chat. | nothing |
| `AI_ANTHROPIC_MESSAGES_ENABLED` | true | Allows models that use the Anthropic format. | a connected Anthropic key |
| `AI_OPENAI_RESPONSES_ENABLED` | true | Allows models that use the OpenAI Responses format. | a connected OpenAI key |
| `AI_ZAI_ADAPTER_ENABLED` | true | Allows models that use the Z.AI format. | a connected Z.AI key |
| `CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED` | true | Fits verified facts into the context of the chosen model. | nothing |
| `TOOL_BROKER_ENABLED` | true | Lets SARA find and use the tools of connected services. | nothing |
| `TOOL_BROKER_CONNECTOR_READS_ENABLED` | true | Lets her read in connected services. | a connection made by the user |
| `TOOL_BROKER_SESSIONS_ENABLED` | true | Keeps longer tool work together. | nothing |
| `CHAT_TOOL_INTENT_RESOLVER_ENABLED` | true | Picks fitting tools for a question. | nothing |
| `TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED` | true | Lets her prepare changes in connected services. Each one still needs the user's click. | a connection that allows changes |
| `WORKPLANNER_RESEARCH_ENABLED` | true | Splits larger research into steps. | nothing |
| `CASE_RESEARCH_ENABLED` | true | Researches a case across mails and files. | nothing |
| `EVIDENCE_DOSSIER_ENABLED` | true | Collects the evidence of a case. | nothing |
| `MEMORY_FIREWALL_ENABLED` | true | Protection: new knowledge is checked before it counts. | nothing |
| `HEARTBEAT_MEMORY_FIREWALL_ENABLED` | true | Runs that check in the background. | nothing |
| `SARA_BOARD_MEMBERSHIP_MODE` | membership | Boards show the entries that belong to them. | nothing |
| `SARA_BOARD_ENTITY_SCHEMA_MODE` | schema | Boards with their own fields. | BOARDS_CURSOR_SECRET, generated |
| `EMAIL_TRIAGE_ENABLED` | true | Sorts incoming mail. | a connected mailbox |
| `EMAIL_TRIAGE_AI_STEP_ENABLED` | true | Lets a model judge what the rules leave open. | a main model, one on your own machine is enough |
| `HEARTBEAT_OUTBOUND_DRAIN_ENABLED` | true | Sends the mails you have approved with a click, about a minute later and again after a failure. Nothing else is sent. | a connected mailbox that may send |
| `SARA_WORKER_ENABLED_QUEUES` | see the file | The kinds of work the worker takes. | nothing |
| `HEARTBEAT_ENABLED_LANES` | see the file | The work it looks for every minute. | nothing |
| `HEARTBEAT_ALLOW_ALL_TENANTS` | true | Does this work for every workspace of this installation. The separation of workspaces stays. | nothing |
| `HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS` | true | The same for prepared knowledge, notes from the chat included. | nothing |
| `SARA_ARTIFACT_RENDER_LANE_ENABLED` | true | Creates the files SARA writes, for example a PDF. | Chromium for Playwright, only for PDF |

Left out on purpose:

- `AI_PROVIDER_BUDGET_REQUIRED`: Would refuse every model without a known price, so every model on your own machine. The daily budget applies without it, as far as prices are known.
- `EMAIL_TRIAGE_RSPAMD_ENABLED`: Set by the installed spam filter itself (scripts/foss/start mail-filter).
- `CHAT_TOOL_INTENT_RESOLVER_SHADOW_ENABLED`: Only measures, answers do not change.
- `EMAIL_TRIAGE_TRACE_VERBOSE`: Only shows more detail to developers.
- `CAPABILITY_CHAT_EXECUTION_ENABLED`: No code reads it any more.
- `SARA_BACKGROUND_PROCESSING_CUTOFF_UTC`: A date of the hosted data.

SARA also takes notes from your chats from the first day. The worker prepares the notes in your database so SARA can find them by their words in a later chat. This works without an embedding key. New notes may still be waiting for the worker when you ask. To make them, she sends each exchange once more to the model of your chat.

There is no button for this yet. To switch off new chat notes for the workspace, use a workspace administrator's access token. This Bash example uses `jq` (on Ubuntu, install it with `sudo apt-get install jq`) to read the current revision and keep the other flags unchanged. Replace the host and workspace ID.

```bash
(
  url=https://sara.example.com/api/user/ai-runtime
  workspace=YOUR_WORKSPACE_ID
  read -rsp 'SARA access token: ' token || exit 1
  echo
  runtime() {
    printf 'Authorization: Bearer %s\n' "$token" |
      curl -fsS -H @- -H "X-Sara-Tenant-Id: $workspace" "$@" "$url"
  }
  body=$(runtime | jq -e '.data | {memory_pass: (.memory_pass + {enabled: false}), memory_pass_expected_revision: .memory_pass_revision}') &&
    runtime -X PATCH -H 'Content-Type: application/json' --data "$body"
)
```

If the server returns HTTP 409, the settings have changed. Read the current revision again before saving.

### Which providers the functions need

The model you connect in `/welcome` answers the chat. Notes from a chat use that chat’s model. They have no separate model setting. On Automations (`/automations`), you can choose separate models for mail triage and for generating knowledge about contacts.

Today checks for a new overview at the local date change and at 06:00 Vienna time, then after changes until 23:00 Vienna time or when you click **Prepare overview** (our test with 10 open tasks, 2 appointments today and 2 emails needing a reply used one DeepSeek call of 75,715 tokens for the overview, with separate hint refreshes using 656 to 688 tokens each).

Two functions need a provider of their own:

| Function | Provider | Without it |
| --- | --- | --- |
| Finding knowledge by meaning | OpenAI (embeddings) | SARA searches by words. If you add the key later, preparation for search by meaning also sends previously stored chat and mail text to OpenAI. |
| Quick judgments: which entries fit a question, and whether a hint on Today is worded correctly | Jev from TypeSafe AI | Found knowledge comes in the order of the search, and hints on Today keep their fixed wording. |

Add these keys under Settings, Integrations, AI & search. If the provider for a note is missing, the chat says that the note was not saved and why, and a notification names the provider.

### With a model on your own machine

A model you have released with [`authorize-provider local`](#your-own-model-server) does all the work with text: chat, mail, notes, summaries, documents. If it fails and there is no fallback model, the work stays undone and a notification says so.

**If no text may leave your house, set no fallback model at another provider.** Either choose none, or one that also runs on a server you have released with `authorize-provider local`. This applies to both fields under Settings, AI: the global fallback model and the one for background tasks.

If you do set a fallback model at another provider, SARA keeps working when your server has a problem, and sends the text of that step there, also mails, notes from your chats, AI actions in notes and scans. A notification names the provider that got the text; for an answer in the chat, the chat itself says it.

| Your model server | Fallback model |
| --- | --- |
| reports an error (HTTP 500 and above) | takes over |
| refuses access (HTTP 401, 402, 403) or reports a used-up quota (HTTP 429) | takes over |
| is switched off, cannot be reached, or its name can no longer be found | takes over |
| answers with nothing | takes over |
| drops the connection after it got the text, or refuses the request for another reason, such as a text that is too long | does not take over |
| the release has ended, or the address is no longer the released one | does not take over |

**Keys you add for other functions send text too,** for example an OpenAI key the text of chats and mails, for finding by meaning, or a Jev key your question with the entries it may fit. If nothing may leave, add no such key.

| The model or its server | What happens |
| --- | --- |
| cannot call tools | Not offered in `/welcome`. SARA needs this for the chat and for notes. |
| cannot read images | Scans and pictures are not read by the model. |
| has a small context | Long chats, mails and documents are refused. |
| cannot answer in JSON (`response_format: json_object`) | Summaries and knowledge from mail fail. |
| offers embeddings | SARA searches by words without embeddings. For search by meaning she uses OpenAI's `text-embedding-3-small`. |

If a step in the background fails for such a reason, a notification names the model, the work and the reason, and says whether another provider got the text. A server with a key that you release with `authorize-provider custom` handles the same text work and follows the same fallback rules. **It also receives mail and note text**, including notes from chats, when SARA uses it for those tasks.

Small models make more mistakes: expect mail in the wrong category, missed or wrong notes and weaker summaries, so check the results before you rely on them.

### Generated keys

On the first start, Core creates a few keys in `~/.local/state/sara-foss/keys` (or in `SARA_FOSS_STATE_DIR`). `scripts/foss/start backup` includes them. Without the key `ATOMIC_UNIT_FINGERPRINT_KEK_V1`, SARA can no longer match her stored notes.

## Spam filter

SARA uses Rspamd to recognise spam. `scripts/foss/start fresh` asks whether to install it, and Enter means yes. Without a terminal, `SARA_FOSS_MAIL_FILTER=yes` or `no` decides.

```bash
scripts/foss/start mail-filter          # install or start again
scripts/foss/start mail-filter status   # does it answer?
scripts/foss/start mail-filter stop     # stop it, it keeps what it has learned
```

Run `scripts/foss/start up` after installing or stopping it. Without the filter, SARA recognises spam only by a few words such as "lottery", and the worker says so each time it starts.

- The filter runs in two Docker containers of its own and can be reached only from this server, on port 11333. `SARA_FOSS_MAIL_FILTER_PORT` changes the port. The next port is its control page, the password is in `~/.local/state/sara-foss/mail-filter/controller.password`.
- **What leaves your server:** as in the hosted SARA, the filter asks public block lists (such as Spamhaus, SURBL and URIBL) about senders, links and servers in a mail, sends checksums of the text to rspamd.com and loads its lists from there. The mail text itself is not sent. Some lists refuse requests that arrive through a large public DNS service. A DNS resolver of your own avoids that.
- It starts without any training. Rspamd is free software under the Apache License 2.0, and Docker loads it directly from the Rspamd project.

## Your own model server

After `onboarding`, and before you choose the model in `/welcome`, allow SARA to reach the server:

```bash
scripts/foss/start authorize-provider local http://127.0.0.1:11434/v1 127.0.0.1 2027-06-30T00:00:00Z
```

These are the address of the model server, its IP address, and the day this permission ends. Repeat the command with a later day to extend it. For a server with a key and HTTPS, use `custom` instead of `local`. The permission holds for exactly this address: the command refuses to change the IP address or the kind of an existing one.

In `/welcome`, choose **Local (OpenAI-compatible)** for a server without a key or **Custom (OpenAI-compatible)** for a keyed HTTPS server. Enter the exact address you allowed, including `/v1` in the example. Choose **Check connection**. The server must list the installed models at `GET /models` under that address and answer at `POST /chat/completions`. Choose a text model that can call tools. Use **Adjust selection** to change models.

A list of model names is enough to start. SARA uses the model's declared capabilities and token limits. If tool support is unknown, **Confirm** sends the selected model one small request to call a test function with the digit 7. SARA checks the returned call without executing a tool. Plain text does not pass this check. SARA then asks the model for its greeting.

**Ollama.** The address above covers only the OpenAI API. SARA can also read Ollama’s model details if you have allowed its native API on the same server:

```bash
scripts/foss/start authorize-provider local http://127.0.0.1:11434/api 127.0.0.1 2027-06-30T00:00:00Z
```

Keep `/v1` in the browser. SARA reads [model capabilities and parameters](https://docs.ollama.com/api-reference/show-model-details) from `/api/show` and the [active context window](https://docs.ollama.com/api/ps) from `/api/ps`. A model can be trained for a much larger window than the one the server actually uses.

Fill in only the token counts the form asks for. **Active context window** is the number of tokens the server makes available to that model. On Ollama, load the model and check the CONTEXT column in `ollama ps`. **Maximum output** is the model’s response limit. Check [`num_ctx` and `num_predict`](https://docs.ollama.com/modelfile) in `ollama show --modelfile <model>`. If generation has no separate limit, use the active window as the upper bound. The input also takes space in that window.

**Plan for a faster machine for chat.** On a shared test server with four CPU cores for Ollama 0.40.26 and Qwen3 0.6B, we connected the model, saw the greeting after 134 seconds and saved and found a note. The greeting used 254 input tokens. The first full chat prompt used 9,787.

Neither the cold nor the warm run produced a visible chat answer. Three requests timed out after three minutes without stream data. Test a full conversation on your hardware before relying on it. We did not test a graphics card or other models.

## The first account and its password

In `/welcome` you create the first account with your name, email address and a password. The installation confirms the address itself and sends no mail, because a new SARA has no mailbox yet. You are signed in at once and go on with the next step. If the automatic sign-in fails, for example because a service is restarting, the sign-in page opens and says that your account is ready. Sign in there with the same password.

If an earlier version left you at "Check your email", update and restart Core. The first account can then sign in with its password.

"Forgot password?" on the sign-in page sends a mail, so it works only with [a mail server](#mail-server-and-invitations). The link in it works for one hour after the request, once, and only in the same browser in which it was requested. Without mail, or from another device, set a new password on the server:

```bash
scripts/foss/start reset-password <email>
```

Run it in a terminal (over SSH with `ssh -t`). It asks for the new password twice without showing it, so the password reaches neither the shell history nor the process list. It works for every existing account of this installation. All sessions of the account end with it. A browser that is still open gets no more data after 15 seconds at most, once the installation has the migration `own_sign_ins` (a new one has it, an older one see [Later updates](#later-updates)).

People you invite confirm their address as before.

## First use and recovery

- The onboarding command provisions the installation workspace and technical identity using the existing host authority. With a local desktop, it opens a private start file in the system browser. The file submits the single-use grant automatically and opens SARA’s name question at `/welcome`.
- On a server without a desktop, copy the file as described in [Install](#install). Keep the copy private until setup is open. The address of the installation leads to `/welcome` before the account exists and to `/today` afterwards.
- If model discovery fails after the connection is saved, repeat discovery from the model card. The saved connection and budget are reused.
- To resume an active session, open `/welcome` in the browser that started setup. A regular onboarding invocation keeps any current launch grant or session. For a lost file or lost session, run `scripts/foss/start onboarding --recover` on the installation host. It replaces the prior grant and session together and preserves your name, language, model, budget, greeting and account checkpoint. If a protected model or owner operation is running, let it finish and repeat the recovery command. After handoff and across upgrades or restarts, the onboarding command opens the regular sign-in.

## Your own Supabase services

Only for installations that do not use the services from `configure`. Everything below then replaces the first two commands of [Install](#install).

Use the same committed revision for Web, Core, the worker and the Schema V1 migration files. Start from a dedicated checkout with repository dependencies installed and a separate Supabase project, PostgreSQL database and Redis instance. The launcher reads its installation environment from the process. It rejects local dotenv files and the hosted SARA origins and listener ports.

### Prerequisites the commands check

- Linux with Docker. The database commands run `psql` and Flyway from pinned container images.
- Supabase PostgreSQL in a local container from exactly the image pinned in [`postgres-images.json`](../../database/compatibility/postgres-images.json), with port 5432 published on `127.0.0.1`. Start it with `init: true` (Compose) or `--init`. Otherwise an aborted command in this container can make PostgreSQL restart and cut off everybody. A managed Supabase project or another PostgreSQL version is refused.
- Supabase Auth, REST and Storage running against that database, reachable through one gateway at `SUPABASE_URL` (`/auth/v1`, `/rest/v1`, `/storage/v1`). Their first start creates tables that the schema needs.
- Redis, Caddy, Node.js and pnpm as listed in the main README.

### Prepare the database

Set `SARA_FOSS_PROFILE=regular` for every command of a self-hosted installation. The other profile, `disposable`, belongs to this repository's own tests.

Start the Supabase services once against the new database. Then stop the REST service while the schema is created: it reloads after every migration and can make an index migration time out. The same applies to later updates.

```bash
export SARA_DEPLOYMENT_MODE=foss SARA_FOSS_PROFILE=regular
export SARA_DB_V1_DATABASE_URL='postgresql://supabase_admin:<password>@127.0.0.1:<port>/postgres'
export SARA_DB_V1_EXPECT_DATABASE=postgres SARA_DB_V1_EXPECT_ROLE=supabase_admin SARA_DB_V1_EXPECT_SERVER_PORT=5432
scripts/foss/start fresh
```

It first asks about the [spam filter](#spam-filter).

`fresh` writes only into a new database that is still empty: no tables or functions in `public`, no accounts, no files, no other database on the server. It refuses everything else, and always the ports `54322` and `55322`. An interrupted run can be repeated as long as nobody has used the installation. If it stops with `SELF_HOSTED_DATABASE_NOT_EMPTY`, start again with a new, empty database volume.

It creates three login roles without a password. As `supabase_admin`, set passwords for the two runtime roles. Leave `sara_migration_executor` without a password for [automatic updates](#later-updates).

```sql
ALTER ROLE sara_app PASSWORD '<generated>';                 -- DATABASE_URL
ALTER ROLE sara_platform_admin PASSWORD '<generated>';      -- PLATFORM_ADMIN_DATABASE_URL
```

#### The platform login

Core, the worker and the onboarding command need `PLATFORM_ADMIN_DATABASE_URL`. This login sees the data of every workspace of the installation. Give it its own password, different from the one of `sara_app`. Keep it out of the environment of Web and the gateway, and never make the database port reachable from outside the server.

#### Later updates

`scripts/foss/start migrate` applies the migrations of a new version, and [`update`](#update) runs it for you. It needs the connection of `supabase_admin` from above and an unchanged git checkout. For the time of the run it gives the login `sara_migration_executor` a random password and puts four rules first in `pg_hba.conf`, so that this login works only for this database and only from this server. Both are removed at the end, also after a failure. If that did not work, the command says so, and `scripts/foss/start close-access` tries again.

To manage the migration login and its access by hand, set its password and set `SARA_DB_V1_MUTATION_AUTHORIZATION` to the text built by `expectedMigrateAuthorization` in `scripts/db-v1/lib.mjs`, and the other `SARA_DB_V1_EXPECT_*` variables it names. `migrate` then changes nothing about the access.

One migration (`own_sign_ins`) creates the functions that let SARA end sign-ins, and only the administrator of the database may do that. `migrate` and `update` do it themselves over the connection of `supabase_admin`. Only if you set `SARA_DB_V1_MUTATION_AUTHORIZATION` by hand and `migrate` stops with `OWN_SIGN_INS_ADMINISTRATOR_REQUIRED`, run the named file once as `supabase_admin` and repeat `migrate`. Until then signing out a device is not available, and an open browser can go on for up to one hour after a new password.

### Prepare the installation

The runtime variables, all in the process environment:

| Variable | Needed by |
| --- | --- |
| `SARA_DEPLOYMENT_MODE=foss` | every command |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | `build` |
| `DATABASE_URL` (role `sara_app`), `REDIS_URL` | `core`, `worker`, `onboarding` |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | `core`, `worker`, `onboarding`; `gateway` needs `SUPABASE_URL` |
| `SUPABASE_JWT_ISSUER`; for HS256 also `SUPABASE_JWT_SECRET` and `SARA_AUTH_LEGACY_HS256_ENABLED=true` | `core` |
| `GENERAL_ENCRYPTION_KEYRING_FILE`, `API_KEY_ENCRYPTION_KEYRING_FILE` | `core`, `worker`, `onboarding` |
| `PLATFORM_ADMIN_DATABASE_URL` (role `sara_platform_admin`) | `core`, `worker`, `onboarding` |

Each keyring is an absolute path to a JSON file with mode `0600`, owned by the user that runs SARA: `{"active":"v1","keys":{"v1":"<key>"}}`. The API key ring takes 64 hexadecimal characters (`openssl rand -hex 32`), the general ring a passphrase of at least 16 characters.

1. Provide the isolated runtime configuration in the operator environment. Set `SARA_DEPLOYMENT_MODE=foss`, `DATABASE_URL` for the restricted Core role, `REDIS_URL`, `SUPABASE_URL`, its anon and service role values, and the installation's Auth and encryption configuration. Web requires `NEXT_PUBLIC_SUPABASE_ANON_KEY` at build time. `PLATFORM_ADMIN_DATABASE_URL` must use a separate login role on the same private database as `DATABASE_URL`. Keep the migration connection out of the serving process configuration.
2. Run `scripts/foss/start fresh` as described above. It also applies all migrations, including the FOSS setup migration. Existing FOSS installations use `scripts/foss/start migrate` after an update. [Schema V1 database authority](../../database/schema-v1/README.md)
3. Use `scripts/foss/start build` for the exact revision. Set `PUBLIC_URL` explicitly when using a non-default origin. The local default is `http://127.0.0.1:33110`. Caddy forwards regular API requests to the private Core listener on port `33111`, Web requests to port `33112` and Auth requests to the isolated Supabase gateway. These ports are adjustable through `SARA_FOSS_WEB_PORT`, `SARA_FOSS_CORE_PORT` and `SARA_FOSS_WEB_UPSTREAM_PORT`. Configure the Auth site and allowed redirects for that public origin.
4. Run `scripts/foss/start core`, `scripts/foss/start web` and `scripts/foss/start gateway` as separate foreground services in the isolated environment. Run `scripts/foss/start worker` for the ordinary chat and imports. The worker uses the existing isolated worker profile on the installation's separate Redis.
5. Once the service commands are running, run `scripts/foss/start onboarding` in the operator shell. Use the same `PUBLIC_URL` as the serving processes. It must be an HTTPS origin or the loopback HTTP address for a browser on the same machine. With a loopback address the gateway listens on loopback only. The command takes up to two minutes.

Configure the installation's GoTrue service with `GOTRUE_DISABLE_SIGNUP=true` and anonymous sign-ins disabled. Publish Auth through the installation gateway. Keep the upstream Auth service private. The host command and owner flow check the actual Auth settings. The first account is created, confirmed and signed in through this Auth service. It needs no mail server and no `GOTRUE_MAILER_AUTOCONFIRM`, see [The first account](#the-first-account-and-its-password).

Set `SUPABASE_JWT_ISSUER` for Core to the exact issuer URL that the installation's Auth service puts in its access tokens. Core uses the signing keys at `SUPABASE_JWKS_URL` or `/auth/v1/.well-known/jwks.json` on `SUPABASE_URL`. If the installation still signs user access tokens with HS256, explicitly enable `SARA_AUTH_LEGACY_HS256_ENABLED=true` and supply the matching private `SUPABASE_JWT_SECRET` to Core. After handoff, check that the owner's signed-in browser can load `/api/onboarding/state` and resume the private conversation.

The invitation cipher uses `extensions.pgp_sym_encrypt(text, text)` and `extensions.pgp_sym_decrypt(bytea, text)`. `fresh` grants `sara_app` the access to that schema. Set `GENERAL_ENCRYPTION_KEYRING_FILE` and `API_KEY_ENCRYPTION_KEYRING_FILE` for Core and the host command. A fresh installation needs only the active version in each ring.

After the owner handoff, an operator who wants to enable invited registration can restore signup on the private GoTrue upstream. The gateway continues to deny direct public signup. The existing Core registration path validates the invitation before reaching the upstream.

## Known limitations

The most important ones are in the [main README](../../README.md#known-limitations). These are the others.

### Models on your own machine

- With a small model on your own machine, SARA did not finish the written overview on Today in my tests. I have not tried a larger local model yet.
- With one model on your own machine, background work can hold up the chat, because both wait for the same model.
- On a computer without a graphics card, a local model can need more than three minutes before an answer starts. SARA then ends the reply with an error. In my last test with a small model on four processor cores, most replies ended that way.

### Long chats and search

- Condensing long chats is new and has not run in daily use yet. SARA can then miss a detail from the early part. Only older files and tool results get shorter, your messages and SARA's answers do not. A very long chat of text alone does not get smaller: when it fills the whole window, the answer fails. With a local model, condensing can hold up the chat for up to two minutes.
- Until your mails are ready for search by meaning, SARA can miss a mail. A mail search for an exact word also finds its regular forms in English and German, such as “carton” for “cartons”. It misses irregular ones, such as “bought” for “buy”.
- A copied chat starts more slowly than a new one, and a long chat can start a few seconds later. A search in old chats sometimes finds only exact words and can then take more than ten seconds.

### Smaller gaps

- If a protected scratchpad entry prevents you from deleting a chat, you can archive the chat instead.
- The media library does not generate first-page thumbnails for PDFs. Reading text in photos requires an image model.
- If your model server is offline, a failed chat can leave only your question visible. Check the connection under Settings, Integrations, AI & search.
- Some older screens mix English and German. Timeline can show event codes. The board marks sections that lack project data.
- Some Activity, Runtime and settings panels can show permission notices or unavailable data, depending on your role.
- Not every test runs here. Some belong to files that stay in my private repository, others follow a part of the chat that is being rebuilt.
