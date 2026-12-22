CREATE TABLE t (id int PRIMARY KEY, n int)
;;
INSERT INTO t SELECT g, g FROM generate_series(1, 4) g
;;
UPDATE t SET n = (SELECT max(n) FROM t) + 1
;;
SELECT * FROM t ORDER BY id
;;
UPDATE t SET n = id
;;
UPDATE t SET n = (SELECT sum(o.n) FROM t o WHERE o.id < t.id)
;;
SELECT * FROM t ORDER BY id
;;
UPDATE t SET n = id
;;
UPDATE t SET n = 0 WHERE n = (SELECT min(n) FROM t WHERE n > 0)
;;
SELECT * FROM t ORDER BY id
;;
UPDATE t SET n = id
;;
UPDATE t SET n = 100 WHERE NOT EXISTS (SELECT 1 FROM t o WHERE o.n > t.n)
;;
SELECT * FROM t ORDER BY id
;;
CREATE TABLE tree (id int PRIMARY KEY, parent int REFERENCES tree ON DELETE CASCADE)
;;
INSERT INTO tree VALUES (2, 1), (1, NULL), (3, 2), (4, 4)
;;
SELECT * FROM tree ORDER BY id
;;
DELETE FROM tree WHERE id = 4
;;
DELETE FROM tree WHERE id = 1
;;
SELECT * FROM tree ORDER BY id
;;
CREATE TABLE tree2 (id int PRIMARY KEY, parent int REFERENCES tree2)
;;
INSERT INTO tree2 VALUES (1, NULL), (2, 1), (3, 2)
;;
DELETE FROM tree2
;;
SELECT * FROM tree2
;;
CREATE TABLE parent (id int PRIMARY KEY)
;;
CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent)
;;
INSERT INTO parent VALUES (2), (3), (4)
;;
INSERT INTO child VALUES (1, 3)
;;
UPDATE parent SET id = id - 1
;;
SELECT * FROM parent ORDER BY id
;;
UPDATE parent SET id = id - 5 WHERE id = 3
;;
WITH d AS (DELETE FROM t RETURNING *) SELECT (SELECT count(*) FROM t) AS before, count(*) FROM d
;;
SELECT count(*) FROM t
;;
WITH c AS (INSERT INTO child VALUES (2, 50)) INSERT INTO parent VALUES (50)
;;
SELECT * FROM child ORDER BY id
;;
INSERT INTO t VALUES (1, 1), (2, 2) RETURNING (SELECT count(*) FROM t)
;;
WITH i AS (INSERT INTO t VALUES (7, 7) RETURNING *) SELECT * FROM t UNION ALL SELECT * FROM i
;;
WITH u AS (UPDATE t SET n = n + 1 RETURNING *) SELECT t.id, t.n, u.n FROM t JOIN u USING (id) ORDER BY 1
;;
INSERT INTO t VALUES (1, 10), (1, 11) ON CONFLICT (id) DO UPDATE SET n = excluded.n
;;
INSERT INTO t VALUES (1, 0), (2, 0), (9, 0) ON CONFLICT (id) DO UPDATE SET n = (SELECT max(n) FROM t) + 1
;;
SELECT * FROM t ORDER BY id
;;
CREATE TABLE audit (what text, total bigint)
;;
CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO audit SELECT TG_OP || ' ' || COALESCE(NEW.id, OLD.id), sum(n) FROM t;
  RETURN NULL;
END $$
;;
CREATE TRIGGER note AFTER INSERT OR UPDATE OR DELETE ON t FOR EACH ROW EXECUTE FUNCTION note()
;;
DROP TRIGGER note ON t
;;
TRUNCATE t
;;
INSERT INTO t VALUES (1, 1), (2, 2), (3, 3)
;;
CREATE FUNCTION self_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE t SET n = n + 100 WHERE id = NEW.id;
  RETURN NEW;
END $$
;;
CREATE TRIGGER self_change BEFORE UPDATE ON t FOR EACH ROW WHEN (NEW.n < 50) EXECUTE FUNCTION self_change()
;;
UPDATE t SET n = n + 1 WHERE id = 1
;;
SELECT * FROM t ORDER BY id
;;
DROP TRIGGER self_change ON t
;;
CREATE FUNCTION next_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE t SET n = n + 100 WHERE id = NEW.id + 1;
  RETURN NEW;
END $$
;;
CREATE TRIGGER next_change BEFORE UPDATE ON t FOR EACH ROW WHEN (NEW.n < 50) EXECUTE FUNCTION next_change()
;;
UPDATE t SET n = n + 1
;;
SELECT * FROM t ORDER BY id
;;
DROP TRIGGER next_change ON t
;;
CREATE FUNCTION delete_self() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM t WHERE id = OLD.id;
  RETURN OLD;
END $$
;;
CREATE TRIGGER delete_self BEFORE DELETE ON t FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION delete_self()
;;
SELECT * FROM t ORDER BY id
