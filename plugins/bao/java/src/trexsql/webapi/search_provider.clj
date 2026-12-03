(ns trexsql.webapi.search-provider
  (:require [trexsql.core :as core]
            [trexsql.vocab :as vocab]
            [trexsql.webapi.hana-search :as hana-search]
            [clojure.tools.logging :as log])
  (:import [org.ohdsi.vocabulary Concept SearchProvider SearchProviderConfig]
           [org.springframework.core.env Environment])
  (:gen-class
   :name org.trex.webapi.TrexSQLSearchProvider
   :implements [org.ohdsi.vocabulary.SearchProvider org.trex.webapi.ConceptSearchHandler]
   :init init-state
   :state state
   :constructors {[org.springframework.core.env.Environment] []}))

(defn -init-state [^Environment env]
  [[] {:env env
       ;; Absolute, as the servlet resolves it: a plugin sharing this process may
       ;; change the working directory after startup.
       :cache-path (-> (java.nio.file.Paths/get
                        (.getProperty env "trexsql.cache-path" "./data/cache")
                        (make-array String 0))
                       .toAbsolutePath .normalize str)}])

(defn -supports [this vocabulary-version-key]
  (boolean (some? @core/current-database)))
(defn -getPriority [this] 1)

(defn- row->concept [^java.util.HashMap row]
  (let [c (Concept.)]
    ;; Native query results arrive as strings: (long "201826") threw, and
    ;; VocabularyService turned that into an empty result for every search.
    (set! (.conceptId c) (some-> (.get row "concept_id") str Long/parseLong))
    (set! (.conceptName c) (.get row "concept_name"))
    (set! (.domainId c) (.get row "domain_id"))
    (set! (.vocabularyId c) (.get row "vocabulary_id"))
    (set! (.conceptClassId c) (.get row "concept_class_id"))
    (set! (.standardConcept c) (.get row "standard_concept"))
    (set! (.conceptCode c) (.get row "concept_code"))
    (set! (.invalidReason c) (.get row "invalid_reason"))
    c))

(defn- map-results-to-concepts [results]
  (java.util.ArrayList. ^java.util.Collection (mapv row->concept results)))

;; A source whose vocabulary is in an attached HANA catalog is searched on HANA
;; (nil when that fails). Any other source is searched in its TrexSQL cache, or
;; gets nil without one, so the caller can hand the search to another provider.
(defn -executeSearch [this ^SearchProviderConfig config ^String query ^String rows]
  (let [{:keys [cache-path]} (.state this)
        source-key (.getSourceKey config)
        hana-result (hana-search/execute-search source-key query rows)]
    (if-not (= hana-result ::hana-search/not-hana)
      hana-result
      (let [cache-file (java.io.File. (str cache-path "/" source-key ".db"))]
        (if-not (.exists cache-file)
          (do (log/debug (str "No TrexSQL cache for source: " source-key))
              nil)
          (let [max-rows (hana-search/max-rows rows)
                db (core/get-database)
                options {:database-code source-key
                         :max-rows max-rows
                         :cache-path cache-path}
                results (vocab/search-vocab db query options)]
            (map-results-to-concepts results)))))))

;; POST /vocabulary/{sourceKey}/search (see org.trex.webapi.ConceptSearchFilter):
;; HANA sources only, nil hands the request back to WebAPI.
(defn -search [this ^String source-key ^java.util.Map search]
  (hana-search/concept-search source-key search))
