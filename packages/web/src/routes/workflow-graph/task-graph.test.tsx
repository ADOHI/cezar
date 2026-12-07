import { QueryClientProvider } from '@tanstack/react-query'
import { ReactFlowProvider } from '@xyflow/react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import type { ApiRun, StepState, WorkflowDef } from '@open-mercato/cezar-api-client'

import { TaskGraphView } from './task-graph'

/**
 * The Graph tab on a run that closed without failing: the node of the step that closed it reads
 * a quiet neutral "idle" (#2024) or a still "needs you" (#2025), like the run header and the step
 * rail. Supply jsdom with node sizes so React Flow can render edges as well as nodes.
 */

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(220)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(64)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        const contentRect = target.getBoundingClientRect()
        queueMicrotask(() => this.callback([{ target, contentRect } as ResizeObserverEntry], this))
      }
      unobserve() {}
      disconnect() {}
    },
  )
  // A child's record comes from the cache; nothing here should reach the network.
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const AT = '2026-11-09T10:00:00.000Z'
const LATER = '2026-11-09T10:05:00.000Z'

const DEF: WorkflowDef = {
  name: 'verify',
  source: 'file',
  steps: [
    { id: 'implement', name: 'Implement', prompt: '{{task}}' },
    { id: 'tests', name: 'Tests', command: 'npm test', onFail: { retry: 'implement', max: 2 } },
    { id: 'fix', name: 'Fix failures', prompt: 'fix' },
  ],
}

const step = (id: string, extra: Partial<StepState> = {}): StepState => ({
  id,
  name: id,
  kind: 'agent',
  status: 'done',
  iterations: 1,
  tokensUsed: 0,
  ...extra,
})

const run = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'verify',
  workflow: 'verify',
  task: 'do it',
  status: 'failed',
  createdAt: AT,
  tokensUsed: 0,
  archived: false,
  workflowDef: DEF,
  steps: [
    step('implement'),
    step('tests', { kind: 'check', status: 'failed', finishedAt: AT }),
    step('fix', { status: 'failed', finishedAt: LATER }),
  ],
  ...extra,
})

