import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [command, rootArg, argsJson = '[]'] = process.argv.slice(2);
if (!command || !rootArg) throw new Error('usage: full-runtime-smoke.mjs <command> <isolated-root> [json-args]');
const root = path.resolve(rootArg);
if (!path.basename(root).startsWith('aion-full-runtime-smoke-')) throw new Error('isolated root must use the aion-full-runtime-smoke- prefix');
if (fs.existsSync(root)) throw new Error('isolated root already exists');
fs.mkdirSync(root, { recursive: false });
const data = path.join(root, 'Data');
const workspace = path.join(root, 'Workspace');
const tunnel = path.join(data, 'tunnel-profile');
const profile = path.join(root, 'Profile');
const home = path.join(profile, 'Home');
const appData = path.join(profile, 'AppData', 'Roaming');
const localAppData = path.join(profile, 'AppData', 'Local');
const temp = path.join(root, 'Temp');
for (const directory of [data, workspace, tunnel, home, appData, localAppData, temp]) fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(workspace, 'fixture.txt'), 'AION isolated fixture\n', { flag: 'wx' });
if (process.env.AION_SMOKE_GIT_BIN) {
  const git = path.join(process.env.AION_SMOKE_GIT_BIN, 'git.exe');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(profile, 'gitconfig') };
  execFileSync(git, ['init', '--quiet'], { cwd: workspace, env: gitEnv, windowsHide: true });
  execFileSync(git, ['-c', 'user.name=AION isolated smoke', '-c', 'user.email=aion-smoke@example.invalid', 'add', 'fixture.txt'], { cwd: workspace, env: gitEnv, windowsHide: true });
  execFileSync(git, ['-c', 'user.name=AION isolated smoke', '-c', 'user.email=aion-smoke@example.invalid', 'commit', '--quiet', '-m', 'isolated runtime smoke fixture'], { cwd: workspace, env: gitEnv, windowsHide: true });
}
const seed = new DatabaseSync(path.join(data, 'lnwjud.sqlite'));
try {
  seed.exec('CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
  const insert = seed.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  insert.run('codex_tools_enabled', 'true');
  insert.run('ecc_enabled', 'true');
} finally {
  seed.close();
}
const args = JSON.parse(argsJson);
const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
const pathEntries = [
  path.join(systemRoot, 'System32'),
  systemRoot,
  path.join(systemRoot, 'System32', 'Wbem'),
  path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  process.env.AION_SMOKE_GIT_BIN,
  process.env.AION_SMOKE_CODEX_BIN,
].filter((entry) => typeof entry === 'string' && entry.length > 0);
const env = {
  SystemRoot: systemRoot,
  windir: systemRoot,
  PATH: pathEntries.join(path.delimiter),
  USERPROFILE: profile,
  HOME: home,
  APPDATA: appData,
  LOCALAPPDATA: localAppData,
  TEMP: temp,
  TMP: temp,
  AION_DATA_PATH: data,
  TUNNEL_CLIENT_PROFILE_DIR: tunnel,
  AION_CHECKPOINT_KEY_BASE64: randomBytes(32).toString('base64'),
};

const client = new Client({ name: 'AION full-runtime smoke', version: '0.1.1-dev' }, {
  versionNegotiation: { mode: { pin: '2026-07-28' } },
  capabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } },
});
class DiagnosticStdioClientTransport extends StdioClientTransport {}
const transport = new DiagnosticStdioClientTransport({ command, args, cwd: root, env, stderr: 'pipe' });
let childStderr = '';
transport.stderr?.on('data', (chunk) => { childStderr += chunk.toString(); });
const report = { tools: [], calls: {} };
try {
  await client.connect(transport);
  const listed = (await client.listTools()).tools;
  report.tools = listed.map((tool) => tool.name).sort();
  assert.equal(new Set(report.tools).size, report.tools.length, 'tool names must be unique');
  assert.equal(report.tools.length, 299, `expected all 299 Runtime tools, got ${report.tools.length}`);
  const call = async (name, input = {}) => {
    assert(report.tools.includes(name), `missing tool ${name}`);
    const result = await client.callTool({ name, arguments: input });
    const text = result.content?.find((entry) => entry.type === 'text')?.text ?? '';
    let value;
    try { value = JSON.parse(text); } catch { value = { text }; }
    report.calls[name] = { error: result.isError === true, summary: summarize(value) };
    return { result, value };
  };
  const [, permission] = await Promise.all([call('capabilities'), call('permission_profile')]);
  report.permission = summarize(permission.value);
  report.testSettings = { codexToolsEnabled: true, eccEnabled: true, scope: 'isolated SQLite test database' };
  const workspaces = await call('workspace_list');
  const samePath = (candidate) => typeof candidate === 'string'
    && path.resolve(candidate).toLocaleLowerCase() === path.resolve(workspace).toLocaleLowerCase();
  const active = workspaces.value.find((item) => samePath(item.rootPath) || samePath(item.realRootPath));
  assert(active?.id, 'isolated workspace was not registered');
  const workspaceId = active.id;
  const created = await call('write_file', { workspaceId, path: 'roundtrip.txt', content: 'AION real Runtime\n' });
  assert(!created.result.isError, 'write_file failed in disposable workspace');
  const read = await call('read_file', { workspaceId, path: 'roundtrip.txt' });
  assert.equal(read.value.content, 'AION real Runtime\n');
  await call('project_snapshot', { workspaceId });
  if (process.env.AION_SMOKE_GIT_BIN) await call('git_status', { workspaceId });
  await call('process_list', { workspaceId });
  await call('mcp_health');
  await call('codex_status');
  await call('ecc_status');
  await call('office_status');
  const toolDetails = {};
  for (const name of ['git', 'git_status', 'process_start', 'dom_cdp', 'office_word', 'mcp_call', 'codex_run', 'ecc_catalog']) {
    const item = listed.find((tool) => tool.name === name);
    toolDetails[name] = item ? { description: item.description, schema: item.inputSchema } : null;
  }
  report.toolDetails = toolDetails;
  report.workspaceId = workspaceId;
  report.workspaceRoot = workspace;
  report.reportPath = path.join(root, 'report.json');
  fs.writeFileSync(report.reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({
    reportPath: report.reportPath,
    toolCount: report.tools.length,
    exercisedTools: Object.keys(report.calls).length,
    errors: Object.entries(report.calls).filter(([, result]) => result.error).map(([name]) => name),
    workspaceId: report.workspaceId,
    workspaceRoot: report.workspaceRoot,
  }) + '\n');
} catch (error) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (childStderr.length > 0) fs.writeFileSync(path.join(root, 'child-stderr.log'), childStderr, { flag: 'wx' });
  throw new Error(`${error instanceof Error ? error.message : String(error)}${childStderr.length > 0 ? `\nChild stderr:\n${childStderr}` : ''}`);
} finally {
  await client.close();
}

function summarize(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const out = {};
  for (const key of ['tool', 'status', 'available', 'ready', 'executed', 'profile', 'defaults', 'capabilities', 'workspaceId', 'count', 'servers', 'connected', 'enabled', 'requiresSetup', 'reason', 'error']) {
    if (Object.hasOwn(value, key)) out[key] = value[key];
  }
  if (typeof value.text === 'string') out.text = value.text.slice(0, 4000);
  if (Object.keys(out).length === 0) out.keys = Object.keys(value).sort();
  return out;
}
