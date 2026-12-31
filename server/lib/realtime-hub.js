function createRealtimeHub() {
    const clients = new Set();
    const waiters = new Set();
    const history = [];
    let seq = 0;

    function pushHistory(entry) {
        history.push(entry);
        if (history.length > 80) {
            history.shift();
        }
    }

    function collectTopicsSince(sinceSeq) {
        const set = new Set();
        for (const item of history) {
            if (item.seq > sinceSeq) {
                for (const t of item.topics) {
                    set.add(t);
                }
            }
        }
        return set.size > 0 ? Array.from(set) : ['*'];
    }

    function registerClient(req, res) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const client = { res };
        clients.add(client);

        try {
            res.write(`event: ready\ndata: ${JSON.stringify({ seq, ts: Date.now() })}\n\n`);
        } catch {
            clients.delete(client);
            return;
        }

        const keepalive = setInterval(() => {
            try {
                res.write(': ping\n\n');
            } catch {
                clearInterval(keepalive);
                clients.delete(client);
            }
        }, 20000);
        keepalive.unref?.();

        const cleanup = () => {
            clearInterval(keepalive);
            clients.delete(client);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
    }

    function handleLongPoll(req, res) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');

        const rawSince = req.query?.since;
        if (rawSince === undefined || rawSince === '' || rawSince === 'init') {
            return res.json({ seq, topics: [], init: true, ts: Date.now() });
        }

        const sinceSeq = Number(rawSince);
        if (!Number.isFinite(sinceSeq) || sinceSeq < 0) {
            return res.json({ seq, topics: [], init: true, ts: Date.now() });
        }

        if (seq > sinceSeq) {
            return res.json({
                seq,
                topics: collectTopicsSince(sinceSeq),
                ts: Date.now()
            });
        }

        const waitMs = Math.min(25000, Math.max(2000, Number(req.query?.wait || 20000)));
        let settled = false;

        const waiter = {
            resolve: (topics) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                waiters.delete(waiter);
                if (!res.headersSent) {
                    res.json({
                        seq,
                        topics: Array.isArray(topics) && topics.length ? topics : collectTopicsSince(sinceSeq),
                        ts: Date.now()
                    });
                }
            }
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            waiters.delete(waiter);
            if (!res.headersSent) {
                res.json({ seq, topics: [], timeout: true, ts: Date.now() });
            }
        }, waitMs);
        timer.unref?.();

        const onClose = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            waiters.delete(waiter);
        };
        req.on('close', onClose);
        waiters.add(waiter);
    }

    function emitChange(topics, meta = {}) {
        const list = Array.isArray(topics) ? topics.filter(Boolean) : [topics].filter(Boolean);
        if (list.length === 0) return 0;

        seq += 1;
        const entry = {
            seq,
            topics: list,
            ts: Date.now(),
            ...meta
        };
        pushHistory(entry);

        const frame = `event: change\ndata: ${JSON.stringify(entry)}\n\n`;
        for (const client of Array.from(clients)) {
            try {
                client.res.write(frame);
            } catch {
                clients.delete(client);
            }
        }

        for (const waiter of Array.from(waiters)) {
            try {
                waiter.resolve(list);
            } catch {
                waiters.delete(waiter);
            }
        }

        return seq;
    }

    return {
        registerClient,
        handleLongPoll,
        emitChange,
        getClientCount: () => clients.size + waiters.size
    };
}

module.exports = {
    createRealtimeHub
};
