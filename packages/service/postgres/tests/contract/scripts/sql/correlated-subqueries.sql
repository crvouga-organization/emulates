CREATE TABLE p (id int primary key, t text, n numeric, c varchar(5));
;;
CREATE TABLE q (id bigint, pid int, t text, n int, d date);
;;
INSERT INTO p VALUES (1,'a',1.0,'a'),(2,'b',2.5,'b'),(3,NULL,3,'c'),(4,'d',NULL,'d');
;;
INSERT INTO q VALUES (1,1,'a',1,'2024-01-01'),(2,1,'b',2,'2024-01-02'),(3,2,'a',3,NULL),(4,NULL,'d',NULL,'2024-01-04'),(5,3,NULL,3,'2024-01-05');
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT string_agg(t, ',' ORDER BY id) FROM q WHERE pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.n = p.n) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.id = p.n) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.t = p.c) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.t = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE id = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE id = id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.id = 4 / (p.id - 2)) FROM p WHERE p.id <> 2 ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.id = 4 / (p.id - 2)) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a JOIN q b ON a.t = b.t WHERE a.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a LEFT JOIN q b ON a.id = b.pid WHERE b.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a LEFT JOIN q b ON a.id = b.pid WHERE a.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a RIGHT JOIN q b ON a.id = b.pid WHERE a.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a FULL JOIN q b ON a.id = b.pid WHERE a.pid = p.id OR b.id = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a FULL JOIN q b ON a.id = b.pid WHERE a.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a, q b WHERE a.pid = p.id AND b.id = a.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a JOIN q b USING (id) WHERE a.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q a NATURAL JOIN q b WHERE a.pid = p.id) FROM p ORDER BY 1
;;
SELECT p.id, x.* FROM p LEFT JOIN LATERAL (SELECT q.id AS qid, q.t FROM q WHERE q.pid = p.id ORDER BY q.id DESC LIMIT 1) x ON true ORDER BY 1
;;
SELECT p.id, x.* FROM p, LATERAL (SELECT q.id AS qid, p.t FROM q WHERE q.pid = p.id AND q.t = 'a') x ORDER BY 1, 2
;;
WITH w AS (SELECT * FROM q) SELECT p.id, (SELECT count(*) FROM w WHERE w.pid = p.id) FROM p ORDER BY 1
;;
WITH w AS (SELECT n::numeric AS n FROM q) SELECT p.id, (SELECT count(*) FROM w WHERE w.n = p.n) FROM p ORDER BY 1
;;
WITH RECURSIVE r AS (SELECT 1 AS k UNION ALL SELECT k + 1 FROM r WHERE k < 4) SELECT k, (SELECT max(t) FROM q WHERE pid = k) FROM r ORDER BY 1
;;
UPDATE q SET n = (SELECT count(*) FROM q z WHERE z.pid = q.pid) WHERE id < 4 RETURNING id, n
;;
WITH u AS (UPDATE q SET pid = 4 WHERE id = 1 RETURNING id) SELECT p.id, (SELECT count(*) FROM q WHERE q.pid = p.id) FROM p, u ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.pid = p.id) FROM p ORDER BY 1
;;
DELETE FROM p WHERE (SELECT count(*) FROM q WHERE q.pid = p.id) = 0 RETURNING id
;;
SELECT p.id, (SELECT q FROM q WHERE q.pid = p.id AND q.id > 1 LIMIT 1) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q AS q2(a, b) WHERE q2.b = p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM q WHERE q.d = '2024-01-0' || p.id) FROM p ORDER BY 1
;;
SELECT p.id, (SELECT count(*) FROM p p2, q WHERE q.pid = p.id AND p2.id = p.id) FROM p ORDER BY 1
;;
SELECT 1/0 FROM q LIMIT 0
;;
SELECT id FROM q LIMIT -1
;;
SELECT id FROM q LIMIT 2 OFFSET -1
;;
SELECT id, avg(n) OVER (PARTITION BY pid), max(t) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING), json_agg(id) OVER (ORDER BY id), jsonb_agg(id) OVER (PARTITION BY pid) FROM q ORDER BY id
;;
SELECT id, first_value(id) OVER w, last_value(id) OVER w, nth_value(id, 2) OVER w FROM q WINDOW w AS (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE CURRENT ROW) ORDER BY id
;;
SELECT id, first_value(id) OVER w, last_value(id) OVER w, nth_value(id, 2) OVER w FROM q WINDOW w AS (PARTITION BY pid ORDER BY id) ORDER BY id
;;
SELECT id, last_value(id) OVER (ORDER BY pid), sum(id) OVER (ORDER BY pid GROUPS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE TIES), sum(id) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM q ORDER BY id
