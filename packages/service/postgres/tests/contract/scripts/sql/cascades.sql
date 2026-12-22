CREATE TABLE parent (id int PRIMARY KEY)
;;
CREATE TABLE child (id int PRIMARY KEY, pid int REFERENCES parent ON DELETE CASCADE ON UPDATE CASCADE, tag text UNIQUE)
;;
INSERT INTO parent VALUES (1), (2)
;;
INSERT INTO child VALUES (10, 1, 'a'), (11, 2, 'b'), (12, 1, 'c')
;;
INSERT INTO child VALUES (13, 2, 'd')
;;
DELETE FROM parent WHERE id = 1
;;
SELECT * FROM child ORDER BY id
;;
INSERT INTO child VALUES (10, 2, 'a')
;;
SELECT * FROM child WHERE id = 13
;;
SELECT * FROM child WHERE id = 11
;;
UPDATE parent SET id = 5 WHERE id = 2
;;
SELECT * FROM child ORDER BY id
;;
CREATE TABLE c2 (pid int UNIQUE REFERENCES parent ON UPDATE CASCADE ON DELETE SET NULL, n int)
;;
INSERT INTO c2 VALUES (5, 1)
;;
UPDATE parent SET id = 6 WHERE id = 5
;;
SELECT * FROM c2 WHERE pid = 6
;;
INSERT INTO parent VALUES (5)
;;
INSERT INTO c2 VALUES (5, 2)
;;
INSERT INTO c2 VALUES (6, 3)
;;
SELECT * FROM c2 ORDER BY n
;;
DELETE FROM parent WHERE id = 5
;;
SELECT * FROM c2 WHERE pid = 5
;;
SELECT * FROM c2 ORDER BY n
