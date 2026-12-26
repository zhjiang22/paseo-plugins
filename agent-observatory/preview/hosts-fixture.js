// Development-only stand-ins for the app's other hosts (issue #37, 所有主机): Paseo 0.11 `useHosts()` and `getPaseoClient()`.
// ?hosts=several adds five hosts beside this one (two online with sessions, one whose reads fail, one offline, one connecting);
// ?hosts=many adds eleven online hosts; ?hosts=compare adds three (one offline) with providers and usage for 配置. Without the parameter the app knows this host only, as before. Synthetic data only.

const SELF = { serverId: "fixture-host", label: "Local development", status: "online" };
const base = Date.now();
const ago = seconds => new Date(base - seconds * 1000).toISOString();
const agent = (id, title, status, extra = {}) => ({
  id, title, status, provider: "claude", model: "sonnet", workspaceId: `${id}-workspace`, workspaceName: "Remote checkout",
  projectId: "remote-project", projectName: "Infra Ops", projectRootPath: "/srv/infra-ops", cwd: "/srv/infra-ops", parentAgentId: null,
  createdAt: ago(7_200), updatedAt: ago(30), lastUserMessageAt: ago(900), activeTurn: null, archivedAt: null, pendingPermissions: [],
  requiresAttention: false, attentionReason: null, attentionTimestamp: null, labels: {}, lastUsage: null, ...extra,
});
const finished = (seconds, extra = {}) => ({ status: "idle", requiresAttention: true, attentionReason: "finished", attentionTimestamp: ago(seconds), updatedAt: ago(seconds), ...extra });

function several() {
  return {
    hosts: [SELF, { serverId: "build-box", label: "Build box", status: "online" }, { serverId: "gpu-rig", label: "GPU rig", status: "online" },
      { serverId: "flaky-vm", label: "Flaky VM", status: "online" }, { serverId: "laptop", label: "Laptop", status: "offline" },
      { serverId: "staging", label: "Staging", status: "connecting" }],
    agents: {
      "build-box": [
        agent("bb-deploy", "部署预发布环境", "running", { activeTurn: { startedAt: ago(320) }, updatedAt: ago(4), requiresAttention: true, attentionReason: "permission", attentionTimestamp: ago(6),
          pendingPermissions: [{ id: "bb-permission", kind: "tool", title: "kubectl apply -f deploy/staging.yaml", description: "Apply the staging manifests." }] }),
        // The same id as this host's 重构支付服务: another host's agent, a row of its own.
        agent("payment-root", "构建镜像流水线", "running", { provider: "codex", model: "gpt-5.5", activeTurn: { startedAt: ago(95) }, updatedAt: ago(3) }),
        agent("bb-report", "生成覆盖率报告", "idle", finished(140)),
        agent("bb-child", "汇总测试日志", "idle", finished(150, { parentAgentId: "bb-deploy" })),
        agent("bb-idle", "清理构建缓存", "idle", { attentionReason: "finished", attentionTimestamp: ago(4_000), updatedAt: ago(4_000) }),
        agent("bb-archived", "上周的发布检查", "closed", { archivedAt: ago(86_400), updatedAt: ago(86_400) }),
        agent("bb-insight", "智能分析：部署预发布环境", "running", { labels: { "observatory.role": "insight" }, activeTurn: { startedAt: ago(20) } }),
      ],
      "gpu-rig": [
        agent("gpu-train", "训练排序模型", "running", { provider: "codex", model: "gpt-5.5", projectName: "Ranking", activeTurn: { startedAt: ago(2_400) }, updatedAt: ago(8) }),
        agent("gpu-eval", "评估召回率", "error", { projectName: "Ranking", updatedAt: ago(600), requiresAttention: true, attentionReason: "error", attentionTimestamp: ago(600), lastError: "CUDA out of memory while loading the evaluation set" }),
      ],
    },
    failing: new Set(["flaky-vm"]),
  };
}

function many() {
  const hosts = [SELF], agents = {};
  for (let index = 1; index <= 11; index++) {
    const serverId = `host-${index}`;
    hosts.push({ serverId, label: `Worker ${String(index).padStart(2, "0")}`, status: "online" });
    agents[serverId] = [agent(`${serverId}-run`, `批处理任务 ${index}`, "running", { activeTurn: { startedAt: ago(60 * index) }, updatedAt: ago(index) }),
      ...(index % 3 === 0 ? [agent(`${serverId}-done`, `夜间报告 ${index}`, "idle", finished(120 + index))] : [])];
  }
  return { hosts, agents, failing: new Set() };
}

