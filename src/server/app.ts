import { createServer, type Server } from 'node:http';
import * as path from 'node:path';
import type { TriMMCEnv } from '../config/env.js';
import {
  createCronService,
  createCronRouteHandler,
  type CronService,
} from '../cron/index.js';
import { TaskController } from '../task-controller/controller.js';
import { createModelClient, type Message } from 'trimodel';
import { agentLoop } from '../agent-loop/loop.js';
import type { AgentEvent } from '../agent-loop/loop.js';
import { assemblePipelineOptions } from '../pipeline/assemble.js';
import type { AgentContract } from '../contracts/agent-contract.js';
import type { AgentTier } from '../agent-loop/permissions.js';
import { arbitrate } from '../comm/arbitration.js';
import { maybeStartDutyConsumerFromEnv, type DutyConsumerHandle } from '../notify/duty-consumer.js';
import { MirrorStore } from '../mirror/store.js';
import type { MirrorTaskStatus } from '../mirror/types.js';
import {
  spawnSession,
  listAgents,
  sendMessage,
  buildRegistry,
  type AgentSession,
  type SessionBridgeOptions,
} from '../orchestration/session-bridge.js';
import {
  readConfigSyncStatus,
  resolveDefaultModel,
  resolveFlashModel,
} from '../config-sync/index.js';
import { defaultConfigDir } from '../config-sync/status.js';
// LG-058 P1：TriModel 卡面 tier1 拉取（config-cache 泛化服务域面接入）
import {
  applyKeyCacheToEnvironment,
  clearKeyCache,
  describeConfig,
  getKeyCache,
  initKeyCache,
  onKeyCacheUpdated,
  refreshNow,
  stopKeyCache,
  verifyPull,
} from '../config/key-cache.js';
import { resolveDefaultModelDetailed } from '../config-sync/default-model.js';
import { timingSafeEqual } from 'node:crypto';
// FADE-011 S2/S5: fade 十段链移植（TriMLC src/fade 同构直搬·LG-092 工序 2·
// CTO 勘定裁达四项落笔）——boot 恢复链 + 驱动续跑 + /internal/v1/fade/runs
// 触发端点。event-watch 段不随迁（TriMMC 无 watch 面·CTO 裁③死表注记随搬）。
// 收口翻转只经 finalizeWithGate（唯一通道·S4 契约不变）。
import {
  openFadeStoreAndRecover,
  summarizeBootRecovery,
  type FadeBootRecoveryResult,
} from '../fade/recovery.js';
import {
  createAndDriveRun,
  resumeUnfinishedRuns,
  type FadeRunTreeMeta,
} from '../fade/driver.js';
import type { FadeRunInput } from '../fade/types.js';

/** 常数时间字符串比较（TriRLC app.ts:148 同构）：长度不等时不能直接短路
 * （耗时差会泄漏长度信息），先做一次同长哑比较抹平时间特征，再返回 false。 */
