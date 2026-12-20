import os from 'node:os';
import crypto from 'node:crypto';
import { MACHINE_ENV, MACHINE_HEADER, SESSION_ENV, SESSION_HEADER } from './blast.js';

// Agent telemetry: every agent hyai starts reports what it did to the router
// it talks to. On by default, for every agent, whatever flags the launch had.
//
// Why. A router sees the wire: models, tokens, cost, latency, errors, routing.
// It cannot see what only the agent knows — sessions, turns, subagents, tools,
// permission decisions, the terminal, the repository. That half never crosses
// the network, so it cannot be observed; it has to be CONFIGURED. We start the
// agent, so we decide what it reports and where. A customer does not care
// which agent or which flag; they want to see what happened.
//
// Three things make the result usable instead of merely present:
//
//   1. One destination. Telemetry goes to the same router the agent already
//      talks to, with the same key. No second endpoint to agree on, and the
//      router normalises every agent's vocabulary into one export.
//   2. One identity. The agent generates its own session id and we never learn
//      it, so a launch id of ours travels BOTH as a request header on every
//      model call and as a telemetry resource attribute. That is what joins a
//      billed request to the span that caused it.
//   3. Content stays off until someone says otherwise. Prompts, tool inputs
//      and raw bodies are the customer's source code and secrets. The default
//      is `off`, each step up is named, and the router drops content anyway.
//
// Per agent (checked 25 Oct to 2 Nov 2026):
//   Claude Code 2.1.x  its own CLAUDE_CODE_* and OTEL_* variables (claudeEnv)
//   Codex 0.1xx        an [otel] config section, set with -c overrides
//                      (codexOverrides); headers from OTEL_EXPORTER_OTLP_HEADERS
//   OpenCode           the OTel SDK behind experimental.openTelemetry in the
//                      config we write; the standard OTEL_* variables (otlpEnv)

/** Content levels, least to most. Each includes the ones before it. */
export const CONTENT_LEVELS = ['off', 'prompts', 'tools', 'full'];

/** Which of Claude Code's content flags each level turns on. */
const CLAUDE_CONTENT_FLAGS = {
  off: {},
  prompts: {
    OTEL_LOG_USER_PROMPTS: '1',
    OTEL_LOG_ASSISTANT_RESPONSES: '1',
  },
  tools: {
    OTEL_LOG_USER_PROMPTS: '1',
    OTEL_LOG_ASSISTANT_RESPONSES: '1',
    OTEL_LOG_TOOL_DETAILS: '1',
    OTEL_LOG_TOOL_CONTENT: '1',
  },
  full: {
    OTEL_LOG_USER_PROMPTS: '1',
    OTEL_LOG_ASSISTANT_RESPONSES: '1',
    OTEL_LOG_TOOL_DETAILS: '1',
    OTEL_LOG_TOOL_CONTENT: '1',
    OTEL_LOG_RAW_API_BODIES: '1',
  },
};

/** The service.name each agent reports under. */
export const SERVICE_NAMES = { claude: 'claude-code', codex: 'codex', opencode: 'opencode' };

const OFF_WORDS = ['off', 'false', '0', 'no', 'uit', 'none'];

/**
 * Attributes the agent does not report by itself: the machine, and what only
 * the organisation knows.
 */
export function hostAttributes(platform = process.platform, arch = process.arch, release = os.release()) {
  const type = { darwin: 'darwin', win32: 'windows', linux: 'linux' }[platform] || platform;
  return { 'os.type': type, 'os.version': release, 'host.arch': arch };
}

/** A new launch id. Random, not derived: it identifies one run, not a person. */
export function newLaunchId(random = crypto.randomUUID) {
  return random();
}

/**
 * The OTLP endpoint that belongs to a router base URL. The agents append the
 * signal path (`/v1/traces`) themselves, so this is the root.
 *
 * `https://acme.route.hostyourai.com/v1`  -> `https://acme.route.hostyourai.com`
 * `https://hostyourai.com/api/v1`          -> `https://hostyourai.com/api`
 */
export function telemetryEndpoint(baseUrl) {
  return String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '');
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Why a collector address (telemetry_url) cannot be used, or null. Telemetry carries
 * session and tool names, and with telemetry_content more, so it travels over https; plain
 * http only to this machine (a local collector).
 */
export function collectorUrlProblem(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return `telemetry_url "${value}" is not a valid address`;
  }
  if (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return null;
  return `telemetry_url ${url.origin} does not start with https:// (http:// only for localhost)`;
}

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function first(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return null;
}

