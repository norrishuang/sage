CREATE TABLE inventory_snapshot
WITH (format = 'PARQUET') AS
SELECT * FROM (VALUES
    ('I-001', 'EAST', '华东工厂', 'A', '组件 A', TIMESTAMP '2026-06-15 01:00:00.000', 80, 120),
    ('I-002', 'EAST', '华东工厂', 'B', '组件 B', TIMESTAMP '2026-06-15 01:00:00.000', 100, 70),
    ('I-003', 'SOUTH', '华南工厂', 'A', '组件 A', TIMESTAMP '2026-06-15 01:00:00.000', 5, 95)
) AS t(inventory_snapshot_id, plant_id, plant_name, component_id, component_name,
       snapshot_at_utc, available_units, net_demand_7d_units);

CREATE TABLE bill_of_materials
WITH (format = 'PARQUET') AS
SELECT * FROM (VALUES
    ('B-001', 'EAST', 'A', 'P-01', '成品甲'),
    ('B-002', 'EAST', 'A', 'P-02', '成品乙'),
    ('B-003', 'EAST', 'B', 'P-01', '成品甲'),
    ('B-004', 'SOUTH', 'A', 'P-03', '成品丙')
) AS t(bom_entry_id, plant_id, component_id, product_id, product_name);

CREATE TABLE supplier_qualification
WITH (format = 'PARQUET') AS
SELECT * FROM (VALUES
    ('QF-001', 'EAST', 'A', 'S-01', '供应商甲', DATE '2026-01-01', DATE '2026-12-31'),
    ('QF-002', 'EAST', 'A', 'S-02', '供应商乙', DATE '2026-01-01', DATE '2026-06-14'),
    ('QF-003', 'SOUTH', 'A', 'S-03', '供应商丙', DATE '2026-01-01', DATE '2026-12-31')
) AS t(supplier_qualification_id, plant_id, component_id, supplier_id, supplier_name,
       valid_from, valid_to);

CREATE TABLE supplier_quote
WITH (format = 'PARQUET') AS
SELECT * FROM (VALUES
    ('QT-001', 'EAST', 'A', 'S-01', 'V1', CAST(350.00 AS DECIMAL(10, 2))),
    ('QT-002', 'EAST', 'A', 'S-02', 'V1', CAST(280.00 AS DECIMAL(10, 2))),
    ('QT-003', 'SOUTH', 'A', 'S-03', 'V1', CAST(310.00 AS DECIMAL(10, 2)))
) AS t(supplier_quote_id, plant_id, component_id, supplier_id, quote_version, unit_price_cny);
