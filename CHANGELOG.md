# Changelog

All notable changes to hyai, the HostYourAI command line. Versions follow
[semantic versioning](https://semver.org). Update with:

    hyai update

or by hand (the flag is what npm 12 needs, an older npm ignores it):

    npm install -g --allow-remote=root https://hostyourai.com/cli/hyai-code-latest.tgz

`hyai doctor` tells you when a newer version is out.

## [Unreleased]

## [0.39.5] - 2027-01-01

### Fixed
- Thinking off is off in Pi. On a model that thinks when no level is named
  (the model of a Blast seat), `--thinking off` and the off level of
  `/thinking` still thought on every turn: Pi sends no level at off. Where the
  router lists `none` for a model, off now sends it and the turn answers
  without thinking. On any other model off sends nothing, as before.
- OpenCode's variant switch reaches the model. OpenCode sent no thinking level
  at any variant, because the model entry hyai wrote named none. A model the
  router names thinking levels for now has them as its variants (on a Blast
  seat: none, low, high, xhigh, max), and a level the model refuses is not
  offered. A model without levels gets nothing set.

## [0.39.4] - 2026-12-31

### Added
- The Claude Code status line on your own Claude login (`hyai run claude`)
  shows how much of your Claude subscription is used: the fuller of the week
  and session windows with its reset time, or when a Claude limit is reached
  and which model the request ran on. It reads the router's figures once a
  minute, also without a budget or team models, and never makes a request on a
  redraw.
- The agent question (the first sign-in on a machine, and `blast use`) offers
  OpenCode on a machine that has only Claude Code and Codex: one more row,
  "OpenCode, an open agent for any model: blast installs it now". Choosing it
  installs OpenCode's official release, checked against its SHA-256, in
  `~/.hyai`, and blast starts OpenCode from then on. Enter keeps the agent you
  have and installs nothing. Not on Windows, and not when Pi, OpenCode or
  Hermes is installed already. Before, blast offered OpenCode only on a
  machine without any agent.

## [0.39.3] - 2026-12-26

### Added
- `blast run --help` says where an agent's own options go: everything after
  the agent's name goes to the agent as typed, in every agent. For example
  `blast run claude --permission-mode plan` or
  `blast run codex exec --sandbox read-only "explain this repo"`. `blast help`
  has the same line under Agents, and the docs have a section "The agent's own
  options": what blast sets first, what happens when you name a model, and
  what a Blast seat stops.
- blast's own words for one launch (`--pay-as-you-go`, `--team-router`,
  `--seat-only`, `--private`) can stand before the agent's name:
  `blast run --pay-as-you-go claude`. After the name they work as before, and
  after `--` every word is the agent's.
- `blast run t3` gives HostYourAI Blast in the T3 Code app the Blast icon. T3
  Code does not show an icon on a provider like this one yet; when a version
  comes out that does, run `blast run t3` once more. An icon you chose yourself
  stays.

### Changed
- The line a Blast seat session prints about Claude Code's permissions names
  how to give your own mode: `blast run claude --permission-mode <mode>`, or
  `permissions.defaultMode` in your own Claude Code settings. Claude Code on a
  seat starts in accept edits with its sandbox, so everything outside your
  project asks; a mode of your own switches that off.

## [0.39.2] - 2026-12-25

### Added
- Your seat's one limit, requests a minute, in plain words. The start of a
  session and `blast doctor` say "Your seat sends up to N requests a minute.",
  and `blast whoami` shows "up to N requests a minute" on the seat's row. When
  a request meets a full minute, blast says once in the session "Your seat
  sends N requests a minute. The next one goes on when the minute has room.";
  your agent waits and tries again by itself. The number is the router's own,
  and nothing else is counted.

### Fixed
- Codex: your own Codex keeps its own default model. When you chose a model
  with `/model` in a session started by blast, Codex saved it as the default
  in your own `~/.codex/config.toml`, and plain `codex` then started on a model
  your own login does not have. When the session ends blast now puts the model
  and the effort saved with it back to what they were, and says so. Everything
  else in the file stays as it is. If an earlier session already left such a
  model there, the next start says how to get plain `codex` going again.
- `blast run --help` and `blast run -h` show what `run` takes instead of
  "Unknown agent".
- A name after `blast run` that is no agent gets the usage; it no longer
  advises changing the agent setting.
- `blast doctor` on a machine without any coding agent says how to install
  one (OpenCode, no npm needed) instead of failing on Claude Code.
- `blast run conductor` on a Mac without the app no longer says "Conductor
  requires macOS".

## [0.39.1] - 2026-12-24

### Fixed
- On a Mac, your own agent is no longer refused with "This address belongs to a
  blast session of another user" when `lsof` reports an error, or when it waits
  on a network drive that is slow to answer. blast now uses the answer `lsof`
  gives next to an error and does not let it wait on drives. When it cannot find
  out whose connection it is, it still refuses it, and says that it could not
  check.

## [0.39.0] - 2026-12-24

### Changed
- Bare `blast` starts Pi first when it is installed, then Claude Code, Codex,
  OpenCode, Hermes and T3 Code. Pi runs your seat's model as it is, with no
  vendor check or billing label on top. Your own choice still wins:
  `blast config set agent claude`.
- Claude Code on a Blast seat works without asking for every step. Auto mode
  needs a Claude model and Anthropic's own check, which a seat does not have,
  so every command stopped at "Auto mode can't check actions in this session".
  A seat session now starts in accept edits with Claude Code's own sandbox:
  edits and commands in your project run without asking, anything outside it
  asks. A permission mode of your own wins (shift+tab changes it), except auto
  mode, which cannot work on a seat. On Windows, and on Linux without
  bubblewrap, there is no sandbox: edits go without asking and commands ask.
- Claude Code on a Blast seat says it is your seat: the model reads "Blast
  seat: <model>" and the picker row "your Blast seat (prepaid)". Claude Code
  still writes "API Usage Billing" next to it for every sign-in that is not a
  claude.ai subscription; nothing turns that off, and a seat is not billed per
  token.
- The claude.ai connectors are off in a Blast seat session. Your own Claude
  login stays out of a seat session, so they could not load and only put a
  warning on top. A `disableClaudeAiConnectors` of your own wins.

## [0.38.0] - 2026-12-23

### Added
- Your Blast seat as a provider in the T3 Code app. On a Mac with the app,
  `blast run t3` asks once and adds HostYourAI Blast next to your own Claude and
  Codex, for the threads and projects you already have. T3 Code starts blast
  itself, with OpenCode as the agent: no second T3 server, no pairing, and no
  key in T3's settings. It runs on your seat or not at all. With a T3 Code that
  cannot do this, without OpenCode, or on a no, the separate environment is
  there as before.
- `blast run opencode acp`, OpenCode for an app that runs agents over the Agent
  Client Protocol: OpenCode asks before every command and file change, so the
  app decides by its own mode. Your deny rules and the plan mode stay as they
  are. When OpenCode does not load the plugin that does this, it runs no tool
  at all.
- `--seat-only`: a start that runs on a Blast seat or not at all, whatever
  `blast use` or `pay_as_you_go_fallback` say.
- `blast run omp` on a Blast seat. omp runs in a setup of blast's own (not your
  `~/.omp`) and talks to the seat relay: every role on the seat's model, every
  other provider your omp has switched off (blast asks omp for the list at each
  start), `--offline`, no project `.omp` folder or extensions, provider keys and
  omp's own variables out of its environment. `--smol`, `--slow`, `--plan`,
  `--preset`, `--api-key`, `--config`, `--profile`, `-e`, `--hook`, a flag blast
  does not know, omp's own commands (`commit`, `search`, ..., also behind a flag)
  and a session file of an omp profile stop the launch. So does a `.env` file that
  sets an `OMP_` or `PI_` variable that can move omp, such as `OMP_PROFILE`.
  So does a `bunfig.toml` that puts something in omp before it starts, such as a
  top-level `preload`.
  `-c` and `--resume` find the sessions of earlier seat runs. omp still reads
  keys from its own `.env` files: blast says so at the start; there is no sandbox.
