package org.trex.webapi;

import java.util.Collection;
import java.util.Map;

import org.ohdsi.vocabulary.Concept;

/** Answers a WebAPI concept search ({@code POST /vocabulary/{sourceKey}/search}) for the sources it serves. */
public interface ConceptSearchHandler {

    /**
     * The concepts matching search, a ConceptSearch body keyed by its JSON property names, or null when this
     * handler does not serve the source.
     */
    Collection<Concept> search(String sourceKey, Map<String, Object> search) throws Exception;
}
