import { createHash } from 'node:crypto'

export class AvatarCache {
  async get(name: string): Promise<{ dataUrl: string | null }> {
    const key = typeof name === 'string' ? name.trim() : ''
    if (!key || key.length > 120) return { dataUrl: null }
    const hash = createHash('sha256').update(key).digest()
    const hue = hash.readUInt16BE(0) % 360
    const tiles: string[] = []
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 3; x++) {
        if (hash[2 + y * 3 + x] & 1 || x === 2 && y === 2) {
          tiles.push(`<rect x="${x + 1}" y="${y + 1}" width="1" height="1"/>`)
          if (x < 2) tiles.push(`<rect x="${5 - x}" y="${y + 1}" width="1" height="1"/>`)
        }
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 7 7"><rect width="7" height="7" rx="1" fill="hsl(${hue} 40% 91%)"/><g fill="hsl(${hue} 56% 38%)">${tiles.join('')}</g></svg>`
    return { dataUrl: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64') }
  }
}
