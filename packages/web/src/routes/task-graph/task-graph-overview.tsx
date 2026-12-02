import { Background, BackgroundVariant, Controls, ReactFlow, ReactFlowProvider, type Edge, type Node } from '@xyflow/react'
import { ListChecksIcon, TriangleAlertIcon, WorkflowIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import '@xyflow/react/dist/style.css'

import { useRuns } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { ScreenLoading } from '@/components/loading-state'
import { useResolvedTheme } from '@/components/theme-provider'
import { Button } from '@/components/ui/button'
import { layoutTaskForest } from '@/lib/graph-child-tasks'
import { Link } from '@/lib/project-router'
import { PHONE_QUERY, useMediaQuery } from '@/lib/use-media-query'
import { childTaskEdgeStyle, childTaskNodeTypes } from '@/routes/workflow-graph/graph-child-tasks'

export function TaskGraphOverviewRoute() {
  const runs = useRuns()
  const theme = useResolvedTheme()
  const [includeArchived, setIncludeArchived] = useState(false)
  const phone = useMediaQuery(PHONE_QUERY)
  const desktop = useMediaQuery('(min-width: 1024px)')
  const wide = useMediaQuery('(min-width: 1280px)')
  const columns = phone ? 1 : wide ? 4 : desktop ? 3 : 2

  const { nodes, edges } = useMemo(() => {
    const visible = (runs.data ?? [])
      .filter((run) => includeArchived || !run.archived)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const placed = layoutTaskForest(visible, columns)
    const rows = new Map(placed.map(({ run }, row) => [run.id, row]))
    const nodes: Node[] = placed.map(({ run, position }) => ({
      id: run.id,
      type: 'childTask',
      position,
      data: { run, sideHandles: phone },
    }))
    const edges: Edge[] = placed.flatMap(({ run, parentId }, row) => {
      if (parentId === undefined) return []
      // Route past intervening cards when a dispatch edge spans several phone rows.
      const side = phone && (rows.get(parentId) ?? row) < row - 1
      return [{
        id: `child-edge:${run.id}`,
        source: parentId,
        target: run.id,
        ...childTaskEdgeStyle,
        ...(side ? { sourceHandle: 'side', targetHandle: 'side' } : {}),
      }]
    })
    return { nodes, edges }
  }, [runs.data, includeArchived, columns, phone])

  const first = nodes[0]
  const initialNodes = phone
    ? nodes.slice(0, 4)
    : nodes.filter(({ position }) => first && position.y <= 360 && Math.abs(position.x - first.position.x) <= 720)
  const fitViewOptions = { padding: 0.18, maxZoom: 1.15, nodes: initialNodes }

  return (
    <div data-route="task-graph-overview" className="flex h-full min-h-0 flex-col">
      <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-3 md:h-14 md:gap-3 md:px-5">
        <h1 className="text-base font-semibold">Task graph</h1>
        <Button asChild variant="outline" size="sm">
          <Link to="/tasks">
            <ListChecksIcon aria-hidden="true" />
            List
          </Link>
        </Button>
        <label className="ml-auto inline-flex min-h-9 shrink-0 items-center gap-2 text-label text-muted-foreground">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(event) => setIncludeArchived(event.target.checked)}
            className="size-4 accent-primary"
          />
          Include archived
        </label>
      </header>
      <div className="flex min-h-0 flex-1 flex-col p-3 pb-[calc(90px+env(safe-area-inset-bottom))] md:p-5">
        {runs.isPending ? (
          <ScreenLoading label="Loading tasks…" />
        ) : runs.isError && runs.data === undefined ? (
          <CenteredState
            icon={<TriangleAlertIcon />}
            tone="danger"
            heading="h2"
            title="Could not load tasks"
            cause={runs.error.message}
            action={<Button variant="outline" onClick={() => void runs.refetch()}>Try again</Button>}
          />
        ) : nodes.length === 0 ? (
          <CenteredState
            icon={<WorkflowIcon />}
            heading="h2"
            title={includeArchived ? 'No tasks yet' : 'No active tasks'}
          />
        ) : (
          <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-border">
            <ReactFlowProvider key={columns}>
              <ReactFlow
                aria-label="Project task graph"
                nodes={nodes}
                edges={edges}
                nodeTypes={childTaskNodeTypes}
                nodesDraggable={false}
                nodesConnectable={false}
                nodesFocusable={false}
                edgesFocusable={false}
                elementsSelectable={false}
                fitView
                fitViewOptions={fitViewOptions}
                minZoom={phone ? 0.6 : 0.35}
                colorMode={theme}
                proOptions={{ hideAttribution: true }}
              >
                <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
                <Controls showInteractive={false} fitViewOptions={fitViewOptions} />
              </ReactFlow>
            </ReactFlowProvider>
          </div>
        )}
      </div>
    </div>
  )
}
