# Third party notices

blast contains no coding agent. It configures and
starts the agent you choose, which you install yourself: Claude Code, Codex,
OpenCode, Pi, Hermes Agent, DeepSeek Harness, Conductor or T3 Code.
Each is a separate project, is not made
by or affiliated with HostYourAI B.V., and comes under its own licence or
terms, which you accept when you install it.

## Node.js

blast runs on Node.js. The Blast installer
(`https://hostyourai.com/cli/blast/install.sh`) downloads one thing besides
blast itself: the official, unmodified Node.js build from
https://nodejs.org/dist, checked against a SHA-256 pinned in the script, which
it puts in `~/.blast/runtime` for blast only. blast contains none of it.
Node.js is made by the OpenJS Foundation and contributors, is not affiliated
with HostYourAI B.V., and is released under the MIT licence; the licences of
what it bundles are in the LICENSE file inside that download
(https://github.com/nodejs/node/blob/main/LICENSE).

## Claude Code

`blast run claude` starts Claude Code, which you install yourself; blast
contains none of it. Claude Code is Anthropic's software, under Anthropic's
own terms: https://github.com/anthropics/claude-code.

## Codex

`blast run codex` starts Codex CLI, which you install yourself; blast
contains none of it. Codex is made by OpenAI and released under the Apache
License 2.0: https://github.com/openai/codex.

## OpenCode

`blast run opencode` (and `blast` by default) starts OpenCode, which you
install yourself; blast contains none of it. OpenCode is released under the
MIT licence, printed in full below: https://github.com/anomalyco/opencode.
The Blast installer does not download it. HostYourAI's older one-line installer
(`https://hostyourai.com/cli/install.sh`) can put OpenCode's official,
unmodified release from its GitHub page in `~/.hyai/opencode`, checked against
a pinned SHA-256, when no OpenCode on the machine starts; blast uses it from
there.

`src/adapters/opencode-brand/tui.tsx` adapts OpenCode's home screen footer
(the folder, branch and MCP status line, without OpenCode's version) through
OpenCode's TUI plugin slots; that part follows OpenCode's own footer and is
covered by the licence below.

## Pi

`blast run pi` starts Pi, which you install yourself; blast contains none of
it. Pi is released under the MIT licence: https://pi.dev.

## Hermes Agent

`blast run hermes` starts Hermes Agent, which you install yourself; blast
contains none of it. Hermes Agent is made by Nous Research and released under
the MIT licence: https://github.com/NousResearch/hermes-agent.

## DeepSeek Harness

`blast run deepseek` starts your separately installed DeepSeek Harness.
The project is at https://github.com/deepseek-ai/deepseek-harness.

## Conductor

`blast run conductor` starts your separately installed Conductor.app.
Conductor and the agents it runs each have their own terms.

## T3 Code

`blast run t3` starts T3 Code, which you install yourself; blast contains none
of it. T3 Code is made by T3 Tools Inc. and released under the MIT licence:
https://github.com/pingdotgg/t3code (Copyright (c) 2026 T3 Tools Inc.).

## OpenCode licence

Source: https://github.com/anomalyco/opencode
Licence: MIT

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
