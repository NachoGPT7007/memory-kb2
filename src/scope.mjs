/** scope 过滤：只在显式传入且索引有 scope 列时生效，否则返回 null（不过滤）。
 *  2026-11-20 之前建的索引没有 scope 列，这里静默降级——加字段不改旧库行为。 */
function resolveScope(db, scope) {
  const list = Array.isArray(scope) ? scope.map((x) => String(x).trim()).filter(Boolean) : []
  if (!list.length) return null
  try {
    const has = db.prepare("SELECT COUNT(*) c FROM pragma_table_info('cards') WHERE name = 'scope'").get().c > 0
    return has ? list : null
  } catch { return null }
}

// 卡片按逗号分隔标签。按边界匹配，避免子串及 SQL 通配符改变查询范围。
export function scopeFilter(db, scope) {
  const args = resolveScope(db, scope) || []
  const clause = args.length
    ? ` AND (${args.map(() => "instr(',' || c.scope || ',', ',' || ? || ',') > 0").join(' OR ')})`
    : ''
  return { clause, args }
}
