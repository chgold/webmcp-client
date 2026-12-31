// A small in-memory search adapter built ONLY from archive-core functions.
// It exists to (1) prove that the package reproduces the desktop archive's
// word-search / linking / commitment behaviour on the synthetic dataset and
// (2) show what a consumer has to build around the pure functions. It is not
// a production index (no persistence, linear scans, words only).
import { indexText, queryTerms, ftsMatch, foldHebrew, linkRecords, nameKey } from '../src/index.js';
import { goldKey } from './eval.js';

export class ReferenceArchive {
  constructor(records, { now } = {}) {
    this.records = records;
    this.now = now;
    this.linked = linkRecords(records, { now });
    this.byRef = new Map(records.map((r) => [r.ref, r]));
    this.ie = this.linked.item_entities;
    // inverted index over the same text the desktop archive indexes
    this.postings = new Map();
    this.len = new Map();
    let total = 0;
    records.forEach((r, i) => {
      const tokens = `${indexText(r.title)} ${indexText(r.title)} ${indexText(r.text.slice(0, 20000))} ${indexText(this.linked.context[r.ref] || '')}`.split(' ').filter(Boolean);
      this.len.set(r.ref, tokens.length);
      total += tokens.length;
      for (const t of tokens) {
        let m = this.postings.get(t);
        if (!m) this.postings.set(t, (m = new Map()));
        m.set(r.ref, (m.get(r.ref) || 0) + 1);
      }
      r._i = i;
    });
    this.avg = total / (records.length || 1);
  }

  allowed({ from, to, source, kind, person }) {
    let list = this.records;
    if (from) list = list.filter((r) => r.occurred_at >= new Date(from).toISOString());
    if (to) list = list.filter((r) => r.occurred_at <= new Date(`${to}`.length === 10 ? `${to}T23:59:59Z` : to).toISOString());
    if (source) list = list.filter((r) => r.source === source);
    if (kind) list = list.filter((r) => r.kind === kind);
    if (person) {
      const ents = new Set(this.linked.findEntities(person));
      list = list.filter((r) => this.ie[r.ref].some((x) => ents.has(x.entity_id)));
    }
    return list;
  }

  bm25(query, allowed) {
    const terms = queryTerms(query);
    if (!ftsMatch(terms)) return [];
    const N = this.records.length;
    const phrases = terms.flat();
    const cand = new Set();
    for (const p of phrases) for (const ref of this.postings.get(p)?.keys() || []) cand.add(ref);
    const ok = allowed ? new Set(allowed.map((r) => r.ref)) : null;
    const out = [];
    for (const ref of cand) {
      if (ok && !ok.has(ref)) continue;
      const len = this.len.get(ref);
      let s = 0;
      let matched = 0;
      for (const group of terms) {
        let best = 0;
        for (const f of group) {
          const m = this.postings.get(f);
          const tf = m?.get(ref) || 0;
          if (!tf) continue;
          const df = m.size;
          const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
          best = Math.max(best, idf * (tf * 2.2) / (tf + 1.2 * (1 - 0.75 + 0.75 * len / this.avg)));
        }
        if (best > 0) matched++;
        s += best;
      }
      out.push([ref, s * (matched / terms.length) ** 2]);
    }
    return out.sort((a, b) => b[1] - a[1] || this.byRef.get(a[0])._i - this.byRef.get(b[0])._i);
  }

  counterparty(ref) {
    const e = this.ie[ref].map((x) => this.linked.entities[x.entity_id - 1]).find((x, i) => ['counterparty', 'from'].includes(this.ie[ref][i].role) && ['org', 'person'].includes(x.type) && !x.is_me);
    return e?.name || null;
  }

  async search({ query = '', limit = 10, ...f }) {
    const allowed = this.allowed(f);
    const ranked = query ? this.bm25(query, f.from || f.to || f.source || f.kind || f.person ? allowed : null) : allowed.map((r) => [r.ref, 0]);
    return ranked.slice(0, limit).map(([ref, score]) => {
      const r = this.byRef.get(ref);
      return { key: goldKey(r), ref, kind: r.kind, occurred_at: r.occurred_at, title: r.title, snippet: r.snippet, score, counterparty: this.counterparty(ref), thread_key: r.thread_key };
    });
  }

  async timeline({ person, organisation, topic, from, to, limit = 50 }) {
    let refs = [];
    if (person || organisation) {
      const ents = new Set(this.linked.findEntities(person || organisation, person ? ['person'] : ['org', 'person']));
      refs = ents.size ? this.records.filter((r) => this.ie[r.ref].some((x) => ents.has(x.entity_id))).map((r) => r.ref) : [];
    }
    if (topic) {
      const hits = await this.search({ query: topic, from, to, limit: 12 });
      // same as the desktop archive: rank-fused score 1/(k+rank+1), keep hits above half of the best
      const fused = hits.map((h, r) => Number((1 / (10 + r + 1)).toFixed(5)));
      const top = hits.filter((h, r) => fused[r] >= (fused[0] || 0) * 0.5);
      const threads = new Set(top.map((h) => h.thread_key).filter(Boolean));
      const extra = this.records.filter((r) => r.thread_key && threads.has(r.thread_key)).map((r) => r.ref);
      const topSet = new Set(top.map((h) => h.ref));
      const linked = this.linked.links.filter((l) => topSet.has(l.a) || topSet.has(l.b)).flatMap((l) => [l.a, l.b]);
      const topicRefs = new Set([...topSet, ...extra, ...linked]);
      refs = refs.length ? refs.filter((r) => topicRefs.has(r)) : [...topicRefs];
    }
    const allowed = new Set(this.allowed({ from, to }).map((r) => r.ref));
    const rows = refs.filter((r) => allowed.has(r)).map((r) => this.byRef.get(r)).sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
    return { total: rows.length, events: rows.slice(-limit).map((r) => ({ key: goldKey(r), ref: r.ref, kind: r.kind, direction: r.direction, amount: r.amount, occurred_at: r.occurred_at, title: r.title })) };
  }

  async commitments({ status, due_before, person, from, to, now = this.now, limit = 100 } = {}) {
    let rows = this.linked.commitments.map((c) => ({ ...c, said_at: this.byRef.get(c.item).occurred_at }));
    if (status === 'overdue') rows = rows.filter((c) => c.status === 'open' && c.due_at && c.due_at < now);
    else if (status) rows = rows.filter((c) => c.status === status);
    if (due_before) rows = rows.filter((c) => c.due_at && c.due_at <= new Date(due_before).toISOString());
    if (from || to) rows = rows.filter((c) => c.said_at >= (from ? new Date(from).toISOString() : '0000') && c.said_at <= (to ? new Date(`${to}`.length === 10 ? `${to}T23:59:59Z` : to).toISOString() : '9999'));
    if (person) {
      const ents = new Set(this.linked.findEntities(person));
      if (!ents.size) return [];
      rows = rows.filter((c) => this.ie[c.item].some((x) => ents.has(x.entity_id)));
    }
    rows.sort((a, b) => (a.due_at || a.said_at).localeCompare(b.due_at || b.said_at));
    return rows.slice(0, limit).map((c) => ({ ...c, item: goldKey(this.byRef.get(c.item)), item_ref: c.item }));
  }
}

export { foldHebrew, nameKey };
