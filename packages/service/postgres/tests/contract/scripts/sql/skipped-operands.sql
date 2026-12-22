CREATE TABLE t (id int PRIMARY KEY, x int, s text)
;;
INSERT INTO t VALUES (1, 0, 'a'), (2, 5, '7'), (3, NULL, 'b')
;;
SELECT id FROM t WHERE x <> 0 AND 10 / x > 1 ORDER BY id
;;
SELECT id FROM t WHERE x = 0 OR 10 / x > 1 ORDER BY id
;;
SELECT id FROM t WHERE id = 2 AND s::int = 7
;;
SELECT id FROM t WHERE s::int = 7 AND id = 2
;;
SELECT id, x <> 0 AND 10 / x > 1 AS ok FROM t ORDER BY id
;;
SELECT id FROM t WHERE false AND 1
;;
SELECT false AND 1
;;
SELECT id FROM t WHERE id = 1 AND s
;;
SELECT id FROM t WHERE 1 / x = 1 AND id = 2
;;
SELECT 1 / x FROM t WHERE x IS NOT NULL LIMIT 1
