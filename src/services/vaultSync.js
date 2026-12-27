// Full snapshots, never cash deltas. The outbox is scoped by the authenticated username.
export function newEventId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function isLocalEmpty(v, dirty = false) {
  return !dirty && !['pool', 'logs', 'tradeLogs', 'tailActives', 'snapshots', 'eodArchives'].some(k => v[k]?.length)
    && (v.availableCash ?? 100000) === 100000 && (v.initialCapital ?? 100000) === 100000;
}

export function hydrationAction({ pending, revision, local, exists, lastRevision }) {
  if (pending) return pending.baseRevision === revision ? 'resume' : 'conflict';
  if (!exists) return 'resume';
  if (lastRevision == null && !isLocalEmpty(local)) return 'conflict';
  return 'pull';
}

export function uniqueEvents(logs) {
  const seen = new Map();
  return logs.filter(log => {
    if (!log.eventId) return true; // legacy rows may share timestamps
    if (!seen.has(log.eventId)) {
      seen.set(log.eventId, log);
      return true;
    }
    if (!same(log, seen.get(log.eventId))) throw new Error('同一成交编号内容不同，请人工核账');
    return false;
  });
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Use the last acknowledged snapshot as the common ancestor. Never sum two account balances.
function choose(base, local, remote, label) {
  if (same(local, remote) || same(base, remote)) return local;
  if (same(base, local)) return remote;
  throw new Error(label + ' 双方均有修改，请先根据交割单手动校准');
}

function mergeRows(base, local, remote, key, label) {
  const index = rows => {
    const result = new Map();
    for (const row of rows || []) {
      const id = key(row);
      if (!id || result.has(id)) throw new Error(label + ' 缺少唯一标识，请人工核对');
      result.set(id, row);
    }
    return result;
  };
  const [b, l, r] = [base, local, remote].map(index);
  return Array.from(new Set([...l.keys(), ...r.keys()]), id =>
    choose(b.get(id), l.get(id), r.get(id), label + ' ' + id)).filter(Boolean);
}

export function mergeVault(base, local, remote) {
  if (!base || !remote) throw new Error('缺少共同基线，不能安全自动合并，请人工核对');
  // Equal balances can be the result of two different executions of the same size.
  if (local.availableCash !== base.availableCash && remote.availableCash !== base.availableCash
    && !same(local.logs, remote.logs)) {
    throw new Error('双方现金均有变更且流水不同，请根据交割单手动校准');
  }
  const next = {};
  for (const k of ['availableCash', 'initialCapital', 'posRules']) {
    next[k] = choose(base[k], local[k], remote[k], k);
  }
  for (const [field, key] of [
    ['pool', x => String(x.code || '').padStart(6, '0')], ['logs', x => x.eventId || String(x.id ?? '')],
    ['tailActives', x => x.eventId || x.id], ['snapshots', x => x.date], ['eodArchives', x => x.date],
  ]) next[field] = mergeRows(base[field], local[field], remote[field], key, field);
  next.logs.sort((a, b) => `${b.date || ''} ${b.time || ''}`.localeCompare(`${a.date || ''} ${a.time || ''}`));
  return next;
}

export function queueSnapshot(previous, baseRevision, base, snapshot, eventId) {
  const logs = uniqueEvents(snapshot.logs);
  const known = new Set((base?.logs || []).map(l => l.eventId));
  const eventIds = new Set(previous?.eventIds || []);
  for (const log of logs) if (log.eventId && !known.has(log.eventId)) eventIds.add(log.eventId);
  return { eventId, eventIds: [...eventIds], baseRevision, base, snapshot: { ...snapshot, logs } };
}

export function acknowledge(pending, sent, revision) {
  if (!pending || pending.eventId === sent.eventId) return null;
  return { ...pending, baseRevision: revision, base: sent.snapshot,
    eventIds: pending.eventIds.filter(id => !sent.eventIds.includes(id)) };
}
