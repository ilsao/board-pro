import { t } from '../i18n/index'
import type { TodoItem, TodoSnapshot, TodoWorkspaceOption } from '../protocol'
import { esc } from './shared'

function option(w: TodoWorkspaceOption, selected: string): string {
  const label = [w.host, w.project, w.name].filter(Boolean).join(' / ')
  return `<option value="${esc(w.id)}"${w.id === selected ? ' selected' : ''}>${esc(label)}</option>`
}

export function workspaceOptions(snap: TodoSnapshot, selected: string, creating = false): string {
  const rows = snap.workspaces
  const hasRemote = rows.some(w => w.host)
  const groups = new Map<string, string[]>()
  let html = ''
  if (creating) {
    html = `<option value="">${esc(t('hub.todo.anyWorkspace'))}</option>`
  } else if (!rows.length) {
    html = `<option value="">${esc(t('panel.todo.noWorkspaces'))}</option>`
  } else if (!rows.some(w => w.id === selected)) {
    // Never silently retarget a saved selection after a disconnect or a refresh.
    html = `<option value="" selected>${esc(t(selected ? 'remote.unavailable' : 'remote.choose'))}</option>`
  }
  for (const w of rows) {
    const group = w.host || t('remote.local')
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(option(w, selected))
  }
  for (const [group, options] of groups) {
    html += hasRemote ? `<optgroup label="${esc(group)}">${options.join('')}</optgroup>` : options.join('')
  }
  if (snap.unavailableHosts?.length) {
    const warning = t('remote.partial', { hosts: snap.unavailableHosts.join(', ') })
    html += `<option value="" disabled>${esc(warning)}</option>`
  }
  return html
}

export function todoLocation(item: TodoItem, snap: TodoSnapshot): string {
  const host = snap.workspaces.find(w => w.id === item.workspaceId)?.host
  return [host, item.project, item.workspaceName].filter(Boolean).join(' / ')
}

export function remoteStateLabel(item: TodoItem, snap: TodoSnapshot): string {
  const state = item.status === 'doing' && snap.remoteStates?.[item.id]
  return state ? `<div class="card-meta">${esc(t(`remote.${state}`))}</div>` : ''
}
