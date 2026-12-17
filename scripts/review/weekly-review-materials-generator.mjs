#!/usr/bin/env node
/**
 * weekly-review-materials-generator.mjs — 周日复盘材料·数据版生成器（四主题段）
 * 令源：CEO 口谕 2026-12-17 11:30:05（BOD 双令）·设计卷唯一技术规格真源=
 *   TriMetaverse docs/workflow/operating-records/2026-W51/trees/20261217-sunday-tech-review-prep/
 *   cto-tos-review-materials-job-design-20261217.md（§三 采集脚本面）
 * 施工：m-duty-cos（COO 终裁 M-SG 值席承·2026-12-17）
 *
 * 形态：只读采集（daemon healthz/cron 端点活体＋operating-records/台账文件＋仓 git 读数）
 *       → markdown 四主题段 → git commit+push sg 双腿（origin+github）
 * 失败形态（设计卷 §三）：采集源不可达=该段注「采集失败+错误摘要」续其余段
 *       （部分产出优于零产出）+退出码非零+stderr 留痕。
 * D-46 值面零出机：本脚本任何产出不含 token/key 值——只输出布尔/计数/状态码/sha16。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const NOW = new Date();
const TZ = '+0800';
const iso = (d = NOW) => new Date(d.getTime() + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19) + TZ;
const sha16 = (s) => (s ? crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16) : '');

const failures = [];
const fail = (src, msg) => { failures.push(`${src}: ${msg}`); process.stderr.write(`[gen] ${src}: ${msg}\n`); };

function httpGet(url, { token = '', timeoutMs = 6000 } = {}) {
  return new Promise((resolve) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    fetch(url, { signal: ctl.signal, headers: token ? { 'X-Internal-Token': token } : {} })
      .then(async (r) => {
        clearTimeout(t);
        let body = null;
        try { body = await r.json(); } catch { /* non-json */ }
        resolve({ status: r.status, body });
      })
      .catch((e) => { clearTimeout(t); resolve({ status: 0, error: String(e && e.message || e).slice(0, 120) }); });
  });
}

function sh(cmd, args, cwd) {
  try { return { ok: true, out: execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 15000 }).trim() }; }
  catch (e) { return { ok: false, err: String(e && e.message || e).split('\n')[0].slice(0, 120) }; }
}

// ── 环境面（token 只入内存·值零出机） ──
const TOK_MMC = process.env.TRIMC_INTERNAL_TOKEN || '';
const TOK_RMC = process.env.TRIRMC_INTERNAL_TOKEN || process.env.TRIMC_INTERNAL_TOKEN || '';
const TOK_TOS = process.env.TCOS_INTERNAL_TOKEN || process.env.TRIRMC_OS_INTERNAL_TOKEN || '';

// ── 当前周解析（含 daily-progress.md 的最大周名目录） ──
const OP_ROOT = '/srv/fleet/TriMetaverse/docs/workflow/operating-records';
function currentWeek() {
  try {
    const weeks = fs.readdirSync(OP_ROOT)
      .filter((n) => /^2026-W\d{2}$/.test(n))
      .filter((n) => fs.existsSync(path.join(OP_ROOT, n, 'daily-progress.md')))
      .sort();
    return weeks[weeks.length - 1] || 'UNKNOWN-WEEK';
  } catch (e) { fail('week-resolve', String(e).slice(0, 80)); return 'UNKNOWN-WEEK'; }
}
const WEEK = currentWeek();
const OUT_DIR = path.join(OP_ROOT, WEEK, 'trees', 'sunday-tech-review-materials');
const OUT_FILE = path.join(OUT_DIR, `auto-review-data-${NOW.toISOString().slice(0, 10).replace(/-/g, '')}.md`);

