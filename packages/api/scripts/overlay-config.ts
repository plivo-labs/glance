// Writes a wrangler config for a SECOND instance: the committed config with a JSON overlay laid
// over it. Used by the `deploy-second` job in .github/workflows/deploy.yml, so a second instance
// (its own workers, database, bucket and settings) deploys the same code without a second copy of
// the config to keep in step.
//
//   bun scripts/overlay-config.ts <base.jsonc> <ENV_VAR_HOLDING_THE_OVERLAY> <out.jsonc>
//
// Merge rules: an object merges key by key, anything else (text, number, array) replaces the base
// value, and `null` removes the key. A binding list is an array, so naming one in the overlay
// replaces the whole list.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

function isObject(v: Json | undefined): v is { [key: string]: Json } {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function overlay(base: Json, over: Json): Json {
  if (!isObject(base) || !isObject(over)) return over
  const out: { [key: string]: Json } = { ...base }
  for (const [key, value] of Object.entries(over)) {
    if (value === null) delete out[key]
    else out[key] = overlay(out[key] ?? null, value)
  }
  return out
}

/** What a second instance must never share with the first. Returns the problems found. */
export function sharedWithBase(base: Json, merged: Json): string[] {
  if (!isObject(base) || !isObject(merged)) return ['config is not an object']
  const problems: string[] = []
  if (merged.name === base.name) problems.push('name: the worker name is the same as the base config')
  const first = (cfg: { [key: string]: Json }, list: string, field: string): Json | undefined => {
    const entries = cfg[list]
    const entry = Array.isArray(entries) ? entries[0] : undefined
    return isObject(entry) ? entry[field] : undefined
  }
  for (const [list, field] of [
    ['d1_databases', 'database_id'],
    ['d1_databases', 'database_name'],
    ['r2_buckets', 'bucket_name'],
    ['kv_namespaces', 'id'],
  ] as const) {
    const mine = first(merged, list, field)
    if (mine !== undefined && mine === first(base, list, field)) {
      problems.push(`${list}[0].${field}: the same as the base config`)
    }
  }
  return problems
}

if (import.meta.main) {
  const [basePath, envName, outPath] = process.argv.slice(2)
  if (!basePath || !envName || !outPath) {
    console.error('usage: bun scripts/overlay-config.ts <base.jsonc> <ENV_VAR> <out.jsonc>')
    process.exit(2)
  }
  const raw = process.env[envName]
  if (!raw?.trim()) {
    console.error(`${envName} is empty`)
    process.exit(1)
  }
  let over: Json
  try {
    over = JSON.parse(raw)
  } catch (err) {
    console.error(`${envName} is not valid JSON: ${(err as Error).message}`)
    process.exit(1)
  }
  if (!isObject(over)) {
    console.error(`${envName} must be a JSON object`)
    process.exit(1)
  }
  const { resolve } = await import('node:path')
  const base = (await import(resolve(basePath), { with: { type: 'jsonc' } })).default as Json
  const merged = overlay(base, over)
  const problems = sharedWithBase(base, merged)
  if (problems.length > 0) {
    console.error(`${envName} would deploy over the first instance:\n  ${problems.join('\n  ')}`)
    process.exit(1)
  }
  await Bun.write(outPath, `${JSON.stringify(merged, null, 2)}\n`)
  console.log(`wrote ${outPath} (worker "${(merged as { name?: string }).name}")`)
}
