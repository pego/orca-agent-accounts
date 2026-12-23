import {
  atom,
  Button,
  Badge,
  Callout,
  Collapsible,
  Heading,
  IconButton,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import {
  PROVIDER_NAME,
  PROVIDERS,
  REPO,
  type Account,
  type Assignments,
  type Provider,
  type TabInfo,
  type Workspace
} from './protocol'

type State = {
  supported: boolean
  accounts: Record<Provider, Account[]>
  workspaces: Workspace[]
  assignments: Assignments
  currentIds: string[]
  tabs: TabInfo[]
  trust: boolean
  host: { name: string; remote: boolean }
}

/** Select refuses an empty-string option value, so "no assignment" gets a sentinel. */
const NONE = 'none'
const MAX_RESULTS = 20
const state = atom<State | null>(null)
const filter = atom('')
const error = atom<string | null>(null)
const saveError = atom<string | null>(null)

async function refresh(): Promise<void> {
  try {
    set(state, await plugin.request('accounts.state', {}))
    set(error, null)
  } catch (e) {
    set(error, e instanceof Error ? e.message : String(e))
  }
}

type Target = { path: string } | { repo: string }
async function assign(provider: Provider, target: Target, value: string): Promise<void> {
  set(plan, null)
  try {
    await plugin.request('accounts.assign', {
      provider,
      ...target,
      accountId: value === NONE ? null : value
    })
    set(saveError, null)
  } catch (e) {
    set(saveError, e instanceof Error ? e.message : String(e))
  }
  await refresh()
}

/** "New tab" picker per `<provider>:<workspace id>`; unset = the account the workspace gets now. */
const tabPick = atom<Record<string, string>>({})
const tabNote = atom<string | null>(null)

async function newTab(provider: Provider, ws: Workspace, value: string): Promise<void> {
  set(tabNote, `Opening a ${PROVIDER_NAME[provider]} tab…`)
  try {
    await plugin.request('accounts.newTab', {
      provider,
      workspaceId: ws.id,
      accountId: value === NONE ? null : value
    })
    set(tabNote, `Opened a ${PROVIDER_NAME[provider]} tab in ${ws.name}; it is in the tab bar, not focused.`)
    set(saveError, null)
  } catch (e) {
    set(tabNote, null)
    set(saveError, e instanceof Error ? e.message : String(e))
  }
}

const movePick = atom<Record<string, string>>({})
const moving = atom<string | null>(null)

async function moveTab(tab: TabInfo, value: string): Promise<void> {
  set(moving, tab.terminalId)
  set(tabNote, `Moving ${tab.title}: stopping its Claude…`)
  try {
    await plugin.request(
      'accounts.moveTab',
      { terminalId: tab.terminalId, accountId: value === NONE ? null : value },
      { timeoutMs: 60_000 }
    )
    set(tabNote, `Moved ${tab.title}: its conversation continues in a new tab.`)
    set(saveError, null)
  } catch (e) {
    set(tabNote, null)
    set(saveError, e instanceof Error ? e.message : String(e))
  }
  set(moving, null)
  await refresh()
}

type Plan = { repo: string; accountId: string | null; tabs: { terminalId: string; title: string }[] }
/** A "force the repo's account" waiting for confirmation: the tabs it would stop. */
const plan = atom<Plan | null>(null)

async function preview(repo: string, accountId: string | null): Promise<void> {
  try {
    const out = await plugin.request('accounts.force', { repo, accountId, dryRun: true })
    set(plan, { repo, accountId, tabs: out.tabs })
    set(saveError, null)
  } catch (e) {
    set(saveError, e instanceof Error ? e.message : String(e))
  }
}

async function force({ repo, accountId }: Plan): Promise<void> {
  set(plan, null)
  set(moving, repo)
  const failed: string[] = []
  try {
    // Asked again: tabs may have opened or closed since the preview.
    const out = await plugin.request('accounts.force', { repo, accountId })
    let moved = 0
    for (const t of out.tabs) {
      set(tabNote, `Moving ${t.title} (${moved + failed.length + 1} of ${out.tabs.length})…`)
      try {
        await plugin.request(
          'accounts.moveTab',
          { terminalId: t.terminalId, accountId: out.accountId },
          { timeoutMs: 60_000 }
        )
        moved++
      } catch (e) {
        failed.push(`${t.title}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    set(tabNote, `${repoName(repo)} is on the picked account; moved ${plural(moved, 'tab')}.`)
    set(saveError, failed.length ? failed.join('\n') : null)
  } catch (e) {
    set(tabNote, null)
    set(saveError, e instanceof Error ? e.message : String(e))
  }
  set(moving, null)
  await refresh()
}

function ForceRepo(props: { repo: string; s: State }) {
  const { repo, s } = props
  const accountId = s.assignments.claude[REPO + repo] ?? null
  const p = read(plan)
  if (!p || p.repo !== repo) {
    return (
      <Button size="sm" disabled={read(moving) !== null} onPress={() => void preview(repo, accountId)}>
        Force on all sessions…
      </Button>
    )
  }
  return (
    <Stack gap="xs">
      <Callout tone="warning">
        {`All of ${repoName(repo)} goes to ${labelOf(s, 'claude', p.accountId ?? '')}; workspace-only Claude picks are cleared. ` +
          (p.tabs.length
            ? `Stops and resumes ${plural(p.tabs.length, 'Claude tab')}, even mid-turn: ${p.tabs.map((t) => t.title).join(', ')}.`
            : 'No running tab needs to move.')}
      </Callout>
      <Row gap="sm">
        <Button size="sm" onPress={() => void force(p)}>Confirm</Button>
        <Button size="sm" onPress={() => set(plan, null)}>Cancel</Button>
      </Row>
    </Stack>
  )
}

/** Each Claude tab here, its account, and a picker to move its conversation to another. */
function RunningTabs(props: { s: State }) {
  const { s } = props
  if (s.tabs.length === 0 || s.accounts.claude.length === 1) return null
  return (
    <Stack gap="sm">
      <Heading level={3}>Running Claude tabs</Heading>
      {s.tabs.map((t) => {
        const now = t.accountId || NONE
        const value = read(movePick)[t.terminalId] ?? now
        return (
          <Stack key={t.terminalId} gap="xs">
            <Text size="sm" weight="medium" truncate>{t.title}</Text>
            <Row gap="sm" align="center">
              <Select
                label={`Move ${t.title} to`}
                labelHidden
                value={value}
                options={accountOptions(s, 'claude', labelOf(s, 'claude', ''), value)}
                onChange={(v) => set(movePick, { ...read(movePick), [t.terminalId]: String(v) })}
              />
              <Button
                size="sm"
                icon="next"
                tooltip="Stops this tab's Claude, even mid-turn, and resumes the conversation in a new tab on the picked account"
                disabled={value === now || read(moving) !== null}
                onPress={() => void moveTab(t, value)}
              >
                Move
              </Button>
            </Row>
          </Stack>
        )
      })}
    </Stack>
  )
}

async function setTrust(on: boolean): Promise<void> {
  try {
    await plugin.request('accounts.setTrust', { on })
    set(saveError, null)
  } catch (e) {
    set(saveError, e instanceof Error ? e.message : String(e))
  }
  await refresh()
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(on('workspace.changed', () => void refresh()))
  void refresh()
}

const repoName = (repo: string) => repo.split('/').filter(Boolean).pop() ?? repo
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const labelOf = (s: State, p: Provider, id: string | undefined) =>
  s.accounts[p].find((a) => a.id === (id ?? ''))?.label ?? 'missing account'

/** Default first (as NONE), then Orca's accounts; signed-out ones are shown but not pickable. */
function accountOptions(s: State, p: Provider, none: string, value: string) {
  const options = s.accounts[p].map((a) => ({
    value: a.id || NONE,
    label: a.id ? a.label : none,
    disabled: !a.signedIn
  }))
  // An assignment to a deleted account still shows, so it can be changed.
  return options.some((o) => o.value === value)
    ? options
    : [...options, { value, label: 'missing account', disabled: true }]
}

function RepoPicker(props: { p: Provider; repo: string; s: State; label: string }) {
  const { p, repo, s, label } = props
  const value = s.assignments[p][REPO + repo] ?? NONE
  return (
    <Select
      label={label}
      value={value}
      options={accountOptions(s, p, labelOf(s, p, ''), value)}
      onChange={(v) => void assign(p, { repo }, String(v))}
    />
  )
}

/** The account a workspace's new agents get, and where that comes from. */
function effective(s: State, p: Provider, ws: Workspace) {
  const own = s.assignments[p][ws.path]
  const repo = s.assignments[p][REPO + ws.repo]
  if (own) return { label: labelOf(s, p, own), badge: 'Workspace', source: 'Picked for this workspace only' }
  if (repo) return { label: labelOf(s, p, repo), badge: 'Repo', source: `Picked for all of ${repoName(ws.repo)}` }
  return { label: labelOf(s, p, ''), badge: 'Default', source: 'Nothing picked: Orca decides' }
}

function ProviderSection(props: { p: Provider; ws: Workspace; s: State; count: number }) {
  const { p, ws, s, count } = props
  const now = effective(s, p, ws)
  const own = s.assignments[p][ws.path] ?? NONE
  const canOverride = count > 1 || ws.path !== ws.repo
  const onlyDefault = s.accounts[p].length === 1
  const assigned = s.assignments[p][ws.path] ?? s.assignments[p][REPO + ws.repo] ?? NONE
  const pickValue = read(tabPick)[`${p}:${ws.id}`] ?? assigned
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>{PROVIDER_NAME[p]}</Heading>
        <Badge tone={now.badge === 'Default' ? 'neutral' : 'accent'}>{now.badge}</Badge>
      </Row>
      <Stack gap="none">
        <Text size="sm" weight="medium" truncate>
          {now.label}
        </Text>
        <Text muted size="xs">
          {now.source}
        </Text>
      </Stack>
      {onlyDefault ? (
        <Text muted size="xs">
          {`Add a second ${PROVIDER_NAME[p]} account in Orca's settings to pick one here.`}
        </Text>
      ) : (
        <>
          <RepoPicker p={p} repo={ws.repo} s={s} label={`Account for the whole repo (${plural(count, 'workspace')})`} />
          {p === 'claude' ? <ForceRepo repo={ws.repo} s={s} /> : null}
          {canOverride ? (
            <Collapsible title="Only for this workspace" defaultOpen={own !== NONE}>
              <Select
                label={`${PROVIDER_NAME[p]} account for this workspace only`}
                labelHidden
                value={own}
                options={accountOptions(s, p, 'Same as repo', own)}
                onChange={(v) => void assign(p, { path: ws.path }, String(v))}
              />
            </Collapsible>
          ) : null}
          <Row gap="sm" align="end">
            <Select
              label="Open one new tab on"
              value={pickValue}
              options={accountOptions(s, p, labelOf(s, p, ''), pickValue)}
              onChange={(v) => set(tabPick, { ...read(tabPick), [`${p}:${ws.id}`]: String(v) })}
            />
            <Button icon="add" onPress={() => void newTab(p, ws, pickValue)}>
              Open
            </Button>
          </Row>
          {p === 'codex' ? (
            <Text muted size="xs">
              Experimental: for a Codex account picked here, Orca skips its folder trust and status
              setup.
            </Text>
          ) : null}
        </>
      )}
    </Stack>
  )
}

function FocusedWorkspace(props: { ws: Workspace; s: State; ambiguous: boolean; count: number }) {
  const { ws, s, ambiguous, count } = props
  return (
    <Stack gap="md">
      <Stack gap="none">
        <Text weight="semibold" truncate>
          {ambiguous ? `${ws.name} in ${repoName(ws.repo)}` : ws.name}
        </Text>
        <Row gap="sm" align="center">
          <Badge tone={s.host.remote ? 'accent' : 'neutral'}>{s.host.name}</Badge>
          <Text muted size="xs" truncate>
            {ws.branch && ws.branch !== ws.name ? `${repoName(ws.repo)} · ${ws.branch}` : repoName(ws.repo)}
          </Text>
        </Row>
        <Text muted size="xs">
          New agents started from Orca in this workspace run on the account picked here.
        </Text>
      </Stack>
      {ws.remote ? (
        <Text muted size="sm">
          This workspace is on another host. Accounts can only be picked for workspaces on this machine.
        </Text>
      ) : (
        PROVIDERS.map((p) => (
          <Stack key={p} gap="md">
            <Separator />
            <ProviderSection p={p} ws={ws} s={s} count={count} />
          </Stack>
        ))
      )}
    </Stack>
  )
}

function InUseRow(props: { p: Provider; title: string; detail: string; target: Target }) {
  const { p, title, detail, target } = props
  return (
    <Row gap="sm" align="center" justify="between">
      <Stack gap="none">
        <Text size="sm" weight="medium" truncate>
          {title}
        </Text>
        <Text muted size="xs" truncate>
          {detail}
        </Text>
      </Stack>
      <IconButton
        icon="close"
        label={`Back to default: ${PROVIDER_NAME[p]} in ${title}`}
        variant="ghost"
        size="sm"
        onPress={() => void assign(p, target, NONE)}
      />
    </Row>
  )
}

export default function Panel() {
  const s = read(state)
  const err = read(error)
  if (err) return <Callout tone="danger" title="Could not load accounts">{err}</Callout>
  if (!s) return <Text muted>Loading accounts…</Text>
  if (!s.supported) {
    return (
      <Callout tone="warning" title="macOS and Linux only for now">
        Agent accounts reads the account folders Orca keeps on macOS and Linux. It does nothing on this system.
      </Callout>
    )
  }

  const byRepo = new Map<string, Workspace[]>()
  for (const w of s.workspaces) byRepo.set(w.repo, [...(byRepo.get(w.repo) ?? []), w])
  const count = (repo: string) => byRepo.get(repo)?.length ?? 1
  const focused = s.workspaces.filter((w) => s.currentIds.includes(w.id))

  const rows = PROVIDERS.flatMap((p) => [
    ...[...byRepo.keys()]
      .filter((r) => s.assignments[p][REPO + r])
      .map((r) => ({
        p,
        key: `${p}:${REPO}${r}`,
        title: repoName(r),
        detail: `${PROVIDER_NAME[p]} · repo · ${plural(count(r), 'workspace')} · ${labelOf(s, p, s.assignments[p][REPO + r])}`,
        target: { repo: r } as Target
      })),
    ...s.workspaces
      .filter((w) => s.assignments[p][w.path])
      .map((w) => ({
        p,
        key: `${p}:${w.id}`,
        title: w.name,
        detail: `${PROVIDER_NAME[p]} · workspace in ${repoName(w.repo)} · ${labelOf(s, p, s.assignments[p][w.path])}`,
        target: { path: w.path } as Target
      }))
  ])

  const q = read(filter).trim().toLowerCase()
  const matches = q
    ? [...byRepo.entries()]
        .filter(
          ([r, ws]) =>
            !ws.some((w) => w.remote) &&
            (repoName(r).toLowerCase().includes(q) ||
              ws.some((w) => w.name.toLowerCase().includes(q) || (w.branch ?? '').toLowerCase().includes(q)))
        )
        .map(([r]) => r)
    : []
  const pickable = PROVIDERS.filter((p) => s.accounts[p].length > 1)

  return (
    <Stack gap="md">
      {read(tabNote) ? <Callout tone="success">{read(tabNote)}</Callout> : null}
      {read(saveError) ? (
        <Callout tone="danger" title="Could not save">{read(saveError)}</Callout>
      ) : null}
      {focused.length > 1 ? (
        <Callout tone="warning">
          {`${focused.length} workspaces are named ${focused[0].name}, and Orca does not say which one is focused. Pick in the right repo below.`}
        </Callout>
      ) : null}
      {focused.map((ws) => (
        <FocusedWorkspace key={ws.id} ws={ws} s={s} ambiguous={focused.length > 1} count={count(ws.repo)} />
      ))}
      <RunningTabs s={s} />
      {focused.length === 0 ? (
        <Callout tone="neutral">Focus a workspace to pick its accounts.</Callout>
      ) : null}

      <Separator />
      <Heading level={3}>All assignments</Heading>
      <Stack gap="sm">
        {rows.map((r) => (
          <InUseRow key={r.key} p={r.p} title={r.title} detail={r.detail} target={r.target} />
        ))}
        {PROVIDERS.map((p) => (
          <Text key={p} muted size="xs">
            {`${PROVIDER_NAME[p]}: ${rows.some((r) => r.p === p) ? 'everything else' : 'everything'} → ${labelOf(s, p, '')}`}
          </Text>
        ))}
      </Stack>

      {pickable.length ? (
        <Collapsible title="Assign another repo">
          <Stack gap="sm">
            <Input
              label="Find a repo"
              labelHidden
              type="search"
              placeholder={`Find one of ${byRepo.size} repos`}
              value={read(filter)}
              onChange={(v) => set(filter, v)}
            />
            {matches.slice(0, MAX_RESULTS).map((r) => (
              <Stack key={r} gap="xs">
                <Text size="sm" weight="medium">{`${repoName(r)} (${plural(count(r), 'workspace')})`}</Text>
                {pickable.map((p) => (
                  <RepoPicker key={p} p={p} repo={r} s={s} label={PROVIDER_NAME[p]} />
                ))}
              </Stack>
            ))}
            {matches.length > MAX_RESULTS ? (
              <Text muted size="xs">
                {matches.length - MAX_RESULTS} more; type more of the name.
              </Text>
            ) : null}
          </Stack>
        </Collapsible>
      ) : null}

      <Collapsible title="How it works">
        <Stack gap="sm">
          <Text muted size="xs">
            A new agent started from Orca uses the account picked for its workspace, else for its
            repo, else Orca's own setting.
          </Text>
          <Text muted size="xs">
            A running session keeps its account. Move stops a Claude tab and resumes its conversation
            in a new tab on another account. Force does that for every Claude tab of the repo that is
            on another account than the repo's.
          </Text>
          <Text muted size="xs">
            Chats, resumed or restored tabs, `orca terminal create --command`, and agents typed into a
            plain shell use Orca's own setting.
          </Text>
        </Stack>
      </Collapsible>
      <Collapsible title="Settings">
        <Stack gap="sm">
          <Switch
            label="Trust workspaces for picked Claude accounts"
            checked={s.trust}
            onChange={(on) => void setTrust(on)}
          />
          <Text muted size="xs">
            With an account selected in Orca's Claude switcher, Orca trusts new folders in that account
            only. This writes the trust into the picked account too, even for repos set to "let agents
            ask" in Orca. Turn it off if you rely on that.
          </Text>
        </Stack>
      </Collapsible>
    </Stack>
  )
}