// ── 主题 1·IPD 段 ──
async function sectionIPD() {
  const L = [];
  L.push('## 主题一·IPD 段（DEM-035 IPD 状态账·入口件族·回滑原语）');
  L.push(`- 采集时点: ${iso()}·来源: operating-records 文件读＋TriCompany 仓 git 读（sg 工作副本）`);
  // DEM-035 状态账：全 OP 树最近提及
  const g = sh('grep', ['-rl', '--include=*.md', 'DEM-035', OP_ROOT]);
  if (g.ok && g.out) {
    const files = g.out.split('\n').filter(Boolean);
    L.push(`- DEM-035 提及文件数: ${files.length}（最近 3 件: ${files.slice(-3).map((f) => path.basename(f)).join(' / ')}）`);
    const last = files[files.length - 1];
    try {
      const hits = fs.readFileSync(last, 'utf8').split('\n').filter((l) => l.includes('DEM-035')).slice(0, 3);
      L.push(`- 最近提及件摘行: ${hits.map((h) => h.trim().slice(0, 100)).join(' ⏐ ')}`);
    } catch { /* skip */ }
  } else L.push(`- DEM-035: ${g.ok ? '零提及' : '采集失败（grep 失败）'}`), (!g.ok && fail('IPD.DEM035', g.err || 'grep fail'));
  // 入口件族三件现势
  const trio = [['需求说明书', 'REQUIREMENTS.md'], ['批次规划', 'STATE.md'], ['PROJECT', 'PROJECT.md']];
  for (const [名, f] of trio) {
    const p = `/srv/fleet/TriCompany/docs/product/${f}`;
    const okfs = fs.existsSync(p);
    L.push(`- 入口件 ${名}（docs/product/${f}）: ${okfs ? `在位·mtime ${iso(fs.statSync(p).mtime)}` : '缺失'}`);
  }
  const charter = sh('bash', ['-c', `ls /srv/fleet/TriMetaverse/docs/workflow/operating-records/*/charter-staging 2>/dev/null | grep -c charter || true`]);
  L.push(`- charter 族计数（charter-staging 项）: ${charter.ok ? (charter.out || '0') : '采集失败'}`);
  // 回滑原语落码状态（TriCompany stage-order/machine 现役语义）
  for (const kw of ['stage-order', 'stage_machine', 'stageMachine']) {
    const gr = sh('grep', ['-rl', kw, '/srv/fleet/TriCompany/src']);
    if (gr.ok) { L.push(`- 回滑原语 ${kw}: ${gr.out ? `在码 ${gr.out.split('\n').length} 文件` : '零命中'}`); break; }
  }
  const tc = sh('git', ['-C', '/srv/fleet/TriCompany', 'log', '-1', '--format=%h %s'], null);
  L.push(`- TriCompany 检出顶（sg）: ${tc.ok ? tc.out.slice(0, 90) : 'git 读失败'}`);
  return L.join('\n');
}

