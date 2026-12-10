/** CA-02 M 面命令白名单门（N4a 施工·对齐 CA-01 R 面正形 TriRLC cronCommandHttpAllowed 同形镜像）。
 *  TRIMC_CRON_COMMAND_ALLOWLIST 逗号分隔精确等值（trim 后比对，不做前缀/通配）。
 *  未配置/空串 = 空集 = 一切携带非空 command 的 HTTP 载荷被拒（fail-closed 最保守口径）；
 *  不携带 command 的 job（heartbeat/systemPrompt 型）不受影响。本地原生创建、不经 HTTP
 *  的 job 走执行层原行为（本门不涉及执行层）。
 *  集合初值=现役 job command 逐条导入（活体读 GET /internal/v1/cron/jobs 提取·值席面·
 *  零断服）＋DEM-004 停工/复工锚 job 命令预入行（CAO 增补条采认件·N4a ②核对表）。
 *  env 载体零码内硬编码（兜底三律·值=部署面 EnvironmentFile）。 */
export function cronCommandHttpAllowed(command: unknown): boolean {
  if (typeof command !== 'string' || !command.trim()) return true;
  const entries = (process.env.TRIMC_CRON_COMMAND_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return entries.includes(command.trim());
}
