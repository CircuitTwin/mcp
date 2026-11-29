#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_SERVER = 'https://app.circuittwin.ai';
const DEFAULT_TOOLS = 'core';
const SCHEMA_VERSION = 'ct.credentials/1';
const TOKEN_PREFIX = 'ctk_';
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-03-26';
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function readPackageVersion() {
  for (const rel of ['../package.json', '../manifest.json']) {
    try {
      const raw = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
      const parsed = JSON.parse(raw);
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // ignore missing file
    }
  }
  return '0.1.0';
}

const PKG_VERSION = readPackageVersion();

function cleanEnvValue(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Ignore unexpanded MCPB template placeholders when optional user_config fields are blank.
  if (/^\$\{user_config\.[^}]+\}$/.test(trimmed)) return null;
  return trimmed;
}

function normalizeServer(raw) {
  const input = String(raw || '').trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid server URL "${input}": expected http:// or https://`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid server URL "${input}": expected http:// or https://`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Server URL cannot contain credentials, query strings, or fragments');
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '/mcp') {
    pathname = '';
  } else if (pathname.endsWith('/mcp')) {
    pathname = pathname.slice(0, -4);
  }
  const base = `${parsed.origin}${pathname}`.replace(/\/+$/, '');
  return {
    origin: base,
    mcpUrl: `${base}/mcp`,
  };
}

function isLoopbackUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isSecureTransport(urlStr) {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackUrl(urlStr));
  } catch {
    return false;
  }
}

function primaryConfigDir() {
  const ctDir = cleanEnvValue(process.env.CT_CONFIG_DIR);
  if (ctDir) return ctDir;
  if (process.platform === 'win32') {
    const appData = cleanEnvValue(process.env.APPDATA);
    if (appData) return path.join(appData, 'CircuitTwin');
  } else if (process.platform === 'darwin') {
    const home = os.homedir();
    if (home) return path.join(home, 'Library', 'Application Support', 'CircuitTwin');
  } else {
    const xdg = cleanEnvValue(process.env.XDG_CONFIG_HOME);
    if (xdg) return path.join(xdg, 'circuittwin');
    const home = os.homedir();
    if (home) return path.join(home, '.config', 'circuittwin');
  }
  const home = os.homedir();
  return home ? path.join(home, '.config', 'circuittwin') : null;
}

function candidateCredentialPaths() {
  const ctDir = cleanEnvValue(process.env.CT_CONFIG_DIR);
  if (ctDir) {
    return [path.join(ctDir, 'credentials.json')];
  }
  const paths = [];
  const primary = primaryConfigDir();
  if (primary) paths.push(path.join(primary, 'credentials.json'));
  const home = os.homedir();
  if (home) {
    const xdgFallback = path.join(home, '.config', 'circuittwin', 'credentials.json');
    if (!paths.includes(xdgFallback)) paths.push(xdgFallback);
  }
  return paths;
}

const dpapiCache = new Map();

function windowsDpapi(input, protect) {
  if (process.platform !== 'win32') return null;
  const script = protect
    ? "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()); $o=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($o))"
    : "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $o=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Text.Encoding]::UTF8.GetString($o))";
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const psPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const res = spawnSync(psPath, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (res.status !== 0 || typeof res.stdout !== 'string' || !res.stdout) {
    return null;
  }
  return res.stdout;
}

function readTokenFromEntry(entry, cacheKeyPrefix) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.token === 'string' && entry.token.trim().startsWith(TOKEN_PREFIX)) {
    return entry.token.trim();
  }
  if (typeof entry.protectedToken === 'string' && entry.protectedToken.trim() && process.platform === 'win32') {
    const cacheKey = `${cacheKeyPrefix}:${entry.protectedToken}`;
    if (dpapiCache.has(cacheKey)) {
      return dpapiCache.get(cacheKey);
    }
    const plain = windowsDpapi(entry.protectedToken.trim(), false);
    if (plain && plain.trim().startsWith(TOKEN_PREFIX)) {
      const cleaned = plain.trim();
      dpapiCache.set(cacheKey, cleaned);
      return cleaned;
    }
  }
  return null;
}

