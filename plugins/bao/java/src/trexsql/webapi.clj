(ns trexsql.webapi
  "WebAPI integration handlers with Reitit routing."
  (:require [trexsql.http-client :as client]
            [trexsql.datamart :as datamart]
            [trexsql.jobs :as jobs]
            [trexsql.study :as study]
            [trexsql.vocab :as vocab]
            [trexsql.circe :as circe]
            [trexsql.sample :as sample]
            [trexsql.db :as db]
            [trexsql.proxy :as proxy]
            [trexsql.identity :as identity]
            [trexsql.config :as config]
            [clojure.string :as str]
            [trexsql.json :as json]
            [clojure.tools.logging :as log]
            [reitit.ring :as ring])
  (:import [java.util HashMap ArrayList Map]
           [java.util.concurrent Callable Future LinkedBlockingQueue RejectedExecutionException
                                 ThreadFactory ThreadPoolExecutor TimeUnit]
           [java.util.concurrent.atomic AtomicLong]
           [java.io File]
           [java.sql DriverManager Connection PreparedStatement ResultSet]))

(defonce ^:private source-repository (atom nil))
(defonce ^:private global-config (atom {:cache-path "./data/cache"}))

(defn set-source-repository! [repo]
  (reset! source-repository repo))

(defn set-config! [config]
  (when config
    (swap! global-config merge config)))

(defn get-cache-path-from-config []
  (:cache-path @global-config))

(defn get-source-repository []
  @source-repository)

;; Resolved once: the SourceRepository#findBySourceKey interface Method. Invoking
;; through the interface Method avoids Clojure's reflective scan of the Spring Data
;; JDK proxy's concrete class, which the closed-world native image cannot enumerate
;; (it yields "No matching method findBySourceKey for class jdk.proxy*"). Method
;; invocation against the interface routes through the proxy's InvocationHandler.
(defonce ^:private find-by-source-key-method
  (delay
    (.getMethod (Class/forName "org.ohdsi.webapi.source.SourceRepository")
                "findBySourceKey"
                (into-array Class [String]))))

(defn find-source-by-key [source-key]
  (let [repo @source-repository]
    (if (nil? repo)
      (do (log/error "find-source-by-key: source-repository atom is nil for key" source-key) nil)
      (try
        (let [^java.lang.reflect.Method m @find-by-source-key-method
              result (.invoke m repo (object-array [source-key]))]
          (log/info "find-source-by-key" source-key "->" (if result "found" "nil-result"))
          result)
        (catch Exception e
          (log/error e "find-source-by-key failed for" source-key ":" (.getMessage e))
          nil)))))

(defn- get-daimon-type
  "Get DaimonType enum value by name at runtime."
  [type-name]
  (let [daimon-class (Class/forName "org.ohdsi.webapi.source.SourceDaimon$DaimonType")]
    (Enum/valueOf daimon-class type-name)))

(defn- get-cdm-schema
  "Get CDM schema from source daimons."
  [source]
  (when source
    (.getTableQualifier source (get-daimon-type "CDM"))))

(defn get-vocab-schema
  "Get Vocabulary schema from source daimons, or nil when none is configured."
  [source]
  (when source
    (.getTableQualifierOrNull source (get-daimon-type "Vocabulary"))))

(defn- get-results-schema
  "Get Results schema from source daimons, falls back to CDM schema."
  [source]
  (when source
    (or (.getTableQualifierOrNull source (get-daimon-type "Results"))
        (get-cdm-schema source))))

