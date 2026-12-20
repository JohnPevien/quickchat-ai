import { RATE_LIMIT_CONFIG } from "@/config/constants";

// Per-IP token bucket sized by RATE_LIMIT_CONFIG, plus same-origin and input
// size checks. Buckets live in memory, so they are per server instance.
const MAX_BUCKETS_BEFORE_SWEEP = 10000;

export const MAX_MESSAGES = 50;
export const MAX_MESSAGES_BODY_CHARS = 20000;
// 20000 JSON chars at a worst-case 6 bytes each (4-byte UTF-8 or \uXXXX
// escape) is 120000 bytes, plus the provider envelope; 128 KiB is safe.
const MAX_BODY_BYTES = 131072;

const buckets = new Map<string, { count: number; resetAt: number }>();

function clientIp(request: Request): string {
    // x-real-ip is set by the platform (Vercel overwrites client values);
    // x-forwarded-for's first entry is client-controlled, so ignore it.
    return request.headers.get("x-real-ip")?.trim() || "unknown";
}

function headerHost(value: string | null): string | null {
    if (!value) return null;
    try {
        return new URL(value).host;
    } catch {
        return "";
    }
}

/** 429 JSON response when the caller IP is over budget, else null. */
export function checkRateLimit(request: Request): Response | null {
    const now = Date.now();
    const ip = clientIp(request);
    const bucket = buckets.get(ip);
    if (!bucket || now >= bucket.resetAt) {
        if (bucket) {
            // Renewal: delete then set so the bucket moves to the back.
            buckets.delete(ip);
        } else {
            // New key at the cap: evict from the front. Insertion order is
            // expiry order (one shared window), so expired entries go first,
            // then the oldest if still at the cap. O(1) amortised, no scan.
            while (buckets.size >= MAX_BUCKETS_BEFORE_SWEEP) {
                const oldestKey = buckets.keys().next().value;
                if (oldestKey === undefined) break;
                const oldest = buckets.get(oldestKey);
                buckets.delete(oldestKey);
                if (oldest && now < oldest.resetAt) break;
            }
        }
        buckets.set(ip, {
            count: 1,
            resetAt: now + RATE_LIMIT_CONFIG.WINDOW_MS,
        });
        return null;
    }
    bucket.count += 1;
    if (bucket.count > RATE_LIMIT_CONFIG.MAX_REQUESTS) {
        const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
        return Response.json(
            { error: "Too many requests, please try again later" },
            { status: 429, headers: { "Retry-After": String(retryAfter) } },
        );
    }
    return null;
}

/**
 * 403 JSON response for cross-origin or headerless calls. The app's own
 * calls are browser fetch POSTs (useChat), which always send Origin, so a
 * request with neither Origin nor Referer is not from the app's UI.
 */
export function checkSameOrigin(request: Request): Response | null {
    // request.url always says localhost under `next start`, so prefer Host.
    const host = request.headers.get("host") ?? new URL(request.url).host;
    const originHost = headerHost(request.headers.get("origin"));
    const refererHost = headerHost(request.headers.get("referer"));
    const forbidden = () =>
        Response.json({ error: "Forbidden" }, { status: 403 });
    if (originHost === null && refererHost === null) {
        return forbidden();
    }
    if (originHost !== null) {
        return originHost === host ? null : forbidden();
    }
    return refererHost === host ? null : forbidden();
}

/**
 * Read and JSON-parse the request body, stopping as soon as it exceeds
 * maxBytes. Returns 413 when over the cap (without reading the rest) and
 * 400 for malformed JSON.
 */
export async function readJsonBody(
    request: Request,
    maxBytes: number = MAX_BODY_BYTES,
): Promise<{ body: unknown } | { error: Response }> {
    const reader = request.body?.getReader();
    if (!reader) {
        return {
            error: Response.json(
                { error: "Invalid request body" },
                { status: 400 },
            ),
        };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return {
                error: Response.json(
                    { error: "Payload too large" },
                    { status: 413 },
                ),
            };
        }
        chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        buf.set(chunk, offset);
        offset += chunk.byteLength;
    }
    try {
        return { body: JSON.parse(new TextDecoder().decode(buf)) };
    } catch {
        return {
            error: Response.json(
                { error: "Invalid request body" },
                { status: 400 },
            ),
        };
    }
}

/** 400 JSON response when the messages array is oversized, else null. */
export function checkMessagesSize(messages: unknown[]): Response | null {
    if (messages.length > MAX_MESSAGES) {
        return Response.json(
            { error: `At most ${MAX_MESSAGES} messages are allowed` },
            { status: 400 },
        );
    }
    if (JSON.stringify(messages).length > MAX_MESSAGES_BODY_CHARS) {
        return Response.json(
            { error: "Messages exceed the size limit" },
            { status: 400 },
        );
    }
    return null;
}