function readStoredCredentials(targetOrigin, hasExplicitServer) {
  for (const credPath of candidateCredentialPaths()) {
    let stat;
    let raw;
    try {
      stat = fs.statSync(credPath);
      raw = fs.readFileSync(credPath, 'utf8');
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const servers = parsed?.servers;
    if (!servers || typeof servers !== 'object') continue;
    const cachePrefix = `${credPath}:${stat.mtimeMs}`;

    // Exact normalized match for targetOrigin
    for (const [key, entry] of Object.entries(servers)) {
      try {
        if (normalizeServer(key).origin === targetOrigin) {
          const token = readTokenFromEntry(entry, `${cachePrefix}:${key}`);
          if (token) {
            return { token, server: targetOrigin, source: credPath };
          }
        }
      } catch {
        // skip malformed entry
      }
    }

    // If the user did not pin --server, fall back to defaultServer or single entry
    if (!hasExplicitServer) {
      const defKey = typeof parsed.defaultServer === 'string' ? parsed.defaultServer : null;
      if (defKey && servers[defKey]) {
        const token = readTokenFromEntry(servers[defKey], `${cachePrefix}:${defKey}`);
        if (token) {
          try {
            return { token, server: normalizeServer(defKey).origin, source: credPath };
          } catch {
            // ignore
          }
        }
      }
      const keys = Object.keys(servers);
      if (keys.length === 1) {
        const onlyKey = keys[0];
        const token = readTokenFromEntry(servers[onlyKey], `${cachePrefix}:${onlyKey}`);
        if (token) {
          try {
            return { token, server: normalizeServer(onlyKey).origin, source: credPath };
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return null;
}

function writeStoredCredential(serverOrigin, token, meta = {}) {
  const dir = primaryConfigDir();
  if (!dir) {
    throw new Error('Cannot locate a configuration directory; set CT_CONFIG_DIR.');
  }
  const credPath = path.join(dir, 'credentials.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore if directory permissions cannot be changed on this filesystem
    }
  }

  let store = { schemaVersion: SCHEMA_VERSION, defaultServer: serverOrigin, servers: {} };
  try {
    const existing = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    if (existing && typeof existing === 'object' && existing.servers && typeof existing.servers === 'object') {
      store = {
        schemaVersion: SCHEMA_VERSION,
        defaultServer: serverOrigin,
        servers: { ...existing.servers },
      };
    }
  } catch {
    // start fresh store
  }

  const entry = {};
  if (process.platform === 'win32') {
    const protectedToken = windowsDpapi(token, true);
    if (protectedToken) {
      entry.protectedToken = protectedToken;
    } else {
      entry.token = token;
    }
  } else {
    entry.token = token;
  }
  if (meta.user) entry.user = meta.user;
  if (meta.tokenId) entry.tokenId = meta.tokenId;

  store.defaultServer = serverOrigin;
  store.servers[serverOrigin] = entry;

  const tmpPath = path.join(dir, `.credentials.${process.pid}.tmp`);
  const payload = `${JSON.stringify(store, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore chmod failure on exotic filesystems
    }
  }
  fs.renameSync(tmpPath, credPath);
  return credPath;
}

function resolveConnection(opts) {
  const flagServer = opts.server ? opts.server.trim() : null;
  const envServer = cleanEnvValue(process.env.CIRCUITTWIN_SERVER) || cleanEnvValue(process.env.CT_SERVER);
  const explicitRaw = flagServer || envServer;
  const normalized = normalizeServer(explicitRaw || DEFAULT_SERVER);

  const envToken = cleanEnvValue(process.env.CIRCUITTWIN_TOKEN);
  if (envToken) {
    return {
      origin: normalized.origin,
      mcpUrl: normalized.mcpUrl,
      token: envToken,
      tokenSource: 'CIRCUITTWIN_TOKEN',
    };
  }

  const ctToken = cleanEnvValue(process.env.CT_TOKEN);
  const ctServer = cleanEnvValue(process.env.CT_SERVER);
  if (ctToken && (!flagServer || (ctServer && normalizeServer(ctServer).origin === normalized.origin))) {
    return {
      origin: normalized.origin,
      mcpUrl: normalized.mcpUrl,
      token: ctToken,
      tokenSource: 'CT_TOKEN',
    };
  }

  const stored = readStoredCredentials(normalized.origin, Boolean(explicitRaw));
  if (stored) {
    const storedNorm = normalizeServer(stored.server);
    return {
      origin: storedNorm.origin,
      mcpUrl: storedNorm.mcpUrl,
      token: stored.token,
      tokenSource: stored.source,
    };
  }

  return {
    origin: normalized.origin,
    mcpUrl: normalized.mcpUrl,
    token: null,
    tokenSource: null,
  };
}

function isExecutableFile(candidate) {
  if (!candidate) return false;
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findCtBinary() {
  const fromEnv = cleanEnvValue(process.env.CT_BIN);
  if (fromEnv && isExecutableFile(fromEnv)) return fromEnv;

  const exeName = process.platform === 'win32' ? 'ct.exe' : 'ct';
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = os.homedir();
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = cleanEnvValue(process.env.LOCALAPPDATA);
    if (localAppData) {
      candidates.push(path.join(localAppData, 'Programs', 'CircuitTwin', 'ct.exe'));
    }
    if (home) {
      candidates.push(path.join(home, '.local', 'bin', 'ct.exe'));
      candidates.push(path.join(home, '.cargo', 'bin', 'ct.exe'));
    }
  } else {
    if (home) {
      candidates.push(path.join(home, '.local', 'bin', 'ct'));
      candidates.push(path.join(home, '.cargo', 'bin', 'ct'));
    }
    candidates.push('/usr/local/bin/ct');
    candidates.push('/opt/homebrew/bin/ct');
  }

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function probeCtMcpSupport(ctBin) {
  try {
    const res = spawnSync(ctBin, ['mcp', '--help'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!res.error && res.status === 0) {
      return { supported: true, reason: null };
    }
    const rawReason =
      res.error?.message ||
      (res.stderr || res.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ||
      `exit status ${res.status ?? 'unknown'}`;
    return { supported: false, reason: rawReason };
  } catch (err) {
    return { supported: false, reason: err?.message || 'failed to execute ct' };
  }
}

function parseArgs(argv) {
  const opts = {
    help: false,
    version: false,
    login: false,
    status: false,
    local: false,
    cloudOnly: /^(1|true|yes)$/i.test(cleanEnvValue(process.env.CIRCUITTWIN_CLOUD_ONLY) || ''),
    allowCloud: true,
    noBrowser: false,
    server: null,
    tools: cleanEnvValue(process.env.CIRCUITTWIN_TOOLS) || DEFAULT_TOOLS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--login') {
      opts.login = true;
    } else if (arg === '--status') {
      opts.status = true;
    } else if (arg === '--local') {
      opts.local = true;
      opts.cloudOnly = false;
    } else if (arg === '--cloud-only' || arg === '--cloud') {
      opts.cloudOnly = true;
      opts.local = false;
    } else if (arg === '--no-allow-cloud') {
      opts.allowCloud = false;
    } else if (arg === '--no-browser') {
      opts.noBrowser = true;
    } else if (arg === '--server') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--server requires a URL argument');
      }
      opts.server = next;
      i += 1;
    } else if (arg.startsWith('--server=')) {
      opts.server = arg.slice('--server='.length);
    } else if (arg === '--tools') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('--tools requires a group list (e.g. core or all)');
      }
      opts.tools = next.trim();
      i += 1;
    } else if (arg.startsWith('--tools=')) {
      opts.tools = arg.slice('--tools='.length).trim();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(
    `@circuittwin/mcp ${PKG_VERSION}\n` +
      `Local stdio Model Context Protocol server for CircuitTwin.\n\n` +
      `Usage:\n` +
      `  circuittwin-mcp [options]\n\n` +
      `Options:\n` +
      `  --login             Open settings, verify a ctk_... token, and save credentials\n` +
      `  --status            Show detected mode, server URL, and sign-in status\n` +
      `  --local             Force local ct binary (ct mcp serve --allow-cloud)\n` +
      `  --cloud-only        Force HTTPS bridge to the CircuitTwin cloud endpoint\n` +
      `  --no-allow-cloud    Run local ct mcp serve without --allow-cloud\n` +
      `  --server <url>      Server origin (default: CIRCUITTWIN_SERVER or ${DEFAULT_SERVER})\n` +
      `  --tools <groups>    Cloud tool groups (default: ${DEFAULT_TOOLS}; use "all" for full set)\n` +
      `  -v, --version       Print version\n` +
      `  -h, --help          Show this help\n\n` +
      `Environment:\n` +
      `  CIRCUITTWIN_TOKEN   Personal access token (ctk_...)\n` +
      `  CIRCUITTWIN_SERVER  CircuitTwin server URL (default: ${DEFAULT_SERVER})\n` +
      `  CIRCUITTWIN_TOOLS   Cloud tool groups (default: ${DEFAULT_TOOLS})\n` +
      `  CT_BIN              Explicit path to local ct binary\n`
  );
}

function openBrowser(url) {
  try {
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch {
    // Non-fatal in headless shells
  }
}

async function verifyToken(origin, token) {
  if (!isSecureTransport(origin)) {
    throw new Error(`Refusing to send token over plain HTTP to non-loopback host: ${origin}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(`${origin}/api/v1/me`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': `circuittwin-mcp/${PKG_VERSION}`,
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const msg = json?.error?.message || json?.message || `HTTP ${res.status}`;
      throw new Error(`Server rejected token (${res.status}): ${msg}`);
    }
    return {
      user: json?.email || json?.user?.email || json?.id || null,
      workspace: json?.organization?.name || json?.organization?.id || null,
      tokenId: json?.tokenId || json?.token?.id || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runLogin(opts) {
  const { origin } = normalizeServer(
    opts.server || cleanEnvValue(process.env.CIRCUITTWIN_SERVER) || cleanEnvValue(process.env.CT_SERVER) || DEFAULT_SERVER
  );
  if (!isSecureTransport(origin)) {
    process.stderr.write(`Refusing to sign in over plain HTTP to non-loopback host: ${origin}\n`);
    process.exit(1);
  }

  const settingsUrl = `${origin}/app/settings`;
  if (process.stdin.isTTY) {
    if (!opts.noBrowser) {
      openBrowser(settingsUrl);
    }
    process.stderr.write(`Open ${settingsUrl} to create a personal access token (ctk_...).\n`);
    process.stderr.write('Paste token and press Enter: ');
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const token = await new Promise((resolve) => {
    let answered = false;
    rl.once('line', (line) => {
      answered = true;
      rl.close();
      resolve(line.trim());
    });
    rl.once('close', () => {
      if (!answered) resolve('');
    });
  });

  if (!token) {
    process.stderr.write('No token provided; sign-in cancelled.\n');
    process.exit(1);
  }
  if (!token.startsWith(TOKEN_PREFIX)) {
    process.stderr.write(`Token must start with "${TOKEN_PREFIX}". Generate one at ${settingsUrl}.\n`);
    process.exit(1);
  }

  let verified;
  try {
    verified = await verifyToken(origin, token);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }

  const savedPath = writeStoredCredential(origin, token, verified);
  const who = verified.user ? ` as ${verified.user}` : '';
  const ws = verified.workspace ? ` (workspace: ${verified.workspace})` : '';
  process.stderr.write(`Signed in to ${origin}${who}${ws}.\nCredentials saved to ${savedPath}\n`);
}

async function runStatus(opts) {
  const ctBin = findCtBinary();
  const conn = resolveConnection(opts);
  let mode;
  let ctProbe = null;
  if (opts.cloudOnly) {
    mode = 'cloud-bridge (--cloud-only)';
  } else if (ctBin) {
    ctProbe = probeCtMcpSupport(ctBin);
    if (ctProbe.supported) {
      mode = `local-ct (${ctBin})`;
    } else if (opts.local) {
      mode = `local-ct (${ctBin}) [unsupported: ${ctProbe.reason}]`;
    } else {
      mode = `cloud-bridge (local ct at ${ctBin} lacks 'mcp' subcommand; falling back to ${conn.mcpUrl})`;
    }
  } else if (opts.local) {
    mode = 'local-ct (ct binary not found)';
  } else {
    mode = 'cloud-bridge (ct binary not found)';
  }
  process.stdout.write(`Package: @circuittwin/mcp ${PKG_VERSION}\n`);
  process.stdout.write(`Mode:    ${mode}\n`);
  process.stdout.write(`Server:  ${conn.origin}\n`);
  process.stdout.write(`Tools:   ${opts.tools || DEFAULT_TOOLS}\n`);
  if (ctProbe && !ctProbe.supported) {
    process.stdout.write(
      `Hint:    Upgrade ct for local stdio MCP, or use the cloud bridge / hosted HTTP MCP (${conn.mcpUrl}).\n`
    );
    if (opts.local) {
      process.exitCode = 1;
    }
  } else if (!ctBin && opts.local) {
    process.stdout.write(
      `Hint:    Install ct from https://circuittwin.ai/docs/agents or run without --local to use the cloud bridge (${conn.mcpUrl}).\n`
    );
    process.exitCode = 1;
  }
  if (!conn.token) {
    process.stdout.write('Auth:    not signed in (set CIRCUITTWIN_TOKEN or run: npx @circuittwin/mcp --login)\n');
    return;
  }
  process.stdout.write(`Auth:    configured via ${conn.tokenSource}\n`);
  try {
    const info = await verifyToken(conn.origin, conn.token);
    const who = info.user || 'verified account';
    const ws = info.workspace ? ` [${info.workspace}]` : '';
    process.stdout.write(`Verify:  ok (${who}${ws})\n`);
  } catch (err) {
    process.stdout.write(`Verify:  failed (${err.message})\n`);
    process.exitCode = 1;
  }
}

function runLocalCt(ctBin, opts) {
  const args = ['mcp', 'serve'];
  if (opts.allowCloud) args.push('--allow-cloud');

  const env = { ...process.env };
  const token = cleanEnvValue(process.env.CIRCUITTWIN_TOKEN);
  const serverRaw = opts.server || cleanEnvValue(process.env.CIRCUITTWIN_SERVER);
  if (token && !cleanEnvValue(env.CT_TOKEN)) {
    env.CT_TOKEN = token;
    if (!cleanEnvValue(env.CT_SERVER)) {
      env.CT_SERVER = normalizeServer(serverRaw || DEFAULT_SERVER).origin;
    }
  } else if (serverRaw && !cleanEnvValue(env.CT_SERVER)) {
    env.CT_SERVER = normalizeServer(serverRaw).origin;
  }

  const child = spawn(ctBin, args, {
    stdio: 'inherit',
    env,
    windowsHide: true,
  });

  const forwardSignal = (sig) => {
    if (!child.killed) {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('error', (err) => {
    process.stderr.write(`Failed to start local ct (${ctBin}): ${err.message}\n`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
}

function buildMcpUrl(mcpUrl, toolsGroup) {
  const u = new URL(mcpUrl);
  if (toolsGroup) {
    u.searchParams.set('tools', toolsGroup);
  }
  return u.toString();
}

function authActionMessage(statusCode) {
  if (statusCode === 401) {
    return 'CircuitTwin authentication failed (HTTP 401). Set CIRCUITTWIN_TOKEN or run: npx @circuittwin/mcp --login';
  }
  return 'Not signed in to CircuitTwin. Set CIRCUITTWIN_TOKEN or run: npx @circuittwin/mcp --login';
}

function extractErrorMessage(text, status) {
  if (text) {
    try {
      const parsed = JSON.parse(text);
      const msg = parsed?.error?.message || parsed?.message;
      if (typeof msg === 'string' && msg.trim()) {
        return msg.trim();
      }
    } catch {
      const oneLine = text.replace(/\s+/g, ' ').trim();
      if (oneLine && !oneLine.startsWith('<')) {
        return oneLine.slice(0, 240);
      }
    }
  }
  return `CircuitTwin server returned HTTP ${status}`;
}

async function consumeSseMessages(response, onMessage) {
  const body = response.body;
  if (!body) return 0;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let dataLines = [];
  let count = 0;

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    try {
      const msg = JSON.parse(raw);
      count += 1;
      onMessage(msg);
    } catch {
      // ignore non-JSON SSE keepalive payloads
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIndex;
    while ((nlIndex = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, nlIndex);
      buffer = buffer.slice(nlIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        flushEvent();
      } else if (line.startsWith('data:')) {
        let content = line.slice(5);
        if (content.startsWith(' ')) content = content.slice(1);
        dataLines.push(content);
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    const line = buffer.replace(/\r$/, '');
    if (line.startsWith('data:')) {
      let content = line.slice(5);
      if (content.startsWith(' ')) content = content.slice(1);
      dataLines.push(content);
    }
  }
  flushEvent();
  return count;
}

function createStdioFramer(onMessage, onParseError) {
  let buf = Buffer.alloc(0);
  let outputMode = 'ndjson';

  const getOutputMode = () => outputMode;

  const tryConsume = () => {
    while (buf.length > 0) {
      // Trim leading CR/LF between messages
      let start = 0;
      while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buf = buf.subarray(start);
      }
      if (buf.length === 0) return;

      // Detect LSP / Content-Length framing
      const headAscii = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii');
      if (/^content-(length|type):/i.test(headAscii)) {
        outputMode = 'content-length';
        let sepIdx = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) return;

        const headerText = buf.subarray(0, sepIdx).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buf = buf.subarray(sepIdx + sepLen);
          onParseError('Invalid Content-Length header');
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        if (!Number.isFinite(length) || length < 0 || length > MAX_BUFFER_BYTES) {
          buf = Buffer.alloc(0);
          onParseError('Content-Length out of bounds');
          return;
        }
        const frameEnd = sepIdx + sepLen + length;
        if (buf.length < frameEnd) return;

        const bodyText = buf.subarray(sepIdx + sepLen, frameEnd).toString('utf8');
        buf = buf.subarray(frameEnd);
        try {
          onMessage(JSON.parse(bodyText));
        } catch {
          onParseError('Parse error');
        }
        continue;
      }

      // Newline-delimited JSON-RPC
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) return;
      const lineText = buf.subarray(0, nlIdx).toString('utf8').trim();
      buf = buf.subarray(nlIdx + 1);
      if (!lineText) continue;
      try {
        onMessage(JSON.parse(lineText));
      } catch {
        onParseError('Parse error');
      }
    }
  };

  return {
    push(chunk) {
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
      if (buf.length > MAX_BUFFER_BYTES) {
        buf = Buffer.alloc(0);
        onParseError('Request exceeds maximum frame size');
        return;
      }
      tryConsume();
    },
    end() {
      const trailing = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (!trailing) return;
      if (/^content-(length|type):/i.test(trailing)) return;
      try {
        onMessage(JSON.parse(trailing));
      } catch {
        onParseError('Parse error');
      }
    },
    getOutputMode,
  };
}

function startCloudBridge(opts) {
  let sessionId = null;
  let negotiatedProtocol = DEFAULT_PROTOCOL;
  let pendingCount = 0;
  let stdinEnded = false;
  let initInFlight = null;

  const writeMessage = (message) => {
    const json = JSON.stringify(message);
    if (framer.getOutputMode() === 'content-length') {
      const payload = Buffer.from(json, 'utf8');
      process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`);
      process.stdout.write(payload);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const replyResult = (id, result) => {
    writeMessage({ jsonrpc: '2.0', id, result });
  };

  const replyError = (id, code, message) => {
    writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const replyToolError = (id, text) => {
    replyResult(id, {
      isError: true,
      content: [{ type: 'text', text }],
    });
  };

  const maybeExit = () => {
    if (stdinEnded && pendingCount === 0) {
      // Allow Node's event loop to drain stdout and undici TLS handles cleanly
      // without triggering libuv UV_HANDLE_CLOSING assertions on Windows.
      process.exitCode = 0;
    }
  };

  const localInitializeResult = (params, authMsg) => {
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : null;
    const version = requested && SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL;
    negotiatedProtocol = version;
    return {
      protocolVersion: version,
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'circuittwin-mcp', version: PKG_VERSION },
      instructions: authMsg,
    };
  };

  const authFallbackToolList = (authMsg) => ({
    tools: [
      {
        name: 'circuittwin_auth_status',
        description: authMsg,
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    ],
  });

  async function forwardToCloud(message, conn) {
    if (!isSecureTransport(conn.origin)) {
      throw new Error(`Refusing to send credentials over plain HTTP to non-loopback host: ${conn.origin}`);
    }
    const targetUrl = buildMcpUrl(conn.mcpUrl, opts.tools);
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': `circuittwin-mcp/${PKG_VERSION}`,
    };
    if (conn.token) {
      headers.Authorization = `Bearer ${conn.token}`;
    }
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    if (negotiatedProtocol && message?.method !== 'initialize') {
      headers['MCP-Protocol-Version'] = negotiatedProtocol;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal: controller.signal,
      });

      const returnedSession = res.headers.get('mcp-session-id');
      if (returnedSession) {
        sessionId = returnedSession;
      }

      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    const method = typeof message.method === 'string' ? message.method : null;

    if (!method) {
      // Response or malformed message from client; ignore if no id.
      return;
    }

    if (method === 'ping' && hasId) {
      replyResult(id, {});
      return;
    }

    let conn;
    try {
      conn = resolveConnection(opts);
    } catch (err) {
      if (hasId) {
        replyError(id, -32000, err.message);
      }
      return;
    }

    // Handle local auth status helper tool if called after signing in
    if (
      method === 'tools/call' &&
      hasId &&
      message.params?.name === 'circuittwin_auth_status' &&
      conn.token
    ) {
      try {
        const info = await verifyToken(conn.origin, conn.token);
        const who = info.user || 'verified account';
        replyResult(id, {
          content: [
            {
              type: 'text',
              text: `Signed in to ${conn.origin} as ${who}. Refresh tools/list to load CircuitTwin tools.`,
            },
          ],
        });
      } catch (err) {
        replyToolError(id, `${authActionMessage(401)} (${err.message})`);
      }
      return;
    }

    // Fast path when no token is configured locally
    if (!conn.token) {
      if (!hasId) return; // notifications need no reply
      if (method === 'initialize') {
        // Probe upstream to handle live 401 cleanly while still returning a valid MCP handshake
        try {
          const res = await forwardToCloud(message, conn);
          if (res.ok) {
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('text/event-stream')) {
              await consumeSseMessages(res, (m) => {
                if (m?.result?.protocolVersion) negotiatedProtocol = m.result.protocolVersion;
                writeMessage(m);
              });
              return;
            }
            const data = await res.json();
            if (data?.result?.protocolVersion) negotiatedProtocol = data.result.protocolVersion;
            writeMessage(data);
            return;
          }
          // Drain body to release socket cleanly
          await res.text().catch(() => {});
        } catch {
          // Offline or unreachable without token: still complete handshake with auth instructions
        }
        replyResult(id, localInitializeResult(message.params, authActionMessage(0)));
        return;
      }
      if (method === 'tools/list') {
        replyResult(id, authFallbackToolList(authActionMessage(0)));
        return;
      }
      if (method === 'tools/call') {
        replyToolError(id, authActionMessage(0));
        return;
      }
      if (method === 'resources/list') {
        replyResult(id, { resources: [] });
        return;
      }
      if (method === 'prompts/list') {
        replyResult(id, { prompts: [] });
        return;
      }
      replyError(id, -32001, authActionMessage(0));
      return;
    }

    // Authenticated cloud proxy path
    let res;
    try {
      res = await forwardToCloud(message, conn);
    } catch (err) {
      if (!hasId) return;
      const reason = err?.name === 'AbortError' ? 'Request timed out' : err?.message || 'Network error';
      if (method === 'tools/call') {
        replyToolError(id, `CircuitTwin connection failed (${conn.origin}): ${reason}`);
      } else {
        replyError(id, -32000, `CircuitTwin connection failed (${conn.origin}): ${reason}`);
      }
      return;
    }

    if (res.status === 401) {
      await res.text().catch(() => {});
      sessionId = null;
      if (!hasId) return;
      const msg = authActionMessage(401);
      if (method === 'initialize') {
        replyResult(id, localInitializeResult(message.params, msg));
      } else if (method === 'tools/list') {
        replyResult(id, authFallbackToolList(msg));
      } else if (method === 'tools/call') {
        replyToolError(id, msg);
      } else {
        replyError(id, -32001, msg);
      }
      return;
    }

    if (res.status === 202 || res.status === 204) {
      await res.text().catch(() => {});
      return;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (!hasId) return;
      const detail = extractErrorMessage(errText, res.status);
      if (method === 'tools/call') {
        replyToolError(id, detail);
      } else {
        replyError(id, -32000, detail);
      }
      return;
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      const emitted = await consumeSseMessages(res, (sseMsg) => {
        if (method === 'initialize' && sseMsg?.result?.protocolVersion) {
          negotiatedProtocol = sseMsg.result.protocolVersion;
        }
        writeMessage(sseMsg);
      });
      if (emitted === 0 && hasId) {
        replyError(id, -32000, 'Empty event stream returned by CircuitTwin MCP endpoint');
      }
      return;
    }

    const bodyText = await res.text();
    if (!bodyText.trim()) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      if (hasId) {
        replyError(id, -32000, 'CircuitTwin MCP endpoint returned invalid JSON');
      }
      return;
    }

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        writeMessage(item);
      }
      return;
    }

    if (method === 'initialize' && parsed?.result?.protocolVersion) {
      negotiatedProtocol = parsed.result.protocolVersion;
    }
    writeMessage(parsed);
  }

  const enqueue = (msg) => {
    pendingCount += 1;
    const isInit = msg && typeof msg === 'object' && msg.method === 'initialize';
    const run = async () => {
      if (!isInit && initInFlight) {
        await initInFlight;
      }
      await handleMessage(msg);
    };
    const task = run()
      .catch((err) => {
        process.stderr.write(`circuittwin-mcp error: ${err?.message || err}\n`);
      })
      .finally(() => {
        if (isInit && initInFlight === task) {
          initInFlight = null;
        }
        pendingCount -= 1;
        maybeExit();
      });
    if (isInit) {
      initInFlight = task;
    }
  };

  const framer = createStdioFramer(
    (msg) => {
      if (Array.isArray(msg)) {
        for (const item of msg) enqueue(item);
      } else {
        enqueue(msg);
      }
    },
    (parseErr) => {
      replyError(null, -32700, parseErr);
    }
  );

  process.stdin.on('data', (chunk) => {
    framer.push(chunk);
  });
  process.stdin.on('end', () => {
    framer.end();
    stdinEnded = true;
    maybeExit();
  });
  process.stdin.on('error', () => {
    stdinEnded = true;
    maybeExit();
  });
  process.stdin.resume();
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\nRun "circuittwin-mcp --help" for usage.\n`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.version) {
    process.stdout.write(`@circuittwin/mcp ${PKG_VERSION}\n`);
    return;
  }
  if (opts.login) {
    await runLogin(opts);
    return;
  }
  if (opts.status) {
    await runStatus(opts);
    return;
  }

  if (!opts.cloudOnly) {
    const ctBin = findCtBinary();
    if (ctBin) {
      const probe = probeCtMcpSupport(ctBin);
      if (probe.supported) {
        runLocalCt(ctBin, opts);
        return;
      }
      const targetUrl = (() => {
        try {
          return resolveConnection(opts).mcpUrl;
        } catch {
          return `${DEFAULT_SERVER}/mcp`;
        }
      })();
      if (opts.local) {
        process.stderr.write(
          `Local ct binary (${ctBin}) does not support the 'mcp' subcommand (${probe.reason}).\n` +
            `Upgrade ct from https://circuittwin.ai/docs/agents, run without --local to fall back to the cloud bridge, or connect directly to hosted HTTP MCP (${targetUrl}).\n`
        );
        process.exit(1);
      }
      process.stderr.write(
        `Local ct binary (${ctBin}) does not support the 'mcp' subcommand (${probe.reason}); falling back to cloud-bridge mode (${targetUrl}).\n`
      );
    } else if (opts.local) {
      process.stderr.write(
        'Local ct binary not found on PATH or standard install locations.\n' +
          'Install ct from https://circuittwin.ai/docs/agents or run without --local to use the cloud bridge.\n'
      );
      process.exit(1);
    }
  }

  startCloudBridge(opts);
}

main().catch((err) => {
  process.stderr.write(`circuittwin-mcp fatal: ${err?.message || err}\n`);
  process.exit(1);
});
