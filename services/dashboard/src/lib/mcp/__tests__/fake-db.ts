/* Minimal in-memory Mongo stand-in for MCP store tests. */
type Doc = Record<string, unknown>;

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([k, v]) => doc[k] === v);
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

  async createIndex(spec: Doc, opts?: Doc): Promise<string> {
    this.indexes.push({ spec, opts });
    return "idx";
  }
  async insertOne(doc: Doc): Promise<{ acknowledged: boolean }> {
    if (this.failInsert) throw new Error("mongo down");
    this.docs.push({ ...doc });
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
  async updateOne(filter: Doc, update: { $set: Doc }): Promise<void> {
    const d = this.docs.find((x) => matches(x, filter));
    if (d) Object.assign(d, update.$set);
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
