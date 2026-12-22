CREATE TABLE t (id int primary key, i int, n numeric, s text, j jsonb, f float8, b bool);
;;
INSERT INTO t VALUES (1, 1, 1.5, 'a', '{"a":1}', 0.5, true), (2, NULL, 2.5, 'b', NULL, NULL, false), (3, 3, NULL, NULL, '[1]', 2, NULL);
;;
CREATE SEQUENCE q;
;;
SELECT coalesce(i, 2.5) AS x FROM t WHERE id = 1
;;
SELECT coalesce(i, 2.5) AS x FROM t ORDER BY id
;;
SELECT coalesce(i, 2.5) AS x FROM t ORDER BY id LIMIT 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE 2.5 END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE 2.5 END AS x FROM t WHERE id = 2
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE 2.5 END AS x FROM t WHERE id > 5
;;
SELECT CASE WHEN id > 5 THEN 2.5 ELSE 1 END AS x FROM t WHERE id > 5
;;
SELECT CASE WHEN id = 1 THEN i ELSE f END AS x FROM t WHERE id = 1
;;
SELECT CASE id WHEN 1 THEN i WHEN 2 THEN n ELSE f END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN NULL ELSE i END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 'x' ELSE s END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 'x' END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN (SELECT 1) ELSE (SELECT 2.5) END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE abs(n) END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE i + n END AS x FROM t WHERE id = 1
;;
SELECT coalesce(NULL, i, f) AS x FROM t WHERE id = 1
;;
SELECT coalesce((SELECT max(i) FROM t), 0.5) AS x
;;
SELECT coalesce(s, 1) AS x FROM t WHERE id = 1
;;
SELECT coalesce(s, 'zz') AS x FROM t WHERE id = 3
;;
SELECT nullif(i, 1.0) AS x FROM t ORDER BY id
;;
SELECT greatest(i, n) AS x, least(i, 0.5) AS y FROM t ORDER BY id
;;
SELECT coalesce(i, 'nope') AS x FROM t WHERE id = 1
;;
SELECT coalesce(i, '7') AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN true THEN 1 ELSE 1/0 END AS x
;;
SELECT coalesce(id, 1/i) AS x FROM t WHERE id = 1
;;
SELECT nextval('q') AS x FROM t WHERE false
;;
SELECT nextval('q') AS x
;;
SELECT nextval('q') AS x FROM t ORDER BY id LIMIT 1
;;
SELECT CASE WHEN id = 99 THEN nextval('q') ELSE 0 END AS x FROM t WHERE id = 1
;;
SELECT id FROM t WHERE id = 1 OR nextval('q') > 0 ORDER BY id
;;
SELECT sum(i) FILTER (WHERE id > 5) AS x FROM t
;;
SELECT id, coalesce(sum(i), 0) AS x, coalesce(sum(n), 0) AS y, coalesce(sum(f), 0) AS z FROM t GROUP BY id ORDER BY id
;;
SELECT array_agg(i ORDER BY id) AS x FROM t
;;
SELECT coalesce(array_agg(i) FILTER (WHERE id > 5), '{}') AS x FROM t
;;
SELECT coalesce(j, '{}'::jsonb) AS x, coalesce(j, '[]') AS y FROM t WHERE id = 2
;;
SELECT CASE WHEN b THEN j ELSE '{}' END AS x FROM t ORDER BY id
;;
SELECT CASE WHEN id = 1 THEN now() - now() ELSE interval '1 day' END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN '2020-01-01' ELSE date '2021-01-01' END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE 'x' END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN i ELSE s END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN id ELSE b END AS x FROM t WHERE id = 1
;;
SELECT coalesce(b, id) AS x FROM t WHERE id = 1
;;
SELECT 1 AS x UNION ALL SELECT 2.5 ORDER BY 1 LIMIT 1
;;
SELECT x FROM (SELECT CASE WHEN id = 1 THEN 1 ELSE 2.5 END AS x FROM t) q ORDER BY x LIMIT 1
;;
SELECT CASE WHEN id < 3 THEN 1::int8 ELSE 1::int2 END AS x FROM t ORDER BY id
;;
SELECT CASE WHEN id < 3 THEN 'a'::varchar(5) ELSE 'b'::text END AS x FROM t ORDER BY id
;;
SELECT CASE WHEN id = 1 THEN ARRAY[1] ELSE ARRAY[2.5] END AS x FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE NULL END + 0.5 AS x FROM t ORDER BY id
