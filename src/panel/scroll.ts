export type RoomScrollState = {
  top: number
  distance: number
  height: number
  firstSeq?: number
}

export function roomScrollTop(previous: RoomScrollState | undefined, current: { height: number; firstSeq?: number; anchorTop?: number }): number {
  if (!previous) return current.height
  const prepended = previous.firstSeq !== undefined && current.firstSeq !== undefined && current.firstSeq < previous.firstSeq
  if (!prepended && previous.distance <= 48) return current.height
  if (current.anchorTop !== undefined) return current.anchorTop
  return prepended ? Math.max(0, previous.top + current.height - previous.height) : previous.top
}
