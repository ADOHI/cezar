import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'

import { TaskGraphOverviewRoute } from './task-graph-overview'

beforeEach(() => {
  // React Flow waits for measured nodes and handles before drawing an edge.
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(220)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(64)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
  vi.stubGlobal('ResizeObserver', class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      const contentRect = target.getBoundingClientRect()
      queueMicrotask(() => this.callback([{ target, contentRect } as ResizeObserverEntry], this))
    }
    unobserve() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function run(id: string, extra: Partial<ApiRun> = {}): ApiRun {
  return {
    id,
    title: id,
    task: id,
    workflow: 'quick-task',
    status: 'done',
    createdAt: '2026-12-01T10:00:00Z',
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...extra,
  }
}

function renderGraph(runs: ApiRun[]) {
  const client = createQueryClient()
  client.setQueryDefaults(queryKeys.runs.list(), { staleTime: Infinity })
  client.setQueryData(queryKeys.runs.list(), runs)
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/p/shop/task-graph']}>
        <TaskGraphOverviewRoute />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('Task graph overview', () => {
  it('shows the parent and child with their statuses, scoped links and dispatch edge', async () => {
    const { container } = renderGraph([
      run('child', { title: 'Verify the checkout', dispatch: { rootRunId: 'parent', parentRunId: 'parent' } }),
      run('parent', { title: 'Ship the checkout', status: 'running' }),
    ])

    expect((await screen.findByRole('link', { name: /Ship the checkout.+running/ })).getAttribute('href')).toBe('/p/shop/tasks/parent')
    expect((await screen.findByRole('link', { name: /Verify the checkout.+done/ })).getAttribute('href')).toBe('/p/shop/tasks/child')
    expect(screen.getByRole('link', { name: 'List' }).getAttribute('href')).toBe('/p/shop/tasks')
    await waitFor(() => {
      const edges = container.querySelectorAll('.react-flow__edge')
      expect(edges).toHaveLength(1)
      expect(edges[0]?.getAttribute('aria-label')).toBe('Edge from parent to child')
    })
  })

  it('places each generation on the next row and indents by depth on a phone', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 767px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    renderGraph([
      run('grandchild', { dispatch: { rootRunId: 'parent', parentRunId: 'child' } }),
      run('child', { dispatch: { rootRunId: 'parent', parentRunId: 'parent' } }),
      run('parent'),
    ])

    // jsdom does not lay out the graph. React Flow places each rendered card with a transform.
    async function positionOf(id: string) {
      const node = await screen.findByTestId(`rf__node-${id}`)
      const match = /^translate\((-?\d+)px,\s*(-?\d+)px\)$/.exec(node.style.transform)
      expect(match, `${id} node position`).not.toBeNull()
      return { x: Number(match?.[1]), y: Number(match?.[2]) }
    }

    const [parent, child, grandchild] = await Promise.all([
      positionOf('parent'),
      positionOf('child'),
      positionOf('grandchild'),
    ])
    const rowHeight = child.y - parent.y
    const indent = child.x - parent.x
    expect(rowHeight).toBeGreaterThan(0)
    expect(grandchild.y - child.y).toBe(rowHeight)
    expect(indent).toBeGreaterThan(0)
    expect(grandchild.x - child.x).toBe(indent)
  })

  it('hides archived tasks by default and includes them when selected', async () => {
    renderGraph([
      run('archived', { title: 'Previous release', archived: true }),
      run('active', { title: 'Current release' }),
    ])

    await screen.findByRole('link', { name: /Current release/ })
    expect(screen.queryByRole('link', { name: /Previous release/ })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Include archived' }))
    expect(await screen.findByRole('link', { name: /Previous release/ })).toBeTruthy()
  })
})
