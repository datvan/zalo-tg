import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zalo-tg-test-'));
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
process.env.SOCIAL_VIDEO_QUEUE_DIR = path.join(process.env.DATA_DIR, 'queue');