(defn- extract-url-credential
  "Extract a single query-string credential (e.g. user, password) from a
   JDBC URL when it isn't supplied as an explicit field on the Source.
   Returns nil if the param isn't in the URL."
  [jdbc-url param]
  (when (and jdbc-url (str/includes? jdbc-url "?"))
    (try
      (let [[_ qs] (str/split jdbc-url #"\?" 2)
            params (into {}
                     (for [pair (str/split qs #"&")]
                       (let [[k v] (str/split pair #"=" 2)]
                         [k v])))]
        (get params param))
      (catch Exception _ nil))))

(defn- source->credentials
  "Translate a WebAPI Source bean into the SourceCredentials shape consumed
   by datamart/create-cache. Every dialect now uses the same JDBC-url-based
   shape — there is no special-case path."
  [source]
  (when source
    (let [dialect (.getSourceDialect source)
          conn-str (.getSourceConnection source)
          explicit-user (.getUsername source)
          explicit-pass (.getPassword source)]
      ;; Some Sources don't carry username/password as explicit fields and
      ;; embed them in the JDBC URL query string instead — fall back to
      ;; that when needed.
      {:dialect dialect
       :connection-string conn-str
       :jdbc-url conn-str
       :user (or explicit-user (extract-url-credential conn-str "user"))
       :password (or explicit-pass (extract-url-credential conn-str "password"))})))

(defn response
  ([status body]
   {:status status :body body})
  ([status body headers]
   {:status status :body body :headers headers}))

(defn ok [body]
  (response 200 body))

(defn created [body]
  (response 201 body))

(defn accepted [body]
  (response 202 body))

(defn no-content []
  (response 204 nil))

(defn bad-request [message]
  (response 400 {:error "BAD_REQUEST" :message message}))

(defn not-found [message]
  (response 404 {:error "NOT_FOUND" :message message}))

(defn conflict [message]
  (response 409 {:error "CONFLICT" :message message}))

(defn internal-error [message]
  (response 500 {:error "INTERNAL_ERROR" :message message}))

(defn- unauthorized [message]
  (response 401 {:error "UNAUTHORIZED" :message message}))

(defn- forbidden [message]
  (response 403 {:error "FORBIDDEN" :message message}))

(defn unprocessable
  "422 — the request was understood but the cohort expression circe was
   asked to render is incomplete or invalid (e.g. missing StartWindow on
   a correlated criterion, codeset id pointing at an empty placeholder
   set). The cohort builder uses this to surface a banner instead of
   silently displaying 0 counts."
  [message]
  (response 422 {:error "INVALID_EXPRESSION" :message message}))

(defn service-unavailable [message]
  (response 503 {:error "SERVICE_UNAVAILABLE" :message message}))

(defn- parse-json
  "A request body as a map: the servlet has already parsed a JSON body, other
   callers pass the text. nil when there is none or it is not valid JSON."
  [body]
  (if (map? body)
    (not-empty body)
    (when-not (str/blank? body)
      (try
        (json/read-str body :key-fn keyword)
        (catch Exception _ nil)))))

(defn- parse-id
  "An integer given as a number or a numeric string, as a long; nil otherwise."
  [v]
  (cond
    (integer? v) (when (<= Long/MIN_VALUE v Long/MAX_VALUE) (long v))
    (and (string? v) (re-matches #"-?\d{1,18}" v)) (Long/parseLong v)
    :else nil))

(defn- java-map->clj [m]
  (cond
    (instance? Map m)
    (into {} (for [[k v] m]
               [(keyword k) (java-map->clj v)]))

    (instance? java.util.List m)
    (vec (map java-map->clj m))

    :else m))

(defn- sanitize-database-code
  "Convert a source key (e.g., UUID) to a valid SQL identifier.
   Replaces hyphens with underscores and ensures it starts with a letter/underscore."
  [source-key]
  (when source-key
    (let [sanitized (str/replace source-key "-" "_")]
      ;; If it starts with a digit, prefix with underscore
      (if (re-matches #"^\d.*" sanitized)
        (str "_" sanitized)
        sanitized))))

(defn- find-source-key-by-database-code
  "Key of the source whose cache is stored under database-code, or nil. Undoes
   sanitize-database-code by trying the keys that could have produced the code;
   a key mixing hyphens and underscores can't be recovered."
  [database-code]
  (let [unprefixed (str/replace database-code #"^_(?=\d)" "")]
    (->> [database-code unprefixed]
         (mapcat (fn [k] [k (str/replace k "_" "-")]))
         distinct
         (filter #(= database-code (sanitize-database-code %)))
         (filter find-source-by-key)
         first)))

(defn- validate-database-code
  "Validate database-code for safe use. Returns nil if valid, error message if invalid."
  [database-code]
  (cond
    (nil? database-code)
    "database-code is required"

    (not (string? database-code))
    "database-code must be a string"

    (str/blank? database-code)
    "database-code cannot be empty"

    (not (re-matches #"^[a-zA-Z_][a-zA-Z0-9_]*$" database-code))
    (str "Invalid database-code: " database-code
         ". Must start with letter/underscore and contain only alphanumeric/underscore characters.")

    (> (count database-code) 128)
    "database-code is too long (max 128 characters)"

    :else nil))

(defn- build-credentials-map [credentials]
  (let [m (doto (HashMap.)
            (.put "dialect" (:dialect credentials))
            (.put "connection-string" (:connection-string credentials))
            (.put "user" (:user credentials))
            (.put "password" (:password credentials)))]
    (when (:host credentials) (.put m "host" (:host credentials)))
    (when (:port credentials) (.put m "port" (:port credentials)))
    (when (:database-name credentials) (.put m "database-name" (:database-name credentials)))
    (when (:jdbc-url credentials) (.put m "jdbc-url" (:jdbc-url credentials)))
    m))

(defn- build-datamart-config [database-code schema-name vocab-schema-name cache-path credentials request]
  (let [config (doto (HashMap.)
                 (.put "database-code" database-code)
                 (.put "schema-name" schema-name)
                 (.put "cache-path" cache-path)
                 (.put "source-credentials" (build-credentials-map credentials))
                 (.put "fts-tables" (let [^java.util.Collection c (or (:ftsTables request) ["concept"])] (ArrayList. c))))]
    (when-not (str/blank? vocab-schema-name) (.put config "vocab-schema-name" vocab-schema-name))
    (when-let [v (:targetSchemaName request)] (.put config "target-schema-name" v))
    (when-let [v (:tables request)] (.put config "tables" (ArrayList. ^java.util.Collection v)))
    (when-let [v (:patientFilter request)] (.put config "patient-filter" (ArrayList. ^java.util.Collection v)))
    (when-let [v (:timestampFilter request)] (.put config "timestamp-filter" v))
    (when-let [v (:sampleRate request)] (.put config "sample-rate" v))
    config))

(defn- sampled-response
  "Scale counts taken on a sampled cache. `body` is returned unchanged for a
   full cache; otherwise `count-keys` are scaled and each key of `ranges` gets
   the 95% range of the count it names."
  [body rate count-keys ranges]
  (if (>= rate 1.0)
    body
    (let [with-ranges (reduce-kv (fn [b range-key count-key]
                                   (let [{:keys [low high]} (sample/estimate (get body count-key) rate)]
                                     (assoc b range-key [low high])))
                                 body ranges)]
      (-> (reduce (fn [b k] (update b k sample/scale rate)) with-ranges count-keys)
          (assoc :approximate true :sampleRate rate)))))

(defn- build-circe-options [cdm-schema result-schema cohort-id target-table generate-stats]
  (doto (HashMap.)
    (.put "cdm-schema" cdm-schema)
    (.put "result-schema" result-schema)
    (.put "cohort-id" cohort-id)
    (.put "target-table" (or target-table "cohort"))
    (.put "generate-stats" (boolean generate-stats))))

(defn- get-schema-from-cache [db database-code]
  "Get the schema name from the cache by querying for the concept table."
  (try
    (let [query "SELECT DISTINCT table_schema FROM information_schema.tables WHERE table_catalog = ? AND table_name = 'concept' LIMIT 1"
          results (db/query-with-params db query [database-code])]
      (when (seq results)
        (.get ^HashMap (first results) "table_schema")))
    (catch Exception e
      (log/warn (format "Failed to get schema from cache for %s: %s" database-code (.getMessage e)))
      nil)))

(defn- build-vocab-options [db database-code max-rows]
  (let [schema-name (or (get-schema-from-cache db database-code) database-code)]
    (doto (HashMap.)
      (.put "database-code" database-code)
      (.put "schema-name" schema-name)
      (.put "max-rows" max-rows))))

(defn- get-cache-path [cache-base-path database-code]
  (str cache-base-path "/" database-code ".db"))

(defn- outside-cache-dir?
  "Whether a cache file resolves, links included, to anywhere but directly in
   the cache directory."
  [^String cache-path ^File cache-file]
  (not= (.getCanonicalFile (File. cache-path))
        (.getParentFile (.getCanonicalFile cache-file))))

;; Files in the cache directory that are not dataset caches and must never be
;; offered for deletion: the job registry the status/jobs endpoints read, and
;; the FHIR server's live database, which merely happens to live here.
(def ^:private protected-cache-files #{"_cache_jobs.db" "FHIR.db"})

(defn- protected-cache? [database-code]
  (contains? protected-cache-files (str database-code ".db")))

(defn- check-database-code
  "Error response when a request on source-key may not use database-code, or nil
   when it may. A code other than the source's own names another cache, so it
   takes the same access to the source that owns that one. :signed-in accepts
   any dataset cache."
  [source-key database-code access]
  (let [validation-error (validate-database-code database-code)
        cache-file (when-not validation-error
                     (File. ^String (get-cache-path (get-cache-path-from-config) database-code)))]
    (cond
      validation-error
      (bad-request validation-error)

      (protected-cache? database-code)
      (bad-request (str "Reserved database-code: " database-code))

      (outside-cache-dir? (get-cache-path-from-config) cache-file)
      (bad-request "Resolved path escapes the cache directory")

      (or (= :signed-in access)
          (= database-code (sanitize-database-code source-key))
          (if-let [owner (find-source-key-by-database-code database-code)]
            (identity/source-permitted? owner access)
            (identity/source-admin?)))
      nil

      :else
      (forbidden (str "No access to cache: " database-code)))))

(defn- wal-file ^File [^File cache-file]
  (File. (str (.getAbsolutePath cache-file) ".wal")))

(defn- cache-total-size
  "Size of a cache on disk: the database plus its write-ahead log. DuckDB keeps
   recently written data in the WAL until a checkpoint, so the .db alone can
   read as 12KB while the cache actually holds data."
  [^File cache-file]
  (let [wal (wal-file cache-file)]
    (+ (if (.exists cache-file) (.length cache-file) 0)
       (if (.exists wal) (.length wal) 0))))

(defn- delete-cache-files!
  "Remove a cache's .db and its .wal. Leaving the WAL behind strands multi-MB
   files with no database to attach them to. Returns true if the .db went away."
  [^File cache-file]
  (let [wal (wal-file cache-file)
        deleted? (or (not (.exists cache-file)) (.delete cache-file))]
    (when (.exists wal)
      (try (.delete wal)
           (catch Exception e
             (log/warn (format "Failed to delete WAL %s: %s"
                               (.getName wal) (.getMessage e))))))
    deleted?))

(declare create-cache-handler)

(defn- handle-create-cache [db source-key body]
  (if-let [request (parse-json body)]
    (create-cache-handler {:db db :path-params {:source-key source-key} :body-params request})
    (bad-request "Invalid JSON body")))

;; Status values written into _cache_jobs.cache_generation_info that mean the
;; job is no longer running. The status endpoint surfaces these as `lastJob`
;; so the UI doesn't keep showing "building" after a build has completed.
(def ^:private local-terminal-statuses #{"COMPLETE" "ERROR" "CANCELED" "FAILED"})

(defn- job-status->summary [job-status]
  {:jobId (:job-execution-id job-status)
   :status (:status job-status)
   :startTime (str (:start-time job-status))
   :endTime (when (:end-time job-status) (str (:end-time job-status)))
   :progress {:totalTables (:total-tables job-status)
              :completedTables (:completed-tables job-status)
              :currentTable (:current-table job-status)
              :processedRows (:processed-rows job-status)}
   :error (:error-message job-status)})

(defn- study-status->summary [study-status]
  {:studyId (:study-id study-status)
   :jobId (:job-execution-id study-status)
   :status (:status study-status)
   :startTime (str (:start-time study-status))
   :endTime (when (:end-time study-status) (str (:end-time study-status)))
   :progress {:currentModule (:current-module study-status)
              :modulesCompleted (:modules-completed study-status)}
   :envName (:env-name study-status)
   :databaseName (:database-name study-status)
   :error (:error-message study-status)})

(defn- handle-get-cache-status [db source-key params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [database-code (or (:databaseCode params) (sanitize-database-code source-key))]
        (or (check-database-code source-key database-code :signed-in)
          (let [cache-path (get-cache-path-from-config)
                cache-file (File. ^String (get-cache-path cache-path database-code))
                exists? (.exists cache-file)
                ;; Auto-attach if the cache file exists but isn't currently
                ;; attached to the trex instance. After a restart the
                ;; cache is detached until first use; without auto-attach
                ;; here the frontend sees `cacheAttached:false`, maps to
                ;; status='error', and refuses to fire any count/inclusion
                ;; calls. Runs on its own session: a preview can hold the
                ;; shared one for longer than the ATTACH retry waits. The job
                ;; lookup below stays on `db`, whose jobs DDL is memoized per
                ;; connection.
                attached? (try
                            (db/with-request-session db
                              (fn [session-db]
                                (when (and exists?
                                           (not (datamart/is-attached? session-db database-code)))
                                  (db/attach-cache-file! session-db database-code cache-path))
                                (datamart/is-attached? session-db database-code)))
                            (catch Exception e
                              (log/warn (format "auto-attach %s failed: %s"
                                                database-code (.getMessage e)))
                              false))
                job-status (try (jobs/get-job-status db database-code) (catch Exception _ nil))
                terminal? (and job-status
                               (contains? local-terminal-statuses (:status job-status)))
                summary (when job-status (job-status->summary job-status))]
            (ok {:sourceKey source-key
                 :cacheExists exists?
                 :cacheAttached attached?
                 :cacheFilePath (when exists? (.getAbsolutePath cache-file))
                 ;; Include the WAL: DuckDB leaves freshly written data there
                 ;; until a checkpoint, so measuring the .db alone reports a
                 ;; populated cache as an empty 12KB one.
                 :cacheSizeBytes (when exists? (cache-total-size cache-file))
                 :lastModified (when exists? (.lastModified cache-file))
                 ;; activeJob = currently running. lastJob = most recent
                 ;; finished run (kept for history / error reporting).
                 :activeJob (when (and summary (not terminal?)) summary)
                 :lastJob   (when (and summary terminal?) summary)})))))))

(defn- readable-cache?
  "Whether the caller may see the cache stored under database-code: any cache
   for a source administrator, otherwise those of sources they may read."
  [database-code]
  (or (identity/source-admin?)
      (when-let [owner (find-source-key-by-database-code database-code)]
        (identity/source-permitted? owner :read))))

(defn- handle-list-cache-jobs [db params]
  (try
    (let [status (:status params)
          jobs (filter (comp readable-cache? :database-code)
                       (if status
                         (jobs/list-jobs db :status status)
                         (jobs/list-jobs db)))]
      (ok {:jobs (mapv (fn [job]
                         {:databaseCode (:database-code job)
                          :sourceKey (:source-key job)
                          :status (:status job)
                          :startTime (str (:start-time job))
                          :endTime (when (:end-time job) (str (:end-time job)))
                          :totalTables (:total-tables job)
                          :completedTables (:completed-tables job)
                          :error (:error-message job)})
                       jobs)
           :count (count jobs)}))
    (catch Exception e
      (internal-error (.getMessage e)))))

(defn- handle-list-cache-files
  "Every cache file on disk, not just the ones a source still points at.

   Deleting a dataset leaves its cache behind, and the per-source endpoints
   can't see those files — find-source-by-key returns nothing, so they answer
   404 and the bytes stay forever. Listing the directory is the only way to
   surface them, so each entry reports whether a source still claims it.
   Callers who do not manage sources get the caches of sources they may read."
  [db]
  (try
    (let [cache-path (get-cache-path-from-config)
          dir (File. ^String cache-path)
          files (or (.listFiles dir) (make-array File 0))
          db-files (->> files
                        (filter #(.isFile ^File %))
                        (filter #(str/ends-with? (.getName ^File %) ".db"))
                        (filter #(readable-cache? (str/replace (.getName ^File %) #"\.db$" "")))
                        (sort-by #(.getName ^File %)))]
      (ok {:cachePath (when (identity/source-admin?) (.getAbsolutePath dir))
           :files
           (mapv (fn [^File f]
                   (let [file-name (.getName f)
                         database-code (subs file-name 0 (- (count file-name) 3))
                         protected? (contains? protected-cache-files file-name)
                         source (when-not protected?
                                  (try (find-source-key-by-database-code database-code)
                                       (catch Exception _ nil)))]
                     {:fileName file-name
                      :databaseCode database-code
                      :sizeBytes (cache-total-size f)
                      :lastModified (.lastModified f)
                      :attached (try (datamart/is-attached? db database-code)
                                     (catch Exception _ false))
                      ;; No source means nothing references this cache any more.
                      :orphaned (and (not protected?) (nil? source))
                      ;; Protected files are listed so the total on disk adds
                      ;; up, but they are not dataset caches and can't be removed.
                      :protected protected?}))
                 db-files)}))
    (catch Exception e
      (internal-error (.getMessage e)))))

(defn- handle-delete-cache-file
  "Delete a cache by its database code, whether or not a source still exists.
   This is the orphan cleanup path; the per-source DELETE can only reach caches
   whose dataset is still registered. Takes write access to the source that owns
   the cache; an orphan is left to source administrators."
  [db database-code]
  (if-let [validation-error (validate-database-code database-code)]
    (bad-request validation-error)
    (cond
      (protected-cache? database-code)
      (bad-request (str "Refusing to delete protected file: " database-code ".db"))

      (not (or (identity/source-admin?)
               (when-let [owner (find-source-key-by-database-code database-code)]
                 (identity/source-permitted? owner :write))))
      (forbidden (str "No access to cache: " database-code))

      :else
      (let [cache-path (get-cache-path-from-config)
            cache-file (File. ^String (get-cache-path cache-path database-code))]
        ;; validate-database-code already rejects separators, but resolve and
        ;; re-check the parent so nothing outside the cache directory can be
        ;; reached even if that pattern is ever loosened.
        (if (outside-cache-dir? cache-path cache-file)
          (bad-request "Resolved path escapes the cache directory")
          (if-not (.exists cache-file)
            (not-found (str "Cache file not found: " database-code ".db"))
            (do
              (when (try (datamart/is-attached? db database-code) (catch Exception _ false))
                (try (datamart/detach-database! db database-code)
                     (catch Exception e
                       (log/warn (format "Detach before delete failed for %s: %s"
                                         database-code (.getMessage e))))))
              (if (delete-cache-files! cache-file)
                (do
                  ;; Drop the job row too, or /cache/status keeps reporting a
                  ;; build for a cache that no longer exists.
                  (try (jobs/delete-job! db database-code)
                       (catch Exception e
                         (log/warn (format "Could not clear job row for %s: %s"
                                           database-code (.getMessage e)))))
                  (no-content))
                (internal-error "Failed to delete cache file")))))))))

(defn- handle-cancel-cache-job [db source-key params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [database-code (or (:databaseCode params) (sanitize-database-code source-key))
            denied (check-database-code source-key database-code :write)
            job-status (when-not denied
                         (try (jobs/get-job-status db database-code) (catch Exception _ nil)))]
        (cond
          denied denied

          (nil? job-status)
          (not-found (str "No cache job found for: " database-code))

          (not= "RUNNING" (:status job-status))
          (conflict (str "Job is not running. Current status: " (:status job-status)))

          :else
          (do
            (jobs/update-local-status! db database-code "CANCELED")
            (ok {:databaseCode database-code
                 :status "CANCELED"
                 :message "Job cancellation requested"})))))))

(defn- handle-delete-cache [db source-key params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [database-code (or (:databaseCode params) (sanitize-database-code source-key))
            denied (check-database-code source-key database-code :write)
            cache-file (File. ^String (get-cache-path (get-cache-path-from-config) database-code))]
        (cond
          denied denied

          (not (.exists cache-file))
          (not-found (str "Cache not found for source: " source-key))

          :else
          (do
            (when (try (datamart/is-attached? db database-code) (catch Exception _ false))
              (try (datamart/detach-database! db database-code) (catch Exception _)))
            (if (delete-cache-files! cache-file)
              (do
                (try (jobs/delete-job! db database-code) (catch Exception _ nil))
                (no-content))
              (internal-error "Failed to delete cache file"))))))))

;; Study execution handlers

(defn- handle-execute-study [db source-key body params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [request (parse-json body)]
        (if-not request
          (bad-request "Invalid JSON body")
          (let [required-fields [:analysisSpecPath :cdmDatabaseSchema :workDatabaseSchema
                                 :outputPath :databaseName :envName :envBaseDir]
                missing (filter #(str/blank? (str (get request %))) required-fields)]
            (if (seq missing)
              (bad-request (str "Missing required fields: " (str/join ", " (map name missing))))
              (try
                (let [result (study/execute-study! db
                               {:source-key source-key
                                :analysis-spec-path (:analysisSpecPath request)
                                :cdm-database-schema (:cdmDatabaseSchema request)
                                :work-database-schema (:workDatabaseSchema request)
                                :output-path (:outputPath request)
                                :database-name (:databaseName request)
                                :env-name (:envName request)
                                :env-base-dir (:envBaseDir request)})]
                  (accepted {:success true
                             :sourceKey source-key
                             :studyId (:study-id result)
                             :status "RUNNING"}))
                (catch Exception e
                  (internal-error (.getMessage e)))))))))))

(defn- source-study-status
  "Status of a study started on source-key, or nil."
  [db source-key study-id]
  (let [study (try (jobs/get-study-status db study-id) (catch Exception _ nil))]
    (when (= source-key (:source-key study)) study)))

(defn- handle-get-study-status [db source-key params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [study-id (:studyId params)]
        (if (str/blank? study-id)
          (bad-request "studyId parameter is required")
          (let [study-status (source-study-status db source-key study-id)
                terminal? (and study-status
                               (contains? #{"COMPLETED" "FAILED" "CANCELLED"} (:status study-status)))
                summary (when study-status (study-status->summary study-status))]
            (ok {:sourceKey source-key
                 :activeStudy (when (and summary (not terminal?)) summary)
                 :lastStudy (when (and summary terminal?) summary)})))))))

(defn- handle-cancel-study [db source-key params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [study-id (:studyId params)]
        (if (str/blank? study-id)
          (bad-request "studyId parameter is required")
          (let [study-status (source-study-status db source-key study-id)]
            (cond
              (nil? study-status)
              (not-found (str "No study job found for: " study-id))

              (not= "RUNNING" (:status study-status))
              (conflict (str "Study is not running. Current status: " (:status study-status)))

              :else
              (do
                (study/cancel-study! db study-id)
                (ok {:studyId study-id
                     :status "CANCELLED"
                     :message "Study cancellation requested"})))))))))

(defn- handle-list-study-jobs [db params]
  (try
    (let [status (:status params)
          studies (filter #(identity/source-permitted? (:source-key %) :read)
                          (if status
                            (jobs/list-study-jobs db :status status)
                            (jobs/list-study-jobs db)))]
      (ok {:studies (mapv (fn [s]
                            {:studyId (:study-id s)
                             :sourceKey (:source-key s)
                             :status (:status s)
                             :startTime (str (:start-time s))
                             :endTime (when (:end-time s) (str (:end-time s)))
                             :currentModule (:current-module s)
                             :modulesCompleted (:modules-completed s)
                             :envName (:env-name s)
                             :databaseName (:database-name s)
                             :error (:error-message s)})
                          studies)
           :count (count studies)}))
    (catch Exception e
      (internal-error (.getMessage e)))))

(defn- execute-study-handler [request]
  (let [{:keys [db path-params body-params query-params]} request]
    (handle-execute-study db (:source-key path-params) body-params query-params)))

(defn- get-study-status-handler [request]
  (let [{:keys [db path-params query-params]} request]
    (handle-get-study-status db (:source-key path-params) query-params)))

(defn- cancel-study-handler [request]
  (let [{:keys [db path-params query-params]} request]
    (handle-cancel-study db (:source-key path-params) query-params)))

(defn- list-study-jobs-handler [request]
  (let [{:keys [db query-params]} request]
    (handle-list-study-jobs db query-params)))

(defn- handle-setup-env [db body params]
  (let [request (parse-json body)]
    (if-not request
      (bad-request "Invalid JSON body")
      (let [required-fields [:lockfilePath :envName :envBaseDir]
            missing (filter #(str/blank? (str (get request %))) required-fields)]
        (if (seq missing)
          (bad-request (str "Missing required fields: " (str/join ", " (map name missing))))
          (try
            (let [result (study/setup-environment! db
                           (:lockfilePath request)
                           (:envName request)
                           (:envBaseDir request))]
              (if (= "ok" (:status result))
                (ok result)
                (internal-error (or (:error result) "Environment setup failed"))))
            (catch Exception e
              (internal-error (.getMessage e)))))))))

(defn- setup-env-handler [request]
  (let [{:keys [db body-params query-params]} request]
    (handle-setup-env db body-params query-params)))

(defn- handle-list-envs [db params]
  (let [base-dir (:envBaseDir params)]
    (if (str/blank? base-dir)
      (bad-request "envBaseDir parameter is required")
      (try
        (let [sql (format "SELECT * FROM trex_hades_envs('%s')"
                          (clojure.string/replace base-dir "'" "''"))
              results (db/query db sql)]
          (ok {:environments (mapv (fn [^HashMap row]
                                     {:envName (.get row "env_name")
                                      :path (.get row "path")})
                                   results)
               :count (count results)}))
        (catch Exception e
          (internal-error (.getMessage e)))))))

(defn- list-envs-handler [request]
  (let [{:keys [db query-params]} request]
    (handle-list-envs db query-params)))

(defn- handle-execute-circe [db source-key body params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [request (parse-json body)]
        (if-not request
          (bad-request "Invalid JSON body")
          (let [{:keys [circeJson cdmSchema resultSchema cohortId targetTable generateStats]} request]
            (cond
              (str/blank? circeJson) (bad-request "circeJson is required")
              (str/blank? cdmSchema) (bad-request "cdmSchema is required")
              (str/blank? resultSchema) (bad-request "resultSchema is required")
              (nil? cohortId) (bad-request "cohortId is required")
              :else
              (try
                (let [options-map (build-circe-options cdmSchema resultSchema cohortId targetTable generateStats)
                      clj-options (circe/java-map->circe-options options-map)
                      result (circe/execute-circe db circeJson clj-options)
                      java-result (circe/circe-result->java-map result)]
                  (ok (java-map->clj java-result)))
                (catch Exception e
                  (internal-error (.getMessage e)))))))))))

(defn- handle-render-circe [db source-key body params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [request (parse-json body)]
        (if-not request
          (bad-request "Invalid JSON body")
          (let [{:keys [circeJson cdmSchema resultSchema cohortId targetTable generateStats]} request]
            (cond
              (str/blank? circeJson) (bad-request "circeJson is required")
              (str/blank? cdmSchema) (bad-request "cdmSchema is required")
              (str/blank? resultSchema) (bad-request "resultSchema is required")
              (nil? cohortId) (bad-request "cohortId is required")
              :else
              (try
                (let [options-map (build-circe-options cdmSchema resultSchema cohortId targetTable generateStats)
                      clj-options (circe/java-map->circe-options options-map)
                      sql (circe/render-circe-to-sql db circeJson clj-options)]
                  (ok {:success true :sql sql}))
                (catch Exception e
                  (internal-error (.getMessage e)))))))))))

(defn- handle-search-vocab [db source-key params]
  (let [source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [query (:query params)
            max-rows (try (Integer/parseInt (or (:maxRows params) "1000")) (catch Exception _ 1000))
            database-code (or (:databaseCode params) (sanitize-database-code source-key))
            denied (check-database-code source-key database-code :read)]
        (cond
          denied denied

          (str/blank? query)
          (bad-request "query parameter is required")

          :else
          (try
            (let [options-map (build-vocab-options db database-code max-rows)
                  clj-options (vocab/java-map->search-options options-map)
                  results (vocab/search-vocab db query clj-options)
                  clj-results (mapv java-map->clj results)]
              (ok {:results clj-results :count (count clj-results)}))
            (catch Exception e
              (internal-error (.getMessage e)))))))))

(defn handle-request [db method path body headers params]
  (let [segments (vec (remove str/blank? (str/split (or path "") #"/")))
        source-key (first segments)
        resource (second segments)
        action (nth segments 2 nil)]
    (cond
      (str/blank? source-key)
      (bad-request "Source key is required in path")

      (and (= source-key "cache") (= resource "jobs"))
      (case method
        "GET" (handle-list-cache-jobs db params)
        (not-found (str "Unknown cache jobs endpoint: " method " /cache/jobs")))

      ;; /cache/files is keyed by file, not by source, so orphaned caches whose
      ;; dataset is gone can still be listed and removed.
      (and (= source-key "cache") (= resource "files"))
      (case [method (some? action)]
        ["GET" false] (handle-list-cache-files db)
        ["DELETE" true] (handle-delete-cache-file db action)
        (not-found (str "Unknown cache files endpoint: " method " /cache/files")))

      (= resource "cache")
      (case [method action]
        ["POST" nil] (handle-create-cache db source-key body)
        ["GET" "status"] (handle-get-cache-status db source-key params)
        ["DELETE" nil] (handle-delete-cache db source-key params)
        ["DELETE" "job"] (handle-cancel-cache-job db source-key params)
        (not-found (str "Unknown cache endpoint: " method " /" (str/join "/" segments))))

      (= resource "circe")
      (case [method action]
        ["POST" "execute"] (handle-execute-circe db source-key body params)
        ["POST" "render"] (handle-render-circe db source-key body params)
        (not-found (str "Unknown circe endpoint: " method " /" (str/join "/" segments))))

      (= resource "vocab")
      (case [method action]
        ["GET" "search"] (handle-search-vocab db source-key params)
        (not-found (str "Unknown vocab endpoint: " method " /" (str/join "/" segments))))

      :else
      (not-found (str "Unknown resource: " resource)))))

(defn- clj->java [x]
  (cond
    (map? x)
    (let [m (HashMap.)]
      (doseq [[k v] x]
        (.put m (if (keyword? k) (name k) (str k)) (clj->java v)))
      m)

    (sequential? x)
    (let [l (ArrayList.)]
      (doseq [item x]
        (.add l (clj->java item)))
      l)

    (keyword? x)
    (name x)

    :else x))

(defn response->java-map [resp]
  (clj->java resp))

;; HTTP handlers

(defn- list-cache-jobs-handler
  [{:keys [db query-params]}]
  (handle-list-cache-jobs db query-params))

(defn- list-cache-files-handler
  [{:keys [db]}]
  (handle-list-cache-files db))

(defn- delete-cache-file-handler
  [{:keys [db path-params]}]
  (handle-delete-cache-file db (:database-code path-params)))

(defn- create-cache-handler
  [{:keys [db path-params body-params]}]
  (let [source-key (:source-key path-params)
        source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (if (str/blank? (:schemaName body-params))
        (bad-request "schemaName is required")
        (let [database-code (or (:databaseCode body-params) (sanitize-database-code source-key))]
          (or (check-database-code source-key database-code :write)
            (try
              (let [cache-path (get-cache-path-from-config)
                    credentials (source->credentials source)
                    vocab-schema (or (:vocabSchemaName body-params) (get-vocab-schema source))
                    config-map (build-datamart-config database-code (:schemaName body-params) vocab-schema
                                                      cache-path credentials body-params)
                    validated-config (datamart/java-map->datamart-config config-map)]
                (when-let [error (datamart/validate-config validated-config)]
                  (throw (IllegalArgumentException. ^String error)))
                ;; Dispatch the actual cache build to a background thread.
                ;; A full CDM batch copy takes 30s–minutes; HTTP callers
                ;; (the d2e dataset gateway) time out at 30s. Progress is
                ;; tracked in cache_generation_info — clients poll
                ;; cache/status until activeJob status hits COMPLETE.
                (future
                  (try
                    (datamart/create-cache db validated-config nil)
                    (catch Throwable t
                      (log/error t (format "Async cache build failed for %s" database-code)))))
                (accepted {:sourceKey source-key
                           :databaseCode database-code
                           :status "RUNNING"}))
              (catch IllegalArgumentException e
                (bad-request (.getMessage e)))
              (catch Exception e
                (internal-error (.getMessage e))))))))))

(defn- get-cache-status-handler
  [{:keys [db path-params query-params]}]
  (let [source-key (:source-key path-params)]
    (handle-get-cache-status db source-key query-params)))

(defn- delete-cache-handler
  [{:keys [db path-params query-params]}]
  (let [source-key (:source-key path-params)]
    (handle-delete-cache db source-key query-params)))

(defn- cancel-cache-job-handler
  [{:keys [db path-params query-params]}]
  (let [source-key (:source-key path-params)]
    (handle-cancel-cache-job db source-key query-params)))

(defn- execute-circe-handler
  [{:keys [db path-params body-params trex-config]}]
  (let [source-key (:source-key path-params)
        source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [{:keys [circeJson cdmSchema resultSchema cohortId targetTable generateStats]} body-params
            ;; Sanitize the UUID source key into a valid SQL identifier (cache db
            ;; alias). Lookup above still uses the raw source-key.
            database-code (sanitize-database-code source-key)
            cache-path (or (:cache-path trex-config) (get-cache-path-from-config))]
        (cond
          (str/blank? circeJson) (bad-request "circeJson is required")
          (str/blank? cdmSchema) (bad-request "cdmSchema is required")
          (str/blank? resultSchema) (bad-request "resultSchema is required")
          (nil? cohortId) (bad-request "cohortId is required")
          :else
          (try
            (when-not (db/is-attached? db database-code)
              (log/info (format "Attaching cache for %s (%s) from %s" source-key database-code cache-path))
              (db/attach-cache-file! db database-code cache-path))
            ;; Qualify schema names with the sanitized database alias
            (let [qualified-cdm (str database-code "." cdmSchema)
                  qualified-results (str database-code "." resultSchema)
                  qualified-target (str qualified-results "." (or targetTable "cohort"))
                  options-map (build-circe-options qualified-cdm qualified-results cohortId qualified-target generateStats)
                  clj-options (circe/java-map->circe-options options-map)
                  result (circe/execute-circe db circeJson clj-options)
                  java-result (circe/circe-result->java-map result)]
              (ok (java-map->clj java-result)))
            (catch Exception e
              (internal-error (.getMessage e)))))))))

(defn- render-circe-handler
  [{:keys [db path-params body-params]}]
  (let [source-key (:source-key path-params)
        source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [{:keys [circeJson cdmSchema resultSchema cohortId targetTable generateStats]} body-params]
        (cond
          (str/blank? circeJson) (bad-request "circeJson is required")
          (str/blank? cdmSchema) (bad-request "cdmSchema is required")
          (str/blank? resultSchema) (bad-request "resultSchema is required")
          (nil? cohortId) (bad-request "cohortId is required")
          :else
          (try
            (let [options-map (build-circe-options cdmSchema resultSchema cohortId targetTable generateStats)
                  clj-options (circe/java-map->circe-options options-map)
                  sql (circe/render-circe-to-sql db circeJson clj-options)]
              (ok {:success true :sql sql}))
            (catch Exception e
              (internal-error (.getMessage e)))))))))

(defn- search-vocab-handler
  [{:keys [db path-params query-params]}]
  (let [source-key (:source-key path-params)]
    (handle-search-vocab db source-key query-params)))

(def ^:private circe-temp-tables
  "Temp tables the circe-generated SQL creates for itself.

  Circe both creates and drops these, so in a run that completes they never
  outlive the request. A run that fails part way through does not reach its own
  trailing DROPs, and DuckDB temp tables live for the life of the CONNECTION,
  not the request -- so on a pooled connection the leftovers are still there on
  the next call, and every later request dies on the first CREATE:

    prepare: Catalog Error: Table with name \"Codesets\" already exists!

  which /cache/inclusion reports as 422 INVALID_EXPRESSION and /cache/count as
  the same 422, blaming a cohort expression that is perfectly valid. One failed
  request therefore breaks the endpoint until the process restarts: observed on
  a deployment where every cohort live preview showed no counts at all.

  Both handlers already drop the tables THEY create, for exactly this reason.
  These are the ones circe owns, taken from the trailing DROP block of the SQL
  it emits with generate-stats=true."
  ["Codesets"
   "qualified_events"
   "inclusion_events"
   "included_events"
   "cohort_rows"
   "final_cohort"])

(defn- preview-max-concurrent
  "TREXSQL_PREVIEW_MAX_CONCURRENT: how many live previews may run at once.
   Default 1 (one at a time, on the shared WebAPI handle); at least 1."
  ^long []
  (let [raw (System/getenv "TREXSQL_PREVIEW_MAX_CONCURRENT")
        n (try (Long/parseLong (str/trim (str raw))) (catch Exception _ 1))]
    (max 1 n)))

;; Live preview (cache/count, cache/inclusion) fires on every filter change.
;; Previews used to run straight on the shared handle's single pool session,
;; so any overlap failed with `session <n> busy`; with a class editing cohorts
;; at once most previews failed. They now queue for one of
;; TREXSQL_PREVIEW_MAX_CONCURRENT slots instead.
;;
;; With the default of one slot previews keep the single shared connection.
;; More slots run each preview on a pool session of its own (see
;; db/with-request-session) -- required, since circe's SQL uses fixed-name
;; temp tables.
;;
;; A slot is a thread of `executor` parked until the request is done; the
;; handler itself still runs on the request thread, so WebAPI's thread-bound
;; state (JPA session, security context) is unchanged. The executor's queue
;; gives arrival order and lets a waiting request be cancelled, which matters
;; because the frontend's abort only cancels the browser fetch: a request the
;; browser has already dropped would otherwise keep a request thread waiting
;; for up to the timeout, and a few users editing quickly could tie up every
;; WebAPI request thread. So a newer preview from the same caller for the same
;; source and endpoint supersedes one still waiting (409, which nobody reads),
;; and the queue is bounded.
;;
;; A delay so the env var is read and the threads made at runtime, not at
;; native-image build time.
(def ^:private preview-queue-capacity 64)

(def ^:private preview-queue-timeout-ms 60000)

(defn- make-preview-gate [^long slots ^long capacity]
  (let [counter (AtomicLong.)
        factory (reify ThreadFactory
                  (newThread [_ r]
                    (doto (Thread. ^Runnable r (str "trexsql-preview-slot-" (.incrementAndGet counter)))
                      (.setDaemon true))))]
    {:executor (ThreadPoolExecutor. (int slots) (int slots) 60 TimeUnit/SECONDS
                                    (LinkedBlockingQueue. (int capacity))
                                    ^ThreadFactory factory)
     :isolate? (> slots 1)}))

(def ^:private preview-gate
  (delay (make-preview-gate (preview-max-concurrent) preview-queue-capacity)))

;; caller key -> the entry of that caller's newest waiting/running preview
(defonce ^:private preview-latest (atom {}))

(defn- preview-caller-key
  "Previews from the same caller for the same source and endpoint supersede
   each other; nil (no Authorization header) never supersedes."
  [request]
  (when-let [auth (get-in request [:headers "authorization"])]
    (when-not (str/blank? auth)
      [auth (get-in request [:path-params :source-key]) (:uri request)])))

(defn- supersede!
  "Release a preview that is still waiting for its slot. `started` is the
   race: whichever of slot-start and supersede delivers first wins, so a
   preview that has already started is left alone."
  [{:keys [started done ^Future fut ^ThreadPoolExecutor executor]}]
  (deliver started ::superseded)
  (when (= ::superseded @started)
    (deliver done true)
    (.cancel fut false)
    ;; cancel alone leaves the dead task holding a queue place until a slot
    ;; dequeues it
    (.remove executor ^Runnable fut)))

(defn- queued-preview
  "Run a live-preview handler once a preview slot is free."
  [handler]
  (fn [request]
    (let [{:keys [^ThreadPoolExecutor executor isolate?]} @preview-gate
          started (promise)
          done (promise)
          ^Callable slot (fn [] (deliver started ::run) @done nil)
          fut (try (.submit executor slot)
                   (catch RejectedExecutionException _ nil))]
      (if-not fut
        (internal-error "Live preview queue is full")
        (let [k (preview-caller-key request)
              entry {:started started :done done :fut fut :executor executor}
              [prev _] (when k (swap-vals! preview-latest assoc k entry))]
          (when-let [old (get prev k)] (supersede! old))
          (try
            (let [state (deref started preview-queue-timeout-ms ::timeout)
                  state (if (= ::timeout state)
                          (do (deliver started ::timeout) @started)
                          state)]
              (case state
                ::superseded (conflict "Superseded by a newer live preview")
                ::timeout (internal-error (format "Live preview queue: no slot free within %ds"
                                                  (quot (long preview-queue-timeout-ms) 1000)))
                ::run (try
                        (if isolate?
                          (db/with-request-session (:db request)
                            (fn [session-db] (handler (assoc request :db session-db))))
                          (handler request))
                        (catch Exception e
                          (log/error e "Live preview failed")
                          (internal-error (.getMessage e))))))
            (finally
              (deliver done true)
              (.cancel ^Future fut false)
              (.remove executor ^Runnable fut)
              (when k
                (swap! preview-latest (fn [m] (if (identical? entry (get m k)) (dissoc m k) m)))))))))))

(defn- count-patients-handler
  [{:keys [db path-params body-params trex-config]}]
  (let [source-key (:source-key path-params)
        source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [{:keys [expression]} body-params
            expression-str (if (string? expression)
                             expression
                             (json/write-str expression))
            cdm-schema (get-cdm-schema source)
            ;; Sanitize the UUID source key into a valid SQL identifier (cache db
            ;; alias). Lookup above still uses the raw source-key.
            database-code (sanitize-database-code source-key)
            cache-path (or (:cache-path trex-config) (get-cache-path-from-config))
            start-time (System/currentTimeMillis)]
        (cond
          (or (nil? expression) (and (string? expression) (str/blank? expression)))
          (bad-request "expression is required")

          (str/blank? cdm-schema)
          (bad-request "CDM schema not configured for this source")

          :else
          (try
            (when-not (db/is-attached? db database-code)
              (log/info (format "Attaching cache for %s (%s) from %s" source-key database-code cache-path))
              (db/attach-cache-file! db database-code cache-path))
            (let [qualified-cdm (str database-code "." cdm-schema)
                  ;; Circe's cohort-write templates emit the cohort target
                  ;; table as a bare identifier (no `@resultSchema.` prefix).
                  ;; Older versions of OHDSI Circe did prefix it, but the
                  ;; build bundled here writes plain `INSERT INTO
                  ;; @target_cohort_table` / `DELETE FROM @target_cohort_table`.
                  ;; To make the bare reference resolve, both bao's CREATE
                  ;; and the COUNT must use the same unqualified TEMP table
                  ;; (DuckDB's `temp.main` is on the implicit search path).
                  ;; Passing an empty result-schema gives circe nothing to
                  ;; prefix with for any straggling `@resultSchema.` usages
                  ;; that may exist in older templates.
                  temp-table "temp_cohort_count"
                  cohort-id 999999
                  options-map (build-circe-options qualified-cdm qualified-cdm cohort-id temp-table false)
                  clj-options (circe/java-map->circe-options options-map)]
              (try
                (doseq [t (cons temp-table circe-temp-tables)]
                  (db/execute! db (format "DROP TABLE IF EXISTS %s" t)))
                (db/execute! db (format "CREATE TEMP TABLE %s (cohort_definition_id INT, subject_id BIGINT, cohort_start_date DATE, cohort_end_date DATE)" temp-table))
                (let [circe-result (circe/execute-circe db expression-str clj-options)]
                  (if (:success circe-result)
                    (let [cohort-sql (format "SELECT COUNT(DISTINCT subject_id) as cnt FROM %s WHERE cohort_definition_id = %d"
                                             temp-table cohort-id)
                          total-sql (format "SELECT COUNT(DISTINCT person_id) as cnt FROM %s.person" qualified-cdm)
                          cohort-result (db/query db cohort-sql)
                          total-result (db/query db total-sql)
                          cohort-count (or (when-let [^java.util.Map r (first cohort-result)] (.get r "cnt")) 0)
                          total-count (or (when-let [^java.util.Map r (first total-result)] (.get r "cnt")) 0)
                          exec-time (- (System/currentTimeMillis) start-time)]
                      (ok (sampled-response {:cohortPatientCount cohort-count
                                             :totalPatientCount total-count
                                             :executionTimeMs exec-time}
                                            (sample/read-rate db database-code)
                                            [:cohortPatientCount :totalPatientCount]
                                            {:cohortPatientCountRange :cohortPatientCount})))
                    (do
                      (log/warn (format "circe execute returned failure for %s: %s"
                                        source-key (:error circe-result)))
                      (unprocessable
                        (or (:error circe-result)
                            "The cohort expression is incomplete or invalid.")))))
                (finally
                  (try
                    (db/execute! db (format "DROP TABLE IF EXISTS %s" temp-table))
                    (catch Exception _)))))
            (catch Exception e
              (log/error e "Failed to count patients")
              (internal-error (.getMessage e)))))))))

(defn- count-inclusion-handler
  [{:keys [db path-params body-params trex-config]}]
  (let [source-key (:source-key path-params)
        source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [{:keys [expression]} body-params
            expression-str (if (string? expression) expression (json/write-str expression))
            cdm-schema (get-cdm-schema source)
            ;; The source key is a UUID; it can't be used as a raw SQL identifier
            ;; (DuckDB attach alias / schema qualifier). Sanitize it to the cache
            ;; database-code (matches every other handler + the stored cache_id),
            ;; while find-source-by-key above still looks up by the raw UUID.
            database-code (sanitize-database-code source-key)
            cache-path (or (:cache-path trex-config) (get-cache-path-from-config))
            start-time (System/currentTimeMillis)]
        (cond
          (or (nil? expression) (and (string? expression) (str/blank? expression)))
          (bad-request "expression is required")

          (str/blank? cdm-schema)
          (bad-request "CDM schema not configured for this source")

          :else
          (try
            (when-not (db/is-attached? db database-code)
              (log/info (format "Attaching cache for %s (%s) from %s" source-key database-code cache-path))
              (db/attach-cache-file! db database-code cache-path))
            (let [qualified-cdm (str database-code "." cdm-schema)
                  cohort-id 999999
                  ;; Circe with generate-stats=true emits two distinct
                  ;; reference styles in the same SQL bundle:
                  ;;   - cohort target table: bare (substituted directly
                  ;;     from `@target_cohort_table`) → must live on the
                  ;;     implicit search path
                  ;;   - 4 stats tables (`cohort_inclusion_result`,
                  ;;     `cohort_inclusion_stats`, `cohort_summary_stats`,
                  ;;     `cohort_censor_stats`): qualified with
                  ;;     `@results_database_schema.<name>`
                  ;; Routing result-schema to `temp.main` lets circe emit
                  ;; `temp.main.cohort_inclusion_result`, which DuckDB
                  ;; resolves to the same temp catalog where the bare
                  ;; cohort target table also lives.
                  result-schema "temp.main"
                  cohort-tbl "temp_inc_cohort"
                  inc-result-tbl "cohort_inclusion_result"
                  inc-stats-tbl "cohort_inclusion_stats"
                  summary-tbl "cohort_summary_stats"
                  censor-tbl "cohort_censor_stats"
                  options-map (build-circe-options qualified-cdm result-schema cohort-id cohort-tbl true)
                  clj-options (circe/java-map->circe-options options-map)
                  temp-tables (into [cohort-tbl inc-result-tbl inc-stats-tbl summary-tbl censor-tbl]
                                    circe-temp-tables)]
              (try
                (doseq [t temp-tables]
                  (db/execute! db (format "DROP TABLE IF EXISTS %s" t)))
                (db/execute! db (format "CREATE TEMP TABLE %s (cohort_definition_id INT, subject_id BIGINT, cohort_start_date DATE, cohort_end_date DATE)" cohort-tbl))
                (db/execute! db (format "CREATE TEMP TABLE %s (cohort_definition_id INT, inclusion_rule_mask BIGINT, person_count BIGINT, mode_id INT)" inc-result-tbl))
                (db/execute! db (format "CREATE TEMP TABLE %s (cohort_definition_id INT, rule_sequence INT, person_count BIGINT, gain_count BIGINT, person_total BIGINT, mode_id INT)" inc-stats-tbl))
                (db/execute! db (format "CREATE TEMP TABLE %s (cohort_definition_id INT, base_count BIGINT, final_count BIGINT, mode_id INT)" summary-tbl))
                (db/execute! db (format "CREATE TEMP TABLE %s (cohort_definition_id INT, lost_count BIGINT, mode_id INT)" censor-tbl))

                (let [inc-result (circe/execute-circe db expression-str clj-options)]
                  (if (:success inc-result)
                    nil
                    (do
                      (log/warn (format "circe execute returned failure for %s (inclusion): %s"
                                        source-key (:error inc-result)))
                      (throw (ex-info (or (:error inc-result)
                                          "The cohort expression is incomplete or invalid.")
                                      {:type :invalid-expression})))))

                (let [;; Rule names come from the cohort definition JSON
                      ;; (the WebAPI cohort_inclusion table that ATLAS
                      ;; normally reads from is not populated in cache mode
                      ;; — circe only writes the four stats tables).
                      expr-json (try (json/read-str expression-str :key-fn keyword)
                                     (catch Exception _ nil))
                      rule-defs (vec (or (:InclusionRules expr-json)
                                         (:inclusionRules expr-json) []))
                      mask-rows (db/query db (format "SELECT inclusion_rule_mask AS mask, person_count AS n FROM %s WHERE cohort_definition_id = %d AND mode_id = 1"
                                                     inc-result-tbl cohort-id))
                      summary-rows (db/query db (format "SELECT base_count, final_count FROM %s WHERE cohort_definition_id = %d AND mode_id = 1"
                                                        summary-tbl cohort-id))
                      total-rows (db/query db (format "SELECT COUNT(DISTINCT person_id) AS cnt FROM %s.person" qualified-cdm))
                      total-count (or (when-let [^java.util.Map r (first total-rows)] (.get r "cnt")) 0)
                      base-count (or (when-let [^java.util.Map r (first summary-rows)] (.get r "base_count")) 0)
                      final-count (or (when-let [^java.util.Map r (first summary-rows)] (.get r "final_count")) 0)
                      rule-count (count rule-defs)
                      ->long (fn [v]
                               (cond (nil? v) 0
                                     (number? v) (long v)
                                     :else (Long/parseLong (str v))))
                      cumulative
                      (mapv
                        (fn [i]
                          (reduce
                            (fn [acc row]
                              (let [mask (->long (.get ^java.util.Map row "mask"))
                                    n (->long (.get ^java.util.Map row "n"))
                                    bits-required (dec (bit-shift-left 1 (inc i)))]
                                (if (= bits-required (bit-and mask bits-required))
                                  (+ acc n)
                                  acc)))
                            0
                            mask-rows))
                        (range rule-count))
                      rate (sample/read-rate db database-code)
                      steps (sample/attrition-steps base-count cumulative rate)
                      rule-counts (vec (map-indexed
                                         (fn [i rule-def]
                                           (merge {:ruleIndex i
                                                   :ruleName (or (:name rule-def)
                                                                 (str "Inclusion Rule " (inc i)))}
                                                  (nth steps i)))
                                         rule-defs))
                      exec-time (- (System/currentTimeMillis) start-time)]
                  (ok (sampled-response {:entryEventCount base-count
                                         :totalPatientCount total-count
                                         :finalCount final-count
                                         :ruleCounts rule-counts
                                         :executionTimeMs exec-time}
                                        rate
                                        [:entryEventCount :totalPatientCount :finalCount]
                                        {:entryEventCountRange :entryEventCount
                                         :finalCountRange :finalCount})))
                (finally
                  (doseq [t temp-tables]
                    (try (db/execute! db (format "DROP TABLE IF EXISTS %s" t))
                         (catch Exception _))))))
            (catch clojure.lang.ExceptionInfo e
              (if (= :invalid-expression (:type (ex-data e)))
                (unprocessable (.getMessage e))
                (do (log/error e "Failed to compute inclusion stats")
                    (internal-error (.getMessage e)))))
            (catch Exception e
              (log/error e "Failed to compute inclusion stats")
              (internal-error (.getMessage e)))))))))

(defn- pg-query
  "Execute a SQL query against PostgreSQL and return results as a vector of maps.
   Each map has string keys matching column names."
  [^Connection conn ^String sql]
  (with-open [^java.sql.Statement stmt (.createStatement conn)
              ^ResultSet rs (.executeQuery stmt sql)]
    (let [^java.sql.ResultSetMetaData meta (.getMetaData rs)
          col-count (.getColumnCount meta)
          ;; Hint at the call site: a ^ResultSet/^ResultSetMetaData binding hint
          ;; does NOT propagate into these closures, so without it Clojure reflects
          ;; (fatal in a native image — "No matching method ... for PgResultSet").
          col-names (mapv (fn [i] (.getColumnLabel ^java.sql.ResultSetMetaData meta (int (inc i))))
                          (range col-count))]
      (loop [rows []]
        (if (.next rs)
          (recur (conj rows
                   (into {}
                     (map (fn [i]
                            ;; (int ...): (inc i) is a long; getObject takes int, so
                            ;; without the cast Clojure reflects even with the hint.
                            [(nth col-names i) (.getObject ^ResultSet rs (int (inc i)))])
                       (range col-count)))))
          rows)))))

(defn- compute-pct
  "Compute percentage rounded to 1 decimal place."
  [n total]
  (if (zero? total)
    0.0
    (/ (Math/round (* 1000.0 (/ (double n) (double total)))) 10.0)))

(defn- table1-handler
  "Compute Table 1 (baseline characteristics) for a generated cohort.
   Queries PostgreSQL directly since the cohort table is written there by WebAPI."
  [{:keys [path-params body-params]}]
  (let [source-key (:source-key path-params)
        source (find-source-by-key source-key)]
    (if-not source
      (not-found (str "Source not found: " source-key))
      (let [{:keys [cohortDefinitionId conceptIds topN]} body-params
            top-n (if (nil? topN) 10 (parse-id topN))
            concept-ids (when (sequential? conceptIds) (mapv parse-id conceptIds))
            cdm-schema (get-cdm-schema source)
            results-schema (get-results-schema source)
            credentials (source->credentials source)]
        (cond
          (nil? cohortDefinitionId)
          (bad-request "cohortDefinitionId is required")

          (not (integer? cohortDefinitionId))
          (bad-request "cohortDefinitionId must be an integer")

          (or (and (some? conceptIds) (not (sequential? conceptIds)))
              (some nil? concept-ids))
          (bad-request "conceptIds must be a list of integers")

          (not (and top-n (pos? top-n)))
          (bad-request "topN must be a positive integer")

          (str/blank? cdm-schema)
          (bad-request "CDM schema not configured for this source")

          (str/blank? results-schema)
          (bad-request "Results schema not configured for this source")

          (not (or (= "postgres" (:dialect credentials))
                   (= "postgresql" (:dialect credentials))))
          (bad-request "Table 1 is only supported for PostgreSQL sources")

          :else
          (try
            (let [jdbc-url (:connection-string credentials)
                  user (:user credentials)
                  password (:password credentials)
                  start-time (System/currentTimeMillis)]
              (with-open [conn (DriverManager/getConnection jdbc-url user password)]
                (.setReadOnly conn true)
                (.setAutoCommit conn false)
                (let [cohort-id (int cohortDefinitionId)
                      ;; Cohort size
                      cohort-size-sql (format "SELECT COUNT(DISTINCT subject_id) as cnt FROM %s.cohort WHERE cohort_definition_id = %d"
                                              results-schema cohort-id)
                      cohort-size (or (some-> (pg-query conn cohort-size-sql) first (get "cnt") long) 0)

                      ;; Total population size
                      total-size-sql (format "SELECT COUNT(DISTINCT person_id) as cnt FROM %s.person" cdm-schema)
                      total-size (or (some-> (pg-query conn total-size-sql) first (get "cnt") long) 0)

                      ;; Gender distribution
                      gender-sql (format
                        "SELECT c.concept_name as characteristic, COUNT(DISTINCT p.person_id) as n
                         FROM %s.cohort co
                         JOIN %s.person p ON p.person_id = co.subject_id
                         JOIN %s.concept c ON c.concept_id = p.gender_concept_id
                         WHERE co.cohort_definition_id = %d
                         GROUP BY c.concept_name
                         ORDER BY n DESC"
                        results-schema cdm-schema cdm-schema cohort-id)
                      gender-rows (mapv (fn [r]
                                          {:characteristic (get r "characteristic")
                                           :n (long (get r "n"))
                                           :pct (compute-pct (get r "n") cohort-size)})
                                    (pg-query conn gender-sql))

                      ;; Age groups
                      age-sql (format
                        "SELECT CASE
                           WHEN EXTRACT(YEAR FROM co.cohort_start_date) - p.year_of_birth < 18 THEN '<18'
                           WHEN EXTRACT(YEAR FROM co.cohort_start_date) - p.year_of_birth BETWEEN 18 AND 34 THEN '18-34'
                           WHEN EXTRACT(YEAR FROM co.cohort_start_date) - p.year_of_birth BETWEEN 35 AND 49 THEN '35-49'
                           WHEN EXTRACT(YEAR FROM co.cohort_start_date) - p.year_of_birth BETWEEN 50 AND 64 THEN '50-64'
                           ELSE '65+'
                         END as characteristic,
                         COUNT(DISTINCT p.person_id) as n
                         FROM %s.cohort co
                         JOIN %s.person p ON p.person_id = co.subject_id
                         WHERE co.cohort_definition_id = %d
                         GROUP BY characteristic
                         ORDER BY MIN(EXTRACT(YEAR FROM co.cohort_start_date) - p.year_of_birth)"
                        results-schema cdm-schema cohort-id)
                      age-rows (mapv (fn [r]
                                       {:characteristic (get r "characteristic")
                                        :n (long (get r "n"))
                                        :pct (compute-pct (get r "n") cohort-size)})
                                 (pg-query conn age-sql))

                      ;; Top conditions
                      conditions-sql (if (seq concept-ids)
                                       (format
                                         "SELECT c.concept_name as characteristic, co2.condition_concept_id as concept_id,
                                                 COUNT(DISTINCT co2.person_id) as n
                                          FROM %s.cohort co
                                          JOIN %s.condition_occurrence co2 ON co2.person_id = co.subject_id
                                          JOIN %s.concept c ON c.concept_id = co2.condition_concept_id
                                          WHERE co.cohort_definition_id = %d
                                            AND co2.condition_concept_id IN (%s)
                                          GROUP BY c.concept_name, co2.condition_concept_id
                                          ORDER BY n DESC"
                                         results-schema cdm-schema cdm-schema cohort-id
                                         (str/join "," concept-ids))
                                       (format
                                         "SELECT c.concept_name as characteristic, co2.condition_concept_id as concept_id,
                                                 COUNT(DISTINCT co2.person_id) as n
                                          FROM %s.cohort co
                                          JOIN %s.condition_occurrence co2 ON co2.person_id = co.subject_id
                                          JOIN %s.concept c ON c.concept_id = co2.condition_concept_id
                                          WHERE co.cohort_definition_id = %d
                                          GROUP BY c.concept_name, co2.condition_concept_id
                                          ORDER BY n DESC
                                          LIMIT %d"
                                         results-schema cdm-schema cdm-schema cohort-id top-n))
                      condition-rows (mapv (fn [r]
                                             {:characteristic (get r "characteristic")
                                              :conceptId (long (get r "concept_id"))
                                              :n (long (get r "n"))
                                              :pct (compute-pct (get r "n") cohort-size)})
                                       (pg-query conn conditions-sql))

                      ;; Top drugs
                      drugs-sql (if (seq concept-ids)
                                  (format
                                    "SELECT c.concept_name as characteristic, de.drug_concept_id as concept_id,
                                            COUNT(DISTINCT de.person_id) as n
                                     FROM %s.cohort co
                                     JOIN %s.drug_exposure de ON de.person_id = co.subject_id
                                     JOIN %s.concept c ON c.concept_id = de.drug_concept_id
                                     WHERE co.cohort_definition_id = %d
                                       AND de.drug_concept_id IN (%s)
                                     GROUP BY c.concept_name, de.drug_concept_id
                                     ORDER BY n DESC"
                                    results-schema cdm-schema cdm-schema cohort-id
                                    (str/join "," concept-ids))
                                  (format
                                    "SELECT c.concept_name as characteristic, de.drug_concept_id as concept_id,
                                            COUNT(DISTINCT de.person_id) as n
                                     FROM %s.cohort co
                                     JOIN %s.drug_exposure de ON de.person_id = co.subject_id
                                     JOIN %s.concept c ON c.concept_id = de.drug_concept_id
                                     WHERE co.cohort_definition_id = %d
                                     GROUP BY c.concept_name, de.drug_concept_id
                                     ORDER BY n DESC
                                     LIMIT %d"
                                    results-schema cdm-schema cdm-schema cohort-id top-n))
                      drug-rows (mapv (fn [r]
                                        {:characteristic (get r "characteristic")
                                         :conceptId (long (get r "concept_id"))
                                         :n (long (get r "n"))
                                         :pct (compute-pct (get r "n") cohort-size)})
                                  (pg-query conn drugs-sql))

                      exec-time (- (System/currentTimeMillis) start-time)]
                  (ok {:cohortSize cohort-size
                       :totalSize total-size
                       :executionTimeMs exec-time
                       :sections [{:name "Gender" :type "demographics" :rows gender-rows}
                                  {:name "Age Group" :type "demographics" :rows age-rows}
                                  {:name "Conditions" :type "condition" :rows condition-rows}
                                  {:name "Drugs" :type "drug" :rows drug-rows}]}))))
            (catch Exception e
              (log/error e "Failed to compute Table 1")
              (internal-error (.getMessage e)))))))))

;; Agent reverse-proxy
;;
;; The Pythia agent runs as a Deno function in the trex node, mounted under a
;; trusted plugin scope (core TRUSTED_PLUGIN_SCOPES) and gated by
;; authContext + pluginAuthz, which requires `apikey: <service_role>`. The
;; mount depends on how the plugin was installed — registry installs publish
;; as @ohdsi/pythia-agent (GitHub Packages only accepts owner-scoped names)
;; and mount at :8001/plugins/ohdsi/pythia; dev checkouts still mount the
;; @trex-scoped package at :8001/plugins/trex/pythia. The agent entry name is
;; `pythia` either way, so only the scope segment differs; the upstream is
;; probed once on first use (see resolve-agent-upstream).
;;
;; The browser POSTs to /WebAPI/trex/pythia/* on :8080 (the canonical
;; external path, unchanged regardless of the plugin's scope); we also keep
;; accepting /WebAPI/trexsql/agent/* for stale frontend bundles still pointed
;; at the old path. Both external prefixes are normalized onto the internal
;; /agent/*path route by trexsql.servlet/wrap-strip-context (see
;; agent-proxy-external-prefixes there), so a single handler here forwards
;; both, injecting the service_role key and relaying the user's Authorization
;; bearer. The native in-lib agent handler (trexsql.agent.routes) is no
;; longer mounted.

(def ^:dynamic *trex-upstream-base-override*
  "Tests bind this to a base URL, or to :unset for \"not configured\"; nil
   means read the environment."
  nil)

(defn trex-upstream-base
  "Base URL of the trex node the proxies forward to (TREX_UPSTREAM_BASE, e.g.
   http://trex:8001), without a trailing slash, or nil when not configured.
   Set it when trex runs beside WebAPI rather than hosting it."
  []
  (let [raw (cond
              (= :unset *trex-upstream-base-override*) nil
              (some? *trex-upstream-base-override*) *trex-upstream-base-override*
              :else (System/getenv "TREX_UPSTREAM_BASE"))]
    (when-not (str/blank? raw)
      (str/replace raw #"/+$" ""))))

(defn agent-upstream-candidates
  "Candidate mounts for the Pythia agent function on the trex node at
   node-base (default: this host), probed in order. @ohdsi first: that is the
   published/registry form; the @trex form is the dev-checkout fallback and
   the pre-@ohdsi default."
  ([] (agent-upstream-candidates nil))
  ([node-base]
   (let [base (or node-base "http://localhost:8001")]
     [(str base "/plugins/ohdsi/pythia")
      (str base "/plugins/trex/pythia")])))

(defn- http-probe [url]
  (try
    (:status (client/request {:method :get
                              :url url
                              :throw-exceptions false
                              :socket-timeout 3000
                              :connection-timeout 2000}))
    (catch Exception _ nil)))

(defn probe-agent-upstream
  "Find the agent mount on the trex node at node-base. Returns
   {:base <url> :answered? <bool>}: the first candidate whose mount answers
   anything but 404 for GET /eve/v1/info (401 means mounted but
   unauthenticated, which still identifies the mount — the probe sends no
   credentials on purpose), or, when none answers, the @trex mount (the
   pre-@ohdsi behavior) with :answered? false so the caller knows it was a
   guess. BAO_AGENT_UPSTREAM_BASE overrides probing entirely.

   probe-fn is injectable for tests: (probe-fn url) -> status int or nil."
  [probe-fn node-base]
  (let [override (System/getenv "BAO_AGENT_UPSTREAM_BASE")
        candidates (agent-upstream-candidates node-base)]
    (if-not (str/blank? override)
      {:base override :answered? true}
      (if-let [found (some (fn [base]
                             (let [status (probe-fn (str base "/eve/v1/info"))]
                               (when (and status (not= 404 status)) base)))
                           candidates)]
        {:base found :answered? true}
        {:base (last candidates) :answered? false}))))

(defn resolve-agent-upstream
  "The agent upstream base as a string; see probe-agent-upstream. The
   candidates are on the trex node named by TREX_UPSTREAM_BASE, or on this
   host when that is unset."
  ([] (resolve-agent-upstream http-probe))
  ([probe-fn] (resolve-agent-upstream probe-fn (trex-upstream-base)))
  ([probe-fn node-base] (:base (probe-agent-upstream probe-fn node-base))))

(defn- cached-when
  "A derefable that calls f on each deref until its result satisfies ok?, then
   keeps that result.

   The service key and the agent mount used to be read once, on the first
   request, and kept whatever came back. With trex in the same process that
   was safe: it was up before WebAPI was. With trex beside WebAPI the first
   request can arrive before trex has written its key or mounted the agent,
   and a remembered nil key or guessed mount then failed every request until
   WebAPI was restarted."
  [ok? f]
  (let [settled (atom nil)]
    (reify clojure.lang.IDeref
      (deref [_]
        (if-let [[v] @settled]
          v
          (let [v (f)]
            (when (ok? v) (reset! settled [v]))
            v))))))

(def ^:private agent-upstream
  "The probed agent mount, settled once a mount has actually answered."
  (cached-when :answered? #(probe-agent-upstream http-probe (trex-upstream-base))))

(def ^:private agent-upstream-base
  (reify clojure.lang.IDeref
    (deref [_] (:base @agent-upstream))))

(defn- jdbc-url-from-database-url
  "Convert a postgres:// connection URL (DATABASE_URL) into a jdbc:postgresql
   URL plus user/password, so the trex metadata DB can be read via
   DriverManager. Returns {:jdbc-url :user :password} or nil."
  [database-url]
  (when-not (str/blank? database-url)
    (try
      (let [u (java.net.URI. database-url)
            user-info (.getUserInfo u)
            [user password] (when user-info (str/split user-info #":" 2))
            host (.getHost u)
            port (let [p (.getPort u)] (if (pos? p) p 5432))
            db-path (.getPath u)]
        {:jdbc-url (str "jdbc:postgresql://" host ":" port db-path)
         :user user
         :password password})
      (catch Exception e
        (log/warn (format "Failed to parse DATABASE_URL: %s" (.getMessage e)))
        nil))))

(defn- read-service-role-key
  "Read auth.serviceRoleKey from the trex metadata DB (trexdb.setting). The
   value is a JSON-quoted string; strip the surrounding quotes. Falls back to
   the BAO_AGENT_SERVICE_ROLE_KEY env var if the DB read is unavailable."
  []
  (or
    (when-let [{:keys [jdbc-url user password]}
               (jdbc-url-from-database-url (System/getenv "DATABASE_URL"))]
      (try
        (with-open [^Connection conn (DriverManager/getConnection jdbc-url user password)]
          (.setReadOnly conn true)
          (let [rows (pg-query conn "SELECT value FROM trexdb.setting WHERE key='auth.serviceRoleKey'")
                raw (some-> rows first (get "value") str)]
            (when-not (str/blank? raw)
              ;; jsonb value comes back JSON-quoted, e.g. "\"eyJ...\"" — strip.
              (let [trimmed (str/trim raw)]
                (if (and (str/starts-with? trimmed "\"") (str/ends-with? trimmed "\""))
                  (subs trimmed 1 (dec (count trimmed)))
                  trimmed)))))
        (catch Exception e
          (log/warn (format "Failed to read serviceRoleKey from DB: %s" (.getMessage e)))
          nil)))
    (let [env-key (System/getenv "BAO_AGENT_SERVICE_ROLE_KEY")]
      (when-not (str/blank? env-key)
        (log/info "Using BAO_AGENT_SERVICE_ROLE_KEY env fallback for agent proxy")
        env-key))))

(def ^:private service-role-key
  "The service_role key, kept once it has been read."
  (cached-when #(not (str/blank? %)) read-service-role-key))

(defn- normalize-proxy-body
  "Normalize a ring request :body for re-sending upstream. The servlet
   middleware parses JSON request bodies into Clojure collections — re-encode
   those (including empty {} / []) so the upstream gets valid JSON. Bodyless
   requests (GET /eve/v1/health) and non-JSON requests leave :body as the raw
   InputStream — slurp and forward verbatim (nil when empty) instead of
   feeding it to the JSON encoder, which throws (mirrors the d2e-compat
   proxy's shouldReserializeParsedBody, #139)."
  [b]
  (cond
    (nil? b) nil
    (string? b) (when-not (str/blank? b) b)
    (coll? b) (json/write-str b)
    (instance? java.io.InputStream b) (let [s (slurp b)]
                                        (when-not (str/blank? s) s))
    :else (str b)))

(def agent-proxy-external-prefixes
  "External URI prefixes (as seen by the servlet, i.e. including /WebAPI)
   that should be reverse-proxied to the Pythia agent function. Consulted by
   trexsql.servlet/wrap-strip-context, which normalizes any match onto the
   internal /agent/*path route ahead of the generic /WebAPI/trexsql strip —
   see agent-proxy-handler for how the upstream URL is then built from the
   wildcard remainder.
     /WebAPI/trex/pythia   -> canonical mount (new @trex-scoped agents plugin)
     /WebAPI/trexsql/agent -> back-compat alias for stale frontend bundles"
  ["/WebAPI/trex/pythia" "/WebAPI/trexsql/agent"])

(def ^:private proxy-timeouts
  ;; Long socket timeout: a single agent turn can stream over many seconds
  ;; (tool execution between deltas).
  {:socket-timeout 300000
   :connection-timeout 10000})

(defn- vouched-forward
  "Forward `request` to `base` as the WebAPI user `login`: the service_role
   key and the headers that name the user to trex. Whatever the browser sent
   under those names is dropped first — the vouch is the proxy's to make.

   The user's own Authorization goes along only with :relay-authorization?.
   The agent needs it (its tools call WebAPI back with it). Nothing else on
   the node can verify a WebAPI token, and routes there that prefer
   Authorization over apikey would reject the request on it; without it the
   node gives the request the vouched user's own credentials."
  [request base key login {:keys [relay-authorization?]}]
  (let [auth (get-in request [:headers "authorization"])
        extra (cond-> (merge {"apikey" key}
                             (identity/vouch-headers login (identity/permitted? "trex:admin")))
                (and relay-authorization? (not (str/blank? auth))) (assoc "authorization" auth))]
    (proxy/proxy-request (update request :headers
                                 #(dissoc (identity/strip-untrusted %) "authorization"))
                         base extra proxy-timeouts)))

(defn- headless-upstream [] (System/getenv "BAO_HEADLESS_UPSTREAM_BASE"))

(defn- agent-proxy-handler
  "Reverse-proxy the Pythia agent-proxy prefixes → the Pythia function on the
   trex node. Injects the service_role apikey, relays the incoming
   Authorization bearer, and streams the SSE response back unbuffered.

   Both external prefixes (/WebAPI/trex/pythia/* canonical,
   /WebAPI/trexsql/agent/* back-compat) are normalized by
   trexsql.servlet/wrap-strip-context onto the same internal /agent/*path
   Reitit route, so :uri here is always \"/agent/<remainder>\" regardless of
   which prefix the browser used. We build the upstream path from the
   Reitit wildcard capture (:path-params :path) rather than from :uri, so
   the internal \"/agent\" segment never leaks into the upstream URL.

   With TREX_WEBAPI_AUTH=true (WebAPI hosting trex behind its own login) the
   caller must be a logged-in WebAPI user holding `trex:pythia`, and the
   request is forwarded as that user — see vouched-forward. Without it any
   logged-in WebAPI user may call the agent. Only a WebAPI that has no sign-in
   method at all (identity/security-disabled?) is served without a login."
  [request]
  (let [key @service-role-key
        vouching? (identity/webapi-auth-enabled?)
        login (identity/login request)]
    (cond
      (str/blank? key)
      (service-unavailable "Agent service_role key unavailable")

      (and (nil? login) (or vouching? (not (identity/security-disabled?))))
      (unauthorized "Sign in to WebAPI to use Pythia")

      (and vouching? (not (identity/permitted? "trex:pythia")))
      (forbidden "Missing permission trex:pythia")

      :else
      (let [;; The servlet middleware parses JSON request bodies into a
            ;; keyword-keyed Clojure map; re-encode it to JSON so the upstream
            ;; node gets valid JSON (the proxy's generic (str body) would emit
            ;; {:k ...}). Bodyless requests (GET /eve/v1/health) leave :body
            ;; as the raw InputStream, which normalize-proxy-body slurps
            ;; instead of handing to the JSON encoder.
            body (normalize-proxy-body (:body request))
            remainder (or (get-in request [:path-params :path]) "")
            headless? (str/starts-with? remainder "headless/")
            headless-base (headless-upstream)
            upstream (assoc request :body body :uri (str "/" remainder))]
        (cond
          headless?
          (if (and vouching? (not (str/blank? headless-base))
                   (re-matches #"headless/eve/v1/(info|health|session(/[a-zA-Z0-9_-]+(/(stream|cancel))?)?)" remainder))
            (vouched-forward (assoc upstream :uri (subs remainder 8))
                             headless-base key login {:relay-authorization? true})
            (response 404 {:error "NOT_FOUND"}))

          vouching?
          (vouched-forward upstream @agent-upstream-base key login
                           {:relay-authorization? true})
          :else
          (let [auth (get-in request [:headers "authorization"])
                extra (cond-> {"apikey" key}
                        (not (str/blank? auth)) (assoc "authorization" auth))]
            ;; :as :stream keeps the body unbuffered so SSE chunks flow
            ;; through as they arrive. The identity headers are dropped here
            ;; too: the node honours them next to the service key, so a
            ;; browser that could pass them through would choose who it is.
            (proxy/proxy-request (update upstream :headers identity/strip-untrusted)
                                 @agent-upstream-base extra proxy-timeouts)))))))

(defn- trex-proxy-handler
  "Reverse-proxy /WebAPI/trex/* → the trex node at TREX_UPSTREAM_BASE, as the
   WebAPI user making the call. This is how every trex endpoint sits behind
   WebAPI's login when trex runs beside WebAPI: the node itself is not
   reachable from outside.

   Always authenticated, whatever TREX_WEBAPI_AUTH says: without a vouched
   user this would hand any caller the service_role key's reach. The caller
   needs `trex:access`; `trex:admin` additionally makes them a trex admin.

   The body is the stream the client sent, unread (trexsql.servlet/create-app
   keeps the parsing middleware off this route), so forms and uploads arrive
   as they were."
  [request]
  (let [base (trex-upstream-base)
        key (when base @service-role-key)
        login (identity/login request)]
    (cond
      (nil? base) (not-found "Endpoint not found")
      (nil? login) (unauthorized "Sign in to WebAPI to use trex")
      (not (identity/permitted? "trex:access")) (forbidden "Missing permission trex:access")
      (str/blank? key) (service-unavailable "trex service_role key unavailable")
      :else
      (let [remainder (or (get-in request [:path-params :path]) "")]
        (vouched-forward (assoc request :uri (str "/" remainder))
                         base key login {:relay-authorization? false})))))

;; Router

(defn- access-granted? [access request]
  (case access
    :signed-in true
    :source-admin (identity/source-admin?)
    (:read :write) (identity/source-permitted? (get-in request [:path-params :source-key]) access)))

(defn- wrap-access
  "Enforce the :access a route declares. Runs on the request thread, before a
   handler can move work elsewhere: WebAPI's security context is bound to it.

     :read / :write  that access to the source in the path
     :source-admin   may manage every source
     :signed-in      any WebAPI user; the handler narrows the rest itself
     :handler        the handler does its own check

   A route that declares nothing is refused. Without any sign-in method in
   WebAPI there are no users, and every route but the :handler ones is open."
  [handler access]
  (fn [request]
    (cond
      (= :handler access) (handler request)
      (nil? access) (if (= :options (:request-method request))
                      (handler request)
                      (forbidden "Endpoint declares no access rule"))
      (identity/security-disabled?) (handler request)
      (nil? (identity/login request)) (unauthorized "Sign in to WebAPI to use trexsql")
      (access-granted? access request) (handler request)
      :else (forbidden (case access
                         :source-admin "Missing permission write:source"
                         (str "Missing " (name access) " access to source "
                              (get-in request [:path-params :source-key])))))))

(def ^:private access-middleware
  {:name ::access
   :compile (fn [{:keys [access]} _]
              (fn [handler] (wrap-access handler access)))})

(def routes
  "WebAPI routes. Each endpoint states its :access, see wrap-access."
  (vec
    (concat
      [["/cache/jobs" {:get {:handler list-cache-jobs-handler :access :signed-in}}]
       ;; Keyed by file rather than by source so orphaned caches, whose dataset
       ;; is already gone, can still be listed and reclaimed. Must stay ahead of
       ;; "/:source-key" so "cache" is not swallowed as a source key.
       ["/cache/files" {:get {:handler list-cache-files-handler :access :signed-in}}]
       ["/cache/files/:database-code" {:delete {:handler delete-cache-file-handler :access :signed-in}}]
       ["/study/jobs" {:get {:handler list-study-jobs-handler :access :signed-in}}]
       ["/study/env" {:post {:handler setup-env-handler :access :source-admin}}]
       ["/study/envs" {:get {:handler list-envs-handler :access :source-admin}}]
       ["/:source-key"
        ["/cache" {:post {:handler create-cache-handler :access :write}
                   :delete {:handler delete-cache-handler :access :write}}]
        ;; Portals poll this for users who hold no role on the source yet.
        ["/cache/status" {:get {:handler get-cache-status-handler :access :signed-in}}]
        ["/cache/count" {:post {:handler (queued-preview count-patients-handler) :access :read}}]
        ["/cache/inclusion" {:post {:handler (queued-preview count-inclusion-handler) :access :read}}]
        ["/cache/table1" {:post {:handler table1-handler :access :read}}]
        ["/cache/job" {:delete {:handler cancel-cache-job-handler :access :write}}]
        ;; The request names server paths and schemas, so a source grant is not enough.
        ["/study/execute" {:post {:handler execute-study-handler :access :source-admin}}]
        ["/study/status" {:get {:handler get-study-status-handler :access :read}}]
        ["/study/cancel" {:delete {:handler cancel-study-handler :access :write}}]
        ["/circe/execute" {:post {:handler execute-circe-handler :access :write}}]
        ["/circe/render" {:post {:handler render-circe-handler :access :read}}]
        ["/vocab/search" {:get {:handler search-vocab-handler :access :read}}]]
       ;; Agent endpoints are reverse-proxied to the :8001 Pythia function
       ;; (see agent-proxy-handler). The catch-all "/agent/*path" covers
       ;; /agent/chat and /agent/chat/health. Both external prefixes in
       ;; agent-proxy-external-prefixes — /WebAPI/trex/pythia/* (canonical)
       ;; and /WebAPI/trexsql/agent/* (back-compat) — are normalized onto
       ;; this same internal route by trexsql.servlet/wrap-strip-context.
       ["/agent/*path" {:handler agent-proxy-handler :access :handler :no-doc true}]
       ;; Everything else under /WebAPI/trex/* (normalized onto /trex-proxy by
       ;; trexsql.servlet/wrap-strip-context) goes to the trex node as the
       ;; calling WebAPI user.
       ["/trex-proxy" {:handler trex-proxy-handler :access :handler :no-doc true}]
       ["/trex-proxy/*path" {:handler trex-proxy-handler :access :handler :no-doc true}]])))

(defn- create-proxy-handler [target-url]
  (fn [request]
    (proxy/proxy-request request target-url)))

(defn- build-proxy-routes [routes-map]
  (vec
    (mapcat
      (fn [[path-prefix target-url]]
        (let [handler {:handler (create-proxy-handler target-url)
                       :access :signed-in
                       :no-doc true}]
          [[(str "/" path-prefix) handler]
           [(str "/" path-prefix "/*path") handler]]))
      routes-map)))

(defn create-router
  "Create Reitit Ring router for WebAPI endpoints."
  []
  (let [proxy-routes (build-proxy-routes (config/get-proxy-routes))
        all-routes (vec (concat proxy-routes routes))]
    (ring/ring-handler
      (ring/router all-routes {:conflicts nil
                               :data {:middleware [access-middleware]}})
      (ring/create-default-handler
        {:not-found (constantly (not-found "Endpoint not found"))
         :method-not-allowed (constantly (response 405 {:error "METHOD_NOT_ALLOWED"
                                                         :message "Method not allowed"}))}))))
