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
SELECT id, row_number() OVER (ORDER BY age, id) FROM u ORDER BY id
;;
SELECT id, rank() OVER (ORDER BY age), dense_rank() OVER (ORDER BY age), percent_rank() OVER (ORDER BY age), cume_dist() OVER (ORDER BY age) FROM u ORDER BY id
;;
SELECT id, ntile(4) OVER (ORDER BY id), ntile(NULL) OVER (ORDER BY id) FROM u ORDER BY id
;;
SELECT id, first_value(name) OVER (PARTITION BY age ORDER BY id), last_value(name) OVER (PARTITION BY age ORDER BY id), nth_value(name, 2) OVER (PARTITION BY age ORDER BY id) FROM u ORDER BY id
;;
SELECT id, last_value(name) OVER (PARTITION BY age ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY id), sum(id) OVER (ORDER BY age), sum(id) OVER (PARTITION BY city), count(*) OVER () FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING), avg(id) OVER (ORDER BY id ROWS 2 PRECEDING) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY id ROWS BETWEEN 1 FOLLOWING AND 2 FOLLOWING), count(*) OVER (ORDER BY id ROWS BETWEEN 3 PRECEDING AND 2 PRECEDING) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY age RANGE BETWEEN 5 PRECEDING AND CURRENT ROW), count(*) OVER (ORDER BY age RANGE BETWEEN CURRENT ROW AND 11 FOLLOWING) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY age DESC RANGE BETWEEN 5 PRECEDING AND 5 FOLLOWING) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY age GROUPS BETWEEN 1 PRECEDING AND 1 FOLLOWING), count(*) OVER (ORDER BY age GROUPS BETWEEN 1 FOLLOWING AND 1 FOLLOWING) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY age ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING EXCLUDE CURRENT ROW), sum(id) OVER (ORDER BY age RANGE UNBOUNDED PRECEDING EXCLUDE GROUP), sum(id) OVER (ORDER BY age RANGE UNBOUNDED PRECEDING EXCLUDE TIES) FROM u ORDER BY id
;;
SELECT id, first_value(id) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE CURRENT ROW), nth_value(id, 2) OVER (ORDER BY id ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE CURRENT ROW) FROM u ORDER BY id
;;
SELECT id, min(age) OVER w, max(age) OVER w, array_agg(id) OVER w, string_agg(name, ',') OVER w FROM u WINDOW w AS (ORDER BY id) ORDER BY id
;;
SELECT id, sum(id) FILTER (WHERE age > 26) OVER (ORDER BY id) FROM u ORDER BY id
;;
SELECT id, row_number() OVER (PARTITION BY city ORDER BY id DESC) AS r FROM u ORDER BY city, r
;;
SELECT * FROM (SELECT id, city, row_number() OVER (PARTITION BY city ORDER BY id) AS r FROM u) q WHERE r = 1 ORDER BY id
;;
SELECT id, sum(sum(total)) OVER (ORDER BY id) FROM o GROUP BY id ORDER BY id LIMIT 3
;;
SELECT id, count(*) OVER (ORDER BY id) FROM u ORDER BY id LIMIT 2
;;
SELECT id FROM u ORDER BY row_number() OVER (ORDER BY id DESC) LIMIT 2
;;
SELECT pg_typeof(row_number() OVER ()), pg_typeof(sum(id) OVER ()), pg_typeof(lag(name) OVER ()), pg_typeof(ntile(2) OVER ()) FROM u LIMIT 1
;;
SELECT id, sum(id) OVER w FROM u WINDOW w AS (PARTITION BY city ORDER BY id), v AS (w) ORDER BY id
;;
SELECT id, sum(id) OVER (w ORDER BY id) FROM u WINDOW w AS (PARTITION BY city) ORDER BY id
;;
SELECT id, sum(id) OVER nope FROM u
;;
SELECT id, row_number() OVER (ORDER BY city COLLATE "C" DESC NULLS LAST, id) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY age RANGE BETWEEN 5 PRECEDING AND CURRENT ROW EXCLUDE NO OTHERS) FROM u ORDER BY id
;;
SELECT id, sum(id) OVER (ORDER BY id ROWS -1 PRECEDING) FROM u
;;
SELECT id, sum(id) OVER (ORDER BY id, age RANGE 1 PRECEDING) FROM u
;;
SELECT id, sum(id) OVER (RANGE 1 PRECEDING) FROM u
;;
SELECT nth_value(id, 0) OVER () FROM u
;;
SELECT ntile(0) OVER () FROM u
;;
SELECT lag(id, 1, 'x') OVER () FROM u
;;
SELECT id, avg(score) OVER (PARTITION BY age ORDER BY id) FROM u ORDER BY id
;;
SELECT id, bool_and(age > 26) OVER (ORDER BY id), json_agg(id) OVER (ORDER BY id) FROM u WHERE id < 4 ORDER BY id
;;
SELECT sum(id) OVER (PARTITION BY age ORDER BY id), sum(id) OVER (PARTITION BY age ORDER BY id DESC) FROM u ORDER BY id
