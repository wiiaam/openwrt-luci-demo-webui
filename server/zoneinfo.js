// Timezone table, read from upstream LuCI's generated luci.zoneinfo module.

import fs from 'node:fs';
import { VENDOR } from './paths.js';

const src = fs.readFileSync(`${VENDOR}/modules/luci-base/ucode/zoneinfo.uc`, 'utf8');
const zones = [...src.matchAll(/^\s*'([^']+)':\s*'([^']*)',?$/gm)].map((m) => [m[1], m[2]]);

export default zones;
