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
SELECT count(*), count(age), sum(age), min(name), max(score), avg(age) FROM u
;;
SELECT count(*), sum(age), max(id), min(id) FROM u WHERE false
;;
SELECT count(*) + 1, coalesce(sum(age), 0), 'k' FROM u WHERE id > 100
;;
SELECT max(id), min(id) FROM o
;;
SELECT max(at), min(at), count(*) FROM o
;;
SELECT max(note), min(note) FROM o
;;
SELECT age, count(*) FROM u GROUP BY age ORDER BY age
;;
SELECT age, count(*) FROM u GROUP BY 1 ORDER BY 2 DESC, 1
;;
SELECT age, count(*) AS n FROM u GROUP BY age HAVING count(*) > 1 ORDER BY n, age
;;
SELECT age, count(*) FROM u GROUP BY age ORDER BY count(*) DESC, age LIMIT 1
;;
SELECT age + 1 AS a, count(*) FROM u GROUP BY a ORDER BY a
;;
SELECT age + 1, count(*) FROM u GROUP BY age + 1 ORDER BY age + 1
;;
SELECT (age + 1) * 2, count(*) FROM u GROUP BY age + 1 ORDER BY 1
;;
SELECT age, city FROM u GROUP BY age
;;
SELECT id, name, count(*) FROM u GROUP BY id ORDER BY id LIMIT 2
;;
SELECT u.id, u.name, count(o.id) FROM u LEFT JOIN o ON o.uid = u.id GROUP BY u.id ORDER BY 3 DESC, 1
;;
SELECT u.*, count(o.id) FROM u LEFT JOIN o ON o.uid = u.id GROUP BY u.id ORDER BY u.id LIMIT 2
;;
SELECT * FROM u GROUP BY age
;;
SELECT name FROM u GROUP BY nope
;;
SELECT nope, count(*) FROM u
;;
SELECT id, count(*) FROM u
;;
SELECT count(*) FROM u ORDER BY id
;;
SELECT count(*) FROM u HAVING count(*) > 100
;;
SELECT 1 FROM u HAVING true
;;
SELECT 1 FROM u HAVING false
;;
SELECT id FROM u HAVING true
;;
SELECT count(*) FROM u HAVING 1
;;
SELECT age FROM u GROUP BY age HAVING age > 26 ORDER BY 1
;;
SELECT city, age, count(*) FROM u GROUP BY ROLLUP (city, age) ORDER BY city NULLS LAST, age NULLS LAST, 3
;;
SELECT city, age, count(*), grouping(city), grouping(city, age) FROM u GROUP BY CUBE (city, age) ORDER BY 4, 5, city NULLS LAST, age NULLS LAST
;;
SELECT city, count(*) FROM u GROUP BY GROUPING SETS ((city), ()) ORDER BY 2 DESC, 1
;;
SELECT city, age, count(*) FROM u GROUP BY GROUPING SETS ((city), (age), ()) ORDER BY 1, 2, 3
;;
SELECT city, count(*) FROM u WHERE false GROUP BY ROLLUP (city)
;;
SELECT city, count(*) FROM u WHERE false GROUP BY city
;;
SELECT city, (SELECT u.city || '!') AS c FROM u GROUP BY city ORDER BY city
;;
SELECT city, (SELECT max(u.age)) AS c FROM u GROUP BY city ORDER BY city
;;
SELECT (SELECT count(u.id)) FROM u
;;
SELECT count(DISTINCT age), count(DISTINCT city) FROM u
;;
SELECT sum(DISTINCT age), string_agg(DISTINCT city, ',' ORDER BY city DESC) FROM u
;;
SELECT string_agg(name, ',' ORDER BY id DESC), array_agg(age ORDER BY age NULLS FIRST) FROM u
;;
SELECT string_agg(name, '-') FROM (SELECT name FROM u ORDER BY name DESC) q
;;
SELECT count(*) FILTER (WHERE age > 26), sum(id) FILTER (WHERE false) FROM u
;;
SELECT bool_and(id > 0), bool_or(age > 100), every(age > 26), bit_or(id) FROM u
;;
SELECT json_agg(name ORDER BY id), jsonb_object_agg(id, name) FROM u WHERE id < 3
;;
SELECT array_agg(id) FROM u WHERE false
;;
SELECT array_agg(ARRAY[id, age] ORDER BY id) FROM u WHERE age IS NOT NULL
;;
SELECT pg_typeof(sum(age)), pg_typeof(sum(id::bigint)), pg_typeof(avg(age)), pg_typeof(max(score)), pg_typeof(count(*)), pg_typeof(sum(score)) FROM u WHERE false
;;
SELECT sum(x), pg_typeof(sum(x)) FROM (VALUES (1), (2.5)) v(x)
;;
SELECT age, sum(sum(id)) OVER () FROM u GROUP BY age ORDER BY age
;;
SELECT age, rank() OVER (ORDER BY count(*) DESC) AS r FROM u GROUP BY age ORDER BY r, age
;;
SELECT DISTINCT count(*) FROM u GROUP BY age ORDER BY 1
;;
SELECT age, count(*) FROM u GROUP BY age, age ORDER BY 1
;;
SELECT x.age, count(*) FROM u x JOIN u y ON x.age = y.age GROUP BY x.age ORDER BY 1
;;
SELECT date_trunc('month', at) AS m, count(*), sum(total) FROM o GROUP BY m ORDER BY m
;;
SELECT CASE WHEN age > 26 THEN 'old' ELSE 'young' END AS k, count(*) FROM u GROUP BY k ORDER BY k
;;
SELECT CASE WHEN age > 26 THEN age ELSE 0 END, count(*) FROM u GROUP BY age ORDER BY age
;;
SELECT age, 10 / (age - 30) FROM u WHERE age <> 30 GROUP BY age ORDER BY age
;;
SELECT total, count(*) FROM (VALUES (1.0), (1.00), (2)) v(total) GROUP BY total ORDER BY 1
;;
SELECT count(*) FROM (SELECT DISTINCT age FROM u) q
;;
SELECT count(*), u FROM u GROUP BY u ORDER BY u LIMIT 1
;;
SELECT x.a, count(*) FROM (SELECT age AS a FROM u) x GROUP BY x.a HAVING x.a IS NOT NULL ORDER BY x.a
;;
SELECT k2.a, k2.b, k2.c FROM k2 GROUP BY k2.a, k2.b ORDER BY 1, 2 LIMIT 2
;;
SELECT k2.c FROM k2 GROUP BY k2.a
;;
SELECT count(*) OVER (), age FROM u GROUP BY age ORDER BY age
;;
SELECT min(ARRAY[id]) FROM u
;;
SELECT max(CASE WHEN id > 3 THEN 1.5 ELSE 2 END) FROM u
;;
SELECT upper(max(name)), max(upper(name)) FROM u
;;
SELECT u.city, count(*) FROM u, o WHERE o.uid = u.id GROUP BY u.city ORDER BY 1
