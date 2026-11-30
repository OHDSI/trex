(ns trexsql.webapi.cache-first-search-provider-test
  (:require [clojure.test :refer [deftest is testing]])
  (:import [java.util ArrayList]
           [org.ohdsi.vocabulary Concept SearchProvider SearchProviderConfig]
           [org.springframework.beans.factory ObjectProvider]
           [org.trex.webapi CacheFirstSearchProvider]))

(defn- provider [priority supported? result]
  (reify SearchProvider
    (supports [_ _] supported?)
    (getPriority [_] priority)
    (executeSearch [_ _ _ _] result)))

(defn- providers-of [coll-fn]
  (reify ObjectProvider
    (stream [_] (.stream ^java.util.Collection (coll-fn)))))

(defn- concepts [& names]
  (ArrayList. ^java.util.Collection
              (mapv (fn [n] (let [c (Concept.)] (set! (.conceptName c) n) c)) names)))

(defn- search [^SearchProvider p]
  (mapv #(.conceptName ^Concept %)
        (.executeSearch p (SearchProviderConfig. "source" "v5") "aspirin" "10")))

(deftest cache-first-search-provider
  (testing "a cached source is answered from the cache, even with no hits"
    (let [all (atom [])
          p (CacheFirstSearchProvider. (provider 1 true (concepts))
                                       (providers-of #(deref all)))]
      (reset! all [p (provider 100 true (concepts "from-database"))])
      (is (= [] (search p)))))

  (testing "a source without a cache falls through to the next provider by priority"
    (let [all (atom [])
          p (CacheFirstSearchProvider. (provider 1 true nil)
                                       (providers-of #(deref all)))]
      (reset! all [(provider 100 true (concepts "from-database"))
                   p
                   (provider 50 false (concepts "unsupported"))
                   (provider 60 true (concepts "preferred"))])
      (is (= ["preferred"] (search p)))))

  (testing "no other provider leaves the result empty"
    (let [all (atom [])
          p (CacheFirstSearchProvider. (provider 1 true nil)
                                       (providers-of #(deref all)))]
      (reset! all [p])
      (is (= [] (search p))))))
