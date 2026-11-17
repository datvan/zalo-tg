export function serializeTerminalEnvelope(payload: Record<string, unknown>): string {
  if (!['snapshot', 'event', 'section', 'shutdown', 'quit'].includes(String(payload.type))) throw new Error('Unknown terminal envelope type');
  return `${JSON.stringify(payload)}\n`;
}
