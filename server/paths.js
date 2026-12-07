import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VENDOR = path.join(ROOT, 'vendor', 'luci');
export const DATA = path.join(ROOT, 'data');
export const STATE = process.env.LUCI_DEMO_STATE ?? path.join(ROOT, '.state');
