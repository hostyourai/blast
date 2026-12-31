<p align="center">
  <img src=".github/assets/blast-banner.png" alt="Blast: your coding agent, on open models in Europe" width="100%">
</p>

<p align="center">
  <a href="https://hostyourai.com/blast">Website</a> ·
  <a href="https://hostyourai.com/blast/docs">Docs</a> ·
  <a href="https://github.com/hostyourai/blast/releases">Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Blast runs your own coding agent on open models hosted in Europe.

```sh
curl -fsSL https://hostyourai.com/cli/blast/install.sh | sh
```

Then paste the line the installer ends with: it starts blast in the terminal
you have. In a new terminal, in your project, it is one word:

```sh
blast
```

<p align="center">
  <img src=".github/assets/blast-help.png" alt="blast --help in a terminal: the Blast logo, how to start and the agents it runs" width="720">
</p>

`blast` is a thin layer. It contains no agent of its own: it sets up the agent
you already use (see "Another agent") for
the HostYourAI router and starts it in the current folder. You keep your agent,
its commands and your habits; every request to a model goes to the HostYourAI
router in the EU. The first time, `blast` opens your browser to sign you in.

Seats, plans and prices are on https://hostyourai.com/blast.

A fair expectation: the open models on the router are good at everyday coding
work, and they are not the same as the largest closed models. What you get is
your own agent with its traffic in Europe, on a seat or per token.

The same program also answers to `hyai`, its earlier name. Settings, variables
and folders still carry that name (`~/.config/hyai`, `HYAI_API_KEY`), so both
commands share one setup.

## Get started

Five steps, from nothing to your coding agent on your seat. You need a Mac or a
Linux machine (on Windows: WSL) and the agent you want to use, installed by
you.

### 1. Get your seat

Buy Blast or Blast Pro on https://hostyourai.com/blast: press Get Blast. New
here? Choose Sign up under the sign-in form, confirm your address from the mail
we send and sign in again; the checkout then goes on with your plan, your
country (a VAT number is optional) and the payment. "You can start coding now"
means your seat is ready.

Or accept an invitation. When someone gives you a seat, you get a mail. Sign in
at HostYourAI with the address it was sent to (no account yet? create one with
that address and confirm it), open your Blast page at
https://hostyourai.com/app/blast and press Accept under Invitations. A seat
someone gave you costs you nothing.

### 2. Install blast

```sh
curl -fsSL https://hostyourai.com/cli/blast/install.sh | sh
```

The installer ends with one line to paste. In the terminal you installed
from, `blast` is not on the PATH yet, so that line brings it along and starts
blast: `export PATH="<your home>/.blast/bin:$PATH" && blast`. In a new
terminal it is just `blast`. The installer needs no root and brings its own
Node; "Install" below says what it does.

### 3. Run blast in your project

```sh
cd your-project
blast
```

blast starts the coding agent it finds first: Claude Code, Codex, OpenCode,
Pi, Hermes or T3 Code. With none installed, it offers to install OpenCode
(its official release, checked against its SHA-256, in `~/.hyai`) and goes
on when you say yes. With a no, or without a terminal, it says how to get
one yourself.

### 4. Sign in

The first time, blast opens your browser at HostYourAI. Sign in if asked,
check that the page shows the same code as your terminal, tick the box and
press Approve. The terminal notices within five seconds: blast stores a key
named `blast on <your machine>`, says who you are signed in as and opens your
agent on your seat's model. On a machine without a browser (over SSH, say),
open the address blast prints on another device.

### 5. Name your agent

To choose the agent, name it:

| Agent | Start it with |
|---|---|
| Claude Code | `blast run claude` |
| Codex | `blast run codex` |
| OpenCode | `blast run opencode` |
| Pi | `blast run pi` |
| Hermes Agent | `blast run hermes` |
| T3 Code | `blast run t3` |

Every agent runs on the same seat. `blast use` (or `blast config set agent
codex`) makes one the default for a plain `blast` and `blast -c`. You install
each agent yourself; when one is missing, `blast run` prints its install
command, and on a machine with none at all `blast` offers to install
OpenCode. "Agents in detail" below has what blast sets up in each.

Everything after the agent's name goes to the agent as typed, for example
`blast run claude --permission-mode plan`. "The agent's own options" below
has the rest.

## Your Blast tab

Your seat lives on your Blast page, https://hostyourai.com/app/blast:

- **Your plan**: Blast or Blast Pro, the model it runs today, the next payment
  and the command to start.
- **Last 7 days**: your tokens, requests, runs, time to first token and speed,
  with a bar per day for the last 14 days.
- **Requests**: one line per request, newest first, for the last 14 days. It
  shows the time, the harness (Claude Code, Codex and the others), the model,
  tokens in, out and cached, time to first token, speed, whether it worked and
  where it ran: your plan's cluster (Cluster 01, for one) or the shared
  network. Open a line for the full numbers, the harness version and the trace
  id. It shows what each request was, never what it said.
- **Your box**: the cluster your plan runs on (Cluster 01, for one), whether it
  is live and where it stands.
- **Who uses this seat**: invite one person, withdraw an invitation or take the
  seat back.
- **Give a week, get a week**: your invite link. A friend's first week is free and they pay nothing today;
  when their week starts, a paid seat of your own gets a week.
- **Or name your agent**: the command that starts each agent.
- **Invoices**, **Payment method** and **Cancel**, for your plan.

## Questions

### Fast lane and slow lane

Fast lane by default, slow lane only when it's busy. Blast Pro always gets the
fast lane.

There is no token count and no weekly limit. A seat has one limit: the number
of requests it sends a minute (blast shows you the number when a session
starts and in `blast whoami`). When a minute is full, the next request goes on
when the minute has room: your agent waits and tries again by itself, and
blast says so once in the session. Nothing else is counted. Apart from that,
requests only wait when the box your plan runs on is full: then the week's
heaviest users wait first, then the rest of Blast. Blast Pro never waits in
line.

### "Busy right now, you are in line."

The box is full and your request waits its turn. blast waits and tries again
by itself, so your agent sees no error, and the line shows at most once a
minute. You do not have to do anything.

### My agent says "prompt is too long"

The conversation no longer fits the model's window, which is 262K tokens on
Blast. The agent then compacts: it sums up the conversation so far and goes
on. In a very old session even that summary may not fit. Then quit the agent
and run `blast` again: the new session compacts on its own in time.

### Switching agents

Quit the one you are in and start another: `blast run codex`,
`blast run claude` and so on. Your seat is the same in every agent, and you can
run several side by side on one machine. `blast config set agent <agent>`
changes which one a plain `blast` starts.

### Signing out

`blast logout` removes the key from this machine. The key itself stays in your
account as `blast on <your machine>`: delete it on
https://hostyourai.com/app/api-keys when you no longer use that machine. The
next `blast` signs you in again.

### More machines

Install blast and sign in on each machine; each one gets its own key. A seat
runs on one machine at a time. Moving to another machine is fine once the
first is idle: close its sessions, or leave it for five minutes. With two
machines in use at once, blast warns you first, and a day later the second
machine is refused while the first goes on. Two people, or two machines at the
same time, need two seats.

### Use your seat in another app

Your seat runs through blast. blast starts your agent, names its session on
every request and waits in line for you when the box is busy; that is what
puts a request on your seat. So how you use the seat depends on the app:

- **An agent blast starts** (Claude Code, Codex, OpenCode, Pi, Hermes and the
  others under "Another agent"): `blast run <agent>`. One turn without a
  terminal works the same way: `blast run claude -p "fix the failing test"`,
  `blast run codex exec "fix the failing test"` or `blast code run "explain
  this repo"`.
- **T3 Code**, which starts the agent for you: `blast run t3`. The HostYourAI
  Blast provider it adds to the app runs OpenCode on your seat. For Claude
  Code or Codex on your seat in T3 Code, answer no when `blast run t3` asks to
  add the provider (or run `blast run t3 serve`) and use the environment blast
  opens. "T3 Code" below has the details.
- **Any other app that takes an address and a key** (a chat app, a bot, a
  script of your own): give it `https://hostyourai.com/api/v1` (an Anthropic
  compatible app: `https://hostyourai.com/api`) and a key from
  https://hostyourai.com/app/api-keys. That works in every such app and on
  every model of the router. It is paid per token from your credits, not by
  your seat: the app names no session. Without credits the answer is
  "Insufficient credits".

A seat key (Advanced on your Blast page) is a key for one seat. Sign blast in
with it, `blast login --key`. Pasted into another app it is refused with
`blast_session_required`, for the same reason.

**On a server.** Install blast there and sign in: `blast login` prints an
address to open on another device, and `blast login --key` or `HYAI_API_KEY`
take a key. Then start your agent with `blast run <agent>`, as on your own
machine. A seat runs on one machine at a time, so a server that works while
you do needs a seat of its own: Add seats on your Blast page.

### Cancelling

Press Cancel at your plan on your Blast page. Your seat keeps working until the
end of the period you paid, then it stops and nothing more is charged. On a
seat someone gave you, Leave seat hands it back to them.

### Invoices