// ── 主题 2·FADE 段（cron 清单＋carry-over＋watchdog/keeper） ──
function jobBrief(j) {
  const sched = j && j.schedule && (j.schedule.cron || (j.schedule.everyMs ? `every ${j.schedule.everyMs}ms` : j.schedule.kind));
  const s = (j && j.state) || {};
  const st = (j.lastRunStatus ?? j.lastStatus ?? s.lastRunStatus) ?? '?';
  const ce = (j.consecutiveErrors ?? j.consecutiveFailures ?? s.consecutiveErrors) ?? '?';
  const nr = s.nextRunAtMs ? new Date(s.nextRunAtMs).toISOString().slice(5, 16).replace('T', ' ') + 'Z' : '';
  const wk = /weekly|shift|plane|review/.test((j && j.name) || '') ? '（周目录依赖族）' : '';
  return `${j.name || j.id} [${sched || '?'}] enabled=${j.enabled ?? '?'} last=${st} consErr=${ce}${nr ? ` next=${nr}` : ''}${wk}`;
}
async function sectionFADE() {
  const L = [];
  L.push('## 主题二·FADE 段（四域 cron 清单·carry-over·watchdog/keeper）');
  L.push(`- 采集时点: ${iso()}·来源: 四域 daemon /internal/v1/cron 活体＋sg 文件面`);
  const domains = [
    ['MMC·sg 8712', 'http://127.0.0.1:8712', TOK_MMC],
    ['MLC·dev 8713（经 18713 隧道）', 'http://127.0.0.1:18713', process.env.TRILC_INTERNAL_TOKEN || ''],
    ['RMC·河源 8710（通道 A）', 'http://8.155.54.79:8710', TOK_RMC],
    ['RLC·dev 8711', 'http://127.0.0.1:18711', process.env.TRILC_INTERNAL_TOKEN || ''],
  ];
  for (const [名, base, tok] of domains) {
    const r = await httpGet(`${base}/internal/v1/cron/jobs`, { token: tok, timeoutMs: 7000 });
    if (r.status === 200 && r.body && Array.isArray(r.body.jobs)) {
      const js = r.body.jobs;
      L.push(`- ${名}: ${r.body.count} jobs`);
      for (const j of js) L.push(`  - ${jobBrief(j)}`);
    } else if (r.status === 401) L.push(`- ${名}: 采集失败（/internal 401·token 不匹配——token 轮换窗内属预期，布尔记录不涉值面）`), fail(`FADE.${名}`, 'cron API 401');
    else L.push(`- ${名}: 采集失败（status=${r.status || 'ERR'}${r.error ? '·' + r.error : ''}）`), fail(`FADE.${名}`, r.error || `status ${r.status}`);
  }
  // carry-over 名录现势位
  const co = sh('bash', ['-c', `ls ${OP_ROOT}/${WEEK}/carry-over* ${OP_ROOT}/${WEEK}/*carry* 2>/dev/null | head -5`]);
  L.push(`- carry-over 现势位（${WEEK}）: ${co.ok && co.out ? co.out.split('\n').map((p) => path.basename(p)).join(' / ') : (co.ok ? '本周零 carry-over 件名命中' : '采集失败')}`);
  // watchdog/keeper 在役
  const wd = sh('bash', ['-c', `crontab -l 2>/dev/null | grep -c 'sg-seat-watchdog' || true`]);
  const wdf = fs.existsSync('/home/fleet/.fade/seat-watchdog.stop');
  L.push(`- sg 席位 watchdog: crontab 在役=${wd.ok && wd.out !== '0' ? 'true' : 'false'}·停止标志=${wdf ? 'SET（停用中）' : '未设'}`);
  L.push('- dev keeper（TriMLC 面守护）: 经 18713 不可达则无法本位直读（见上 MLC 行读数）');
  return L.join('\n');
}

// ── 主题 3·TOS＋四域段（18708 回环腿） ──
async function sectionTOS() {
  const L = [];
  L.push('## 主题三·TOS＋四域段（8708 healthz·端点·直连面·TD-024）');
  L.push(`- 采集时点: ${iso()}·来源: sg 127.0.0.1:18708 隧道（TOS 主动反向腿）＋operating-records 文件读`);
  const h = await httpGet('http://127.0.0.1:18708/healthz', { timeoutMs: 7000 });
  if (h.status === 200 && h.body) {
    const b = h.body;
    L.push(`- TOS 8708 healthz: ok=${b.ok}·service=${b.service}·port=${b.port}·routes_loaded=${b.routes_loaded}`);
    if (b.auth && typeof b.auth === 'object') L.push(`- auth 面键名谱（值零出机）: ${Object.keys(b.auth).join(',')}＝布尔面只记 non-empty=${Object.values(b.auth).filter((v) => v).length}/${Object.keys(b.auth).length}`);
  } else L.push(`- TOS 8708 healthz: 采集失败（status=${h.status}${h.error ? '·' + h.error : ''}）`), fail('TOS.healthz', h.error || `status ${h.status}`);
  for (const p of ['/v1/health', '/v1/domains/heartbeat', '/v1/domains']) {
    const r = await httpGet(`http://127.0.0.1:18708${p}`, { token: TOK_TOS, timeoutMs: 6000 });
    L.push(`- 探 ${p}: status=${r.status}${r.status === 200 && r.body ? `·keys=${Object.keys(r.body).slice(0, 6).join(',')}` : ''}`);
  }
  // 直连面 12 项（8 退役/5 保留/1 补口）与 TD-024：台账/OP 文件读
  const g = sh('bash', ['-c', `grep -rn "TD-024" ${OP_ROOT}/${WEEK} /srv/fleet/TriMetaverse/docs/memory/open-items-ledger.md 2>/dev/null | tail -3 | cut -c1-160`]);
  L.push(g.ok && g.out ? `- TD-024 最近台账/OP 摘行:\n${g.out.split('\n').map((x) => `  - ${x.trim().slice(0, 150)}`).join('\n')}` : '- TD-024: 本周/台账零命中（采集面注）');
  const d12 = sh('bash', ['-c', `grep -rn "直连面\\|12 项\\|退役进度" ${OP_ROOT}/${WEEK}/*.md 2>/dev/null | tail -2 | cut -c1-140`]);
  L.push(d12.ok && d12.out ? `- 直连面 12 项现势摘行:\n${d12.out.split('\n').map((x) => `  - ${x.trim().slice(0, 130)}`).join('\n')}` : '- 直连面 12 项: 本周 OP 零命中（注）');
  return L.join('\n');
}