export function timingSafeStringEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function createTriMMCApp(env: TriMMCEnv) {
  const taskController = new TaskController();
  const mirrorStore = new MirrorStore();
  // LG-058 P1：let——卡面 cache 更新回调需重建客户端（trimodel createModelClient
  // 构造期冻结 config，env apply 后须重读；RLC 形态=每用例现场建，此处闭包单例）
  let modelClient = createModelClient();
  let server: Server | null = null;

  // 心跳超时扫描定时器（heartbeat-dualrun-contract v1.0 §3.3）：
  // 每 10s 扫节点心跳表，超阈值（30s 常规 / 180s degraded）→ markNodeUnknown
  let heartbeatScanTimer: ReturnType<typeof setInterval> | null = null;

  // LG-052 值席收端消费面（env 门：TRIMC_NOTIFY_DUTY_SEATS 未设=零行为）
  let dutyNotifyConsumer: DutyConsumerHandle | null = null;

  // ── M1 Phase-2: Session Bridge（编排层 ↔ 官方 claude 会话）──
  const bridgeOptions: SessionBridgeOptions = {
    runAsUser: env.runAsUser,
    cwd: env.bridgeCwd,
  };

  // ── Cron scheduler（cron 域，r1-2）──
  // 日志目录默认与 agent-core job-store 同根：$TRIMC_CONFIG_DIR/cron/logs。
  const cronService: CronService | null = env.cronEnabled
    ? createCronService({
        logDir:
          env.cronLogDir ??
          path.join(process.env.TRIMC_CONFIG_DIR ?? path.resolve('data'), 'cron', 'logs'),
      })
    : null;
  const handleCronRoutes = cronService ? createCronRouteHandler(cronService) : null;

  /** 最近一次注册表快照（ListAgents 采集结果） */
  let registrySnapshot: AgentSession[] = [];

  async function handleChat(req: { body: string }): Promise<object> {
    let parsed: { model?: string; messages?: Message[] };
    try {
      parsed = JSON.parse(req.body);
    } catch {
      return { error: 'invalid_json' };
    }

    const { model, messages } = parsed;
    if (!model || !messages || !Array.isArray(messages)) {
      return { error: 'missing model or messages' };
    }

    try {
      const response = await modelClient.chat(model, messages);
      return { ok: true, ...response };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.startsWith('Unknown model')) {
        return { error: 'unknown_model', message: msg, available: modelClient.listModels() };
      }
      return { error: 'model_error', message: msg };
    }
  }

  return {
    async start(): Promise<void> {
      // FADE-011 S2: boot 序挂恢复链（TriMLC 同构直搬·LG-092 工序 2）——扫
      // fade.db 未完 run 按 spec §8.1 批认正身款恢复（幂等段续跑=状态不动·
      // EXECUTING 回退 CLOSING 收口核残证）。fail-soft：恢复面故障不阻 daemon
      // 启动（独立键空间·回滚=revert+删 fade.db 即回旧行为），故障显式落日志
      // 禁静默。store 落位=TRIMC_CONFIG_DIR 根（config-sync/cron 现役同位惯例·
      // defaultConfigDir 同形解析），fade.db 文件名=store 层固定。
      let fadeBoot: FadeBootRecoveryResult | null = null;
      try {
        fadeBoot = openFadeStoreAndRecover(
          process.env.TRIMC_CONFIG_DIR ?? path.resolve('data'),
          { log: (message) => console.log(`[trimmc] fade: ${message}`) },
        );
        const summary = summarizeBootRecovery(fadeBoot.report);
        if (summary) console.log(`[trimmc] fade boot recovery: ${summary}`);
      } catch (err) {
        console.warn('[trimmc] fade boot recovery failed (continuing):', (err as Error).message);
      }

      // FADE-011 S5: boot sweep 后挂驱动续跑——未完 run 从 checkpoint 读回树
      // 元数据（driver 每段写·S1 既有恢复语义字段）续驱至终态。fire-and-forget：
      // 驱动含收口门子进程（S4 上界 30s/run）不阻 start() 返回；per-run
      // fail-soft，摘要落日志禁静默。skillsRoot=TRIMMC_TRI_SKILL_ROOT 显式
      // 覆盖（sg dist 形强制·CTO 裁④；未设=缺省 scriptDir 解析 dev 布局）。
      if (fadeBoot) {
        const resumeStore = fadeBoot.store;
        const resumeSkillsRoot = process.env.TRIMMC_TRI_SKILL_ROOT;
        void resumeUnfinishedRuns(resumeStore, resumeSkillsRoot ? { skillsRoot: resumeSkillsRoot } : {})
          .then((summary) => {
            if (summary.attempted > 0) {
              console.log(`[trimmc] fade driver resume: attempted=${summary.attempted} terminal=${summary.terminalReached.length} stopped=${summary.stopped.length} failed=${summary.failed.length}`);
              for (const f of summary.failed) {
                console.warn(`[trimmc] fade driver resume failed run=${f.runId}: ${f.error}`);
              }
              for (const s of summary.stopped) {
                console.warn(`[trimmc] fade driver resume stopped run=${s.runId} state=${s.state} detail=${s.detail}`);
              }
            }
          })
          .catch((err) => {
            console.warn('[trimmc] fade driver resume failed (continuing):', (err as Error).message);
          });
      }

      server = createServer(async (req, res) => {
        if (req.url === '/healthz') {
          // cron 块对齐 TriRLC app.ts healthz：{enabled, jobCount, degraded, consecutiveFailures}
          // （enabled = service running；字段名与 TriRLC healthz 一致）
          const cronStatus = cronService ? await cronService.getStatus() : null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              service: 'trimc',
              cron: cronStatus
                ? {
                    enabled: cronStatus.running,
                    jobCount: cronStatus.jobCount,
                    degraded: cronStatus.degraded,
                    consecutiveFailures: cronStatus.consecutiveFailures,
                  }
                : {
                    enabled: false,
                    jobCount: 0,
                    degraded: false,
                    consecutiveFailures: 0,
                  },
            }),
          );
          return;
        }

        // ── 内部面鉴权（fail-closed 正形，2026-09-30 升约随 8712+loopback 迁移窗；
        // cto-8710-token-gate-audit 修案表 #1/#3）。照 TriRLC/TriMLC 同族正形：
        // TRIMC_INTERNAL_TOKEN 未配置=401 全拒（internal_auth_disabled），旧
        // 「未配置即放行」兼容变体退役——cron job = spawn bash 任意命令通道
        // （command-handler.ts:83-88），缺省必须全拒。token 于请求期读取（不缓存
        // 启动快照，支持运行中注入）；恒时比较防时序侧信道。 ──
        const internalToken = process.env.TRIMC_INTERNAL_TOKEN ?? '';
        if ((req.url ?? '').startsWith('/internal/')) {
          if (!internalToken) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'internal_auth_disabled' }));
            return;
          }
          const h = req.headers;
          const supplied = Array.isArray(h['x-internal-token'])
            ? h['x-internal-token'][0]
            : (typeof h.authorization === 'string' && h.authorization.startsWith('Bearer ')
                ? h.authorization.slice(7)
                : h['x-internal-token']);
          if (typeof supplied !== 'string'
              || !timingSafeStringEquals(supplied, internalToken)) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized: missing or invalid X-Internal-Token' }));
            return;
          }
        }

        // ── POST /internal/v1/fade/runs（FADE-011 S5 触发端点·TriMLC 同构
        // 直搬 LG-092 工序 2）── body {runId, treeDir[, idempotencyKey]} →
        // createAndDriveRun 同步驱动至终态返回（段工作毫秒级·收口门上界 S4
        // DEFAULT_GATE_TIMEOUT_MS=30s）。门拒 = gated:false 是合法业务结果
        // （200 带 finalState，run 停 FINALIZING 可见·S4 rejection ledger 有
        // 行），仅基础设施故障才 5xx。树元数据贯通：treeDir 来自请求体·驱动
        // 链零硬编码路径（D-24）。writeAuthority=daemon:trimmc（CTO 裁②·
        // 8712 写迹与 8713 可溯源区分·禁直搬旧值）；homeDomain='M-plane-master'
        // （CTO 门禁裁达 09:10Z·对表本地域/服务域两分——TriMLC='M-plane-local'/
        // TriMMC='M-plane-master'·与 writeAuthority 同族面属语义·破直搬正形
        // 一处记录面诚实优先）；skillsRoot=TRIMMC_TRI_SKILL_ROOT
        // 显式覆盖（CTO 裁④·sg dist 形强制·未设=缺省 scriptDir 解析）。
        if (req.url === '/internal/v1/fade/runs' && req.method === 'POST') {
          if (!fadeBoot) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'fade_store_unavailable' }));
            return;
          }
          const fadeStore = fadeBoot.store;
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            const raw = Buffer.concat(chunks).toString('utf-8');
            let parsed: { runId?: unknown; idempotencyKey?: unknown; treeDir?: unknown } = {};
            if (raw.length > 0) parsed = JSON.parse(raw) as typeof parsed;
            if (typeof parsed.runId !== 'string' || parsed.runId.length === 0) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'runId_required' }));
              return;
            }
            if (typeof parsed.treeDir !== 'string' || parsed.treeDir.length === 0) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'treeDir_required' }));
              return;
            }
            const input: FadeRunInput = {
              runId: parsed.runId,
              idempotencyKey: typeof parsed.idempotencyKey === 'string' && parsed.idempotencyKey.length > 0
                ? parsed.idempotencyKey
                : `internal-fade-run:${parsed.runId}`,
              profile: 'runtime-owned-durable',
              homeDomain: 'M-plane-master',
              writeAuthority: 'daemon:trimmc',
              authorityEpoch: 1,
              version: 'fade011-s5-driver',
            };
            const meta: FadeRunTreeMeta = { treeDir: parsed.treeDir };
            const fadeSkillsRoot = process.env.TRIMMC_TRI_SKILL_ROOT;
            const { created, result } = await createAndDriveRun(
              fadeStore,
              { ...input, meta },
              fadeSkillsRoot ? { skillsRoot: fadeSkillsRoot } : {},
            );
            console.log(`[trimmc] fade driver run ${parsed.runId}: created=${created} finalState=${result.finalState} gated=${result.gated}`);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ object: 'fade.run', created, ...result }));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'fade_run_failed', message: (err as Error).message }));
          }
          return;
        }

        // ── GET /internal/v1/agents ──
        // M1 Phase-2: 会话注册表（claude agents --json 采集 + employeeId 映射）
        if (req.url === '/internal/v1/agents' && req.method === 'GET') {
          const sessions = await listAgents(bridgeOptions);
          registrySnapshot = buildRegistry(sessions);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              count: registrySnapshot.length,
              fetchedAt: new Date().toISOString(),
              agents: registrySnapshot,
            }),
          );
          return;
        }

        // ── POST /internal/v1/agents/{id}/message ──
        // M1 Phase-2: SendMessage 桥 → 状态机 queued→running→completed/failed
        const agentMessageMatch = /^\/internal\/v1\/agents\/([^/]+)\/message$/.exec(req.url ?? '');
        if (agentMessageMatch && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf-8');
          let body: { message?: string; timeoutMs?: unknown };
          try {
            body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
            return;
          }
          if (!body.message || typeof body.message !== 'string' || body.message.trim().length === 0) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'message is required' }));
            return;
          }

          // 寻址：sessionId 精确 → agentId 精确 → name 匹配（如未命中，拉一次实时注册表兜底）
          const lookupKey = agentMessageMatch[1];
          let session = registrySnapshot.find(
            (s) => s.sessionId === lookupKey || s.agentId === lookupKey || s.name === lookupKey,
          );
          if (!session) {
            registrySnapshot = buildRegistry(await listAgents(bridgeOptions));
            session = registrySnapshot.find(
              (s) => s.sessionId === lookupKey || s.agentId === lookupKey || s.name === lookupKey,
            );
          }
          if (!session) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'agent_not_found', key: lookupKey }));
            return;
          }

          // 状态机：queued → running
          const task = taskController.createTask(body.message, 'normal');
          taskController.updateTaskStatus(task.taskId, 'running');

          const rawTimeout = body.timeoutMs;
          const perCallTimeout = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
            ? Math.min(Math.max(rawTimeout, 30000), 600000)
            : bridgeOptions.messageTimeoutMs;
          const bridge = await sendMessage(session.sessionId, body.message, {
            ...bridgeOptions,
            messageTimeoutMs: perCallTimeout,
          });
          if (bridge.ok) {
            const done = taskController.completeTask(task.taskId, bridge.reply ?? '');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                agent: { agentId: session.agentId, name: session.name, sessionId: session.sessionId },
                task: done,
                reply: bridge.reply,
              }),
            );
          } else {
            const failed = taskController.failTask(task.taskId, bridge.error ?? 'bridge_failed');
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: false,
                error: 'bridge_failed',
                timedOut: bridge.timedOut ?? false,
                task: failed,
              }),
            );
          }
          return;
        }

        // ── POST /internal/v1/agents ──
        // M1 Phase-2: spawn 新会话（body: { name, task }）
        if (req.url === '/internal/v1/agents' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf-8');
          let body: { name?: string; task?: string };
          try {
            body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
            return;
          }
          if (!body.name || typeof body.name !== 'string' || !body.task || typeof body.task !== 'string') {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'name and task are required' }));
            return;
          }
          const spawned = await spawnSession(body.name, body.task, bridgeOptions);
          if (!spawned.ok || !spawned.agentId) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'spawn_failed', message: spawned.error }));
            return;
          }
          registrySnapshot = buildRegistry(await listAgents(bridgeOptions));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, agentId: spawned.agentId, name: spawned.name }));
          return;
        }

        if (req.url === '/hello' && req.method === 'GET') {
          try {
            // 模型名三级解析 flash 变体（§四）：applied catalog flash 别名 > 兜底常量
            const response = await modelClient.chat(await resolveFlashModel(), [
              {
                role: 'system',
                content:
                  'You are TriMetaverse AI. Greet the user warmly in 1-2 sentences. Mention you are part of the TriMetaverse ecosystem and ready to serve.',
              },
              { role: 'user', content: 'Say hello!' },
            ]);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                greeting: response.content,
                model: response.model,
                usage: response.usage,
              }),
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (msg.startsWith('Unknown model')) {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: 'unknown_model',
                  message: msg,
                  available: modelClient.listModels(),
                }),
              );
              return;
            }
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'model_error', message: msg }));
          }
          return;
        }

        // ── POST /internal/v1/tasks/mirror ──
        // S7: Receive task state snapshots from TriRLC nodes.
        // CPO Q6c + CTO §7.2 S7.
        if (req.url === '/internal/v1/tasks/mirror' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf-8');

          // ① 校验 body
          let body: { nodeId?: string; tasks?: unknown[] };
          try {
            body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid_json', message: 'Request body must be valid JSON' }));
            return;
          }

          if (!body.nodeId || typeof body.nodeId !== 'string') {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'nodeId is required' }));
            return;
          }

          if (!Array.isArray(body.tasks) || body.tasks.length === 0) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad_request', message: 'tasks must be a non-empty array' }));
            return;
          }

          // ② 校验每个 task
          for (let i = 0; i < body.tasks.length; i++) {
            const t = body.tasks[i] as Record<string, unknown>;
            if (!t.taskId || typeof t.taskId !== 'string') {
              res.writeHead(400, { 'content-type': 'application/json' });
              res.end(JSON.stringify({
                ok: false,
                error: 'bad_request',
                message: `tasks[${i}]: taskId is required`,
              }));
              return;
            }
          }

          // ③ mirror
          const mirrored = mirrorStore.mirror(
            body.nodeId,
            body.tasks as Array<{
              taskId: string;
              title: string;
              status: MirrorTaskStatus;
              summary: string;
              updatedAt: string;
            }>,
          );

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, mirrored }));
          return;
        }

        // ── LG-036 跨面席位通知通道（方案 acaae9fc §一；CEO 批方案 A）──
        // POST /internal/v1/notify          源席入队（X-Internal-Token 门内+
        //                                   白名单 m-duty-cos+正名制+4KB+限速）
        // GET  /internal/v1/notify/outbox   TriMLC 收端拉取（replay；TTL 标记）
        // POST /internal/v1/notify/confirm  收端状态确认（forwarded/delivered）
        // GET  /internal/v1/notify/status   源席查询三态（屏扫痛点根治）
        if (req.url?.startsWith('/internal/v1/notify')) {
          const { handleNotifyRoutes } = await import('../notify/routes.js');
          const handled = await handleNotifyRoutes(req, res, req.url ?? '/');
          if (handled) return;
        }

        // ── Q2 反向通道件①：回声出向队列（派工单 046caf7cb·CEO 18:16 批）──
        // POST /internal/v1/echo/enqueue  服务域写入（目标端点白名单+三元组入队即拒）
        // GET  /internal/v1/echo/queue    mc-echo-pull 按消费方拉取
        // POST /internal/v1/echo/ack      消账确认（幂等）
        if (req.url?.startsWith('/internal/v1/echo')) {
          const { handleEchoRoutes } = await import('../notify/echo-routes.js');
          const handled = await handleEchoRoutes(req, res, req.url ?? '/');
          if (handled) return;
        }

        // ── GET /internal/v1/tasks ──
        // S7: Query unified task state across all TriRLC nodes.
        if (req.url?.startsWith('/internal/v1/tasks') && req.method === 'GET') {
          const urlObj = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
          const nodeId = urlObj.searchParams.get('nodeId') ?? undefined;
          const status = urlObj.searchParams.get('status') as MirrorTaskStatus | undefined;
          const limit = parseInt(urlObj.searchParams.get('limit') ?? '50', 10);
          const offset = parseInt(urlObj.searchParams.get('offset') ?? '0', 10);

          const result = mirrorStore.query({ nodeId, status, limit, offset });

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(result));
          return;
        }

        // ── 2.1/2.2: POST /internal/v1/tasks/result ──
        // TriRLC callback: task completed or failed, update TaskController.
        if (req.url === '/internal/v1/tasks/result' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          let body: { taskId?: string; sessionId?: string; status?: string; result?: string; error?: string };
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
            return;
          }

          // Match by taskId (from dispatch) or sessionId (TriRLC internal)
          const lookupId = body.taskId ?? body.sessionId;
          if (!lookupId) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'taskId or sessionId required' }));
            return;
          }

          if (body.status === 'success') {
            taskController.completeTask(lookupId, body.result ?? '');
            console.log(`[trimc:task] result received: task=${lookupId} status=success`);
          } else {
            taskController.failTask(lookupId, body.error ?? 'task_error');
            console.log(`[trimc:task] result received: task=${lookupId} status=failed error=${body.error ?? 'unknown'}`);
          }

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, taskId: lookupId }));
          return;
        }

        if (req.url === '/internal/v1/tasks' && req.method === 'POST') {
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(JSON.stringify(taskController.acceptPlaceholder()));
          return;
        }

        if (req.url === '/internal/v1/chat' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const body = Buffer.concat(chunks).toString('utf-8');
          const result = await handleChat({ body });
          const statusCode = 'error' in result ? (result.error === 'invalid_json' ? 400 : 422) : 200;
          res.writeHead(statusCode, { 'content-type': 'application/json' });
          res.end(JSON.stringify(result));
          return;
        }

        if (req.url?.startsWith('/internal/v1/agent') && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf-8');
          let parsed: {
            model?: string;
            systemPrompt?: string;
            messages?: Message[];
            maxTurns?: number;
            contract?: AgentContract;
            tier?: AgentTier;
            cwd?: string;
          };
          try {
            parsed = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_json' }));
            return;
          }

          // ── Pipeline Assembly (when contract is present) ──
          let loopOptions: Parameters<typeof agentLoop>[0];
          const hasContract = !!parsed.contract;

          if (hasContract) {
            try {
              const assembly = await assemblePipelineOptions({
                contract: parsed.contract!,
                tier: parsed.tier ?? 'main',
                cwd: parsed.cwd ?? env.cwd,
                maxTurns: parsed.maxTurns ?? 25,
                model: parsed.model,
                memdirPath: env.memdirPath,
                systemPromptOverride: parsed.systemPrompt,
              }, { resolveDefaultModel });
              loopOptions = {
                ...assembly.options,
                messages: parsed.messages ?? [],
              };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              res.writeHead(500, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'pipeline_assembly_error', message: msg }));
              return;
            }
          } else {
            // ── Legacy raw mode (backward compatible) ──
            loopOptions = {
              model: parsed.model ?? (await resolveDefaultModel()),
              systemPrompt: parsed.systemPrompt ?? '',
              messages: parsed.messages ?? [],
              maxTurns: parsed.maxTurns ?? 25,
            };
          }

          // ── SSE vs JSON mode detection ──
          const urlObj = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
          const wantsSSE =
            urlObj.searchParams.get('stream') === 'true' ||
            req.headers.accept?.includes('text/event-stream');

          if (wantsSSE) {
            // ── SSE streaming mode ──
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              'connection': 'keep-alive',
              'x-accel-buffering': 'no',
            });

            const writeSSE = (eventType: string, data: object) => {
              res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
            };

            try {
              for await (const event of agentLoop(loopOptions)) {
                writeSSE(event.type, event);
              }
              res.write('data: [DONE]\n\n');
              res.end();
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              writeSSE('error', { type: 'error', message: msg });
              res.write('data: [DONE]\n\n');
              res.end();
            }
            return;
          }

          // ── JSON mode ──
          const events: AgentEvent[] = [];
          try {
            for await (const event of agentLoop(loopOptions)) {
              events.push(event);
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, turns: events.filter((e) => e.type === 'loop_end').length > 0 ? 'completed' : 'no_turns', events }));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'agent_error', message: msg, events }));
          }
          return;
        }

        // ── POST /internal/v1/heartbeat ──
        // Enhanced heartbeat from TriRLC nodes. CTO-008-M §3.5.
        if (req.url === '/internal/v1/heartbeat' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf-8');
          let hb: {
            nodeId?: string;
            state?: string;
            queueSize?: number;
            uptimeSeconds?: number;
            agentCoreVersion?: string;
          };
          try {
            hb = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_json' }));
            return;
          }
          // 心跳登记（heartbeat-dualrun-contract v1.0 §3.3）：
          // 合法心跳 → 节点心跳表登记（2 次回归 known 由 recordNodeHeartbeat 处理）
          if (hb.nodeId) {
            mirrorStore.recordNodeHeartbeat(hb.nodeId, hb.state ?? 'unknown-state');
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              serverTime: Date.now(),
              nodeId: hb.nodeId ?? 'unknown',
              commands: [] as string[],
            }),
          );
          return;
        }

        // ── GET /internal/v1/mirror/heartbeats ──
        // E1-4 假警修复 b 案（LG-085·CTO 终裁 2026-10-20）：节点心跳表读出端点。
        // gap 真值=ageMs（自末次心跳到达），替代 mirror 日志变化沿静默形。
        // 鉴权=上方 /internal/ 统一 fail-closed 门自动覆盖（X-Internal-Token）。
        if (req.url === '/internal/v1/mirror/heartbeats' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              fetchedAt: new Date().toISOString(),
              nodes: mirrorStore.listNodeHeartbeats(),
            }),
          );
          return;
        }

        // ── /internal/v1/cron/* ──
        // cron 路由（r1-2）：add/list/update/remove/run/log/status，委托 src/cron/routes.ts
        if (
          handleCronRoutes &&
          req.url?.startsWith('/internal/v1/cron') &&
          (await handleCronRoutes(req, res))
        ) {
          return;
        }

        // ── GET /internal/v1/config/sync/status ──
        // i4-2 §三.3：五维同步接收侧状态（只读）。数据源 = TRIMC_CONFIG_DIR/
        // init-sync/ 磁盘真源 + fleet 工作树 HEAD（git 只读）；pending = fleet
        // bundle 与 applied 版本差（同步未达呈现代理）——协同确认 §七 的
        // 服务器侧事实源。消费面读取时解析（D3），无跨进程 IPC。
        if (req.url === '/internal/v1/config/sync/status' && req.method === 'GET') {
          try {
            const payload = await readConfigSyncStatus();
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'config_sync_status_unavailable', message: (err as Error).message }));
          }
          return;
        }

        // ── LG-058 P1：config 卡面五路由（形态对标 TriRLC；§4.3 层级合并投影）──
        // CLI 经此触发 daemon 进程内执行（「即时生效」=刷新+env apply 落运行态）。
        if (req.url === '/internal/v1/config/pull' && req.method === 'POST') {
          try {
            const result = await refreshNow();
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'config_pull_failed', message: (err as Error).message }));
          }
          return;
        }
        if (req.url === '/internal/v1/config/show' && req.method === 'GET') {
          // cache 梯核心字段四域面同构（A5 四面对表）+ 服务域面 §4.3 全梯
          // 归因扩展字段 ladder（env 逃生门/卡面/bundle/常量合并视图）。
          const show = describeConfig();
          const ladder = await resolveDefaultModelDetailed();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'config.show', ...show, ladder }));
          return;
        }
        if (req.url === '/internal/v1/config/verify' && req.method === 'POST') {
          try {
            const report = await verifyPull();
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ object: 'config.verify', ...report }));
          } catch (err) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'config_verify_failed', message: (err as Error).message }));
          }
          return;
        }
        if (req.url === '/internal/v1/config/cache' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'config.cache', ...describeConfig() }));
          return;
        }
        if (req.url === '/internal/v1/config/cache' && req.method === 'DELETE') {
          const result = clearKeyCache();
          console.log(`[trimc:keys] config cache cleared via internal API (hadCache=${result.hadCache}, removed=${result.removedFiles.length})`);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'config.cache-cleared', ...result }));
          return;
        }

        // ── POST /internal/v1/events/replay ──
        // Offline event replay from TriRLC nodes. CTO-008-M §3.3.2.
        // M.5: Conflict arbitration integrated — arbitrate() detects double-assignment etc.
        if (req.url === '/internal/v1/events/replay' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          const raw = Buffer.concat(chunks).toString('utf-8');
          let body: { nodeId?: string; connectionId?: string; events?: Array<{ eventId?: string; type?: string; timestamp?: number; seqNo?: number; payload?: unknown }> };
          try {
            body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_json' }));
            return;
          }
          if (!body.nodeId || !Array.isArray(body.events)) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'missing_nodeId_or_events' }));
            return;
          }
          const result = arbitrate(body.nodeId, body.events as Array<{ eventId: string; type: string; timestamp: number; seqNo: number; payload: unknown }>);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              accepted: result.accepted,
              conflicts: result.conflicts,
              lastSeqNo: result.lastSeqNo,
            }),
          );
          return;
        }

        if (req.url === '/hello-pro' && req.method === 'GET') {
          try {
            // 模型名三级解析 default 变体（§四）：env > applied > 兜底常量
            const response = await modelClient.chat(await resolveDefaultModel(), [
              {
                role: 'system',
                content:
                  'You are TriMetaverse AI Pro. Think step by step, then give a short answer in 1-2 sentences.',
              },
              { role: 'user', content: 'Explain TriMetaverse in one sentence.' },
            ]);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                model: response.model,
                content: response.content,
                reasoning: response.reasoning_content,
                usage: response.usage,
              }),
            );
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'model_error', message: msg }));
          }
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      });

      // P0 加固配套（TriRMC app.ts:805 形态；2026-09-30 8712 迁移窗）：
      // 默认仅绑定 loopback；显式 TRIMC_HOST 可覆盖。
      const bindHost = process.env.TRIMC_HOST ?? '127.0.0.1';
      await new Promise<void>((resolve, reject) => {
        server!.on('error', reject);
        server!.listen(env.port, bindHost, () => resolve());
      });

      // Read the actual port (in case port 0 was used for OS-assigned port)
      const addr = server!.address();
      if (addr && typeof addr === 'object') {
        env.port = addr.port;
      }

      console.log(`[trimc] listening on ${bindHost}:${env.port}`);

      // ── LG-058 P1：TriModel 卡面 tier1 拉取接线（§4.3 梯；boot 非阻塞失败不拦启动）──
      // 形态对标 TriRLC app.ts start() Step 2b。TRIMC_TRIMODEL_API_URL 未设=
      // tier1 关闭（env/bundle/常量梯照常——部署面未配端点不损既有行为）。
      try {
        onKeyCacheUpdated((cache) => {
          applyKeyCacheToEnvironment(cache);
          modelClient = createModelClient();
        });
        const trimodelApiUrl = process.env.TRIMC_TRIMODEL_API_URL;
        if (trimodelApiUrl) {
          await initKeyCache(trimodelApiUrl, defaultConfigDir(), process.env.TRIMODEL_API_TOKEN);
          const initialKeyCache = getKeyCache();
          if (initialKeyCache) {
            applyKeyCacheToEnvironment(initialKeyCache);
            modelClient = createModelClient();
          }
        } else {
          console.warn('[trimc:keys] TRIMC_TRIMODEL_API_URL 未设——卡面 tier1 关闭（env/bundle 梯照常）');
        }
      } catch (err) {
        console.warn('[trimc:keys] key cache init failed (continue boot):', (err as Error).message);
      }

      // Cron scheduler：server listen 后装配（stale-run 恢复 + 调度循环）
      await cronService?.start();

      // 心跳超时扫描：10s 周期（与 heartbeatIntervalMs 对齐）
      heartbeatScanTimer = setInterval(() => {
        mirrorStore.scanStaleNodes();
      }, 10_000);
      heartbeatScanTimer.unref?.();

      // LG-052 值席收端消费面：env 门装配（TRIMC_NOTIFY_DUTY_SEATS 未设=零行为）
      dutyNotifyConsumer = maybeStartDutyConsumerFromEnv();
    },
    get port(): number {
      return env.port;
    },
    async stop(): Promise<void> {
      stopKeyCache();
      cronService?.stop();
      if (heartbeatScanTimer) {
        clearInterval(heartbeatScanTimer);
        heartbeatScanTimer = null;
      }
      if (dutyNotifyConsumer) {
        dutyNotifyConsumer.stop();
        dutyNotifyConsumer = null;
      }
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server!.close((err) => (err ? reject(err) : resolve()));
        });
        server = null;
      }
    },
  };
}