// 配置: what each host reports to `providers.snapshot()` and `providers.listUsage()`; `usage: "off"` is a host with usage switched off.
const provider = (id, label, status = "ready", extra = {}) => ({ provider: id, label, status, enabled: true, ...extra });
const inHours = hours => new Date(base + hours * 3_600_000).toISOString();
const usage = (providerId, displayName, ...windows) => ({ providerId, displayName, status: "available", planLabel: null, windows: windows.map(([id, label, usedPct, resetsAt = inHours(3)]) => ({ id, label, usedPct, resetsAt })) });
const inventories = {
  "fixture-host": { providers: [provider("claude", "Claude"), provider("codex", "Codex"), provider("opencode", "OpenCode"), provider("copilot", "Copilot", "unavailable")],
    usage: [usage("claude", "Claude (studio@example.com)", ["five_hour", "Session", 42], ["weekly", "Weekly", 71]), usage("claude", "Claude (team@example.org)", ["weekly", "Weekly", 12]),
      usage("codex", "Codex (studio@example.com)", ["five_hour", "Session", 18]), usage("cursor", "Cursor", ["monthly", "Monthly", 55])] },
  "laptop": { providers: [provider("claude", "Claude"), provider("codex", "Codex", "ready", { enabled: false }), provider("copilot", "Copilot", "unavailable")], usage: "off" },
  // Codex's window was reset an hour ago: its 100 % is the window before.
  "build-box": { providers: [provider("claude", "Claude"), provider("codex", "Codex", "error", { error: "not signed in" }), provider("opencode", "OpenCode"), provider("copilot", "Copilot", "unavailable")],
    usage: [usage("codex", "Codex", ["five_hour", "Session", 100, inHours(-1)]), usage("claude", "Claude", ["weekly", "Weekly", 93])] },
};

function compare() {
  const all = several();
  return { hosts: [{ ...SELF, label: "studio" }, { serverId: "laptop", label: "laptop", status: "online" }, { serverId: "build-box", label: "build-box", status: "online" }, { serverId: "old-mini", label: "old-mini", status: "offline" }],
    agents: { "build-box": all.agents["build-box"], "laptop": all.agents["gpu-rig"] }, failing: new Set() };
}

/** A host's answers in ?hosts=compare; `changes` replaces some of what it reports from now on. */
export function inventoryApi(serverId, changes) {
  if (changes) Object.assign(inventories[serverId], changes);
  const known = () => inventories[serverId];
  return {
    providers: {
      snapshot: async () => ({ entries: structuredClone(known()?.providers ?? []) }),
      listUsage: async () => {
        if (known()?.usage === "off") throw new Error("Usage is off on this host. requestType=provider.usage.list.request code=provider_usage_list_failed");
        return { providers: structuredClone(known()?.usage ?? []) };
      },
    },
  };
}

const mode = new URLSearchParams(globalThis.location?.search ?? "").get("hosts");
const world = mode === "several" ? several() : mode === "many" ? many() : mode === "compare" ? compare() : { hosts: [], agents: {}, failing: new Set() };
let hosts = world.hosts;
export const comparing = mode === "compare";
const hostListeners = new Set();
/** Each online host's connection; a reconnect (`__previewReconnectHost`) makes a new API, as Paseo does when it switches connections. */
const connections = new Map();
const observers = new Map();
globalThis.__previewHostCalls = [];

export function subscribeHosts(listener) { hostListeners.add(listener); return () => hostListeners.delete(listener); }
export function getHosts() { return hosts; }
function setHosts(next) { hosts = next; for (const listener of hostListeners) listener(); }

const matches = (record, filter = {}) => (filter.includeArchived || !record.archivedAt)
  && (filter.requiresAttention === undefined || record.requiresAttention === filter.requiresAttention)
  && (!filter.statuses?.length || filter.statuses.includes(record.status));

function hostApi(serverId) {
  const list = async options => {
    globalThis.__previewHostCalls.push({ serverId, filter: structuredClone(options?.filter ?? {}), subscribe: !!options?.subscribe });
    if (world.failing.has(serverId)) throw new Error("模拟读取失败：daemon 没有响应");
    const entries = (world.agents[serverId] ?? []).filter(record => matches(record, options?.filter)).map(record => ({ agent: structuredClone(record) }));
    const result = { requestId: `preview-${serverId}`, entries, pageInfo: { nextCursor: null, hasMore: false } };
    if (!options?.subscribe) return result;
    const subscription = {
      subscribe(observer) {
        const set = observers.get(serverId) ?? new Set();
        set.add(observer); observers.set(serverId, set);
        observer.snapshot({ entries: [] });
        return () => set.delete(observer);
      },
      async release() {},
    };
    return { ...result, subscriptionId: `preview-${serverId}-subscription`, subscription };
  };
  return { agents: { list }, ...inventoryApi(serverId) };
}

/** Paseo 0.11 `getPaseoClient`: the host's API over the app's connection; throws for an unknown host or one that is not online. */
export function hostClient(serverId) {
  const entry = hosts.find(candidate => candidate.serverId === serverId);
  if (!entry) throw new Error(`Unknown Paseo host: ${serverId}`);
  if (entry.status !== "online") throw new Error(`Paseo host is disconnected: ${serverId}`);
  let api = connections.get(serverId);
  if (!api) { api = hostApi(serverId); connections.set(serverId, api); }
  return api;
}

/** Another host's agent changes there (Paseo sends `agent_update` to the owned observation). */
globalThis.__previewUpdateHostAgent = (serverId, agentId, changes) => {
  const record = world.agents[serverId]?.find(candidate => candidate.id === agentId);
  if (!record) return false;
  Object.assign(record, changes);
  for (const observer of observers.get(serverId) ?? []) observer.update({ type: "agent_update", payload: { kind: "upsert", agent: structuredClone(record) } });
  return true;
};
/** The app's connection to a host changes state (`online`, `connecting`, `offline`, `error`). */
globalThis.__previewSetHostStatus = (serverId, status) => {
  if (status !== "online") { connections.delete(serverId); observers.delete(serverId); }
  setHosts(hosts.map(entry => entry.serverId === serverId ? { ...entry, status } : entry));
};
