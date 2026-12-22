import * as opencode from './opencode.js';
import * as chatgpt from './chatgpt.js';
import * as codex from './codex.js';
import * as claude from './claude.js';
import * as claudeDesktop from './claude-desktop.js';
import * as pi from './pi.js';
import * as omp from './omp.js';
import * as hermes from './hermes.js';
import * as t3 from './t3.js';
import * as deepseek from './deepseek.js';
import * as conductor from './conductor.js';
import * as agy from './agy.js';
import { UserError } from '../errors.js';

// An adapter is a module with:
//   id, displayName, installHint
//   findBinary(env)            -> path or null
//   version(bin)               -> string or null
//   buildConfig({ baseUrl, models, autopilot, model, smallModel }) -> object
//   prepareLaunch({ bin, config, key, args, env, cacheDir })
//                              -> { command, args, env, configFile, notes }
//   choosePlan(plan, access)   optional: the plan on the models this agent can run, or a UserError
//   lockProfile(baseUrl, env)  optional, a desktop app: one window per router, checked first
//   startSession({ bin, config, key, args, telemetry })   optional, async: what must run next
//                              to the agent for the session (Hermes's relay to the router);
//                              handed to prepareLaunch as `relay` and closed when the agent exits
// Commands only talk to this interface. Adding an agent means adding a module
// here and one line below.

// A host of other agents (T3 Code) has `seatAgents` and `prepareCompositeLaunch` instead; see
// launchComposite in commands/code.js.

const ADAPTERS = { [opencode.id]: opencode, [codex.id]: codex, [chatgpt.id]: chatgpt, [claude.id]: claude, [claudeDesktop.id]: claudeDesktop, [pi.id]: pi, [omp.id]: omp, [hermes.id]: hermes, [t3.id]: t3, [agy.id]: agy, [deepseek.id]: deepseek, [conductor.id]: conductor };

export function getAdapter(name) {
  const adapter = ADAPTERS[name];
  if (!adapter) {
    throw new UserError(`Unknown agent "${name}". Available: ${Object.keys(ADAPTERS).join(', ')}. Change it with "hyai config set agent <name>".`);
  }
  return adapter;
}

export function adapterNames() {
  return Object.keys(ADAPTERS);
}