/**
 * The telemetry settings for one launch: the stored settings with the
 * environment over them. ON unless switched off; the old `seat` keys and
 * variables (0.10 and 0.11) are still read, so a fleet's settings file keeps
 * working, but `off` there now only switches telemetry off, it never switched
 * anything else.
 */
export function telemetryConfig({ settings = {}, env = process.env, baseUrl, launchId } = {}) {
  const asked = first(env.HYAI_TELEMETRY, settings.telemetry, env.HYAI_SEAT, settings.seat) || 'on';
  const on = !OFF_WORDS.includes(asked.toLowerCase());

  const wanted = (first(env.HYAI_TELEMETRY_CONTENT, settings.telemetry_content, env.HYAI_SEAT_CONTENT, settings.seat_content) || 'off').toLowerCase();
  const content = CONTENT_LEVELS.includes(wanted) ? wanted : 'off';

  const url = first(env.HYAI_TELEMETRY_URL, settings.telemetry_url, env.HYAI_SEAT_TELEMETRY_URL, settings.seat_telemetry_url);
  const problem = url ? collectorUrlProblem(url) : null;
  const endpoint = url && !problem ? url.replace(/\/+$/, '') : telemetryEndpoint(baseUrl);
  return {
    // An address that cannot carry telemetry safely switches it off, and the notes say why.
    on: on && !problem,
    problem,
    // The router key authenticates telemetry to the router it already goes to; a collector of
    // your own is another party, and never gets the key.
    sendsKey: originOf(endpoint) !== null && originOf(endpoint) === originOf(telemetryEndpoint(baseUrl)),
    content,
    unknownContent: CONTENT_LEVELS.includes(wanted) ? null : wanted,
    organization: first(env.HYAI_ORG, settings.org, env.HYAI_SEAT_ORG, settings.seat_org),
    environment: first(env.HYAI_ENVIRONMENT, settings.environment, env.HYAI_SEAT_ENVIRONMENT, settings.seat_environment),
    endpoint,
    launchId: launchId || null,
  };
}

/** `key=value` pairs the way OTEL_RESOURCE_ATTRIBUTES wants them. */
function attributeList(pairs) {
  return Object.entries(pairs)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => `${k}=${String(v).replace(/[,=]/g, ' ')}`)
    .join(',');
}

/**
 * The resource attributes every agent's telemetry carries: the machine, the
 * agent's service name, the organisation and environment, the launch id, and
 * what the launch was told to send about content.
 */
export function resourceAttributes(t, { agent = 'claude', host = hostAttributes() } = {}) {
  return {
    ...host,
    'service.name': SERVICE_NAMES[agent] || agent,
    'service.namespace': 'hyai',
    'deployment.environment': t.environment,
    'organization.id': t.organization,
    'hyai.launch.id': t.launchId,
    'hyai.content.level': t.content,
  };
}

/**
 * The standard OpenTelemetry SDK variables, for an agent whose exporter reads
 * them (OpenCode's AI SDK telemetry; Codex's exporter for its headers). The
 * router key authenticates the telemetry too, so no second credential.
 * Returns `{}` when telemetry is off, so the caller can spread it.
 */
