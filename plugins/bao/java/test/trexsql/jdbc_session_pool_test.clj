(ns trexsql.jdbc-session-pool-test
  "org.trex.jdbc.SessionPool and the statement checks that decide whether a
   routed session can be reused."
  (:require [clojure.test :refer [deftest is testing]])
  (:import [com.sun.jna Pointer]
           [java.sql SQLException]
           [java.util.concurrent Callable TimeUnit]
           [java.util.function Consumer Predicate]))

(def ^:private pool-class (Class/forName "org.trex.jdbc.SessionPool"))
(def ^:private sql-class (Class/forName "org.trex.jdbc.Sql"))

(defn- method [^Class cls name & types]
  (doto (.getDeclaredMethod cls name (into-array Class types))
    (.setAccessible true)))

(defn- session-neutral? [sql]
  (.invoke (method sql-class "isSessionNeutral" String) nil (object-array [sql])))

(defn- pool [size wait-ms max-age-ms closed]
  (let [ctor (doto (.getDeclaredConstructor pool-class
                                            (into-array Class [Long/TYPE Long/TYPE Long/TYPE Consumer]))
               (.setAccessible true))]
    (.newInstance ctor (object-array
                        [(long size)
                         (.toNanos TimeUnit/MILLISECONDS wait-ms)
                         (.toNanos TimeUnit/MILLISECONDS max-age-ms)
                         (reify Consumer (accept [_ p] (swap! closed conj (Pointer/nativeValue p))))]))))

(defn- opener [counter]
  (reify Callable (call [_] (Pointer. (swap! counter inc)))))

(def ^:private always-alive (reify Predicate (test [_ _] true)))

(defn- borrow
  ([p key counter] (borrow p key counter always-alive))
  ([p key counter alive]
   (try
     (.invoke (method pool-class "borrow" String Callable Predicate) p (object-array [key (opener counter) alive]))
     (catch java.lang.reflect.InvocationTargetException e
       (throw (.getCause e))))))

(defn- give-back [p session reusable]
  (.invoke (method pool-class "giveBack" (.getClass session) Boolean/TYPE) p (object-array [session reusable])))

(defn- db-of [session]
  (let [f (doto (.getDeclaredField (.getClass session) "db") (.setAccessible true))]
    (Pointer/nativeValue (.get f session))))

(defn- open-count [p key]
  (.invoke (method pool-class "openCount" String) p (object-array [key])))

(deftest session-neutral-statements
  (testing "queries, DML and transaction control keep a session reusable"
    (is (session-neutral? "SELECT 1"))
    (is (session-neutral? "  -- lead\n/* c */ WITH x AS (SELECT 1) SELECT * FROM x"))
    (is (session-neutral? "(SELECT 1) UNION ALL (SELECT 2)"))
    (is (session-neutral? "INSERT INTO a.b VALUES (1); DELETE FROM a.b WHERE x = 'y;CREATE'"))
    (is (session-neutral? "BEGIN TRANSACTION; UPDATE t SET a = 1; COMMIT")))
  (testing "anything that changes the session or the catalog does not"
    (is (not (session-neutral? "CREATE TEMP TABLE t AS SELECT 1")))
    (is (not (session-neutral? "SELECT 1; DROP TABLE t")))
    (is (not (session-neutral? "-- comment\nSET search_path = 'x'")))
    (is (not (session-neutral? "ATTACH 'x.db' AS x")))
    (is (not (session-neutral? "select 1;\n  alter table t add column c int")))))

(deftest reuses-returned-sessions
  (let [closed (atom [])
        opened (atom 0)
        p (pool 2 0 0 closed)
        a (borrow p "k" opened)]
    (give-back p a true)
    (let [b (borrow p "k" opened)]
      (is (= (db-of a) (db-of b)) "the returned session is handed out again")
      (is (= 1 @opened)))
    (testing "another server key gets its own session"
      (borrow p "other" opened)
      (is (= 2 @opened)))
    (is (empty? @closed))))

(deftest discards-sessions-that-are-not-reusable-or-dead
  (let [closed (atom [])
        opened (atom 0)
        p (pool 2 0 0 closed)
        a (borrow p "k" opened)]
    (give-back p a false)
    (is (= [(db-of a)] @closed))
    (is (= 0 (open-count p "k")))
    (let [b (borrow p "k" opened)]
      (give-back p b true)
      (let [c (borrow p "k" opened (reify Predicate (test [_ _] false)))]
        (is (= [(db-of a) (db-of b)] @closed) "an idle session that fails the probe is closed")
        (is (not= (db-of b) (db-of c)))
        (is (= 1 (open-count p "k")))))))

(deftest overflow-sessions-are-closed-on-return
  (let [closed (atom [])
        opened (atom 0)
        p (pool 1 0 0 closed)
        a (borrow p "k" opened)
        b (borrow p "k" opened)]
    (is (= 1 (open-count p "k")))
    (give-back p b true)
    (is (= [(db-of b)] @closed) "a session beyond the limit is not kept")
    (give-back p a true)
    (is (= [(db-of b)] @closed))))

(deftest waits-for-a-returned-session
  (let [closed (atom [])
        opened (atom 0)
        p (pool 1 5000 0 closed)
        a (borrow p "k" opened)
        waiter (future (borrow p "k" opened))]
    (Thread/sleep 100)
    (is (not (realized? waiter)))
    (give-back p a true)
    (is (= (db-of a) (db-of (deref waiter 5000 nil))))
    (is (= 1 @opened))))

(deftest expired-sessions-are-replaced
  (let [closed (atom [])
        opened (atom 0)
        p (pool 2 0 1 closed)
        a (borrow p "k" opened)]
    (Thread/sleep 5)
    (give-back p a true)
    (is (= [(db-of a)] @closed))
    (is (= 0 (open-count p "k")))))

(deftest failed-open-frees-its-place
  (let [closed (atom [])
        p (pool 1 0 0 closed)
        failing (reify Callable (call [_] (throw (SQLException. "no route"))))]
    (is (thrown-with-msg? SQLException #"no route"
                          (try
                            (.invoke (method pool-class "borrow" String Callable Predicate)
                                     p (object-array ["k" failing always-alive]))
                            (catch java.lang.reflect.InvocationTargetException e
                              (throw (.getCause e))))))
    (is (= 0 (open-count p "k")))))
