package org.trex.webapi;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.Optional;

import org.ohdsi.vocabulary.Concept;
import org.ohdsi.vocabulary.SearchProvider;
import org.ohdsi.vocabulary.SearchProviderConfig;
import org.springframework.beans.factory.ObjectProvider;

/**
 * Searches the TrexSQL cache when the source has one and otherwise hands the
 * search to the next provider. WebAPI picks a provider by vocabulary version
 * only, so without this a source that has no cache would always get an empty
 * result from the cache provider.
 */
public class CacheFirstSearchProvider implements SearchProvider {

    private final SearchProvider cacheProvider;
    private final ObjectProvider<SearchProvider> allProviders;

    public CacheFirstSearchProvider(SearchProvider cacheProvider,
                                    ObjectProvider<SearchProvider> allProviders) {
        this.cacheProvider = cacheProvider;
        this.allProviders = allProviders;
    }

    @Override
    public boolean supports(String vocabularyVersionKey) {
        return cacheProvider.supports(vocabularyVersionKey);
    }

    @Override
    public int getPriority() {
        return cacheProvider.getPriority();
    }

    @Override
    public Collection<Concept> executeSearch(SearchProviderConfig config, String query, String rows)
            throws Exception {
        Collection<Concept> cached = cacheProvider.executeSearch(config, query, rows);
        if (cached != null) {
            return cached;
        }
        Optional<SearchProvider> next = allProviders.stream()
                .filter(p -> p != this)
                .sorted(Comparator.comparingInt(SearchProvider::getPriority))
                .filter(p -> p.supports(config.getVersionKey()))
                .findFirst();
        return next.isPresent() ? next.get().executeSearch(config, query, rows) : new ArrayList<>();
    }
}