- On a machine without a coding agent, `blast` offers to install OpenCode and
  goes on: its official release, checked against its SHA-256, in `~/.hyai`.
  Enter is yes; nothing is installed without it (Ctrl-D is a no), and blast
  asks for no root. Then the browser signs you in and your session starts.
  Before, `blast` ended there with a command to run by hand. A no, a pipe or
  a script still gets that command. The setup is the installer from
  hostyourai.com, asked for the agent only: blast takes it only whole, over
  https, follows no redirect to get it and runs nothing else in its place.

### Changed
- The installer ends with one line to paste, and it runs as it stands. In
  the terminal you installed from, blast is not on the PATH yet, so the line
  brings it along: `export PATH="<your home>/.blast/bin:$PATH" && blast`.
  From a terminal that has blast on its PATH it is `blast`. Before, the next
  step was `blast login`, which that terminal did not find.
- A Blast router that gives no answer to some of your agent's requests and
  answers others is left at the second answer that does not arrive. Until
  now any answer of a model between two such waits started the count again, so a
  router that still answered some requests (the small ones an agent sends
  next to a turn, or every other turn) kept getting the turns it never
  answered. Now one answer that did not arrive is forgotten only when a
  streamed answer arrived whole after it and a quarter of an hour has passed.
  A second one before that keeps the session directly at HostYourAI until it
  ends.
- An answer through the router that starts and does not arrive counts as the
  router failing: one that breaks off, and one that stops coming for a minute
  or longer until your agent leaves it or you stop it. The router is left
  alone for a minute or more and you read one line the first time; the second
  such answer keeps the session directly at HostYourAI, as above. Until now
  the start of an answer counted as the router working, so a router that
  broke every answer off kept getting every request. Your agent still gets
  such an answer as it came, and a request whose answer had started is never
  sent a second time.
- A turn that waits for an answer that never comes is counted also when a
  small request next to it failed first. Until now the two were one failure
  and the wait was lost, so the router kept getting the turns it never
  answered, with a longer rest between them each time.
- So is a router that takes a turn, stays silent for a minute or longer and
  then cuts the connection: until now that counted as a failure the router
  was only rested for, however often it came.
- A minute in which your agent does not read an answer that has come is not a
  silence of the router, and a stream with nothing in it is not an answer
  that arrived. Two answers that break apart are two, also when the second
  was asked for before the first broke. A test request that was on its way
  when a later answer broke no longer vouches for the router.
- Stopping a turn yourself while its answer still comes is nothing to report,
  as before.

## [0.37.0] - 2026-12-22

### Added
- `hyai run omp` and `blast run omp` start omp (oh-my-pi) on your own omp
  setup with the router added as the provider `hostyourai` for the session:
  on a key (pay as you go, a team router) and on your own endpoint
  (`blast login -e`). The router's thinking levels are offered where it names
  them, the start model is the router's main model, omp's own commands run as
  typed, and every request names omp and its version.

### Changed
- `hyai help` shows omp on the line of Pi's to stay one screen.

## [0.36.2] - 2026-12-22

### Changed
- A Blast router that takes your agent's requests and gives no answer no
  longer keeps getting them. A wait of a minute or longer for the start of an
  answer that ends without one counts as the router failing, also when your
  agent ended the wait itself (agents give a request a limit of their own,
  five minutes is common). After two such waits with no answer of a model
  between them, the session stays directly at HostYourAI until it ends. You
  read one line the first time. In 0.36.1 an agent that ended the wait itself
  was sent back to the same router after ten seconds, again and again.
- Only an answer to a model request shows that the router works again. A
  token count that comes back right, the test request's or your agent's own,
  no longer shortens the time the router is left alone.
- A request you or your agent stop early, before an answer started, is still
  nothing to report. When it happens again and again with no answer of a
  model between them, the router is left alone twice as long each time: ten
  seconds, twenty, forty, up to a quarter of an hour.
- Requests that were on their way at the moment the router failed count as
  one failure. The router is asked again after a minute; in 0.36.1 five such
  requests left it alone for a quarter of an hour.
- A test request that fails after a rest makes the next rest longer, like a
  failed request does: one minute, two, four, up to a quarter of an hour.
  0.36.1 asked every minute.
- A path the router answered 404 or 405 on stays at HostYourAI for a minute,
  two the next time in a row, up to a quarter of an hour, and no longer for
  the whole session: what answered may have been the door in front of a
  router that was restarting.
- `BLAST_INFERENCE_ENDPOINT` no longer keeps a session off the router once
  HostYourAI names it. A variable with an address blast does not send to, or
  one set where it is not read, is left aside with one line, and HostYourAI's
  own answer decides. Nothing is sent to the address that was left aside.

## [0.36.1] - 2026-12-21

### Changed
- On a Blast seat the model requests go through the Blast router
  (`blast.route.hostyourai.com`) when HostYourAI names it for your sign-in, in
  every agent: Claude Code, Codex, OpenCode, Pi, Hermes Agent, T3 Code and
  Claude Code with your own login next to the seat. The relay on `127.0.0.1`
  sends them there with your own key, the install's id and the session's
  name; the router sends each request on to HostYourAI, which checks the key
  and the seat as before. The router keeps one line per request (the start of
  your key, the model, tokens, time, status), never the text of a request or
  an answer.
- Before the agent starts, blast sends one free test request through the
  router (a token count: no model runs, nothing is counted on your seat). It
  shows that the router is open and reaches HostYourAI. When it does not come
  back right, the session runs directly at HostYourAI as before, and you read
  one line. An agent that cannot run on a seat stops before anything is sent.
- One request of your agent reaches HostYourAI once, never twice. During a
  session a request goes to HostYourAI directly after the router only when the
  router did not send it on: no connection could be made, or the router
  refused it at its own door (not open, full, too large, a path it does not
  have). Every other failure comes back to your agent as the error it is, and
  you read one line the first time.
- A router that fails does not hold a session. After a failure it is left
  alone for a minute, longer each time it fails again, and it gets requests
  again only after it answered a new test request; meanwhile the session goes
  on directly at HostYourAI. blast waits 330 seconds for the start of an
  answer through the router, which is longer than HostYourAI gives a model to
  start one; after that your agent gets an error and the next request goes
  directly.
- blast sends your key only to the Blast router of the place you signed in
  on: `blast.route.hostyourai.com` for hostyourai.com. No other address is
  used, also not another host of HostYourAI.
- `BLAST_INFERENCE_ENDPOINT=https://blast.route.hostyourai.com/v1` in your
  shell sends a seat session through the router before HostYourAI names it,
  under the same rule, and the start says so. It is read from the environment
  blast was started with, never from a file, only for a sign-in at
  hostyourai.com, and it is not passed on to your agent.
- The model list, telemetry, the seat lookup and the end of a session go to
  HostYourAI directly, as before. A pay as you go session is not sent through
  the router.

## [0.36.0] - 2026-12-21

### Added
- `blast use` chooses how blast starts on this machine: one numbered list of
  your seats on your HostYourAI sign-in (your own and the ones given to you),
  one line per plan with the model it runs today and how many are free, pay as
  you go there, every team router you signed in to, and your own endpoint.
  Seats you handed out to someone else are counted in one line, not offered. `blast use <number>` picks one. The
  choice is blast's: `hyai` keeps its own sign-in.
- `blast use` is the one place for what blast starts: where, which agent and
  which model. On a terminal it asks each only when there is more than one
  answer (the agents installed here; on a seat the plan decides the model, else
  "Best available" first, then at most five models your key can use now and
  Autopilot), Enter keeps what is there, and one line ends it: "blast starts
  Codex CLI on your Blast Pro seat at HostYourAI (Kimi K3). Change: blast use".
  The answers are the `agent` and `model` settings, so `blast config` shows
  them.
- The first sign-in on a machine (`blast login`, `blast setup`, or `blast`
  without a key) asks those questions once, then goes on. Never without a
  terminal, in CI, when `blast run <agent>` names the agent, or for what your
  organisation's settings decide. A machine signed in before gets one line
  once: "New: blast use chooses the seat, agent and model blast starts."
- `blast setup` on a machine that is signed in asks them too, and its next
  steps name `blast use`.
- `blast whoami` says where blast starts and why on a `start` line.

