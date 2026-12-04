import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { executeDataCleanup, planDataCleanup, type DataCleanupExecuteOptions, type DataCleanupResult } from './dataCleanup.js';
import { createDataCleanupService } from './dataCleanupService.js';
import { PROJECT_ROOT, dataPath } from './paths.js';

// Process command lines can contain credentials. Never include them in errors or output.
export function profilesFromProcessOutput(output: string): string[] {
  const processes: unknown = JSON.parse(output);
  if (!Array.isArray(processes)) throw new Error('Browser discovery failed');
  return processes.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object' || typeof (item as { CommandLine?: unknown }).CommandLine !== 'string') throw new Error('Browser discovery incomplete');
    const command = (item as { CommandLine: string }).CommandLine;
    const match = command.match(/(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))(?=\s|$)/i);
    if (!match) {
      const tokens = [...command.matchAll(/(?:[^\s"\\]+|\\.|"(?:[^"\\]|\\.)*")+/g)];
      let end = 0;
      for (const token of tokens) {
        if (command.slice(end, token.index).trim()) throw new Error('Browser command unknown');
        end = token.index + token[0].length;
      }
      if (command.slice(end).trim() || tokens.some(token => /^--user-data-dir(?:=|$)/i.test(token[0]))) throw new Error('Browser profile unknown');
      const types = tokens.filter(token => /^--type(?:=|$)/i.test(token[0]));
      if (types.length === 1 && /^--type=(?:renderer|gpu-process|utility|crashpad-handler)$/i.test(types[0][0])) return [];
      throw new Error('Browser profile unknown');
    }
    const profile = match[1] ?? match[2];
    if (!path.isAbsolute(profile)) throw new Error('Browser profile unknown');
    return [path.resolve(profile)];
  });
}

export function discoverBusyProfiles(readProcesses: () => string = readWindowsProcesses): string[] {
  try { return profilesFromProcessOutput(readProcesses()); }
  catch { throw new Error('Không thể kiểm tra đầy đủ tiến trình trình duyệt hoặc profile đang dùng'); }
}

function readWindowsProcesses(): string {
  if (process.platform !== 'win32') throw new Error('Browser discovery unsupported');
  const script = `$ErrorActionPreference = 'Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name = 'brave.exe' OR Name = 'chromium.exe' OR Name = 'vivaldi.exe' OR Name = 'opera.exe'" | Select-Object CommandLine)`;
  const result = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0) throw new Error('Browser discovery failed');
  return result.stdout;
}

export function dryCleanupSummary(readProcesses?: () => string) {
  if (path.resolve(dataPath()) !== path.join(PROJECT_ROOT, 'data')) throw new Error('Custom data directory unsupported');
  let busyProfilePaths: string[] = [], discoveryFailed = false;
  try { busyProfilePaths = discoverBusyProfiles(readProcesses); } catch { discoveryFailed = true; }
  const plan = planDataCleanup({ root: PROJECT_ROOT, now: new Date(), busyProfilePaths });
  if (discoveryFailed) plan.warnings.push('Browser process discovery incomplete; cache cleanup remains disabled.');
  return { dryRun: true, plannedFiles: plan.totalFiles, plannedCandidates: plan.candidates.length, plannedMB: Number((plan.totalBytes / 1024 ** 2).toFixed(2)), reportOnlyCandidates: plan.reportOnly.length, reportOnlyFiles: plan.reportOnlyFiles, reportOnlyMB: Number((plan.reportOnlyBytes / 1024 ** 2).toFixed(2)), skippedBrowserCleanup: true, capBlocked: plan.overLimit, warnings: plan.warnings };
}

export function createCleanupRuntime(options: {
  root: string; dataDir: string; adminUserIds: readonly number[]; enabled: boolean; forceDryRun: boolean;
  queueBusy: () => boolean; send: (admin: number, message: string) => Promise<unknown>;
  discover?: () => string[]; now?: () => Date;
}) {
  const admins = [...new Set(options.adminUserIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!admins.length || path.resolve(options.dataDir) !== path.join(path.resolve(options.root), 'data')) return null;
  const discover = options.discover ?? discoverBusyProfiles;
  let result: DataCleanupResult | undefined;
  let dryRun = true;
  let discoveryFailed = false;
  return createDataCleanupService({
    root: options.root, enabled: options.enabled, forceDryRun: options.forceDryRun,
    now: options.now ?? (() => new Date()), queueBusy: options.queueBusy, discoverBusyProfiles: () => {
      discoveryFailed = false;
      try { return discover(); } catch { discoveryFailed = true; return []; }
    },
    execute: (input: DataCleanupExecuteOptions) => {
      result = undefined;
      dryRun = input.dryRun !== false;
      const busyProfileProvider = () => {
        if (options.queueBusy()) throw new Error('Queue busy');
        return [];
      };
      result = executeDataCleanup({ ...input, busyProfileProvider });
      if (discoveryFailed) result.plan.warnings.push('Browser process discovery incomplete; cache cleanup remains disabled.');
      return result;
    },
    notify: async (summary: string) => {
      const normal = summary.startsWith('Cleanup dry-run:') || summary.startsWith('Cleanup applied:');
      const warning = summary.startsWith('Cleanup state invalid or unreadable;')
        ? 'Cảnh báo dọn dẹp: trạng thái không hợp lệ hoặc không đọc được; đã dừng dọn dẹp. Cần khôi phục thủ công.'
        : summary.startsWith('Cleanup lock owner cannot be confirmed active.')
          ? 'Cảnh báo dọn dẹp: không xác nhận được chủ khóa còn hoạt động; đã chặn dọn dẹp. Cần kiểm tra và khôi phục thủ công.'
          : /^Cleanup slot .+ interrupted and skipped;/.test(summary)
            ? 'Cảnh báo dọn dẹp: lượt trước bị gián đoạn và đã bỏ qua; lần chạy theo lịch tiếp theo sẽ chạy thử.'
            : 'Cảnh báo dọn dẹp: scheduler gặp sự cố; cần kiểm tra thủ công.';
      const cap = result && (result.plan.overLimit || result.skipped.some(s => s.reason === 'fresh plan over limit'));
      const message = !normal ? warning : result
        ? `Dọn dẹp ${dryRun ? 'chạy thử' : 'đã áp dụng'}: có thể xóa ${result.plan.candidates.length} mục, ${result.plan.totalFiles} tệp, ${(result.plan.totalBytes / 1024 ** 2).toFixed(2)} MB; chỉ báo cáo ${result.plan.reportOnly.length} mục, ${result.plan.reportOnlyFiles} tệp, ${(result.plan.reportOnlyBytes / 1024 ** 2).toFixed(2)} MB. Cache trình duyệt bỏ qua vì chưa có khóa độc quyền.${discoveryFailed ? ' Không kiểm tra đầy đủ tiến trình trình duyệt.' : ''} Đã xóa ${result.deleted.length} mục, ${result.deletedFiles ?? 0} tệp, giải phóng ${(result.freedBytes / 1024 ** 2).toFixed(2)} MB; bỏ qua ${result.skipped.length}, lỗi ${result.errors.length}, cảnh báo ${result.plan.warnings.length}; vượt giới hạn: ${cap ? 'có' : 'không'}.`
        : `Dọn dẹp ${dryRun ? 'chạy thử' : 'đã áp dụng'}: thực thi thất bại; lỗi 1.`;
      const deliveries = await Promise.allSettled(admins.map(admin => options.send(admin, message)));
      if (deliveries.some(delivery => delivery.status === 'rejected')) throw new Error('Cleanup notification failed');
    },
  });
}
