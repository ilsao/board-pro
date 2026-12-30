import { t } from './i18n/index'
import type { TodoRemoteState, TodoWorkspaceOption } from './protocol'

type RunJson = (args: string[], timeoutMs: number) => Promise<{
  ok: boolean
  result?: unknown
  error?: string
  uncertain?: boolean
}>

interface PsAgent {
  orcaSessionId?: string
  address?: string
  paneKey?: string
  state?: string
  interrupted?: boolean
  mainAgent?: { state?: string; outcome?: string }
}

interface PsRow {
  address?: { environment?: string; worktree?: string } | null
  displayName?: string
  repo?: string
  workspaceKind?: string
  isArchived?: boolean
  agents?: PsAgent[]
}

interface RemoteTarget {
  option: TodoWorkspaceOption
  environment: string
  selector: string
  states: Map<string, TodoRemoteState>
}

export interface RemoteInventory {
  targets: Map<string, RemoteTarget>
  unavailable: string[]
}

interface LaunchReceipt {
  outcome?: { handle?: string; sessionId?: string }
  prompt?: { outcome?: string }
  agentTerminalHandle?: string
}

export const REMOTE_TODO_TTL = 15_000
export const isRemoteTodo = (id?: string | null): boolean => !!id?.startsWith('remote:')

function agentState(agent: PsAgent): TodoRemoteState {
  const outcome = agent.mainAgent?.outcome
  if (agent.interrupted || ['failure', 'failed', 'cancelled', 'canceled', 'interrupted'].includes(outcome ?? '')) return 'failed'
  const state = agent.mainAgent?.state ?? agent.state
  if (state === 'working' || state === 'running') return 'working'
  if (state === 'waiting' || state === 'blocked' || state === 'permission') return 'waiting'
  if (state === 'failed') return 'failed'
  if (state === 'done' && outcome === 'success') return 'review'
  return 'unknown'
}

function targetFor(row: PsRow, environment: string, host: string): RemoteTarget | null {
  // A paired server reports its own hostId as "local". Only its CLI address routes back to it.
  const selector = row.address?.worktree
  if (row.isArchived || row.address?.environment !== environment || !selector || selector === 'active' || selector.startsWith('-')) return null
  const id = 'remote:' + encodeURIComponent(environment) + ':' + encodeURIComponent(selector)
  const states = new Map<string, TodoRemoteState>()
  for (const agent of row.agents ?? []) {
    for (const handle of [agent.address, agent.orcaSessionId, agent.paneKey]) {
      if (handle) states.set(handle, agentState(agent))
    }
  }
  const name = row.displayName || row.repo || selector
  return {
    option: { id, name, project: row.repo || name, kind: row.workspaceKind || 'worktree', host },
    environment, selector, states
  }
}

export function createRemoteTodos(run: RunJson, now = Date.now) {
  let cache: { at: number; inventory: RemoteInventory } | undefined
  let pending: Promise<RemoteInventory> | undefined

  async function discover(): Promise<RemoteInventory> {
    const inventory: RemoteInventory = { targets: new Map(), unavailable: [] }
    const result = await run(['environment', 'list', '--json'], 3000)
    const environments = (result.result as { environments?: { id: string; name: string }[] })?.environments
    if (!result.ok || !Array.isArray(environments)) {
      inventory.unavailable.push(t('remote.pairedHosts'))
      return inventory
    }
    const hosts = environments.filter(e => e.id && e.id !== 'local')
    const groups = await Promise.all(hosts.map(async ({ id, name }) => {
      const label = name || id
      const host = hosts.some(e => e.id !== id && e.name === label) ? label + ' (' + id.slice(0, 8) + ')' : label
      try {
        const response = await run(['worktree', 'ps', '--environment', id, '--limit', '500', '--json'], 5000)
        const data = response.result as { worktrees?: PsRow[]; truncated?: boolean }
        if (!response.ok || !Array.isArray(data?.worktrees)) throw new Error()
        const targets = data.worktrees.map(row => targetFor(row, id, host)).filter((v): v is RemoteTarget => !!v)
        const partial = data.truncated || targets.length < data.worktrees.filter(row => !row.isArchived).length
        return { host, targets, partial }
      } catch {
        return { host, targets: [], partial: true }
      }
    }))
    for (const group of groups) {
      if (group.partial) inventory.unavailable.push(group.host)
      for (const target of group.targets) inventory.targets.set(target.option.id, target)
    }
    return inventory
  }

  function list(refresh = false): Promise<RemoteInventory> {
    if (pending) return pending
    if (!refresh && cache && now() - cache.at < REMOTE_TODO_TTL) return Promise.resolve(cache.inventory)
    pending = discover()
      .catch((): RemoteInventory => ({ targets: new Map(), unavailable: [t('remote.pairedHosts')] }))
      .then(inventory => {
        cache = { at: now(), inventory }
        return inventory
      })
      .finally(() => { pending = undefined })
    return pending
  }

  async function launch(id: string, agent: string, prompt: string) {
    // Never interpret an address from a panel or persisted Todo as an instruction.
    const target = (await list(true)).targets.get(id)
    if (!target) throw new Error(t('remote.unavailable'))
    const response = await run([
      'agent', 'launch', '--environment', target.environment, '--worktree', target.selector,
      '--agent', agent, '--prompt=' + prompt, '--json'
    ], 60000)
    if (!response.ok) {
      // execFile errors can include the entire argument vector, including the Todo.
      if (response.uncertain || !response.error || response.error.includes(prompt)) throw new Error(t('remote.unconfirmed'))
      throw new Error(response.error)
    }
    const result = response.result as (LaunchReceipt & { launch?: LaunchReceipt }) | null
    const receipt = result?.launch ?? result
    const terminalId = receipt?.outcome?.handle || receipt?.outcome?.sessionId || result?.agentTerminalHandle
    const delivered = receipt?.prompt?.outcome
    if (!terminalId || (delivered !== 'journaled' && delivered !== 'handed-to-terminal')) {
      throw new Error(t('remote.unconfirmed'))
    }
    cache = undefined
    return { terminalId, workspace: target.option }
  }

  return { list, launch }
}
