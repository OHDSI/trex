package org.trex.jdbc;

import com.sun.jna.Pointer;

import java.sql.SQLException;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Predicate;

/**
 * Sessions already routed to a trex server, kept for the next connection to the same server.
 *
 * <p>Routing a session ({@code CONNECT 'quack:...'}) copies the server's whole catalog into it, which takes
 * seconds to minutes and hundreds of MB once the server has large databases attached, while the queries
 * themselves usually take milliseconds. Callers that open a connection per query (WebAPI's
 * DriverManagerDataSource) would pay that copy every time. A routed session sends every statement to the
 * server as text, so a session routed before a database was attached there still sees it.
 *
 * <p>At most {@code size} sessions are open per server. A caller that finds them all in use waits up to
 * {@code wait} for one to come back and then opens one beyond the limit, which is closed instead of kept.
 */
final class SessionPool {

    static final String SIZE_ENV = "TREX_JDBC_SESSION_POOL_SIZE";
    static final String WAIT_ENV = "TREX_JDBC_SESSION_POOL_WAIT_SECONDS";
    static final String MAX_AGE_ENV = "TREX_JDBC_SESSION_MAX_AGE_SECONDS";

    private static final SessionPool INSTANCE = new SessionPool(
            envLong(SIZE_ENV, 4), TimeUnit.SECONDS.toNanos(envLong(WAIT_ENV, 20)),
            TimeUnit.SECONDS.toNanos(envLong(MAX_AGE_ENV, 0)), NativeEngine::close);

    /** A routed session. */
    static final class Session {
        final Pointer db;
        final String key;
        final long openedAt;
        final boolean pooled;

        Session(Pointer db, String key, long openedAt, boolean pooled) {
            this.db = db;
            this.key = key;
            this.openedAt = openedAt;
            this.pooled = pooled;
        }
    }

    private static final class Server {
        final Deque<Session> idle = new ArrayDeque<>();
        int open;
    }

    private final long size;
    private final long waitNanos;
    private final long maxAgeNanos;
    private final Consumer<Pointer> closer;
    private final Map<String, Server> servers = new HashMap<>();

    SessionPool(long size, long waitNanos, long maxAgeNanos, Consumer<Pointer> closer) {
        this.size = Math.max(0, size);
        this.waitNanos = Math.max(0, waitNanos);
        this.maxAgeNanos = Math.max(0, maxAgeNanos);
        this.closer = closer;
    }

    static SessionPool get() {
        return INSTANCE;
    }

    /**
     * The most recently returned idle session for key that passes alive, or one newly routed by opener.
     */
    Session borrow(String key, Callable<Pointer> opener, Predicate<Pointer> alive) throws SQLException {
        long deadline = System.nanoTime() + waitNanos;
        boolean pooled;
        while (true) {
            Session idle;
            synchronized (this) {
                Server server = servers.computeIfAbsent(key, k -> new Server());
                idle = server.idle.pollFirst();
                if (idle == null) {
                    long remaining = deadline - System.nanoTime();
                    if (server.open < size) {
                        server.open++;
                        pooled = true;
                        break;
                    }
                    if (size == 0 || remaining <= 0) {
                        pooled = false;
                        break;
                    }
                    try {
                        TimeUnit.NANOSECONDS.timedWait(this, remaining);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new SQLException("trexsql: interrupted while waiting for a session", e);
                    }
                    continue;
                }
            }
            if (!expired(idle) && alive.test(idle.db)) {
                return idle;
            }
            discard(idle);
        }
        try {
            return new Session(opener.call(), key, System.nanoTime(), pooled);
        } catch (Exception e) {
            if (pooled) {
                synchronized (this) {
                    servers.get(key).open--;
                    notifyAll();
                }
            }
            if (e instanceof SQLException) {
                throw (SQLException) e;
            }
            if (e instanceof RuntimeException) {
                throw (RuntimeException) e;
            }
            throw new SQLException("trexsql: " + e.getMessage(), e);
        }
    }

    /** Takes session back for the next caller, or closes it when it is not reusable. */
    void giveBack(Session session, boolean reusable) {
        if (!session.pooled) {
            closer.accept(session.db);
            return;
        }
        if (!reusable || expired(session)) {
            discard(session);
            return;
        }
        synchronized (this) {
            servers.get(session.key).idle.addFirst(session);
            notifyAll();
        }
    }

    /** Closes a pooled session and frees its place for a new one. */
    void discard(Session session) {
        closer.accept(session.db);
        if (session.pooled) {
            synchronized (this) {
                servers.get(session.key).open--;
                notifyAll();
            }
        }
    }

    private boolean expired(Session session) {
        return maxAgeNanos > 0 && System.nanoTime() - session.openedAt > maxAgeNanos;
    }

    synchronized int idleCount(String key) {
        Server server = servers.get(key);
        return server == null ? 0 : server.idle.size();
    }

    synchronized int openCount(String key) {
        Server server = servers.get(key);
        return server == null ? 0 : server.open;
    }

    private static long envLong(String name, long fallback) {
        String raw = System.getenv(name);
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        try {
            return Long.parseLong(raw.trim());
        } catch (NumberFormatException e) {
            return fallback;
        }
    }
}
