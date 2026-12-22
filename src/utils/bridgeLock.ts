import { createHash } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export function bridgeLockName(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  const hash = createHash('sha256').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved).digest('hex').slice(0, 16);
  const name = `zalo-tg-bridge-${hash}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${name}`;
  if (process.platform === 'linux') return `\0${name}`;
  return path.join(os.tmpdir(), `${name}.sock`);
}

async function listen(name: string): Promise<net.Server | null> {
  const server = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') resolve(null);
      else reject(err);
    });
    server.listen(name, () => resolve(server));
  });
}

async function refused(name: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(name);
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') resolve(true);
      else if (err.code === 'ENOENT' || err.code === 'EACCES') resolve(false);
      else reject(err);
    });
  });
}

export async function acquireBridgeLock(dataDir: string): Promise<net.Server | null> {
  const name = bridgeLockName(dataDir);
  let server = await listen(name);
  if (!server && process.platform !== 'win32' && process.platform !== 'linux' && await refused(name)) {
    try { await unlink(name); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    server = await listen(name);
  }
  if (!server) return null;
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'bridge-lock.json'), JSON.stringify({
      pid: process.pid,
      processStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    }));
    server.unref();
    return server;
  } catch (err) {
    server.close();
    throw err;
  }
}
