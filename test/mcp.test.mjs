import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const binPath = path.resolve(__dirname, '../bin/circuittwin-mcp.mjs');

function runCli(args, { input = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

function makeCleanEnv(tempConfigDir, extra = {}) {
  const env = { ...process.env };
  delete env.CIRCUITTWIN_TOKEN;
  delete env.CIRCUITTWIN_SERVER;
  delete env.CIRCUITTWIN_TOOLS;
  delete env.CIRCUITTWIN_CLOUD_ONLY;
  delete env.CT_TOKEN;
  delete env.CT_SERVER;
  delete env.CT_BIN;
  env.CT_CONFIG_DIR = tempConfigDir;
  return { ...env, ...extra };
}

test('--help and --version print clean output', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /@circuittwin\/mcp/);
  assert.match(help.stdout, /--login/);
  assert.match(help.stdout, /--cloud-only/);

  const ver = await runCli(['--version']);
  assert.equal(ver.code, 0);
  assert.match(ver.stdout.trim(), /^@circuittwin\/mcp \d+\.\d+\.\d+$/);
});

test('cloud bridge proxies JSON, SSE, Mcp-Session-Id, ?tools=, and Content-Length framing', async () => {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      const msg = JSON.parse(body);
      seenRequests.push({ url: req.url, headers: req.headers, msg });

      if (req.headers.authorization !== 'Bearer ctk_test_token_123') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'unauthenticated', message: 'missing token' } }));
        return;
      }

      if (msg.method === 'initialize') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Mcp-Session-Id': 'sess-abc-42',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'circuittwin', version: '1.0.0' },
            },
          })
        );
        return;
      }

      if (msg.method === 'tools/list') {
        // Test SSE response handling
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': 'sess-abc-42',
        });
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [{ name: 'list_projects', description: 'List workspaces and projects', inputSchema: { type: 'object' } }],
          },
        });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }

      res.writeHead(202);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-mcp-test-'));

  try {
    // 1. Authenticated NDJSON flow + SSE + session propagation
    const ndjsonInput =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      }) +
      '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) +
      '\n';

    const authRun = await runCli(['--cloud-only', '--server', baseUrl, '--tools', 'core'], {
      input: ndjsonInput,
      env: makeCleanEnv(tmpDir, { CIRCUITTWIN_TOKEN: 'ctk_test_token_123' }),
    });
    assert.equal(authRun.code, 0, authRun.stderr);
    const lines = authRun.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].result.serverInfo.name, 'circuittwin');
    assert.equal(lines[1].result.tools[0].name, 'list_projects');
    assert.equal(seenRequests[0].url, '/mcp?tools=core');
    assert.equal(seenRequests[1].headers['mcp-session-id'], 'sess-abc-42');

    // 2. Content-Length framing + unauthenticated 401 actionable error
    const initPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'lsp', version: '1' } },
    });
    const callPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'list_projects', arguments: {} },
    });
    const clInput =
      `Content-Length: ${Buffer.byteLength(initPayload)}\r\n\r\n${initPayload}` +
      `Content-Length: ${Buffer.byteLength(callPayload)}\r\n\r\n${callPayload}`;

    const unauthRun = await runCli(['--cloud-only', '--server', baseUrl], {
      input: clInput,
      env: makeCleanEnv(tmpDir, {
        // Verify unexpanded MCPB placeholder is ignored
        CIRCUITTWIN_TOKEN: '${user_config.token}',
      }),
    });
    assert.equal(unauthRun.code, 0, unauthRun.stderr);
    assert.match(unauthRun.stdout, /Content-Length:/);
    assert.match(unauthRun.stdout, /CIRCUITTWIN_TOKEN/);
    assert.match(unauthRun.stdout, /npx @circuittwin\/mcp --login/);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reads saved credentials.json when CIRCUITTWIN_TOKEN is unset', async () => {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization === 'Bearer ctk_saved_file_token') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          result: { tools: [{ name: 'run_firmware', description: 'Run firmware', inputSchema: { type: 'object' } }] },
        })
      );
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'nope' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-mcp-cred-'));

  try {
    fs.writeFileSync(
      path.join(tmpDir, 'credentials.json'),
      JSON.stringify({
        schemaVersion: 'ct.credentials/1',
        defaultServer: baseUrl,
        servers: { [baseUrl]: { token: 'ctk_saved_file_token' } },
      }),
      'utf8'
    );
    const res = await runCli(['--cloud-only', '--server', baseUrl], {
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} })}\n`,
      env: makeCleanEnv(tmpDir),
    });
    assert.equal(res.code, 0, res.stderr);
    const msg = JSON.parse(res.stdout.trim());
    assert.equal(msg.result.tools[0].name, 'run_firmware');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('--login verifies token against /api/v1/me and writes ct.credentials/1 store', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/v1/me' && req.headers.authorization === 'Bearer ctk_login_verified_999') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          email: 'engineer@example.com',
          organization: { id: 'org-1', name: 'Bench Lab' },
          tokenId: 'tok-999',
        })
      );
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid token' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-mcp-login-'));

  try {
    const loginRes = await runCli(['--login', '--no-browser', '--server', baseUrl], {
      input: 'ctk_login_verified_999\n',
      env: makeCleanEnv(tmpDir),
    });
    assert.equal(loginRes.code, 0, loginRes.stderr);
    assert.match(loginRes.stderr, /engineer@example\.com/);
    assert.doesNotMatch(loginRes.stderr, /ctk_login_verified_999/);
    assert.doesNotMatch(loginRes.stdout, /ctk_login_verified_999/);

    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'credentials.json'), 'utf8'));
    assert.equal(saved.schemaVersion, 'ct.credentials/1');
    assert.equal(saved.defaultServer, baseUrl);
    assert.ok(saved.servers[baseUrl].token || saved.servers[baseUrl].protectedToken);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(tmpDir).mode & 0o777, 0o700, 'config directory must be 0700');
    }

    // Verify --status can read back the saved (and on Windows DPAPI-protected) credential
    const statusRes = await runCli(['--status', '--cloud-only', '--server', baseUrl], {
      env: makeCleanEnv(tmpDir),
    });
    assert.equal(statusRes.code, 0, statusRes.stderr);
    assert.match(statusRes.stdout, /Verify:\s+ok \(engineer@example\.com \[Bench Lab\]\)/);
    assert.doesNotMatch(statusRes.stdout, /ctk_login_verified_999/);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