// ── 主题 4·自研 CLI 段 ──
async function sectionCLI() {
  const L = [];
  L.push('## 主题四·自研 CLI 段（四 daemon healthz·版本顶·ALLOWLIST 态·agent-core 时差）');
  L.push(`- 采集时点: ${iso()}·来源: daemon 活体＋sg 仓检出 git 读＋env 键名面`);
  const hz = [
    ['MMC·sg 8712', 'http://127.0.0.1:8712'],
    ['RMC·河源 8710', 'http://8.155.54.79:8710'],
    ['MLC·dev 8713', 'http://127.0.0.1:18713'],
    ['RLC·dev 8711', 'http://127.0.0.1:18711'],
    ['TOS·8708（18708）', 'http://127.0.0.1:18708'],
  ];
  for (const [名, base] of hz) {
    const r = await httpGet(`${base}/healthz`, { timeoutMs: 6000 });
    L.push(`- ${名} healthz: ${r.status === 200 ? `ok=${r.body && r.body.ok}·degraded=${r.body && r.body.degraded}${r.body && r.body.consecutiveFailures !== undefined ? `·consFail=${r.body.consecutiveFailures}` : ''}` : `不可达（status=${r.status}${r.error ? '·' + r.error : ''}）`}${r.status !== 200 ? '→采集失败' : ''}`);
    if (r.status !== 200) fail(`CLI.${名}`, r.error || `status ${r.status}`);
  }
  for (const repo of ['TriRLC', 'TriMLC', 'TriMMC', 'TriRMC']) {
    const g = sh('git', ['-C', `/srv/fleet/${repo}`, 'log', '-1', '--format=%h %cs %s']);
    L.push(`- ${repo} 检出顶（sg 工作副本）: ${g.ok ? g.out.slice(0, 100) : `git 读失败（${g.err}）`}`);
  }
  // ALLOWLIST 配置态（键名布尔面·值零出机）
  let mmAl = 'unreadable';
  try {
    const envTxt = fs.readFileSync('/etc/trimmc/trimmc.env', 'utf8');
    const m = envTxt.split('\n').find((x) => x.startsWith('TRIMC_CRON_COMMAND_ALLOWLIST='));
    mmAl = m ? `SET·条目数=${m.slice(31).split(',').filter(Boolean).length}·含目标串=${m.includes('weekly-review-materials-generator')}` : 'UNSET（门全拒形·所有 HTTP addJob 403）';
  } catch (e) { fail('CLI.MMC.allowlist', String(e).slice(0, 60)); }
  L.push(`- MMC ALLOWLIST 态（/etc/trimmc/trimmc.env）: ${mmAl}`);
  for (const [repo, gate] of [['TriRLC', '/srv/fleet/TriRLC/src/cron/allowlist-gate.ts'], ['TriMLC', '/srv/fleet/TriMLC/src/cron/allowlist-gate.ts'], ['TriMMC', '/srv/fleet/TriMMC/src/cron/allowlist-gate.ts'], ['TriRMC', '/srv/fleet/TriRMC/src/cron/allowlist-gate.ts']]) {
    L.push(`- ${repo} CA-02 门文件: ${fs.existsSync(gate) ? '在码（有门）' : '缺（缺口实锚）'}`);
  }
  // agent-core 版本与 dist 构建时差
  try {
    const pv = JSON.parse(fs.readFileSync('/srv/fleet/TriRLC/package.json', 'utf8'));
    L.push(`- agent-core（TriRLC）version: ${pv.version || '?'}`);
  } catch { L.push('- agent-core version: 读取失败'); fail('CLI.version', 'package.json read fail'); }
  const dist = '/srv/fleet/TriRLC/dist';
  if (fs.existsSync(dist)) {
    const mt = fs.statSync(dist).mtime;
    const gh = sh('git', ['-C', '/srv/fleet/TriRLC', 'log', '-1', '--format=%cI']);
    if (gh.ok) {
      const ct = new Date(gh.out);
      const dh = Math.round((ct - mt) / 36e5 * 10) / 10;
      L.push(`- dist 构建时差（HEAD 提交−dist mtime）: ${dh}h（正=dist 落后于码）`);
    }
  } else L.push('- dist: 缺');
  return L.join('\n');
}

