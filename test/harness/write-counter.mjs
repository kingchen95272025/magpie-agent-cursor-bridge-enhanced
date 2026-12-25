import assert from 'node:assert/strict';

// Unique-id write counter for the issue #62 P0 message/tool checks: simulated
// side effects register (scope, id), then tests assert every id happened
// exactly once (no lost, duplicated or cross-session writes).
export function createWriteCounter() {
  const records = [];
  return {
    record(scope, id) {
      records.push({scope: String(scope), id: String(id)});
    },
    records() {
      return records.slice();
    },
    count(scope, id) {
      return records.filter((entry) => entry.scope === scope && entry.id === id).length;
    },
    counts(scope) {
      const counts = {};
      for (const entry of records) {
        if (entry.scope !== scope) continue;
        counts[entry.id] = (counts[entry.id] || 0) + 1;
      }
      return counts;
    },
    assertOnce(scope, id) {
      assert.equal(this.count(scope, id), 1, `expected exactly one write for ${scope}/${id}`);
    },
    assertAllOnce(scope, expected) {
      const expectedCounts = {};
      for (const id of expected) expectedCounts[id] = 1;
      assert.deepEqual(this.counts(scope), expectedCounts, 'each simulated write must happen exactly once');
    }
  };
}
