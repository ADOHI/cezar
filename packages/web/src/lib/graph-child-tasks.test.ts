import { describe, expect, it } from 'vitest'

import { childTasksByNode, layoutChildTasks, layoutTaskForest, type ChildRun } from './graph-child-tasks'

const graph = {
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'plan', type: 'agent' },
    { id: 'build', type: 'agent' },
    { id: 'end', type: 'end' },
  ],
} as never

const step = (id: string, startedAt: string) => ({ id, startedAt }) as never
const parent = {
  id: 'P',
  steps: [step('plan', '2026-12-01T10:00:00Z'), step('build', '2026-12-01T11:00:00Z'), step('continue-1', '2026-12-01T12:00:00Z')],
}
const child = (id: string, createdAt: string, dispatch: ChildRun['dispatch']): ChildRun => ({ id, createdAt, dispatch })
const ids = (m: Map<string, { run: ChildRun }[]>) => Object.fromEntries([...m].map(([k, v]) => [k, v.map((t) => t.run.id)]))

describe('childTasksByNode', () => {
  it('uses the recorded parentStepId first', () => {
    const runs = [child('a', '2026-12-01T11:30:00Z', { rootRunId: 'P', parentRunId: 'P', parentStepId: 'plan' })]
    expect(ids(childTasksByNode(parent, runs, graph))).toEqual({ plan: ['a'] })
  })

  it('falls back to the step running when the child was created', () => {
    const runs = [
      child('a', '2026-12-01T10:30:00Z', { rootRunId: 'P', parentRunId: 'P' }),
      child('b', '2026-12-01T11:30:00Z', { rootRunId: 'P', parentRunId: 'P' }),
    ]
    expect(ids(childTasksByNode(parent, runs, graph))).toEqual({ plan: ['a'], build: ['b'] })
  })

  it('maps a Continue step to the nearest earlier graph node', () => {
    const runs = [
      child('a', '2026-12-01T12:30:00Z', { rootRunId: 'P', parentRunId: 'P' }),
      child('b', '2026-12-01T09:00:00Z', { rootRunId: 'P', parentRunId: 'P', parentStepId: 'continue-1' }),
    ]
    expect(ids(childTasksByNode(parent, runs, graph))).toEqual({ build: ['a', 'b'] })
  })

  it('nests grandchildren, skips unrelated runs and children a graph node already draws', () => {
    const runs = [
      child('a', '2026-12-01T10:30:00Z', { rootRunId: 'P', parentRunId: 'P' }),
      child('a1', '2026-12-01T10:40:00Z', { rootRunId: 'P', parentRunId: 'a' }),
      child('x', '2026-12-01T10:30:00Z', undefined),
      child('fork', '2026-12-01T10:30:00Z', { rootRunId: 'P', parentRunId: 'P' }),
    ]
    const withOutputs = { ...parent, graphState: { loops: {}, taken: [], outputs: { build: { runId: 'fork' } } } }
    const byNode = childTasksByNode(withOutputs, runs, graph)
    expect(ids(byNode)).toEqual({ plan: ['a'] })
    expect(byNode.get('plan')?.[0]?.children.map((c) => c.run.id)).toEqual(['a1'])
  })

  it('returns nothing for a graph with no agent or check node', () => {
    const runs = [child('a', '2026-12-01T10:30:00Z', { rootRunId: 'P', parentRunId: 'P' })]
    expect(childTasksByNode(parent, runs, { nodes: [] } as never).size).toBe(0)
  })
})

describe('layoutChildTasks', () => {
  it('centres siblings under the anchor and drops grandchildren a row lower', () => {
    const runs = [
      child('a', '2026-12-01T10:30:00Z', { rootRunId: 'P', parentRunId: 'P' }),
      child('b', '2026-12-01T10:31:00Z', { rootRunId: 'P', parentRunId: 'P' }),
      child('a1', '2026-12-01T10:40:00Z', { rootRunId: 'P', parentRunId: 'a' }),
    ]
    const placed = layoutChildTasks(childTasksByNode(parent, runs, graph), () => ({ x: 0, y: 0, width: 220 }))
    const at = Object.fromEntries(placed.map((p) => [p.run.id, { ...p.position, from: p.parentId }]))
    expect(at.a?.from).toBe('plan')
    expect(at.a1?.from).toBe('a')
    expect(at.a1!.y).toBeGreaterThan(at.a!.y)
    expect(at.a1!.x).toBe(at.a!.x)
    // Two siblings straddle the anchor's centre line.
    expect((at.a!.x + at.b!.x) / 2).toBe(0)
  })
})

describe('layoutTaskForest', () => {
  const root = { id: 'root' }
  const first = { id: 'first', dispatch: { parentRunId: 'root' } }
  const second = { id: 'second', dispatch: { parentRunId: 'root' } }
  const independent = { id: 'independent' }

  it('wraps singletons from left to right in caller order', () => {
    const placed = layoutTaskForest([root, independent, { id: 'third' }], 2)
    expect(placed.map(({ run, parentId, position: { x, y } }) => [run.id, parentId, x, y])).toEqual([
      ['root', undefined, 0, 0],
      ['independent', undefined, 240, 0],
      ['third', undefined, 0, 180],
    ])
  })

  it('centres the parent over its children and wraps below the deepest generation', () => {
    const grandchild = { id: 'grandchild', dispatch: { parentRunId: 'first' } }
    const placed = layoutTaskForest([root, first, second, grandchild, independent], 2)
    expect(placed.map(({ run, parentId, position: { x, y } }) => [run.id, parentId, x, y])).toEqual([
      ['root', undefined, 120, 0],
      ['first', 'root', 0, 140],
      ['grandchild', 'first', 0, 280],
      ['second', 'root', 240, 140],
      ['independent', undefined, 0, 460],
    ])
  })

  it('stacks and indents each generation in one column', () => {
    const grandchild = { id: 'grandchild', dispatch: { parentRunId: 'first' } }
    const greatGrandchild = { id: 'great-grandchild', dispatch: { parentRunId: 'grandchild' } }
    const placed = layoutTaskForest([first, root, second, grandchild, greatGrandchild, independent], 1)
    expect(placed.map(({ run, parentId, position: { y } }) => [run.id, parentId, y])).toEqual([
      ['root', undefined, 0],
      ['first', 'root', 140],
      ['grandchild', 'first', 280],
      ['great-grandchild', 'grandchild', 420],
      ['second', 'root', 560],
      ['independent', undefined, 700],
    ])
    const x = Object.fromEntries(placed.map(({ run, position }) => [run.id, position.x]))
    expect(x.root).toBe(0)
    expect(x.first).toBeGreaterThan(x.root!)
    expect(x.grandchild).toBeGreaterThan(x.first!)
    expect(x['great-grandchild']).toBeGreaterThan(x.grandchild!)
    expect(x.second).toBe(x.first)
    expect(x.independent).toBe(x.root)
  })

  it('places tasks with absent or cyclic parents as roots', () => {
    const placed = layoutTaskForest([
      { id: 'orphan', dispatch: { parentRunId: 'absent' } },
      { id: 'a', dispatch: { parentRunId: 'b' } },
      { id: 'b', dispatch: { parentRunId: 'a' } },
    ], 2)
    expect(placed.map(({ run, parentId }) => [run.id, parentId])).toEqual([
      ['orphan', undefined],
      ['a', undefined],
      ['b', undefined],
    ])
  })
})
