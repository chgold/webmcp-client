// Record -> the item shape of goldnat.ai's POST /api/pa/v1/ingest and of the
// connector's ingest_batch message (schema/connector-protocol-v1.json,
// $defs/ingest_item). Pure.
export function toIngestItem(rec) {
  const participants = [];
  const seen = new Set();
  for (const e of rec.entities || []) {
    if (e.type !== 'person' && e.type !== 'org') continue;
    const key = `${e.role}|${(e.email || '').toLowerCase()}|${e.name || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    participants.push({ role: e.role || 'mentioned', type: e.type, ...(e.name ? { name: e.name } : {}), ...(e.email ? { email: e.email } : {}) });
  }
  const item = {
    source_ref: rec.ref,
    kind: rec.kind,
    occurred_at: rec.occurred_at,
    title: rec.title,
    body_text: rec.text,
    direction: rec.direction || 'none',
    ...(rec.thread_key ? { thread_key: rec.thread_key } : {}),
    ...(participants.length ? { participants } : {}),
    ...(rec.amount != null ? { amount: rec.amount, currency: rec.currency || 'ILS' } : {}),
    confidence: rec.confidence ?? 1,
    meta: { source: rec.source, ...(rec.meta || {}) },
  };
  return item;
}
