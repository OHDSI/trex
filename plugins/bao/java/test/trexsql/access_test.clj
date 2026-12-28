(ns trexsql.access-test
  "Who may call which trexsql route, and on which cache."
  (:require [clojure.java.io :as io]
            [clojure.string :as str]
            [clojure.test :refer [deftest is testing use-fixtures]]
            [trexsql.identity :as identity]
            [trexsql.proxy]
            [trexsql.webapi :as webapi])
  (:import [java.io File]
           [java.nio.file Files]
           [java.nio.file.attribute FileAttribute]))

;; Stands in for WebAPI's AuthorizationService. `grants` maps a source key to
;; "READ" or "WRITE"; as in WebAPI, WRITE includes READ.
(definterface SourceAuthorizer
  (^boolean isPermitted [^String permission])
  (^boolean hasSourceAccess [^String sourceKey accessType]))

(defn- authorizer [permissions grants]
  (reify SourceAuthorizer
    (isPermitted [_ p] (contains? permissions p))
    (hasSourceAccess [_ k access]
      (boolean (or (= "WRITE" (grants k))
                   (and (= "READ" (grants k)) (= "READ" (str access))))))))

(def ^:private ^:dynamic *cache-dir* nil)

(defn- temp-dir ^File [prefix]
  (.toFile (Files/createTempDirectory prefix (make-array FileAttribute 0))))

