import type { BridgeHealth } from '../health.js';
export interface RecoveryConfig {
  maxZaloEventAgeMs?: number; minZaloRuntimeBeforeStaleMs?: number; maxTgActiveAgeMs?: number;
  maxBidirectionalSilenceMs?: number; maxTrafficSilenceMs?: number; activeStartHour?: number; activeEndHour?: number;
}
export function recoveryDecision(h: Partial<BridgeHealth>, now = Date.now(), cfg: RecoveryConfig = {}): { reason: string; confirmed: boolean } | undefined {
  const age = (ts?: string) => ts && Number.isFinite(Date.parse(ts)) ? now - Date.parse(ts) : Infinity;
  if (h.zaloLoginRequired || /code[= ](?:3000|3003)\b/.test(h.lastError ?? '')) return;
  if (h.zaloConnectionState === 'disconnected') return { reason: 'zalo-disconnected', confirmed: true };
  const recoveryAge = age(h.zaloRecoveryStartedAt || h.lastTrafficAt || h.lastZaloEventAt || h.lastZaloToTgSuccessAt);
  if ((h.status === 'degraded' || h.status === 'error') && /\bzalo\b.*\breconnect\b/i.test(h.lastError ?? '')
    && Number.isFinite(recoveryAge) && recoveryAge >= 15 * 60_000) return { reason: 'zalo-reconnect-stuck', confirmed: true };
  const started = age(h.zaloStartedAt || h.startedAt);
  if (!Number.isFinite(started) || started < (cfg.minZaloRuntimeBeforeStaleMs ?? 30 * 60_000)) return;
  const zaloAge = age(h.lastZaloEventAt || h.lastZaloToTgSuccessAt);
  const tgAge = Math.min(age(h.lastTelegramUpdateAt), age(h.lastTgToZaloSuccessAt));
  const trafficAge = age(h.lastTrafficAt || h.lastZaloEventAt || h.lastTelegramUpdateAt || h.lastTgToZaloSuccessAt || h.lastZaloToTgSuccessAt);
  const hasZalo = Boolean(h.lastZaloEventAt || h.lastZaloToTgSuccessAt), hasTg = Boolean(h.lastTelegramUpdateAt || h.lastTgToZaloSuccessAt);
  const hour = new Date(now).getHours(), start = cfg.activeStartHour ?? 8, end = cfg.activeEndHour ?? 23;
  const active = start <= end ? hour >= start && hour < end : hour >= start || hour < end;
  let reason: string | undefined;
  if (active && hasTg && hasZalo && tgAge > (cfg.maxBidirectionalSilenceMs ?? 3 * 60 * 60_000) && zaloAge > (cfg.maxBidirectionalSilenceMs ?? 3 * 60 * 60_000)) reason = 'bidirectional-half-dead';
  else if (hasZalo && tgAge <= (cfg.maxTgActiveAgeMs ?? 30 * 60_000) && zaloAge > (cfg.maxZaloEventAgeMs ?? 3 * 60 * 60_000)) reason = 'zalo-listener-stale';
  else if (active && (h.lastTrafficAt || hasTg || hasZalo) && trafficAge > (cfg.maxTrafficSilenceMs ?? 3 * 60 * 60_000)) reason = 'bridge-traffic-stale';
  return reason ? { reason, confirmed: false } : undefined;
}
