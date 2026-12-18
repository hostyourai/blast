import test from 'node:test';
import assert from 'node:assert/strict';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import * as opencode from '../src/adapters/opencode.js';
import {
  CONTENT_LEVELS,
  claudeEnv,
  codexOverrides,
  correlationHeaders,
  otlpEnv,
  resourceAttributes,
  telemetryConfig,
  telemetryEndpoint,
  telemetryNotes,
} from '../src/telemetry.js';

const HOST = { 'os.type': 'darwin', 'os.version': '25.5.0', 'host.arch': 'arm64' };
const BASE = 'https://acme.route.hostyourai.com/v1';

function cfg(over = {}, env = {}) {
  return telemetryConfig({ settings: over, env, baseUrl: BASE, launchId: 'launch-1' });
}

test('telemetry is on unless switched off, for every launch', () => {
  const t = cfg();
  assert.equal(t.on, true, 'nothing set means on');
  assert.equal(t.content, 'off', 'and no content');
  assert.equal(t.endpoint, 'https://acme.route.hostyourai.com', 'to the router itself');
  for (const word of ['off', 'false', '0', 'no', 'uit', 'OFF', ' off ']) {
    assert.equal(cfg({ telemetry: word }).on, false, word);
  }
  assert.equal(cfg({}, { HYAI_TELEMETRY: 'off' }).on, false, 'the environment switches it off');
  assert.equal(cfg({ telemetry: 'off' }, { HYAI_TELEMETRY: 'on' }).on, true, 'and the environment wins over the file');
  const off = cfg({ telemetry: 'off' });
  assert.deepEqual(claudeEnv(off, { key: 'hyr-x' }), {});
  assert.deepEqual(otlpEnv(off, { key: 'hyr-x' }), {});
  assert.deepEqual(codexOverrides(off), []);
  assert.equal(correlationHeaders(off), null);
  assert.deepEqual(telemetryNotes(off), []);
});

test('the seat_* names of 0.10 and 0.11 still work as aliases, and off there only means off', () => {
  assert.equal(cfg({ seat: 'off' }).on, false);
  assert.equal(cfg({ seat: 'on' }).on, true);
  assert.equal(cfg({ seat: 'off', telemetry: 'on' }).on, true, 'the new name wins over the old');
  assert.equal(cfg({}, { HYAI_SEAT: 'off' }).on, false);
  assert.equal(cfg({ seat_content: 'tools' }).content, 'tools');
  assert.equal(cfg({ seat_org: 'acme' }).organization, 'acme');
  assert.equal(cfg({ seat_environment: 'ci' }).environment, 'ci');
  assert.equal(cfg({ seat_telemetry_url: 'https://otlp.example.com/' }).endpoint, 'https://otlp.example.com');
});

test('content is a separate setting and an unknown level falls back to off, out loud', () => {
  assert.deepEqual(CONTENT_LEVELS, ['off', 'prompts', 'tools', 'full']);
  const t = cfg({ telemetry_content: 'everything' });
  assert.equal(t.content, 'off');
  assert.equal(t.unknownContent, 'everything');
  assert.match(telemetryNotes(t)[0], /not one of off, prompts, tools, full/);
  assert.equal(cfg({ telemetry_content: 'prompts' }).content, 'prompts');
  assert.equal(cfg({}, { HYAI_TELEMETRY_CONTENT: 'full' }).content, 'full');
});

test('the endpoint is the router root; a collector of your own replaces it', () => {
  assert.equal(telemetryEndpoint('https://acme.route.hostyourai.com/v1'), 'https://acme.route.hostyourai.com');
  assert.equal(telemetryEndpoint('https://hostyourai.com/api/v1/'), 'https://hostyourai.com/api');
  assert.equal(cfg({ telemetry_url: 'http://127.0.0.1:4318/' }).endpoint, 'http://127.0.0.1:4318');
  assert.equal(cfg({}, { HYAI_TELEMETRY_URL: 'https://otel.example.com' }).endpoint, 'https://otel.example.com');
});