(defn- delete-tree [^File dir]
  (run! #(.delete ^File %) (reverse (file-seq dir))))

(defn- cache ^File [code] (io/file *cache-dir* (str code ".db")))

(use-fixtures :each
  (fn [f]
    (let [dir (temp-dir "access-test")
          before (webapi/get-cache-path-from-config)]
      (try
        (webapi/set-config! {:cache-path (.getPath dir)})
        (with-redefs [webapi/find-source-by-key #(when (#{"src-a" "src-b"} %) {:source-key %})
                      trexsql.db/with-request-session (fn [_ f] (f :session))
                      trexsql.db/attach-cache-file! (fn [& _] true)
                      trexsql.datamart/is-attached? (constantly false)
                      trexsql.jobs/get-job-status (constantly nil)
                      trexsql.jobs/delete-job! (constantly nil)]
          (binding [*cache-dir* dir] (f)))
        (finally
          (webapi/set-config! {:cache-path before})
          (identity/set-authorizer! nil)
          (identity/set-security-disabled! false)
          (delete-tree dir))))))

(defn- call
  "Send a request through the router as `login`."
  [login method uri & [extra]]
  ((webapi/create-router)
   (merge {:request-method method :uri uri :db :db :query-params {} :body-params {}}
          (when login {:trex/login login})
          extra)))

(defn- as [permissions grants]
  (identity/set-security-disabled! false)
  (identity/set-authorizer! (authorizer permissions grants)))

;; An unknown source answers 404 once access is granted, without running the
;; handler's work.
(def ^:private read-routes
  [[:post "/gone/cache/count"] [:post "/gone/cache/inclusion"] [:post "/gone/cache/table1"]
   [:get "/gone/study/status"] [:post "/gone/circe/render"] [:get "/gone/vocab/search"]])

(def ^:private write-routes
  [[:post "/gone/cache"] [:delete "/gone/cache"] [:delete "/gone/cache/job"]
   [:delete "/gone/study/cancel"] [:post "/gone/circe/execute"]])

(def ^:private admin-routes [[:post "/study/env"] [:get "/study/envs"]])

(defn- statuses [login routes]
  (set (map (fn [[method uri]] (:status (call login method uri))) routes)))

(deftest every-endpoint-declares-its-access
  (letfn [(endpoints [node]
            (cond (and (map? node) (:handler node)) [node]
                  (map? node) (mapcat endpoints (vals node))
                  (sequential? node) (mapcat endpoints node)))]
    (is (= 22 (count (endpoints webapi/routes))))
    (is (every? #{:read :write :source-admin :signed-in :handler}
                (map :access (endpoints webapi/routes)))))
  (testing "one that does not is refused"
    (as #{"*" "write:source"} {})
    (is (= 403 (:status ((#'webapi/wrap-access (constantly {:status 200}) nil)
                         {:request-method :get :trex/login "root"}))))))

(deftest source-routes-follow-the-source-grant
  (testing "no grant"
    (as #{} {})
    (is (= #{403} (statuses "jane" (concat read-routes write-routes admin-routes)))))
  (testing "READ"
    (as #{} {"gone" "READ"})
    (is (= #{404} (statuses "jane" read-routes)))
    (is (= #{403} (statuses "jane" (concat write-routes admin-routes)))))
  (testing "WRITE, which WebAPI's own source user role holds"
    (as #{} {"gone" "WRITE"})
    (is (= #{404} (statuses "jane" (concat read-routes write-routes))))
    (is (= #{403} (statuses "jane" admin-routes))))
  (testing "global permissions"
    (as #{"read:source"} {})
    (is (= #{404} (statuses "jane" read-routes)))
    (is (= #{403} (statuses "jane" (concat write-routes admin-routes))))
    (as #{"write:source"} {})
    (is (= #{404} (statuses "jane" (concat read-routes write-routes))))
    (is (= #{400} (statuses "jane" admin-routes)))
    (as #{"admin:source"} {})
    (is (= #{400} (statuses "jane" admin-routes)))))

(def ^:private listing-routes
  [[:get "/cache/jobs"] [:get "/cache/files"] [:delete "/cache/files/x"] [:get "/study/jobs"]
   [:get "/src-a/cache/status"]])

(deftest callers-without-a-login
  (testing "are asked to sign in, whatever the anonymous role was granted"
    (as #{"write:source"} {"gone" "WRITE"})
    (doseq [login [nil "anonymous"]]
      (is (= #{401} (statuses login (concat read-routes write-routes admin-routes listing-routes))))))
  (testing "are served by a WebAPI that has no sign-in method"
    (identity/set-authorizer! nil)
    (identity/set-security-disabled! true)
    (is (= #{404} (statuses nil (concat read-routes write-routes))))
    (is (= 200 (:status (call nil :get "/src-a/cache/status"))))))

(deftest study-runs-are-for-source-administrators
  (let [run #(:status (call "jane" :post "/gone/study/execute"))]
    (as #{} {"gone" "WRITE"})
    (is (= 403 (run)))
    (doseq [permission ["write:source" "admin:source"]]
      (as #{permission} {})
      (is (= 404 (run)) permission))))

(deftest nothing-to-ask-means-no
  (identity/set-authorizer! nil)
  (is (= #{403} (statuses "jane" (concat read-routes write-routes admin-routes)))))

(deftest cache-status-is-for-every-signed-in-user
  (as #{} {})
  (spit (cache "src_a") "x")
  (let [attached (atom [])]
    (with-redefs [trexsql.db/attach-cache-file! (fn [_ code _] (swap! attached conj code))]
      (is (= {:sourceKey "src-a" :cacheExists true}
             (select-keys (:body (call "jane" :get "/src-a/cache/status"
                                       {:query-params {:databaseCode "src_a"}}))
                          [:sourceKey :cacheExists])))
      (is (= ["src_a"] @attached))))
  (doseq [code ["../x" "a/b" "x'y" "_cache_jobs" "FHIR"]]
    (is (= 400 (:status (call "jane" :get "/src-a/cache/status" {:query-params {:databaseCode code}})))
        code)))

(deftest another-database-code-needs-access-to-its-source
  (run! #(spit (cache %) "x") ["src_a" "src_b" "orphan"])
  (as #{} {"src-a" "WRITE" "src-b" "READ"})
  (doseq [code ["src_b" "orphan"]]
    (is (= 403 (:status (call "jane" :delete "/src-a/cache" {:query-params {:databaseCode code}}))) code)
    (is (= 403 (:status (call "jane" :delete "/src-a/cache/job" {:query-params {:databaseCode code}}))) code)
    (is (= 403 (:status (call "jane" :post "/src-a/cache"
                              {:body-params {:schemaName "cdm" :databaseCode code}}))) code)
    (is (.exists (cache code)) code))
  (is (= 400 (:status (call "jane" :delete "/src-a/cache" {:query-params {:databaseCode "../src_b"}}))))
  (is (= 204 (:status (call "jane" :delete "/src-a/cache"))))
  (is (not (.exists (cache "src_a")))))

(deftest cache-files-are-limited-to-the-callers-sources
  (run! #(spit (cache %) "x") ["src_a" "src_b" "orphan" "_cache_jobs"])
  (let [listed #(let [body (:body (call "jane" :get "/cache/files"))]
                  [(set (map :databaseCode (:files body))) (some? (:cachePath body))])
        delete #(:status (call "jane" :delete (str "/cache/files/" %)))]
    (as #{} {"src-a" "READ"})
    (is (= [#{"src_a"} false] (listed)))
    (is (= [403 403 403] (mapv delete ["src_a" "src_b" "orphan"])))
    (as #{} {"src-a" "WRITE"})
    (is (= [204 403 403] (mapv delete ["src_a" "src_b" "orphan"])))
    (as #{"write:source"} {})
    (is (= [#{"src_b" "orphan" "_cache_jobs"} true] (listed)))
    (is (= [204 204 400] (mapv delete ["src_b" "orphan" "_cache_jobs"])))))

(deftest job-lists-are-limited-to-the-callers-sources
  (with-redefs [trexsql.jobs/list-jobs (fn [& _] [{:database-code "src_a"} {:database-code "src_b"}
                                                  {:database-code "orphan"}])
                trexsql.jobs/list-study-jobs (fn [& _] [{:study-id "1" :source-key "src-a"}
                                                        {:study-id "2" :source-key "src-b"}])]
    (let [listed #(let [caches (:body (call "jane" :get "/cache/jobs"))
                        studies (:body (call "jane" :get "/study/jobs"))]
                    [(map :databaseCode (:jobs caches)) (:count caches)
                     (map :studyId (:studies studies)) (:count studies)])]
      (as #{} {"src-a" "READ"})
      (is (= [["src_a"] 1 ["1"] 1] (listed)))
      (as #{"write:source"} {})
      (is (= [["src_a" "src_b" "orphan"] 3 ["1" "2"] 2] (listed))))))

(deftest a-study-is-reached-through-its-own-source
  (with-redefs [trexsql.jobs/get-study-status (constantly {:study-id "1" :source-key "src-b" :status "RUNNING"})]
    (as #{} {"src-a" "WRITE" "src-b" "WRITE"})
    (let [study {:query-params {:studyId "1"}}]
      (is (nil? (get-in (call "jane" :get "/src-a/study/status" study) [:body :activeStudy])))
      (is (= 404 (:status (call "jane" :delete "/src-a/study/cancel" study))))
      (is (= "1" (get-in (call "jane" :get "/src-b/study/status" study) [:body :activeStudy :studyId]))))))

(deftest the-cache-directory-comes-from-configuration
  (let [other (temp-dir "access-other")
        kept (io/file other "src_a.db")]
    (try
      (spit kept "x")
      (as #{"write:source"} {})
      (let [elsewhere {:query-params {:cachePath (.getPath other)}}]
        (is (false? (get-in (call "root" :get "/src-a/cache/status" elsewhere) [:body :cacheExists])))
        (is (empty? (get-in (call "root" :get "/cache/files" elsewhere) [:body :files])))
        (is (= 404 (:status (call "root" :delete "/cache/files/src_a" elsewhere))))
        (is (= 404 (:status (call "root" :delete "/src-a/cache" elsewhere)))))
      (testing "a link that leaves the directory is not followed"
        (Files/createSymbolicLink (.toPath (cache "src_a")) (.toPath kept) (make-array FileAttribute 0))
        (is (= 400 (:status (call "root" :get "/src-a/cache/status"))))
        (is (= 400 (:status (call "root" :delete "/src-a/cache"))))
        (is (= 400 (:status (call "root" :delete "/cache/files/src_a")))))
      (is (.exists kept))
      (finally (delete-tree other)))))

(deftest configured-proxy-routes-need-a-login
  (with-redefs [trexsql.config/get-proxy-routes (constantly {"d2e" "http://node:1"})
                trexsql.proxy/proxy-request (fn [request base] {:status 200 :body (str base (:uri request))})]
    (as #{} {})
    (is (= 401 (:status (call nil :get "/d2e/x"))))
    (is (= "http://node:1/d2e/x" (:body (call "jane" :get "/d2e/x"))))))

;; Table 1

(def ^:private jdbc-url "jdbc:access-test:")

(defn- stub
  "An instance of a java.sql interface answering calls with (f method-name args).
   Defined in Clojure's own loader, where DriverManager can see it."
  [^Class interface f]
  (java.lang.reflect.Proxy/newProxyInstance
   (.getClassLoader clojure.lang.RT)
   (into-array Class [interface])
   (reify java.lang.reflect.InvocationHandler
     (invoke [_ _ method args] (f (.getName method) args)))))

(defn- table1
  "[status queries] of a Table 1 request against a connection that has no rows."
  [body]
  (as #{} {"src-a" "READ"})
  (let [queries (atom [])
        connection (stub java.sql.Connection (constantly nil))
        driver (stub java.sql.Driver (fn [method args]
                                       (case method
                                         "connect" (when (= jdbc-url (first args)) connection)
                                         "hashCode" (int 1)
                                         "equals" true
                                         nil)))]
    (with-redefs [webapi/get-cdm-schema (constantly "cdm")
                  webapi/get-results-schema (constantly "results")
                  webapi/source->credentials (constantly {:dialect "postgresql"
                                                          :connection-string jdbc-url})
                  webapi/pg-query (fn [_ sql] (swap! queries conj sql) [])]
      (java.sql.DriverManager/registerDriver driver)
      (try
        [(:status (call "jane" :post "/src-a/cache/table1" {:body-params body})) @queries]
        (finally (java.sql.DriverManager/deregisterDriver driver))))))

(deftest table1-takes-integers
  (let [[status queries] (table1 {:cohortDefinitionId 7 :conceptIds [201826 "316866"] :topN "5"})]
    (is (= 200 status))
    (is (= 2 (count (filter #(str/includes? % "IN (201826,316866)") queries)))))
  (let [[status queries] (table1 {:cohortDefinitionId 7 :topN 5})]
    (is (= 200 status))
    (is (= 2 (count (filter #(str/ends-with? % "LIMIT 5") queries)))))
  (doseq [body [{:conceptIds ["1) OR (1=1"]} {:conceptIds [1.5]} {:conceptIds [nil]} {:conceptIds "1"}
                {:topN "x"} {:topN 0}]]
    (is (= [400 []] (table1 (assoc body :cohortDefinitionId 7))) (pr-str body))))