### Changed
- Every `blast` start says in one line which agent runs where, ending in
  "change with blast use", for example "Claude Code on your Blast seat
  (DeepSeek V4.1 Flash) at HostYourAI · change with blast use". A choice that
  is no longer there (a seat that ended, a router you signed out of) is dropped
  once with a line that says so.
- `HYAI_BASE_URL`, `HYAI_API_KEY` and IT's settings still decide over a choice,
  and the start and the list say so.
- A seat is named in the router's own words, for example "Blast Pro seat (Kimi
  K3)", also with several seats on one account.
- `blast config` shows the agent a plain `blast` starts (the first installed
  when none is set), not hyai's default, and `blast config set agent` refuses
  an unknown agent with the list; `blast doctor` checks that same agent.
- The Blast logo also shows in a narrow terminal, such as a terminal pane in
  an editor: a third, narrower script of 8 lines from 47 columns, so only a
  terminal under 47 columns gets the word.

## [0.35.1] - 2026-12-21

### Security
- The Blast installer brings Node 26.15.1, which fixes CVE-2026-143945, a critical
  hole in `JSON.parse` in every Node 26 before it (nodejs.org, 17 Dec 2026).
  Installs on the older Node get it with `blast update`, which also runs the
  installer when only its Node is newer; the old Node is removed.

### Changed
- With a Blast seat, `blast` starts on the seat, also when the active sign-in is
  your company's own router (from `hyai login --router ...`). That sign-in stays
  the active one for `hyai`, and `blast --team-router` starts there on purpose.
  `HYAI_BASE_URL` or `HYAI_API_KEY` in your shell, and IT's settings, still
  decide.
- Every `blast` start on a team router says in one line which of the two runs
  and why, and how to get the other one.
- On a team router that allows your own Claude or ChatGPT login, the start says
  which account runs and that it pays, instead of "so it starts there".

## [0.35.0] - 2026-12-20

### Added
- `hyai run claude-desktop` and `blast run claude-desktop` open Claude Desktop on
  the router, on a Mac, next to your own Claude and with chats and settings of its
  own. It runs the Claude models your router holds a key for, and says so when
  there are none. The team's approved MCP servers come along.
- `hyai run deepseek` and `blast run deepseek` start DeepSeek Harness on the router,
  in the browser or with `headless` for one task.
- `hyai run conductor` and `blast run conductor` start Conductor on the router, on a
  Mac, with Claude Code and Codex.
- `hyai budget` and `blast budget` show what is left per model and when it resets,
  when your router has a budget for you, your key or your team. Claude Code and Pi
  show it under the prompt; other agents print it once at the start.
- `hyai config set subagent_models on` lets subagents in Claude Code and Codex choose
  one of your team's models, for example a cheaper one for a small job.
- Device management: IT can set the router, the team and the agent on every machine
  with one file, and lock them. `hyai config` and `hyai doctor` show what is managed.
  See "Device management for IT" in the README.

### Changed
- Each sign-in remembers the router it belongs to. With `HYAI_BASE_URL` on another
  router, hyai no longer sends your stored key there: it stops and says where to
  sign in. A key in `HYAI_API_KEY` works as before.

### Fixed
- `hyai run codex` on your own ChatGPT login no longer takes `gpt-oss-120b`
  for one of OpenAI's own models because of its name. It is an open model,
  and it runs on your router.
- `hyai run codex` on your own ChatGPT login refuses to start when Codex's
  `chatgpt_base_url` points at the router's own address. With that setting,
  Codex 0.165 and later send every turn to the workspace address ChatGPT
  names for your account, past the router and with your router key. The
  message names the file or the `-c` setting to remove. A profile
  (`-p name`), a key in quotes and the short `-cname=value` count too. Codex's default
  (chatgpt.com) was never affected: checked on Codex 0.165.0, 0.177.4, 0.178.0
  and the Codex desktop app's 0.178.0-alpha.5, every turn, compaction and
  image stays on the router.
- `--private` always means private. When the router did not say whether your team has
  a Board, hyai started the session without keeping it off. It now asks the Board, and
  does not start when there is no answer.
- `hyai update` works on a machine where `blast` came from its own installer.
  npm refused the update there because the name `blast` was taken
  (`EEXIST`). hyai now replaces its own folder and leaves that `blast` alone;
  update that one with `blast update`.

## [0.34.0] - 2026-12-20

### Added
- `hyai run chatgpt` and `blast run chatgpt` open the ChatGPT desktop app on the
  router, on a Mac: ordinary chats and Codex, next to your own ChatGPT, with chats
  and settings of its own. No OpenAI account needed. The team's approved MCP
  servers come along.
- `hyai chatgpt import <export.zip>` turns your ChatGPT data export into a folder
  of text files on your own machine, so the app can search your old chats.
- `blast fix <agent>`, for an agent that does not quite work with your seat
  (claude, codex, opencode, pi, hermes or t3). blast checks it, one line per
  check: installed and answering with its version, your sign-in, your seat on
  this machine, blast's own settings, the config blast hands the agent (the
  router, the seat's model, its context window, and no key in a file), and
  one short request on your seat. It repairs what is its own: a key file other
  users could read, a saved model that is not on your seat, a key HostYourAI
  refuses (you sign in again in the browser). Then it opens a coding agent on
  your seat with a task that holds what it found: the same agent when it can
  start, else Claude Code, Codex, OpenCode or Pi. That agent looks at the
  agent's own settings with you, changes a file only after you agree and
  keeps a backup, and checks the result with one request. `--with <agent>`
  picks the agent that helps. Without a terminal it only checks.
- Fix my setup on the Blast page opens `blast fix <agent>` in a terminal on
  your computer, through a `blast://` link that blast sets up once on a Mac or
  a Linux desktop, the first time it starts a session there, and says so. The
  link names only the agent, and blast asks before it checks anything.
  `blast link off` removes it, `blast link on` sets it up again,
  `BLAST_NO_LINK=1` keeps it from being set up. `blast doctor` says whether it
  is on.

### Fixed
- One failed answer from your router at the start no longer costs the session your
  team's MCP servers: hyai asks once more, and says so when that did not help.
- In ChatGPT and Codex the first question of a chat waits up to 10 seconds for the
  tools of your team. Codex gave up after one second, so one slow server left the
  first answer without any of them.
- On a Blast seat, a busy answer from the router whose body stalls halfway no
  longer keeps your agent waiting without end: after 30 seconds blast gives up
  on it, closes the request and your agent gets an error it can retry.
- The browser sign-in no longer tells you to choose a team on HostYourAI,
  where the page asks for none; on a router of your own it still says to
  choose the team when the page asks.

## [0.33.0] - 2026-12-18

### Added
- Bare `blast` goes from nothing to a session: without a key it signs you in
  in the browser first (the key is named "blast on <your machine>"), then
  starts. The agent is the one you chose (`blast config set agent <name>`),
  else the first one installed of Claude Code, Codex, OpenCode, Pi, Hermes
  and T3 Code. With none installed, one line says how to get one. Without a
  seat nothing starts: an account with no credit gets one line from
  HostYourAI on how to get a seat, one with credits the line on how to start
  pay as you go on purpose. `hyai` is unchanged.
- Your own endpoint: `blast login --endpoint <url>` (or `-e`) points sessions
  at any OpenAI-compatible endpoint, a local Ollama for one. A key is optional
  on this machine and kept per endpoint, the HostYourAI key never goes there
  (a HostYourAI key is refused as an endpoint key), and there is no seat and
  no telemetry. OpenCode, Pi, Hermes, Claude Code and Codex run on it.
  `blast login` without flags goes back to HostYourAI.
