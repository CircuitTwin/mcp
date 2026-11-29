#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let outPath = path.join(pkgRoot, 'dist', 'circuittwin-mcp.mcpb');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith('--out=')) {
      outPath = path.resolve(argv[i].slice('--out='.length));
    }
  }
  return { outPath };
}

// Standard IEEE 802.3 CRC-32 table
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = dosDateTime(new Date());

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(rawBuf);

    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const body = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const flags = 0x0800; // UTF-8 filenames
    const unixMode = (entry.executable ? 0o100755 : 0o100644) << 16;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length

    localParts.push(localHeader, nameBuf, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central file header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix, 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(unixMode >>> 0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // relative offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildManifest(pkg) {
  return {
    manifest_version: '0.3',
    dxt_version: '0.3',
    name: 'circuittwin',
    display_name: 'CircuitTwin',
    version: pkg.version,
    description:
      'Run unmodified embedded firmware on digital twins of boards and systems from local or cloud workspaces.',
    long_description:
      'Local stdio Model Context Protocol server for CircuitTwin. Automatically spawns the local ct binary when installed (offline ELF execution plus cloud suites) or bridges directly to the CircuitTwin cloud endpoint over HTTPS.',
    author: {
      name: 'CircuitTwin',
      url: 'https://circuittwin.ai',
    },
    homepage: 'https://circuittwin.ai/docs/agents',
    documentation: 'https://circuittwin.ai/docs/agents',
    repository: {
      type: 'git',
      url: 'https://github.com/CircuitTwin/mcp',
    },
    icon: 'icon.png',
    license: pkg.license || 'MIT',
    keywords: ['circuittwin', 'embedded', 'firmware', 'simulation', 'digital-twin', 'mcp'],
    compatibility: {
      platforms: ['darwin', 'win32', 'linux'],
      runtimes: {
        node: '>=18.0.0',
      },
    },
    server: {
      type: 'node',
      entry_point: 'server/circuittwin-mcp.mjs',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/circuittwin-mcp.mjs'],
        env: {
          CIRCUITTWIN_TOKEN: '${user_config.token}',
          CIRCUITTWIN_SERVER: '${user_config.server_url}',
        },
      },
    },
    user_config: {
      token: {
        type: 'string',
        title: 'Personal Access Token',
        description:
          'Optional ctk_... token from https://app.circuittwin.ai/app/settings (leave blank to use saved ct login credentials).',
        sensitive: true,
        required: false,
      },
      server_url: {
        type: 'string',
        title: 'Server URL',
        description: 'CircuitTwin server origin (defaults to https://app.circuittwin.ai).',
        default: 'https://app.circuittwin.ai',
        required: false,
      },
    },
  };
}

function main() {
  const { outPath } = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
  const manifest = buildManifest(pkg);

  const serverSource = fs.readFileSync(path.join(pkgRoot, 'bin', 'circuittwin-mcp.mjs'));
  const iconPng = fs.readFileSync(path.join(pkgRoot, 'assets', 'icon.png'));
  const licenseTxt = fs.readFileSync(path.join(pkgRoot, 'LICENSE'));
  const readmeMd = fs.readFileSync(path.join(pkgRoot, 'README.md'));

  const entries = [
    { name: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n`, executable: false },
    { name: 'server/circuittwin-mcp.mjs', data: serverSource, executable: true },
    { name: 'icon.png', data: iconPng, executable: false },
    { name: 'LICENSE', data: licenseTxt, executable: false },
    { name: 'README.md', data: readmeMd, executable: false },
  ];

  const zipBuf = buildZip(entries);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, zipBuf);

  process.stdout.write(`Built ${outPath} (${zipBuf.length} bytes, ${entries.length} entries)\n`);
  for (const e of entries) {
    const rawLen = Buffer.isBuffer(e.data) ? e.data.length : Buffer.byteLength(e.data, 'utf8');
    process.stdout.write(`  - ${e.name} (${rawLen} bytes)\n`);
  }
}

main();
