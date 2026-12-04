import 'dotenv/config';
import { register } from 'tsx/esm/api';
register();
try {
  const { dryCleanupSummary } = await import('../src/utils/dataCleanupRuntime.ts');
  console.log(JSON.stringify(dryCleanupSummary()));
} catch (error) {
  const known = ['Custom data directory unsupported', 'Không thể kiểm tra đầy đủ tiến trình trình duyệt hoặc profile đang dùng'];
  const reason = error instanceof Error && known.includes(error.message) ? error.message : 'Không thể lập kế hoạch an toàn';
  console.error(JSON.stringify({ dryRun: true, skipped: true, error: reason }));
  process.exitCode = 1;
}
