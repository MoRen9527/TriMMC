/** N4a/CA-02 白盒：M 面命令白名单门（门纯函数 env 全形+routes 挂线结构断言·负路径案具名）。
 *  运行形：node --import tsx --test test/cron/allowlist-gate.test.ts */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cronCommandHttpAllowed } from '../../src/cron/allowlist-gate.js';

const ENV = 'TRIMC_CRON_COMMAND_ALLOWLIST';
const setEnv = (v: string) => { process.env[ENV] = v; };
const clearEnv = () => { delete process.env[ENV]; };

test('门形（CA-01 镜像）：精确等值/trim 容忍/非等值拒/空集 fail-closed', () => {
  setEnv('node /srv/x/job-a.js, node /srv/x/job-b.js');
  try {
    assert.equal(cronCommandHttpAllowed('node /srv/x/job-a.js'), true);          // 精确等值（trim 后）
    assert.equal(cronCommandHttpAllowed('  node /srv/x/job-b.js  '), true);      // trim 容忍
    assert.equal(cronCommandHttpAllowed('node /srv/x/job-a.js --extra'), false); // 负路径案：前缀扩展=非等值拒
    assert.equal(cronCommandHttpAllowed('node /srv/x/job-A.js'), false);         // 负路径案：大小写敏感
  } finally { clearEnv(); }
  clearEnv();
  assert.equal(cronCommandHttpAllowed('anything'), false);                        // 负路径案：空集=fail-closed 最保守
});

test('command 缺省 job 不受影响（heartbeat/systemPrompt 型·门零涉）', () => {
  clearEnv();
  assert.equal(cronCommandHttpAllowed(''), true);
  assert.equal(cronCommandHttpAllowed(undefined), true);
  assert.equal(cronCommandHttpAllowed('   '), true);
  setEnv('node /srv/x/job-a.js');
  try {
    assert.equal(cronCommandHttpAllowed(undefined), true);
  } finally { clearEnv(); }
});

test('routes 挂线结构断言：POST+PATCH 双入口门在位（CA-02 覆盖面）', () => {
  const src = readFileSync(new URL('../../src/cron/routes.ts', import.meta.url), 'utf8');
  const hits = src.split('cronCommandHttpAllowed(body.command)').length - 1;
  assert.equal(hits, 2, `挂线数=${hits}（POST+PATCH 双入口·CA-02 覆盖面）`);
  assert.match(src, /403[\s\S]{0,80}command_not_allowed/, '403 拒形具名在');
  assert.match(src, /import \{ cronCommandHttpAllowed \} from '\.\/allowlist-gate\.js'/, '门 import 在');
});