Your invoices are under Invoices on your Blast page, which opens Settings,
Billing (https://hostyourai.com/app/settings?tab=billing). Your card and
invoice address are under Payment method.

### Giving a seat to a colleague

At the seat on your Blast page, choose Invite someone and type their address.
They get a mail with the same five steps, accept in their own account and code
with their own key; the seat costs them nothing. Until they accept, the seat
stays yours. Buying for a team? Add seats first, then invite one person per
seat.

### Something else does not work

Run `blast doctor`: one line per check, with the fix. From blast 0.34.0 on,
`blast fix <agent>` checks one agent and repairs it with you.
Questions: info@hostyourai.com, or reply to the mail you got from us.

## Install

```sh
curl -fsSL https://hostyourai.com/cli/blast/install.sh | sh
```

Nothing runs as root and it never uses sudo. What it does, in order:

1. **Node.** It downloads its own Node from nodejs.org, checks it against the
   SHA-256 written in the script, and puts it in `~/.blast/runtime`. Your own
   Node, if you have one, is left alone.
2. **blast.** It downloads the blast package from the same place as the
   script, checks it against the `.sha256` published next to it, and installs
   it with that Node into `~/.blast/lib`. A failed install leaves the one from
   before in place.
3. **The launcher.** `~/.blast/bin/blast` runs blast on its own Node, whatever
   else is on your PATH.
4. **PATH.** It adds one line for `~/.blast/bin` to the startup file of your
   shell (`~/.zshrc`, `~/.bashrc`, `~/.bash_profile`, `~/.profile` or fish's
   `conf.d/blast.fish`), once. A new terminal has blast from then on; for
   the one you installed from, paste the installer's last line.

Running it again repairs an install and brings it to the version in the
script, and to the Node it pins: an older Node of its own is replaced and
removed. Read the script first if you like: it is short.

| Setting | What it does |
|---|---|
| `BLAST_NO_MODIFY_PATH=1` | no line in your shell's startup file; the installer prints it |
| `BLAST_NODE_MIRROR` | a mirror of `https://nodejs.org/dist`, for a network that blocks nodejs.org |
| `BLAST_HOME` | another folder than `~/.blast` |

Through a mirror the SHA-256 in the script still decides what is accepted.

The installer does not install an agent. `blast run <agent>` prints the
install command of an agent that is missing, and stops.

By hand, on a machine with Node 20 or newer, it is one line, which works on
every npm from 10 to 12:

```sh
npm install -g --allow-remote=root https://hostyourai.com/cli/hyai-code-latest.tgz
```

`--allow-remote=root` is what npm 12 needs to install from a web address (its
`allow-remote` setting defaults to `none`); it allows only the one address on
the command line. Your npm settings are never changed. An npm from before the
setting ignores the flag (npm 10 silently, npm 11.0 to 11.15 with a warning
about an unknown option).

### Download

- **The installer**, the one line above:
  `curl -fsSL https://hostyourai.com/cli/blast/install.sh | sh`.
- **The package as a file**:
  https://hostyourai.com/cli/blast/blast-latest.tgz is always the newest
  release, with its checksum next to it at
  https://hostyourai.com/cli/blast/blast-latest.tgz.sha256. Check it and
  install it with your own Node 20 or newer:

  ```sh
  curl -fsSLO https://hostyourai.com/cli/blast/blast-latest.tgz
  curl -fsSLO https://hostyourai.com/cli/blast/blast-latest.tgz.sha256
  shasum -a 256 -c blast-latest.tgz.sha256
  npm install -g ./blast-latest.tgz
  ```

- **The source** is on GitHub at https://github.com/hostyourai/blast, under
  the MIT licence. Every release, with its notes:
  https://github.com/hostyourai/blast/releases/latest.

### When the installer cannot finish

- **Run as root or with sudo**: the installer refuses. blast installs into
  your own home folder; a blast installed as root cannot update itself.
- **nodejs.org is blocked on your network**: the download fails and the
  installer says which address. Point it at a mirror your company allows
  (`BLAST_NODE_MIRROR`).
- **Another system**: the installer runs on macOS (Apple silicon or Intel) and
  Linux (x64 or arm64). Elsewhere, install by hand with npm.
- **`blast` is not found afterwards**: open a new terminal, or paste the
  line the installer ended with (`export PATH=... && blast`).

### Windows

On Windows, blast runs under WSL: the install there is the Linux install
above, and everything in this document works as it does on Linux. The
installer is a shell script, so PowerShell and cmd have no one-line install.

## Login

Create a key at https://hostyourai.com/app/api-keys, then:

```sh
blast login
```

The input stays hidden. The key is checked against the router (a read of the
model list, nothing else) and only stored when the router accepts it. `blast
login` defaults to hostyourai.com unless IT manages the address.
`--router` and `HYAI_BASE_URL` choose another address.

On a terminal you sign in in the browser: `blast login` opens the router's
approval page with a short code, you check the code, sign in if asked (on a
router of your own: choose the team) and approve, and blast stores the key the
router makes for you. An older router without browser sign-in asks you to
paste a key. `blast login --key`, a pipe or CI always paste a key.

Each router and team you sign in to is kept. `blast whoami` lists them and
`blast login --use <number or name>` switches to another one, for hyai and
blast alike. Which seat or sign-in blast itself starts on is `blast use` (see
"Choose how blast starts").

`blast logout` removes the active key; your other sign-ins stay. On your own
endpoint (see "Your own endpoint") it signs out of the endpoint first: its key
is removed and sessions start at your router sign-in again.

### Device management for IT

`hyai.json` covers `hyai` and `blast`. The ChatGPT, Codex and Claude desktop apps have their own managed files.

Install the agent and place one UTF-8 JSON file on each machine. Never
include a key or other credentials.

| System | File |
|---|---|
| macOS | `/Library/Application Support/HostYourAI/hyai.json` |
| Linux or WSL | `/etc/hyai/hyai.json` |
| Native Windows | `%ProgramData%\HostYourAI\hyai.json` |

On Unix, root must own the folder and file. Give everyone else read access
only. On Windows, reserve ownership and writes for Administrators or SYSTEM.
The folder and file must be writable by administrators only, ACLs included.
Use regular files and folders without links. For the router, use the root
address or a path of `/v1`, `/api/v1` or `/ui`.

Run this Jamf script as root after replacing the address and team.

```sh
#!/bin/sh
set -eu
dir='/Library/Application Support/HostYourAI'
test ! -L "$dir"
install -d -o root -g wheel -m 755 "$dir"
file=$(mktemp "$dir/.hyai.XXXXXX")
cat > "$file" <<'JSON'
{"base_url":"https://work.example/v1","team":"Engineering","agent":"opencode","locked":["base_url","team"]}
JSON
chmod 644 "$file"
mv -f "$file" "$dir/hyai.json"
```

Use a team ID or an exact name. Locks override personal settings, flags
and the shell. Here the agent is a default. Add `"agent"` to `locked` to
require it.

Locks prevent accidental changes and overrides through CLI commands, but
people can still edit their own files or PATH. The router decides what a
key may do, even when someone starts the agent directly.

Check the source in `hyai config` and permissions in `hyai doctor`.
Run `hyai login`, sign in with SSO and approve the code. A matching membership
skips the team picker on updated routers. Older routers still ask.
Confirm the team with `hyai whoami`, then start with `hyai code` or `hyai run`.

## How a seat session works

A Blast seat belongs to your HostYourAI account and covers coding sessions on
the seat's model. Your ordinary HostYourAI key runs it: you need no separate
seat key. Seats and their prices are on https://hostyourai.com/blast.

With a seat, a session you start with `blast` or `blast run <agent>`:

- runs on your seat in every agent and gives the seat back when it ends;
- starts on the seat's model;
- lists the seat's model only, because that is what the seat covers. A
  machine of your own and a model you set yourself stay on the list.

Every model of the router, paid per token from your credits with the same key:

```sh
blast run claude --pay-as-you-go
```

`blast whoami` shows your seats and what is left of their allowance, as the
router gives it. A session prints at its start which models run on a seat and
that every other model is pay as you go.

On a seat:

- Every request runs on the seat's model. The agent talks to a relay on
  `127.0.0.1` that blast starts for the session: the relay holds your
  HostYourAI key (the agent only gets a token for this session) and sends a
  request on to HostYourAI only when it asks for the seat's model. A request
  for another model, from a setting, a project's config or a subagent, gets
  one line that says so instead. The relay sends on the model APIs, the model
  list and telemetry, nothing else, and your key reaches no agent under any
  name. OpenCode keeps a project's `opencode.json` for everything but the
  provider and the models, which blast pins on a seat. Pi stays on the seat's
  model: a session it continues (`--continue`) or a pick in `/model` on
  another provider moves back to the seat, and a request that would still go
  elsewhere is stopped. omp runs in a setup of blast's own on a seat (see
  [omp](#omp)).
- Every request names the session and this install (a random id in the config
  folder, `x-blast-machine`), also with telemetry off: one seat runs on one
  machine. A seat in use on another machine gets one line at the start; when
  HostYourAI refuses this machine, or the seat ends during a session, the
  session stops with one line and never goes on pay as you go. When the seat
  keeps answering that it already runs another agent, the session stops with
  HostYourAI's message instead of trying again and again.
- When a box is busy you read "Busy right now, you are in line." at the start
  and, at most once a minute, while you work. The relay waits as the router
  asks and tries again, so the agent sees no error.
- Every request carries a W3C `traceparent`: the agent's own, or a new one.
- The seat's model requests go through the Blast router
  (`blast.route.hostyourai.com`) when HostYourAI names it for your sign-in:
  the relay sends them there with your own key, and the router sends each one
  on to HostYourAI, which checks the key and the seat as before. The router
  keeps one line per request (the start of your key, the model, tokens, time,
  status), never the text of a request or an answer. Before the agent starts,
  blast sends one free test request through it, which shows that the router
  is open and reaches HostYourAI; when that does not come back right, the
  session runs directly at HostYourAI and you read one line. One request of
  your agent reaches HostYourAI once: during the session it goes there
  directly after the router only when the router did not send it on (no
  connection, or a refusal at the router's own door). Any other failure comes
  back to your agent as the error it is, the router is left alone for a
  minute or more, and the session goes on directly at HostYourAI meanwhile.
  Only an answer to a model request brings the router back, and an answer
  counts when it has arrived, not when it starts: one that breaks off, or
  that stops coming for a minute or longer until your agent leaves it or you
  stop it, is the router failing, like a wait of a minute or longer that
  ended without an answer. The second of those keeps the session directly at HostYourAI until
  it ends, unless the first is forgotten: a streamed answer arrived whole
  after it and it is a quarter of an hour or longer ago. A turn you stop
  yourself while its answer still comes is nothing to report.
  The model list, telemetry, the seat lookup and the end of the session
  always go to HostYourAI directly. If your network allows hosts by name,
  allow both `hostyourai.com` and `blast.route.hostyourai.com`. Your key is
  sent only to the Blast router of the place you signed in on, never to
  another address. With
  `BLAST_INFERENCE_ENDPOINT=https://blast.route.hostyourai.com/v1` in your
  shell a seat session goes through the router before HostYourAI names it.
  The variable is read from the environment blast was started with, never
  from a file, only for a sign-in at hostyourai.com, and your agent does not
  inherit it; the start says when it is used. A variable with another
  address is left aside with one line: once HostYourAI names the router, its
  own answer decides.
- When Blast moves your plan to another model, the start says so once, with a
  link to what changed.
- The session never runs pay as you go by accident. It does not start when the
  seat cannot be looked up (no network, the router busy, an answer it does not
  know), when the seat names no model or its model is not on your model list
  right now, when your saved `model` or `small_model` is not the seat's, when
  you name another model to the agent (`--model`, Codex's `-c model=`), or
  when an argument sends the agent to another provider (Codex's `--oss` or
  `-c model_provider=`, `--provider` for OpenCode, Pi and omp, omp's `--smol`,
  `--slow`, `--plan`, `--config`, `--profile`, `-e` and `--hook`, OpenCode's
  `--server` or `--attach`, Codex launch arguments in T3 Code). A machine of
  your own is no part of a seat session. Pi inside T3 Code is off on a seat.
  Paying per token instead is a choice you make for one session:
  `blast --pay-as-you-go`. The stored `pay_as_you_go_fallback` does not count
  here: it is for an account without a seat.

### Your own Claude login and your seat

A seat session runs on the seat only, also when Claude Code is signed in on
this machine. To add your own Claude login (a subscription or an Anthropic
key) next to your seat, start with `BLAST_OWN_LOGIN=1`:

```sh
BLAST_OWN_LOGIN=1 blast run claude
```

Claude Code then starts on your own Claude account with your seat's models
added to `/model`. A Claude model runs on your
Claude account, a seat model on your seat. When your Claude usage limit is
reached, the session goes on on your seat's fast lane until the limit resets,
and the status line says which lane you are on.

A relay on `127.0.0.1` sends each request to one of the two: your Claude login
never goes to HostYourAI, and your HostYourAI key never goes to Anthropic. It
only takes connections from your own user that carry the session's relay
header. Without `BLAST_OWN_LOGIN=1` the session is on the seat only.

### Choose what blast starts: `blast use`

`blast use` is the one place for what a plain `blast` starts: where (which
seat, sign-in or router), which agent and which model. On a terminal it asks
those three, each only when there is more than one answer, Enter keeping what
is there, and ends with one line:

```
blast starts Codex CLI on your Blast Pro seat at HostYourAI (Kimi K3.1 Pro). Change: blast use
```

The agent question lists the agents installed on this machine. When those are
only Claude Code and Codex, the list has one more row: "OpenCode, an open agent
for any model: blast installs it now". Choose that row and blast installs
OpenCode's official release, checked against its SHA-256, in `~/.hyai`, and
starts OpenCode from then on. Enter keeps the agent you have, and nothing is
installed. On a Blast seat
the plan decides the model, so there is no model question; on pay as you go, a
team router or your own endpoint the first answer is "Best available (blast
picks)", then at most five models your key can use right now, then Autopilot
where the router offers it. The answers go into the `agent` and `model`
settings, so `blast config` shows them too.

With several seats, sign-ins or routers on one machine, the list says every
way blast can start there, one line each, and a number picks one, also without
the questions:

```
$ blast use
How blast starts on this machine (* = where it starts now; hyai keeps its own sign-in):
* 1. Your Blast Pro seat (Kimi K3.1 Pro) at HostYourAI
  2. Your Blast seat (DeepSeek V4.1 Flash) at HostYourAI
  3. Your team's router at acme.route.hostyourai.com (team acme)
  4. Your own endpoint at http://localhost:11434/v1
Choose with: blast use <number>
$ blast use 2
```

The list holds your seats on your HostYourAI sign-in (your own and the ones a
colleague gave you), one line per plan with the model it runs today and, with
several seats on one plan, how many are free. A seat you handed out to someone
is theirs and is no line of its own: one quiet line counts them. Then pay as
you go there,
every team router you signed in to with `blast login -r <url>`, and your own
endpoint. The choice is kept for blast on this machine: `hyai` keeps its own
sign-in, and `hyai login --use` never changes what blast starts on. Every start
says in one line what runs and where to change it:

```
Claude Code on your Blast seat (DeepSeek V4.1 Flash) at HostYourAI, your choice · change with blast use
```

`blast whoami` shows the same on its `start` line. A choice that is no longer
there (the seat ended, you signed out of that router) is dropped once, with a
line that says so, and blast starts as if nothing was chosen.

**The first sign-in.** The first time this machine signs in, with `blast login`,
`blast setup` or a plain `blast` without a key, blast asks the questions of
`blast use` once, then goes on. It never asks without a terminal (a script,
CI), when `blast run <agent>` names the agent for that run, or for what your
organisation's settings decide; nothing is stored then. A machine that was
signed in before 0.36.0 gets one line once instead: "New: blast use chooses the
seat, agent and model blast starts."

**Nothing chosen.** blast shares its sign-ins with hyai. When the active one is
a router of your own company (signed in with `hyai login --router ...`) and you
are also signed in at HostYourAI with a Blast seat, `blast` starts on the seat
and the team's router stays the active sign-in, so `hyai` keeps using it:

```
Claude Code on your Blast Pro seat (Kimi K3.1 Pro) at HostYourAI, not on your team's router at acme.route.hostyourai.com · change with blast use
```

| What | `blast` starts on |
|---|---|
| a seat at HostYourAI, the team's router active | the seat |
| the same, with `--team-router` | the team's router, this once |
| `HYAI_BASE_URL` or `HYAI_API_KEY` in your shell, or IT's settings, name a router | that router, also with a choice made in `blast use`, and the line says which one decides |
| no sign-in at HostYourAI on this machine | the team's router; `blast login` signs you in at HostYourAI |
| a sign-in at HostYourAI without a seat | the team's router |

On the team's router your team's rules apply as before (see "Your own Claude or
ChatGPT login on a team router"). When HostYourAI does not answer about your
seat, nothing starts: try again, or choose another start with `blast use`.
`--pay-as-you-go` runs once on the HostYourAI sign-in of your choice, from your
credits.

<!-- blast-unlimited -->
## Pay as you go

You do not need a Blast plan to use Blast. On an ordinary HostYourAI API key
every request is paid per token from your prepaid credits, at the rates on
https://hostyourai.com/pricing. There is no monthly price and nothing to
cancel; when the credits are used up, the agent stops.

Make a key at https://hostyourai.com/app/api-keys and sign in with it:

```sh
blast login --key
```

With a plan on the same account, a session runs on your plan. To run one
session on your credits instead, add `--pay-as-you-go`:

```sh
blast run claude --pay-as-you-go
```
<!-- /blast-unlimited -->

## Agents in detail

`blast` starts the agent you chose (`blast use`, or `blast config set agent
claude`), else the first one installed of Claude Code, Codex, OpenCode, Pi,
Hermes and T3 Code; `blast config unset agent` goes back to that. The first
line of every start names the agent.
`blast run <agent>` names one (agy cannot carry a seat yet: it starts there
only pay as you go), and `blast -c` continues the last session (in Codex:
`codex resume --last`). Without a key, `blast` signs you in first ("Get
started"); in a pipe or a script it says to run `blast login` instead. Without
a seat nothing starts: an account with no credit gets one line from HostYourAI
on how to get a seat, one with credits the line on how to start pay as you go
on purpose.

`blast help` puts the start first; keys (`blast login --key`), routers,
`--pay-as-you-go`, your own Claude login next to your seat
(`BLAST_OWN_LOGIN=1`) and your own endpoint are under Advanced.

`blast code` reads the live model list, writes the agent configuration, prints
one line that says which model it starts on and why, and opens the agent in the
current directory. Everything you put after `code` goes to the agent as typed:

```sh
blast code --continue                  # continue the last session
blast code run "explain this repo"     # one non-interactive turn
blast code -m hostyourai/Qwen/Qwen3.8-27B
```

### Another agent

The model choice, the key and the warm-only rule are the same for every agent;
`blast run` starts the one you name:

```sh
blast run claude                        # Claude Code
blast run claude -p "fix the failing test"
blast run codex                         # Codex CLI
blast run chatgpt                       # ChatGPT desktop on macOS
blast run claude-desktop                # Claude Desktop on macOS, on your team's Claude models
blast run codex exec "fix the failing test"
blast run opencode                      # the same as blast code
blast run pi                            # Pi, with your own Pi setup and the router's models on top
blast run omp                           # omp (oh-my-pi); on a Blast seat in a setup of blast's own
blast run hermes                        # Hermes Agent, with your own Hermes config
blast run deepseek                      # DeepSeek Harness in the browser
blast run conductor                     # Conductor on macOS
blast run t3                            # T3 Code, with Claude Code, Codex, OpenCode and Pi inside it
```

Each agent is an independent project that you install yourself; blast
contains none of them. `blast run <agent>` prints the install command when it
is missing. Claude Code is Anthropic's own software and Codex is OpenAI's; you
install them and accept their terms yourself. `blast config set agent codex`
makes another agent the default for `blast` and `blast code`.

Nothing of blast's is written to `~/.claude` or `~/.codex`. For Codex the
provider is passed on the command line and the key through the environment.
One thing is put back there: when you choose a model with `/model` in a
session, Codex saves it as the default in your own `~/.codex/config.toml`,
and plain `codex` would then start on a model your own login does not have.
When the session ends blast returns that line, and the effort saved with it,
to what they were and tells you. Everything else in the file stays as it is. For Claude
Code the router address, the key, the model and the real context window of
that model go through the environment, and an `ANTHROPIC_API_KEY` in your shell
is left out of the session so the router key is used.

The model picker inside the agent (`/model`) lists the router's models, not the
agent's own: blast hands Claude Code a settings file of its own and Codex a
model catalogue of its own, both written to `~/.cache/hyai/`. In Claude Code a
row shows the model's name, the id that `--model` takes, where it runs and its
context window; rows you added yourself (`modelPicker` in your own
`~/.claude/settings.json`, or `ANTHROPIC_CUSTOM_MODEL_OPTION`) stay under the
router's. One thing to know in Claude Code: in its picker, Enter saves the
choice as your default in your own `~/.claude/settings.json`, which your
regular `claude` would then try to use. Press `s` to switch for this session
only, or set a default with `blast config set model <id>`.

### The agent's own options

Everything after the agent's name goes to the agent as typed:

```sh
blast run claude --permission-mode plan
```

That holds for every agent and every shape: an option, an option with its
value, `--name=value`, a value with spaces in quotes, a prompt, one of the
agent's own commands, and everything after `--`.

```sh
blast run claude --allowedTools "Bash(git:*)" --add-dir ../docs
blast run codex exec --sandbox read-only "explain this repo"
blast run opencode run --agent plan "explain this repo"
blast run pi --tools read,grep -p "explain this repo"
```

- What blast gives the agent itself (the router, the key, the model, its own
  settings file) comes first and yours after it, so where the agent takes the
  last word, yours counts.
- The model: name one and the session runs on yours. Claude Code and OpenCode
  get blast's model as a default and take the one you type (`--model`, `-m`);
  for Codex blast passes the one you type as the session's model; Pi, omp,
  Hermes and Antigravity CLI get no model from blast when you name one.
- On a Blast seat the route stays your seat's. An option that names a model
  outside the seat, or that sends the agent to another provider or server,
  stops the start with one line that names it; nothing is dropped in silence
  (see "How a seat session works").
- Four words are blast's own, for one launch: `--pay-as-you-go`,
  `--team-router`, `--seat-only` and `--private`. They go before the agent's
  name (`blast run --pay-as-you-go claude`); after the name they work too,
  as they always did. After `--` every word is the agent's.
- Claude Code on a Blast seat starts in accept edits with its sandbox, so
  edits and commands in your project run without asking and everything
  outside it asks (the network, another folder). A permission mode of your
  own switches that off: type it (`blast run claude --permission-mode <mode>`)
  or set `permissions.defaultMode` in your own Claude Code settings. Auto
  mode is the one exception: it needs a Claude model, which a seat is not.
- Two agents read the words first. Hermes Agent tells a session from one of
  its own commands, and omp on a Blast seat lets through the options blast
  knows. A word they cannot place answers in one line and nothing starts
  (see their sections).

### ChatGPT desktop on macOS

Run `blast run chatgpt` or `hyai run chatgpt`. The first time, the app asks a few
welcome questions: answer or skip them. No OpenAI account is needed. Leave the
terminal open until you quit the app. Quitting returns your Blast seat.

Use the Mac app with bundle ID `com.openai.codex` in `/Applications` or
`~/Applications`. Set `HYAI_CHATGPT_APP` to the full path of a different
installation of `ChatGPT.app`. To make this your default, run
`blast config set agent chatgpt`. Then `blast doctor` checks the app version.

Your usual ChatGPT window can stay open. Each router has its own chats and
settings under `~/.local/share/hyai/chatgpt/` (or `$XDG_DATA_HOME/hyai/chatgpt/`).
Use the same command to return to them after quitting. Only one launch can use
a router profile at a time. Each launch refreshes the model list and team
connectors. Only tools the router identifies as its own can get automatic
approval from the launcher. Your choices in the app take precedence.

The app receives the router key in its launch environment. The launcher keeps
it out of generated settings, command arguments and the environment of commands
the model runs. The credential helper gives those commands nothing. It reads
only the launch environment and never looks up a saved key. A command running
with your own permissions may still be able to access your Keychain or files.

The private `app.log` holds the last run. Switching telemetry off comments out
custom exporter tables in `config.toml` and tells you. You can recover those
settings from the comments if you switch telemetry on again.

Your old chats: ask ChatGPT for your data export (Settings, Data controls), then
run `hyai chatgpt import <export.zip>`. Every chat becomes a file on your Mac.
In the app, choose a project and pick the folder the command names. Nothing is
sent anywhere by the import.

### Claude Desktop on macOS

Run `blast run claude-desktop` or `hyai run claude-desktop`. Claude Desktop opens
in a second window on your router, next to your own Claude. Your own window, its
sign-in and its chats are not touched. No Claude.ai account is needed for the
second window. Leave the terminal open until you quit it.

Claude Desktop is made for Claude models: it refuses models of other makers by
name. So this window shows the Claude models your router holds a key for, such as
your team's Anthropic key. Without one nothing opens, and the same goes for a team
on a route, where another model could answer under a Claude name. For every other
model, use `blast run chatgpt`.

Chats and settings live under `~/.local/share/hyai/claude-desktop/`, one folder per
router. Each start writes the connection settings of this window again: the router's
address, the models and the team's connectors. The window asks hyai for the key when it needs it; the
key is in no file. Like `blast run claude`, commands the model runs get the same
environment as the app, with the key in it.

This window does not update the app: your own Claude does that for both. When your
company sets up Claude Desktop through device management, that setup comes first,
and hyai does not start the window. Set `HYAI_CLAUDE_APP` to the full path of a
different installation of `Claude.app`.

### Coming back to a session

When Claude Code or Codex exits it prints a resume command of its own
(`claude --resume <id>`, `codex resume <id>`). Typed like that the session
comes back without the router: no router models in `/model`, and Claude Code
says "Session model ... could not be restored, using sonnet instead". Put
`blast run` in front, which blast prints as the last line when the agent exits:

```sh
blast run claude --resume <id>          # that session, on the router
blast run claude --continue             # the last session in this folder
blast run codex resume <id>
blast run codex resume --last
```

The line names this session and no other: blast gives Claude Code its session
id when it starts it. Where blast cannot know the id (Claude Code with
`--continue`, and Codex always) the line comes without one and the agent shows
its own list to pick from.

Everything after the agent's name goes to the agent as typed (see "The
agent's own options"), so its other resume options work the same way. The
session comes back on the model blast starts on; add `--model <id>` for
another one.

### Pi

[Pi](https://pi.dev) (MIT) runs as your own Pi: `blast run pi` loads your own
agent directory (`~/.pi/agent`, or the one `PI_CODING_AGENT_DIR` names) with
your settings, extensions, MCP servers, logins and sessions, exactly as a
plain `pi` does. The router comes on top as one provider, `hostyourai`, with
the models your key can use, and the session starts on the router's main
model.

Nothing is written into `~/.pi/agent`. For each launch blast writes one small
extension file in its own cache (`~/.cache/hyai/pi/hyai-router-<id>.js`),
starts Pi with `pi -e <that file> --provider hostyourai --model <main model>`
and removes the file when Pi exits. The extension registers the provider for
that process only. The key is not in the file: the extension reads
`HYAI_API_KEY`, which blast sets for the session, from Pi's environment.

Because it is your own Pi, your own Pi extensions and MCP servers run in that
session too, with `HYAI_API_KEY` (your router key) in their environment, the
same way they see any other variable of your shell. Only install extensions
you trust with it.

- Your own choice wins: with `--model`, `--models` or `--provider` on the
  command line blast adds the provider and leaves the model to you, and a
  session you continue (`-c`, `--resume`, `--session`, `--fork`) keeps the
  model it had. Your own providers stay in `/model` next to the router's.
- Pi's own commands run as typed: `blast run pi install <package>`,
  `blast run pi mcp list`, `blast run pi auth login <provider>`.
- The thinking level you pick in Pi (`/thinking`, `--thinking`, or your
  `defaultThinkingLevel`) is sent to the router as `reasoning_effort` for
  every model the router names effort values for.
- Every request names Pi (`User-Agent: pi/unknown (hyai-code/<version>)`,
  for every Pi version; Pi 0.73 names only the OpenAI SDK) and carries the
  launch id. Pi has no OpenTelemetry, so it reports no sessions or tools; the
  router still logs every request.
- Every model's context window is the one the router states for it, Autopilot
  included. A router that states none for a model leaves Pi on 131,072 tokens.

### omp

[omp](https://github.com/can1357/oh-my-pi) (oh-my-pi, MIT, runs on Bun) runs as
your own omp, the way Pi does: `hyai run omp` and `blast run omp` load your own
`~/.omp/agent` (config, models, extensions, MCP servers, logins, sessions)
and add the router as one provider, `hostyourai`, for that session. It runs
with a key (pay as you go, a team router) and on your own endpoint (`blast
login -e`). On a Blast seat it runs differently, see below.

Nothing is written into `~/.omp`. For each launch blast writes one small
extension file in its cache (`~/.cache/hyai/omp/hyai-router-<id>.js`), starts
omp with `omp -e <that file> --model hostyourai/<main model>` and removes the file
when omp exits. The key is not in the file: the extension reads
`HYAI_API_KEY` (an own endpoint's `HYAI_ENDPOINT_KEY`) from omp's environment.

- Your own choice wins: with `--model`, `--models`, `--provider` or `--preset`
  blast adds the provider and leaves the model to you, and a session you
  continue (`-c`, `--resume`, `--session`, `--fork`) keeps its model.
- omp's own commands run as typed: `blast run omp config`, `blast run omp
  plugin install <name>`, `blast run omp login`.
- The thinking level you pick in omp is sent to the router as
  `reasoning_effort` for every model the router names effort values for; other
  models are listed without a thinking block.
- Every request names omp (`User-Agent: omp/<version> (hyai-code/<version>)`)
  and carries the launch id. blast does not connect omp to the router's session
  telemetry; the router still logs every request.
- omp asks a provider's address a few GET questions, with the key, to learn
  what serves it (`/models`, `/live`, `/version`, ...) and remembers the answer
  for a while; an answer it does not recognise is asked again about once a day.
  omp has no switch for that on a provider an extension adds.
- `blast run omp acp` is a session on the router too. A plugin verb omp answers
  with a hint (`list`, `remove`, `upgrade`, ...) goes to omp as typed.
- Not in this release: the live budget line and `blast fix omp`.

#### omp on a Blast seat

On a seat omp does **not** use your own `~/.omp` setup. It runs in a folder of
blast's own (`~/.local/share/hyai/omp/<router address>`, one per router, so `-c`
and `--resume` find the sessions of earlier seat runs) and talks to the seat
relay like every other agent: HostYourAI traffic stays on your seat, and the
relay sends nothing but the seat's models. What omp does on its own is closed as
far as omp's settings go:

- every role (`default`, `smol`, `slow`, `plan`, `task`, `commit`, `tiny`,
  `memory`, ...) is the seat's model, `enabledModels` is the seat's models and
  `disabledProviders` is every other provider your omp has: blast asks the
  installed omp for them at each start (under a second) and does not start when omp
  does not say. `startup.checkUpdate` and telemetry export are off, and so are the
  settings that name a server (memory, live voice, compaction). They are passed as
  a `--config` file and `--offline`. A project's `.omp` folder is not read, and
  project and installed extensions are off (`--no-extensions`). A model you picked
  in `/model` that is on the seat is kept for the next launch; one that is not
  moves back.
- provider keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `EXA_API_KEY`, and every
  other variable omp names for a provider) are removed from omp's environment, and
  so are omp's own `OMP_` and `PI_` variables but for a few of taste
  (`PI_NO_TITLE`, `PI_NOTIFICATIONS`, ...). Forge and cloud credentials
  (`GITHUB_TOKEN`, `GITLAB_TOKEN`, `AWS_ACCESS_KEY_ID`) stay for your own tools.
- stopped before omp starts: `--smol`, `--slow`, `--plan`, `--preset`,
  `--prewalk-into`, `--plan-yolo-into`, `--api-key`, `--config`, `--profile`,
  `--alias`, `--extension`/`-e`, `--trusted-extension`, `--hook`, `--plugin-dir`,
  `--no-tools`, a `--provider` that is not HostYourAI, a model that is not the
  seat's, a session file of an omp profile, and any flag blast does not know. omp's
  own commands (`commit`, `search`, `auth`, ...) are stopped too, also behind a
  flag: some of them call a model outside the seat. Run them as plain `omp`.
- also stopped: a `.env` file (the project's, `~/.omp/.env` or `~/.env`) that sets
  `OMP_PROFILE`, `HINDSIGHT_API_URL` or another `OMP_` or `PI_` variable that can
  move omp and that blast cannot outrank, or a `BUN_OPTIONS` or
  `BUN_INSPECT_PRELOAD`. blast names the file and the variable. A project that uses
  a `PI_` or `OMP_` name for something of its own cannot run omp on a seat.
- also stopped: a `bunfig.toml` in the folder omp starts in with a setting that
  reaches omp before it starts, such as `preload`, `[define]`, `[loader]` or
  `install.auto = "force"`, or one blast does not know. blast names the file and the
  setting. The usual ones (`[test]` with its own `preload`, `[install]`, `[run]`,
  `[serve.static]`, `jsx`, ...) are fine. The standalone omp reads no `bunfig.toml`,
  but blast does not tell it from the one Bun runs, so the rule holds for both.
- **What blast cannot close:** omp reads keys from those `.env` files and cannot be
  told not to. Keep other providers' keys out of them. blast says so at every
  start. There is no sandbox: omp's tools (`bash`, `fetch`, MCP servers) can still
  reach the network.
- omp checks a new provider address and a model's thinking switches with a few
  small requests; on a seat they go through the relay, to the seat's model.

### Hermes Agent

[Hermes Agent](https://github.com/NousResearch/hermes-agent) (MIT, by Nous
Research) runs as your own Hermes: `blast run hermes` loads your own `~/.hermes`
(config, providers, fallback, MCP servers, skills, memory, sessions) and
changes nothing in it. The router is the endpoint of that one session:

```sh
blast run hermes                        # a chat on the router's main model
blast run hermes -m zai-org/GLM-5.3 --reasoning high
blast run hermes -q "fix the failing test" --oneshot
blast run hermes -c                     # continue the last session
```

Install Hermes with `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`
or its desktop package. A Hermes that was never set up works too.

How it works. Hermes runs every session in a background gateway that takes a
key only from `--api-key` and records its own command line in
`~/.hermes/spawn-ledger.json`, so the router key cannot go to Hermes. blast
runs a small relay on `127.0.0.1` while Hermes runs and starts
`hermes chat --cli --provider custom --base-url http://127.0.0.1:<port>/v1 --api-key hyai-run-hermes --model <main model>`.
`hyai-run-hermes` is no secret: the relay adds your router key only for a
connection from a process of your own user (it checks the owner of the other
end, with `/proc/net/tcp` on Linux and `lsof` on macOS), only for the router's
`/v1`, and never for a web page. Another user on the same machine gets
nothing. `blast run hermes` runs on macOS and Linux.

- Subagents (`delegate_task`) and background tasks (titles, compression,
  vision) use the session's endpoint and model, unless your own `config.yaml`
  pins `delegation` or an `auxiliary` task to another provider. Your
  `fallback_providers` stay yours.
- The session runs in Hermes's classic interface: Hermes's TUI and desktop app
  take no endpoint for one session.
- `blast run hermes -c` and `--resume` continue a session started through
  blast: the relay has the same port for a router every time. When another
  `blast run hermes` session holds that port, close it first (blast says so).
- `blast run hermes` starts a session; a prompt goes after `-q`. For anything
  else (Hermes's own commands, `--version`, a provider of your own) blast
  answers in one line: run `hermes <command>` directly.
- Without a terminal use `-q "..." --oneshot`. The first start of Hermes's
  gateway can take half a minute.
- Every request names Hermes (`User-Agent: hermes-agent/unknown
  (hyai-code/<version>)`; Hermes's own requests name only the OpenAI SDK) and
  carries the launch id.
- Hermes is an agent with wide reach on your machine (shell, browser, memory,
  messaging gateways). It runs under your account, with your own Hermes
  settings and approvals; blast changes none of them.

### DeepSeek Harness

Install the supported preview with `npm install -g @deepseek-ai/dsh@0.3.0-rc.4`.
`blast run deepseek` (or `hyai run deepseek`) starts the web app at
`http://127.0.0.1:3080`. Use `blast run deepseek headless "run the tests"`
for one task. Arguments after `deepseek` go to dsh.

A temporary patch adds the team's warm models and selects the session model.
Older web conversations keep the model and provider they started with.
In dsh, do not change the HostYourAI provider address, even to fetch models, because the new address can receive your router key.
Your profile and other providers stay in place. The key comes from the
environment. dsh strips it from shell commands by default. Trust only plugins
you know. blast disables feedback telemetry. Local history stays, and web
tools and other providers can still make their own connections.
Look for DeepSeek Harness in Logs and Usage.

### Conductor

Install Conductor.app on macOS. In Settings → Environment, clear conflicting
keys and router addresses. Choose API key mode for Codex. Quit Conductor
fully, then start it with `blast run conductor` (or `hyai run conductor`).
An open copy keeps its original settings.
Do not set `ANTHROPIC_BASE_URL` per repository in Conductor because Claude Code will send your router key to that address.

Claude Code and Codex get the router key through the app environment.
Never paste it into Settings. Only open trusted projects and terminals
because they may inherit it. Codex uses a temporary home. Its local state
is removed when the app exits. Only the HostYourAI provider in that home
is configured to read the Codex key. Your usual Codex settings stay untouched.
App output goes to a private `~/.cache/hyai/conductor/app.log` by default.
Check for Conductor in Logs and Usage after a turn with each agent.

### T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) (MIT, by T3 Tools) is a desktop,
web and phone interface that runs the coding agents installed on your machine.
It has no model access of its own, so `blast run t3` does not wrap it: it
starts T3 Code (`t3`) with the agents underneath set up exactly the way
`blast run claude`, `blast run codex` and `blast` set them up. Install T3 Code
with `curl -fsSL https://t3.codes/install.sh | sh` (or
`brew install --cask t3-code`), and the agents you want to use in it.

```sh
blast run t3                            # HostYourAI in your T3 Code app (Mac, asks first), else the browser
blast run t3 serve                      # the same, without the app or the browser
```

On a Mac with the T3 Code desktop app and a Blast seat, a plain `blast run t3`
asks once whether to add **HostYourAI Blast** to that app, as a provider next to
your own Claude and Codex. Pick it in a thread's model menu, in the projects you
already have. For a thread on it T3 Code starts blast itself, with OpenCode as
the agent:

- It runs on your seat and on nothing else. Without a seat it starts nothing
  and says so; it never goes on pay as you go, also not with
  `pay_as_you_go_fallback`. What you chose in `blast use` for something else
  does not count there.
- T3 Code's own mode counts: supervised asks you before a command or a file
  change, full access does not. What you or a project deny in OpenCode's
  `permission` stays denied, and the plan mode edits nothing.
- T3's settings hold the command and no key. blast reads its own sign-in, so
  sign in with `blast login`; a key that only your shell has does not work here.
- Run `blast run t3` again after you move or reinstall blast. A new name, a
  colour or switching it off in T3 (Settings, Providers) stays.
- It carries the Blast icon, which T3 Code shows once it supports an icon on a
  provider that is a command. Run `blast run t3` once more after that update.
- It needs OpenCode, and a T3 Code that can run a command as a provider (0.1.16
  or newer). Without them, or when you answer no, `blast run t3` runs a T3
  server in the terminal and shows it in the app as a separate environment (see
  below). That is also the way to use Claude Code or Codex on your seat in T3
  Code.
- Providers you added before you had a seat (**HostYourAI**, **HostYourAI
  (Codex)**, **HostYourAI (Pi)**) stay in the app and stay paid per token;
  `blast run t3` says so while they are on.
- `blast run <agent> --seat-only` is the word behind it, for any agent: start on
  a Blast seat or not at all.

Without a seat, or with `--pay-as-you-go`, a plain `blast run t3` asks
once whether to add HostYourAI to that app. On yes it adds two providers to
the app's own settings, **HostYourAI** (Claude Code) and **HostYourAI
(Codex)**, with the router's models, next to your own Claude and Codex, and
(when Pi is installed) a third, **HostYourAI (Pi)**, on an agent directory of
blast's own, and opens the app; pick them in a thread's model menu. No extra
server runs. T3 keeps a key it did not get through its own Settings form in its
settings file, so your router key is stored in `~/.t3/userdata/settings.json`
(readable only by you); blast says so before it asks. Run `blast run t3` again
to refresh the models or the key; remove the providers in T3 under Settings,
Providers.

On no (or without a terminal to ask in), blast runs the T3 server in the
terminal and hands it to the app with a one-time pairing link (`t3 pair`):
the app asks "Add the backend at http://localhost:...?" and shows it as a
separate environment. Ctrl-C in the terminal stops it. Any argument after
`t3` goes to T3 as before; `HYAI_T3_APP=browser` keeps the browser tab, and
`HYAI_T3_APP=/path/to/T3 Code.app` picks another app.

- Claude Code and Codex are decided one by one, with the same rule as for
  `blast run claude` and `blast run codex`. So Claude Code can run on your own
  subscription while Codex runs on the router's models.
- The router's models (and Autopilot, or a team's route) appear in T3's model
  picker under Claude and Codex. On your own login they sit next to your own
  Claude or OpenAI models. Thread titles, commit messages and branch names
  move to a router model when T3's default for them would not run here.
- OpenCode inside T3 runs on the router's models, with the same config as
  `blast`. Turn OpenCode on in T3 (Settings, Providers) to use it.
- Pi inside T3 runs on the router's models, on an agent directory of blast's
  own (`~/.local/share/hyai/pi/<router>`, not your `~/.pi/agent`: T3 starts Pi
  itself and takes no arguments for it); blast turns it on unless you switched
  it on or off in T3.
- T3 runs on a data folder of its own, `~/.local/share/hyai/t3`, so a T3 app
  or background service you already use keeps its own server, threads and
  settings. blast only writes the model lists and those two defaults there;
  everything you change in T3 stays. Set `T3CODE_HOME` or pass `--base-dir` to
  use another folder; blast then leaves its settings alone.
- The key is never written to a file there. It travels in the environment of
  the T3 server, which hands it to the agents. Your own Codex launch arguments
  (in T3, or in `T3CODE_CODEX_LAUNCH_ARGS`) come after blast's and win.
- In the router's Logs and Usage these requests show as T3 Code.

### Your own Claude or ChatGPT login on a team router

On a team router, Claude Code and Codex can run two ways: on the router's own
models (your router key pays), or on your OWN login (a Claude subscription or
Anthropic key, a ChatGPT sign-in or OpenAI key; the vendor bills you) with the
router in between. Your team's route decides; there is no question and no
flag. With a Blast seat at HostYourAI as well, `blast` starts on the seat
unless you choose the team's router with `blast use` (see "Choose how blast
starts").

| Where your key works | `blast run claude` / `blast run codex` |
|---|---|
| a team router whose route has an Own subscription step for the agent | starts on your own login; when that step's budget is used, the router hands over to the next step |
| a team without a route (a model list) with Own Claude or Codex subscription switched on | starts on your own login |
| the same, but the agent was never signed in on this machine | starts on the team's models, and says how to sign in |
| a team router without that step | starts on the team's models, and says why |
| an EU-only key or team router | starts on the router's EU models, and says why |
| hostyourai.com | starts on its EU models: the platform does not pass a vendor login on (with a seat, see "Your own Claude login and your seat") |

On your own subscription, `/model` lists your own Claude or OpenAI models first
and the team's models (or its route) under them. A team model runs on the
team's models; your own stays on your account.

On your own login, blast only points the agent at the router and adds your
router key as the `x-hyai-key` header, so the router knows who is calling
without ever holding your vendor credential; the hint headers that carry the
kind of work are switched on for you, and your own model settings stay
untouched. For Codex, sign in once first (`codex login`). Leave Codex's
`chatgpt_base_url` at its default (chatgpt.com): set to the router's own
address it would make Codex send your turns past the router, so `hyai run
codex` refuses to start with it and names the line to remove.

Other commands:

```sh
blast models          # models usable right now, with the router's prices
blast doctor          # checks Node, key, router, models and the agent
blast fix codex       # one agent does not quite work (blast 0.34.0 or later)
blast config get      # show settings
blast capacity        # measured load and speed of your team's own GPU box
blast help
```

## Your own router

blast also works with a router of your own, for a team or a company (for
example `https://acme.route.hostyourai.com`). Keys for such a router start with
`hyr-`; keys for HostYourAI start with `hyai-rt-`. Tell blast where your router
lives when you log in:

```sh
blast login --router https://acme.route.hostyourai.com
```

You can give the root of the router, its `/v1` address or the `/ui` page you
use in the browser: blast turns each of them into the API address
(`https://acme.route.hostyourai.com/v1`). The key is checked against that
router and stored together with the address. A local router works too:
`blast login -r http://127.0.0.1:4000`.

Your key is on the My account page of your router, for example
`https://acme.route.hostyourai.com/ui#/account`. Sign in there and create one,
or copy the one your admin made for you (some teams let only admins create
keys).

A key is never sent to the other kind of router: when the key and the address
do not belong together, `blast login` stops before any request and stores
nothing. To go back to HostYourAI: `blast login --router https://hostyourai.com`.

Each sign-in keeps a short key fingerprint with its router address. Older
sign-ins get one on first use at that address. Changing `HYAI_BASE_URL`
does not move a stored key to another router. If the key or address differs,
`blast doctor` tells you where to sign in. A launch keeps the sign-in it
started with even if you switch in another terminal.

### What is left of your budget

When your router has a budget for you, your key or your team, Claude Code and Pi show what is left
under the prompt, for the model you are on. Other agents print it once at the start. For all models:

```bash
blast budget
```

A model whose budget is used up says closed and until when. A dash means the limit belongs to the
team and only its managers see the amount. On your own Claude login (`hyai run claude`), the
status line also shows how much of your Claude subscription is used and when a Claude limit
resets.

Subagents in Claude Code and Codex run on your main model. To let them choose one of your team's
models, for example a cheaper one for a small job:

```bash
blast config set subagent_models on
```

### Set up your router from Claude Code

A router of your own has an MCP server for its admin side (teams, models, keys,
users). `blast mcp` prints the command that adds it to Claude Code and an
`mcpServers` block for other MCP clients, with your router's address filled in:

```sh
blast mcp            # the key is a placeholder
blast mcp --key      # with your stored key printed in; nothing is written to a file
blast mcp --json     # only the mcpServers block
```

The tools can do what your key may do: an admin's key sets up everything, a
team manager's key their own teams.

### Load and speed of your own GPU box: `blast capacity`

On a router of your own with a dedicated GPU box behind it, `blast capacity`
prints the box's measured figures, so you (or a script, or an agent) can look
before starting a heavy job:

```
$ blast capacity
box        box:hostyourai:1234 (zai-org/GLM-5.3)
now        20 running, 0 waiting, KV cache 61%
last min   first token 1.1 s, 115 tokens/s per request
quiet box  first token 1.0 s, 166 tokens/s per request
ceiling    32 at once (7 days)
new now    first token about 1.2 s, about 110 tokens/s
```

`now` is the engine's own gauges (SGLang or vLLM), read at most every 5
seconds. `last min` and `quiet box` are medians of the router's own requests:
the last minute, and the box with one request at a time. `ceiling` is the most
requests at once at which first token and speed held over the last 7 days.
`new now` is the median measured at the load a new request would make. A
figure the router has not measured yet says `not measured yet`; nothing is
estimated. Any key works: it sees the boxes its own models run on.

The text carries figures only. The verdict (`room`, `busy`, `full`,
`unknown`, `none`) stays in `--json` and in the exit code, for scripts. `full`:
requests wait in the engine's queue. `busy`: the KV cache is 90% or more in
use, the box carries its ceiling, or the last minute is past twice the quiet
box. `room` otherwise. `unknown` (the engine could not be read) never counts as
room. `--json` also carries `in_use_pct` and `room_for`.

| Option | What it does |
|---|---|
| `--json` | the router's answer as JSON, for scripts and agents |
| `--wait` | ask again every 5 seconds until the verdict is `room`, then exit 0 |
| `--timeout <seconds>` | how long `--wait` waits at most (default 600) |
| `--model <id>`, `--machine <id>` | only the boxes that serve this model, or this one box |

| Code | Meaning |
|---|---|
| 0 | `room` |
| 10 | `busy` |
| 11 | `full` |
| 12 | `unknown`: the engine could not be read, or no box matches `--model` or `--machine` (check the id) |
| 13 | `none`: no own GPU box serves this key; shared models have no such figure |
| 1 | an error: no key, a refused key, no answer from the router |
| 2 | a wrong option |

So a script can write `blast capacity --wait --timeout 900 && run-the-heavy-job`.
After the timeout it exits with the code of the last verdict. A poll that fails
in passing (no answer, a 502, 503 or 504) is asked again up to three times in a
row. With `--json`, stdout carries JSON only. The same answer is the MCP tool
`control_capacity` (`blast mcp`) and `GET /api/usage/capacity/now` on the router.

## Your own endpoint

blast also starts an agent on an OpenAI-compatible endpoint of your own, a
local [Ollama](https://ollama.com) for one:

```sh
blast login --endpoint http://localhost:11434    # or -e; /v1 is added for you
blast
```

`login --endpoint` asks for the endpoint's key (on this machine you can press
Enter for none), checks that `GET /v1/models` lists a chat model, and keeps
the key for that endpoint only: in the macOS keychain, else in
`~/.config/hyai/endpoints.json` (readable only by you). Your HostYourAI key is
never sent there, and a HostYourAI key is refused as an endpoint key. A
session on the endpoint has no seat and no telemetry, and asks HostYourAI
nothing. OpenCode, Pi and Hermes speak the OpenAI API; Claude Code needs
`/v1/messages` and Codex `/v1/responses` on the endpoint as well (Ollama has
both). T3 Code, agy, DeepSeek Harness, Conductor, the ChatGPT app and Claude
Desktop do not run on an endpoint. An address that is not on
this machine has to be `https://`.

`blast login` without flags signs in at HostYourAI again and stops using the
endpoint, and so does `blast login --use <number or name>`; `HYAI_BASE_URL` in
your shell wins over it. `blast logout` on the endpoint signs out there. A
session on the endpoint starts from a clean environment: no router variables,
no telemetry settings, no key of ours; the agent gets the endpoint's key as
`HYAI_ENDPOINT_KEY`. An `endpoints.json` that cannot be read is never taken as
empty: the next `login --endpoint` keeps it aside as
`endpoints.json.broken-<time>` and says so.

## Shared context for your team

On a team router whose team switched it on (Control: Teams, the team, Limits,
Shared context), your team's coding agents know what the others are working
on, and so do you, on the Board page of the router.

Nothing is asked of the agent: no tool, no instruction, no setting. `blast run`
opens a card that says who works in which repository and branch with which
agent, shows you what your colleagues' agents are doing in the same
repository before yours starts, and closes the card when the agent exits.
The router reads the rest from the session's own requests (the first line
you asked, the paths of the files the agent changed) and tells your agent
about its colleagues in those same requests.

On your own Claude or ChatGPT login the router passes requests on unchanged,
so blast brings it to the agent itself. Claude Code gets two hooks for the
session: each time you write to it, it is told what colleagues are doing,
what ended in the repository lately and any note a colleague sent from the
Board; and before it changes a file a colleague's agent is changing, that
edit is held once, the agent tells you why and you decide. Say go ahead and
the same edit goes through. Codex is told once, when it starts.

blast sends where the session runs, never what it is about. The router keeps
no answer and no file content, and removes anything shaped like a key or a
password.

    blast run claude --private     # this session stays off the board

Conductor and dsh web can open several folders. The router uses the folder
in each request for the Board.

With `--private` no agent starts until the router confirms that the session
stays off the Board.

## Session notice and managed settings

Two things a team or company arranges once, for everyone who works on its
router.

### Session notice

A team or company can have blast show a short notice before the agent starts,
for example where the session's data goes. An admin writes the company's
notice in the router's Settings (Session notice); a team adds its own in
Control: Teams, the team, Setup. When both are set, blast shows the company's
notice above the team's.

`blast` and `blast run <agent>` print the notice before the tool starts. When the team ticked
"ask to confirm", you press Enter once per session to start. Without a
terminal (a script, CI) the notice goes to stderr and the tool starts by
itself. blast keeps the last notice it saw, per router and key, so it still
shows when the router is briefly out of reach.

### Managed settings for Claude Code

A company that manages Claude Code through its MDM (Jamf, Intune, Kandji)
installs a managed settings file on each machine:

| System | File |
|---|---|
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

An organisation on Claude for Teams or Enterprise can also deliver managed
settings from the claude.ai admin console (Organization settings, Claude
Code, Managed settings). Claude Code keeps those in
`~/.claude/remote-settings.json` and does not combine the two: when the
console delivers settings, the file from the MDM is not read. That is how a
fix in the file can stop working after a restart.

Managed settings win over everything `blast run claude` sets for a session.
`blast whoami` and `blast doctor` read them (they never write them) and name
each setting that works against `blast run claude`:

- `modelPicker.replaceBuiltInOptions` with a managed picker that leaves out
  models of the router: the managed picker replaces the one blast passes, so
  they are missing from `/model`. A managed picker that lists them all is
  fine.
- `availableModels` without the router's models, the usual reason `/model`
  shows only Anthropic's models: Claude Code hides every model that is not on
  the list and refuses it for `--model` and when a session is resumed
  ("could not be restored, using sonnet instead"). With
  `enforceAvailableModels` the Default row follows the list too.
- `apiKeyHelper`: Claude Code takes its key from that script instead of your
  router key.
- `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`,
  `ANTHROPIC_CUSTOM_HEADERS` or `ANTHROPIC_MODEL` under `env`: they override
  what blast sets per launch.
- `forceLoginMethod` set to `console`: Claude Code signs in with an API key
  instead of your Claude subscription.
- a fixed `model`: every session starts on it, whatever you pick with blast.

When managed settings are there and nothing conflicts, both commands say so.

`blast run claude` says in one line at the start when the managed settings
keep models of the router out of `/model`. `blast doctor` then prints what has
to be in the managed settings: the lists as they are now plus the models your
key can use, as JSON, and where it has to go (the MDM's file, or the admin
console when the settings come from there). For example:

```json
{
  "availableModels": ["sonnet", "haiku", "opus", "zai-org/GLM-5.3", "hyai/auto"]
}
```

blast never writes managed settings itself: an admin adds it. A full router
model id on the list is enough (checked on Claude Code 2.1.332, 29 Nov 2026).

## Settings

`blast config` first shows what your router says about this key (account,
team and role, route, key name), then every setting on this computer with its
value and what it does. A `model` setting that does not start is marked with
what starts instead. `blast whoami` shows only the router part.

The settings:

| Setting | What it does | Default |
|---|---|---|
| `model` | The model `blast code` starts on, for example `zai-org/GLM-5.3`, or `hyai/auto` to let the router pick per request | your seat's model, else the best warm model |
| `small_model` | The model the agent uses for small jobs such as session titles | a fast model from the small model list |
| `base_url` | The router address (endpoint) blast and the agent talk to. Your key is sent here | `https://hostyourai.com/api/v1` |
| `team` | The team name or ID to request at browser sign-in | unset |
| `agent` | The agent blast starts: `opencode`, `codex`, `chatgpt` (macOS), `claude`, `claude-desktop` (macOS), `pi`, `hermes`, `t3`, `agy`, `deepseek` or `conductor` (macOS) | the first one installed (`opencode` under the name hyai) |
| `pay_as_you_go_fallback` | `on` lets a session start pay as you go under blast on an account without a seat. Never when the seat cannot be looked up, when Blast does not answer for the key, or for a seat holder (agy and T3 Code's app providers included): that takes `--pay-as-you-go` | `off`: the session stops and says why |
| `tool_budget` | Caps what a tool hands back to the model: Bash output 12000 characters and MCP output 8000 tokens in Claude Code, 4000 tokens in Codex, 1000 lines or 16 KB in OpenCode 2 | on for Blast seat sessions only, while it is measured |
| `endpoint` | An OpenAI-compatible endpoint of your own; set it with `blast login --endpoint <url>` | none |
| `telemetry` | What the agent did, reported to the router (see "Trust and security") | `on` |

```sh
blast config set base_url https://acme.route.hostyourai.com   # another router (endpoint)
blast config unset base_url                                   # back to the default
blast config get base_url                                     # one value, for scripts
HYAI_BASE_URL=https://acme.route.hostyourai.com blast         # this session only
```

Every launch keeps a value you set yourself, in your shell or in the agent's
own settings, and says what it set in one line at the start. Claude Code on
the router starts with its gateway hint headers on and its attribution header
off, so the router can tell the kinds of work apart and reuse your cached
prompt (your own Claude traffic on both lanes keeps its attribution). On a
Blast seat Claude Code waits up to 15 minutes for a busy seat instead of
dropping the turn, and OpenCode 2 compacts before the next turn.

`base_url` takes the same address forms as `blast login --router`: the root of
a router, its `/v1` address or its `/ui` page. It must be `https://` (plain
`http://` only for localhost). Unless IT locks the address, `HYAI_BASE_URL`
wins over the stored value. Switch sign-ins with `blast login --use` or sign
in at the new address. `blast help settings` has the full list.

## Your own dedicated instance

If your account runs a dedicated GPU instance, the router lists its model for
your key and blast uses it, in every agent. It comes first: when you have your
own box, blast starts on it and says so ("running on your own dedicated
instance"). Your traffic then goes to hardware that serves only you, it is paid
per hour and the tokens cost nothing on top. A model that only exists as
dedicated is offered too, as long as it runs on your box. `blast config set
model <id>` still wins when you want a shared model for a session, and `blast
models` shows which rows are yours. blast never starts or stops an instance.

## Closed models next to ours, on your own key

In a blast session every request goes to the router, so the agent's own models
(Claude in Claude Code, GPT in Codex) only work there when the router can serve
them. It can, under your own contract: link your own Anthropic or OpenAI key to
your HostYourAI account (Instances, own key). Those models then show up in
`blast models` and in the `/model` picker of every agent, next to the open
models, marked "your own provider key". The provider bills you for them, not
HostYourAI. blast never picks such a model for you; the open models stay the
default. Without a linked key they are left out, because choosing one would
only give an error.

## How the model is chosen

Only models that the router reports as usable right now are ever offered to the
agent: warm (`available: true`), billed per token, a chat model that can call
tools. A model that is not warm is never selected, not as a default and not as
a fallback, because a request to a cold model can make the platform start a
rented GPU. A model running on your own dedicated instance, or on your Blast
seat, counts as usable.

The default model:

1. Your own setting, if it is still usable: `blast config set model <id>`.
2. Otherwise a model on your own dedicated instance, when you have one.
3. Otherwise your Blast seat's model, when you have a seat.
4. Otherwise the first usable model from the ordered preference list in
   `src/preferences.js`.
5. If none of those is warm, the first usable model in the router's list.

The one line at startup tells you which of these applied. The small model that
the agent uses for light tasks such as session titles is chosen the same way
(`blast config set small_model <id>`), and falls back to the main model.

**Autopilot** (`hyai/auto`) lets the router pick the model per request and bills
the rate of the model it picked. It is listed in the agent's model picker, and
it is never chosen for you. To make it your default:

```sh
blast config set model hyai/auto
```

## Your own agent configuration still counts

The blast configuration is handed to OpenCode through `OPENCODE_CONFIG`.
OpenCode merges it after your global config (`~/.config/opencode/opencode.json`)
and before the `opencode.json` and `.opencode/` folder of your project, so your
project keeps the last word: its instructions, agents, commands, MCP servers and
permissions work as usual.

Two defaults that blast sets, and that a project config can change:

- `enabled_providers: ["hostyourai"]`. Without it the agent also lists models
  from other services, and a session could run outside the router unnoticed.
- `share: "disabled"`. Sharing a session uploads it to a third party.

If `OPENCODE_CONFIG` was already set in your shell, blast replaces it for the
session and says so.

## When an agent does not quite work: `blast fix`

`blast fix` needs blast 0.34.0 or later; `blast --version` shows what you
have, and `blast update` gets the newest.

```sh
blast fix codex       # or claude, opencode, pi, hermes, t3
```

blast checks that agent for your seat, one line per check: is it installed and
does it answer with its version, are you signed in at HostYourAI with a key it
takes, does your seat answer for this machine, do blast's own settings fit the
seat, does the config blast hands the agent name the router, the seat's model
and its context window (and no key), and does your seat answer one short test
request.

What is blast's own, blast repairs and says so: a key file other users could
read (`chmod 600`), a saved model or small model that is not on your seat, a
key HostYourAI refuses (you sign in again in the browser).

Then it opens a coding agent on your seat with a task that holds those lines:
the same agent when it can start and take a task, else Claude Code, Codex,
OpenCode or Pi, in that order (`--with <agent>` picks one). That agent looks at
the agent's own settings with you (a provider, base URL, model or key set
there, a profile, a version that is too old), changes a file only after you
agree and keeps a backup, and checks the result with one request. You approve
its steps as in any session. It runs on your seat, so its requests are on the
Blast page with your seat's other requests. Without a terminal (a script, a
pipe) `blast fix` only checks.

Nothing goes to HostYourAI beyond what a session on your seat sends anyway: no
key, no file and no part of the task is sent anywhere else.

### Fix my setup on the Blast page

On the Blast page each agent has a Fix my setup button. It opens a terminal on
your computer that runs `blast fix <agent>`, through a `blast://` link that
blast sets up once, the first time it starts a session here, and says so:

- **macOS**: a small app, Blast Link, in blast's data folder
  (`~/.local/share/hyai/Blast Link.app`), made with `osacompile` and registered
  for `blast://` links. It opens Terminal (or the app you open `.command` files
  with) on a folder of blast's own.
- **Linux**: a desktop entry, `~/.local/share/applications/blast-link.desktop`,
  the default for `blast://` links, that opens your terminal.
- **Windows**: blast runs under WSL, where a link from a browser does not
  arrive; type `blast fix <agent>` instead.

Your browser asks before it opens the link, and blast asks again before it
checks anything. The link names only the agent: a link with anything else in it
opens nothing. `blast link off` removes it and keeps it off, `blast link on`
sets it up again, and `BLAST_NO_LINK=1` in your shell keeps it from being set
up at all. The page always shows the command too.

## Using an EU only key

Tick "EU only" when you create the key. Nothing changes on your side: for such
a key the router only lists models that have a sovereign EU source warm right
now, and `blast models` and `blast code` follow that list. The list can be
shorter than with a regular key.

## Update

```sh
blast update            # install the newest version, if there is one
blast update --check    # only say whether a newer version is out
```

In an install made by the Blast installer (`~/.blast`), `blast update` runs
that installer again, from the place it came from. Before it runs anything it
checks the script whole: it must be the Blast installer made for that same
address, its SHA-256 must match the `install.sh.sha256` published next to it,
and it must name the version it installs. The installer then checks the
package against its own `.sha256`, as on the first install. A redirect is never
followed. When any check fails, nothing runs. An installer of the version you
have that pins a newer Node runs too: blast moves to that Node without waiting
for its own next version (since 0.35.1, for Node security releases).

In an install made by hand with npm, `blast update` reads
https://hostyourai.com/cli/latest.json (also when you use a router of your
own), downloads the tarball named there from the same host, checks its SHA-256
and installs it with `npm install -g`. It never uses sudo. When npm cannot
write its global folder it stops and prints the command to run by hand.

`blast --version` shows what you have. When a newer version is out, blast says
so at the start of a session on a terminal, with the command to update, and
`blast doctor` says it too. For that note blast reads
https://hostyourai.com/cli/latest.json once a day, without your key, and
remembers the answer in `~/.cache/hyai/latest-version.json`. What changed per
version: [CHANGELOG.md](CHANGELOG.md).

## Trust and security

### Where the key lives

In order of precedence:

1. You choose where to send `HYAI_API_KEY`. The CLI never saves it.
   A locked router or team ignores it. With an unlocked managed address,
   it works only when `HYAI_BASE_URL` names a different router.
2. On macOS: the login keychain (service `com.hostyourai.code`), written and
   read with the system `security` command.
3. Elsewhere, or when the keychain is not available:
   `~/.config/hyai/auth.json`, file mode 0600 in a directory with mode 0700.
   `XDG_CONFIG_HOME` is respected. Set `HYAI_KEYSTORE=file` to force this.

Settings and the key are two files, the way Claude Code, Codex and Pi keep
them apart:

| File | Holds | Fits in |
|---|---|---|
| `~/.config/hyai/config.json` | settings (`blast config`): router address, model, agent, telemetry | dotfiles, a workspace template |
| `~/.config/hyai/auth.json` | the router key, as `{"api_key": "..."}`, nothing else | a secret store |

So a workspace (Coder, a dev container) can ship `config.json` with the
team's router address and mount `auth.json` from its secrets, or set
`HYAI_API_KEY` and have no key file at all. A `config.json` that is a link
(dotfiles) stays a link: blast writes the file behind it. An `auth.json` that
is a link (a secret store) is only read: blast will not write a key through a
link or empty the file behind it, so `blast login` and `blast logout` refuse
and say so. `blast logout` removes the key from the keychain and from both
files.

The key is never printed, never written into your project and never written
into the agent's configuration. The generated configuration lives in
`~/.cache/hyai/opencode/opencode.json` and only holds the reference
`{env:HYAI_API_KEY}`. The key itself reaches the agent through the environment
of the child process.

During a session the agent only talks to the router. OpenCode's own update
check, model catalogue and language server downloads are turned off by blast
(`OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_MODELS_FETCH`,
`OPENCODE_DISABLE_LSP_DOWNLOAD`). Set one of them to `0` in your shell to turn
it back on. What the agent does on your behalf (shell commands, MCP servers you
add) is of course yours.

One thing to know: `opencode debug config` prints the resolved configuration,
with the key filled in. Do not paste that output into an issue or a chat.

### What blast sends (telemetry)

When started directly, Claude Code, Codex and OpenCode report to the router with
the same key: sessions, turns, tools, permission decisions, tokens, timings and
errors as OpenTelemetry, never the prompts, answers or file contents. The
router keeps it next to its own request log, so one dashboard covers Claude
Code, Codex and OpenCode alike. On by default, on your own login too. Turn it
off with:

```sh
blast config set telemetry off     # or HYAI_TELEMETRY=off for one session
```

What the telemetry may carry of the conversation itself is a separate setting,
`telemetry_content` (off by default: prompts, tools or full), and the router
drops content anyway until your organisation has agreed otherwise. `org` and
`environment` name your organisation and the environment; `telemetry_url`
points at a collector of your own instead of the router (https, or http on
localhost; the router key is not sent there, so the collector needs its own
access rules). Codex is configured through its `[otel]` section on the command
line (nothing written to `~/.codex`), OpenCode through its own OpenTelemetry
switch in the config blast writes, Claude Code through its `OTEL_*` variables.

The version note and `blast update` read https://hostyourai.com/cli/ without
your key.

### Updates are checked against checksums

Every download on the way to a running blast is checked against a SHA-256
before it is used: the Node the installer brings (pinned in the script), the
blast package (its `.sha256` next to it), and on `blast update` the installer
script itself (its `install.sh.sha256`) or, for an npm install, the tarball
(the SHA-256 in `latest.json`). See "Update" for the steps.

### Licence and notices

blast is made by HostYourAI B.V., Groningen, the Netherlands, and published
under the MIT licence (`LICENSE`).

blast contains no coding agent. The tools in "Another agent" are independent
projects that you install yourself. They are not
made by, endorsed by or affiliated with HostYourAI. Their licences, the note on
Node.js (which the installer downloads from nodejs.org) and the note on the
small part of OpenCode's home screen that blast adapts are in
`THIRD_PARTY_NOTICES.md`.

### Reporting a security issue

Please do not open a public issue for a security problem. `SECURITY.md` says
where to send it.

## Troubleshooting

Start with `blast doctor`. It prints a pass or FAIL line per check and exits
non-zero when something fails. When one agent does not quite work with your
seat, `blast fix <agent>` (blast 0.34.0 or later) checks that
agent and opens an agent that fixes it with you (see "When an agent does not
quite work").

- **"No router key found"**: run `blast login`, or set `HYAI_API_KEY`.
- **"The router did not accept this key"**: the key was revoked or rotated, or
  `HYAI_API_KEY` in your shell holds an old one. It wins over the stored key.
  A `hyr-` key only works on your own router and a `hyai-rt-` key only on
  HostYourAI; see "Your own router".
- **"No model is usable right now"**: nothing in your key's list is warm at this
  moment (more likely with an EU only key or a key with a model list). blast
  does not fall back to a cold model. Check `blast models` and try again later.
- **"your setting ... is not usable right now"**: your preferred model went
  cold. blast picked another one for this session and kept your setting.
- **The agent shows 0.00 as cost**: blast does not copy prices into the agent,
  because it would then calculate spend on its own. What you were charged is on
  your HostYourAI dashboard.
- **A model from your project's `opencode.json` is "not found"**: the project
  names a model that is not usable right now. Only usable models are declared.
- **macOS asks for keychain access**: that is the `security` command reading
  the entry blast created. Choose "Always Allow", or use `HYAI_KEYSTORE=file`.
- **The agent binary is somewhere unusual**: set `HYAI_AGENT_BIN` to its path.

Set `HYAI_DEBUG=1` for a stack trace on errors. Questions: the address is at
the end of `blast help`.

## Development

```sh
npm test
```

The tests use `node:test`, a temporary home directory and a small local mock
router. They need no network and no key. There are no runtime dependencies.
`npm run test:monorepo` runs the tests of the install scripts, which live in
HostYourAI's own repository next to this package and are not part of it.

From a checkout: `npm install -g .` in this folder.

Layout: `bin/blast.js` and `bin/hyai.js` (the two names, one program),
`src/cli.js` (dispatch), `src/commands/`, `src/models.js` (filtering and
choice, pure), `src/preferences.js` (the ordered model lists),
`src/keystore.js`, `src/settings.js`, `src/router.js`, `src/routers.js` (router
addresses and key prefixes, pure), `src/blast.js` (Blast seats),
`src/adapters/` (one module per agent).
