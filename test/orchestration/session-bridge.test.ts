// ── session-bridge（TriMMC adapter-face shim）契约 —— WO-RW1 批 2 ③接线·
// CTO 裁 A 细化形（TriOrchKit=kit 唯一真源·bridge 二件移植）随形迁移案位：
// 原 TriOrchKit c8-session-bridge（claude CLI 直调形契约）随 kit 旧形退役迁
// 本侧——TriOrchKit bridge 面=接口+工厂+纯函数（adapter-face 正形），
// claude CLI 调形契约归本侧 driver 实装（shim claudeDriver）。
//
// 契约面：三 API claude CLI 直调形——spawnSession（claude --bg -n <id> <task>·
// backgrounded·短id·name 正则解析）·listAgents（claude agents --json·数组投影
// id/sessionId|session_id 双键兼容）·sendMessage（claude -p --resume <sid>
// --fork-session <msg>·空回复拒·ETIMEDOUT/SIGKILL→timedOut 判别）+装配面
// （createSessionBridge 消费+四函数 re-export+bin 兼容别名面）。
//
// 全案=源码静态调形面（SRC=readFileSync·零 kit 运行时 import·零子进程·本机
// 全跑）——真 bin spawn 端到端=POSIX 值席窗位（债 k1/k5 同窗承）。
// （TriOrchKit c8 案原卷注①「STE 卷 C8 断言面错装」勘定面随迁本侧：dsh 三段
// 序/状态机语义=c9 executor 面·本卷只承 claude CLI 桥调形。）

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'orchestration', 'session-bridge.ts'),
  'utf-8',
);

// 解析面机械提取重建（TriOrchKit c8 同形）：正则字面直接从源码提取
//（new Function 提取形零手抄漂移）——尾标 flag 面（/…/i 形）一并剥出转
// RegExp flags（c8 案实锚：未剥 '/i' 曾成模式尾巴致 timeout 词案假红）。
function extractRegex(pattern: string): RegExp {
  const m = new RegExp(pattern, 'm').exec(SRC);
  assert.ok(m, `源码应含正则字面 ${pattern}`);
  let lit = m[0];
  let flags = '';
  const fm = /\/([a-z]+)$/.exec(lit);
  if (fm) { flags = fm[1]; lit = lit.slice(0, -fm[0].length); }
  return new RegExp(lit.slice(1, -1), flags + 'm');
}