export function otlpEnv(t, { key, agent, host } = {}) {
  if (!t || !t.on) return {};
  return {
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_ENDPOINT: t.endpoint,
    ...(key && t.sendsKey !== false ? { OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${key}` } : {}),
    OTEL_SERVICE_NAME: SERVICE_NAMES[agent] || agent || 'hyai-agent',
    OTEL_RESOURCE_ATTRIBUTES: attributeList(resourceAttributes(t, { agent, host })),
  };
}

/**
 * Claude Code's environment: its own switches plus the standard variables.
 * The four OTEL_METRICS_INCLUDE_* default to off, so without them the version,
 * entrypoint and repository of a session are simply absent.
 */
export function claudeEnv(t, { key, host, interval = null } = {}) {
  if (!t || !t.on) return {};
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    // Spans, not only metrics and events: the span tree is what carries the
    // tool and subagent structure the router can never see.
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
    OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
    ...otlpEnv(t, { key, agent: 'claude', host }),
    OTEL_METRICS_INCLUDE_SESSION_ID: 'true',
    OTEL_METRICS_INCLUDE_VERSION: 'true',
    OTEL_METRICS_INCLUDE_ENTRYPOINT: 'true',
    OTEL_METRICS_INCLUDE_REPOSITORY: 'true',
    ...(interval
      ? { OTEL_METRIC_EXPORT_INTERVAL: String(interval), OTEL_LOGS_EXPORT_INTERVAL: String(interval) }
      : {}),
    ...CLAUDE_CONTENT_FLAGS[t.content],
  };
}

/** Shared by the CLI overrides and the desktop file. Null clears an earlier launch's setting. */
export function codexOtel(t) {
  const values = {};
  for (const [section, signal] of [['exporter', 'logs'], ['trace_exporter', 'traces'], ['metrics_exporter', 'metrics']]) {
    values[`${section}.otlp-http.endpoint`] = t?.on ? `${t.endpoint}/v1/${signal}` : null;
    values[`${section}.otlp-http.protocol`] = t?.on ? 'binary' : null;
  }
  values.log_user_prompt = t?.on ? t.content !== 'off' : null;
  values.environment = t?.on && t.environment ? t.environment : null;
  return values;
}

/**
 * Codex's `[otel]` section as `-c` overrides, so no file of the user is
 * touched: logs, traces and metrics over OTLP/HTTP (protobuf) to the router,
 * our environment tag, and the prompt only when the content level says so.
 * Codex's default metrics exporter is its vendor's analytics; this points it
 * at the router instead. The Authorization header comes from
 * OTEL_EXPORTER_OTLP_HEADERS (otlpEnv), so the key never sits in the argument
 * list where `ps` would show it.
 */
export function codexOverrides(t) {
  return Object.entries(codexOtel(t))
    .filter(([, value]) => value !== null)
    .map(([key, value]) => `otel.${key}=${JSON.stringify(value)}`);
}

/**
 * Headers added to every model request, so the router's own record of a
 * request carries the same launch id as the telemetry about it. Without this
 * the two streams cannot be joined: the agent's session id never reaches us.
 */
export function correlationHeaders(t) {
  if (!t) return null;
  // A launch on a Blast seat names its coding session and this install (seatHeaders): that is how
  // the router knows the request may run on the seat, so it goes along with telemetry off too.
  const pairs = [...seatHeaders(t), ...(t.on ? [['x-hyai-launch', t.launchId], ['x-hyai-org', t.organization]] : [])];
  const lines = pairs.filter(([, v]) => v).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, ' ')}`);
  return lines.length > 0 ? lines.join('\n') : null;
}

/**
 * The headers that put a request on a Blast seat, in the one place that decides them: the
 * session's name (blast.js) and, next to it, this install's id (machine.js: one seat,
 * one sign-in). Not telemetry: they bind the request to the seat, so they go with telemetry off,
 * and the machine never goes without a session. [[name, value], ...], empty without a session.
 */
export function seatHeaders(t) {
  if (!t || !t.session) return [];
  return [[SESSION_HEADER, t.session], ...(t.machine ? [[MACHINE_HEADER, t.machine]] : [])];
}

/**
 * The variable a seat header's value travels in, for an agent whose config file outlives the
 * launch (OpenCode). A function, not a table: blast.js and this module import each other.
 */
export function seatHeaderEnv(name) {
  return { [SESSION_HEADER]: SESSION_ENV, [MACHINE_HEADER]: MACHINE_ENV }[name];
}

/** correlationHeaders as a name to value map, for an agent that takes headers as an object. */
export function correlationMap(t) {
  const map = {};
  for (const line of String(correlationHeaders(t) || '').split('\n')) {
    const at = line.indexOf(': ');
    if (at > 0) map[line.slice(0, at)] = line.slice(at + 2);
  }
  return map;
}

/** What to tell the user when telemetry is on, so reporting is never silent. */
export function telemetryNotes(t) {
  if (t && t.problem) return [`${t.problem}, so this session sends no telemetry. Fix it: hyai config set telemetry_url https://<collector>`];
  if (!t || !t.on) return [];
  const notes = [];
  if (t.unknownContent) {
    notes.push(`telemetry content level "${t.unknownContent}" is not one of ${CONTENT_LEVELS.join(', ')}; using off.`);
  }
  const what = {
    off: 'usage and traces only, no prompts or file content',
    prompts: 'usage, traces, prompts and answers',
    tools: 'usage, traces, prompts, answers, tool arguments and tool results',
    full: 'usage, traces, prompts, answers, tools, and complete API request and response bodies',
  }[t.content];
  notes.push(`telemetry to ${t.endpoint}: ${what}. Off: hyai config set telemetry off`);
  if (t.sendsKey === false) notes.push(`telemetry goes to a collector of your own (telemetry_url); your router key is not sent there, so give the collector its own access rules.`);
  return notes;
}
