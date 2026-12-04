import { readFileSync } from 'node:fs';
import path from 'node:path';
import { dataPath } from './utils/paths.js';
import { writeJson } from './utils/atomicJson.js';

export type HealthStatus = 'starting' | 'ok' | 'error' | 'degraded' | 'stopping';

export interface BridgeHealth {
  pid: number;
  startedAt: string;
  updatedAt: string;
  status: HealthStatus;
  telegramStartedAt?: string;
  zaloStartedAt?: string;
  lastTelegramUpdateAt?: string;
  lastTelegramPollAt?: string;
  lastZaloEventAt?: string;
  lastTgToZaloSuccessAt?: string;
  lastZaloToTgSuccessAt?: string;
  lastTrafficAt?: string;
  zaloConnectionState?: 'connected' | 'disconnected';
  zaloRecoveryStartedAt?: string;
  zaloLoginRequired?: boolean;
  queueRunning: boolean;
  queueLength: number;
  currentJob?: string;
  currentJobStartedAt?: string;
  lastError?: string;
  fbSessionStatus?: 'authenticated' | 'logged-out' | 'checkpoint' | 'unknown';
  fbSessionOk?: boolean;
  fbSessionCheckedAt?: string;
  fbSessionError?: string;
  fbSessionExpiresAt?: string;
  ytDlpOk?: boolean;
  ytDlpCheckedAt?: string;
  ytDlpError?: string;
  ytDlpVersion?: string;
}


export function createHealth(directory: string, now: () => number = Date.now) {
  const healthPath = path.join(directory, 'health.json');
  let heartbeat: NodeJS.Timeout | undefined;
  let enabled = false;
  let state: BridgeHealth = { pid: process.pid, startedAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString(), status: 'starting', queueRunning: false, queueLength: 0 };
  const markHealth = (patch: Partial<BridgeHealth>) => {
    const lastTrafficAt = patch.lastTrafficAt ?? patch.lastTelegramUpdateAt ?? patch.lastZaloEventAt ?? patch.lastTgToZaloSuccessAt ?? patch.lastZaloToTgSuccessAt;
    state = { ...state, ...patch, ...(lastTrafficAt ? { lastTrafficAt } : {}), pid: process.pid, updatedAt: new Date(now()).toISOString() };
    if (enabled) try { writeJson(healthPath, state); } catch (error) { console.warn('[Health] write failed:', error); }
  };
  return {
    healthPath, markHealth,
    markError(error: unknown) { markHealth({ status: 'error', lastError: (error instanceof Error ? error.message : String(error)).slice(0, 1000) }); },
    getHealth(): BridgeHealth { return { ...state }; },
    readHealthFile(): BridgeHealth | undefined { try { return JSON.parse(readFileSync(healthPath, 'utf8')); } catch { return undefined; } },
    startHealth(): () => void {
      if (!heartbeat) {
        enabled = true; markHealth({ status: 'starting' });
        heartbeat = setInterval(() => markHealth({}), 60_000); heartbeat.unref();
      }
      return () => { if (heartbeat) clearInterval(heartbeat); heartbeat = undefined; enabled = false; };
    },
  };
}
const runtime = createHealth(dataPath());
export const { healthPath, markHealth, markError, getHealth, readHealthFile, startHealth } = runtime;
