(ns trexsql.webapi.concept-search-filter-test
  (:require [clojure.test :refer [deftest is testing]])
  (:import [com.fasterxml.jackson.databind ObjectMapper]
           [jakarta.servlet FilterChain ServletInputStream ServletOutputStream]
           [jakarta.servlet.http HttpServletRequest HttpServletResponse]
           [java.io ByteArrayInputStream ByteArrayOutputStream]
           [java.nio.charset StandardCharsets]
           [java.util ArrayList]
           [java.util.function Predicate]
           [org.ohdsi.vocabulary Concept]
           [org.trex.webapi ConceptSearchFilter ConceptSearchHandler]))

(defn- input-stream ^ServletInputStream [^bytes body]
  (let [in (ByteArrayInputStream. body)]
    (proxy [ServletInputStream] []
      (isFinished [] (zero? (.available in)))
      (isReady [] true)
      (setReadListener [_])
      (read
        ([] (.read in))
        ([b] (.read in ^bytes b))
        ([b off len] (.read in ^bytes b (int off) (int len)))))))

(defn- request ^HttpServletRequest [uri ^String body]
  (let [bytes (.getBytes body StandardCharsets/UTF_8)]
    (reify HttpServletRequest
      (getMethod [_] "POST")
      (getRequestURI [_] uri)
      (getContextPath [_] "/WebAPI")
      (getInputStream [_] (input-stream bytes)))))

(defn- response [out status]
  (let [stream (proxy [ServletOutputStream] []
                 (isReady [] true)
                 (setWriteListener [_])
                 (write
                   ([b] (if (integer? b) (.write ^ByteArrayOutputStream out (int b)) (.write ^ByteArrayOutputStream out ^bytes b)))
                   ([b off len] (.write ^ByteArrayOutputStream out ^bytes b (int off) (int len)))))]
    (reify HttpServletResponse
      (setStatus [_ s] (reset! status s))
      (setContentType [_ _])
      (setCharacterEncoding [_ _])
      (getOutputStream [_] stream))))

(defn- concept [id name]
  (let [c (Concept.)]
    (set! (.conceptId c) (long id))
    (set! (.conceptName c) name)
    c))

(defn- new-filter [handler readable?]
  (let [ctor (doto (.getDeclaredConstructor ConceptSearchFilter
                                            (into-array Class [ConceptSearchHandler ObjectMapper Predicate]))
               (.setAccessible true))]
    (.newInstance ctor (object-array [handler (ObjectMapper.)
                                      (reify Predicate (test [_ k] (boolean (readable? k))))]))))

(defn- run-filter
  "Sends a POST to uri through the filter; returns what reached WebAPI (or nil) and the filter's own answer."
  [handler readable? uri body]
  (let [f (new-filter handler readable?)
        out (ByteArrayOutputStream.)
        status (atom nil)
        passed (atom nil)
        chain (reify FilterChain
                (doFilter [_ req _]
                  (reset! passed (String. (.readAllBytes (.getInputStream req)) StandardCharsets/UTF_8))))
        m (doto (.getDeclaredMethod ConceptSearchFilter "doFilterInternal"
                                    (into-array Class [HttpServletRequest HttpServletResponse FilterChain]))
            (.setAccessible true))]
    (.invoke m f (object-array [(request uri body) (response out status) chain]))
    {:passed @passed :status @status :body (String. (.toByteArray out) StandardCharsets/UTF_8)}))

(defn- handler [calls result]
  (reify ConceptSearchHandler
    (search [_ source-key search]
      (swap! calls conj [source-key (into {} search)])
      result)))

(deftest answers-searches-the-handler-serves
  (let [calls (atom [])
        r (run-filter (handler calls (ArrayList. [(concept 4329847 "Myocardial infarction")]))
                      (constantly true)
                      "/WebAPI/vocabulary/demo%20hana/search"
                      "{\"QUERY\":\"heart\",\"DOMAIN_ID\":[\"Condition\"]}")]
    (is (nil? (:passed r)))
    (is (= 200 (:status r)))
    (is (= [["demo hana" {"QUERY" "heart" "DOMAIN_ID" ["Condition"]}]] @calls))
    (let [[c] (.readValue (ObjectMapper.) ^String (:body r) java.util.List)]
      (is (= 4329847 (get c "CONCEPT_ID")))
      (is (= "Myocardial infarction" (get c "CONCEPT_NAME"))))))

(deftest leaves-other-requests-to-webapi
  (let [body "{\"QUERY\":\"heart\"}"]
    (testing "a source the handler does not serve keeps its body"
      (let [r (run-filter (handler (atom []) nil) (constantly true) "/WebAPI/vocabulary/pg/search" body)]
        (is (= body (:passed r)))
        (is (nil? (:status r)))))
    (testing "a caller without read access never reaches the handler"
      (let [calls (atom [])
            r (run-filter (handler calls (ArrayList.)) (constantly false) "/WebAPI/vocabulary/h/search" body)]
        (is (= body (:passed r)))
        (is (empty? @calls))))
    (testing "a failing handler or an unreadable body"
      (let [failing (reify ConceptSearchHandler (search [_ _ _] (throw (RuntimeException. "boom"))))]
        (is (= body (:passed (run-filter failing (constantly true) "/WebAPI/vocabulary/h/search" body)))))
      (is (= "not json" (:passed (run-filter (handler (atom []) (ArrayList.)) (constantly true)
                                             "/WebAPI/vocabulary/h/search" "not json")))))))

(deftest only-the-search-endpoint-is-matched
  (let [m (doto (.getDeclaredMethod ConceptSearchFilter "sourceKey" (into-array Class [HttpServletRequest]))
            (.setAccessible true))
        source-key (fn [uri] (.invoke m nil (object-array [(request uri "")])))]
    (is (= "h" (source-key "/WebAPI/vocabulary/h/search")))
    (is (= "h" (source-key "/WebAPI/vocabulary/h/search/")))
    (is (nil? (source-key "/WebAPI/vocabulary/h/search/heart")))
    (is (nil? (source-key "/WebAPI/vocabulary/h/lookup/identifiers")))
    (is (nil? (source-key "/WebAPI/vocabulary/search")))))
