# talk-to-claude-code

**Drive your Claude Code sessions by voice, hands-free, from any MCP client.**

Ask Grok — or Claude, or your own script — to give a task to a Claude Code session
running on your machine, hear what it is doing while it works, and get the answer read back. It
was built to work from a car: Grok's voice mode on CarPlay reaches custom MCP connectors, so the
whole loop runs without touching a keyboard.

It works by injecting messages into the target session's prompt queue as if they had been typed,
through the cross-session messaging inbox the CLI already uses to talk to its peers. Because the
prompt lands in the normal queue, a Remote Control client — your phone, or claude.ai/code — can
watch and drive the *same* session at the same time. There is no proxy, no patched binary, and
no interception of the Remote Control connection.

```
you (voice) ──> Grok ──> MCP ──> talk-to-claude-code ──> Claude Code session
                 ▲                                              │
                 └────── "Running Read… 4 steps so far" ─────────┘
```

The hard part is not the transport, it is keeping a remote model in the loop for the five to ten
minutes a real coding task takes. Most of the design exists for that: short polls that always
return a cursor, an elapsed counter so no two polls look alike, progress notifications, and
result text written to tell the client what to do next. See
[Driving a session](#driving-a-session).

> [!WARNING]
> **This lets whatever you connect it to run code on your machine.** It queues prompts into
> Claude Code sessions, and those sessions edit files and run shell commands. Anything that can
> reach this server — including a model that has been prompt-injected — inherits that reach.
> Do not expose it to the internet without a secret, and prefer narrowing it to one session with
> `CLAUDE_REMOTE_MCP_ALLOW`, or `CLAUDE_REMOTE_MCP_READONLY=1` when you only want observation.

> [!NOTE]
> Unofficial, and not affiliated with or endorsed by Anthropic. It talks to an **internal,
> undocumented** interface of the Claude Code CLI, reconstructed by inspection (see
> [Protocol notes](#protocol-notes)). It works against the versions listed under Requirements and
> may break on any update. `scripts/probe.mjs` is there to tell you quickly when it does.

## Why this channel

Claude Code has three separate remote surfaces. Only one of them is a good foundation:

| Channel | Transport | Redirectable? |
|---|---|---|
| Device bridge | `wss://bridge.claudeusercontent.com/devices/…` — JSON-RPC/MCP, exposes `device_bash` + `get_device_info` | Yes, via `CLAUDE_REMOTE_TOOLS_BRIDGE_URL` (the dial validator has an explicit loopback carve-out) |
| Remote Control | `POST {BASE_API_URL}/v1/sessions` + `wss://…/v2/ccr-sessions/…` | **No** — `getBridgeBaseUrlOverride()` / `getBridgeTokenOverride()` compile to `return undefined` in release builds |
| Cross-session inbox | Unix domain socket, NDJSON | n/a — it is local by construction |

Redirecting the device bridge only buys you `device_bash`, and routes your OAuth token through
a proxy. Redirecting Remote Control needs a binary patch or TLS interception, and breaks on
every CLI update.

The cross-session inbox is orthogonal to Remote Control: the phone talks to the session over the
bridge, this server talks to it over the socket, and both stay in sync because both end up in the
same transcript.

## Requirements

- Node 22+
- Claude Code **2.1.229 or newer** to *send* to a session. The cross-session inbox arrived in that
  version; older sessions register themselves but never bind a socket. Restarting one picks it up,
  and resuming keeps the conversation: `cd <cwd> && claude --resume <sessionId>`.

*Reading* has no such requirement — `read_transcript` works on any session, whatever its version,
because transcripts are files on disk.

## Install

```bash
npm install
npm run build
```

Register it with Claude Code:

```bash
claude mcp add talk-to-claude-code -- node /path/to/talk-to-claude-code/dist/index.js
```

Or in an MCP client config:

```json
{
  "mcpServers": {
    "talk-to-claude-code": {
      "command": "node",
      "args": ["/path/to/talk-to-claude-code/dist/index.js"]
    }
  }
}
```

## Connecting Grok (the voice path)

Grok is the client this was built around, because it is the one that closes the loop end to end:
its voice mode reaches custom MCP connectors, it ships on CarPlay, and it polls patiently instead
of giving up after one call.

Grok calls your server from its own infrastructure, so it needs a public HTTPS URL. Run HTTP
mode behind a tunnel of your choice — Tailscale Funnel gives a stable hostname without a
domain, which matters because a connector has to be reconfigured every time the URL changes:

```bash
bash scripts/serve-tailscale.sh       # READONLY=1 to expose observation only
bash scripts/serve-tailscale.sh --stop
```

That generates a secret on first run and reuses it afterwards, starts the server, puts it behind
Funnel and prints the connector settings. The hostname is stable, so the connector is configured
once and later restarts stay invisible to it — worth the setup, because reconfiguring a connector
after every restart gets old fast.

Funnel only accepts ports 443, 8443 and 10000; the script defaults to 8443 and leaves any
existing mapping on 443 alone. Override with `FUNNEL_PORT=` and `PORT=`.

Without Tailscale, `scripts/serve-public.sh` does the same through a Cloudflare quick tunnel. It
needs no account, but the URL changes on every restart:

```bash
bash scripts/serve-public.sh
```

Then add it in the app: `grok.com/connectors` → New Connector → **Custom**. Give it the URL with
the **secret in the path**, and pick no authentication:

```
https://<your-host>:8443/mcp/<token>
```

That matters. On the bare `/mcp` URL the client's first request arrives with no credentials, the
server answers `401`, and clients read that as "this server wants OAuth" — Grok then asks for a
client ID, authorize and token endpoints, none of which exist here. Putting the secret in the URL
means no request is ever unauthenticated, so the OAuth prompt never appears. A `token=` query
parameter works too.

Over the API you can instead send a proper `Authorization` header:

```jsonc
tools: [{
  "type": "mcp",
  "server_label": "talk-to-claude-code",
  "server_url": "https://<your-host>/mcp",
  "authorization": "<your token>",
  "allowed_tools": ["list_sessions", "read_transcript"]   // optional: narrow what Grok may do
}]
```

`allowed_tools` is a useful second lock: it restricts Grok to a subset regardless of what the
server exposes, and composes with `CLAUDE_REMOTE_MCP_ALLOW` on this side.

### Other clients

Any MCP client works — the server is not Grok-specific. Two things decide whether a given one is
usable for the voice case, and both are worth checking before you invest time:

1. **Does its voice mode reach custom MCP connectors?** Several assistants expose connectors in
   text chat but not in voice, which makes them useless in a car no matter how the server is set
   up. Test in voice early.
2. **Does it check again?** A single request cannot outlive the client's deadline, so after a
   `state=working` result the client has to make one more `get_reply` call, and again after
   that one. A client that stops after the first `state=working` will never see an answer to
   anything that takes more than a minute.

If your client fails the first test, the [`/voice` endpoints](#voice-endpoints-siri-shortcuts)
below sidestep MCP entirely.

## Before you expose it

This server queues prompts into local Claude Code sessions, and those sessions edit files and run
shell commands. Whatever you connect — and anything that successfully prompt-injects it —
inherits that reach.

A sensible posture for anything internet-facing:

```bash
CLAUDE_REMOTE_MCP_TOKEN="$(openssl rand -hex 24)" \
CLAUDE_REMOTE_MCP_ALLOW=my-scratch-session \
node dist/index.js --http
```

That pins it to one throwaway session. Use `CLAUDE_REMOTE_MCP_READONLY=1` when you only want the
client to observe, and prefer a tunnel that gives you a private hostname over one that publishes
a guessable URL.

## Transports

| Mode | Command | Use |
|---|---|---|
| stdio (default) | `node dist/index.js` | Claude Code, Claude Desktop, any local MCP client |
| Streamable HTTP | `node dist/index.js --http` | Grok and other hosted clients, behind a tunnel |

HTTP mode binds `127.0.0.1:8787/mcp` by default and refuses to start without
`CLAUDE_REMOTE_MCP_TOKEN` unless `CLAUDE_REMOTE_MCP_NO_AUTH=1` is set. Override with `--host`,
`--port`, `--path` or `CLAUDE_REMOTE_MCP_HOST` / `_PORT` / `_PATH`.

## Tools

| Tool | Purpose |
|---|---|
| `list_sessions` | Names the sessions you can drive, in one line. `detailed` adds cwd, status and ids |
| `session_status` | State of one session |
| `read_transcript` | Recent turns, including work done from a phone |
| `send_message` | Queue a prompt, return a cursor immediately |
| `get_reply` | One check: waits for the next step, question or finish since a cursor, then says what to do next |
| `ask` | Send and wait in one call, for short questions |
| `set_preferences` | Set periodic updates on/off, interval, and confirm-before-action |
| `set_delay` | Shortcut for the update interval alone (5–15s) |
| `rename_session` | Change a session's display name |
| `t3_thread_list` | Names your open T3 Code threads, in one project or all of them (settled ones are left out) |
| `t3_thread_start` | Starts a T3 Code thread in a project (a worktree start needs a spoken yes) |
| `t3_thread_send` | Sends a message to a T3 Code thread, named by its title |
| `t3_thread_show` | Waits for a T3 Code thread's answer, or gives its status and latest reply |
| `read_more` | The later parts of a result too large for one response |
| `t3_thread_settle` | Settles a T3 Code thread once its job is done, so it leaves the list (refuses a busy one) |
| `t3_thread_steer` | Puts a message into a T3 Code thread's running turn, without stopping it |
| `t3_thread_stop` | Stops a T3 Code thread's running turn, named by its title (leaves an idle one alone) |
| `read_file` | Reads one text file under the files root (`C:\git` by default), with line numbers |
| `list_files` | Lists a folder under the files root, optionally recursive and filtered by a glob |
| `search_files` | Searches text files under the files root for a regex or plain text, as `path:line:text` |
| `write_file` | Creates, overwrites or appends to one text file in the tracking folder, and nowhere else |
| `delete_file` | Deletes one file in the tracking folder; never a folder, never anything else |

Sessions are addressed by the name you gave them, the registry name, the session id (or a unique
prefix), or the pid. Results use the name you gave: the registry only carries one derived from the
working directory — `tachify-33` for a session you call `Tachyo` — which is no help when you are
naming a session out loud. The real title lives in the transcript and is read from there.

Results are written to be read aloud: short by default, with a `detailed` flag when the user
actually wants identifiers and paths. A voice client speaks the entire tool result, so a verbose
listing costs the user half a minute of talking to say nothing they can act on.

### Driving a session

A remote client cannot sit on one long blocking call — tunnels and tool-call
budgets cut it off, and the user sees nothing meanwhile. So work is followed in
short hops:

```
send_message  -> [session=my-session state=sent cursor="2026-08-13T07:55:29.595Z"]
get_reply     -> [session=my-session state=working  ... cursor="…31.919Z"]   # tool activity so far
get_reply     -> [session=my-session state=finished ... cursor="…35.729Z"]   # answer
```

Every result leads with a machine-readable state line, so the decision to check
again never depends on reading prose. `state=working` means make one more
`get_reply` call with the returned cursor, and nothing else in that turn;
`state=finished` means stop.

Each `get_reply` returns as soon as there is something new: a step, a question,
or the finish. A step comes back with one `SPEAK` line to say out loud. When the
wait (at most about 15s) passes with nothing new, the result has no `SPEAK` line
and the client says nothing. A voice client that moves a slow call to the
background is fine: the user can talk meanwhile, and the returning call gives
the client its next turn. Nothing tells the client to hold its turn open or to
ask the user whether to keep waiting.

`ask` and `send_message` deliver every message immediately as a new request,
whether or not an earlier one has been answered. The relay never holds back or
drops a send. So the guidance it gives the client is plain: after sending, only
call `get_reply` with the cursor to check for the answer, and never resend or
reword a question that has already been sent, because each copy runs as its own
request.

A third state matters more than it looks: `state=needs_answer`. A session that
ends its turn by asking the user something goes idle exactly like one that
finished the job, so without this it reads as done and the pending decision is
never surfaced — the user hears a report, answers out loud, and the answer goes
nowhere. On `needs_answer` the client must put the question to the user and send
their reply back with `send_message`. Detection is by wording, since nothing in
the transcript marks a question: `scripts/test-asks.mjs` pins the awkward cases,
including requests that end in a full stop rather than a question mark. Assistant turns
list the tools the session used, which is the progress signal during a long
task.

### When the session asks a question

A session can stop and put a form up — `AskUserQuestion` — and it then sits idle-looking while it
waits. Results carry the question and its options verbatim, so a relayed client can read them out
instead of reporting that nothing is happening.

The answer, though, has to be given **in the session itself** — the Claude app over Remote
Control, or the terminal. Two measurements say why:

- An ordinary message queues *behind* the form. On a session parked on a question, it had still
  not been seen 93s later, with the form untouched.
- A message sent with `interrupt: true` jumps the queue and dismisses the prompt — but the session
  records it as **declined**, not answered, and says so: a relayed claim is not the user's decision.

This is not a gap to close. Everything through the messaging inbox is stamped as a peer by the
receiving CLI, using the connecting process's kernel-verified credentials (`SO_PEERCRED`) — not a
field the sender controls. There is no inbox action to submit a form answer, and no way to make a
message count as the user. The only inputs that authenticate *as the user* are the session's own
terminal and Remote Control (the phone). Answering a question is therefore done there; the
connector cannot, by construction.

A session that belongs to a T3 Code thread is different: the connector sends to it through T3, and a
thread waiting on a question takes the next message as its answer. `send_message` or `ask` sends it
bare and says it went in as the answer. `interrupt` is refused for these sessions.

`plain_questions` (default on) is what makes questions answerable by voice at all. It asks the
session, via a fenced relay note, to never use `AskUserQuestion` and never hold a *pending*
question — instead to present the question and its options as plain-text **output**, the way it
would present a result, and end its turn. Because there is no pending prompt, the user's spoken
reply arrives as an ordinary instruction and the session acts on it — verified end to end: a
session laid out two options, the relayed "take the second one" was accepted and executed, with
no peer-refusal. It does not decide for the user, and it does not block. `interrupt` still drops
a question outright when the user would rather not engage with it.

### Pacing and confirmation

How a driven session keeps the user in the loop is set per conversation, ideally
by asking at the start (the server instructions prompt the client to onboard):

- **Periodic updates.** When on, a still-working `get_reply` tells the client to
  say its one line and make one more check, so the user hears each step without
  saying "check". When off, it reports once and stops until asked.
- **Interval.** The longest one check waits when nothing new happens:
  `set_delay` (seconds, 5-15) or `set_preferences(interval_seconds:)`. A ceiling:
  a check returns as soon as there is something new.
- **Confirm before acting** (`confirm_before_action`, or per-call `confirm`).
  When on, before a new request the session restates what it understood and lays
  out its plan as output — a result to hear, not a form — then ends its turn.
  The user's "go" or changes arrive as an ordinary instruction it then acts on.

`set_preferences({periodic_updates, interval_seconds, confirm_before_action})`
records all three; they stick for the conversation. The client is asked to
collect them up front with three short questions.

### Voice endpoints (Siri Shortcuts)

If your assistant cannot reach MCP connectors from its voice mode — several
cannot — this route skips MCP altogether. Siri runs hands-free in CarPlay
without any special entitlement, and a Shortcut can call a URL and speak the
reply. These endpoints exist for that: plain text in, plain text out, ready to
be read aloud.

```
GET|POST /voice/ask?session=<name>&message=<text>&wait=15
GET      /voice/reply?session=<name>&wait=15
```

Auth is the same shared secret, accepted as a `Bearer` header, any path segment,
or a `token=` query parameter — Shortcuts cannot set headers easily, so the
query form is usually simplest.

`/voice/reply` remembers where it left off per session, so a Shortcut just keeps
asking "what's new" without tracking a cursor:

```
Shortcut "Ask Claude"
  1. Dictate Text                    -> spoken prompt
  2. Get contents of  …/voice/ask?session=my-session&token=…&message=[Dictated Text]
  3. Speak Text                      -> the reply, or "Working on it. Running Read."
  4. Repeat 8 times:
       Get contents of …/voice/reply?session=my-session&token=…
       Speak Text
       If it contains "Still working" -> continue, else Stop
```

Run this behind Tailscale rather than a public tunnel if you can: the phone
joins the tailnet, the endpoint stays off the public internet, and it still
works on cellular.

### Live progress

`ask` and `get_reply` emit `notifications/progress` while they wait, one per
turn the session produces, each carrying a short spoken-style line (`Running
Read`, `Checking the config…`). A client that surfaces them — a voice client in
particular — narrates the work as it happens instead of going quiet.

Two constraints shape this:

- MCP clients abort a request after 60s (`DEFAULT_REQUEST_TIMEOUT_MSEC`), and
  `resetTimeoutOnProgress` defaults to **false**, so progress notifications do
  not extend that deadline unless the client opts in. Every call here therefore
  stays under about 17s (the Claude app voice mode fails tool calls past ~30s) and
  returns a cursor; progress complements short calls rather
  than replacing them.
- MCP has no way to push into a conversation between calls. Updates come from
  the client making one more `get_reply` after each result; each call returns
  when there is something new, so the client never needs to hold its turn open.

### Relay discipline

The server is a conduit between the user and another agent, so a client that
paraphrases in either direction corrupts the channel. The expectation is stated
in three places, deliberately:

1. the server `instructions` sent at initialize,
2. the description of the `message` parameter on `send_message` and `ask` —
   the highest-leverage spot, since it sits where the client writes the value,
3. a footer on every completed answer, where the client is about to decide how
   to report back.

These are instructions, not enforcement: a model can still ignore them. Client-side
settings (your client's own system prompt or custom instructions) are a stronger lever and
compose with these.

Two details worth knowing if you change this logic:

- **Finished** means idle across consecutive polls with no new output. It does
  *not* require output in the current call — a turn whose text was already
  consumed is equally finished, and requiring output made polling never
  terminate.
- A session stays `idle` for a moment after a prompt is queued, before it picks
  it up. A poll issued in that window would otherwise report "finished" before
  any work started, so a 12s startup grace applies while no output has appeared
  yet. An older cursor is past the window and settles immediately.

### T3 Code threads

The `t3_thread_*` tools drive [T3 Code](https://t3.codes) threads on the same machine, by name:
projects match by title or folder name, threads by title, and ids work too.

- `t3_thread_list` names the open top-level threads in one `project`, or across every project
  without one. Settled and deleted threads are left out.
- `t3_thread_start` starts a thread with the user's message and returns at once. With `worktree`
  set (a base branch, tag or commit), the first call starts nothing: it returns a one-time code
  and a question for the user. Only a second call with that code and identical arguments starts
  the thread, so a worktree start always takes a separate confirming call. This is a prompt-level
  step, not proof the user said yes: the model asks the question, but nothing stops it sending the
  code back on its own. Codes last five minutes and work once.
- `t3_thread_send` sends to a thread. A busy thread takes it as its next turn.
- `t3_thread_steer` puts the message into the turn a thread is running now, through T3's own
  `t3_thread_send` with `mode: "steer"`. The result says what happened to the message:

  | State | Meaning |
  |---|---|
  | `steered` | T3 said it steered the running turn |
  | `sent` | T3 took the message another way, named in `delivery` (`queued`, `started`, `restarted`, or `unknown`) |
  | `idle` | Not sent: the thread is finished, idle or settled |
  | `waiting` | Not sent: the thread is waiting on an answer, and a steer is never used as that answer |
  | `no_turn` | Not sent: the turn has not started, the thread waits on background work, or T3 refused the steer (for example, because the turn had just ended) |
  | `unconfirmed` | T3's reply was slow, lost or unclear, so the message may have arrived. Check with `t3_thread_show` before sending again |

  T3 cannot be told which turn to steer, so the message reaches whichever turn is running when it
  arrives.
- `t3_thread_send`, `t3_thread_steer` and `t3_thread_start` return a cursor. `t3_thread_show` with
  that cursor as `since` waits inside the call for the answer and returns every message of it, or
  `state=working` to check again. An answer nobody collected is added to the next send or check on
  that thread (remembered until the relay restarts).
- Replies are never cut. The SPEAK line carries whole opening sentences and says when there is more.
  A result too large for one response comes in parts, fetched with `read_more`.
- `t3_thread_settle` settles a thread once its job is done, so it leaves the list. The assistant is told to use it only
  after `t3_thread_show` shows the thread's job is done. It refuses a thread that is working,
  queued or waiting on an answer, and changes nothing then: first from the database, then from
  T3's live state, read just before settling. T3 also refuses a thread with a queued message or
  background work, and the result says so. This is T3's own settle, not archive: scheduled tasks are
  left as they are, and a message sent to the thread by its id reopens it.
- `t3_thread_stop` stops a thread's running turn through T3's `t3_thread_interrupt`. The assistant
  is told to use it only when the user asks to stop a thread. A thread whose last run has ended
  (from the database) or that T3 shows idle or settled is left alone: `state=idle`, nothing to
  stop. A cancelled last run is not taken as ended, because T3 cancels a queued run when it steers
  that message into a turn still going, so T3's live state decides. A thread that is working,
  queued, starting or waiting on an answer is interrupted (for a waiting one, the waiting turn is
  what stops, and the spoken line says it was waiting). T3's state is then read again for up to
  five seconds: `state=stopped` only once T3 shows no run going, otherwise `state=stopping` (the
  stop was sent but not yet confirmed).

Reads (names, lists, show) come from T3's state database, opened read-only, and answer in well
under a second. Writes (start, send) go through the T3 CLI, which talks to the running T3 server.
The CLI was measured at 13 to 32 seconds per call under load, so a write that is still running
at the call's ceiling is left to finish rather than cut off: the call returns `state=pending`,
and the outcome is logged as `t3_thread_start.late` or `t3_thread_send.late`. The message always
travels on the CLI's stdin, never on a command line. `CLAUDE_REMOTE_MCP_READONLY=1` refuses start,
send, steer, settle and stop.

Settling has no T3 CLI command, so it goes through T3's own MCP endpoint (`/mcp` on the running
server, the endpoint the CLI itself uses for `thread send`) and calls T3's `t3_thread_organize`
tool with `action: "settle"`. That endpoint needs an MCP client credential with full access,
because T3 refuses an approval-required one on a full-access thread. Each settle gets one:
`t3 auth session issue --ttl 2m` gives a two-minute owner session, which approves a full-access
client through T3's OAuth flow for MCP clients (`/oauth/mcp/*`). The credential is revoked as soon
as the settle finishes (T3 would otherwise keep it for 30 days). A revoke that fails twice is
always logged as `t3_thread_settle.revoke_failed`. It is also named in the result when the call
ends with a state (settled, already settled, archived, busy or waiting), but not when the settle was still
pending or the call failed with an error. A settle still running at the ceiling returns
`state=pending` and is logged as `t3_thread_settle.late`. These OAuth payloads are T3 internals
(checked against T3 0.1.15), so check settling after a T3 upgrade.

Stopping uses the same path and the same one-time credential, revoked when the stop finishes. A
revoke that fails twice is logged as `t3_thread_stop.revoke_failed` and named in the result.

Steering uses the same path too, because the CLI's `thread send` has no steer option. A steer still
running at the ceiling is left to finish: the call returns `state=unconfirmed`, and the outcome is
logged as `t3_thread_steer.late` with T3's `delivery`. The credential is revoked when the steer
finishes. A revoke that fails twice is logged as `t3_thread_steer.revoke_failed`, and named in the
result unless the steer was still running or the call failed with an error. The `delivery` values and
refusal codes are T3 internals (checked against T3 0.1.15), so check steering after a T3 upgrade.

| Variable | Default |
|---|---|
| `T3_CLI` | `~/.t3/bin/t3.cmd` on Windows, `~/.t3/bin/t3` elsewhere |
| `T3CODE_HOME` | `~/.t3` |
| `T3_STATE_DB` | `<T3CODE_HOME>/userdata/statev2.sqlite` |
| `T3_ORIGIN` | `origin` in `<T3CODE_HOME>/userdata/server-runtime.json`: the running T3 server |
| `T3_CLI_TIMEOUT_MS` | none: a lower cap on how long a call waits for the CLI, for tests |

### Project files

`read_file`, `list_files` and `search_files` let the client read project files directly, without
spending a session's turn on it. They are locked to one folder, the **files root**: `C:\git` by
default, or the folder named by `TTCC_FILES_ROOT`. Nothing else on the machine can be read, listed
or searched, and nothing is ever written, deleted or run. The tools are marked read-only
(`readOnlyHint`) and work in `CLAUDE_REMOTE_MCP_READONLY=1` mode too.

Paths are relative to the root, or absolute under it. One guard checks every path a tool opens,
including every folder and file met during a recursive list or search:

- UNC and device paths (`\\server\share`, `//server`, `\\?\`, `\\.\`) are refused before the
  disk is touched, as are other drives, absolute paths elsewhere, `../` escapes, drive-relative
  paths and alternate data streams.
- The path is resolved with the native realpath, which follows symlinks and junctions, and must
  then be the root or under it. A sibling such as `C:\git-other` does not count as under `C:\git`.
  A link inside the root that points outside is refused. If the root itself is a link, absolute
  paths under its configured name are read from the real folder it points to.
- A recursive list or search never follows a link: links are listed with a trailing `@` and
  skipped.
- A missing path, and a path behind a link that leads outside, get the same plain error, so it
  says nothing about what exists outside the root.
- The retired tracking files are refused, hidden from lists and skipped by searches (see
  [Retired tracking files](#retired-tracking-files)).

Limits: `read_file` reads at most the first 256 KB of a file (and says so) and does not show binary files;
`offset` and `limit` pick lines. `list_files` returns at most 500 entries. `search_files` returns at
most 200 matches and stops after 5,000 files, 32 MB or 10 seconds; it skips binary files and files
over 1 MB. It runs in a worker thread that is stopped after 12 seconds, so a regular expression
that backtracks without end cannot stall the server. Both skip `.git` and `node_modules` unless
`include_ignored` is set, and both say when they were cut short.

Everything under the root is readable by direct path, including `.env` files and `.git/config`:
the `.git` and `node_modules` skip only applies to walks. Keep secrets out of the files root, or
point `TTCC_FILES_ROOT` at a narrower folder.

| Variable | Default |
|---|---|
| `TTCC_FILES_ROOT` | `C:\git`: the only folder the file tools can read |

### Tracking folder

`write_file` and `delete_file` are the only tools that change files, and they are locked to one
folder, the **tracking folder**: `C:\git\AgenticBizGenerator\tracking` by default, or the folder named
by `TTCC_TRACKING_ROOT`. Its real path is resolved once at startup; if the folder does not exist
then, both tools answer that it is not available and the rest of the server runs as usual.

- `write_file` takes `path`, `content` and an optional `mode`: `overwrite` (the default) writes a
  temp file next to the target and renames it over the target, so the file is never half written;
  `append` adds to the end, creating the file if needed; `create_only` refuses when the file exists.
  Missing subfolders inside the tracking folder are created.
- `delete_file` deletes one regular file. It refuses folders and the tracking folder itself.
- Limits: at most 1 MB of UTF-8 per call, an append may not make a file larger than 10 MB, and
  content with a NUL character is refused (text only). Calls run one at a time.

One guard checks every path both tools touch:

- The lexical checks are the ones the read tools use: UNC and device paths (`\\server\share`,
  `//server`, `\\?\`, `\\.\`), other drives, absolute paths elsewhere (including other folders under
  the files root), `../` escapes, drive-relative paths and alternate data streams are refused
  before the disk is touched. A sibling such as `tracking-other` is not inside `tracking`.
- Nothing is written or deleted through a link. Every existing folder between the tracking folder
  and the target, and the target itself, is checked with `lstat`, and a symlink or junction is
  refused even when it points back inside. The native realpath of the deepest existing part must
  be that same path. Appending to a file with a second name (a hard link) is refused too.
- Missing folders are created one at a time and checked again after each; the folder is checked
  again right before the rename or delete.
- Refusals name only what was asked for and the tracking folder, never anything outside it.
- The retired tracking files cannot be written or deleted (see
  [Retired tracking files](#retired-tracking-files)).

Because the tracking folder is under the files root by default, `read_file`, `list_files` and
`search_files` can read what these tools write.

| Variable | Default |
|---|---|
| `TTCC_TRACKING_ROOT` | `C:\git\AgenticBizGenerator\tracking`: the only folder `write_file` and `delete_file` can change |

### Retired tracking files

AgenticBizGenerator moved thread state to T3, so these files in the tracking folder are retired:
`open-items.md`, `done.md`, `usage-log.md` and `t3-state.json` at its top, and the `briefs` folder
with everything under it. `tracking/status/` and every other file are not affected.

- `read_file`, `write_file` and `delete_file` refuse them, whether or not they exist, with a message
  that says to get thread state live with `t3_thread_list` and `t3_thread_show`, and that the
  waiting-on-Clinton items are the files in `tracking/status`.
- `list_files` hides them and says how many it hid; `search_files` skips them and says how many it
  skipped, so their contents are never returned. Both refuse a `path` that names one.
- The match is on the resolved path, the same one the guards use, so every spelling is caught:
  relative to the tracking folder or to the files root, absolute, either slash, any case,
  `..` detours, trailing dots and spaces, and 8.3 short names on Windows.
- A refused call is still logged in `calls.log`: the call line, then a `.error` line with
  `"retired": true` and `"errorType": "RetiredError"`.

The list is fixed in `src/retired.ts`.

## Logging

`calls.log` (or `CLAUDE_REMOTE_MCP_LOG`) gets one line per HTTP request and one per tool call,
result and error. Request lines hold the method, a fixed route template (`/healthz`,
`/mcp/:secret`, `/voice/ask`, `/:unknown`, ...), the status, the duration, an `aborted` flag
for a dropped stream, and the first 8 characters of the MCP session id. Every line passes
through one scrubber in `src/log.ts`: numbers and booleans stay, short status codes stay,
thread and session ids stay only when the whole value is an opaque id (a UUID or hex id, optionally prefixed `mcp:` or `mcp:launch:`) and cursors only as bare timestamps, and any other text (messages, titles, names,
paths, patterns, client details, error messages) is reduced to its length. Errors carry an
`errorType` instead of their message.

## Permissions

Reads are always allowed, including the file tools, which only ever read under the files root
(see [Project files](#project-files)). `write_file` and `delete_file` have no target session, so the
session lists below do not apply to them: they are open to any client that holds the connector's
token, they can only touch the tracking folder (see [Tracking folder](#tracking-folder)), and
`CLAUDE_REMOTE_MCP_READONLY=1` turns them off. Writes are conservative by default and configurable by environment:

| Variable | Effect |
|---|---|
| `CLAUDE_REMOTE_MCP_READONLY=1` | Disable every write tool |
| `CLAUDE_REMOTE_MCP_ALLOW=a,b` | Only these sessions accept writes |
| `CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE=path` | Also accept the sessions of the T3 Code threads listed in this file (one thread id per line, `#` comments), matched by id so a rename changes nothing. Read on every write; an unreadable file allows nothing. Does not apply to the `t3_thread_*` tools |
| `CLAUDE_REMOTE_MCP_DENY=c,d` | These sessions never accept writes |
| `CLAUDE_REMOTE_MCP_ALLOW_SELF=1` | Permit writing to the session hosting this server |

Writing to the host session is refused by default: the message would feed straight back into the
conversation that sent it.

The recipient may also gate an incoming message itself — a session in prompting mode holds peer
messages for the user's approval. That verdict comes back as a `peer_message_status` receipt
(`held` / `denied` / `expired` / `delivered`) and is surfaced in the tool result.

## Protocol notes

Reconstructed from the CLI binary (v2.1.229); this is an internal interface and may drift.

**Discovery** — `~/.claude/sessions/<pid>.json`:

```jsonc
{ "pid": 12345, "sessionId": "bf577127-1c0a-4a1e-9c2f-0d6b7e5a8f31", "cwd": "/home/you/project",
  "status": "idle", "peerProtocol": 1,
  "messagingSocketPath": "/run/user/1000/cc-socks/12345.sock",
  "bridgeSessionId": "session_01ABCDEF…" }
```

A record outlives its process after an abrupt kill, so liveness is confirmed by checking the pid
*and* matching `procStart` against `/proc/<pid>/stat` field 22.

**Auth** — the token lives at `~/.claude/sessions/<pid>.<sha256 of the canonical socket path>.key`
(mode 0600), containing `{"peerToken":"<32 hex>","procStart":"…"}`. On Linux auth is optional, but
sending it is what earns the `peer` role rather than being treated as an anonymous writer.

**Frames** — newline-delimited JSON, 1 MiB per line:

```jsonc
{"type":"auth","token":"<peerToken>"}
{"type":"user","message":{"role":"user","content":"hello"},"msg_id":"…","from":"uds:/path.sock"}
{"type":"control","action":"rename","name":"new-name"}
{"type":"control","action":"peer_message_status","status":"held","orig_msg_id":"…"}
```

**Receipts** — a recipient only replies to an address in the *same directory* as its own socket
that ends in `.sock`, so the receipt listener binds inside the shared `cc-socks` directory.

**Replies** — read from the session's transcript at
`~/.claude/projects/<cwd-slug>/<sessionId>.jsonl`.

## Development

```bash
node scripts/probe.mjs             # discovery + auth-key derivation, sends nothing
node scripts/e2e.mjs <session>     # drives a session over a real MCP stdio client
node scripts/e2e-http.mjs          # Streamable HTTP: auth rejection, bearer, secret path
node scripts/e2e-poll.mjs <session> [prompt]   # send_message, then get_reply checks
```

Note when spawning a test session from inside another Claude Code session: unset
`CLAUDE_CODE_CHILD_SESSION`, or the child is treated as nested, session persistence is disabled,
and it never registers or binds a socket.
