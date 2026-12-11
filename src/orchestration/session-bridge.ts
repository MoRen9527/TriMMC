// ── Session Bridge shim（P1 收敛面·orchestration-kit 消费装配位）──
// 收编形（CTO convergence-eval 两包形·adapter-face 强化承面）：实现真源=
// @tricompany/orchestration-kit（bridge 接口+createSessionBridge 工厂）——
// 本文件=TriMMC daemon 侧 claude CLI driver 实装+装配 re-export（消费方
// app.ts 导入面零改：spawnSession/listAgents/sendMessage/buildRegistry 四函数
// +四类型面同形）。
// RMC 侧（TriRMC·dsh CLI driver）=R-HY 迁移窗同形（P1 双侧迁移第二段）。
// 漂移孪生正解：桥漂移面收敛为各 daemon adapter 内部语义（接口统一随包）。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createSessionBridge,
  type AgentSession,
  type SessionBridgeDriver,
  type SessionBridgeOptions,
  type SendMessageResult,
  type SpawnResult,
} from '@tricompany/orchestration-kit';

const execFileP = promisify(execFile);

export type { AgentSession, SessionBridgeOptions, SpawnResult, SendMessageResult };

const DEFAULT_OPTIONS: Required<Pick<SessionBridgeOptions, 'claudeBin' | 'cwd' | 'agentsJsonTimeoutMs' | 'messageTimeoutMs' | 'spawnTimeoutMs'>> = {
  claudeBin: 'claude',
  cwd: '/srv/fleet',
  agentsJsonTimeoutMs: 30_000,
  messageTimeoutMs: 120_000,
  spawnTimeoutMs: 90_000,
};

/** 构造降权前缀：runuser -u <user> -- cmd args...；无 runAsUser 时直接执行 */
function buildArgs(
  cmdArgs: string[],
  opts: SessionBridgeOptions & typeof DEFAULT_OPTIONS,
): { bin: string; args: string[] } {
  const claudeBin = (opts.claudeBin ?? opts.bin ?? 'claude') as string;
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const currentUser = process.env.USER || '';
  const needRunuser = !!opts.runAsUser && uid === 0 && currentUser !== opts.runAsUser;
  if (needRunuser) {
    return {
      bin: 'runuser',
      args: ['-u', opts.runAsUser, '--', claudeBin, ...cmdArgs],
    };
  }
  return { bin: claudeBin, args: cmdArgs };
}

/** TriMMC daemon 侧 claude CLI driver（官方 claude 会话桥实装）。 */
const claudeDriver: SessionBridgeDriver = {
  /** 启动一个官方 claude 后台会话（命名 = employeeId）。返回 agent 短 id。 */
  async spawnSession(
    employeeId: string,
    task: string,
    opts: SessionBridgeOptions = {},
  ): Promise<SpawnResult> {
    const o = { ...DEFAULT_OPTIONS, ...opts } as SessionBridgeOptions & typeof DEFAULT_OPTIONS;
    const { bin, args } = buildArgs(['--bg', '-n', employeeId, task], o);
    try {
      const { stdout } = await execFileP(bin, args, {
        cwd: o.cwd,
        timeout: o.spawnTimeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, HOME: o.runAsUser ? `/home/${o.runAsUser}` : process.env.HOME },
      });
      const m = /backgrounded\s*[·•]\s*([0-9a-f]+)\s*[·•]\s*(.+)/.exec(stdout.trim());
      if (!m) {
        return { ok: false, error: `unparseable spawn output: ${stdout.trim().slice(0, 200)}` };
      }
      return { ok: true, agentId: m[1], name: m[2].trim() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg.slice(0, 500) };
    }
  },

  /** ListAgents：采集 fleet 账号下全部 claude 会话（含 bg 与历史）注册表快照。 */
  async listAgents(opts: SessionBridgeOptions = {}): Promise<AgentSession[]> {
    const o = { ...DEFAULT_OPTIONS, ...opts } as SessionBridgeOptions & typeof DEFAULT_OPTIONS;
    const { bin, args } = buildArgs(['agents', '--json'], o);
    try {
      const { stdout } = await execFileP(bin, args, {
        cwd: o.cwd,
        timeout: o.agentsJsonTimeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, HOME: o.runAsUser ? `/home/${o.runAsUser}` : process.env.HOME },
      });
      const parsed: unknown = JSON.parse(stdout.trim());
      if (!Array.isArray(parsed)) return [];
      return parsed.map((raw) => {
        const r = raw as Record<string, unknown>;
        return {
          agentId: String(r.id ?? ''),
          sessionId: String(r.sessionId ?? r.session_id ?? ''),
          name: String(r.name ?? ''),
          cwd: String(r.cwd ?? ''),
          status: String(r.status ?? ''),
          state: String(r.state ?? ''),
          lastSeenAt: new Date().toISOString(),
        };
      });
    } catch {
      return [];
    }
  },

  /** SendMessage：--fork-session 副本语义（官方对运行中 bg 会话的保护通道）。 */
  async sendMessage(
    sessionId: string,
    message: string,
    opts: SessionBridgeOptions = {},
  ): Promise<SendMessageResult> {
    const o = { ...DEFAULT_OPTIONS, ...opts } as SessionBridgeOptions & typeof DEFAULT_OPTIONS;
    const { bin, args } = buildArgs(['-p', '--resume', sessionId, '--fork-session', message], o);
    try {
      const { stdout } = await execFileP(bin, args, {
        cwd: o.cwd,
        timeout: o.messageTimeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, HOME: o.runAsUser ? `/home/${o.runAsUser}` : process.env.HOME },
      });
      const reply = stdout.trim();
      if (!reply) {
        return { ok: false, error: 'empty reply from session' };
      }
      return { ok: true, reply };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const timedOut = /ETIMEDOUT|SIGKILL|timeout/i.test(msg);
      return { ok: false, error: msg.slice(0, 500), timedOut };
    }
  },
};

const bridge = createSessionBridge(claudeDriver);

export const spawnSession = bridge.spawnSession;
export const listAgents = bridge.listAgents;
export const sendMessage = bridge.sendMessage;
export const buildRegistry = bridge.buildRegistry;