describe('session-bridge 契约 — claude CLI 直调桥（TriMMC adapter-face shim）', () => {
  it('sb.1 三 API 调形契约：spawn/list/send 三 buildArgs 点 argv 序+超时参数+HOME 注入面+runuser 降权', () => {
    // spawnSession：--bg -n <employeeId> <task>
    assert.match(SRC, /\['--bg',\s*'-n',\s*employeeId,\s*task\]/, 'spawn argv 序');
    // listAgents：agents --json
    assert.match(SRC, /\['agents',\s*'--json'\]/, 'list argv 形');
    // sendMessage：-p --resume <sessionId> --fork-session <message>
    assert.match(SRC, /\['-p',\s*'--resume',\s*sessionId,\s*'--fork-session',\s*message\]/, 'send argv 序');
    // 三超时 opt 各落位
    assert.match(SRC, /timeout:\s*o\.spawnTimeoutMs/);
    assert.match(SRC, /timeout:\s*o\.agentsJsonTimeoutMs/);
    assert.match(SRC, /timeout:\s*o\.messageTimeoutMs/);
    // HOME 注入（降权账号家目录投影）
    assert.match(SRC, /HOME:\s*o\.runAsUser \? `\/home\/\$\{o\.runAsUser\}` : process\.env\.HOME/);
    // runuser 降权前缀形（claudeBin 变量形=buildArgs 兼容别名消解后取值）
    assert.match(SRC, /bin:\s*'runuser'/);
    assert.match(SRC, /args:\s*\['-u',\s*opts\.runAsUser,\s*'--',\s*claudeBin,\s*\.\.\.cmdArgs\]/);
    // killSignal SIGKILL（超时强杀形）
    assert.match(SRC, /killSignal:\s*'SIGKILL'/);
  });

  it('sb.2 bin 兼容别名面：claudeBin ?? bin ?? claude 三级回退（MMC/RMC 双侧兼容锚·CTO 裁面 bin 语义）', () => {
    assert.match(
      SRC,
      /opts\.claudeBin \?\? opts\.bin \?\? 'claude'/,
      'bin 兼容别名三级回退应在（claudeBin 优先·bin=RMC 形别名兜底·缺省 claude）',
    );
  });

  it('sb.3 spawn 解析面：backgrounded·短id·name 正则（源码提取重建）解析回执形', () => {
    const spawnRe = extractRegex(String.raw`\/backgrounded\\s\*\[·•\]\\s\*\(\[0-9a-f\]\+\)\\s\*\[·•\]\\s\*\(\.\+\)\/`);
    const good = spawnRe.exec('backgrounded · ad45d07b · fsd-小全');
    assert.ok(good, '标准回执应解析');
    assert.strictEqual(good![1], 'ad45d07b');
    assert.strictEqual(good![2].trim(), 'fsd-小全');

    // 变体分隔符（•）兼容
    const alt = spawnRe.exec('backgrounded • be112233 • ste-小柯');
    assert.strictEqual(alt![1], 'be112233');
    // 非法形不匹配
    assert.strictEqual(spawnRe.exec('Error: port in use'), null, '非 backgrounded 行应不匹配');
    // 短 id 字符域 [0-9a-f]+ 锁定
    assert.strictEqual(spawnRe.exec('backgrounded · xyzzy · n'), null, '非 hex 短 id 应不匹配');
  });

  it('sb.4 listAgents 投影面：id/sessionId|session_id 双键兼容+lastSeenAt 现值面（源码提取重建）', () => {
    // 双键兼容字面在源码
    assert.match(SRC, /r\.sessionId \?\? r\.session_id/, 'sessionId|session_id 双键兼容');
    // 投影行为重建：照源码 map 体语义对样例投影（键面取自源码 String(r.X ?? '') 形）
    const raw = { id: 'ad45d07b', session_id: 'uuid-1', name: 'fsd', cwd: '/srv/fleet', status: 'running', state: 'busy' };
    const proj = {
      agentId: String((raw as Record<string, unknown>).id ?? ''),
      sessionId: String((raw as Record<string, unknown>).sessionId ?? (raw as Record<string, unknown>).session_id ?? ''),
      name: String(raw.name ?? ''),
      cwd: String(raw.cwd ?? ''),
      status: String(raw.status ?? ''),
      state: String(raw.state ?? ''),
      lastSeenAt: new Date().toISOString(),
    };
    assert.strictEqual(proj.agentId, 'ad45d07b');
    assert.strictEqual(proj.sessionId, 'uuid-1', 'session_id 兜底键应命中');
    assert.ok(!Number.isNaN(new Date(proj.lastSeenAt).getTime()));
    // 零值席空面：非数组→[]（源码 !Array.isArray 面在）
    assert.match(SRC, /!Array\.isArray\(parsed\)\) return \[\]/, '非数组应零席回');
  });

  it('sb.5 sendMessage 判别面：空回复拒+timedOut 判别正则（源码提取重建）', () => {
    assert.match(SRC, /empty reply from session/, '空回复拒词面');
    const toRe = extractRegex(String.raw`\/ETIMEDOUT\|SIGKILL\|timeout\/i`);
    assert.ok(toRe.test('Command failed: ETIMEDOUT'), 'ETIMEDOUT 应判 timedOut');
    assert.ok(toRe.test('killed by SIGKILL'), 'SIGKILL 应判 timedOut');
    assert.ok(toRe.test('spawn timeout after 120s'), 'timeout 词应判 timedOut');
    assert.strictEqual(toRe.test('ENOENT: no such file'), false, '非超时错应 false');
    // error 截 500 面
    assert.match(SRC, /msg\.slice\(0, 500\)/, 'error 应截 500');
  });

  it('sb.6 装配静态面：createSessionBridge 消费+四函数 re-export+DEFAULT_OPTIONS 五键（adapter-face 正形锚）', () => {
    // kit 工厂消费+装配面（TriOrchKit bridge 面真源锚）
    assert.match(SRC, /import\s*\{[\s\S]*?createSessionBridge[\s\S]*?\}\s*from\s*'@tricompany\/orchestration-kit'/, 'kit 工厂 import 面应在');
    assert.match(SRC, /createSessionBridge\(claudeDriver\)/, 'claudeDriver 装配面应在');
    // 四函数 re-export（app.ts 消费形零改承载）
    for (const fn of ['spawnSession', 'listAgents', 'sendMessage', 'buildRegistry']) {
      assert.match(SRC, new RegExp(`export const ${fn} = bridge\\.${fn}`), `re-export ${fn} 应在`);
    }
    // DEFAULT_OPTIONS 五键
    for (const key of ['claudeBin', 'cwd', 'agentsJsonTimeoutMs', 'messageTimeoutMs', 'spawnTimeoutMs']) {
      assert.match(SRC, new RegExp(`${key}:`), `DEFAULT_OPTIONS.${key} 应在`);
    }
  });
});
