CREATE TABLE t (id int primary key, x int, s text, v varchar(5), d date, b boolean, j jsonb)
;;
INSERT INTO t VALUES (1, 0, 'a', 'v1', '2024-01-01', true, '{"a":1}'), (2, 5, 'b', 'v2', '2024-06-01', false, '[1]'), (3, NULL, NULL, NULL, NULL, NULL, NULL)
;;
SELECT id FROM t WHERE 1::bool
;;
SELECT id FROM t WHERE x::bool ORDER BY id
;;
SELECT false AND 5
;;
SELECT true OR 5
;;
SELECT false AND 1/0 > 1
;;
SELECT id FROM t WHERE false AND 1/0 > 1
;;
SELECT id FROM t WHERE x IS NOT NULL AND nope = 1
;;
SELECT id FROM t WHERE x = 'abc' AND id > 5
;;
SELECT id FROM t WHERE id > 5 AND x = 'abc'
;;
SELECT id, x BETWEEN 1 AND 10/nullif(x,0) AS k FROM t ORDER BY id
;;
SELECT id, x BETWEEN 1 AND 10/x AS k FROM t WHERE id < 3 ORDER BY id
;;
SELECT id, x NOT BETWEEN 1 AND 10/x AS k FROM t WHERE id < 3 ORDER BY id
;;
SELECT 5 BETWEEN 9 AND true
;;
SELECT 5 BETWEEN SYMMETRIC '9' AND '1'
;;
SELECT 5 BETWEEN SYMMETRIC '10' AND '9', 5 BETWEEN SYMMETRIC '9' AND '10', 9 BETWEEN SYMMETRIC '10' AND '9'
;;
SELECT (1,NULL) IN ((1,2),(3,4)), (1,2) IN ((1,2),(3,NULL)), (5,NULL) IN ((1,2),(3,4)), (1,NULL::int) IN ((1,2),(3,4))
;;
SELECT id FROM t WHERE (id, x) IN ((1,0),(2,5),(3,NULL)) ORDER BY id
;;
SELECT id FROM t WHERE (id, x) NOT IN ((1,0),(2,6),(4,NULL)) ORDER BY id
;;
SELECT id FROM t WHERE x IN (0, 2.5, '5') ORDER BY id
;;
SELECT id FROM t WHERE x NOT IN (0, NULL) ORDER BY id
;;
SELECT id FROM t WHERE x IN (1, 'abc') ORDER BY id
;;
SELECT id FROM t WHERE id IN (1,2,3,4,5,6,7,8,9,10,'11',12.0, 2.5) ORDER BY id
;;
SELECT id FROM t WHERE id NOT IN (1,4,5,6,7,8,9,10,'11',12.0, 2.5) ORDER BY id
;;
SELECT id FROM t WHERE id NOT IN (1,4,5,6,7,8,9,10,'11',12.0, 2.5, NULL) ORDER BY id
;;
SELECT id FROM t WHERE s IN ('a','c','d','e','f','g','h','i','j') ORDER BY id
;;
SELECT id FROM t WHERE x = ANY(ARRAY[0,1,2,3,4,5,6,7,8,9]) ORDER BY id
;;
SELECT id FROM t WHERE x <> ALL(ARRAY[0,1,2,3,4,6,7,8,9]) ORDER BY id
;;
SELECT id FROM t WHERE x <> ALL(ARRAY[0,1,2,3,4,6,7,8,9,NULL]) ORDER BY id
;;
SELECT id FROM t WHERE x = ANY('{0,1,2,3,4,5,6,7,8,9}') ORDER BY id
;;
SELECT id FROM t WHERE x > ANY('{0,1,2}') ORDER BY id
;;
SELECT id FROM t WHERE x < ALL('{1,2}') ORDER BY id
;;
SELECT id FROM t WHERE x <> ANY('{0}') ORDER BY id
;;
SELECT id FROM t WHERE s LIKE ANY(ARRAY['a%','c%']) ORDER BY id
;;
SELECT id FROM t WHERE x = ALL('{}') ORDER BY id
;;
SELECT 'a%b' LIKE 'a\%b', 'a\xb' LIKE 'a\%b' ESCAPE '', 'a%b' LIKE 'a#%b' ESCAPE '#', 'axb' LIKE 'a#%b' ESCAPE '#'
;;
SELECT 'abc' LIKE 'a%' ESCAPE 'xy'
;;
SELECT 'abc' SIMILAR TO '(a|b)%', 'abc' NOT SIMILAR TO 'x%'
;;
SELECT '\x616263'::bytea LIKE '\x6125'::bytea, '\x616263'::bytea LIKE 'a%'
;;
SELECT x IS DISTINCT FROM 5, x IS NOT DISTINCT FROM NULL, s IS DISTINCT FROM 'a', x IS DISTINCT FROM '5' FROM t ORDER BY id
;;
SELECT x IS DISTINCT FROM 'abc' FROM t
;;
SELECT x IS DISTINCT FROM true FROM t
;;
SELECT CASE x WHEN 0 THEN 'zero' WHEN '5' THEN 'five' ELSE s END FROM t ORDER BY id
;;
SELECT CASE x WHEN 'abc' THEN 1 END FROM t
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE nosuch(1) END FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE nosuch END FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE (SELECT 1 FROM nosuch) END FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN 1 ELSE CASE WHEN id THEN 2 END END FROM t
;;
SELECT CASE WHEN id = 1 THEN 'a' ELSE current_setting('no.such') END FROM t WHERE id = 1
;;
SELECT CASE WHEN id = 1 THEN true ELSE has_table_privilege('nosuch', 'SELECT') END FROM t WHERE id = 1
;;
SELECT id FROM t WHERE CASE WHEN x = 0 THEN 1 ELSE 2 END
;;
SELECT id FROM t WHERE CASE WHEN x <> 0 THEN 10 / x > 1 ELSE false END ORDER BY id
;;
SELECT id FROM t WHERE coalesce(x, 0) <> 0 AND 10 / coalesce(x, 0) > 1 ORDER BY id
;;
SELECT id FROM t WHERE NOT (x = 0 OR 10 / x < 1) ORDER BY id
;;
SELECT id, (j IS NOT NULL AND jsonb_typeof(j) = 'array' AND jsonb_array_length(j) > 0) AS k FROM t ORDER BY id
;;
SELECT id, jsonb_typeof(j) = 'array' OR (j->>'a')::int = 1 AS k FROM t ORDER BY id
;;
SELECT greatest(1, 2.5, x), least('a', s), greatest(NULL, NULL), least(d, '2024-03-01') FROM t ORDER BY id
;;
SELECT pg_typeof(greatest(1, 2.5)), pg_typeof(least(1::int2, 5::int8)), pg_typeof(greatest(NULL, NULL)), pg_typeof(least(d, '2024-03-01')) FROM t WHERE id = 1
;;
SELECT greatest(1, 'a'::text)
;;
SELECT pg_typeof(nullif(1, 2.0)), pg_typeof(nullif('a'::varchar, 'b')), pg_typeof(nullif(1::int2, 1::int8)), pg_typeof(nullif('x', 'y')), pg_typeof(nullif(1.5, 2::float8)), pg_typeof(nullif(1::float4, 2::float8)), pg_typeof(nullif(1, 2::float4))
;;
SELECT nullif(x, 0), nullif(s, 'a'), nullif(x, '5') FROM t ORDER BY id
;;
SELECT nullif(x, 'abc') FROM t
;;
SELECT coalesce(x, 'abc') FROM t WHERE x IS NOT NULL
;;
SELECT coalesce(NULL, NULL), pg_typeof(coalesce(NULL, NULL)), coalesce(j, '{}') FROM t ORDER BY id
;;
SELECT coalesce(s, x) FROM t
;;
SELECT coalesce(v, s), pg_typeof(coalesce(v, s)), pg_typeof(coalesce(s, v)), pg_typeof(CASE WHEN b THEN v ELSE s END), pg_typeof(CASE WHEN b THEN s ELSE v END) FROM t ORDER BY id
;;
SELECT pg_typeof(coalesce(d, now())), pg_typeof(coalesce(d, '2020-01-01 10:00')) FROM t WHERE id = 1
;;
SELECT id FROM t WHERE b AND NOT b OR b IS NULL ORDER BY id
;;
SELECT id FROM t WHERE s < 'b' COLLATE "C" ORDER BY id
;;
SELECT count(*) FROM t WHERE random() >= 0 AND random() < 1
