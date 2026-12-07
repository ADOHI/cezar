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
  const fallbackIds = graph.nodes.filter((n) => n.type === 'agent' || n.type === 'check').map((n) => n.id)
  const outputs = parent.graphState?.outputs
  const drawn = new Map<string, string>()
  for (const node of graph.nodes) {
    const runId = outputs?.[node.id]?.runId
    if (typeof runId === 'string' && runId && !drawn.has(runId)) drawn.set(runId, node.id)
  }
  // Remove the cards already drawn as workflow nodes before nesting. Their immediate children
  // become roots here and can attach to the workflow node even when its run is absent from the list.
  const children = buildTaskTree(runs.filter((r) => r.id !== parent.id && !drawn.has(r.id)))
  for (const child of children) {
    const parentId = child.run.dispatch?.parentRunId
    if (!parentId) continue
    const node = parentId === parent.id
      ? anchorNode(parent.steps, fallbackIds, child.run)
      : drawn.get(parentId)
    if (!node) continue
    const group = out.get(node)
    if (group) group.push(child)
    else out.set(node, [child])
  }
  return out
}

function anchorNode(steps: ParentRun['steps'], nodeIds: readonly string[], child: ChildRun): string | undefined {
  const stepId = child.dispatch?.parentStepId ?? stepRunningAt(steps, child.createdAt)
  if (stepId && nodeIds.includes(stepId)) return stepId
  const at = stepId ? steps.findIndex((s) => s.id === stepId) : steps.length
  for (let i = (at < 0 ? steps.length : at) - 1; i >= 0; i--) {
    const id = steps[i]?.id
    if (id && nodeIds.includes(id)) return id
  }
  return nodeIds[nodeIds.length - 1]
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

interface Bounds {
  left: number
  right: number
  top: number
  bottom: number
}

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
 * Lay out siblings side by side, one row per generation. Start each group under its anchor and
 * reserve its footprint so it clears both the workflow nodes and neighboring child groups.
 */
export function layoutChildTasks<T extends ChildRun>(
  byNode: Map<string, TaskTreeNode<T>[]>,
  anchorAt: (nodeId: string) => { x: number; y: number; width: number } | undefined,
  workflowBounds: readonly Bounds[],
): PlacedChild<T>[] {
  const groups = [...byNode].flatMap(([nodeId, roots]) => {
    const at = anchorAt(nodeId)
    if (!at || roots.length === 0) return []
    const trees = roots.map(measureTree)
    const slots = trees.reduce((sum, tree) => sum + tree.width, 0)
    const rows = trees.reduce((max, tree) => Math.max(max, tree.height), 0)
    const top = at.y + ROW
    const left = at.x + at.width / 2 - CHILD_CARD_WIDTH / 2 - ((slots - 1) * SLOT) / 2
    return [{ nodeId, trees, anchorX: at.x, left, top, bottom: top + rows * ROW, width: slots * SLOT }]
  }).sort((a, b) => a.anchorX - b.anchorX || a.top - b.top)

  const obstacles = [...workflowBounds].sort((a, b) => a.left - b.left)
  const placed: PlacedChild<T>[] = []
  const occupied: { right: number; top: number; bottom: number }[] = []
  for (const group of groups) {
    let x = group.left
    for (const previous of occupied) {
      if (group.top < previous.bottom && previous.top < group.bottom) {
        x = Math.max(x, previous.right)
      }
    }
    // Left-to-right order lets the group clear successive obstacles without revisiting them.
    for (const obstacle of obstacles) {
      if (group.top < obstacle.bottom && obstacle.top < group.bottom &&
          x < obstacle.right && obstacle.left < x + group.width) {
        x = obstacle.right + SLOT - CHILD_CARD_WIDTH
      }
    }
    for (const tree of group.trees) {
      placeTree(tree, group.nodeId, x, group.top, placed)
      x += tree.width * SLOT
    }
    occupied.push({ right: x, top: group.top, bottom: group.bottom })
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
