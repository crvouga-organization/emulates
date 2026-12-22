CREATE TABLE u (id int primary key, name text, age int, city text, score numeric(6,2))
;;
INSERT INTO u VALUES (1,'ann',30,'oslo',1.50),(2,'bob',NULL,'rome',2.25),(3,'cat',25,NULL,NULL),(4,'dan',30,'oslo',4.00),(5,'eve',41,'bern',0.10),(6,'fay',25,'rome',9.99)
;;
CREATE TABLE o (id bigint primary key, uid int, total numeric, at date, note varchar(20), qty smallint)
;;
INSERT INTO o VALUES (10,1,5.5,'2024-01-03','x',1),(11,1,7,'2024-01-01',NULL,2),(12,2,1.25,'2024-02-01','y',NULL),(13,NULL,9,'2024-01-05','z',4),(14,4,3,NULL,'x',5),(15,9,2,'2023-12-31','q',6),(16,4,3,'2024-03-01','x',7)
;;
CREATE INDEX o_at ON o (at)
;;
CREATE INDEX o_uid ON o (uid, total)
;;
CREATE TABLE e (k int, v text)
;;
CREATE TABLE k2 (a int, b int, c text, primary key (a, b))
;;
INSERT INTO k2 SELECT i % 5, i, 'c' || (i % 3) FROM generate_series(1, 40) i
;;
CREATE SEQUENCE s1
;;
SELECT u.id, o.id FROM u JOIN o ON o.uid = u.id ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u LEFT JOIN o ON o.uid = u.id ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u RIGHT JOIN o ON o.uid = u.id ORDER BY 2, 1
;;
SELECT u.id, o.id FROM u FULL JOIN o ON o.uid = u.id ORDER BY 2, 1
;;
SELECT u.id, o.id FROM u FULL JOIN o ON o.uid = u.id AND o.total > 4 ORDER BY 2, 1
;;
SELECT u.id, o.id FROM u FULL JOIN o ON o.uid > u.id ORDER BY 2, 1
;;
SELECT u.id, o.id FROM u FULL JOIN o ON true ORDER BY 2, 1
;;
SELECT u.id, o.id FROM u FULL JOIN o ON u.age > 26 AND o.uid = u.id ORDER BY 2, 1
;;
SELECT u.id, o.id FROM u LEFT JOIN o ON o.uid = u.id AND u.age > 26 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u LEFT JOIN o ON o.uid = u.id AND o.total > 4 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u LEFT JOIN o ON o.uid = u.id WHERE o.total > 4 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u LEFT JOIN o ON o.uid = u.id WHERE o.id IS NULL ORDER BY 1
;;
SELECT u.id, o.id FROM u LEFT JOIN o ON o.uid = u.id WHERE coalesce(o.total, 0) = 0 ORDER BY 1
;;
SELECT u.id, o.id FROM u RIGHT JOIN o ON o.uid = u.id WHERE u.age = 30 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u FULL JOIN o ON o.uid = u.id WHERE u.age = 30 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u FULL JOIN o ON o.uid = u.id WHERE o.total > 4 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u, o WHERE o.uid = u.id AND u.age = 30 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u CROSS JOIN o WHERE o.uid = u.id OR o.total = u.score ORDER BY 1, 2
;;
SELECT u.id, o.id, p.id FROM u JOIN o ON o.uid = u.id JOIN o p ON p.uid = u.id AND p.id > o.id ORDER BY 1, 2, 3
;;
SELECT u.id, o.id, p.id FROM u LEFT JOIN o ON o.uid = u.id LEFT JOIN o p ON p.uid = o.uid AND p.id > o.id ORDER BY 1, 2, 3
;;
SELECT a.id, b.id, c.id FROM u a LEFT JOIN (u b JOIN o c ON c.uid = b.id) ON b.age = a.age ORDER BY 1, 2, 3
;;
SELECT * FROM u JOIN (SELECT id, uid AS age FROM o) x USING (id) ORDER BY 1
;;
SELECT id, x.id, y.id, pg_typeof(id), pg_typeof(x.id), pg_typeof(y.id) FROM (SELECT 1 AS id) x RIGHT JOIN (SELECT 2.5 AS id) y USING (id)
;;
SELECT * FROM u NATURAL JOIN (SELECT id, 'z' AS z FROM u WHERE id < 3) w ORDER BY 1
;;
SELECT * FROM e NATURAL JOIN u
;;
SELECT * FROM u JOIN o USING (nope)
;;
SELECT x.id FROM u JOIN (SELECT 1::bigint AS id) v USING (id) AS x
;;
SELECT id FROM u JOIN o ON o.uid = u.id
;;
SELECT u.id FROM u LEFT JOIN o ON 'yes'
;;
SELECT u.id, g FROM u, generate_series(1, u.id) g WHERE u.id < 4 ORDER BY 1, 2
;;
SELECT u.id, g FROM u LEFT JOIN generate_series(1, u.id - 2) g ON true ORDER BY 1, 2
;;
SELECT u.id, x.n FROM u LEFT JOIN LATERAL (SELECT count(*) AS n FROM o WHERE o.uid = u.id) x ON true ORDER BY 1
;;
SELECT u.id, x.id, x.total FROM u LEFT JOIN LATERAL (SELECT o.id, o.total FROM o WHERE o.uid = u.id ORDER BY o.total DESC LIMIT 1) x ON true ORDER BY 1
;;
SELECT u.id, x.id FROM u JOIN LATERAL (SELECT o.id FROM o WHERE o.uid = u.id ORDER BY o.at LIMIT 1) x ON x.id > 10 ORDER BY 1
;;
SELECT u.id, x.id FROM u, LATERAL (SELECT o.id FROM o WHERE o.uid = u.id) x WHERE u.age = 30 ORDER BY 1, 2
;;
SELECT u.id, a, b FROM u, LATERAL (SELECT u.age * 2 AS a) y, LATERAL (SELECT y.a + 1 AS b) z ORDER BY 1
;;
SELECT j.id, e.value FROM (VALUES (1, '[1,2]'::jsonb), (2, '{"a":1}'::jsonb), (3, '[3]'::jsonb)) j(id, v), jsonb_array_elements(j.v) e WHERE jsonb_typeof(j.v) = 'array' ORDER BY 1, 2
;;
SELECT * FROM (VALUES (1,'a'),(2,'b')) v(n, t) WHERE n = 2
;;
SELECT * FROM (VALUES (1,'a'),(2,'b')) v(n, t, z)
;;
SELECT u.* FROM u AS u(x) WHERE x = 1
;;
SELECT count(*) FROM u a, u b, u c WHERE a.id = b.id AND b.id = c.id
;;
SELECT count(*) FROM u a, u b, u c WHERE a.age = b.age AND b.city = c.city AND c.id > 2
;;
SELECT a.id, b.id FROM u a JOIN u b ON a.age = b.age AND a.id < b.id ORDER BY 1, 2
;;
SELECT a.id, b.id FROM u a JOIN u b ON lower(a.city) = lower(b.city) AND a.id < b.id ORDER BY 1, 2
;;
SELECT a.id, b.id FROM u a JOIN u b ON a.id + 1 = b.id ORDER BY 1, 2
;;
SELECT a.id, b.id FROM u a LEFT JOIN u b ON a.id + 1 = b.id WHERE b.id IS NULL OR b.id > 4 ORDER BY 1, 2
;;
SELECT u.id, o.id FROM u JOIN o ON o.id = u.id * 5 ORDER BY 1
;;
SELECT u.id, o.id FROM u JOIN o ON u.score = o.total OR u.id = o.uid ORDER BY 1, 2
;;
SELECT u.id FROM u WHERE EXISTS (SELECT 1 FROM o WHERE o.uid = u.id) ORDER BY 1
;;
SELECT u.id FROM u WHERE NOT EXISTS (SELECT 1 FROM o WHERE o.uid = u.id) ORDER BY 1
;;
SELECT u.id FROM u WHERE EXISTS (SELECT count(*) FROM o WHERE o.uid = u.id) ORDER BY 1
;;
SELECT u.id FROM u WHERE EXISTS (SELECT 1 FROM o WHERE o.uid = u.id HAVING count(*) > 1) ORDER BY 1
;;
SELECT u.id FROM u WHERE EXISTS (SELECT 1 FROM o WHERE o.uid = u.id OFFSET 1) ORDER BY 1
;;
SELECT u.id FROM u WHERE EXISTS (SELECT 1 FROM o WHERE o.uid = u.id LIMIT 0) ORDER BY 1
;;
SELECT u.id FROM u WHERE EXISTS (SELECT generate_series(1, 0) FROM o) ORDER BY 1
;;
SELECT u.id FROM u WHERE u.id IN (SELECT o.uid FROM o WHERE o.total > u.score) ORDER BY 1
;;
SELECT u.id FROM u WHERE u.id NOT IN (SELECT o.uid FROM o WHERE o.uid IS NOT NULL) ORDER BY 1
;;
SELECT u.id FROM u WHERE u.id NOT IN (SELECT o.uid FROM o) ORDER BY 1
;;
SELECT u.id, (SELECT max(o.total) FROM o WHERE o.uid = u.id) FROM u ORDER BY 1
;;
SELECT u.id, (SELECT o.total FROM o WHERE o.uid = u.id) FROM u ORDER BY 1
;;
SELECT u.id, (SELECT o.total FROM o WHERE o.uid = u.id ORDER BY o.total LIMIT 1) FROM u ORDER BY 1
;;
SELECT u.id, (SELECT count(*) FROM o WHERE o.uid = u.id) AS n FROM u ORDER BY n DESC, u.id
;;
SELECT u.id FROM u ORDER BY (SELECT count(*) FROM o WHERE o.uid = u.id) DESC, id DESC
;;
SELECT u.id, 10 / (u.id - 3) FROM u JOIN o ON o.uid = u.id ORDER BY 1, 2
;;
SELECT u.id FROM u JOIN o ON o.uid = u.id WHERE 10 / (u.id - 9) < 0 ORDER BY 1
;;
SELECT u.ctid, o.ctid FROM u JOIN o ON o.uid = u.id ORDER BY u.id, o.id
;;
SELECT u, o FROM u JOIN o ON o.uid = u.id AND u.id = 2
;;
SELECT (u).name, (o).total FROM u JOIN o ON o.uid = u.id ORDER BY o.id
;;
SELECT x.a, y.b FROM (SELECT id AS a FROM u) x LEFT JOIN (SELECT uid AS b FROM o) y ON x.a = y.b ORDER BY 1, 2
;;
WITH a AS (SELECT * FROM u WHERE age = 30), b AS (SELECT * FROM o) SELECT a.id, b.id FROM a JOIN b ON b.uid = a.id ORDER BY 1, 2
;;
WITH a AS (SELECT * FROM u), b AS (SELECT a.id, a.age FROM a WHERE a.id > 2) SELECT a.id, b.age FROM b JOIN a USING (id) ORDER BY 1
;;
SELECT p.a, p.b, q.b FROM k2 p JOIN k2 q ON p.a = q.a AND p.b = q.b - 5 WHERE p.a = 2 ORDER BY 1, 2
;;
SELECT p.a, p.b FROM k2 p WHERE (p.a, p.b) IN ((1, 6), (2, 7), (3, 3), (9, 9)) ORDER BY 1, 2
;;
SELECT p.a, p.b FROM k2 p WHERE p.a = 1 AND p.b BETWEEN 10 AND 30 ORDER BY 1, 2
;;
SELECT p.a, p.b FROM k2 p WHERE (p.a, p.b) > (3, 20) ORDER BY 1, 2
;;
SELECT p.a, p.b FROM k2 p WHERE p.a = 1 OR p.b = 7 ORDER BY 1, 2
;;
SELECT p.a, p.b FROM k2 p WHERE p.a = ANY (ARRAY[1, 2]) AND p.b < 10 ORDER BY 1, 2
;;
SELECT p.a, p.b FROM k2 p WHERE p.a = ANY ('{1,4}') AND p.b < 10 ORDER BY 1, 2
;;
SELECT o.id FROM o WHERE o.at = '2024-01-03'
;;
SELECT o.id FROM o WHERE o.at > '2024-01-02' AND o.at <= '2024-02-01' ORDER BY o.at
;;
SELECT o.id FROM o WHERE o.uid = 1.0 ORDER BY 1
;;
SELECT o.id FROM o WHERE o.uid = 1.5 ORDER BY 1
;;
SELECT o.id FROM o WHERE o.qty = 70000
;;
SELECT o.id FROM o WHERE o.note = 'x' ORDER BY 1
;;
SELECT o.id FROM o WHERE o.note = 'x '
;;
SELECT o.id FROM o WHERE o.total = 3 ORDER BY 1
;;
SELECT o.id FROM o WHERE o.at = 'nonsense'
;;
SELECT o.id FROM o WHERE o.at = '2024-01-03 10:00'::timestamp
;;
SELECT o.id FROM o WHERE o.at = NULL
;;
SELECT o.id FROM o WHERE o.uid IS NULL
;;
SELECT x.id FROM u x WHERE x.id = (SELECT max(uid) FROM o WHERE uid < 9)
;;
SELECT x.id FROM u x WHERE x.age = (SELECT age FROM u WHERE id = 1) ORDER BY 1
;;
SELECT x.id FROM u x WHERE x.age > ALL (SELECT age FROM u WHERE id = 3) ORDER BY 1
;;
SELECT x.id FROM u x WHERE x.city = 'oslo' AND x.name LIKE 'd%'
;;
SELECT 1 FROM u WHERE false
;;
SELECT u.id FROM u WHERE NULL
;;
SELECT count(*) FROM u WHERE 1 = 1
;;
SELECT * FROM e
;;
SELECT * FROM e LEFT JOIN u ON u.id = e.k
;;
SELECT u.id, e.k FROM u LEFT JOIN e ON e.k = u.id ORDER BY 1
;;
SELECT u.id, e.k FROM e RIGHT JOIN u ON e.k = u.id ORDER BY 1
;;
SELECT c.relname, a.attname FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid WHERE c.relname = 'k2' AND a.attnum > 0 ORDER BY a.attnum
;;
SELECT t.table_name, c.column_name FROM information_schema.tables t JOIN information_schema.columns c ON c.table_name = t.table_name AND c.table_schema = t.table_schema WHERE t.table_schema = 'public' ORDER BY 1, c.ordinal_position
;;
SELECT * FROM s1, u WHERE u.id = 1
;;
SELECT x FROM generate_series(1, 3) x, generate_series(1, 2) y WHERE x > y ORDER BY 1
;;
SELECT * FROM generate_series(1, 2) WITH ORDINALITY AS t(a, b) JOIN u ON u.id = t.a ORDER BY 1
;;
SELECT * FROM ROWS FROM (generate_series(1, 2), generate_series(5, 7)) AS t(a, b) ORDER BY 2
;;
SELECT u.id, t.a FROM u JOIN unnest(ARRAY[1, 3]) t(a) ON t.a = u.id ORDER BY 1
;;
SELECT * FROM nope
;;
SELECT * FROM u, nope
