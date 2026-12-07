import { Handle, MarkerType, Position, type Edge, type Node, type NodeProps } from '@xyflow/react'
import { useMemo } from 'react'

import { useRuns } from '@/api/queries'
import { StatusDot } from '@/components/status-dot'
import { deriveAttention } from '@/lib/attention'
import { CHILD_CARD_WIDTH, childTasksByNode, layoutChildTasks } from '@/lib/graph-child-tasks'
import { Link } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { nodeFootprint, TILE, WIDE_TYPES, WIDE_WIDTH } from '@/lib/workflow-graph'
import type { ApiRun, WorkflowGraph } from '@open-mercato/cezar-api-client'

/**
 * Dispatched child tasks drawn into the task graph (fork feature): one card per child under the
 * node that dispatched it, grandchildren a generation lower. Live through the SSE-patched run list.
 */

type ChildTaskData = { run: ApiRun; sideHandles?: boolean }

function ChildTaskCard({ data: { run, sideHandles } }: NodeProps<Node<ChildTaskData>>) {
  const attention = deriveAttention(run)
  const model = run.actualModel ?? run.modelIdentity ?? run.model
  const agent = [run.runner, model].filter(Boolean).join(' · ')
  const report = run.dispatch?.report?.result.split('\n').find((l) => l.trim())
  return (
    <Link
      to={`/tasks/${run.id}`}
      data-slot="graph-child-task"
      data-run-id={run.id}
      className="nodrag nopan pointer-events-auto block rounded-lg border border-border bg-card p-2.5 text-foreground shadow-sm hover:border-muted-foreground/60 focus-visible:outline-2 focus-visible:outline-ring"
      style={{ width: CHILD_CARD_WIDTH }}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="!opacity-0" />
      <div className="flex min-w-0 items-center gap-1.5">
        <StatusDot tone={attention.tone} pulse={attention.pulse} />
        <span className="truncate text-label font-medium">{runTitle(run)}</span>
      </div>
      <div className="mt-1 flex min-w-0 gap-1.5 text-meta text-muted-foreground">
        <span className="shrink-0">{attention.label}</span>
        {agent ? <span className="truncate">· {agent}</span> : null}
      </div>
      {report ? <p className="mt-1 line-clamp-2 text-meta text-muted-foreground">{report}</p> : null}
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!opacity-0" />
      {sideHandles ? (
        <>
          <Handle id="side" type="target" position={Position.Left} isConnectable={false} className="!opacity-0" />
          <Handle id="side" type="source" position={Position.Left} isConnectable={false} className="!opacity-0" />
        </>
      ) : null}
    </Link>
  )
}

/** A dot under the dispatching node: workflow nodes carry no bottom handle, and this keeps the
 *  child edges off their ports. */
function ChildTaskHub() {
  return (
    <div className="size-2 rounded-full bg-muted-foreground/60">
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!opacity-0" />
    </div>
  )
}

export const childTaskNodeTypes = { childTask: ChildTaskCard, childTaskHub: ChildTaskHub }

const stroke = 'var(--muted-foreground)'
export const childTaskEdgeStyle = {
  type: 'smoothstep',
  style: { stroke, strokeDasharray: '4 3' },
  markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 12, height: 12 },
} satisfies Pick<Edge, 'type' | 'style' | 'markerEnd'>

/** The extra nodes and edges for `run`'s dispatched children, laid out under `graph`. */
export function useChildTaskFlow(run: ApiRun, graph: WorkflowGraph | null): { nodes: Node[]; edges: Edge[] } {
  const runs = useRuns().data
  return useMemo(() => {
    if (!graph || !runs) return { nodes: [], edges: [] }
    const byNode = childTasksByNode(run, runs, graph)
    if (byNode.size === 0) return { nodes: [], edges: [] }
    const anchors = new Map<string, { x: number; y: number; width: number }>()
    const workflowBounds = graph.nodes.flatMap((node) => {
      const at = graph.layout?.[node.id]
      if (!at) return []
      if (byNode.has(node.id)) anchors.set(node.id, { ...at, width: WIDE_TYPES.has(node.type) ? WIDE_WIDTH : TILE })
      const { w, h, dx, dy } = nodeFootprint(graph, node)
      return [{ left: at.x - dx, right: at.x - dx + w, top: at.y, bottom: at.y + h - dy }]
    })
    const placed = layoutChildTasks(byNode, (id) => anchors.get(id), workflowBounds)
    const hubs: Node[] = [...anchors].map(([id, at]) => ({
      id: `child-hub:${id}`,
      type: 'childTaskHub',
      position: { x: at.x + at.width / 2 - 4, y: at.y + TILE + 30 },
      draggable: false,
      connectable: false,
      data: {},
    }))
    const cards: Node<ChildTaskData>[] = placed.map((p) => ({
      id: `child:${p.run.id}`,
      type: 'childTask',
      position: p.position,
      draggable: false,
      connectable: false,
      data: { run: p.run },
    }))
    const nodes = [...hubs, ...cards]
    const edges: Edge[] = placed.map((p) => ({
      id: `child-edge:${p.run.id}`,
      source: anchors.has(p.parentId) ? `child-hub:${p.parentId}` : `child:${p.parentId}`,
      target: `child:${p.run.id}`,
      ...childTaskEdgeStyle,
    }))
    return { nodes, edges }
  }, [run, runs, graph])
}
