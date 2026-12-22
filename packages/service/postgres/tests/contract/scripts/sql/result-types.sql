CREATE TABLE t (id int primary key, i int, n numeric, s text, j jsonb, f float8, b bool);
;;
INSERT INTO t VALUES (1, 1, 1.5, 'a', '{"a":1}', 0.5, true), (2, NULL, 2.5, 'b', NULL, NULL, false), (3, 3, NULL, NULL, '[1]', 2, NULL);
;;
CREATE SEQUENCE q;
;;
SELECT pg_typeof(coalesce(i, 2.5)) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(coalesce(i, 2.5)) AS x FROM t ORDER BY id
;;
SELECT pg_typeof(coalesce(i, 2.5)) AS x FROM t ORDER BY id LIMIT 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE 2.5 END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE 2.5 END) AS x FROM t WHERE id = 2
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE 2.5 END) AS x FROM t WHERE id > 5
;;
SELECT pg_typeof(CASE WHEN id > 5 THEN 2.5 ELSE 1 END) AS x FROM t WHERE id > 5
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN i ELSE f END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE id WHEN 1 THEN i WHEN 2 THEN n ELSE f END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN NULL ELSE i END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 'x' ELSE s END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 'x' END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN (SELECT 1) ELSE (SELECT 2.5) END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE abs(n) END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE i + n END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(coalesce(NULL, i, f)) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(coalesce((SELECT max(i) FROM t), 0.5)) AS x
;;
SELECT pg_typeof(coalesce(s, 1)) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(coalesce(s, 'zz')) AS x FROM t WHERE id = 3
;;
SELECT pg_typeof(nullif(i, 1.0)) AS x FROM t ORDER BY id
;;
SELECT pg_typeof(coalesce(i, 'nope')) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(coalesce(i, '7')) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN true THEN 1 ELSE 1/0 END) AS x
;;
SELECT pg_typeof(coalesce(id, 1/i)) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(sum(i) FILTER (WHERE id > 5)) AS x FROM t
;;
SELECT pg_typeof(array_agg(i ORDER BY id)) AS x FROM t
;;
SELECT pg_typeof(coalesce(array_agg(i) FILTER (WHERE id > 5), '{}')) AS x FROM t
;;
SELECT pg_typeof(CASE WHEN b THEN j ELSE '{}' END) AS x FROM t ORDER BY id
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN now() - now() ELSE interval '1 day' END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN '2020-01-01' ELSE date '2021-01-01' END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE 'x' END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN i ELSE s END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN id ELSE b END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(coalesce(b, id)) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id < 3 THEN 1::int8 ELSE 1::int2 END) AS x FROM t ORDER BY id
;;
SELECT pg_typeof(CASE WHEN id < 3 THEN 'a'::varchar(5) ELSE 'b'::text END) AS x FROM t ORDER BY id
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN ARRAY[1] ELSE ARRAY[2.5] END) AS x FROM t WHERE id = 1
;;
SELECT pg_typeof(CASE WHEN id = 1 THEN 1 ELSE NULL END + 0.5) AS x FROM t ORDER BY id
