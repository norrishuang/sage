const { createHash } = require('node:crypto');

const source = `
  SELECT * FROM (VALUES
    ('EAST-A', 'EAST', 'A', TIMESTAMP '2026-06-15 01:00:00', 120, 80),
    ('EAST-B', 'EAST', 'B', TIMESTAMP '2026-06-15 01:00:00', 95, 100),
    ('SOUTH-A', 'SOUTH', 'A', TIMESTAMP '2026-06-15 01:00:00', 210, 100),
    ('EAST-OLD-A', 'EAST', 'A', TIMESTAMP '2026-06-14 01:00:00', 500, 0)
  ) AS fixture(snapshot_id, plant, component, snapshot_at, demand, available)
`;

function model(reserve) {
  return `cubes:
  - name: inventory
    sql: >
      SELECT snapshot_id, plant, component, snapshot_at,
             greatest(demand - available + ${reserve}, 0) AS shortage
      FROM (${source.trim().replaceAll('\n', '\n      ')}) AS rows
    measures:
      - name: shortage_units
        sql: shortage
        type: sum
      - name: shortage_components
        sql: 'CASE WHEN shortage > 0 THEN component END'
        type: count_distinct
    dimensions:
      - name: snapshot_id
        sql: snapshot_id
        type: string
        primary_key: true
      - name: plant
        sql: plant
        type: string
      - name: component
        sql: component
        type: string
      - name: snapshot_at
        sql: snapshot_at
        type: time
`;
}

module.exports = Object.freeze([0, 10].map((reserve, index) => {
  const content = model(reserve);
  return Object.freeze({
    content,
    revision: createHash('sha256').update(content).digest('hex'),
    port: 14101 + index,
  });
}));