function renderGraph(record: ApiRun, cached: ApiRun[] = []) {
  const client = createQueryClient()
  for (const r of cached) client.setQueryData(queryKeys.runs.detail(r.id), r)
  client.setQueryDefaults(queryKeys.runs.list(), { staleTime: Infinity })
  client.setQueryData(queryKeys.runs.list(), cached)
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ReactFlowProvider>
          <TaskGraphView run={record} embedded />
        </ReactFlowProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"] [data-node-status]`)
const statusDot = (id: string) => nodeEl(id)?.querySelector('[aria-label]')?.getAttribute('aria-label')

describe('the Graph tab on an idle-closed run (#2024)', () => {
  it('draws the closing step a quiet neutral "idle", no ring', () => {
    renderGraph(run({ idleClosedAt: LATER }))
    const node = nodeEl('fix')
    expect(node?.getAttribute('data-node-status')).toBe('idle')
    expect(node?.querySelector('.bg-soft-foreground')).not.toBeNull()
    expect(node?.querySelector('.ring-conflict, .ring-danger, .bg-danger, .bg-conflict')).toBeNull()
    expect(statusDot('fix')).toBe('idle')
  })

  it('recolours only the step that idle-closed the run', () => {
    renderGraph(run({ idleClosedAt: LATER }))
    expect(nodeEl('tests')?.getAttribute('data-node-status')).toBe('failed')
    expect(statusDot('tests')).toBe('failed')
  })

  it('the details panel reads "idle"', () => {
    renderGraph(run({ idleClosedAt: LATER }))
    fireEvent.click(document.querySelector('.react-flow__node[data-id="fix"]')!)
    const panel = screen.getByLabelText('Node details')
    expect(panel.textContent).toContain('idle')
    expect(panel.textContent).not.toContain('closed · idle')
    expect(panel.textContent).not.toContain('failed')
  })

  it('a failed run without idleClosedAt stays red "failed"', () => {
    renderGraph(run())
    const node = nodeEl('fix')
    expect(node?.getAttribute('data-node-status')).toBe('failed')
    expect(node?.querySelector('.ring-danger')).not.toBeNull()
    expect(statusDot('fix')).toBe('failed')
  })


  it("a multi-step child card shows the child's idle-closing step as a neutral dot", () => {
    const child = run({
      id: 'child-1',
      idleClosedAt: LATER,
      steps: [step('a', { name: 'Plan' }), step('b', { name: 'Build', status: 'failed', finishedAt: LATER })],
    })
    const parent = run({
      steps: [step('implement', { status: 'running' }), step('tests', { status: 'pending' }), step('fix', { status: 'pending' })],
      graphState: { loops: {}, taken: [], outputs: { implement: { runId: 'child-1' } } },
    })
    renderGraph(parent, [child])
    const inner = document.querySelector('.react-flow__node[data-id="implement"] [aria-label="steps inside"]')
    const dots = inner ? [...inner.querySelectorAll('[data-slot="inner-step"]')] : []
    expect(dots.map((d) => d.getAttribute('aria-label'))).toEqual(['Plan — done', 'Build — idle'])
    expect(dots[1]?.querySelector('.bg-soft-foreground')).not.toBeNull()
  })
})

describe('the Graph tab on a run closed on an unanswered question (#2025)', () => {
  it('draws the closing step as a still "needs you" node, even when the idle timer closed it', () => {
    renderGraph(run({ idleClosedAt: LATER, awaitingAnswerSince: LATER }))
    const node = nodeEl('fix')
    expect(node?.getAttribute('data-node-status')).toBe('answer')
    expect(node?.querySelector('.ring-info')).not.toBeNull()
    expect(node?.querySelector('.bg-info')).not.toBeNull()
    expect(node?.querySelector('.ring-danger, .bg-danger, .ring-conflict, .bg-conflict')).toBeNull()
    // Still, unlike a live `waiting` node: no session is left.
    expect(node?.querySelector('.motion-safe\\:animate-pulse')).toBeNull()
    expect(statusDot('fix')).toBe('needs you')
  })

  it('recolours only the closing step, and the details panel reads "needs you"', () => {
    renderGraph(run({ awaitingAnswerSince: LATER }))
    expect(nodeEl('tests')?.getAttribute('data-node-status')).toBe('failed')
    fireEvent.click(document.querySelector('.react-flow__node[data-id="fix"]')!)
    const panel = screen.getByLabelText('Node details')
    expect(panel.textContent).toContain('needs you')
    expect(panel.textContent).not.toContain('failed')
  })

  it("a multi-step child card shows the child's closing step as a still blue dot", () => {
    const child = run({
      id: 'child-1',
      awaitingAnswerSince: LATER,
      steps: [step('a', { name: 'Plan' }), step('b', { name: 'Ask', status: 'failed', finishedAt: LATER })],
    })
    const parent = run({
      steps: [step('implement', { status: 'running' }), step('tests', { status: 'pending' }), step('fix', { status: 'pending' })],
      graphState: { loops: {}, taken: [], outputs: { implement: { runId: 'child-1' } } },
    })
    renderGraph(parent, [child])
    const inner = document.querySelector('.react-flow__node[data-id="implement"] [aria-label="steps inside"]')
    const dots = inner ? [...inner.querySelectorAll('[data-slot="inner-step"]')] : []
    expect(dots.map((d) => d.getAttribute('aria-label'))).toEqual(['Plan — done', 'Ask — needs you'])
    const dot = dots[1]?.querySelector('.bg-info')
    expect(dot).not.toBeNull()
    expect(dot?.getAttribute('class')).not.toContain('animate-pulse')
  })
})

describe('truncated node text keeps its native title reveal', () => {
  it('a square tile carries its full name and detail, and each inner step its name and state', () => {
    const child = run({
      id: 'child-1',
      steps: [step('a', { name: 'Plan the whole migration' }), step('b', { name: 'Build', status: 'failed', finishedAt: LATER })],
    })
    const parent = run({
      steps: [step('implement', { status: 'running' }), step('tests', { status: 'pending' }), step('fix', { status: 'pending' })],
      graphState: { loops: {}, taken: [], outputs: { implement: { runId: 'child-1' } } },
    })
    renderGraph(parent, [child])
    // A check is a square tile (agents are wide and print both lines in full).
    expect(nodeEl('tests')?.getAttribute('title')).toMatch(/^Tests — /)
    expect(nodeEl('fix')?.getAttribute('title')).toBeNull()
    const inner = document.querySelector('.react-flow__node[data-id="implement"] [aria-label="steps inside"]')
    const steps = inner ? [...inner.querySelectorAll('[data-slot="inner-step"]')] : []
    expect(steps.map((s) => s.getAttribute('title'))).toEqual(['Plan the whole migration — done', 'Build — failed'])
  })
})

describe('the Graph view of a one-step run', () => {
  it('draws its start → step → end graph', async () => {
    const { container } = renderGraph(run({
      workflowDef: { name: 'quick-task', source: 'built-in', steps: [{ id: 'do', prompt: '{{task}}' }] },
      steps: [step('do')],
    }))
    expect([...container.querySelectorAll('.react-flow__node')].map((node) => node.getAttribute('data-id')))
      .toEqual(['start', 'do', 'end'])
    await waitFor(() => expect(edgeLabels(container)).toEqual(['Edge from do to end', 'Edge from start to do']))
  })
})

function edgeLabels(container: HTMLElement) {
  return [...container.querySelectorAll('.react-flow__edge')].map((edge) => edge.getAttribute('aria-label')).sort()
}

it('renders an agent-dispatched child and grandchild with their connecting edges', async () => {
  const { container } = renderGraph(run(), [
    run({ id: 'child-1', title: 'Investigate the failure', dispatch: {
      rootRunId: 'r1', parentRunId: 'r1', parentStepId: 'implement',
    } }),
    run({ id: 'child-2', title: 'Check the logs', dispatch: { rootRunId: 'r1', parentRunId: 'child-1' } }),
  ])
  expect((await screen.findByRole('link', { name: /Investigate the failure/ })).getAttribute('href')).toBe('/tasks/child-1')
  expect((await screen.findByRole('link', { name: /Check the logs/ })).getAttribute('href')).toBe('/tasks/child-2')
  await waitFor(() => expect(edgeLabels(container)).toEqual(expect.arrayContaining([
    'Edge from child-hub:implement to child:child-1',
    'Edge from child:child-1 to child:child-2',
  ])))
})

it('centers a dispatched grandchild hub under its represented workflow node', async () => {
  const parent = run({
    workflowDef: {
      ...DEF,
      graph: {
        nodes: [
          { id: 'start', type: 'start' },
          { id: 'nested', type: 'workflow', name: 'Nested workflow', workflow: 'verify' },
          { id: 'end', type: 'end', status: 'success' },
        ],
        edges: [{ from: 'start', to: 'nested' }, { from: 'nested.done', to: 'end' }],
      },
    },
    steps: [step('nested')],
    graphState: { loops: {}, taken: [], outputs: { nested: { runId: 'child-1' } } },
  })
  const { container } = renderGraph(parent, [
    run({ id: 'child-1', dispatch: { rootRunId: 'r1', parentRunId: 'r1', parentStepId: 'nested' } }),
    run({ id: 'child-2', dispatch: { rootRunId: 'r1', parentRunId: 'child-1' } }),
  ])

  await waitFor(() => expect(edgeLabels(container)).toContain('Edge from child-hub:nested to child:child-2'))
  expect(screen.getByRole('link', { name: 'Open the subtask for Nested workflow' }).getAttribute('href'))
    .toBe('/tasks/child-1/graph')

  const workflow = container.querySelector<HTMLElement>('.react-flow__node[data-id="nested"]')!
  const hub = container.querySelector<HTMLElement>('.react-flow__node[data-id="child-hub:nested"]')!
  const card = workflow.querySelector<HTMLElement>('[data-node-type="workflow"] > div')!
  // jsdom has no layout. Read the rendered positions and card width from their inline styles.
  const x = (node: HTMLElement) => Number.parseFloat(node.style.transform.replace('translate(', ''))
  const hubCenterOffset = x(hub) - x(workflow) + 4 // Half the width of the 8px hub dot.
  expect(hubCenterOffset).toBe(Number.parseFloat(card.style.width) / 2)
})
