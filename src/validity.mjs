// Read the same frontmatter dialect as the capture writer. Only the first atom
// block supplies positive evidence. Later legacy blocks may still revoke it.
export const PARSER_VERSION = 4

function atomBlocks(fm) {
  const blocks = []
  for (const block of fm.matchAll(/^atoms:\r?\n([\s\S]*?)(?=^\S|(?![\s\S]))/gm)) {
    const atoms = []
    let cur
    for (const line of block[1].split(/\r?\n/)) {
      const id = /^  - id:\s*(\S+)/.exec(line)
      if (id) {
        cur = { id: id[1], labels: [] }
        atoms.push(cur)
        continue
      }
      const kv = /^    ([a-zA-Z_]+):\s*(.*)$/.exec(line)
      if (!cur || !kv) continue
      const [, key, raw] = kv
      let value = raw.trim()
      if (value.startsWith('"') && value.endsWith('"')) {
        try { value = JSON.parse(value) } catch { value = value.slice(1,-1) }
      }
      if (key === 'labels') cur.labels = value.replace(/^\[|\]$/g, '').split(',').map(s => s.trim()).filter(Boolean)
      else if (key === 'active') cur.active = value !== 'false'
      else if (key === 'conf') cur.conf = Number(value) || 0
      else cur[key] = value
    }
    blocks.push(atoms)
  }
  return blocks
}

function normalize(text) {
  return String(text || '').normalize('NFKC')
    .replace(/^\s*[-*+]\s+/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a)
    .replace(/[*`]|__|~~/g, '').replace(/\s+/g, ' ').trim()
    .replace(/[。. !?;]+$/, '').toLowerCase()
}

// Scope a withdrawal to its origin card. Avoid swallowing unrelated words
// for tiny tokens such as "IP" inside "script".
export function visibility(fm) {
  const blocks = atomBlocks(fm)
  const inactive = blocks.flat().filter(a => a.active === false)
  const ids = new Set(inactive.map(a => a.id))
  const phrases = [...new Set(inactive.map(a => normalize(a.text)).filter(Boolean))]
  const contains = (text) => {
    if (!phrases.length) return false
    const value = normalize(text)
    return phrases.some(p => {
      if (p.length >= 5 || /[^a-z0-9]/.test(p)) return value.includes(p)
      return new RegExp('(?:^|[^a-z0-9])' + p + '(?:$|[^a-z0-9])').test(value)
    })
  }
  const atoms = blocks[0] || []
  for (const a of atoms) if (ids.has(a.id) || contains(a.text)) a.active = false
  const cleanBody = body => phrases.length
    ? body.split(/\r?\n/).filter(line => !contains(line)).join('\n')
    : body
  return { atoms, contains, cleanBody }
}

export const RETIRED_STATES_SQL = "('historical','discarded')"
export const retired = state => state === 'historical' || state === 'discarded'