// ── 主流程 ──
const [ipd, fade, tos, cli] = await Promise.all([sectionIPD(), sectionFADE(), sectionTOS(), sectionCLI()]);
const md = [
  `# 周日复盘材料·数据版（auto-review-data·${NOW.toISOString().slice(0, 10)}）`,
  '',
  `- 生成时点: ${iso()}·生成器: TriMMC scripts/review/weekly-review-materials-generator.mjs（CEO 口谕 12-17·BOD 排程·周日 09:00 cron）`,
  `- 当前周: ${WEEK}·四主题段结构照设计卷 §三（CPO 维度对表版）`,
  `- 采集失败计数: ${failures.length}${failures.length ? '（失败形态设计内·部分产出优于零产出）' : '（全源绿）'}`,
  '',
  ipd, '', fade, '', tos, '', cli, '',
  '---',
  '使用依据: CEO 口谕 2026-12-17 11:30:05·设计卷 cto-tos-review-materials-job-design-20261217.md §三·D-46 值面零出机',
].join('\n');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT_FILE, md);

// sg 双腿 commit+push（产出=生成物·git 单身份照守）
let pushOk = false;
const T = '/srv/fleet/TriMetaverse';
const add = sh('git', ['-C', T, 'add', path.relative(T, OUT_FILE)]);
if (add.ok) {
  const ci = sh('git', ['-C', T, '-c', 'user.name=TriMMC Scheduler', '-c', 'user.email=trimc@tri.company', 'commit', '-m', `docs(review): 周日复盘材料数据版 ${NOW.toISOString().slice(0, 10)}（weekly-review-materials 生成器·四主题段）`]);
  if (ci.ok || /nothing to commit/.test(ci.err || '')) {
    const p1 = sh('git', ['-C', T, 'pull', '-q', '--no-rebase', 'origin', 'dev']);
    const p2 = sh('git', ['-C', T, 'push', '-q', 'origin', 'dev']);
    const p3 = sh('git', ['-C', T, 'push', '-q', 'github', 'dev']);
    pushOk = p2.ok && p3.ok;
    if (!pushOk) fail('git.push', `origin=${p2.ok} github=${p3.ok}${p2.err ? '·' + p2.err : ''}${p3.err ? '·' + p3.err : ''}`);
  } else fail('git.commit', ci.err || 'commit fail');
} else fail('git.add', add.err || 'add fail');

console.log(`[gen] wrote ${OUT_FILE} · failures=${failures.length} · push=${pushOk}`);
process.exit(failures.length > 0 || !pushOk ? 1 : 0);
