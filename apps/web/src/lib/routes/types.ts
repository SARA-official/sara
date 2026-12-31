/** A single node in the route tree produced by `./route-tree.mjs`. */
export interface RouteNode {
  segment: string
  path: string
  dynamic: boolean
  hasPage: boolean
  clickable: boolean
  children: RouteNode[]
}

/** The shape written to `src/lib/generated/route-tree.json`. */
export interface RouteTreeSnapshot {
  count: number
  root: RouteNode
}
