import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { createOrcaCliAdapter } from './orcaCli'
import { createRemoteTodos, REMOTE_TODO_TTL } from './remoteTodos'
import { workspaceOptions, remoteStateLabel } from './ui/todoWorkspaces'
import { createTodo, emptyTodoStore, normalizeTodoStore } from './todos'
import * as workerModule from './worker'

afterEach(() => {
  workerModule.deactivate()
  workerModule.__setCliAdapterForTests(null)
})

const hosts = [{ id: 'host-a', name: 'Server <A>' }, { id: 'host-b', name: 'Server B' }]
const selector = 'identity:wt2:local:instance'
function ps(environment: string, state = 'working') {
  return {
    hostId: 'local', repo: 'Project', displayName: 'feature/test', workspaceKind: 'git',
    address: { environment, worktree: selector },
    agents: [{
      orcaSessionId: 'abc', address: 'orca_session_id:abc', state,
      mainAgent: { state, outcome: state === 'done' ? 'success' : undefined }
    }]
  }
}

test('paired inventory uses returned addresses, separates identical names, ignores invalid rows, caches only metadata', async () => {
  let now = 0
  let calls = 0
  const api = createRemoteTodos(async args => {
    calls++
    if (args[0] === 'environment') return { ok: true, result: { environments: hosts } }
    const id = args[3]
    return { ok: true, result: { worktrees: [
      ps(id), { ...ps(id), isArchived: true, address: { environment: id, worktree: 'folder:hidden' } },
      { ...ps(id), address: null }, ps('local'), { ...ps(id), address: { environment: id, worktree: 'folder:docs' } }
    ] } }
  }, () => now)
  const [inventory, same] = await Promise.all([api.list(), api.list()])
  assert.equal(inventory, same)
  assert.equal(inventory.targets.size, 4)
  assert.equal(calls, 3)
  assert.equal((await api.list()).targets.size, 4)
  assert.equal(calls, 3)
  now += REMOTE_TODO_TTL + 1
  await api.list()
  assert.equal(calls, 6)
  const workspaces = Array.from(inventory.targets.values(), w => w.option)
  const html = workspaceOptions({ workspaces, items: [], agents: [], updatedAt: 1 }, workspaces[2].id)
  assert.ok(html.includes('Server &lt;A&gt;') && !html.includes('Server <A>'))
  assert.ok(html.includes('value="' + workspaces[2].id + '" selected'))
  assert.equal(html.split(' selected').length, 2)
  assert.ok(!html.includes('orca_session_id'))
})

test('unavailable server, forged workspace and missing selection never fall back to a different target', async () => {
  let online = true
  const calls: string[][] = []
  const api = createRemoteTodos(async args => {
    calls.push(args)
    if (args[0] === 'environment') return { ok: true, result: { environments: hosts } }
    if (!online && args[3] === 'host-a') throw new Error('offline')
    return { ok: true, result: { worktrees: [ps(args[3])] } }
  })
  const before = await api.list()
  const id = Array.from(before.targets.keys())[0]
  online = false
  await assert.rejects(api.launch(id, 'codex', 'do not send'))
  await assert.rejects(api.launch('remote:host-b:folder%3Aother', 'codex', 'do not send'))
  const after = await api.list()
  assert.deepEqual(after.unavailable, ['Server <A>'])
  assert.equal(after.targets.size, 1)
  const workspaces = Array.from(after.targets.values(), w => w.option)
  const html = workspaceOptions({ workspaces, items: [], agents: [], updatedAt: 1, unavailableHosts: after.unavailable }, id)
  assert.ok(html.startsWith('<option value="" selected>'))
  assert.ok(html.includes('Server &lt;A&gt;'))
  assert.equal(calls.filter(args => args[0] === 'agent').length, 0)
})

