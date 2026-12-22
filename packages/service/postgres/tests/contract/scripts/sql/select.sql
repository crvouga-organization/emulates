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
SELECT id, 10 / (id - 3) FROM u LIMIT 2
;;
SELECT id, 10 / (id - 3) FROM u ORDER BY name LIMIT 2
;;
SELECT id FROM u ORDER BY id OFFSET 2 LIMIT 2
;;
SELECT 10 / (id - 3) FROM u OFFSET 3
;;
SELECT id FROM u ORDER BY id LIMIT -1
;;
SELECT id FROM u ORDER BY id OFFSET -1 LIMIT -1
;;
SELECT id FROM u ORDER BY id LIMIT NULL OFFSET NULL
;;
SELECT id FROM u ORDER BY id LIMIT 1.5
;;
SELECT id FROM u ORDER BY id LIMIT '2'
;;
SELECT id FROM u ORDER BY id LIMIT 'x'
;;
SELECT nope FROM u LIMIT -1
;;
SELECT id, age FROM u ORDER BY age FETCH FIRST 1 ROW WITH TIES
;;
SELECT age FROM u ORDER BY age FETCH FIRST 3 ROWS WITH TIES
;;
SELECT id FROM u ORDER BY age NULLS FIRST, id DESC
;;
SELECT id FROM u ORDER BY age DESC, id
;;
SELECT id FROM u ORDER BY age DESC NULLS LAST, id LIMIT 3
;;
SELECT id FROM o ORDER BY at LIMIT 3
;;
SELECT id FROM o ORDER BY at DESC LIMIT 3
;;
SELECT id FROM o ORDER BY at DESC NULLS LAST LIMIT 3
;;
SELECT id FROM o ORDER BY at NULLS FIRST LIMIT 3
;;
SELECT id FROM o WHERE at < '2024-01-05' ORDER BY at DESC LIMIT 2
;;
SELECT id FROM o WHERE (at < '2024-01-05' OR (at = '2024-01-05' AND id > 1)) ORDER BY at, id LIMIT 4
;;
SELECT id AS x, age AS x FROM u ORDER BY x
;;
SELECT id, id FROM u ORDER BY id LIMIT 2
;;
SELECT id AS name, age FROM u ORDER BY name LIMIT 3
;;
SELECT id AS name, age FROM u ORDER BY name || '' LIMIT 3
;;
SELECT id FROM u ORDER BY 2
;;
SELECT id FROM u ORDER BY 0
;;
SELECT id FROM u ORDER BY id + 0 DESC LIMIT 2
;;
SELECT -id AS id FROM u ORDER BY id
;;
SELECT -id AS id FROM u ORDER BY u.id LIMIT 2
;;
SELECT DISTINCT age FROM u ORDER BY age
;;
SELECT DISTINCT age FROM u ORDER BY age DESC LIMIT 2
;;
SELECT DISTINCT age + 1 FROM u ORDER BY age + 1
;;
SELECT DISTINCT lower(city) AS c FROM u ORDER BY c
;;
SELECT DISTINCT lower(city) AS c FROM u ORDER BY lower(city)
;;
SELECT DISTINCT score, score * 1.0 FROM u ORDER BY 1
;;
SELECT DISTINCT ON (age) age, id FROM u ORDER BY age, id DESC
;;
SELECT DISTINCT ON (city, age) city, age, id FROM u ORDER BY age, city, id DESC
;;
SELECT DISTINCT ON (1) age, id FROM u ORDER BY age, id DESC
;;
SELECT DISTINCT ON (age + 0) age, id FROM u ORDER BY age + 0, id
;;
SELECT DISTINCT ON (age) id FROM u ORDER BY age, id LIMIT 2
;;
SELECT nextval('s1'), id FROM u ORDER BY id LIMIT 2
;;
SELECT nextval('s1') - currval('s1'), id FROM u ORDER BY id OFFSET 1 LIMIT 2
;;
SELECT id FROM u WHERE nextval('s1') > 0 AND id < 3 ORDER BY id
;;
SELECT generate_series(1, 3) LIMIT 2
;;
SELECT id, generate_series(1, id) FROM u WHERE id < 4 ORDER BY id DESC, 2
;;
SELECT id, generate_series(1, id) AS g FROM u WHERE id < 4 ORDER BY g, id
;;
SELECT id, generate_series(1, 2) FROM u ORDER BY id LIMIT 3
;;
SELECT generate_series(1, 2), generate_series(1, 3)
;;
SELECT generate_series(1, 2) + 10 AS x, 'k'
;;
SELECT DISTINCT generate_series(1, 3) % 2 AS m ORDER BY m
;;
SELECT unnest(ARRAY[3, 1, 2]) AS x ORDER BY x DESC LIMIT 2
;;
SELECT count(*), generate_series(1, 2) FROM u
;;
SELECT 'a' AS x, NULL AS y, 1 AS z
;;
SELECT pg_typeof(x), pg_typeof(y) FROM (SELECT 'a' AS x, NULL AS y) q
;;
SELECT pg_typeof(x) FROM (SELECT CASE WHEN id > 3 THEN 1 ELSE 2.5 END AS x FROM u) q LIMIT 1
;;
SELECT x FROM (SELECT CASE WHEN id > 3 THEN 1 ELSE 2.5 END AS x FROM u) q ORDER BY x
;;
SELECT (SELECT id FROM u WHERE id = 99), (SELECT count(*) FROM u), EXISTS (SELECT 1 FROM u)
;;
SELECT (SELECT 1 UNION SELECT 2)
;;
SELECT (SELECT 1, 2)
;;
SELECT (SELECT id FROM u)
;;
SELECT ARRAY(SELECT id FROM u ORDER BY id DESC)
;;
SELECT CASE WHEN id = 1 THEN 'one' ELSE name END, (SELECT 'x' AS k), (SELECT 1 + 1), (VALUES (5)), CASE WHEN true THEN 1 END, CASE WHEN true THEN 1 ELSE id END FROM u WHERE id = 1
;;
SELECT * FROM (SELECT * FROM u ORDER BY id DESC LIMIT 3) q ORDER BY id
;;
SELECT q.* FROM (SELECT id, name FROM u) q(a, b) ORDER BY a LIMIT 1
;;
SELECT *, id AS again FROM u WHERE id = 1
;;
SELECT v.* FROM u
;;
SELECT FROM u
;;
SELECT id FROM u WHERE id
;;
SELECT id FROM u WHERE name
;;
SELECT id, name || 5 FROM u ORDER BY id LIMIT 1
;;
SELECT id FROM u ORDER BY score * 2 DESC NULLS LAST, 1 LIMIT 2
;;
SELECT id FROM u ORDER BY city COLLATE "C", id LIMIT 3
;;
SELECT city FROM u ORDER BY city DESC NULLS LAST, id LIMIT 3
;;
SELECT id FROM u WHERE id IN (1, 2, NULL) ORDER BY id
;;
SELECT id FROM u WHERE id NOT IN (1, 2, NULL)
;;
SELECT u FROM u ORDER BY id LIMIT 1
;;
SELECT row_to_json(u) FROM u ORDER BY id LIMIT 1
;;
SELECT to_jsonb(q) FROM (SELECT id, name FROM u ORDER BY id LIMIT 2) q
;;
SELECT id FROM u FOR UPDATE
;;
SELECT id, (SELECT x.id FROM u x WHERE x.id > u.id ORDER BY x.id LIMIT 1) AS nxt FROM u ORDER BY id
;;
SELECT id, (SELECT x.id FROM u x WHERE x.id > u.id ORDER BY x.id LIMIT 1 OFFSET 1) AS nxt FROM u ORDER BY id
;;
SELECT id, (SELECT sum(x.id) FROM u x WHERE x.id <= u.id) AS running FROM u ORDER BY id
;;
SELECT id, ARRAY(SELECT o.id FROM o WHERE o.uid = u.id ORDER BY o.id) FROM u ORDER BY id
;;
SELECT id, (SELECT string_agg(o.note, ',' ORDER BY o.id) FROM o WHERE o.uid = u.id) FROM u ORDER BY id
;;
SELECT TABLE_NAME FROM information_schema.tables WHERE table_name = 'u'
;;
TABLE u ORDER BY id LIMIT 1
;;
VALUES (1, 'a'), (2, 'b') ORDER BY 1 DESC LIMIT 1
;;
VALUES (1, 'a'), (2.5, NULL)
;;
VALUES (1), ('a')
;;
VALUES (1), (2, 3)
;;
SELECT pg_typeof(column1), column1 FROM (VALUES (1), (2.5)) v
;;
SELECT pg_typeof(column1) FROM (VALUES ('1'), (2)) v
