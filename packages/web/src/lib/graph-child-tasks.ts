import type { ApiRun, WorkflowGraph } from '@open-mercato/cezar-api-client'

import { buildTaskTree, flattenTaskTree, type TaskTreeInput, type TaskTreeNode } from './task-tree'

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
const BAND_GAP = 40
const DEPTH_INDENT = 28

interface PlacedTask<T, ParentId> {
  run: T
  parentId: ParentId
  position: { x: number; y: number }
}

export type PlacedChild<T> = PlacedTask<T, string>

interface MeasuredTree<T> {
  run: T
  children: MeasuredTree<T>[]
  width: number
  height: number
}

function measureTree<T extends TaskTreeInput>(tree: TaskTreeNode<T>): MeasuredTree<T> {
  const children = tree.children.map(measureTree)
  return {
    run: tree.run,
    children,
    width: Math.max(1, children.reduce((sum, child) => sum + child.width, 0)),
    height: 1 + children.reduce((max, child) => Math.max(max, child.height), 0),
  }
}

function placeTree<T extends TaskTreeInput, RootParent extends string | undefined>(
  tree: MeasuredTree<T>,
  parentId: RootParent | string,
  left: number,
  top: number,
  placed: PlacedTask<T, RootParent | string>[],
) {
  placed.push({ run: tree.run, parentId, position: { x: left + ((tree.width - 1) * SLOT) / 2, y: top } })
  let x = left
  for (const child of tree.children) {
    placeTree(child, tree.run.id, x, top + ROW, placed)
    x += child.width * SLOT
  }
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
  for (const [nodeId, roots] of byNode) {
    const at = anchorAt(nodeId)
    if (!at) continue
    const trees = roots.map(measureTree)
    const total = trees.reduce((sum, tree) => sum + tree.width, 0)
    let x = at.x + at.width / 2 - CHILD_CARD_WIDTH / 2 - ((total - 1) * SLOT) / 2
    for (const tree of trees) {
      placeTree(tree, nodeId, x, at.y + ROW, placed)
      x += tree.width * SLOT
    }
  }
  return placed
}

export function layoutTaskForest<T extends TaskTreeInput>(
  runs: readonly T[],
  columns: number,
): PlacedTask<T, string | undefined>[] {
  const roots = buildTaskTree(runs)
  if (columns <= 1) {
    return flattenTaskTree(roots).map(({ run, depth }, row) => ({
      run,
      parentId: depth === 0 ? undefined : run.dispatch?.parentRunId,
      position: { x: depth * DEPTH_INDENT, y: row * ROW },
    }))
  }

  const placed: PlacedTask<T, string | undefined>[] = []
  let usedSlots = 0
  let bandTop = 0
  let bandHeight = 0
  for (const root of roots) {
    const tree = measureTree(root)
    if (usedSlots > 0 && usedSlots + tree.width > columns) {
      bandTop += bandHeight * ROW + BAND_GAP
      usedSlots = 0
      bandHeight = 0
    }
    placeTree(tree, undefined, usedSlots * SLOT, bandTop, placed)
    usedSlots += tree.width
    bandHeight = Math.max(bandHeight, tree.height)
  }
  return placed
}

/** The latest step that had started by `at` (ISO strings compare lexically). */
function stepRunningAt(steps: ParentRun['steps'], at: string): string | undefined {
  let found: string | undefined
  for (const s of steps) if (s.startedAt && s.startedAt <= at) found = s.id
  return found
}