test('terminal and structured receipts require prompt confirmation, never retry on timeout or an ambiguous response', async () => {
  const replies = [
    { ok: true, result: { launch: { outcome: { handle: 'term:123' }, prompt: { outcome: 'handed-to-terminal' } } } },
    { ok: true, result: { outcome: { sessionId: 'abc' }, prompt: { outcome: 'journaled' } } },
    { ok: true, result: { agentTerminalHandle: 'old' } },
    { ok: true, result: { outcome: { handle: 'term:unknown' }, prompt: { outcome: 'failed' } } },
    { ok: false, uncertain: true }
  ]
  let launches = 0
  const api = createRemoteTodos(async args => {
    if (args[0] === 'environment') return { ok: true, result: { environments: [hosts[0]] } }
    if (args[0] === 'worktree') return { ok: true, result: { worktrees: [ps(args[3])] } }
    return replies[launches++]
  })
  const id = Array.from((await api.list()).targets.keys())[0]
  assert.equal((await api.launch(id, 'codex', 'first')).terminalId, 'term:123')
  assert.equal((await api.launch(id, 'codex', 'second')).terminalId, 'abc')
  for (let i = 0; i < 3; i++) await assert.rejects(api.launch(id, 'codex', 'no retry'))
  assert.equal(launches, 5)
})

test('Todo worker preserves stored tasks, routes one remote launch, tracks only its own agent and keeps local dispatch', async () => {
  let state = 'working'
  const launches: string[][] = []
  const cli = createOrcaCliAdapter({ runOrcaJson: async args => {
    if (args[0] === 'environment') return { ok: true, result: { environments: hosts } }
    if (args[0] === 'worktree') {
      return { ok: true, result: { worktrees: [ps(args[3], args[3] === 'host-a' ? 'done' : state)] } }
    }
    launches.push(args)
    return { ok: true, result: { outcome: { handle: 'orca_session_id:abc' }, prompt: { outcome: 'journaled' } } }
  } })
  workerModule.__setCliAdapterForTests(cli)
  const old = createTodo(emptyTodoStore(), { title: 'Original', notes: 'Keep', labels: ['task'] }, 123)
  const host = mockHost({
    storage: { 'todo-store-v1': old.store as never },
    results: {
      'workspace.list': { workspaces: [
        { id: 'local-id', kind: 'worktree', hostId: 'local', name: 'feature/test', project: 'Project', branch: 'main', path: '/tmp/example' }
      ], truncated: false },
      'agent.launch': { terminalId: 'local-term' }
    }
  })
  const worker = await mountWorker(workerModule, { host })
  const snap = await worker.request('todo.get')
  assert.deepEqual(snap.items[0], old.item)
  assert.equal(snap.workspaces.length, 3)
  assert.equal(host.callsOf('storage.set').length, 0)
  const workspaceId = snap.workspaces.find(w => w.host === 'Server B')!.id
  const created = await worker.request('todo.create', { title: '--name="test"', notes: 'two\nlines $(test)', workspaceId })
  assert.equal(created.item!.workspaceName, 'feature/test')
  const dispatch = { id: created.item!.id, workspaceId, agent: 'codex' }
  const [first, second] = await Promise.all([worker.request('todo.dispatch', dispatch), worker.request('todo.dispatch', dispatch)])
  assert.equal(first.ok, true)
  assert.equal(second.ok, false)
  assert.deepEqual(launches, [[
    'agent', 'launch', '--environment', 'host-b', '--worktree', selector, '--agent', 'codex',
    '--prompt=--name="test"\n\ntwo\nlines $(test)', '--json'
  ]])
  assert.equal(host.callsOf('agent.launch').length, 0)
  assert.equal(first.item!.status, 'doing')
  assert.equal(first.snapshot?.remoteStates?.[dispatch.id], 'working')
  assert.ok(remoteStateLabel(first.item!, first.snapshot!).includes('Working'))
  const reloaded = normalizeTodoStore({ version: 1, seq: 2, items: { [dispatch.id]: first.item } })
  assert.equal(reloaded.items[dispatch.id].workspaceId, workspaceId)
  assert.equal(reloaded.items[dispatch.id].linkedSessionId, 'orca_session_id:abc')
  for (const [actual, expected] of [['blocked', 'waiting'], ['failed', 'failed'], ['done', 'review']]) {
    state = actual
    const fresh = await worker.request('todo.get', { refresh: true })
    assert.equal(fresh.remoteStates?.[dispatch.id], expected)
    assert.deepEqual(fresh.items.find(i => i.id === old.item.id), old.item)
  }
  const local = await worker.request('todo.dispatch', { id: old.item.id, workspaceId: 'local-id', agent: 'codex' })
  assert.equal(local.terminalId, 'local-term')
  assert.equal(host.callsOf('agent.launch').length, 1)
  assert.equal(launches.length, 1)
})
