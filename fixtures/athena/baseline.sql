WITH shortages AS (
    SELECT plant_id, component_id, component_name, available_units,
           net_demand_7d_units, net_demand_7d_units - available_units AS shortage_units
    FROM inventory_snapshot
    WHERE plant_id = 'EAST'
      AND snapshot_at_utc = TIMESTAMP '2026-06-15 01:00:00.000'
      AND net_demand_7d_units > available_units
), eligible_quotes AS (
    SELECT q.plant_id, q.component_id, q.supplier_name,
           p.quote_version, p.unit_price_cny
    FROM supplier_qualification AS q
    JOIN supplier_quote AS p
      ON p.plant_id = q.plant_id
     AND p.component_id = q.component_id
     AND p.supplier_id = q.supplier_id
    WHERE DATE '2026-06-15' BETWEEN q.valid_from AND q.valid_to
)
SELECT s.component_name, s.available_units, s.net_demand_7d_units, s.shortage_units,
       b.product_name, q.supplier_name, q.quote_version, q.unit_price_cny
FROM shortages AS s
LEFT JOIN bill_of_materials AS b
  ON b.plant_id = s.plant_id AND b.component_id = s.component_id
LEFT JOIN eligible_quotes AS q
  ON q.plant_id = s.plant_id AND q.component_id = s.component_id
ORDER BY s.component_id, b.product_id, q.supplier_name;
