import type { ApiRun, WorkflowGraph } from '@open-mercato/cezar-api-client'

import { buildTaskTree, type TaskTreeNode } from './task-tree'

/**
 * Dispatched child tasks, grouped under the graph node that dispatched them (fork feature: child
 * tasks in the task graph). Pure: the graph view only lays out and paints what this returns.
 *
 * Anchor rule, first match wins: the child's recorded `dispatch.parentStepId`, else the parent
 * step that was running when the child was created. A step that is not a graph node (a Continue's
 * `continue-N`) maps to the nearest earlier step that is, else the last agent/check node.
 */

export type ChildRun = Pick<ApiRun, 'id' | 'createdAt' | 'dispatch'>
type ParentRun = Pick<ApiRun, 'id' | 'steps' | 'graphState'>

export function childTasksByNode<T extends ChildRun>(
  parent: ParentRun,
  runs: readonly T[],
  graph: Pick<WorkflowGraph, 'nodes'>,
): Map<string, TaskTreeNode<T>[]> {
  const out = new Map<string, TaskTreeNode<T>[]>()
  const nodeIds = graph.nodes.filter((n) => n.type === 'agent' || n.type === 'check').map((n) => n.id)
  if (nodeIds.length === 0) return out
  // Children a graph node started itself (fork agents, subtasks) are already drawn as that node.
  const drawn = new Set(Object.values(parent.graphState?.outputs ?? {}).map((o) => o.runId))
  const children = buildTaskTree(runs.filter((r) => r.id !== parent.id))
    .filter((t) => t.run.dispatch?.parentRunId === parent.id && !drawn.has(t.run.id))
  for (const child of children) {
    const node = anchorNode(parent.steps, nodeIds, child.run)
    out.set(node, [...(out.get(node) ?? []), child])
  }
  return out
}

function anchorNode(steps: ParentRun['steps'], nodeIds: readonly string[], child: ChildRun): string {
  const stepId = child.dispatch?.parentStepId ?? stepRunningAt(steps, child.createdAt)
  if (stepId && nodeIds.includes(stepId)) return stepId
  const at = stepId ? steps.findIndex((s) => s.id === stepId) : steps.length
  for (let i = (at < 0 ? steps.length : at) - 1; i >= 0; i--) {
    const id = steps[i]?.id
    if (id && nodeIds.includes(id)) return id
  }
  return nodeIds[nodeIds.length - 1] as string
}

export const CHILD_CARD_WIDTH = 220
const SLOT = 240
const ROW = 140

export interface PlacedChild<T> {
  run: T
  /** The graph node or child task this one hangs from. */
  parentId: string
  position: { x: number; y: number }
}

/**
 * A tidy tree under each anchor: siblings side by side, centred under what dispatched them, one
 * row per generation. `anchorAt` is the anchor's top-left and width.
 * ponytail: subtrees of neighbouring workflow nodes may overlap when wide; space them if that bites.
 */
export function layoutChildTasks<T extends ChildRun>(
  byNode: Map<string, TaskTreeNode<T>[]>,
  anchorAt: (nodeId: string) => { x: number; y: number; width: number } | undefined,
): PlacedChild<T>[] {
  const placed: PlacedChild<T>[] = []
  const width = (t: TaskTreeNode<T>): number => Math.max(1, t.children.reduce((sum, c) => sum + width(c), 0))
  const place = (t: TaskTreeNode<T>, parentId: string, left: number, top: number) => {
    placed.push({ run: t.run, parentId, position: { x: left + ((width(t) - 1) * SLOT) / 2, y: top } })
    let x = left
    for (const c of t.children) {
      place(c, t.run.id, x, top + ROW)
      x += width(c) * SLOT
    }
  }
  for (const [nodeId, roots] of byNode) {
    const at = anchorAt(nodeId)
    if (!at) continue
    const total = roots.reduce((sum, r) => sum + width(r), 0)
    let x = at.x + at.width / 2 - CHILD_CARD_WIDTH / 2 - ((total - 1) * SLOT) / 2
    for (const r of roots) {
      place(r, nodeId, x, at.y + ROW)
      x += width(r) * SLOT
    }
  }
  return placed
}

/** The latest step that had started by `at` (ISO strings compare lexically). */
function stepRunningAt(steps: ParentRun['steps'], at: string): string | undefined {
  let found: string | undefined
  for (const s of steps) if (s.startedAt && s.startedAt <= at) found = s.id
  return found
}