- One seat, one machine: the seat lookup and every request on a Blast seat
  name this install with a random id (`x-blast-machine`, kept in the config
  folder), also with telemetry off, so HostYourAI picks the seat this machine
  already holds. When the seat is in use on another machine you read one
  line, once: "This seat is in use on another machine. One seat runs on one
  machine; the other machine stops in a day." When HostYourAI refuses this
  machine (409 `seat_one_machine`), or the seat ends during a session (402
  `seat_ended`), the session stops with one line (how to move the seat, or
  HostYourAI's own message); it never goes on pay as you go.
- When Blast moves your plan to another model, the session start says so once:
  "Blast now runs X (was Y). What changed: hostyourai.com/blast/changelog".
- The launch profile for Claude Code on the router: gateway hint headers on,
  the attribution header off, so the router can tell the kinds of work apart
  and reuse your cached prompt. Your own Claude traffic in a session on both
  lanes keeps its attribution.
- Tool output budgets (`tool_budget`): Bash output up to 12000 characters and
  MCP output up to 8000 tokens in Claude Code, tool output up to 4000 tokens
  in Codex, 1000 lines or 16 KB in OpenCode 2. On by default for Blast seat
  sessions while it is measured; `hyai config set tool_budget on` or `off`
  decides it yourself.
- On a busy seat a turn waits instead of being dropped: Claude Code's retry
  watchdog waits up to 15 minutes, OpenCode 2 compacts before the next turn.

Every one of these keeps a value you set yourself, in your shell or in the
agent's own settings, and says what it did in one line at the start.

### Changed
- A seat holder never runs pay as you go by accident. When the seat lookup
  fails (no network, the router busy, a 403, an answer that names no seat),
  the session says so and does not start; it used to go on pay as you go. The
  same when the seat names no model or its model is not on your model list
  right now, when a saved `model` or `small_model` is not the seat's, and when
  the agent is told another model (`--model`, `-c model=`, a Claude subagent
  model from the shell), or an argument sends it to another provider
  (Codex's `--oss`, `-c model_provider=` or a provider table in any form,
  `--provider` for OpenCode and Pi, OpenCode on a server of its own with
  `--server` or `--attach`, Codex launch arguments in T3 Code, also in a T3
  data directory you named). Pi inside T3 Code is off on a seat (an empty
  agent directory for the session), T3 Code's app gets no pay as you go
  providers for a seat holder, and agy, which cannot carry a seat yet, starts
  with one only pay as you go. On purpose: `--pay-as-you-go` once. The stored
  `pay_as_you_go_fallback` counts only where there is no seat: never when the
  seat cannot be looked up or Blast does not answer for the key, and never
  for a seat holder. `blast --pay-as-you-go` works as a start of
  its own, and the flag moves under Advanced in `blast help`.
- On a seat every request runs on the seat's model. The agent talks to a
  relay on `127.0.0.1` that holds your key (the agent gets a token for the
  session) and sends on only requests for the seat's model; any other gets
  one line instead, and only the model APIs, the model list and telemetry:
  any other path of the router is answered on your machine. Your key reaches
  no agent under any name, nor the agent's version check. OpenCode keeps a
  project's `opencode.json` except for the provider and the models, which are
  pinned on a seat. Pi stays on the seat's model: `--continue` or a pick in
  `/model` on another provider moves back to the seat, and a request that
  would still go elsewhere is stopped. A machine of your own and Autopilot
  are no part of a seat session.
- Claude Code on a seat no longer starts on your own Claude login because one
  is on this machine: `BLAST_OWN_LOGIN=1` adds it next to your seat.
- A busy seat (`in_line`) is waited on by the relay as the router asks, so
  the agent sees no error; a seat that keeps answering that it already runs
  another agent stops the session with HostYourAI's message instead of a
  retry loop. An agent that hangs up closes its request to the router, also
  while it waits in line; an agent that ignores the stop is ended after ten
  seconds.
- Every request the relays send carries a W3C `traceparent`: the agent's own
  or a new one, on your own Claude login too.
- The slow lane texts are gone. When a box is busy you
  read one line, "Busy right now, you are in line.", at the start and while
  you work (at most once a minute, the start included), and the agent waits
  as the router asks. A busy answer reaches the agent whole, however long,
  and one that breaks off ends the request so the agent asks again.
- Your HostYourAI key stays at HostYourAI: it is checked against the router
  before the first request, a session on your own endpoint starts from a clean
  environment (no router variables, no telemetry, no key of ours) and gets its
  key as `HYAI_ENDPOINT_KEY`, and a pasted `Bearer ...` value is taken as the
  key itself. Every launch writes its agent files under a name of its own, so
  two sessions started at once never read each other's.
- `login --use` stops using your own endpoint, also when the sign-in you pick
  was the active one. `logout` on an endpoint signs out there: its key is
  removed and sessions start at your router sign-in again, which stays.
- No error repeats a secret: an address with a password, `--key=<value>` or
  `hermes --api-key <value>` is named, never shown. A router or `base_url`
  address with a user or password is refused.
- An `endpoints.json` that cannot be read is no longer taken as empty: a
  session stops with one line, and the next `login --endpoint` keeps it aside
  as `endpoints.json.broken-<time>` and says so.
- The browser sign-in only starts on a complete answer (a code to show, a
  lifetime and interval above zero) and stops polling when the code expires.
  It opens only with a terminal for input, output and errors, so
  `blast | cat` gets the line on `blast login`.
- `blast -c` continues in Codex too (`codex resume --last`).
- Under `blast`, every hint to start a session says `blast` (after a sign-in,
  in `blast doctor`, `blast models` and `blast config`), no longer
  `blast code`; `blast run <agent>` picks an agent. `hyai` keeps `hyai code`.
- T3 Code: refreshing HostYourAI in the app keeps the environment entries you
  set there, your own values for the launch profile included. A Codex tool
  output limit you set in a profile or as a quoted key, and an OpenCode
  setting in any of its global config files, stay yours.
- The plan's model switch line is said once a session actually starts: a
  launch that stops before that leaves it for the next one. The install id
  file is made readable only by you when it was not.

## [0.32.1] - 2026-12-18

### Changed
- The README on GitHub opens with the Blast logo and shows what `blast --help`
  looks like in a terminal. The command line itself is the same as 0.32.0.

## [0.32.0] - 2026-12-18

### Added
- A download link that stays: https://hostyourai.com/cli/blast/blast-latest.tgz
  is always the newest release, with `blast-latest.tgz.sha256` next to it. The
  README's Download part lists it with the one-line installer and the source
  on GitHub (https://github.com/hostyourai/blast, MIT).

### Changed
- `blast` shows the real Blast logo: the Blast script of the site, the outline
  of the neon sign, in terminal pixels, Blast pink at the top fading lighter
  down, on a terminal that takes colour. A terminal with 256 colours gets one
  flat pink, a narrow terminal a smaller script or the word, `NO_COLOR` and
  `TERM=dumb` the pixels without colour, and a pipe nothing.
- `blast help` is Blast's own page: `blast` to start, `blast login` to sign in
  in the browser, every agent, then your account, and keys and routers under
  Advanced. Headings in the Blast pink, descriptions dim, one column.
- A `blast` session on a colour terminal starts with the logo and three aligned
  lines (agent, model, router); the notes under them are dim and wrap at the
  terminal's width without cutting a command in two. A pipe, `NO_COLOR` and
  `hyai` print the lines exactly as before.

## [0.31.0] - 2026-12-17

### Added
- Antigravity CLI (`agy`) support via `hyai run agy`:
  - Personal Google Account passthrough mode starts a local loopback relay attaching `x-hyai-key` and points `CLOUD_CODE_URL` at the router's `/v1/agy` passthrough endpoint while preserving the user's OAuth token.
  - Router-model mode (when own Gemini is off, EU-only is enforced, `--router` is set, or `--model` names a router model) points `GOOGLE_GEMINI_BASE_URL` at `<router>/v1/gemini`, passes the router key via `GEMINI_API_KEY`, and sets session-only `--settings '{"modelProvider":"gemini"}'` without touching `~/.gemini/antigravity-cli/settings.json`.

## [0.30.0] - 2026-12-16

### Added
- Your own Claude and your Blast seat in one session: with a seat and a Claude
  login of your own (subscription or Anthropic key), `blast run claude` starts
  Claude Code on your own account with your seat's models added to `/model`.
  A Claude model runs on your Claude account, a seat model on your seat. When
  your Claude usage limit is reached, the session goes on on your seat's fast
  lane until the limit resets; the status line says which lane you are on.
  Your Claude login never goes to HostYourAI and your HostYourAI key never goes
  to Anthropic: a relay on 127.0.0.1 sends each request to one of the two.
  `BLAST_OWN_LOGIN=0` keeps a session on the seat only.
- `blast` shows the Blast logo on a terminal (help and the start of a
  session); a pipe, `NO_COLOR` or `TERM=dumb` get plain text.

### Changed
- `blast login` signs in at hostyourai.com, also when `hyai` was signed in at
  a team router. `--router` and `HYAI_BASE_URL` still choose another address;
  `hyai login --use <n>` switches `hyai` back to a team router.

## [0.29.0] - 2026-12-16

### Added
- hyai has a second name, `blast`: the same program. With a Blast seat, a
  session started with `hyai run` or `blast run` runs on your seat in every
  agent (Claude Code, Codex, OpenCode, Pi, Hermes, T3 Code), starts on the
  seat's model, and gives the seat back when it ends.
- The Blast installer (`curl -fsSL https://hostyourai.com/cli/blast/install.sh | sh`,
  the command on the Blast page) installs this program under the name `blast`,
  on a Node of its own in `~/.blast`. It replaces an install of the older
  blast in place; that blast's own `blast update` gets there too. Sign in once
  more with `blast login`. In that install `blast update` runs the installer
  again, checked against its SHA-256.

### Changed
- A session on a Blast seat lists the seat's model only: what your seat
  covers. A machine of your own and a model you set yourself stay on the
  list. Every model, pay as you go from your credits with the same key:
  `blast run <agent> --pay-as-you-go` (or `hyai run`).

## [0.28.1] - 2026-12-13

### Fixed
- The HostYourAI look on OpenCode (the cloud, the name, the footer without
  OpenCode's version) now also shows when hyai is installed with npm, which
  is how everyone installs it. OpenCode skips a logo plugin that sits under
  `node_modules`, so 0.26.0 to 0.28.0 showed plain OpenCode. hyai now hands
  OpenCode a copy in its own cache folder (`~/.cache/hyai/opencode/brand`).

## [0.28.0] - 2026-12-13

### Changed
- The HostYourAI cloud on OpenCode's home screen is a solid, three-row mark with a dark smile cutout.

### Added
- hyai says when a newer version is out. At the start of a session (`hyai`,
  `hyai run <agent>`) on a terminal it prints one note with the new version,
  yours, and the command: `hyai update`. It looks once a day, at
  https://hostyourai.com/cli/latest.json, also when you use a router of your
  own; the look sends no key and nothing about your session. When it cannot
  look (offline, no answer within a second and a half) the session starts as
  usual and hyai tries again the next day. Scripts and pipes see no note.

## [0.27.0] - 2026-12-13

### Added
- Your team's MCP servers come with every session on a team router that has
  them: `hyai run claude`, `hyai run codex` and `hyai` (OpenCode) add the
  router's one MCP address (`/v1/mcp`) to the agent for that session, with
  your own key, and write nothing into the agent's own config. Codex and
  OpenCode inside `hyai run t3` get it too. Pi, Hermes and Claude Code inside
  T3 take no MCP server for one session: hyai says which address to add.

## [0.26.0] - 2026-12-09

### Added
- The one-line install needs nothing on the machine first. Without a Node 20
  or newer with npm, hyai gets a Node of its own: the official build from
  nodejs.org, checked against a SHA-256 written in the installer, in
  `~/.hyai`, used by hyai only. A Node you already have is left alone.
- OpenCode comes with hyai: when no OpenCode on the machine starts, the
  installer puts OpenCode's official release program in `~/.hyai/opencode`,
  checked against a pinned SHA-256. `hyai run opencode`, `hyai doctor` and
  `hyai run t3` use it when there is none on your PATH; one you install
  yourself comes first. npm is no longer involved in OpenCode, so a company
  registry without `opencode-ai` or `ignore-scripts` no longer leaves you
  without an agent.
- `hyai update` updates a hyai that lives in `~/.hyai` in place, without npm.

### Changed
- The command hyai prints when OpenCode is missing starts with the one-line
  install, which needs no npm.
- `HYAI_INSTALL_ALLOW_SCRIPTS=0` is gone with the npm install of OpenCode;
  `HYAI_INSTALL_OPENCODE=0` installs no OpenCode at all.

## [0.25.0] - 2026-11-30

### Added
- `hyai run pi` starts Pi on your own setup: your `~/.pi/agent` with its
  extensions, MCP servers, settings, logins and sessions. hyai adds the
  router for that one launch through an extension file in its own cache,
  removed when Pi exits; the key is in no file. Your own `--model`,
  `--provider` and Pi's own commands are left alone.
- `hyai run hermes` starts Hermes Agent on the router, on your own
  `~/.hermes`, with nothing written there. A relay on 127.0.0.1 adds the
  router key for the session, so the key never reaches Hermes; it serves
  only your own user's connections. Hermes's own commands run as
  `hermes <cmd>`.
- A resume line: when Claude Code, Codex or Hermes exits, hyai prints how
  to come back to that session through the router (`hyai run claude
  --resume <id>`, `hyai run codex resume`, `hyai run hermes --resume
  <id>`). The command the agent prints itself starts without the router.
- The router key has a file of its own: `~/.config/hyai/auth.json` (0600).
  `config.json` holds settings only, so it can go into dotfiles while the
  key comes from a secret store. A key in `config.json` from an earlier
  version moves by itself on first use. A linked `auth.json` is read, never
  written through.
- `hyai capacity`: the load and speed of your own GPU box now, in plain
  measured figures (running and waiting requests, KV cache, first token and
  tokens per second now and on a quiet box, the ceiling over 7 days, what a
  new request gets). `--json` and the exit codes carry a verdict for
  scripts, `--wait` waits until there is room. A line the router has no
  figure for says `not measured yet`.
- `hyai login` signs in through the browser on a router of your own: it
  opens the approval page with a short code, you approve and choose the
  team, and hyai stores the key the router makes. A router without browser
  sign-in, hostyourai.com among them, gets the paste prompt as before;
  `--key` always pastes. Every router and team you sign in to is kept:
  `hyai whoami` lists them, `hyai login --use <number or name>` switches.
- `hyai run claude` says at the start when your organisation's managed
  settings keep the router's models out of `/model`, and `hyai doctor`
  prints the exact lines an admin has to add, and where. Settings delivered
  from the claude.ai admin console are read too.

### Changed
- OpenCode opens in the HostYourAI look: a three-row cloud mark directly above
  the "HostYourAI" text title in indigo, in place of the opencode logo on its home screen.
  The logo has no version line, and OpenCode's version left the footer;
  `hyai doctor` and `opencode --version` still give version information.
  It has a HostYourAI theme (ink and paper
  with the indigo accent, dark and light). A theme you set in OpenCode's own
  `tui.json` stays yours, and a session started with `OPENCODE_TUI_CONFIG`
  set is left as it is. Checked against OpenCode 1.18.31.
- On a team route the line under the prompt reads "Acme Router" instead of
  "Acme Acme".

### Fixed
- The one-line install failed on npm 12 ("EALLOWREMOTE") and left an
  OpenCode that did not start. The installer now works on every npm from
  10 to 12, starts hyai and OpenCode at the end to check them, and says
  which one failed if one did.
- The command hyai prints when OpenCode or Claude Code is missing now works
  on npm 12.
- A managed Claude Code picker that lists all of the router's models is no
  longer reported as a conflict.
- `hyai run claude` inside another hyai Claude Code session no longer sends
  the outer session's launch token to the router.
- `hyai doctor` no longer says "All good." under its own warnings.
- Every Pi version shows as Pi in the router, so its reasoning effort is
  fitted too.
- A session on Autopilot (`hyai/auto`) takes the context window the router
  states for it. The row used to carry none, so Pi assumed 131,072 tokens
  and compacted early on a model that serves 262,144, and Claude Code and
  OpenCode sized the session by their own default. Needs a router that
  states the window (a router from 29 Nov 2026 on); an older router changes
  nothing.

## [0.24.1] - 2026-11-24

### Fixed
- `hyai login` sent everyone to `hostyourai.com/app/api-keys` for a key, also
  on a router of your own, where no such key exists. It now names the My
  account page of your router (for example
  `https://acme.route.hostyourai.com/ui#/account`), with `--router` and when
  that router is the one you logged in to before. Plain `hyai login` on
  HostYourAI says where the key of an own router is. The "router did not
  accept this key" messages point at the same page instead of "your router
  admin".

## [0.24.0] - 2026-11-24

### Added
- A session in a folder that is not one of your team's repositories is no
  longer put on the team board by itself. `hyai run` tells you so and where
  to answer (the Board page of your router): share the folder with the team
  or keep it off. Until you answer nothing of the session is read. On a
  terminal `hyai run` asks you right there, before the agent starts.
- Your card on the team board says where in git your session is: worktree
  folder, branch and the branch it started from, commit, ahead and behind,
  uncommitted files. hyai sends these facts, never a commit message or a
  path, and updates them after a commit or a checkout.
- On the team board, files your agent changes through a shell command (sed,
  a formatter, a generator) now show on your session's card too. After a
  shell command hyai asks git which files differ and sends the new names,
  never the command. If a colleague's session is changing one of them, the
  agent is told once.
- Shared context for a team. On a team router whose team switched it on, a
  session started with `hyai run` shows on the team's Board page: hyai opens
  a card (who, which agent, which repository and branch), shows you what
  colleagues' agents are doing in the same repository before the agent
  starts, and closes the card when the agent exits. The agent is given
  nothing for it, no tool and no instruction: the router fills the card from
  the session's own requests and tells the agent about its colleagues in
  those same requests. hyai sends where the session runs, never what it is
  about. `hyai run <agent> --private` keeps a session off the board.
- Claude Code on your own Claude login now hears its colleagues during the
  whole session, not only at the start. The router passes those requests on
  unchanged, so `hyai run claude` gives the session two hooks of Claude
  Code's own: each time you write to the agent it is told what colleagues
  are doing in the repository, what ended there in the last days and any
  note a colleague sent from the Board; and before it changes a file a
  colleague's agent is changing, the edit is held once so the agent tells
  you and you decide. Say go ahead and the same edit goes through. The hooks
  send the router the kind of moment and, for an edit, the file's path in
  the repository: never what you typed or what goes into the file. They are
  set for that one session in hyai's own settings file; your own
  `--settings` win, and then the agent is told once at its start as before.
  Codex is told once at its start: it runs a hook only after you trusted it
  in Codex itself.
- Codex on your own ChatGPT login names its launch to the router, so its
  requests fill the card `hyai run` opened instead of a second one.

## [0.23.0] - 2026-11-23

### Changed
- Claude Code's `/model` on the team's models reads as a list of models: a row
  is titled with the model's name (`GLM 5.3 Flash`), followed by the id that
  `--model` takes, where it runs and its window (`1M context`, not `1049k`).
  On a team's own router a row says "your team's router" instead of
  "HostYourAI router", and every model is listed once.
- A model you put in `/model` yourself (`modelPicker` in your own
  `~/.claude/settings.json`, or `ANTHROPIC_CUSTOM_MODEL_OPTION`) stays there,
  under the team's rows. Your settings file is read, never written.
- A `CLAUDE_CODE_MAX_CONTEXT_TOKENS` you set in the shell yourself is kept.

### Fixed
- The Default row of `/model` no longer names a model with a smaller window
  as a `[1m]` variant, and picking it no longer runs the session on a
  million-token window the model does not have (Claude Code 2.1.330 showed
  `gpt-6-luna[1m]` for a 200k model and stopped compacting in time). A
  session that can reach a Claude model (a team row, a row of your own, or
  `--model`) is left as it was, so that model keeps its own window.
- `hyai run claude --model <team model>` starts the whole session on that
  model: its own context window, and subagents and the Default row on it too.
  Before, they stayed on the configured model, with that model's window.
  The `--model` is read the way Claude Code reads it: the last one counts,
  and text handed to another option or after `--` is never taken for one.
- Llama 3.3 70B is left out of the agents also when the router lists it
  under its publisher (`meta-llama/Llama-3.3-70B-...`). It calls tools but
  repeats a failing edit without end; before, only the id without a
  publisher was left out. It stays in `hyai models`.

## [0.22.0] - 2026-11-19

### Security
- `hyai update` reads releases only from hostyourai.com (and its other own
  hosts). Before, a `base_url` on another host whose path ended in
  `/api/v1` could announce, and serve, the package hyai installed.
- The router key goes along with telemetry only to the router itself. A
  `telemetry_url` of your own no longer receives it, and has to be https
  (plain http only on localhost); otherwise telemetry is off for the session
  and hyai says why.
- On the team's models Claude Code and Codex talk to the router only:
  Claude Code's own traffic to api.anthropic.com (event logging, update
  checks) is switched off on every router launch, and Codex's metrics no
  longer go to OpenAI's analytics when telemetry is off.
- Text from the router (model names, a route's name, the account) is printed
  without escape sequences or control characters.
- The voice relay for Codex refuses oversized call requests and gives the
  router 30 seconds; a launch token or voice path that does not fit the
  router is not used.

### Added
- A session notice: when your team or company sets one on its router,
  `hyai`, `hyai run claude`, `hyai run codex`, `hyai run opencode` and
  `hyai run t3` show it before the tool starts, for example where the
  session's data goes. When the team asks for it, you press Enter once to
  start; without a terminal the notice goes to stderr and the tool starts.
  hyai keeps the last notice, so it still shows when the router is briefly
  out of reach.
- `hyai doctor` fails when your router key sits in a config file other
  users on the machine can read, with the `chmod` that fixes it.

### Fixed
- `hyai run codex`: a model whose router gives no context window (a model on
  your own OpenAI or Anthropic contract) no longer shows Codex's built-in
  window in `/model` as if it were the model's.

## [0.21.0] - 2026-11-19

### Added
- `hyai whoami` and `hyai doctor` read Claude Code's managed settings (the
  file your company's MDM installs) and name each setting that works against
  `hyai run claude`: a model picker that replaces the team's models, an
  `availableModels` list without them, `apiKeyHelper`, `ANTHROPIC_*`
  variables, a console login or a fixed model. Managed settings always win, so
  your team admin finds a fitting snippet in Control (Team, Setup).

## [0.20.0] - 2026-11-17

### Added
- `hyai config` starts with what your router says: account, team and role,
  route and key (name and prefix, never the key). Below it, under "Settings
  on this computer", the local settings as before.
- `hyai whoami` shows only that block, plus the router address.
- `hyai doctor` names the key's team, key and route on a router of your own.

### Changed
- `hyai config` marks a `model` setting that does not start: the router does
  not serve it, it is not usable right now, or the team's route picks the
  model. It says what starts instead and how to clear it.

## [0.19.0] - 2026-11-16

### Added
- `hyai run pi` starts [Pi](https://pi.dev) on the team's models, on an agent
  directory of hyai's own per router (`~/.local/share/hyai/pi/<router>`); your
  own `~/.pi/agent` is left alone. The key travels in the environment only.
- `hyai run t3` adds a third provider to the T3 Code app when Pi is installed,
  **HostYourAI (Pi)**, on T3's own Pi driver; T3 lists the team's models from
  Pi. When hyai runs its own T3 server, T3's Pi runs on the team's models too.

## [0.18.0] - 2026-11-16

### Changed
- `hyai run t3` on a Mac with the T3 Code desktop app asks once to add
  HostYourAI to that app: two providers, HostYourAI (Claude Code) and
  HostYourAI (Codex), with the team's models, next to your own Claude and
  Codex, also while the app is open. Your router key is then stored in T3's
  settings file (`~/.t3/userdata/settings.json`, readable only by you), which
  hyai says before it asks. Running it again refreshes the models.
- On no, `hyai run t3` hands its own T3 server to the app with a one-time
  pairing link instead of opening a browser tab. Arguments after `t3` (such
  as `serve`) go to T3 as before, and `HYAI_T3_APP=browser` keeps the browser
  tab.

## [0.17.0] - 2026-11-16

### Added
- Voice dictation (`/voice`) in `hyai run claude` on your team's models. It is
  transcribed by your team's speech model through the router (HostYourAI's EU
  speech models on a team router that uses them), within the team's EU only
  rule and model list, and each dictation shows as one row in the router's
  Logs. Nothing you say goes to Anthropic. hyai runs a small proxy on your own
  machine for the session that hands Claude Code's dictation to the router and
  keeps every other call for api.anthropic.com on the machine. It starts when
  voice is on in Claude Code (or with `HYAI_VOICE=1`; `HYAI_VOICE=0` keeps it
  off) and the router supports it; otherwise the session starts as before and
  says once why voice is left out.
- `hyai run t3` starts [T3 Code](https://github.com/pingdotgg/t3code) with
  Claude Code, Codex and OpenCode inside it on the router, each set up the way
  `hyai run claude`, `hyai run codex` and `hyai` set it up. Claude Code and
  Codex are decided one by one by your team's route: your own login where it
  is allowed, the team's models otherwise. The team's models show in T3's
  model picker. T3 runs on a data folder of its own
  (`~/.local/share/hyai/t3`), so a T3 app you already use stays as it is.
  On the team's models T3's picker shows only the team's models (its own
  Claude and OpenAI models are hidden there, and show again on your own
  login), OpenCode is switched on, and T3's own ChatGPT connection counts as a
  Codex sign-in.

### Fixed
- Claude Code on your team's models: a subagent or custom agent with
  `model: sonnet` or `model: opus`, and the "Default (recommended)" row in
  `/model`, now run on the session's team model instead of failing with
  "model not found". hyai points Claude Code's sonnet and opus slots (and its
  subagent model, unless you set one) at the team's model; on your own Claude
  login nothing changes. Also inside `hyai run t3`.
- Codex on your team's models no longer loads the ChatGPT apps (search,
  sites, spaces): they called OpenAI on your own ChatGPT login, outside the
  router and its Logs and around EU only, and their tools made every turn
  about three times as large. On your own ChatGPT login they stay. Also inside
  `hyai run t3`.
- Codex voice (`/voice`) now opens its control socket through your router, on
  both launches. On your own ChatGPT login the router relays it to OpenAI
  without your router key, which Codex used to send along to OpenAI. On the
  team's models the router answers that voice needs your own login. Needs a
  router from 14 Nov 2026 or later.
- Claude Code on the team's models: when voice is switched on, hyai says once
  that `/voice` runs on your own Claude sign-in. On your own subscription voice
  works as before.
- Claude Code on your own subscription no longer sends your router key to
  Anthropic. Claude Code also sends its custom headers on its own startup call to
  api.anthropic.com, which never passes the router; hyai now asks the router for
  a launch token and puts that in the header instead. The token only works at
  your router, stops after a week or when the key is revoked, and can manage
  nothing. A router older than 14 Nov 2026 has no launch tokens: the session
  then starts on the key as before and hyai says so once.
- Codex with `model_reasoning_effort = "xhigh"` in `~/.codex/config.toml` no
  longer fails on team models that do not take it (DeepSeek V4.1 Flash,
  GLM 5.3). The model named with `-m` now decides the starting effort, and
  `/model` (and T3's picker) only offers the levels a model takes: the ones the
  router measured, otherwise low, medium and high. Routers from 14 Nov 2026
  fit the effort themselves too, also for a team model picked on your own
  ChatGPT login.

## [0.16.0] - 2026-11-13

### Added
- On your own subscription, `/model` in Claude Code and Codex now shows your
  own Claude or OpenAI models and, under them, the team's models (or the
  team's route). Pick a team model and that request runs on the team's
  models through the router; pick your own and it stays on your account.
  Needs a router from 13 Nov 2026 or later.

## [0.15.0] - 2026-11-12

### Changed
- `hyai run claude` and `hyai run codex` follow your team's route: with an
  Own subscription step for the agent they start on your own login, without
  it on the team's models. A team on a model list with Own Claude or Codex
  subscription switched on starts on your own login too. Never signed in on
  this machine: the team's models, and a line on how to sign in.

### Removed
- `--seat` and `--no-seat`: the team's setup decides.

### Added
- When your company enforces EU only and does not allow own subscriptions,
  `hyai run claude` and `hyai run codex` say so and start on the team's
  models.

## [0.14.2] - 2026-11-12

### Fixed
- `hyai run claude --seat` after `hyai run claude` started on the router model
  you last picked in /model, because Claude Code saves that choice in
  ~/.claude/settings.json, and every request on your own login broke. A seat
  launch now starts on your account's default Claude model when the saved one
  is a router model, and leaves out router models in ANTHROPIC_MODEL and the
  other model variables of your shell. A saved Claude model, or a `--model` you
  pass, stays. The settings file is not changed.
- The same for `hyai run codex --seat`: a router model saved in
  ~/.codex/config.toml is replaced, for that launch only, by Codex's own first
  model. `-m` or `--model` still wins.

## [0.14.1] - 2026-11-12

### Fixed
- The Claude Code status line shows the model of its own session ("Autopilot →
  mistral-small-4-119b"), not the last request of the key, which could come
  from another session on the same key.

## [0.14.0] - 2026-11-12

### Added
- A team on a model list: `hyai models` shows that list and `hyai`, `hyai run
  claude` and `hyai run codex` start on a model from it. Before, a list with
  Autopilot on it read as a route.
- Autopilot is a row in `hyai models` and is called Autopilot in the model
  picker of every agent when your team's list has it.
- `hyai last [n]`: the model that answered your last requests, and why
  Autopilot or the route chose it.
- `hyai run codex` starts Codex on a reasoning effort the model takes, and
  the model picker inside Codex only offers those. Before, a model that does
  not take Codex's default refused every request.
- `hyai help` is one short page in groups; `hyai help settings` adds every
  setting with examples.
- `hyai setup`: the first run in one command. Stores a key when there is none,
  checks the setup and shows what to type next.
- `hyai mcp` prints the config that connects Claude Code (or any MCP client)
  to Control on your own router: the `claude mcp add` command and an
  `mcpServers` block for `<router>/api/mcp`. The key is a placeholder unless
  you add `--key`; nothing is written to a file. `--json` prints the block
  alone.

### Changed
- Your own Claude or ChatGPT login in a team's route is one step, "Own
  subscription", for Claude Code and Codex together. Notes about a missing
  step name it that way.

## [0.13.0] - 2026-11-09

### Changed
- `hyai run claude` and `hyai run codex` ask how to start when your team's
  route offers both ways (the step Own account: Claude or Codex, and the
  router is not EU-only): 1 the router's models, 2 your own login with the
  router in between. Enter repeats your last choice for that router; the first
  time it is 1, the router's models, as before. A route that offers one way
  starts on it and one line says why. On hostyourai.com it is always the
  router's models.
- `--no-seat` (first argument) starts on the router's models without the
  question. `--seat` still starts on your own login, now on team routers
  only: on hostyourai.com it stops before the start and says why, instead of
  failing on the first request. `claude -p`, `codex exec` and runs without a
  terminal are never asked.

## [0.12.0] - 2026-11-02

### Changed
- Telemetry is on for every agent hyai starts, with or without `--seat`:
  Claude Code, Codex and OpenCode each report what they did (sessions, tools,
  tokens, timings; no prompts) to the router they talk to, with the same key,
  and the router normalises the three vocabularies into one export. Switch it
  off with `hyai config set telemetry off` or `HYAI_TELEMETRY=off`. Codex
  reports through its `[otel]` section (set as `-c` overrides, nothing written
  to `~/.codex`; its metrics go to the router instead of to its vendor), OpenCode
  through its own OpenTelemetry switch in the config hyai writes.
- `--seat` now means one thing: the agent on your OWN vendor login (Claude Code
  on Anthropic, Codex on ChatGPT) with the router in between. It no longer
  switches reporting on or off.
- Settings renamed: `telemetry`, `telemetry_content`, `org`, `environment`,
  `telemetry_url`. The old `seat`, `seat_content`, `seat_org`,
  `seat_environment` and `seat_telemetry_url` keep working as aliases, also in
  `hyai config set`; `seat_id` is gone (the launch id and your organisation
  identify a session, nobody is named). The telemetry carries
  `organization.id` and `hyai.launch.id`; `hyai.seat.*` is no longer sent.

## [0.11.1] - 2026-10-30

### Fixed
- The Codex /model picker now uses the team router's name in the description
  too. On a team key it already listed the router as its display name, but the
  text below that entry still said "HostYourAI router"; now `claude router`
  shows as `claude router, picks the model per request`.

## [0.11.0] - 2026-10-29

### Added
- `hyai run codex --seat`: Codex on your OWN ChatGPT login (or your own
  OpenAI API key), with your team's router in between for logs, limits and
  guardrails. OpenAI bills you; the router key only names you. Nothing is
  written to `~/.codex`. Needs a team router (hyai-route) and a key without
  the EU-only guard.
- Seat reporting: `hyai config set seat on` (or `--seat` on Claude Code)
  makes the agent send its telemetry to your own router with the same key,
  so sessions, subagents and tools end up in one export. What it carries of
  the conversation is a separate setting, `seat_content` (off by default:
  prompts, tools or full), and `seat_id`, `seat_org`, `seat_environment`
  and `seat_telemetry_url` describe the seat. Off unless you turn it on.

## [0.10.0] - 2026-10-26

### Added
- `hyai run claude --seat`: Claude Code on your OWN Anthropic login (a
  claude.ai subscription or your own API key), with the router in between.
  hyai points the agent at the router and adds your router key as the
  `x-hyai-key` header; your Anthropic credential never touches the router's
  storage, and a router key that sits in `ANTHROPIC_AUTH_TOKEN` or
  `ANTHROPIC_API_KEY` is left out of the session with a note. The gateway
  hint headers are switched on, so your team's route order can send
  background work, subagents and compaction to the router's own models while
  the main conversation stays on your Anthropic account. Your own model
  settings and `/model` picker stay untouched.
- `hyai update` installs the newest version: it reads latest.json on
  hostyourai.com, downloads the tarball from the same host, checks its SHA-256
  and runs `npm install -g`. `hyai update --check` only says whether a newer
  version is out. It never uses sudo; when npm cannot write its global folder
  or hyai runs from a checkout, it prints the command to run by hand.
- `hyai config` on its own shows every setting with what it does, and
  `hyai config --help` has examples. `hyai help` explains the settings too,
  including that `base_url` is the router address (endpoint).

### Changed
- `hyai doctor` points at `hyai update` when a newer version is out.
- `hyai config set` without a setting lists the settings with their
  explanation; an unknown `hyai config` action exits with 2.

## [0.8.4] - 2026-10-23

### Fixed
- `hyai login` with a team router key says which router the key follows,
  instead of "0 models are usable right now".

## [0.8.3] - 2026-10-22

### Fixed
- `hyai doctor` no longer crashes on a router that cannot serve your key; it
  reports it as a FAIL. The message says it once, in plain words.

## [0.8.2] - 2026-10-22

### Fixed
- A team router that cannot serve your key (its route points at a model the
  router no longer has, or your key's model list excludes every step) now stops
  `hyai code`, `hyai models` and `hyai doctor` right away with the reason,
  instead of the agent waiting on errors.

## [0.8.1] - 2026-10-22

### Changed
- A team router shows under its own name only ("Acme"), not "Acme router".

## [0.8.0] - 2026-10-22

### Changed
- A key of a team with a router now runs on that router. The router lists
  itself as one entry under its own name (for example "Acme router"), hyai code
  starts there and the router picks the model per request. A broad key, without
  a team router, still lists every model.
- The model picker names the router you are on instead of always "HostYourAI";
  on a router of your own without a team router it says "Your router".
- `hyai config set base_url` takes the same address forms as
  `hyai login --router` (the router's root or its `/ui` page).

### Fixed
- `hyai code`, `hyai run` and `hyai models` now refuse a key that belongs to the
  other kind of router before sending anything, like `hyai login` and
  `hyai doctor` already did. A `hyr-` key in `HYAI_API_KEY` reached
  hostyourai.com, and a HostYourAI key reached a router of your own.
- The start line said "from the HostYourAI router" on a router of your own too.

## [0.6.3] - 2026-10-12

### Fixed
- `hyai run codex` did not offer Autopilot (`hyai/auto`) in the /model picker:
  the Codex adapter dropped the Autopilot row that OpenCode and Claude Code
  already list. It now sits in the catalogue after the real models and is
  chosen explicitly, never as a silent default, like in the other agents.

## [0.6.2] - 2026-10-08

### Fixed
- OpenCode 2 reports its version as "opencode v2.0.20"; hyai did not read that,
  so OpenCode 2 still started without its own server. Fixed, and `--standalone`
  now only goes to OpenCode commands that take it (not `serve` or `upgrade`).
- Screenshots in OpenCode reach models that see images on your own router too.
- Codex no longer offers its freeform edit tool to models that cannot run it;
  it edits through its shell, which works on every router.
- `HYAI_BASE_URL` takes the same address forms as `hyai login --router`
  (the router's root or `/ui` page).

## [0.6.1] - 2026-10-08

### Fixed
- With OpenCode 2, `hyai run opencode` could open on OpenCode's own free models
  instead of the router's. OpenCode 2 runs every window on one background
  service, and a service started earlier without hyai never saw the router.
  hyai now gives each OpenCode 2 session its own server (`--standalone`), so
  the router's models are always in the picker. OpenCode 1 is unchanged, and
  a `--server` or `--standalone` you pass yourself is kept.

## [0.6.0] - 2026-10-07

### Added
- hyai works with a router of your own, not only with hostyourai.com.
  `hyai login --router https://your-router.example` (or `-r`) checks your key
  on that router and stores the address next to it. You can paste the root,
  the `/v1` address or the `/ui` page of the router; hyai finds the API.
- `hyai login` recognises a key for your own router (it starts with `hyr-`).
  When no router address is known yet it asks for one, or, in a script, stops
  with the command to run, instead of sending the key to hostyourai.com and
  failing with "not accepted".
- `hyai doctor` says which router you use (HostYourAI or your own router, and
  its address) and fails with the fix when the key and the router do not
  belong together.

### Changed
- When a router does not accept a key at login, hyai says which router it
  asked and, when the key looks like it is meant for the other kind of router,
  how to log in there.
- A key is never sent to the other kind of router. When a `hyr-` key meets the
  hostyourai.com address, or a `hyai-rt-` key meets the address of your own
  router, `hyai login` stops before any request and nothing is stored, and
  `hyai doctor` reports a FAIL and skips the router check.
- `HYAI_BASE_URL` still wins over the stored address, and nothing changes for
  existing hostyourai.com users.

## [0.5.1] - 2026-10-02

### Fixed
- Every link to the API keys page pointed at `hostyourai.com/api-keys`,
  which does not exist. The install script, `hyai login`, the key validation
  error, the router 401 error and the README now all point at
  https://hostyourai.com/app/api-keys.

## [0.5.0] - 2026-09-25

### Added
- Images work with Autopilot. Paste or attach a screenshot and Autopilot sends
  it to a model that can see images. Before, OpenCode quietly dropped the
  image, because hyai did not tell it that Autopilot accepts images.
- Models that see images accept them when you pick them by name too. hyai
  reads this from the router's model list (`supports_images`).
- The model picker shows how fast each model writes, measured over the last
  three days, for example "Kimi K3 · 40 tok/s".
- hyai warns when you start on a slow model and names the fastest one.
- `hyai doctor` checks whether a newer version of hyai is available.

### Fixed
- Long answers from thinking models were cut off. A model such as Kimi K3
  thinks several thousand tokens before it writes, so writing a file could
  end halfway and the agent said "I'll build it now" without doing anything.
  The output budget now follows the highest value the router measured for
  each model (at most a quarter of the context), instead of a fixed 16,384.

## [0.4.0] - 2026-09-20

### Added
- Models on your own provider key show up in `hyai models` and in every
  agent's model picker, labelled as yours. hyai never picks one for you.

## [0.3.0] - 2026-09-20

### Added
- The model pickers of Claude Code and Codex list the router's models. The
  settings live in `~/.cache/hyai`; nothing is written to `~/.claude` or
  `~/.codex`.

### Changed
- Codex's own update check is turned off while it runs through hyai.

## [0.2.0] - 2026-09-20

### Added
- `hyai run claude` starts Claude Code on the router. Address, key, model and
  context window go through the environment only.
- A model on your own dedicated instance is usable and chosen before the
  shared list.

## [0.1.0] - 2026-09-20

### Added
- First release: `hyai login`, `hyai code`, `hyai models`, `hyai doctor`.
- Reads the live model list, keeps your key in the system keychain and only
  starts on models that are warm, billed per token and able to call tools.
  It never picks a cold model, because that can start a rented GPU.
- OpenCode by default, `hyai run codex` for Codex.