test('the router key goes with the telemetry to the router itself, never to a collector of your own', () => {
  const own = cfg({}, { HYAI_TELEMETRY_URL: 'https://otel.example.com' });
  assert.equal(otlpEnv(own, { key: 'hyr-k', agent: 'opencode', host: HOST }).OTEL_EXPORTER_OTLP_HEADERS, undefined);
  assert.equal(claudeEnv(own, { key: 'hyr-k', host: HOST }).OTEL_EXPORTER_OTLP_HEADERS, undefined);
  assert.ok(telemetryNotes(own).some((n) => /collector of your own.*router key is not sent/.test(n)), telemetryNotes(own).join('\n'));
  // The same router under another spelling is still the router.
  const same = cfg({ telemetry_url: 'https://acme.route.hostyourai.com/' });
  assert.equal(otlpEnv(same, { key: 'hyr-k', agent: 'opencode', host: HOST }).OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Bearer hyr-k');
});

test('a collector address that is not https (or local) switches telemetry off, out loud', () => {
  for (const url of ['http://otel.example.com', 'ftp://otel.example.com', 'not a url']) {
    const t = cfg({ telemetry_url: url });
    assert.equal(t.on, false, url);
    assert.deepEqual(otlpEnv(t, { key: 'hyr-k', agent: 'opencode', host: HOST }), {}, url);
    assert.match(telemetryNotes(t).join('\n'), /telemetry_url .* https/, url);
  }
  assert.equal(cfg({ telemetry_url: 'http://localhost:4318' }).on, true, 'a local collector may be plain http');
});

test('the resource names the agent, the organisation, the environment and the launch; never a seat', () => {
  const t = cfg({ org: 'acme', environment: 'laptop' });
  const r = resourceAttributes(t, { agent: 'codex', host: HOST });
  assert.deepEqual(r, {
    ...HOST,
    'service.name': 'codex',
    'service.namespace': 'hyai',
    'deployment.environment': 'laptop',
    'organization.id': 'acme',
    'hyai.launch.id': 'launch-1',
    'hyai.content.level': 'off',
  });
  assert.equal(resourceAttributes(t, { agent: 'claude', host: HOST })['service.name'], 'claude-code');
  assert.equal(resourceAttributes(t, { agent: 'opencode', host: HOST })['service.name'], 'opencode');
  assert.ok(!Object.keys(r).some((k) => k.includes('seat')), 'no seat attribute anywhere');
});

test('the standard OTEL variables carry the endpoint, the key and the resource', () => {
  const t = cfg({ org: 'acme' });
  const e = otlpEnv(t, { key: 'hyr-k', agent: 'opencode', host: HOST });
  assert.equal(e.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://acme.route.hostyourai.com');
  assert.equal(e.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/protobuf');
  assert.equal(e.OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Bearer hyr-k');
  assert.equal(e.OTEL_SERVICE_NAME, 'opencode');
  assert.match(e.OTEL_RESOURCE_ATTRIBUTES, /service\.name=opencode/);
  assert.match(e.OTEL_RESOURCE_ATTRIBUTES, /organization\.id=acme/);
  assert.match(e.OTEL_RESOURCE_ATTRIBUTES, /hyai\.launch\.id=launch-1/);
  assert.ok(!e.OTEL_RESOURCE_ATTRIBUTES.includes('seat'));
  // Without a key no header, rather than a header with nothing in it.
  assert.equal(otlpEnv(t, { agent: 'opencode', host: HOST }).OTEL_EXPORTER_OTLP_HEADERS, undefined);
});

test('Claude Code gets its own switches on top of the standard variables', () => {
  const t = cfg({ org: 'acme', environment: 'laptop' });
  const e = claudeEnv(t, { key: 'hyr-k', host: HOST });
  assert.equal(e.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(e.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, '1', 'spans too, not only metrics and events');
  assert.equal(e.OTEL_TRACES_EXPORTER, 'otlp');
  assert.equal(e.OTEL_METRICS_EXPORTER, 'otlp');
  assert.equal(e.OTEL_LOGS_EXPORTER, 'otlp');
  assert.equal(e.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/protobuf');
  assert.equal(e.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://acme.route.hostyourai.com');
  assert.equal(e.OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Bearer hyr-k');
  assert.equal(e.OTEL_METRICS_INCLUDE_SESSION_ID, 'true');
  assert.equal(e.OTEL_METRICS_INCLUDE_VERSION, 'true');
  assert.equal(e.OTEL_METRICS_INCLUDE_ENTRYPOINT, 'true');
  assert.equal(e.OTEL_METRICS_INCLUDE_REPOSITORY, 'true');
  assert.match(e.OTEL_RESOURCE_ATTRIBUTES, /service\.name=claude-code/);
  assert.equal(e.OTEL_LOG_USER_PROMPTS, undefined, 'content off means no content flag');
  assert.equal(e.OTEL_METRIC_EXPORT_INTERVAL, undefined);
  assert.equal(claudeEnv(t, { key: 'hyr-k', host: HOST, interval: 1000 }).OTEL_METRIC_EXPORT_INTERVAL, '1000');
  const tools = claudeEnv(cfg({ telemetry_content: 'tools' }), { key: 'hyr-k', host: HOST });
  assert.equal(tools.OTEL_LOG_USER_PROMPTS, '1');
  assert.equal(tools.OTEL_LOG_TOOL_CONTENT, '1');
  assert.equal(tools.OTEL_LOG_RAW_API_BODIES, undefined, 'full is one step further');
  assert.equal(claudeEnv(cfg({ telemetry_content: 'full' }), { key: 'hyr-k', host: HOST }).OTEL_LOG_RAW_API_BODIES, '1');
  assert.equal(e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined, 'that switch would silence the export');
});

test('Codex gets its [otel] section as -c overrides, logs, traces and metrics to the router, prompt only with content on', () => {
  const t = cfg({ environment: 'laptop' });
  const o = codexOverrides(t);
  assert.deepEqual(o, [
    'otel.exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/logs"',
    'otel.exporter.otlp-http.protocol="binary"',
    'otel.trace_exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/traces"',
    'otel.trace_exporter.otlp-http.protocol="binary"',
    'otel.metrics_exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/metrics"',
    'otel.metrics_exporter.otlp-http.protocol="binary"',
    'otel.log_user_prompt=false',
    'otel.environment="laptop"',
  ]);
  assert.ok(!o.some((x) => x.includes('hyr-') || x.toLowerCase().includes('authorization')), 'the key never sits in an argument');
  assert.ok(codexOverrides(cfg({ telemetry_content: 'prompts' })).includes('otel.log_user_prompt=true'));
  assert.ok(!codexOverrides(cfg()).some((x) => x.startsWith('otel.environment')), 'no environment set, none sent');
});

test('the correlation headers carry the launch and the organisation on every model call', () => {
  assert.equal(correlationHeaders(cfg()), 'x-hyai-launch: launch-1');
  assert.equal(correlationHeaders(cfg({ org: 'acme' })), 'x-hyai-launch: launch-1\nx-hyai-org: acme');
  assert.equal(correlationHeaders(cfg({ org: 'pic\nnic' })), 'x-hyai-launch: launch-1\nx-hyai-org: pic nic', 'a newline cannot forge a header');
});

test('what the user is told, once, and how to switch it off', () => {
  const notes = telemetryNotes(cfg());
  assert.equal(notes.length, 1);
  assert.match(notes[0], /telemetry to https:\/\/acme\.route\.hostyourai\.com: usage and traces only, no prompts or file content\. Off: hyai config set telemetry off/);
  assert.match(telemetryNotes(cfg({ telemetry_content: 'full' }))[0], /complete API request and response bodies/);
});

test('every adapter reports by default and goes quiet when telemetry is off', () => {
  const on = cfg({ org: 'acme' });
  const off = cfg({ telemetry: 'off' });
  const base = 'https://acme.route.hostyourai.com/v1';

  // Claude Code: on a normal launch and on its own login alike.
  const c1 = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: base, model: 'm', smallModel: 's', picker: [] }, key: 'hyr-k', env: {}, telemetry: on });
  assert.equal(c1.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  // On the team's models Claude Code calls nobody but the router: its own event logging to
  // api.anthropic.com stays off, and the OTel export to the router still runs (measured on
  // Claude Code 2.1.328, 19 Nov 2026).
  assert.equal(c1.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: base, model: 'm', smallModel: 's', picker: [] }, key: 'hyr-k', env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' }, telemetry: on }).env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '0', 'a value from the shell wins');
  assert.match(c1.env.ANTHROPIC_CUSTOM_HEADERS, /x-hyai-launch: launch-1\nx-hyai-org: acme/);
  const c0 = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: base, model: 'm', smallModel: 's', picker: [] }, key: 'hyr-k', env: {}, telemetry: off });
  assert.equal(c0.env.CLAUDE_CODE_ENABLE_TELEMETRY, undefined);
  assert.equal(c0.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', 'off means the agent calls nobody');
  assert.equal(c0.env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  const c2 = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: base, key: 'hyr-k', env: {}, telemetry: on });
  assert.equal(c2.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.match(c2.env.ANTHROPIC_CUSTOM_HEADERS, /x-hyai-key: hyr-k\nx-hyai-launch: launch-1/);

  // Codex: overrides in the arguments, the header in the environment.
  const k1 = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: base, model: 'm', models: [] }, key: 'hyr-k', env: {}, telemetry: on });
  const k1o = k1.args.filter((a, i) => k1.args[i - 1] === '-c');
  assert.ok(k1o.includes('otel.exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/logs"'));
  assert.ok(k1o.includes('otel.metrics_exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/metrics"'), 'metrics to the router, not to the vendor');
  assert.equal(k1.env.OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Bearer hyr-k');
  assert.match(k1.env.OTEL_RESOURCE_ATTRIBUTES, /service\.name=codex/);
  const k0 = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: base, model: 'm', models: [] }, key: 'hyr-k', env: {}, telemetry: off });
  // Off means Codex reports to nobody: its default metrics exporter is OpenAI's own analytics.
  const k0o = k0.args.filter((a, i) => k0.args[i - 1] === '-c');
  assert.deepEqual(k0o.filter((a) => a.startsWith('otel.') || a.startsWith('analytics.')), ['otel.metrics_exporter="none"', 'analytics.enabled=false']);
  assert.ok(!k1o.includes('analytics.enabled=false'), 'with telemetry on the metrics go to the router');
  assert.equal(k0.env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
  const k2 = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: base, key: 'hyr-k', env: {}, telemetry: on });
  assert.ok(k2.args.includes('otel.trace_exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/traces"'));

  // OpenCode: the switch in the config we write, the variables in the environment.
  const oc = opencode.buildConfig({ baseUrl: base, models: [], model: 'hostyourai/m', smallModel: 'hostyourai/s', telemetry: on });
  assert.deepEqual(oc.experimental, { openTelemetry: true });
  assert.equal(opencode.buildConfig({ baseUrl: base, models: [], model: 'hostyourai/m', smallModel: 'hostyourai/s', telemetry: off }).experimental, undefined);
});

test('hyai config set telemetry_url refuses an address that is not https (or local)', async () => {
  const { setSetting, getSetting } = await import('../src/settings.js');
  const { tempEnv, cleanup } = await import('./helpers.js');
  const env = tempEnv();
  try {
    assert.throws(() => setSetting('telemetry_url', 'http://otel.example.com', env), /https/);
    assert.equal(getSetting('telemetry_url', env), null, 'nothing stored');
    assert.equal(setSetting('telemetry_url', 'https://otel.example.com', env), 'https://otel.example.com');
    assert.equal(setSetting('telemetry_url', 'http://127.0.0.1:4318', env), 'http://127.0.0.1:4318');
  } finally {
    cleanup(env);
  }
});
