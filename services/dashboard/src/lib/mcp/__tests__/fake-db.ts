/* Minimal in-memory Mongo stand-in for MCP store tests. */
type Doc = Record<string, unknown>;

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

type Operator = { $lt: Date } | { $nin: unknown[] } | { $in: unknown[] };

function isOperator(v: unknown): v is Operator {
  return !!v && typeof v === "object" && !(v instanceof Date) && ("$lt" in v || "$nin" in v || "$in" in v);
}

/** A field by dotted path (`input.slug`). */
function valueAt(doc: Doc, path: string): unknown {
  let cur: unknown = doc;
  for (const part of path.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Doc)[part];
  }
  return cur;
}

/** Equality per field (dotted paths allowed), plus `{ $lt: Date }`, `{ $in: [...] }` and `{ $nin: [...] }`. */
function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([k, v]) => {
    const have = valueAt(doc, k);
    if (isOperator(v)) {
      if ("$nin" in v) return !v.$nin.some((x) => same(have, x));
      if ("$in" in v) return v.$in.some((x) => same(have, x));
      return have instanceof Date && have.getTime() < v.$lt.getTime();
    }
    return same(have, v);
  });
}

function duplicateKey(): Error {
  return Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });
}

interface FakeCursor {
  sort: (s: Doc) => FakeCursor;
  limit: (n: number) => FakeCursor;
  toArray: () => Promise<Doc[]>;
}

export class FakeCollection {
  docs: Doc[] = [];
  indexes: Array<{ spec: Doc; opts?: Doc }> = [];
  failInsert = false;
  /** The next N `updateOne` calls throw. */
  failUpdates = 0;

  async createIndex(spec: Doc, opts?: Doc): Promise<string> {
    this.indexes.push({ spec, opts });
    return "idx";
  }
  async insertOne(doc: Doc): Promise<{ acknowledged: boolean }> {
    if (this.failInsert) throw new Error("mongo down");
    if (doc._id !== undefined && this.docs.some((d) => d._id === doc._id)) throw duplicateKey();
    this.docs.push(structuredClone(doc));
    return { acknowledged: true };
  }
  async insertMany(docs: Doc[]): Promise<{ acknowledged: boolean }> {
    for (const d of docs) this.docs.push({ ...d });
    return { acknowledged: true };
  }
  async findOne(filter: Doc): Promise<Doc | null> {
    return this.docs.find((d) => matches(d, filter)) ?? null;
  }
  async findOneAndDelete(filter: Doc): Promise<Doc | null> {
    const i = this.docs.findIndex((d) => matches(d, filter));
    if (i < 0) return null;
    return this.docs.splice(i, 1)[0] ?? null;
  }
  async deleteOne(filter: Doc): Promise<{ deletedCount: number }> {
    const i = this.docs.findIndex((d) => matches(d, filter));
    if (i >= 0) this.docs.splice(i, 1);
    return { deletedCount: i >= 0 ? 1 : 0 };
  }
  async deleteMany(filter: Doc): Promise<{ deletedCount: number }> {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !matches(d, filter));
    return { deletedCount: before - this.docs.length };
  }
  async updateOne(filter: Doc, update: { $set: Doc }): Promise<{ matchedCount: number }> {
    if (this.failUpdates > 0) {
      this.failUpdates -= 1;
      throw new Error("mongo write failed");
    }
    const d = this.docs.find((x) => matches(x, filter));
    if (d) Object.assign(d, structuredClone(update.$set));
    return { matchedCount: d ? 1 : 0 };
  }
  /** `$set` only; with `upsert`, a miss inserts the filter's plain fields plus `$set` (unique `_id`). */
  async findOneAndUpdate(
    filter: Doc,
    update: { $set: Doc },
    opts: { upsert?: boolean; returnDocument?: "before" | "after" } = {},
  ): Promise<Doc | null> {
    const d = this.docs.find((x) => matches(x, filter));
    if (d) {
      const before = structuredClone(d);
      Object.assign(d, structuredClone(update.$set));
      return opts.returnDocument === "after" ? structuredClone(d) : before;
    }
    if (!opts.upsert) return null;
    const plain = Object.fromEntries(Object.entries(filter).filter(([, v]) => !isOperator(v)));
    const doc = { ...plain, ...structuredClone(update.$set) };
    if (doc._id !== undefined && this.docs.some((x) => x._id === doc._id)) throw duplicateKey();
    this.docs.push(doc);
    return opts.returnDocument === "after" ? structuredClone(doc) : null;
  }
  find(filter: Doc): FakeCursor {
    let rows = this.docs.filter((d) => matches(d, filter));
    const cursor: FakeCursor = {
      sort: (s: Doc): FakeCursor => {
        const [[key, dir]] = Object.entries(s) as [[string, number]];
        rows = [...rows].sort((a, b) => {
          const av = (a[key] as Date).getTime();
          const bv = (b[key] as Date).getTime();
          return dir < 0 ? bv - av : av - bv;
        });
        return cursor;
      },
      limit: (n: number): FakeCursor => {
        rows = rows.slice(0, n);
        return cursor;
      },
      toArray: async (): Promise<Doc[]> => rows,
    };
    return cursor;
  }
}

export function makeFakeDb(): { db: { collection: (n: string) => FakeCollection }; cols: Map<string, FakeCollection> } {
  const cols = new Map<string, FakeCollection>();
  return {
    cols,
    db: {
      collection: (n: string): FakeCollection => {
        if (!cols.has(n)) cols.set(n, new FakeCollection());
        return cols.get(n)!;
      },
    },
  };
}
