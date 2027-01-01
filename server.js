const http = require('http');
const https = require('https');
const tls = require('tls');
const os = require('os');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const crypto = require('crypto');
const urlModule = require('url');

const IS_CLOUD = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID || process.platform !== 'win32');
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const MAX_CONCURRENT_EXEC_JOBS = 6;
const MAX_CONCURRENT_TRANSCRIPTS = 4;
const MAX_RATE_LIMIT_ENTRIES = 3000;
let activeExecJobs = 0;
let activeTranscriptJobs = 0;
const rateLimitStore = new Map(); // bucketKey -> { count, resetAt }
const cfDailyNeuronsStore = new Map(); // accountHash -> { dateUtc, usedNeurons }

function setDefaultSecurityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
}

function timingSafeSecretEqual(a, b) {
    const strA = String(a || '').trim();
    const strB = String(b || '').trim();
    if (!strA || !strB) return false;
    const hashA = crypto.createHash('sha256').update(strA).digest();
    const hashB = crypto.createHash('sha256').update(strB).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function hasValidApiSecret(req) {
    const expected = String(process.env.ULT_API_SECRET || '').trim();
    if (!expected) return false;
    const apiKeyHeader = String(req.headers['x-api-key'] || '').trim();
    if (apiKeyHeader && timingSafeSecretEqual(apiKeyHeader, expected)) return true;
    const authHeader = String(req.headers['authorization'] || '').trim();
    if (/^bearer\s+/i.test(authHeader)) {
        const token = authHeader.replace(/^bearer\s+/i, '').trim();
        if (token && timingSafeSecretEqual(token, expected)) return true;
    }
    return false;
}

function isLocalClient(req) {
    if (IS_CLOUD) return false;
    const addr = String(req.socket?.remoteAddress || '');
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function getClientIp(req) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff.slice(0, 64);
    return String(req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function checkRateLimit(bucketKey, { max = 30, windowMs = 60000 } = {}) {
    const now = Date.now();
    if (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
        for (const [k, v] of rateLimitStore) {
            if (v.resetAt <= now) rateLimitStore.delete(k);
        }
        while (rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
            const oldest = rateLimitStore.keys().next().value;
            rateLimitStore.delete(oldest);
        }
    }
    const existing = rateLimitStore.get(bucketKey);
    if (!existing || existing.resetAt <= now) {
        rateLimitStore.set(bucketKey, { count: 1, resetAt: now + windowMs });
        return { allowed: true, retryAfterSec: Math.ceil(windowMs / 1000) };
    }
    existing.count += 1;
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: existing.count <= max, retryAfterSec };
}

function isPrivateOrLocalHostname(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
        return true;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
        const parts = h.split('.').map(Number);
        if (parts.some(n => !Number.isFinite(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        return false;
    }
    if (h.includes(':')) {
        if (
            h === '::1' ||
            h === '::' ||
            h.startsWith('fe80:') ||
            h.startsWith('fc') ||
            h.startsWith('fd') ||
            h.includes('::ffff:')
        ) {
            return true;
        }
    }
    return false;
}

function isSafePublicHttpUrl(raw) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0]/.test(trimmed)) return false;
    if (trimmed.startsWith('-')) return false;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        if (!parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) return false;
        return true;
    } catch {
        return false;
    }
}

function urlHostMatches(rawUrl, domains) {
    try {
        const host = new URL(rawUrl).hostname.toLowerCase();
        return domains.some(d => host === d || host.endsWith(`.${d}`));
    } catch {
        return false;
    }
}

// Token map: token -> { absPath, jobDir, expires, cleanupTimer }
const downloadTokens = new Map();

function setBoundedCache(map, key, value, maxSize = 60) {
    const now = Date.now();
    for (const [k, v] of map) {
        if (v && v.expires && v.expires < now) map.delete(k);
    }
    while (map.size >= maxSize) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
    }
    map.set(key, value);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let aborted = false;
        req.on('data', chunk => {
            if (aborted) return;
            total += chunk.length;
            if (total > maxBytes) {
                aborted = true;
                const err = new Error('Payload too large');
                err.statusCode = 413;
                return reject(err);
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (aborted) return;
            try {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve(raw ? JSON.parse(raw) : {});
            } catch (e) {
                const err = new Error('Invalid JSON payload');
                err.statusCode = 400;
                reject(err);
            }
        });
        req.on('error', reject);
    });
}

// Strict static file allowlist + in-memory gzip/ETag cache (never exposes cookies.txt, server.js, .env, .git, etc.)
const STATIC_PUBLIC_FILES = new Map([
    ['/index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'application/javascript; charset=utf-8'],
    ['/style.css', 'text/css; charset=utf-8']
]);
const staticAssetCache = new Map(); // pathname -> { mtimeMs, raw, gzip, etag, contentType }

function getStaticAsset(pathname) {
    const contentType = STATIC_PUBLIC_FILES.get(pathname);
    if (!contentType) return null;
    const filePath = path.join(PUBLIC_DIR, pathname.slice(1));
    const stat = fs.statSync(filePath);
    const cached = staticAssetCache.get(pathname);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached;

    const raw = fs.readFileSync(filePath);
    const gzip = zlib.gzipSync(raw, { level: 6 });
    const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
    const entry = { mtimeMs: stat.mtimeMs, raw, gzip, etag, contentType };
    staticAssetCache.set(pathname, entry);
    return entry;
}

let PORT = parseInt(process.env.PORT, 10) || 3005;
const PUBLIC_DIR = __dirname;
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
if (!fs.existsSync(DOWNLOADS_DIR)) {
    try {
        fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
    } catch (e) {}
}

let cookiesDisabled = false;
let cookiesRejectedByYouTube = false;

// --- Local GPU Hardware Encoder Auto-Detection (NVENC / AMF / QSV on Windows, CPU x264 fallback on Render/Linux) ---
const CPU_FALLBACK_ENCODER = {
    available: false,
    codec: 'libx264',
    label: 'CPU (libx264)',
    shortLabel: 'CPU x264',
    ffmpegVideoArgs: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20']
};
let detectedGpuEncoder = { ...CPU_FALLBACK_ENCODER };
let gpuDetectionPromise = null;

const GPU_ENCODER_CANDIDATES = [
    {
        codec: 'h264_nvenc',
        label: 'NVIDIA NVENC',
        shortLabel: 'NVENC GPU',
        ffmpegVideoArgs: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '20', '-rc', 'vbr', '-b:v', '0']
    },
    {
        codec: 'h264_amf',
        label: 'AMD AMF',
        shortLabel: 'AMD GPU',
        ffmpegVideoArgs: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20']
    },
    {
        codec: 'h264_qsv',
        label: 'Intel QuickSync',
        shortLabel: 'Intel QSV',
        ffmpegVideoArgs: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '20']
    }
];

function detectGpuEncoderOnce() {
    if (gpuDetectionPromise) return gpuDetectionPromise;
    gpuDetectionPromise = (async () => {
        const isCloud = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME);
        const allowProbe = !isCloud && (process.platform === 'win32' || process.env.ULT_ENABLE_GPU_PROBE === '1');
        if (!allowProbe) {
            detectedGpuEncoder = { ...CPU_FALLBACK_ENCODER };
            console.log('[GPU] Cloud/non-Windows environment detected — using CPU libx264 encoder.');
            return detectedGpuEncoder;
        }
        for (const cand of GPU_ENCODER_CANDIDATES) {
            try {
                await execFileAsync('ffmpeg', [
                    '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.1',
                    '-frames:v', '1',
                    ...cand.ffmpegVideoArgs,
                    '-pix_fmt', 'yuv420p',
                    '-f', 'null', '-'
                ], { timeout: 5000, windowsHide: true });
                detectedGpuEncoder = { available: true, ...cand };
                console.log(`[GPU] Hardware encoder verified & enabled: ${cand.label} (${cand.codec})`);
                return detectedGpuEncoder;
            } catch (e) {
                // Encoder unavailable on this machine; try next candidate
            }
        }
        detectedGpuEncoder = { ...CPU_FALLBACK_ENCODER };
        console.log('[GPU] No hardware H.264 encoder available — using CPU libx264 fallback.');
        return detectedGpuEncoder;
    })();
    return gpuDetectionPromise;
}

// Kick off non-blocking GPU probe right on startup
detectGpuEncoderOnce();

// --- Userspace Cloudflare WARP Proxy Manager (wgcf + wireproxy — zero root/NET_ADMIN/TUN required on Render) ---
const WARP_DIR = path.join(os.tmpdir(), 'ult-warp');
const WARP_SOCKS_PORT = 1080;
const WARP_HTTP_PORT = 8118;
const WARP_HTTP_URL = `http://127.0.0.1:${WARP_HTTP_PORT}`;
const WARP_SOCKS_URL = `socks5h://127.0.0.1:${WARP_SOCKS_PORT}`;
let warpChildProc = null;
let warpRestartAttempts = 0;
let warpInitPromise = null;
let warpShuttingDown = false;

const warpState = {
    enabled: false,
    active: false,
    mode: 'disabled', // 'disabled' | 'starting' | 'cloudflare-warp' | 'custom-proxy' | 'unavailable'
    ytdlpProxy: '',
    httpProxy: '',
    exitIp: '',
    colo: '',
    lastError: ''
};

function getYouTubeProxyConfig() {
    if (!warpState.active) {
        return { active: false, ytdlpProxy: '', httpProxy: '', mode: warpState.mode };
    }
    return {
        active: true,
        ytdlpProxy: warpState.ytdlpProxy,
        httpProxy: warpState.httpProxy,
        mode: warpState.mode
    };
}

// Zero-dependency HTTPS client over HTTP CONNECT proxy (works with wireproxy [http] & standard HTTP proxies)
function httpsRequestThroughHttpProxy(targetUrl, {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 10000,
    maxRedirects = 4,
    proxyUrl = ''
} = {}) {
    return new Promise((resolve, reject) => {
        if (!proxyUrl) return reject(new Error('Missing proxyUrl'));
        let parsedTarget, parsedProxy;
        try {
            parsedTarget = new URL(targetUrl);
            parsedProxy = new URL(proxyUrl);
        } catch (e) {
            return reject(new Error(`Invalid URL or proxyUrl: ${e.message}`));
        }
        if (parsedTarget.protocol !== 'https:') {
            return reject(new Error('CONNECT proxy helper requires an https:// target URL'));
        }

        const targetHost = parsedTarget.hostname;
        const targetPort = parseInt(parsedTarget.port, 10) || 443;
        const proxyHost = parsedProxy.hostname;
        const proxyPort = parseInt(parsedProxy.port, 10) || 8080;

        let settled = false;
        let connectReq = null;
        let tlsSocket = null;
        let innerReq = null;

        const cleanup = () => {
            try { if (innerReq) innerReq.destroy(); } catch (e) {}
            try { if (tlsSocket) tlsSocket.destroy(); } catch (e) {}
            try { if (connectReq) connectReq.destroy(); } catch (e) {}
        };
        const fail = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(err);
        };
        const done = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
        };

        const timer = setTimeout(() => fail(new Error(`Proxied HTTPS timeout (${timeoutMs}ms)`)), timeoutMs);

        const connectHeaders = { Host: `${targetHost}:${targetPort}` };
        if (parsedProxy.username || parsedProxy.password) {
            const creds = Buffer.from(`${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`).toString('base64');
            connectHeaders['Proxy-Authorization'] = `Basic ${creds}`;
        }

        connectReq = http.request({
            host: proxyHost,
            port: proxyPort,
            method: 'CONNECT',
            path: `${targetHost}:${targetPort}`,
            headers: connectHeaders
        });

        connectReq.on('error', (err) => fail(new Error(`Proxy CONNECT error: ${err.message}`)));
        connectReq.on('connect', (proxyRes, socket) => {
            if (proxyRes.statusCode !== 200) {
                socket.destroy();
                return fail(new Error(`Proxy CONNECT rejected with HTTP ${proxyRes.statusCode}`));
            }
            tlsSocket = tls.connect({ socket, servername: targetHost });
            tlsSocket.on('error', (err) => fail(new Error(`Proxied TLS error: ${err.message}`)));

            const bodyBuf = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
            const reqHeaders = {
                'Accept-Encoding': 'gzip, deflate, br',
                ...headers,
                Host: parsedTarget.host
            };
            if (bodyBuf && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
                reqHeaders['Content-Length'] = String(bodyBuf.length);
            }

            innerReq = https.request({
                hostname: targetHost,
                port: targetPort,
                path: `${parsedTarget.pathname}${parsedTarget.search}`,
                method,
                headers: reqHeaders,
                createConnection: () => tlsSocket
            }, (res) => {
                const status = res.statusCode || 0;
                if (status >= 300 && status < 400 && res.headers.location && maxRedirects > 0) {
                    res.resume();
                    const nextUrl = new URL(res.headers.location, targetUrl).toString();
                    clearTimeout(timer);
                    settled = true;
                    httpsRequestThroughHttpProxy(nextUrl, {
                        method: status === 303 ? 'GET' : method,
                        headers,
                        body: status === 303 ? null : body,
                        timeoutMs,
                        maxRedirects: maxRedirects - 1,
                        proxyUrl
                    }).then(resolve).catch(reject);
                    return;
                }

                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    let rawBuf = Buffer.concat(chunks);
                    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
                    try {
                        if (enc.includes('gzip')) rawBuf = zlib.gunzipSync(rawBuf);
                        else if (enc.includes('br')) rawBuf = zlib.brotliDecompressSync(rawBuf);
                        else if (enc.includes('deflate')) rawBuf = zlib.inflateSync(rawBuf);
                    } catch (decompErr) {}
                    const text = rawBuf.toString('utf8');
                    done({
                        ok: status >= 200 && status < 300,
                        status,
                        url: targetUrl,
                        headers: res.headers,
                        buffer: rawBuf,
                        text: async () => text,
                        json: async () => JSON.parse(text),
                        viaProxy: true
                    });
                });
            });
            innerReq.on('error', (err) => fail(new Error(`Proxied HTTPS request error: ${err.message}`)));
            if (bodyBuf) innerReq.write(bodyBuf);
            innerReq.end();
        });
        connectReq.end();
    });
}

async function probeWarpProxyHealth(httpProxyUrl, timeoutMs = 6000) {
    const res = await httpsRequestThroughHttpProxy('https://www.cloudflare.com/cdn-cgi/trace', {
        method: 'GET',
        headers: { 'User-Agent': CHROME_UA },
        timeoutMs,
        proxyUrl: httpProxyUrl
    });
    if (!res.ok) throw new Error(`Cloudflare trace returned HTTP ${res.status}`);
    const txt = await res.text();
    const map = {};
    for (const line of txt.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    return {
        warpOn: map.warp === 'on' || map.warp === 'plus',
        warpMode: map.warp || 'off',
        ip: map.ip || '',
        colo: map.colo || ''
    };
}

function spawnWireproxyProcess(confPath) {
    if (warpShuttingDown) return;
    try {
        if (warpChildProc && !warpChildProc.killed) {
            warpChildProc.kill('SIGTERM');
        }
    } catch (e) {}

    const child = spawn('/usr/local/bin/wireproxy', ['-c', confPath, '-s'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
    });
    warpChildProc = child;

    let lastStderr = '';
    child.stderr.on('data', (d) => {
        const line = d.toString().trim();
        if (line) lastStderr = line.slice(-220);
    });

    child.on('exit', (code, signal) => {
        if (warpChildProc === child) warpChildProc = null;
        if (warpShuttingDown) return;
        warpState.active = false;
        warpState.lastError = lastStderr || `wireproxy exited (code=${code}, signal=${signal})`;
        console.warn(`[WARP] wireproxy stopped unexpectedly (${warpState.lastError})`);
        if (warpRestartAttempts < 5) {
            warpRestartAttempts += 1;
            const delayMs = warpRestartAttempts * 3000;
            setTimeout(async () => {
                if (warpShuttingDown) return;
                spawnWireproxyProcess(confPath);
                await new Promise(r => setTimeout(r, 2000));
                try {
                    const probe = await probeWarpProxyHealth(WARP_HTTP_URL, 6000);
                    if (probe.warpOn) {
                        warpState.active = true;
                        warpState.exitIp = probe.ip;
                        warpState.colo = probe.colo;
                        warpState.lastError = '';
                        console.log(`[WARP] Reconnected! Exit IP: ${probe.ip} (colo: ${probe.colo}, warp=${probe.warpMode})`);
                    }
                } catch (e) {}
            }, delayMs);
        }
    });
}

function initWarpProxyOnce() {
    if (warpInitPromise) return warpInitPromise;
    warpInitPromise = (async () => {
        // 1. Optional custom proxy override via YOUTUBE_PROXY env var (works on Render or local)
        const customProxy = String(process.env.YOUTUBE_PROXY || '').trim();
        if (customProxy) {
            const isHttpProxy = /^https?:\/\//i.test(customProxy);
            warpState.enabled = true;
            warpState.active = true;
            warpState.mode = 'custom-proxy';
            warpState.ytdlpProxy = customProxy;
            warpState.httpProxy = isHttpProxy ? customProxy : '';
            console.log(`[WARP] Using custom YOUTUBE_PROXY (${customProxy.replace(/\/\/[^@]+@/, '//***@')}) for YouTube traffic.`);
            return warpState;
        }

        // 2. Auto-enable Cloudflare WARP via wgcf + wireproxy on Linux cloud (Render) or when ULT_ENABLE_WARP=1
        const shouldEnable = (IS_CLOUD || process.env.ULT_ENABLE_WARP === '1') && process.env.ULT_DISABLE_WARP !== '1';
        if (!shouldEnable) {
            warpState.mode = 'disabled';
            return warpState;
        }

        const hasWgcf = fs.existsSync('/usr/local/bin/wgcf');
        const hasWireproxy = fs.existsSync('/usr/local/bin/wireproxy');
        if (!hasWgcf || !hasWireproxy) {
            warpState.mode = 'unavailable';
            warpState.lastError = 'wgcf/wireproxy binaries not installed';
            console.log('[WARP] wgcf/wireproxy not found in /usr/local/bin — running direct.');
            return warpState;
        }

        warpState.enabled = true;
        warpState.mode = 'starting';
        try {
            if (!fs.existsSync(WARP_DIR)) fs.mkdirSync(WARP_DIR, { recursive: true });
            const profilePath = path.join(WARP_DIR, 'wgcf-profile.conf');
            const wireproxyConfPath = path.join(WARP_DIR, 'wireproxy.conf');

            const envWgConfig = String(process.env.WARP_WG_CONFIG || '').trim();
            if (envWgConfig && envWgConfig.includes('[Interface]') && envWgConfig.includes('[Peer]')) {
                const normalizedWg = envWgConfig.includes('\\n') ? envWgConfig.replace(/\\n/g, '\n') : envWgConfig;
                fs.writeFileSync(profilePath, normalizedWg, { encoding: 'utf8', mode: 0o600 });
                console.log('[WARP] Loaded WireGuard profile from WARP_WG_CONFIG env var.');
            } else if (!fs.existsSync(profilePath)) {
                console.log('[WARP] Registering free Cloudflare WARP profile via wgcf...');
                const accountFile = path.join(WARP_DIR, 'wgcf-account.toml');
                if (!fs.existsSync(accountFile)) {
                    await execFileAsync('/usr/local/bin/wgcf', ['register', '--accept-tos'], {
                        cwd: WARP_DIR,
                        timeout: 20000,
                        windowsHide: true
                    });
                }
                await execFileAsync('/usr/local/bin/wgcf', ['generate', '--keepalive=25'], {
                    cwd: WARP_DIR,
                    timeout: 15000,
                    windowsHide: true
                });
            }

            if (!fs.existsSync(profilePath)) {
                throw new Error('wgcf did not generate wgcf-profile.conf');
            }

            // Force IPv4-only inside wgcf-profile.conf so wireproxy exits on Cloudflare WARP IPv4 (104.28.x.x)
            // instead of the heavily bot-flagged WARP IPv6 subnet (2a09:bac5::/32)
            if (process.env.WARP_ALLOW_IPV6 !== '1') {
                try {
                    const rawWg = fs.readFileSync(profilePath, 'utf8');
                    const ipv4OnlyWg = rawWg.split(/\r?\n/).map(line => {
                        if (/^\s*Address\s*=/i.test(line)) {
                            const vals = line.split('=')[1].split(',').map(s => s.trim()).filter(s => s && !s.includes(':'));
                            return vals.length ? `Address = ${vals.join(', ')}` : line;
                        }
                        if (/^\s*DNS\s*=/i.test(line)) {
                            const vals = line.split('=')[1].split(',').map(s => s.trim()).filter(s => s && !s.includes(':'));
                            return vals.length ? `DNS = ${vals.join(', ')}` : 'DNS = 1.1.1.1, 1.0.0.1';
                        }
                        if (/^\s*AllowedIPs\s*=/i.test(line)) {
                            const vals = line.split('=')[1].split(',').map(s => s.trim()).filter(s => s && !s.includes(':'));
                            return vals.length ? `AllowedIPs = ${vals.join(', ')}` : 'AllowedIPs = 0.0.0.0/0';
                        }
                        return line;
                    }).join('\n');
                    fs.writeFileSync(profilePath, ipv4OnlyWg, { encoding: 'utf8', mode: 0o600 });
                    console.log('[WARP] Configured IPv4-only WireGuard tunnel (avoiding bot-flagged WARP IPv6 range).');
                } catch (wgStripErr) {
                    console.warn(`[WARP] Could not strip IPv6 from wgcf-profile.conf: ${wgStripErr.message}`);
                }
            }

            const wpConf = [
                `WGConfig = ${profilePath}`,
                '',
                '[Resolve]',
                'ResolveStrategy = ipv4',
                '',
                '[Socks5]',
                `BindAddress = 127.0.0.1:${WARP_SOCKS_PORT}`,
                '',
                '[http]',
                `BindAddress = 127.0.0.1:${WARP_HTTP_PORT}`,
                ''
            ].join('\n');
            fs.writeFileSync(wireproxyConfPath, wpConf, { encoding: 'utf8', mode: 0o600 });

            spawnWireproxyProcess(wireproxyConfPath);

            // Verify WireGuard handshake & WARP tunnel connectivity (up to 4 attempts)
            let lastProbeErr = '';
            for (let attempt = 1; attempt <= 4; attempt++) {
                await new Promise(r => setTimeout(r, attempt === 1 ? 1800 : 1600));
                try {
                    const probe = await probeWarpProxyHealth(WARP_HTTP_URL, 6000);
                    if (probe.warpOn) {
                        warpState.active = true;
                        warpState.mode = 'cloudflare-warp';
                        // Use HTTP CONNECT proxy for both yt-dlp and ffmpeg so yt-dlp's internal ffmpeg (--download-sections) shares the same WARP exit IP
                        warpState.ytdlpProxy = WARP_HTTP_URL;
                        warpState.httpProxy = WARP_HTTP_URL;
                        warpState.exitIp = probe.ip;
                        warpState.colo = probe.colo;
                        warpState.lastError = '';
                        console.log(`[WARP] Cloudflare WARP tunnel active! Exit IP: ${probe.ip} (colo: ${probe.colo}, warp=${probe.warpMode})`);
                        return warpState;
                    }
                    lastProbeErr = `Cloudflare trace reported warp=${probe.warpMode}`;
                } catch (probeErr) {
                    lastProbeErr = probeErr.message;
                }
            }
            throw new Error(lastProbeErr || 'WARP tunnel probe failed');
        } catch (err) {
            warpState.active = false;
            warpState.mode = 'unavailable';
            warpState.lastError = err.message || 'WARP startup failed';
            console.warn(`[WARP] Could not start Cloudflare WARP tunnel (${warpState.lastError}) — continuing direct.`);
            return warpState;
        }
    })();
    return warpInitPromise;
}

async function awaitWarpReady(maxWaitMs = 5500) {
    if (!warpInitPromise || warpState.active || warpState.mode === 'disabled' || warpState.mode === 'unavailable') {
        return warpState;
    }
    try {
        await Promise.race([
            warpInitPromise,
            new Promise(r => setTimeout(r, maxWaitMs))
        ]);
    } catch (e) {}
    return warpState;
}

// Unified YouTube HTTPS fetch that automatically routes through Cloudflare WARP when active
async function ytFetch(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 8000 } = {}) {
    await awaitWarpReady(4500);
    const proxyCfg = getYouTubeProxyConfig();
    if (proxyCfg.active && proxyCfg.httpProxy && targetUrl.startsWith('https://')) {
        try {
            return await httpsRequestThroughHttpProxy(targetUrl, {
                method,
                headers,
                body,
                timeoutMs,
                proxyUrl: proxyCfg.httpProxy
            });
        } catch (proxyErr) {
            console.warn(`[WARP ytFetch Fallback] ${proxyErr.message} — retrying direct`);
        }
    }
    const resp = await fetch(targetUrl, {
        method,
        headers,
        body,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs)
    });
    resp.viaProxy = false;
    return resp;
}

// Clean up wireproxy subprocess on shutdown
for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
        warpShuttingDown = true;
        try {
            if (warpChildProc && !warpChildProc.killed) warpChildProc.kill('SIGTERM');
        } catch (e) {}
    });
}

// Kick off non-blocking Cloudflare WARP bootstrap right on startup (cloud only)
initWarpProxyOnce();

// Initialize cookies on startup once from environment variable if cookies.txt does not exist
const initialCookiesPath = path.join(__dirname, 'cookies.txt');
if (process.env.YOUTUBE_COOKIES && !fs.existsSync(initialCookiesPath)) {
    try {
        let cookieText = process.env.YOUTUBE_COOKIES.trim();
        if (cookieText.startsWith('"') && cookieText.endsWith('"')) cookieText = cookieText.slice(1, -1).trim();
        if (cookieText.startsWith("'") && cookieText.endsWith("'")) cookieText = cookieText.slice(1, -1).trim();
        if (cookieText.includes('\\n')) cookieText = cookieText.replace(/\\n/g, '\n');
        if (cookieText.includes('\\t')) cookieText = cookieText.replace(/\\t/g, '\t');
        if (cookieText.length > 10) {
            fs.writeFileSync(initialCookiesPath, cookieText, 'utf8');
            console.log(`[Cookies] Loaded initial YOUTUBE_COOKIES into cookies.txt (${cookieText.length} bytes)`);
        }
    } catch (e) {
        console.error(`[Cookies Error]: Failed writing initial YOUTUBE_COOKIES: ${e.message}`);
    }
}

function getCookiesFilePath(url = '') {
    if (cookiesDisabled) return '';
    // ONLY apply YouTube cookies for YouTube links! (Prevents breaking Twitch, Kick, TikTok, etc.)
    if (url && !urlHostMatches(url, ['youtube.com', 'youtu.be'])) {
        return '';
    }

    const cookiesPath = path.join(__dirname, 'cookies.txt');
    if (fs.existsSync(cookiesPath)) {
        try {
            const stat = fs.statSync(cookiesPath);
            if (stat.size > 10) {
                return cookiesPath;
            }
        } catch (e) {}
    }
    return '';
}

function getCookiesFlag(url = '') {
    const cookiesPath = getCookiesFilePath(url);
    return cookiesPath ? ` --cookies "${cookiesPath}"` : '';
}

const YTDLP_JS_RUNTIME = fs.existsSync('/usr/local/bin/deno') ? 'deno' : 'node';
const YT_IOS_PRODUCER_UA = 'com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';

function getYtdlpExtractorClients(hasCookies = false) {
    // Match yt-dlp 2026.12+: tv_downgraded,web with cookies; ios_producer,tv_samsung,visionos,web_embedded without cookies
    return hasCookies ? 'tv_downgraded,web,mweb' : 'ios_producer,tv_samsung,visionos,web_embedded';
}

function getBaseYtdlpArgs(url = '', { includeCookies = true } = {}) {
    const args = [];
    const isYouTube = Boolean(url) && urlHostMatches(url, ['youtube.com', 'youtu.be']);
    const isKick = Boolean(url) && urlHostMatches(url, ['kick.com']);
    const cookiesPath = includeCookies && isYouTube ? getCookiesFilePath(url) : '';

    if (cookiesPath) {
        args.push('--cookies', cookiesPath);
    }
    if (isKick) {
        args.push('--impersonate', 'Chrome');
    }
    if (isYouTube) {
        const ytProxy = getYouTubeProxyConfig();
        if (ytProxy.active && ytProxy.ytdlpProxy) {
            args.push('--proxy', ytProxy.ytdlpProxy);
        }
        args.push(
            '--force-ipv4',
            '--user-agent', CHROME_UA,
            '--extractor-args', `youtube:player_client=${getYtdlpExtractorClients(Boolean(cookiesPath))}`,
            '--concurrent-fragments', '5'
        );
    }
    args.push('--js-runtimes', YTDLP_JS_RUNTIME);
    return args;
}

// --- Safe Command Parser & Strict Allowlist for /api/execute (ZERO shell execution / ZERO RCE) ---
const ALLOWED_YTDLP_BOOL_FLAGS = new Set([
    '--newline', '--no-part', '--no-playlist', '-x',
    '--force-keyframes-at-cuts', '--force-ipv4',
    '--skip-download', '--write-thumbnail', '--no-warnings'
]);
const ALLOWED_YTDLP_POSTPROCESSOR_ARGS = new Set([
    'Merger+ffmpeg:-movflags +faststart',
    'Merger+ffmpeg:-c copy -avoid_negative_ts make_zero -movflags +faststart'
]);
const ALLOWED_YTDLP_DOWNLOADER_ARGS = new Set([
    'ffmpeg_i:-fflags +discardcorrupt+igndts'
]);
const ALLOWED_AUDIO_FORMATS = new Set(['mp3', 'm4a', 'wav', 'opus', 'flac', 'aac']);
const ALLOWED_MERGE_FORMATS = new Set(['mp4', 'mkv', 'webm']);
const ALLOWED_THUMB_FORMATS = new Set(['jpg', 'png', 'webp']);
const ALLOWED_FFMPEG_CODECS = new Set(['copy', 'libx264', 'aac', 'libmp3lame']);
const ALLOWED_FFMPEG_PRESETS = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium']);
const ALLOWED_ROBOCOPY_FLAGS = new Set(['/E', '/XO', '/MIR', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS']);

function splitChainedCommandsSafe(rawCommand) {
    if (typeof rawCommand !== 'string') throw new Error('Command must be a string');
    const trimmed = rawCommand.trim();
    if (!trimmed || trimmed.length > 4096) throw new Error('Command empty or too long');
    if (/[\r\n\0]/.test(trimmed)) throw new Error('Invalid control characters in command');

    const segments = [];
    let current = '';
    let inQuotes = false;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        const next = trimmed[i + 1];

        if (ch === '"' && trimmed[i - 1] !== '\\') {
            inQuotes = !inQuotes;
            current += ch;
            continue;
        }
        if (ch === '`' || (ch === '$' && next === '(')) {
            throw new Error('Shell command substitution is not permitted');
        }
        if (!inQuotes) {
            if (ch === ';' || ch === '|' || ch === '>' || ch === '<') {
                throw new Error(`Shell operator "${ch}" is not permitted`);
            }
            if (ch === '&') {
                if (next === '&') {
                    if (current.trim()) segments.push(current.trim());
                    current = '';
                    i += 1;
                    continue;
                }
                throw new Error('Single "&" background operator is not permitted');
            }
        }
        current += ch;
    }

    if (inQuotes) throw new Error('Unclosed quote in command');
    if (current.trim()) segments.push(current.trim());
    if (segments.length === 0 || segments.length > 15) {
        throw new Error('Too many or empty chained commands');
    }
    return segments;
}

function tokenizeCommandSafe(segment) {
    const tokens = [];
    let current = '';
    let inQuotes = false;
    let hasToken = false;

    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
            hasToken = true;
            continue;
        }
        if (!inQuotes && /\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = '';
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }
    if (inQuotes) throw new Error('Unclosed quote in command');
    if (hasToken) tokens.push(current);
    return tokens;
}

function resolveSafeDownloadsPath(rawPath, { jobDir = null, isolateJob = false, allowTemplate = false } = {}) {
    const str = String(rawPath || '').trim();
    if (!str || str.length > 260 || /[\r\n\0]/.test(str)) {
        throw new Error('Invalid output path');
    }
    const normalized = str.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new Error('Absolute paths are not permitted');
    }
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0 || parts.some(p => p === '..' || p === '.')) {
        throw new Error('Path traversal is not permitted');
    }
    if (!allowTemplate && /[<>|*?"]/.test(normalized)) {
        throw new Error('Invalid characters in file path');
    }
    if (parts[0].toLowerCase() === 'downloads') {
        parts.shift();
    }
    if (parts.length === 0) {
        throw new Error('File path must specify a target inside downloads/');
    }

    if (isolateJob && jobDir) {
        const baseName = parts[parts.length - 1];
        if (!baseName || baseName === '.' || baseName === '..') {
            throw new Error('Invalid isolated filename');
        }
        const resolved = path.resolve(jobDir, baseName);
        if (!resolved.startsWith(jobDir + path.sep)) {
            throw new Error('Output path escapes job directory');
        }
        return resolved;
    }

    const resolved = path.resolve(DOWNLOADS_DIR, ...parts);
    if (!resolved.startsWith(DOWNLOADS_DIR + path.sep)) {
        throw new Error('Output path escapes downloads directory');
    }
    return resolved;
}

function resolveSafeDownloadsDir(rawDir) {
    const str = String(rawDir || '').trim().replace(/\\/g, '/');
    if (!str || str.length > 200 || /[\r\n\0<>|*?"]/.test(str)) {
        throw new Error('Invalid output directory');
    }
    if (str.startsWith('/') || /^[A-Za-z]:/.test(str)) {
        throw new Error('Absolute directory paths are not permitted');
    }
    const parts = str.split('/').filter(Boolean);
    if (parts.some(p => p === '..' || p === '.')) {
        throw new Error('Path traversal in directory is not permitted');
    }
    if (parts[0] && parts[0].toLowerCase() === 'downloads') {
        parts.shift();
    }
    const resolved = parts.length > 0 ? path.resolve(DOWNLOADS_DIR, ...parts) : DOWNLOADS_DIR;
    if (resolved !== DOWNLOADS_DIR && !resolved.startsWith(DOWNLOADS_DIR + path.sep)) {
        throw new Error('Directory escapes downloads/');
    }
    return resolved;
}

function buildValidatedYtdlpStep(tokens, { jobDir, isolateJob, includeCookies = true } = {}) {
    const userFlags = [];
    let url = '';
    let endOfFlags = false;
    let hasExtractorArgs = false;
    let hasImpersonate = false;
    let hasOutput = false;
    let sectionDurationSec = 0;

    for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok === '--') {
            endOfFlags = true;
            continue;
        }
        if (endOfFlags || !tok.startsWith('-')) {
            if (url) throw new Error('Only one URL is permitted per yt-dlp invocation');
            if (!isSafePublicHttpUrl(tok)) throw new Error('Invalid or disallowed target URL');
            url = tok.trim();
            continue;
        }

        if (ALLOWED_YTDLP_BOOL_FLAGS.has(tok)) {
            userFlags.push(tok);
            continue;
        }

        const next = tokens[i + 1];
        if (next === undefined) throw new Error(`Missing value for flag ${tok}`);

        if (tok === '--js-runtimes') {
            if (!/^(node|deno)$/i.test(next)) throw new Error('Unsupported js-runtime');
            i += 1; // Server injects YTDLP_JS_RUNTIME
        } else if (tok === '--impersonate') {
            if (!/^chrome$/i.test(next)) throw new Error('Unsupported impersonate target');
            hasImpersonate = true;
            userFlags.push('--impersonate', 'Chrome');
            i += 1;
        } else if (tok === '-f' || tok === '--format') {
            if (!/^[A-Za-z0-9_+/\[\]=<>^.,:\s-]{1,200}$/.test(next)) throw new Error('Invalid format selector');
            userFlags.push('-f', next);
            i += 1;
        } else if (tok === '-S' || tok === '--format-sort') {
            if (!/^[A-Za-z0-9_,:+-]{1,80}$/.test(next)) throw new Error('Invalid format sort');
            userFlags.push('-S', next);
            i += 1;
        } else if (tok === '--audio-format') {
            if (!ALLOWED_AUDIO_FORMATS.has(next.toLowerCase())) throw new Error('Unsupported audio format');
            userFlags.push('--audio-format', next.toLowerCase());
            i += 1;
        } else if (tok === '--audio-quality') {
            if (!/^[0-9]{1,3}K?$/i.test(next)) throw new Error('Invalid audio quality');
            userFlags.push('--audio-quality', next);
            i += 1;
        } else if (tok === '--merge-output-format') {
            if (!ALLOWED_MERGE_FORMATS.has(next.toLowerCase())) throw new Error('Unsupported merge format');
            userFlags.push('--merge-output-format', next.toLowerCase());
            i += 1;
        } else if (tok === '--convert-thumbnails') {
            if (!ALLOWED_THUMB_FORMATS.has(next.toLowerCase())) throw new Error('Unsupported thumbnail format');
            userFlags.push('--convert-thumbnails', next.toLowerCase());
            i += 1;
        } else if (tok === '--download-sections') {
            if (!/^\*?[0-9:.]{1,20}-[0-9:.]{1,20}$/.test(next)) throw new Error('Invalid download section range');
            const m = next.match(/^\*?([0-9:.]+)-([0-9:.]+)$/);
            if (m) {
                const sStart = parseTimestampToSeconds(m[1]);
                const sEnd = parseTimestampToSeconds(m[2]);
                if (sEnd > sStart) sectionDurationSec = Math.max(sectionDurationSec, sEnd - sStart);
            }
            userFlags.push('--download-sections', next);
            i += 1;
        } else if (tok === '--sleep-requests') {
            const num = Number(next);
            if (!Number.isFinite(num) || num < 0 || num > 30) throw new Error('Invalid sleep-requests value');
            userFlags.push('--sleep-requests', String(num));
            i += 1;
        } else if (tok === '--extractor-args') {
            if (!/^youtube:player_client=[a-z0-9_,]{1,60}$/i.test(next)) throw new Error('Disallowed extractor-args');
            hasExtractorArgs = true;
            userFlags.push('--extractor-args', next);
            i += 1;
        } else if (tok === '--match-filter') {
            if (!/^duration\s*[<>=]+\s*\d{1,6}$/i.test(next)) throw new Error('Disallowed match-filter');
            userFlags.push('--match-filter', next);
            i += 1;
        } else if (tok === '--playlist-end') {
            const n = parseInt(next, 10);
            if (!Number.isInteger(n) || n < 1 || n > 50) throw new Error('playlist-end must be between 1 and 50');
            userFlags.push('--playlist-end', String(n));
            i += 1;
        } else if (tok === '--concurrent-fragments') {
            const n = parseInt(next, 10);
            if (!Number.isInteger(n) || n < 1 || n > 8) throw new Error('Invalid concurrent-fragments');
            userFlags.push('--concurrent-fragments', String(n));
            i += 1;
        } else if (tok === '--postprocessor-args') {
            if (!ALLOWED_YTDLP_POSTPROCESSOR_ARGS.has(next)) throw new Error('Disallowed postprocessor-args');
            userFlags.push('--postprocessor-args', next);
            i += 1;
        } else if (tok === '--downloader-args') {
            if (!ALLOWED_YTDLP_DOWNLOADER_ARGS.has(next)) throw new Error('Disallowed downloader-args');
            userFlags.push('--downloader-args', next);
            i += 1;
        } else if (tok === '-o' || tok === '--output') {
            const safeOut = resolveSafeDownloadsPath(next, { jobDir, isolateJob, allowTemplate: true });
            hasOutput = true;
            userFlags.push('-o', safeOut);
            i += 1;
        } else if (tok === '--download-archive') {
            const safeArchive = resolveSafeDownloadsPath(next, { jobDir: null, isolateJob: false, allowTemplate: false });
            userFlags.push('--download-archive', safeArchive);
            i += 1;
        } else {
            throw new Error(`Disallowed yt-dlp option: ${tok}`);
        }
    }

    if (!url) throw new Error('yt-dlp command requires a valid http(s) URL');

    const isYT = urlHostMatches(url, ['youtube.com', 'youtu.be']);
    const isKick = urlHostMatches(url, ['kick.com']);
    const isTwitch = urlHostMatches(url, ['twitch.tv']);
    const cookiesPath = includeCookies && isYT ? getCookiesFilePath(url) : '';

    const serverPrefix = [];
    if (isKick && !hasImpersonate) serverPrefix.push('--impersonate', 'Chrome');
    serverPrefix.push('--js-runtimes', YTDLP_JS_RUNTIME);
    if (cookiesPath) serverPrefix.push('--cookies', cookiesPath);
    if (isYT) {
        const ytProxy = getYouTubeProxyConfig();
        if (ytProxy.active && ytProxy.ytdlpProxy) {
            serverPrefix.push('--proxy', ytProxy.ytdlpProxy);
        }
        if (!userFlags.includes('--force-ipv4')) serverPrefix.push('--force-ipv4');
        serverPrefix.push('--user-agent', CHROME_UA);
        if (!userFlags.includes('--concurrent-fragments')) serverPrefix.push('--concurrent-fragments', '5');
        if (!hasExtractorArgs) {
            serverPrefix.push('--extractor-args', `youtube:player_client=${getYtdlpExtractorClients(Boolean(cookiesPath))}`);
        }
    } else if ((isTwitch || isKick) && !userFlags.includes('--concurrent-fragments')) {
        serverPrefix.push('--concurrent-fragments', '5');
    }
    if (!hasOutput) {
        const defaultOut = resolveSafeDownloadsPath('downloads/%(title)s.%(ext)s', { jobDir, isolateJob, allowTemplate: true });
        userFlags.push('-o', defaultOut);
    }

    return {
        bin: 'yt-dlp',
        args: [...serverPrefix, ...userFlags, '--', url],
        url,
        isYT,
        isKick,
        usedCookies: Boolean(cookiesPath),
        sectionDurationSec
    };
}

function buildValidatedAutoEditorStep(tokens, { jobDir, isolateJob }) {
    const args = [];
    let inputPath = '';

    for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (!tok.startsWith('-')) {
            if (inputPath) throw new Error('Only one input file permitted for auto-editor');
            inputPath = resolveSafeDownloadsPath(tok, { jobDir, isolateJob, allowTemplate: false });
            args.unshift(inputPath);
            continue;
        }
        const next = tokens[i + 1];
        if (next === undefined) throw new Error(`Missing value for auto-editor flag ${tok}`);
        if (tok === '--edit') {
            if (!/^audio:-?\d{1,3}dB$/i.test(next)) throw new Error('Invalid auto-editor --edit value');
            args.push('--edit', next);
            i += 1;
        } else if (tok === '--margin') {
            if (!/^\d{1,5}(?:ms|s|sec)?$/i.test(next)) throw new Error('Invalid auto-editor --margin value');
            args.push('--margin', next);
            i += 1;
        } else if (tok === '--output' || tok === '-o') {
            const safeOut = resolveSafeDownloadsPath(next, { jobDir, isolateJob, allowTemplate: false });
            args.push('--output', safeOut);
            i += 1;
        } else {
            throw new Error(`Disallowed auto-editor option: ${tok}`);
        }
    }

    if (!inputPath) throw new Error('auto-editor requires an input file inside downloads/');
    return { bin: 'auto-editor', args, isYT: false, isKick: false, usedCookies: false, sectionDurationSec: 0 };
}

function buildValidatedFfmpegStep(tokens, { jobDir, isolateJob, isLocal }) {
    const args = [];
    let hasInput = false;
    let outputPath = '';

    for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok === '-y' || tok === '-vn') {
            args.push(tok);
            continue;
        }
        if (!tok.startsWith('-')) {
            if (outputPath) throw new Error('Only one output file permitted for ffmpeg');
            const safeOut = resolveSafeDownloadsPath(tok, { jobDir, isolateJob, allowTemplate: false });
            if (!/\.(mp4|mp3)$/i.test(safeOut)) throw new Error('ffmpeg output must be .mp4 or .mp3');
            outputPath = safeOut;
            continue;
        }

        const next = tokens[i + 1];
        if (next === undefined) throw new Error(`Missing value for ffmpeg flag ${tok}`);

        if (tok === '-i') {
            if (hasInput) throw new Error('Only one ffmpeg input file permitted');
            hasInput = true;
            if (isLocal && process.platform === 'win32') {
                const resolvedLocal = path.resolve(next);
                if (!fs.existsSync(resolvedLocal)) throw new Error('Input media file not found');
                args.push('-i', resolvedLocal);
            } else {
                const safeIn = resolveSafeDownloadsPath(next, { jobDir: null, isolateJob: false, allowTemplate: false });
                args.push('-i', safeIn);
            }
            i += 1;
        } else if (tok === '-c' || tok === '-c:v' || tok === '-c:a') {
            if (!ALLOWED_FFMPEG_CODECS.has(next)) throw new Error(`Disallowed ffmpeg codec: ${next}`);
            args.push(tok, next);
            i += 1;
        } else if (tok === '-preset') {
            if (!ALLOWED_FFMPEG_PRESETS.has(next)) throw new Error(`Disallowed ffmpeg preset: ${next}`);
            args.push('-preset', next);
            i += 1;
        } else if (tok === '-crf') {
            const crf = parseInt(next, 10);
            if (!Number.isInteger(crf) || crf < 14 || crf > 35) throw new Error('Invalid ffmpeg -crf');
            args.push('-crf', String(crf));
            i += 1;
        } else if (tok === '-b:a') {
            if (!/^\d{2,3}k$/i.test(next)) throw new Error('Invalid ffmpeg -b:a');
            args.push('-b:a', next);
            i += 1;
        } else if (tok === '-q:a') {
            const qa = parseInt(next, 10);
            if (!Number.isInteger(qa) || qa < 0 || qa > 9) throw new Error('Invalid ffmpeg -q:a');
            args.push('-q:a', String(qa));
            i += 1;
        } else if (tok === '-movflags') {
            if (next !== '+faststart') throw new Error('Disallowed ffmpeg -movflags');
            args.push('-movflags', '+faststart');
            i += 1;
        } else {
            throw new Error(`Disallowed ffmpeg option: ${tok}`);
        }
    }

    if (!hasInput || !outputPath) throw new Error('ffmpeg requires an input and output file');
    args.push(outputPath);
    return { bin: 'ffmpeg', args, isYT: false, isKick: false, usedCookies: false, sectionDurationSec: 0 };
}

function parseAndValidateExecuteCommand(rawCommand, { jobDir, isolateJob, isLocal, includeCookies = true } = {}) {
    const segments = splitChainedCommandsSafe(rawCommand);
    const steps = [];
    const dirsToCreate = [];

    for (const seg of segments) {
        const tokens = tokenizeCommandSafe(seg);
        if (tokens.length === 0) continue;

        // Safely translate app.js multi-section prefix: `if not exist "downloads/..." mkdir "downloads/..."`
        if (
            tokens.length === 6 &&
            tokens[0].toLowerCase() === 'if' &&
            tokens[1].toLowerCase() === 'not' &&
            tokens[2].toLowerCase() === 'exist' &&
            tokens[4].toLowerCase() === 'mkdir'
        ) {
            dirsToCreate.push(resolveSafeDownloadsDir(tokens[5]));
            continue;
        }
        if (tokens.length === 2 && tokens[0].toLowerCase() === 'mkdir') {
            dirsToCreate.push(resolveSafeDownloadsDir(tokens[1]));
            continue;
        }

        const bin = tokens[0].toLowerCase();
        if (bin === 'yt-dlp') {
            steps.push(buildValidatedYtdlpStep(tokens, { jobDir, isolateJob, includeCookies }));
        } else if (bin === 'auto-editor') {
            steps.push(buildValidatedAutoEditorStep(tokens, { jobDir, isolateJob }));
        } else if (bin === 'ffmpeg') {
            steps.push(buildValidatedFfmpegStep(tokens, { jobDir, isolateJob, isLocal }));
        } else if (bin === 'robocopy') {
            if (!isLocal || process.platform !== 'win32') {
                const err = new Error('HDD Mirror (robocopy) is only available when running locally on Windows.');
                err.statusCode = 403;
                throw err;
            }
            if (tokens.length < 3) throw new Error('robocopy requires source and destination');
            const src = path.resolve(tokens[1]);
            const dest = path.resolve(tokens[2]);
            const flags = tokens.slice(3);
            if (flags.some(f => !ALLOWED_ROBOCOPY_FLAGS.has(f.toUpperCase()))) {
                throw new Error('Disallowed robocopy flag');
            }
            steps.push({ bin: 'robocopy', args: [src, dest, ...flags], isYT: false, isKick: false, usedCookies: false, sectionDurationSec: 0 });
        } else {
            throw new Error(`Disallowed executable: ${tokens[0]}`);
        }
    }

    if (steps.length === 0) throw new Error('No runnable download steps found');
    return { steps, dirsToCreate };
}

// --- Channel VOD / Highlight / Clip Browser (Twitch + Kick) ---
const channelVideosCache = new Map(); // key -> { expires, data }
const CHANNEL_CACHE_MS = 3 * 60 * 1000;
const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';

// Kick's API sits behind a bot filter that rejects plain Node fetch, so we reuse the
// curl_cffi Chrome impersonation that yt-dlp's --impersonate flag already depends on.
const KICK_FETCH_PY = [
    'import sys, json',
    'from curl_cffi import requests',
    'r = requests.get(sys.argv[1], impersonate="chrome", timeout=20, headers={"Accept": "application/json"})',
    'sys.stdout.write(json.dumps({"status": r.status_code, "body": r.text}))'
].join('\n');

function fetchKickJson(apiUrl) {
    return new Promise((resolve, reject) => {
        execFile(PYTHON_BIN, ['-c', KICK_FETCH_PY, apiUrl], { maxBuffer: 1024 * 1024 * 20, windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
            if (error && !stdout) return reject(new Error((stderr || error.message || 'Kick request failed').trim().split('\n').pop()));
            try {
                const { status, body } = JSON.parse(stdout);
                if (status === 404) return reject(new Error('Kick channel not found.'));
                if (status !== 200) return reject(new Error(`Kick API responded with HTTP ${status}`));
                resolve(JSON.parse(body));
            } catch (e) {
                reject(new Error('Could not parse Kick API response'));
            }
        });
    });
}

// Kick's newer UUIDv7 VODs return 404 on /api/v1/video/, but the VOD webpage embeds og:video (.m3u8), og:title, and og:image
const KICK_PAGE_META_PY = [
    'import sys, json, re, html as html_mod',
    'from curl_cffi import requests',
    'r = requests.get(sys.argv[1], impersonate="chrome", timeout=20)',
    'txt = (r.text or "").replace("\\\\/", "/").replace("\\\\u0026", "&")',
    'def og(prop):',
    '    m = re.search(rf\'<meta[^>]+property=["\\\']{prop}["\\\'][^>]+content=["\\\']([^"\\\']+)["\\\']\', txt, re.I)',
    '    if not m: m = re.search(rf\'content=["\\\']([^"\\\']+)["\\\'][^>]+property=["\\\']{prop}["\\\']\', txt, re.I)',
    '    return html_mod.unescape(m.group(1)).strip() if m else ""',
    'video = og("og:video")',
    'if not video:',
    '    hm = re.search(r"https://stream\\.kick\\.com/[^\\s\\\"\\\'<>\\\\]+\\.m3u8[^\\s\\\"\\\'<>\\\\]*", txt, re.I)',
    '    video = hm.group(0) if hm else ""',
    'title = re.sub(r"\\s*-\\s*[^-]+\\s+VOD on KICK\\s*$", "", og("og:title"), flags=re.I).strip()',
    'thumb = og("og:image")',
    'sys.stdout.write(json.dumps({"status": r.status_code, "previewUrl": video, "title": title, "thumbnail": thumb}))'
].join('\n');

function fetchKickPageMeta(pageUrl) {
    return new Promise((resolve, reject) => {
        execFile(PYTHON_BIN, ['-c', KICK_PAGE_META_PY, pageUrl], { maxBuffer: 1024 * 1024 * 10, windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
            if (error && !stdout) return reject(new Error((stderr || error.message || 'Kick page fetch failed').trim().split('\n').pop()));
            try {
                const parsed = JSON.parse(stdout);
                if (parsed.status !== 200) return reject(new Error(`Kick page responded with HTTP ${parsed.status}`));
                resolve(parsed);
            } catch (e) {
                reject(new Error('Could not parse Kick page metadata'));
            }
        });
    });
}

async function fetchKickChannelVideos(username, type, range = 'all', cursor = null) {
    const slug = username.toLowerCase().replace(/_/g, '-');
    if (type === 'clips' || type === 'highlights') {
        let kickTime = 'all';
        if (range === '24h' || range === '24hr') kickTime = 'day';
        else if (range === '7d' || range === 'week') kickTime = 'week';
        else if (range === '30d' || range === 'month') kickTime = 'month';
        else if (range === 'all' || range === 'featured') kickTime = 'all';

        let apiUrl = `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/clips?sort=view&time=${kickTime}`;
        if (cursor) {
            apiUrl += `&cursor=${encodeURIComponent(cursor)}`;
        }
        const data = await fetchKickJson(apiUrl);
        const rawClips = Array.isArray(data?.clips) ? data.clips : [];
        let clips = rawClips;

        // If 'featured' filter requested on Kick, prioritize top-viewed/liked clips
        if (range === 'featured') {
            clips = rawClips.filter(c => (c.views ?? c.view_count ?? 0) >= 100 || c.likes > 10);
            if (!clips.length) clips = rawClips.slice(0, 15);
        }

        const videos = clips.map((c, idx) => ({
            id: c.id,
            title: c.title || c.id,
            url: `https://kick.com/${c.channel?.slug || slug}/clips/${c.id}`,
            thumbnail: c.thumbnail_url || '',
            clip_url: c.clip_url || c.video_url || '',
            duration: Number(c.duration) || 0,
            views: c.views ?? c.view_count ?? null,
            date: c.created_at || null,
            isFeatured: range === 'featured' || (c.views ?? c.view_count ?? 0) >= 500 || idx < 3
        }));
        return {
            videos,
            nextCursor: data?.nextCursor ? (typeof data.nextCursor === 'object' ? JSON.stringify(data.nextCursor) : String(data.nextCursor)) : null,
            hasMore: !!data?.nextCursor
        };
    }
    const data = await fetchKickJson(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/videos`);
    const list = Array.isArray(data) ? data : [];
    const videos = list
        .filter(v => v && v.video && v.video.uuid && !v.is_live)
        .map(v => ({
            id: v.video.uuid,
            title: v.session_title || `Kick VOD ${v.video.uuid}`,
            url: `https://kick.com/${slug}/videos/${v.video.uuid}`,
            thumbnail: v.thumbnail?.src || '',
            duration: Math.round((Number(v.duration) || 0) / 1000), // Kick returns ms
            views: v.views ?? v.video.views ?? null,
            date: v.start_time || v.created_at || null
        }));
    return {
        videos,
        hasMore: false
    };
}

let twitchIntegrityCache = null;
let twitchIntegrityPromise = null;

function getTwitchIntegrityHeaders() {
    if (twitchIntegrityCache && twitchIntegrityCache.expires > Date.now()) {
        return Promise.resolve(twitchIntegrityCache.headers);
    }
    if (twitchIntegrityPromise) {
        return twitchIntegrityPromise;
    }

    twitchIntegrityPromise = new Promise((resolve) => {
        const deviceId = crypto.randomBytes(16).toString('hex');
        const fallbackHeaders = {
            'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
            'X-Device-Id': deviceId,
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        };

        const req = https.request('https://gql.twitch.tv/integrity', {
            method: 'POST',
            headers: {
                'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                'X-Device-Id': deviceId,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            timeout: 5000
        }, res => {
            let b = '';
            res.on('data', d => b += d);
            res.on('end', () => {
                try {
                    const data = JSON.parse(b);
                    if (data && data.token) {
                        const headers = {
                            'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                            'Client-Integrity': data.token,
                            'X-Device-Id': deviceId,
                            'Content-Type': 'application/json',
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                        };
                        const expires = (data.expiration && data.expiration > Date.now())
                            ? data.expiration - 60000
                            : Date.now() + 3600000;
                        twitchIntegrityCache = { headers, expires };
                        return resolve(headers);
                    }
                } catch (e) {}
                resolve(fallbackHeaders);
            });
        });

        req.on('error', () => resolve(fallbackHeaders));
        req.on('timeout', () => { req.destroy(); resolve(fallbackHeaders); });
        req.end();
    }).finally(() => {
        twitchIntegrityPromise = null;
    });

    return twitchIntegrityPromise;
}

async function fetchTwitchChannelVideos(username, type, range = 'all', page = 1) {
    const cleanUser = String(username || '').toLowerCase().trim().replace(/^@/, '');
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = 30;

    const headers = await getTwitchIntegrityHeaders();

    return new Promise((resolve, reject) => {
        function runGqlQuery(queryBody) {
            return new Promise((resGql, rejGql) => {
                const payload = JSON.stringify({ query: queryBody });
                const req = https.request('https://gql.twitch.tv/gql', {
                    method: 'POST',
                    headers: Object.assign({}, headers, {
                        'Content-Length': Buffer.byteLength(payload)
                    }),
                    timeout: 10000
                }, res => {
                    let b = '';
                    res.on('data', d => b += d);
                    res.on('end', () => {
                        if (res.statusCode !== 200) return rejGql(new Error(`Twitch GQL HTTP ${res.statusCode}`));
                        try {
                            const data = JSON.parse(b);
                            resGql(data);
                        } catch (err) {
                            rejGql(err);
                        }
                    });
                });
                req.on('error', rejGql);
                req.on('timeout', () => { req.destroy(); rejGql(new Error('Twitch GQL timeout')); });
                req.write(payload);
                req.end();
            });
        }

        async function executeGql() {
            if (type === 'clips') {
                let criteriaObj = '{ filter: ALL_TIME }';
                if (range === '24h' || range === '24hr') criteriaObj = '{ filter: LAST_DAY }';
                else if (range === '7d' || range === 'week') criteriaObj = '{ filter: LAST_WEEK }';
                else if (range === '30d' || range === 'month') criteriaObj = '{ filter: LAST_MONTH }';
                else if (range === 'featured') criteriaObj = '{ filter: ALL_TIME, isFeatured: true }';

                const query = `query {
                  user(login: "${cleanUser}") {
                    id login displayName
                    clips(first: 60, criteria: ${criteriaObj}) {
                      edges {
                        node { id slug title durationSeconds viewCount createdAt thumbnailURL url isFeatured }
                      }
                      pageInfo { hasNextPage }
                    }
                  }
                }`;
                const data = await runGqlQuery(query);
                if (data.errors && (!data.data?.user || !data.data.user.clips)) {
                    throw new Error('Twitch clips integrity failure');
                }
                const user = data.data?.user;
                if (!user) throw new Error(`Streamer "${username}" was not found on Twitch`);

                let edges = user.clips?.edges || [];

                // If user selected 'featured' and 0 clips returned from isFeatured: true filter,
                // fallback to ALL_TIME and filter/sort by isFeatured or top views so user always gets content
                if (range === 'featured' && edges.length === 0) {
                    try {
                        const fallbackData = await runGqlQuery(`query {
                          user(login: "${cleanUser}") {
                            clips(first: 60, criteria: { filter: ALL_TIME }) {
                              edges {
                                node { id slug title durationSeconds viewCount createdAt thumbnailURL url isFeatured }
                              }
                            }
                          }
                        }`);
                        const allEdges = fallbackData?.data?.user?.clips?.edges || [];
                        const featEdges = allEdges.filter(e => e.node?.isFeatured);
                        edges = featEdges.length > 0 ? featEdges : allEdges.slice(0, 15);
                    } catch (fbErr) {}
                }

                const videos = edges.map(e => ({
                    id: e.node.slug || e.node.id,
                    title: e.node.title || 'Untitled Clip',
                    url: e.node.url || `https://clips.twitch.tv/${e.node.slug}`,
                    thumbnail: e.node.thumbnailURL || '',
                    duration: Number(e.node.durationSeconds) || 0,
                    views: e.node.viewCount ?? null,
                    date: e.node.createdAt || null,
                    isFeatured: !!e.node.isFeatured
                }));
                return { videos, page: pageNum, hasMore: !!user.clips?.pageInfo?.hasNextPage };
            }

            // VODs (ARCHIVE) or Highlights (HIGHLIGHT)
            const videoType = type === 'highlights' ? 'HIGHLIGHT' : 'ARCHIVE';
            const query = `query {
              user(login: "${cleanUser}") {
                id login displayName
                videos(first: 60, type: ${videoType}) {
                  totalCount
                  edges {
                    node { id title lengthSeconds viewCount createdAt previewThumbnailURL(width: 320, height: 180) }
                  }
                  pageInfo { hasNextPage }
                }
              }
            }`;
            const data = await runGqlQuery(query);

            if (data.errors && (!data.data?.user || !data.data.user.videos)) {
                throw new Error('Twitch videos integrity failure');
            }
            const user = data.data?.user;
            if (!user) throw new Error(`Streamer "${username}" was not found on Twitch`);

            let edges = user.videos?.edges || [];

            // If VODs (ARCHIVE) returned 0 videos, check if the streamer has any general uploaded videos or broadcasts
            if (type === 'vods' && edges.length === 0) {
                try {
                    const fallbackQuery = `query {
                      user(login: "${cleanUser}") {
                        videos(first: 60) {
                          edges {
                            node { id title lengthSeconds viewCount createdAt previewThumbnailURL(width: 320, height: 180) }
                          }
                          pageInfo { hasNextPage }
                        }
                      }
                    }`;
                    const fbData = await runGqlQuery(fallbackQuery);
                    if (fbData?.data?.user?.videos?.edges?.length) {
                        edges = fbData.data.user.videos.edges;
                    }
                } catch (fbErr) {}
            }

            const videos = edges.map(e => ({
                id: String(e.node.id),
                title: e.node.title || `VOD ${e.node.id}`,
                url: `https://www.twitch.tv/videos/${e.node.id}`,
                thumbnail: e.node.previewThumbnailURL || '',
                duration: Number(e.node.lengthSeconds) || 0,
                views: e.node.viewCount ?? null,
                date: e.node.createdAt || null
            }));

            return { videos, page: pageNum, hasMore: !!user.videos?.pageInfo?.hasNextPage };
        }

        executeGql().then(resolve).catch(err => {
            console.log(`[Twitch GQL Warning]: ${err.message}. Falling back to yt-dlp for ${username}...`);
            fallbackYtDlp();
        });

        function fallbackYtDlp() {
            let listUrl;
            if (type === 'clips') {
                const twitchRange = (range === '24h' || range === '24hr') ? '24hr' : (range === '30d' ? '30d' : (range === '7d' ? '7d' : 'all'));
                listUrl = `https://www.twitch.tv/${username}/clips?filter=clips&range=${twitchRange}`;
            } else {
                listUrl = `https://www.twitch.tv/${username}/videos?filter=${type === 'highlights' ? 'highlights' : 'archives'}&sort=time`;
            }

            const startIdx = (pageNum - 1) * pageSize + 1;
            const endIdx = pageNum * pageSize;

            execFile('yt-dlp', ['--flat-playlist', '-J', '-I', `${startIdx}:${endIdx}`, '--no-warnings', listUrl],
                { maxBuffer: 1024 * 1024 * 20, windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
                    if (error || !stdout || !stdout.trim()) {
                        return reject(new Error((stderr || error?.message || `No data returned from Twitch for ${username}`).trim().split('\n').pop()));
                    }
                    try {
                        const info = JSON.parse(stdout);
                        const entries = Array.isArray(info.entries) ? info.entries : [];
                        const videos = entries.filter(e => e && e.url).map(e => ({
                            id: String(e.id || '').replace(/^v/, ''),
                            title: e.title || e.id,
                            url: e.url,
                            thumbnail: e.thumbnail || '',
                            duration: Number(e.duration) || 0,
                            views: e.view_count ?? null,
                            date: e.timestamp ? new Date(e.timestamp * 1000).toISOString() : null
                        }));
                        resolve({
                            videos,
                            page: pageNum,
                            hasMore: videos.length === pageSize
                        });
                    } catch (e) {
                        reject(new Error('Could not parse Twitch channel listing'));
                    }
                });
        }
    });
}

// --- Direct Clip Video Stream Preview Cache ---
const clipPreviewCache = new Map(); // slug -> { expires, url }
const CLIP_PREVIEW_CACHE_MS = 30 * 60 * 1000;
const twitchHeatmapCache = new Map(); // vodId -> { expires, data }
const emoteStreamCache = new Map(); // url -> { expires, streamUrl }

function formatSecHHMMSS(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
}

function getCamRegionCropFilter(camRegion = 'full') {
    switch (String(camRegion || 'full').toLowerCase()) {
        case 'top-left': return 'crop=iw*0.42:ih*0.42:0:0';
        case 'top-right': return 'crop=iw*0.42:ih*0.42:iw*0.58:0';
        case 'bottom-left': return 'crop=iw*0.42:ih*0.42:0:ih*0.58';
        case 'bottom-right': return 'crop=iw*0.42:ih*0.42:iw*0.58:ih*0.58';
        default: return '';
    }
}

async function resolveFastPreviewStreamUrl(rawUrl) {
    const cleanUrl = String(rawUrl || '').trim();
    if (!cleanUrl || !isSafePublicHttpUrl(cleanUrl)) {
        throw new Error('Valid public http(s) URL required');
    }
    const cachedEmoteStream = emoteStreamCache.get(cleanUrl);
    if (cachedEmoteStream && cachedEmoteStream.expires > Date.now() && cachedEmoteStream.streamUrl) {
        return cachedEmoteStream.streamUrl;
    }

    // 1. Kick VOD / Clip
    if (urlHostMatches(cleanUrl, ['kick.com'])) {
        const vodMatch = cleanUrl.match(/kick\.com\/[^\/]+\/videos?\/([A-Za-z0-9_-]+)|kick\.com\/videos?\/([A-Za-z0-9_-]+)/i);
        const vodId = vodMatch ? (vodMatch[1] || vodMatch[2]) : '';
        if (vodId) {
            const cached = clipPreviewCache.get(`kick:${vodId}`);
            if (cached && cached.expires > Date.now() && cached.payload?.previewUrl) {
                return cached.payload.previewUrl;
            }
            const meta = await fetchKickPageMeta(cleanUrl);
            if (meta && meta.previewUrl && isSafePublicHttpUrl(meta.previewUrl)) {
                setBoundedCache(clipPreviewCache, `kick:${vodId}`, {
                    payload: { success: true, platform: 'kick', vodId, previewUrl: meta.previewUrl, title: meta.title || '', thumbnail: meta.thumbnail || '' },
                    expires: Date.now() + 10 * 60 * 1000
                }, 80);
                setBoundedCache(emoteStreamCache, cleanUrl, { streamUrl: meta.previewUrl, expires: Date.now() + 5 * 60 * 1000 }, 30);
                return meta.previewUrl;
            }
        }
        const clipMatch = cleanUrl.match(/(?:kick\.com\/[^\/]+\/clips\/|kick\.com\/clips\/|[?&]clip=)([A-Za-z0-9_-]+)/i);
        if (clipMatch && clipMatch[1]) {
            const clipData = await fetchKickJson(`https://kick.com/api/v2/clips/${encodeURIComponent(clipMatch[1])}`);
            const clipObj = clipData?.clip || clipData;
            const streamUrl = clipObj?.clip_url || clipObj?.video_url || '';
            if (streamUrl && isSafePublicHttpUrl(streamUrl)) {
                setBoundedCache(emoteStreamCache, cleanUrl, { streamUrl, expires: Date.now() + 5 * 60 * 1000 }, 30);
                return streamUrl;
            }
        }
    }

    // 2. Twitch Clip
    if (urlHostMatches(cleanUrl, ['twitch.tv'])) {
        const clipMatch = cleanUrl.match(/(?:clips\.twitch\.tv\/|twitch\.tv\/[^\/]+\/clip\/)([A-Za-z0-9_-]+)/i);
        if (clipMatch && clipMatch[1]) {
            const clipUrl = await fetchTwitchClipPreviewUrl(clipMatch[1], 'best');
            if (clipUrl && isSafePublicHttpUrl(clipUrl)) {
                setBoundedCache(emoteStreamCache, cleanUrl, { streamUrl: clipUrl, expires: Date.now() + 5 * 60 * 1000 }, 30);
                return clipUrl;
            }
        }
    }

    // 3. YouTube (reuse ytStreamCache or fast cookieless InnerTube IOS_PRODUCER first)
    if (urlHostMatches(cleanUrl, ['youtube.com', 'youtu.be'])) {
        await awaitWarpReady(5000);
        const ytId = extractYouTubeVideoId(cleanUrl);
        if (ytId) {
            const cachedYt = ytStreamCache.get(ytId);
            if (cachedYt && cachedYt.expires > Date.now() && cachedYt.url) {
                return cachedYt.url;
            }
            const directYt = await fetchYouTubeDirectStreamViaInnerTube(ytId, { maxHeight: 720, needAudio: false });
            if (directYt && directYt.url && isSafePublicHttpUrl(directYt.url)) {
                setBoundedCache(ytStreamCache, ytId, {
                    url: directYt.url,
                    userAgent: directYt.userAgent,
                    height: directYt.height,
                    viaProxy: Boolean(directYt.viaProxy),
                    sourceTag: 'innertube-direct',
                    expires: Date.now() + 5 * 60 * 1000
                }, 40);
                setBoundedCache(emoteStreamCache, cleanUrl, { streamUrl: directYt.url, expires: Date.now() + 5 * 60 * 1000 }, 30);
                return directYt.url;
            }
        }
    }

    // 4. Generic / Twitch VOD / YouTube fallback via yt-dlp -g (720p fast video stream — no audio needed for frame sampling)
    const ytdlpBin = fs.existsSync('/usr/local/bin/yt-dlp') ? '/usr/local/bin/yt-dlp' : 'yt-dlp';
    const isYT = urlHostMatches(cleanUrl, ['youtube.com', 'youtu.be']);
    const fmtSelector = isYT ? 'bestvideo[ext=mp4][vcodec^=avc][height<=720]/best[height<=720]/18/best' : 'best[height<=720]/best';
    const args = [
        ...getBaseYtdlpArgs(cleanUrl),
        '-g', '-f', fmtSelector, '--no-playlist', '--no-warnings', '--', cleanUrl
    ];
    let stdout = '';
    try {
        ({ stdout } = await execFileAsync(ytdlpBin, args, { maxBuffer: 5 * 1024 * 1024, timeout: 30000, windowsHide: true }));
    } catch (ytErr) {
        const errTxt = (ytErr.stderr ? ytErr.stderr.toString() : ytErr.message) || '';
        if (isYT && /Sign in|not a bot|cookies/i.test(errTxt)) {
            throw new Error('YouTube requires cookies on this IP — click Cookies (top right) to upload cookies, or use a Twitch/Kick VOD.');
        }
        throw new Error(errTxt.split(/[\r\n]+/).filter(Boolean).slice(-1)[0] || 'Could not resolve playable media stream URL');
    }
    const firstUrl = (stdout || '').trim().split(/[\r\n]+/).map(s => s.trim()).find(s => /^https?:\/\//i.test(s));
    if (!firstUrl || !isSafePublicHttpUrl(firstUrl)) {
        throw new Error('Could not resolve playable media stream URL');
    }
    setBoundedCache(emoteStreamCache, cleanUrl, { streamUrl: firstUrl, expires: Date.now() + 5 * 60 * 1000 }, 30);
    if (isYT) {
        const ytId = extractYouTubeVideoId(cleanUrl);
        if (ytId) setBoundedCache(ytStreamCache, ytId, { url: firstUrl, expires: Date.now() + 5 * 60 * 1000 }, 40);
    }
    return firstUrl;
}

// --- Twitch VOD Chat-Spike Heatmap (Batched GQL Comment Velocity Sampler) ---
async function fetchTwitchChatHeatmap(vodId) {
    const cleanId = String(vodId || '').trim();
    if (!/^\d{6,16}$/.test(cleanId)) throw new Error('Invalid Twitch VOD ID');

    const cached = twitchHeatmapCache.get(cleanId);
    if (cached && cached.expires > Date.now()) {
        return cached.data;
    }

    const gqlPost = (bodyObj) => new Promise((resolve, reject) => {
        const payload = JSON.stringify(bodyObj);
        const req = https.request('https://gql.twitch.tv/gql', {
            method: 'POST',
            headers: {
                'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            },
            timeout: 10000
        }, res => {
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(new Error(`Twitch GQL HTTP ${res.statusCode}`));
                try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('Invalid Twitch GQL JSON')); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Twitch GQL timeout')); });
        req.write(payload);
        req.end();
    });

    const metaRes = await gqlPost({
        query: `query { video(id: "${cleanId}") { id title lengthSeconds } }`
    });
    const video = metaRes?.data?.video;
    const duration = Number(video?.lengthSeconds || 0);
    if (!video || duration <= 0) {
        throw new Error('Twitch VOD not found or has no duration');
    }

    const numBuckets = Math.max(12, Math.min(48, Math.floor(duration / Math.max(30, duration / 48))));
    const stepSec = duration / numBuckets;
    const offsets = [];
    for (let i = 0; i < numBuckets; i++) {
        offsets.push(Math.floor(i * stepSec + stepSec * 0.25));
    }

    const PERSISTED_HASH = 'b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a';
    const chunkSize = 24;
    const responses = [];
    for (let i = 0; i < offsets.length; i += chunkSize) {
        const chunkOffsets = offsets.slice(i, i + chunkSize);
        const batch = chunkOffsets.map(off => ({
            operationName: 'VideoCommentsByOffsetOrCursor',
            variables: { videoID: cleanId, contentOffsetSeconds: off },
            extensions: { persistedQuery: { version: 1, sha256Hash: PERSISTED_HASH } }
        }));
        const chunkRes = await gqlPost(batch);
        if (Array.isArray(chunkRes)) {
            responses.push(...chunkRes);
        }
    }

    const STOP_WORDS = new Set([
        'THE', 'AND', 'YOU', 'THAT', 'THIS', 'FOR', 'WITH', 'ARE', 'WAS', 'NOT', 'BUT', 'HAVE', 'JUST', 'WHAT', 'LIKE', 'ALL', 'OUT', 'FROM', 'YOUR', 'THEY', 'ITS', 'ONE', 'CAN', 'HOW', 'WHO', 'GET', 'GOT', 'TOO', 'NOW', 'HAS', 'HIM', 'HER', 'HIS',
        'TO', 'OF', 'IN', 'IS', 'ON', 'AT', 'BE', 'DO', 'IT', 'IF', 'OR', 'AS', 'BY', 'HE', 'ME', 'MY', 'WE', 'UP', 'SO', 'AN', 'AM', 'GO'
    ]);
    const rawBuckets = [];

    for (let i = 0; i < offsets.length; i++) {
        const off = offsets[i];
        const edges = responses[i]?.data?.video?.comments?.edges || [];
        let ratePerMin = 0;
        let topToken = '';
        let sampleMsg = '';

        if (edges.length >= 2) {
            const firstOff = Number(edges[0]?.node?.contentOffsetSeconds ?? off);
            const lastOff = Number(edges[edges.length - 1]?.node?.contentOffsetSeconds ?? firstOff);
            const spanSec = Math.max(2, lastOff - firstOff);
            // Only count if comments actually start near this offset (not jumping 30 mins ahead on an empty chat)
            if (Math.abs(firstOff - off) <= Math.max(120, stepSec * 1.5)) {
                ratePerMin = parseFloat(((edges.length / spanSec) * 60).toFixed(1));
            }
            const tokenCounts = new Map();
            for (const edge of edges) {
                const frags = edge?.node?.message?.fragments || [];
                const fullTxt = frags.map(f => f.text || '').join('').trim();
                if (!sampleMsg && fullTxt.length >= 2 && fullTxt.length <= 70) sampleMsg = fullTxt;
                for (const f of frags) {
                    if (f.emote && f.text) {
                        const t = f.text.trim();
                        if (t) tokenCounts.set(t, (tokenCounts.get(t) || 0) + 3);
                    } else if (f.text) {
                        const words = f.text.trim().split(/\s+/);
                        for (const w of words) {
                            const clean = w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9!?]+$/g, '');
                            if (clean.length >= 2 && clean.length <= 18 && !STOP_WORDS.has(clean.toUpperCase())) {
                                const key = clean.length <= 5 ? clean.toUpperCase() : clean;
                                tokenCounts.set(key, (tokenCounts.get(key) || 0) + 1);
                            }
                        }
                    }
                }
            }
            let bestScore = 0;
            for (const [tok, sc] of tokenCounts.entries()) {
                if (sc > bestScore && sc >= 3) {
                    bestScore = sc;
                    topToken = tok;
                }
            }
        }
        rawBuckets.push({ offsetSec: off, timeStr: formatSecHHMMSS(off), ratePerMin, topToken, sampleMsg });
    }

    const rates = rawBuckets.map(b => b.ratePerMin).filter(r => r > 0);
    const sortedRates = [...rates].sort((a, b) => a - b);
    const maxRate = sortedRates.length ? sortedRates[sortedRates.length - 1] : 0;
    const p95Rate = sortedRates.length ? sortedRates[Math.min(sortedRates.length - 1, Math.floor(sortedRates.length * 0.95))] : 1;
    const normDenom = Math.max(1, p95Rate || maxRate);
    const avgRate = rates.length ? parseFloat((rates.reduce((a, b) => a + b, 0) / rates.length).toFixed(1)) : 0;

    const buckets = rawBuckets.map(b => ({
        ...b,
        normalized: parseFloat(Math.min(1, b.ratePerMin / normDenom).toFixed(3))
    }));

    // Find top standout hype peaks separated by at least 4% of VOD duration (min 60s)
    const minPeakGap = Math.max(60, Math.floor(duration * 0.045));
    const candidates = [...buckets]
        .filter(b => b.ratePerMin > Math.max(avgRate * 1.15, 5))
        .sort((a, b) => b.ratePerMin - a.ratePerMin);
    const peaks = [];
    for (const c of candidates) {
        if (peaks.every(p => Math.abs(p.offsetSec - c.offsetSec) >= minPeakGap)) {
            peaks.push({
                offsetSec: c.offsetSec,
                timeStr: c.timeStr,
                ratePerMin: c.ratePerMin,
                normalized: c.normalized,
                topToken: c.topToken || 'Hype'
            });
        }
        if (peaks.length >= 6) break;
    }
    peaks.sort((a, b) => a.offsetSec - b.offsetSec);

    const payload = {
        success: true,
        vodId: cleanId,
        title: video.title || '',
        duration,
        maxRate,
        avgRate,
        buckets,
        peaks
    };
    setBoundedCache(twitchHeatmapCache, cleanId, { data: payload, expires: Date.now() + 15 * 60 * 1000 }, 25);
    return payload;
}

async function fetchTwitchClipPreviewUrl(slug, quality = 'preview') {
    const cleanSlug = String(slug || '').trim().replace(/^.*\/clip\//, '').replace(/\?.*$/, '');
    if (!cleanSlug) throw new Error('Clip slug required');
    const qualityMode = quality === 'best' ? 'best' : 'preview';
    const cacheKey = `${cleanSlug}:${qualityMode}`;
    const cached = clipPreviewCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.url;

    const deviceId = crypto.randomBytes(16).toString('hex');
    const payload = JSON.stringify({
        query: `query {
          clip(slug: "${cleanSlug.replace(/"/g, '')}") {
            playbackAccessToken(params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) {
              value
              signature
            }
            videoQualities {
              quality
              sourceURL
            }
          }
        }`
    });

    return new Promise((resolve, reject) => {
        const req = https.request('https://gql.twitch.tv/gql', {
            method: 'POST',
            headers: {
                'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                'X-Device-Id': deviceId,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            },
            timeout: 7000
        }, res => {
            let b = '';
            res.on('data', c => b += c);
            res.on('end', () => {
                try {
                    const data = JSON.parse(b);
                    const clip = data.data?.clip;
                    if (!clip || !clip.playbackAccessToken || !clip.videoQualities?.length) {
                        return reject(new Error('Clip playback stream not found'));
                    }
                    const token = encodeURIComponent(clip.playbackAccessToken.value);
                    const sig = clip.playbackAccessToken.signature;
                    let q;
                    if (qualityMode === 'best') {
                        const sorted = [...clip.videoQualities].sort((a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0));
                        q = sorted[0];
                    } else {
                        // Prefer 480 or 360 for high-performance instant thumbnail hover preview
                        q = clip.videoQualities.find(v => v.quality === '480') ||
                            clip.videoQualities.find(v => v.quality === '360') ||
                            clip.videoQualities[clip.videoQualities.length - 1];
                    }
                    const directUrl = `${q.sourceURL}?sig=${sig}&token=${token}`;
                    setBoundedCache(clipPreviewCache, cacheKey, { expires: Date.now() + CLIP_PREVIEW_CACHE_MS, url: directUrl }, 80);
                    resolve(directUrl);
                } catch (e) {
                    reject(e);
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Twitch clip preview timeout')); });
        req.write(payload);
        req.end();
    });
}

function parseTimestampToSeconds(ts) {
    if (!ts) return 0;
    if (typeof ts === 'number') return Math.max(0, ts);
    const str = String(ts).trim();
    if (!str) return 0;
    const parts = str.split(':').map(Number);
    if (parts.some(isNaN)) return 0;
    if (parts.length === 3) {
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
    } else if (parts.length === 2) {
        return parts[0] * 60 + parts[1];
    } else if (parts.length === 1) {
        return parts[0];
    }
    return 0;
}

function fetchWithRedirects(targetUrl, headers = {}, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects <= 0) return reject(new Error('Too many redirects'));

        const client = targetUrl.startsWith('https') ? https : http;
        const req = client.get(targetUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept-Language': 'en-US,en;q=0.9',
                'Cookie': 'CONSENT=PENDING+999; SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg; PREF=hl=en',
                ...headers
            }
        }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                let redirectUrl = res.headers.location;
                if (!redirectUrl.startsWith('http')) {
                    const u = new URL(targetUrl);
                    redirectUrl = `${u.protocol}//${u.host}${redirectUrl}`;
                }
                return resolve(fetchWithRedirects(redirectUrl, headers, maxRedirects - 1));
            }
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
        });
        req.on('error', reject);
        req.setTimeout(6000, () => { req.destroy(); reject(new Error('HTTP fetch timeout')); });
    });
}

const ytStoryboardCache = new Map(); // videoId -> { info, expires }
const ytCoverCache = new Map(); // videoId -> { url, qualityLabel, width, height, expires }
const ytStreamCache = new Map(); // videoId -> { url, expires }
const ytFrameResultCache = new Map(); // dedupeKey -> { data, expires } (max 8 entries)
const ytChannelMetaCache = new Map(); // normalizedKey -> { metadata, expires } (max 40 entries)
const inFlightFrameExtractions = new Map(); // `${videoId}:${sec}:${ext}` -> Promise

function getYouTubeCookieHeader() {
    if (cookiesDisabled) return '';
    const cookiesPath = path.join(__dirname, 'cookies.txt');
    if (!fs.existsSync(cookiesPath)) return '';
    try {
        const lines = fs.readFileSync(cookiesPath, 'utf8').split(/\r?\n/);
        const pairs = [];
        for (const l of lines) {
            if (!l.trim() || l.startsWith('#')) continue;
            const cols = l.split('\t');
            if (cols.length >= 7 && (cols[0].includes('youtube.com') || cols[0].includes('google.com'))) {
                pairs.push(`${cols[5]}=${cols[6].trim()}`);
            }
        }
        return pairs.join('; ');
    } catch (e) {
        return '';
    }
}

function extractYouTubeVideoId(rawUrl = '') {
    const str = String(rawUrl || '').trim();
    if (!str) return '';
    const pathMatch = str.match(/(?:youtube\.com\/(?:shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{11})(?:[?&#\/]|$)/i);
    if (pathMatch && pathMatch[1]) return pathMatch[1];
    const queryMatch = str.match(/[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/i);
    if (queryMatch && queryMatch[1]) return queryMatch[1];
    return '';
}

const YT_HTML_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept-Language': 'en-US,en;q=0.9',
    'Cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+999; SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg; PREF=hl=en'
};

async function fetchYouTubePageText(targetUrl, timeoutMs = 10000, { useCookies = false } = {}) {
    const headers = { ...YT_HTML_HEADERS };
    if (useCookies) {
        const ck = getYouTubeCookieHeader();
        if (ck) headers.Cookie = `${YT_HTML_HEADERS.Cookie}; ${ck}`;
    }
    const resp = await ytFetch(targetUrl, {
        method: 'GET',
        headers,
        timeoutMs
    });
    const text = await resp.text();
    return { status: resp.status, ok: resp.ok, url: resp.url || targetUrl, text };
}

function extractJsonAfterMarker(html, marker) {
    const markerIdx = html.indexOf(marker);
    if (markerIdx === -1) return null;
    const startIdx = html.indexOf('{', markerIdx + marker.length);
    if (startIdx === -1) return null;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = startIdx; i < html.length; i++) {
        const ch = html[i];
        if (inStr) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inStr = false;
        } else {
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    try {
                        return JSON.parse(html.slice(startIdx, i + 1));
                    } catch (e) {
                        return null;
                    }
                }
            }
        }
    }
    return null;
}

function findJsonNodesByKey(obj, targetKey, out = []) {
    if (!obj || typeof obj !== 'object') return out;
    if (Array.isArray(obj)) {
        for (const item of obj) findJsonNodesByKey(item, targetKey, out);
        return out;
    }
    for (const [k, v] of Object.entries(obj)) {
        if (k === targetKey) out.push(v);
        else findJsonNodesByKey(v, targetKey, out);
    }
    return out;
}

function parseYouTubeKeywords(rawKw) {
    if (!rawKw) return [];
    const results = [];
    const seen = new Set();
    const re = /"([^"]+)"|(\S+)/g;
    let m;
    while ((m = re.exec(String(rawKw))) !== null) {
        const tag = (m[1] || m[2] || '').trim();
        const key = tag.toLowerCase();
        if (tag && !seen.has(key)) {
            seen.add(key);
            results.push(tag);
        }
    }
    return results;
}

function dedupeStringsPreserveOrder(list) {
    const out = [];
    const seen = new Set();
    for (const item of list) {
        const clean = String(item || '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            out.push(clean);
        }
    }
    return out;
}

function decodeXmlEntities(str = '') {
    return String(str)
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"');
}

function formatDurationSeconds(secVal) {
    const total = Math.max(0, Math.floor(Number(secVal) || 0));
    if (!total) return '';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${m}:${String(s).padStart(2, '0')}`;
}

function classifyMetadataTarget(rawInput = '') {
    const input = String(rawInput || '').trim();
    if (!input) return { kind: 'empty' };

    // 1. Explicit YouTube video URL
    if (extractYouTubeVideoId(input)) {
        const normalized = /^https?:\/\//i.test(input) ? input : `https://${input}`;
        return { kind: 'video', url: normalized };
    }

    // 2. Other platform URLs (Twitch, Kick, TikTok, etc.)
    const hasHttp = /^https?:\/\//i.test(input);
    const isYtDomain = /(?:^|\/\/|(?:www\.|m\.))youtube\.com/i.test(input) || /(?:^|\/\/)youtu\.be/i.test(input);
    if ((hasHttp || /^(?:www\.)?(?:twitch\.tv|clips\.twitch\.tv|kick\.com|tiktok\.com|instagram\.com|x\.com|twitter\.com)\//i.test(input)) && !isYtDomain) {
        const normalized = hasHttp ? input : `https://${input}`;
        return { kind: 'video', url: normalized };
    }

    // 3. YouTube Channel URL (/@handle, /channel/UC..., /c/..., /user/..., or custom /slug)
    if (isYtDomain) {
        const withProto = hasHttp ? input : `https://${input}`;
        try {
            const parsed = new URL(withProto);
            const parts = parsed.pathname.split('/').filter(Boolean);
            const first = parts[0] || '';
            const second = parts[1] || '';
            const nonChannelPaths = new Set(['watch', 'results', 'feed', 'playlist', 'shorts', 'live', 'embed', 'clip', 'gaming', 'music', 'premium', 'account']);
            if (first.startsWith('@')) {
                return { kind: 'channel', directUrl: `https://www.youtube.com/${first}`, handle: first, query: first.slice(1), preferDirect: true };
            }
            if ((first === 'channel' || first === 'c' || first === 'user') && second) {
                return { kind: 'channel', directUrl: `https://www.youtube.com/${first}/${second}`, channelId: first === 'channel' ? second : '', query: second, preferDirect: true };
            }
            if (first && !nonChannelPaths.has(first.toLowerCase())) {
                return { kind: 'channel', directUrl: `https://www.youtube.com/${first}`, query: first, preferDirect: true };
            }
        } catch (e) {}
        return { kind: 'video', url: withProto };
    }

    // 4. Explicit YouTube @handle (e.g. @kumamonster_tv)
    if (input.startsWith('@') && !/\s/.test(input)) {
        const cleanHandle = input.replace(/[\/?#].*$/, '');
        return { kind: 'channel', directUrl: `https://www.youtube.com/${cleanHandle}`, handle: cleanHandle, query: cleanHandle.slice(1), preferDirect: true };
    }

    // 5. Raw YouTube Channel ID (UC + 22 chars)
    if (/^UC[A-Za-z0-9_-]{20,}$/.test(input)) {
        return { kind: 'channel', directUrl: `https://www.youtube.com/channel/${input}`, channelId: input, query: input, preferDirect: true };
    }

    // 6. Plain YouTuber name or handle without @ (e.g. "KumaMonster", "kumamonster_tv", "MrBeast")
    return { kind: 'channel', query: input, preferSearch: true };
}

async function searchYouTubeChannelByName(query) {
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAg%3D%3D`;
    const res = await fetchYouTubePageText(searchUrl, 10000);
    if (!res.ok || !res.text) return null;
    const data = extractJsonAfterMarker(res.text, 'var ytInitialData =');
    if (!data) return null;
    const renderers = findJsonNodesByKey(data, 'channelRenderer');
    if (!renderers.length) return null;

    const candidates = renderers.slice(0, 8).map(c => ({
        channelId: c.channelId || '',
        title: c.title?.simpleText || c.title?.runs?.[0]?.text || '',
        canonicalBaseUrl: c.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl || '',
        subsText: c.videoCountText?.simpleText || c.subscriberCountText?.simpleText || ''
    })).filter(c => c.channelId || c.canonicalBaseUrl);

    if (!candidates.length) return null;

    const parseSubNum = (str) => {
        const m = String(str || '').replace(/,/g, '').match(/([0-9]+(?:\.[0-9]+)?)\s*([KMB])?/i);
        if (!m) return 0;
        const n = parseFloat(m[1]) || 0;
        const mult = m[2] ? ({ k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] || 1) : 1;
        return n * mult;
    };

    const norm = (s) => String(s || '').toLowerCase().replace(/^\/?@/, '').replace(/[^a-z0-9]+/g, '');
    const qRaw = query.trim().toLowerCase().replace(/^@/, '');
    const qNorm = norm(query);

    let chosen = candidates[0];
    let bestScore = -Infinity;
    candidates.forEach((c, idx) => {
        const titleNorm = norm(c.title);
        const handleRaw = c.canonicalBaseUrl.toLowerCase().replace(/^\/@/, '');
        const handleNorm = norm(handleRaw);
        const subs = parseSubNum(c.subsText);

        let matchScore = 0;
        if (handleRaw === qRaw && qRaw) matchScore = 115;
        else if ((titleNorm && titleNorm === qNorm) || (handleNorm && handleNorm === qNorm)) matchScore = 100;
        else if (qNorm && (titleNorm.includes(qNorm) || handleNorm.includes(qNorm) || qNorm.includes(titleNorm))) matchScore = 60;

        const popScore = Math.log10(Math.max(0, subs) + 1) * 14;
        const rankBonus = (candidates.length - idx) * 1.5;
        const total = matchScore + popScore + rankBonus;
        if (total > bestScore) {
            bestScore = total;
            chosen = c;
        }
    });
    return {
        channelId: chosen.channelId,
        title: chosen.title,
        url: chosen.canonicalBaseUrl
            ? `https://www.youtube.com${chosen.canonicalBaseUrl}`
            : `https://www.youtube.com/channel/${chosen.channelId}`
    };
}

async function extractYouTubeVideoHtmlMeta(videoUrlOrId) {
    const vid = extractYouTubeVideoId(videoUrlOrId) || (String(videoUrlOrId || '').length === 11 ? String(videoUrlOrId) : '');
    if (!vid) return null;

    // 1. Fast InnerTube JSON API (~150ms, ~20KB) — returns full videoDetails.keywords & category!
    const innerTubeClients = [
        { clientName: 'WEB', clientVersion: '2.20261201.00.00', hl: 'en', gl: 'US' },
        { clientName: 'MWEB', clientVersion: '2.20261201.00.00', hl: 'en', gl: 'US' }
    ];
    const ytCookieHdr = getYouTubeCookieHeader();
    let bestPartial = null;
    for (const clientCtx of innerTubeClients) {
        try {
            const headers = {
                'Content-Type': 'application/json',
                'User-Agent': YT_HTML_HEADERS['User-Agent'],
                'Accept-Language': 'en-US,en;q=0.9',
                'Origin': 'https://www.youtube.com',
                'Referer': `https://www.youtube.com/watch?v=${vid}`
            };
            if (ytCookieHdr) headers.Cookie = `${YT_HTML_HEADERS.Cookie}; ${ytCookieHdr}`;
            const ir = await ytFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
                method: 'POST',
                headers,
                body: JSON.stringify({ videoId: vid, context: { client: clientCtx } }),
                timeoutMs: 6500
            });
            if (ir.ok) {
                const j = await ir.json();
                const vd = j?.videoDetails || {};
                const mf = j?.microformat?.playerMicroformatRenderer || {};
                const keywords = dedupeStringsPreserveOrder(Array.isArray(vd.keywords) ? vd.keywords : []);
                const category = mf.category || '';
                const title = vd.title || mf.title?.simpleText || '';
                if (title || keywords.length || category) {
                    const parsed = {
                        id: vid,
                        title,
                        description: vd.shortDescription || mf.description?.simpleText || '',
                        keywords,
                        category,
                        channel: vd.author || mf.ownerChannelName || '',
                        channelId: vd.channelId || mf.externalChannelId || '',
                        view_count: vd.viewCount ? parseInt(vd.viewCount, 10) || null : null,
                        lengthSeconds: parseInt(vd.lengthSeconds || '0', 10) || 0,
                        duration_string: formatDurationSeconds(vd.lengthSeconds)
                    };
                    if (keywords.length > 0 || (title && category)) return parsed;
                    if (!bestPartial) bestPartial = parsed;
                }
            }
        } catch (e) {}
    }

    // 2. Fallback to watch page HTML (<meta name="keywords"> + ytInitialPlayerResponse)
    try {
        const res = await fetchYouTubePageText(`https://www.youtube.com/watch?v=${vid}`, 8500, { useCookies: true });
        if (res.ok && res.text) {
            const html = res.text;
            const pr = extractJsonAfterMarker(html, 'var ytInitialPlayerResponse =');
            const vd = pr?.videoDetails || {};
            const mf = pr?.microformat?.playerMicroformatRenderer || {};

            const metaKwRaw = (html.match(/<meta\s+name="keywords"\s+content="([^"]*)"/i) || [])[1] || '';
            const metaKwList = decodeXmlEntities(metaKwRaw)
                .split(',')
                .map(s => s.trim())
                .filter(s => s && !/^(?:video|sharing|camera phone|video phone|free|upload)$/i.test(s));
            const metaGenre = decodeXmlEntities((html.match(/<meta\s+itemprop="genre"\s+content="([^"]*)"/i) || [])[1] || '').trim();
            const ogTitle = decodeXmlEntities((html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i) || [])[1] || '').trim();
            const ogDesc = decodeXmlEntities((html.match(/<meta\s+property="og:description"\s+content="([^"]*)"/i) || [])[1] || '').trim();

            const keywords = dedupeStringsPreserveOrder([
                ...(bestPartial?.keywords || []),
                ...(Array.isArray(vd.keywords) ? vd.keywords : []),
                ...metaKwList
            ]);
            const title = vd.title || mf.title?.simpleText || bestPartial?.title || ogTitle || '';
            const category = mf.category || bestPartial?.category || metaGenre || '';
            if (title || keywords.length || category) {
                return {
                    id: vid,
                    title,
                    description: vd.shortDescription || mf.description?.simpleText || bestPartial?.description || ogDesc || '',
                    keywords,
                    category,
                    channel: vd.author || mf.ownerChannelName || bestPartial?.channel || '',
                    channelId: vd.channelId || mf.externalChannelId || bestPartial?.channelId || '',
                    view_count: (vd.viewCount ? parseInt(vd.viewCount, 10) || null : null) || bestPartial?.view_count || null,
                    lengthSeconds: (parseInt(vd.lengthSeconds || '0', 10) || 0) || bestPartial?.lengthSeconds || 0,
                    duration_string: formatDurationSeconds(vd.lengthSeconds) || bestPartial?.duration_string || ''
                };
            }
        }
    } catch (e) {}

    return bestPartial;
}

async function fetchYouTubeChannelMetadata(target) {
    const cacheKey = (target.directUrl || target.query || '').toLowerCase().trim();
    const cached = ytChannelMetaCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) {
        return cached.metadata;
    }

    const fetchAboutPage = async (baseChannelUrl) => {
        const cleanBase = baseChannelUrl.replace(/\/(?:featured|videos|shorts|streams|playlists|community|channels|about)\/?$/i, '').replace(/\/$/, '');
        const res = await fetchYouTubePageText(`${cleanBase}/about`, 10000);
        if (!res.ok || !res.text) return null;
        const data = extractJsonAfterMarker(res.text, 'var ytInitialData =');
        if (!data) return null;
        const meta = data?.metadata?.channelMetadataRenderer;
        const about = findJsonNodesByKey(data, 'aboutChannelViewModel')[0] || null;
        if (!meta?.title && !about?.channelId) return null;
        return { data, meta: meta || {}, about: about || {}, resolvedUrl: res.url };
    };

    let page = null;
    if (target.preferDirect && target.directUrl) {
        page = await fetchAboutPage(target.directUrl);
        if (!page && target.query) {
            const searched = await searchYouTubeChannelByName(target.query);
            if (searched?.url) page = await fetchAboutPage(searched.url);
        }
    } else if (target.query) {
        const searched = await searchYouTubeChannelByName(target.query);
        if (searched?.url) page = await fetchAboutPage(searched.url);
        if (!page && !/\s/.test(target.query)) {
            page = await fetchAboutPage(`https://www.youtube.com/@${encodeURIComponent(target.query.replace(/^@/, ''))}`);
        }
    }

    if (!page) {
        throw new Error(`Could not find a YouTube channel matching "${target.query || target.directUrl}". Check the spelling or paste the full YouTube channel link.`);
    }

    const { data, meta, about } = page;
    const micro = data?.microformat?.microformatDataRenderer || {};
    const channelId = about.channelId || meta.externalId || '';
    const title = meta.title || micro.title || target.query || 'YouTube Channel';
    const rawCanonical = about.canonicalChannelUrl || meta.vanityChannelUrl || meta.channelUrl || '';
    const canonicalUrl = rawCanonical
        ? rawCanonical.replace(/^http:\/\//i, 'https://')
        : (channelId ? `https://www.youtube.com/channel/${channelId}` : (target.directUrl || ''));
    const handleMatch = canonicalUrl.match(/youtube\.com\/(@[^\/?#]+)/i);
    const handle = handleMatch ? handleMatch[1] : (target.handle || '');

    const avatarThumbs = meta.avatar?.thumbnails || [];
    const avatar = avatarThumbs.length ? avatarThumbs[avatarThumbs.length - 1].url : '';
    const description = (about.description || meta.description || micro.description || '').trim();
    const subscriberCount = (about.subscriberCountText || '').trim();
    const viewCountText = (about.viewCountText || '').trim();
    const numericViews = viewCountText ? (parseInt(viewCountText.replace(/[^0-9]/g, ''), 10) || null) : null;
    const videoCountText = (about.videoCountText || '').trim();
    const joinedDate = (about.joinedDateText?.content || '').trim();
    const country = (about.country || '').trim();

    const links = (about.links || []).map(l => {
        const vm = l?.channelExternalLinkViewModel;
        const linkTitle = vm?.title?.content || '';
        const linkDisplay = vm?.link?.content || '';
        if (!linkDisplay) return null;
        const href = /^https?:\/\//i.test(linkDisplay) ? linkDisplay : `https://${linkDisplay}`;
        return { title: linkTitle || linkDisplay, url: href, display: linkDisplay };
    }).filter(Boolean).slice(0, 8);

    // 1. Official YouTube Studio channel keywords
    const studioChannelTags = dedupeStringsPreserveOrder([
        ...(Array.isArray(micro.tags) ? micro.tags : []),
        ...parseYouTubeKeywords(meta.keywords)
    ]);

    // 2. Fetch recent uploads via official YouTube RSS feed (<300ms) + extract tags/categories from latest videos in parallel
    let recentVideos = [];
    const tagFreq = new Map(); // lower -> { label, count }
    const categoriesSet = new Set();

    if (channelId) {
        try {
            const rssRes = await fetchYouTubePageText(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`, 6000);
            if (rssRes.ok && rssRes.text && rssRes.text.includes('<entry>')) {
                const addTagVote = (rawTag, weight = 1) => {
                    const clean = String(rawTag || '').replace(/^#+/, '').trim();
                    if (!clean || clean.length < 2) return;
                    const low = clean.toLowerCase();
                    const prev = tagFreq.get(low);
                    if (prev) prev.count += weight;
                    else tagFreq.set(low, { label: clean, count: weight });
                };

                const allEntries = [...rssRes.text.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => {
                    const e = m[1];
                    const id = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || '';
                    const vTitle = decodeXmlEntities((e.match(/<title>([^<]+)<\/title>/) || [])[1] || '');
                    const vDesc = decodeXmlEntities((e.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || '');
                    const viewsNum = parseInt((e.match(/<media:statistics\s+views="([^"]+)"/) || [])[1] || '0', 10) || 0;
                    const published = (e.match(/<published>([^<]+)<\/published>/) || [])[1] || '';
                    const hashtags = (vDesc.match(/#[A-Za-z0-9_]{2,40}/g) || []).map(h => h.slice(1));
                    for (const h of hashtags) addTagVote(h, 1);
                    return {
                        id,
                        title: vTitle,
                        url: `https://www.youtube.com/watch?v=${id}`,
                        thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
                        views: viewsNum,
                        published: published ? published.slice(0, 10) : '',
                        hashtagCount: hashtags.length
                    };
                }).filter(v => v.id);

                // Also harvest any #hashtags in the channel About description
                for (const h of (description.match(/#[A-Za-z0-9_]{2,40}/g) || [])) {
                    addTagVote(h.slice(1), 2);
                }

                recentVideos = allEntries.slice(0, 8);

                // Inspect up to 6 recent videos in parallel via InnerTube for hidden SEO tags & categories
                const inspectList = recentVideos.slice(0, 6);
                const settled = await Promise.allSettled(inspectList.map(v => extractYouTubeVideoHtmlMeta(v.id)));
                settled.forEach((res, idx) => {
                    if (res.status !== 'fulfilled' || !res.value) return;
                    const info = res.value;
                    if (info.category) categoriesSet.add(info.category);
                    if (recentVideos[idx]) {
                        recentVideos[idx].duration = info.duration_string || '';
                        recentVideos[idx].tagCount = info.keywords.length || recentVideos[idx].hashtagCount || 0;
                    }
                    for (const kw of info.keywords) addTagVote(kw, 2);
                });

                recentVideos.forEach(v => {
                    if (typeof v.tagCount !== 'number' && v.hashtagCount > 0) v.tagCount = v.hashtagCount;
                    delete v.hashtagCount;
                });
            }
        } catch (e) {}
    }

    const recentVideoTags = Array.from(tagFreq.values())
        .sort((a, b) => b.count - a.count)
        .map(x => x.label)
        .slice(0, 30);
    const categories = Array.from(categoriesSet);

    const effectiveChannelTags = studioChannelTags.length > 0
        ? studioChannelTags
        : dedupeStringsPreserveOrder([
            ...categories,
            title,
            handle ? handle.replace(/^@/, '') : '',
            ...recentVideoTags.slice(0, 8)
        ]);

    const metadata = {
        is_channel: true,
        title,
        channel: title,
        handle,
        channel_id: channelId,
        channel_url: canonicalUrl,
        avatar,
        description: description || 'No channel description provided.',
        subscriber_count: subscriberCount,
        view_count: numericViews,
        view_count_text: viewCountText,
        video_count_text: videoCountText,
        joined_date: joinedDate,
        country,
        links,
        categories,
        has_studio_channel_tags: studioChannelTags.length > 0,
        channel_tags: effectiveChannelTags,
        video_tags: recentVideoTags,
        recent_videos: recentVideos,
        duration_string: ''
    };

    setBoundedCache(ytChannelMetaCache, cacheKey, { metadata, expires: Date.now() + 5 * 60 * 1000 }, 40);
    if (handle) {
        setBoundedCache(ytChannelMetaCache, handle.toLowerCase(), { metadata, expires: Date.now() + 5 * 60 * 1000 }, 40);
    }
    return metadata;
}

function checkImageExistsHead(imgUrl) {
    return new Promise((resolve) => {
        const req = https.request(imgUrl, { method: 'HEAD', timeout: 4000 }, res => {
            resolve(res.statusCode >= 200 && res.statusCode < 300);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.end();
    });
}

async function resolveBestYouTubeCover(videoId) {
    const cached = ytCoverCache.get(videoId);
    if (cached && cached.expires > Date.now()) return cached;

    const candidates = [
        { url: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`, qualityLabel: '1080p / 720p HD MaxRes', width: 1280, height: 720 },
        { url: `https://img.youtube.com/vi/${videoId}/hq720.jpg`, qualityLabel: '720p HD Cover', width: 1280, height: 720 },
        { url: `https://img.youtube.com/vi/${videoId}/sddefault.jpg`, qualityLabel: '480p SD Cover', width: 640, height: 480 },
        { url: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`, qualityLabel: '360p HQ Fallback', width: 480, height: 360 }
    ];

    for (const c of candidates) {
        const ok = await checkImageExistsHead(c.url);
        if (ok) {
            const entry = { ...c, expires: Date.now() + 15 * 60 * 1000 };
            setBoundedCache(ytCoverCache, videoId, entry, 80);
            return entry;
        }
    }
    return { ...candidates[3], expires: Date.now() + 60 * 1000 };
}

function setBoundedStoryboardCache(videoId, sbInfo) {
    setBoundedCache(ytStoryboardCache, videoId, { info: sbInfo, expires: Date.now() + 30 * 60 * 1000 }, 30);
}

function parseStoryboardSpecString(rawSpec) {
    if (!rawSpec || typeof rawSpec !== 'string') return null;
    const parts = rawSpec.split('|');
    const baseUrl = parts[0];
    if (!baseUrl || !baseUrl.startsWith('http')) return null;

    let bestLevel = null;
    let bestWidth = 0;

    for (let i = 1; i < parts.length; i++) {
        const segs = parts[i].split('#');
        if (segs.length < 8) continue;
        const width = parseInt(segs[0], 10);
        const height = parseInt(segs[1], 10);
        const count = parseInt(segs[2], 10);
        const cols = parseInt(segs[3], 10);
        const rows = parseInt(segs[4], 10);
        const interval = parseInt(segs[5], 10);
        const template = segs[6];
        const sigh = segs[7];

        if (width > bestWidth) {
            bestWidth = width;
            bestLevel = { width, height, count, cols, rows, interval, template, sigh, levelIndex: i - 1, baseUrl };
        }
    }

    return bestLevel ? { type: 'spec', ...bestLevel } : null;
}

let ytVisitorDataCache = { value: '', expires: 0 };

async function getYouTubeVisitorData() {
    if (ytVisitorDataCache.value && ytVisitorDataCache.expires > Date.now()) {
        return ytVisitorDataCache.value;
    }
    try {
        const resp = await ytFetch('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': YT_IOS_PRODUCER_UA,
                'X-YouTube-Client-Name': '92',
                'X-YouTube-Client-Version': '0.147.945',
                'Accept-Language': 'en-US,en;q=0.9'
            },
            body: JSON.stringify({
                context: {
                    client: {
                        clientName: 'IOS_PRODUCER',
                        clientVersion: '0.147.945',
                        deviceMake: 'Apple',
                        deviceModel: 'iPhone16,2',
                        osName: 'iPhone',
                        osVersion: '18.3.2.22D82',
                        hl: 'en',
                        gl: 'US'
                    }
                }
            }),
            timeoutMs: 5000
        });
        if (resp.ok) {
            const j = await resp.json();
            const vd = j?.responseContext?.visitorData || '';
            if (vd) {
                ytVisitorDataCache = { value: vd, expires: Date.now() + 20 * 60 * 1000 };
                return vd;
            }
        }
    } catch (e) {}
    return '';
}

// Fast cookieless YouTube InnerTube direct MP4 resolver (IOS_PRODUCER -> VISIONOS, no JS player or PO token)
async function fetchYouTubeDirectStreamViaInnerTube(videoId, { maxHeight = 1080, needAudio = false, diag = null } = {}) {
    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) return null;
    const visitorData = await getYouTubeVisitorData();

    const candidates = [
        {
            label: 'IOS_PRODUCER',
            clientId: '92',
            version: '0.147.945',
            ua: YT_IOS_PRODUCER_UA,
            client: {
                clientName: 'IOS_PRODUCER',
                clientVersion: '0.147.945',
                deviceMake: 'Apple',
                deviceModel: 'iPhone16,2',
                osName: 'iPhone',
                osVersion: '18.3.2.22D82',
                hl: 'en',
                gl: 'US',
                ...(visitorData ? { visitorData } : {})
            }
        },
        {
            label: 'VISIONOS',
            clientId: '101',
            version: '1.02',
            ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
            client: {
                clientName: 'VISIONOS',
                clientVersion: '1.02',
                deviceMake: 'Apple',
                deviceModel: 'RealityDevice17,1',
                osName: 'visionOS',
                osVersion: '26.5.23O471',
                hl: 'en',
                gl: 'US',
                ...(visitorData ? { visitorData } : {})
            }
        }
    ];

    for (const cand of candidates) {
        try {
            const headers = {
                'Content-Type': 'application/json',
                'User-Agent': cand.ua,
                'X-YouTube-Client-Name': cand.clientId,
                'X-YouTube-Client-Version': cand.version,
                'Accept-Language': 'en-US,en;q=0.9'
            };
            if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;

            const resp = await ytFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
                method: 'POST',
                headers,
                body: JSON.stringify({ videoId, context: { client: cand.client } }),
                timeoutMs: 8000
            });
            if (!resp.ok) {
                if (diag) diag.push(`${cand.label}:http_${resp.status}`);
                continue;
            }
            const data = await resp.json();

            // Opportunistically cache storyboard spec if present
            const sbSpec = data?.storyboards?.playerStoryboardSpecRenderer?.spec;
            if (sbSpec) {
                const parsedSb = parseStoryboardSpecString(sbSpec);
                if (parsedSb) setBoundedStoryboardCache(videoId, parsedSb);
            }

            const status = data?.playabilityStatus?.status || 'UNKNOWN';
            if (status !== 'OK') {
                const reason = String(data?.playabilityStatus?.reason || '').slice(0, 80);
                if (diag) diag.push(`${cand.label}:${status}${reason ? `(${reason})` : ''}[proxy=${Boolean(resp.viaProxy)}]`);
                continue;
            }

            const prog = Array.isArray(data?.streamingData?.formats) ? data.streamingData.formats : [];
            const adaptive = Array.isArray(data?.streamingData?.adaptiveFormats) ? data.streamingData.adaptiveFormats : [];
            const pool = needAudio ? prog : [...adaptive, ...prog];

            const directVideo = pool.filter(f =>
                f &&
                typeof f.url === 'string' &&
                isSafePublicHttpUrl(f.url) &&
                typeof f.mimeType === 'string' &&
                f.mimeType.startsWith('video/')
            );
            if (directVideo.length === 0) {
                if (diag) diag.push(`${cand.label}:no_direct_video`);
                continue;
            }

            const mp4Avc = directVideo.filter(f => /video\/mp4/i.test(f.mimeType) && /avc1/i.test(f.mimeType));
            const preferred = mp4Avc.length > 0 ? mp4Avc : directVideo;
            const withinCap = preferred.filter(f => (f.height || 0) > 0 && (f.height || 0) <= maxHeight);
            const sorted = (withinCap.length > 0 ? withinCap : preferred).sort((a, b) => (b.height || 0) - (a.height || 0));
            const chosen = sorted[0];
            if (!chosen || !chosen.url) continue;

            return {
                url: chosen.url,
                userAgent: cand.ua,
                width: chosen.width || 0,
                height: chosen.height || 0,
                itag: chosen.itag || 0,
                viaProxy: Boolean(resp.viaProxy),
                client: cand.label
            };
        } catch (e) {
            if (diag) diag.push(`${cand.label}:err(${String(e.message || '').slice(0, 60)})`);
        }
    }
    return null;
}

async function getYouTubeStoryboard(videoId, { skipYtdlp = false } = {}) {
    const cachedSb = ytStoryboardCache.get(videoId);
    if (cachedSb && cachedSb.expires > Date.now()) {
        return cachedSb.info;
    }

    let ytdlpErr = '';
    const ytdlpBin = fs.existsSync('/usr/local/bin/yt-dlp') ? '/usr/local/bin/yt-dlp' : 'yt-dlp';
    const cookiesPath = path.join(__dirname, 'cookies.txt');
    const cookiesFlag = getCookiesFlag('https://www.youtube.com');
    const hasCookies = Boolean(cookiesFlag && fs.existsSync(cookiesPath));

    if (!skipYtdlp) {
        try {
            const clients = getYtdlpExtractorClients(hasCookies);
            const ytProxy = getYouTubeProxyConfig();
            const args = [
                ...(hasCookies ? ['--cookies', cookiesPath] : []),
                ...(ytProxy.active && ytProxy.ytdlpProxy ? ['--proxy', ytProxy.ytdlpProxy] : []),
                '--dump-json', '--skip-download', '--force-ipv4', '--no-warnings',
                '--js-runtimes', YTDLP_JS_RUNTIME,
                '--extractor-args', `youtube:player_client=${clients}`,
                `https://www.youtube.com/watch?v=${videoId}`
            ];
            const { stdout } = await execFileAsync(ytdlpBin, args, { maxBuffer: 25 * 1024 * 1024, timeout: hasCookies ? 40000 : 12000, windowsHide: true });
            const data = JSON.parse(stdout);
            const storyboards = (data.formats || []).filter(f => f.format_note === 'storyboard');
            if (storyboards && storyboards.length > 0) {
                storyboards.sort((a, b) => (b.width || 0) - (a.width || 0));
                const best = storyboards[0];
                if (best && best.fragments && best.fragments.length > 0) {
                    const sbInfo = {
                        type: 'fragments',
                        width: best.width || 320,
                        height: best.height || 180,
                        rows: best.rows || 3,
                        columns: best.columns || 3,
                        fragments: best.fragments
                    };
                    setBoundedStoryboardCache(videoId, sbInfo);
                    return sbInfo;
                }
            }
        } catch (e) {
            ytdlpErr = (e.stderr ? e.stderr.toString() : e.message).slice(0, 300);
            console.warn(`[yt-dlp Storyboard Warning]: ${ytdlpErr}. Trying native InnerTube/https fallback...`);
        }
    } else {
        ytdlpErr = 'Skipped duplicate yt-dlp check after cloud bot gate';
    }

    // Native fallback 1: Lightweight InnerTube JSON (WEB_EMBEDDED_PLAYER + WEB) for playerStoryboardSpecRenderer
    const sbInnerTubePayloads = [
        {
            videoId,
            context: {
                client: { clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '2.20260708.00.00', hl: 'en', gl: 'US' },
                thirdParty: { embedUrl: 'https://www.reddit.com/' }
            }
        },
        {
            videoId,
            context: {
                client: { clientName: 'WEB', clientVersion: '2.20260708.00.00', hl: 'en', gl: 'US' }
            }
        }
    ];
    for (const bodyObj of sbInnerTubePayloads) {
        try {
            const ir = await ytFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'User-Agent': CHROME_UA, 'Accept-Language': 'en-US,en;q=0.9' },
                body: JSON.stringify(bodyObj),
                timeoutMs: 6000
            });
            if (ir.ok) {
                const j = await ir.json();
                const parsedSb = parseStoryboardSpecString(j?.storyboards?.playerStoryboardSpecRenderer?.spec);
                if (parsedSb) {
                    setBoundedStoryboardCache(videoId, parsedSb);
                    return parsedSb;
                }
            }
        } catch (e) {}
    }

    // Native fallback 2: Watch page & embed page HTML
    let fetchErr = '';
    const ytCookieHdr = getYouTubeCookieHeader();
    const consentCookie = 'CONSENT=PENDING+999; SOCS=CAESEwgDEgk0ODE3Nzk3MjQaAmVuIAEaBgiA_LyaBg; PREF=hl=en';
    const combinedCookie = ytCookieHdr ? `${consentCookie}; ${ytCookieHdr}` : consentCookie;

    for (const pageUrl of [`https://www.youtube.com/watch?v=${videoId}`, `https://www.youtube.com/embed/${videoId}`]) {
        try {
            const resp = await ytFetch(pageUrl, { method: 'GET', headers: { 'User-Agent': CHROME_UA, 'Cookie': combinedCookie }, timeoutMs: 7000 });
            const html = resp?.ok ? await resp.text() : '';
            let specMatch = html.match(/"spec":\s*"([^"]+)"/);
            if (!specMatch) {
                const unescaped = html.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
                specMatch = unescaped.match(/"spec":\s*"([^"]+)"/);
            }
            if (specMatch && specMatch[1]) {
                const parsedSb = parseStoryboardSpecString(specMatch[1]);
                if (parsedSb) {
                    setBoundedStoryboardCache(videoId, parsedSb);
                    return parsedSb;
                }
            }
        } catch (e) {
            fetchErr = e.message;
        }
    }

    throw new Error(`Storyboard unavailable (ytdlp: ${ytdlpErr || 'none'}, fetch: ${fetchErr || 'no spec match'})`);
}

async function extractYouTubeTimestampFrame(videoId, targetSeconds, format = 'jpg') {
    const imgFormat = String(format || 'jpg').toLowerCase() === 'png' ? 'png' : 'jpg';
    const dedupeKey = `${videoId}:${Math.floor(targetSeconds)}:${imgFormat}`;
    const cachedFrame = ytFrameResultCache.get(dedupeKey);
    if (cachedFrame && cachedFrame.expires > Date.now()) {
        console.log(`[Frame Extract] Serving cached frame for ${dedupeKey}`);
        return cachedFrame.data;
    }
    if (inFlightFrameExtractions.has(dedupeKey)) {
        console.log(`[Frame Extract] Coalescing duplicate in-flight request for ${dedupeKey}`);
        return inFlightFrameExtractions.get(dedupeKey);
    }

    const workPromise = (async () => {
        const downloadsDir = path.join(__dirname, 'downloads');
        if (!fs.existsSync(downloadsDir)) fs.mkdirSync(downloadsDir, { recursive: true });
        const outExt = imgFormat === 'png' ? 'png' : 'jpg';
        const outMime = imgFormat === 'png' ? 'image/png' : 'image/jpeg';
        const ffmpegOutArgs = imgFormat === 'png'
            ? ['-vframes', '1', '-f', 'image2', '-c:v', 'png', 'pipe:1']
            : ['-vframes', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '2', 'pipe:1'];
        const aspectSafeScale = `scale='if(gte(iw/ih,16/9),1920,if(gte(iw/ih,1),-2,1080))':'if(gte(iw/ih,16/9),-2,if(gte(iw/ih,1),1080,1920))':flags=lanczos`;
        const outFilename = `frame_${videoId}_${targetSeconds}s.${outExt}`;

        const formatSeconds = (sec) => {
            const s = Math.max(0, Math.floor(sec || 0));
            const hrs = Math.floor(s / 3600);
            const mins = Math.floor((s % 3600) / 60);
            const secs = s % 60;
            return [
                String(hrs).padStart(2, '0'),
                String(mins).padStart(2, '0'),
                String(secs).padStart(2, '0')
            ].join(':');
        };
        const tsFormatted = formatSeconds(targetSeconds);

        await awaitWarpReady(5500);
        const ytProxyCfg = getYouTubeProxyConfig();

        const runFfmpegExtractFromStream = async (streamUrl, streamUa, sourceTag, qualityLabel, useProxy = false) => {
            const proxyArg = useProxy && ytProxyCfg.active && ytProxyCfg.httpProxy
                ? ['-http_proxy', ytProxyCfg.httpProxy]
                : [];
            const ffArgs = [
                '-y',
                ...proxyArg,
                '-user_agent', streamUa || CHROME_UA,
                '-ss', tsFormatted, '-i', streamUrl,
                '-vf', `${aspectSafeScale},unsharp=5:5:0.8:5:5:0.0`,
                ...ffmpegOutArgs
            ];
            const { stdout: frameBuf } = await execFileAsync('ffmpeg', ffArgs, { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: 25000, windowsHide: true });
            if (frameBuf && frameBuf.length > 1000) {
                console.log(`[Frame Extract Success] ${sourceTag} frame generated (${outExt.toUpperCase()}): ${frameBuf.length} bytes`);
                return {
                    filename: outFilename,
                    base64Url: `data:${outMime};base64,${frameBuf.toString('base64')}`,
                    source: sourceTag,
                    qualityLabel,
                    ext: outExt
                };
            }
            throw new Error('FFmpeg returned empty frame buffer');
        };

        let hitBotWall = false;
        let timedOutWithCookies = false;
        const diag = [];
        const cookiesPath = path.join(__dirname, 'cookies.txt');
        const cookiesFlag = getCookiesFlag('https://www.youtube.com');
        const hasCookies = Boolean(cookiesFlag && fs.existsSync(cookiesPath));

        // Stage 0: Cached stream URL (from previous InnerTube or yt-dlp lookup)
        const cachedStream = ytStreamCache.get(videoId);
        if (cachedStream && cachedStream.expires > Date.now() && cachedStream.url) {
            try {
                console.log(`[Frame Extract] Using cached stream URL for ${videoId} at ${tsFormatted}...`);
                const label = cachedStream.sourceTag === 'innertube-direct'
                    ? `Direct HD Stream (${cachedStream.viaProxy ? 'WARP · ' : ''}No Cookies · ${cachedStream.height ? `${cachedStream.height}p ` : ''}${outExt.toUpperCase()})`
                    : `Direct Video Stream (${cachedStream.viaProxy ? 'WARP · ' : ''}${outExt.toUpperCase()})`;
                return await runFfmpegExtractFromStream(cachedStream.url, cachedStream.userAgent, cachedStream.sourceTag || 'direct-stream', label, Boolean(cachedStream.viaProxy));
            } catch (cacheErr) {
                ytStreamCache.delete(videoId);
                diag.push(`cached_ffmpeg:${String(cacheErr.message || '').slice(0, 70)}`);
                console.warn(`[Frame Extract Notice]: Cached stream URL failed (${cacheErr.message}). Re-resolving...`);
            }
        }

        // Stage 1: Fast cookieless InnerTube (IOS_PRODUCER -> VISIONOS, direct 1080p/720p H.264 MP4)
        try {
            const directYt = await fetchYouTubeDirectStreamViaInnerTube(videoId, { maxHeight: 1080, needAudio: false, diag });
            if (directYt && directYt.url) {
                console.log(`[Frame Extract] InnerTube ${directYt.client} resolved ${directYt.width}x${directYt.height} MP4 (itag ${directYt.itag}, viaProxy=${directYt.viaProxy}) for ${videoId} at ${tsFormatted}...`);
                setBoundedCache(ytStreamCache, videoId, {
                    url: directYt.url,
                    userAgent: directYt.userAgent,
                    height: directYt.height,
                    viaProxy: Boolean(directYt.viaProxy),
                    sourceTag: 'innertube-direct',
                    expires: Date.now() + 5 * 60 * 1000
                }, 40);
                return await runFfmpegExtractFromStream(
                    directYt.url,
                    directYt.userAgent,
                    'innertube-direct',
                    `Direct HD Stream (${directYt.viaProxy ? 'WARP · ' : ''}No Cookies · ${directYt.height || 1080}p ${outExt.toUpperCase()})`,
                    Boolean(directYt.viaProxy)
                );
            }
        } catch (itErr) {
            ytStreamCache.delete(videoId);
            diag.push(`innertube_ffmpeg:${String(itErr.message || '').slice(0, 90)}`);
            console.warn(`[Frame Extract Notice]: InnerTube stream failed (${itErr.message}). Falling back to yt-dlp...`);
        }

        // Stage 2: yt-dlp -g with 2026.12 modern clients & video-only-friendly MP4 format selector
        try {
            let streamUrl = '';
            let streamViaProxy = false;
            console.log(`[Frame Extract] Attempting async yt-dlp stream extraction for ${videoId} at ${tsFormatted}...`);
            const ytdlpBin = fs.existsSync('/usr/local/bin/yt-dlp') ? '/usr/local/bin/yt-dlp' : 'yt-dlp';
            // Try cookieless modern clients first so user cookies aren't needlessly exposed; fall back to cookies if available
            const attempts = hasCookies
                ? [
                    { useCookies: false, clients: 'ios_producer,tv_samsung,visionos,web_embedded' },
                    { useCookies: true, clients: 'tv_downgraded,web,mweb' }
                ]
                : [{ useCookies: false, clients: 'ios_producer,tv_samsung,visionos,web_embedded' }];

            for (const att of attempts) {
                try {
                    const useYtdlpProxy = Boolean(ytProxyCfg.active && ytProxyCfg.ytdlpProxy);
                    const args = [
                        ...(att.useCookies ? ['--cookies', cookiesPath] : []),
                        ...(useYtdlpProxy ? ['--proxy', ytProxyCfg.ytdlpProxy] : []),
                        '-g', '-f', 'bestvideo[ext=mp4][vcodec^=avc][height<=1080]/bestvideo[height<=1080]/best[height<=1080]/18/best',
                        '--force-ipv4', '--no-warnings', '--js-runtimes', YTDLP_JS_RUNTIME,
                        '--extractor-args', `youtube:player_client=${att.clients}`,
                        `https://www.youtube.com/watch?v=${videoId}`
                    ];
                    const { stdout } = await execFileAsync(ytdlpBin, args, { timeout: att.useCookies ? 45000 : 18000, windowsHide: true });
                    const matched = (stdout || '').trim().match(/https?:\/\/[^\r\n]+/);
                    if (matched && matched[0]) {
                        streamUrl = matched[0];
                        streamViaProxy = useYtdlpProxy;
                        if (att.useCookies) cookiesRejectedByYouTube = false;
                        setBoundedCache(ytStreamCache, videoId, {
                            url: streamUrl,
                            userAgent: CHROME_UA,
                            viaProxy: streamViaProxy,
                            sourceTag: 'direct-stream',
                            expires: Date.now() + 5 * 60 * 1000
                        }, 40);
                        break;
                    }
                } catch (attErr) {
                    const msg = (attErr.stderr ? attErr.stderr.toString() : attErr.message) || '';
                    const firstErrLine = msg.split(/[\r\n]+/).filter(Boolean).slice(-1)[0] || msg.slice(0, 220);
                    diag.push(`ytdlp_${att.useCookies ? 'ck' : 'nock'}:${firstErrLine.slice(0, 100)}`);
                    console.warn(`[Frame Extract Attempt Failed] (${att.useCookies ? 'with-cookies' : 'cookieless'}: ${att.clients}): ${firstErrLine}`);
                    if (/not a bot|Sign in to confirm|cookies are no longer valid/i.test(msg)) {
                        hitBotWall = true;
                        if (att.useCookies) cookiesRejectedByYouTube = true;
                    } else if (att.useCookies && (attErr.killed || attErr.signal === 'SIGTERM')) {
                        timedOutWithCookies = true;
                        break;
                    }
                }
            }

            if (streamUrl && streamUrl.startsWith('http')) {
                console.log(`[Frame Extract] Extracting ${outExt.toUpperCase()} frame at ${tsFormatted}...`);
                return await runFfmpegExtractFromStream(
                    streamUrl,
                    CHROME_UA,
                    'direct-stream',
                    `Direct Video Stream (${streamViaProxy ? 'WARP · ' : ''}${outExt.toUpperCase()})`,
                    streamViaProxy
                );
            }
        } catch (streamErr) {
            ytStreamCache.delete(videoId);
            diag.push(`ytdlp_ffmpeg:${String(streamErr.message || '').slice(0, 80)}`);
            console.warn(`[Frame Extract Notice]: Direct stream extraction failed (${streamErr.message}). Trying storyboard fallback...`);
        }

        let sb;
        try {
            sb = await getYouTubeStoryboard(videoId, { skipYtdlp: hitBotWall || timedOutWithCookies });
        } catch (sbErr) {
            sbErr.diag = diag;
            throw sbErr;
        }

        let sheetUrl = '';
        let cropX = 0;
        let cropY = 0;
        let cellW = 320;
        let cellH = 180;

        if (sb.type === 'fragments') {
            cellW = sb.width || 320;
            cellH = sb.height || 180;
            let accumulated = 0;
            let targetFrag = sb.fragments[0];

            for (let i = 0; i < sb.fragments.length; i++) {
                const f = sb.fragments[i];
                if (accumulated + f.duration >= targetSeconds || i === sb.fragments.length - 1) {
                    targetFrag = f;
                    break;
                }
                accumulated += f.duration;
            }

            const timeInFrag = Math.max(0, targetSeconds - accumulated);
            const framesPerSheet = sb.rows * sb.columns;
            const frameDuration = targetFrag.duration / framesPerSheet;
            const frameIndexInSheet = Math.min(Math.floor(timeInFrag / (frameDuration || 1)), framesPerSheet - 1);
            const col = frameIndexInSheet % sb.columns;
            const row = Math.floor(frameIndexInSheet / sb.columns);

            cropX = col * cellW;
            cropY = row * cellH;
            sheetUrl = targetFrag.url;
        } else {
            cellW = sb.width || 320;
            cellH = sb.height || 180;
            const frameDurationSec = sb.interval > 0 ? (sb.interval / 1000) : 1.0;
            const frameIndex = Math.min(Math.floor(targetSeconds / frameDurationSec), Math.max(0, sb.count - 1));
            const framesPerSheet = sb.cols * sb.rows;
            const sheetIndex = Math.floor(frameIndex / framesPerSheet);
            const frameInSheet = frameIndex % framesPerSheet;
            const col = frameInSheet % sb.cols;
            const row = Math.floor(frameInSheet / sb.cols);

            cropX = col * cellW;
            cropY = row * cellH;

            const sheetName = (sb.template || 'default').replace('$M', sheetIndex);
            sheetUrl = sb.baseUrl.replace('$L', sb.levelIndex).replace('$N', sheetName);
            if (sheetUrl.includes('$M')) sheetUrl = sheetUrl.replace('$M', sheetIndex);
            if (sb.sigh) sheetUrl += (sheetUrl.includes('?') ? '&' : '?') + `sigh=${sb.sigh}`;
        }

        const tempSheet = path.join(downloadsDir, `temp_sb_${videoId}_${Date.now()}.tmp`);
        try {
            const sheetData = await new Promise((resolve, reject) => {
                const req = https.get(sheetUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
                    }
                }, res => {
                    if (res.statusCode !== 200) {
                        return reject(new Error(`Storyboard CDN returned HTTP ${res.statusCode}`));
                    }
                    const chunks = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => {
                        const buf = Buffer.concat(chunks);
                        if (buf.length < 500) {
                            return reject(new Error('Storyboard sheet download too small'));
                        }
                        const isWebp = buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
                        const isJpeg = buf.length > 2 && buf[0] === 0xFF && buf[1] === 0xD8;
                        if (!isWebp && !isJpeg) {
                            return reject(new Error(`Storyboard file is not a valid image format (received ${buf.slice(0, 16).toString()})`));
                        }
                        resolve({ buf, isWebp });
                    });
                });
                req.on('error', reject);
                req.setTimeout(10000, () => { req.destroy(); reject(new Error('Storyboard download timeout')); });
            });

            const sheetFile = `${tempSheet}${sheetData.isWebp ? '.webp' : '.jpg'}`;
            fs.writeFileSync(sheetFile, sheetData.buf);

            const ffArgs = ['-y', '-i', sheetFile, '-vf', `crop=${cellW}:${cellH}:${cropX}:${cropY},${aspectSafeScale}`, ...ffmpegOutArgs];
            const { stdout: frameBuf } = await execFileAsync('ffmpeg', ffArgs, { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: 10000, windowsHide: true });

            if (!frameBuf || frameBuf.length < 500) {
                throw new Error('FFmpeg generated invalid or empty image buffer');
            }

            return {
                filename: outFilename,
                base64Url: `data:${outMime};base64,${frameBuf.toString('base64')}`,
                source: 'storyboard',
                qualityLabel: `Storyboard Frame (${cellW}x${cellH} -> Full HD ${outExt.toUpperCase()})`,
                ext: outExt
            };
        } finally {
            try {
                const files = fs.readdirSync(downloadsDir);
                for (const f of files) {
                    if (f.startsWith(`temp_sb_${videoId}_`)) {
                        try { fs.unlinkSync(path.join(downloadsDir, f)); } catch (e) {}
                    }
                }
            } catch (e) {}
        }
    })();

    inFlightFrameExtractions.set(dedupeKey, workPromise);
    try {
        const result = await workPromise;
        if (result && result.base64Url) {
            setBoundedCache(ytFrameResultCache, dedupeKey, { data: result, expires: Date.now() + 2 * 60 * 1000 }, 8);
        }
        return result;
    } finally {
        inFlightFrameExtractions.delete(dedupeKey);
    }
}

const server = http.createServer((req, res) => {
    setDefaultSecurityHeaders(res);
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let pathname = parsedUrl.pathname;

    // Rate-limit public API endpoints (trusted callers with ULT_API_SECRET or localhost get higher ceilings)
    if (pathname.startsWith('/api/') && pathname !== '/api/health' && pathname !== '/api/download-file') {
        const isTrusted = hasValidApiSecret(req) || isLocalClient(req);
        const clientIp = getClientIp(req);
        let rule = { key: 'api_default', max: isTrusted ? 180 : 40, windowMs: 60000 };
        if (pathname === '/api/execute') {
            rule = { key: 'api_exec', max: isTrusted ? 60 : 10, windowMs: 60000 };
        } else if (pathname === '/api/fetch-transcript') {
            rule = { key: 'api_transcript', max: isTrusted ? 30 : 6, windowMs: 60000 };
        } else if (pathname === '/api/emote-sample-frames' || pathname === '/api/export-animated-emote') {
            rule = { key: 'api_emote', max: isTrusted ? 30 : 8, windowMs: 60000 };
        } else if (pathname === '/api/clip-preview' || pathname === '/api/channel-videos' || pathname === '/api/twitch-chat-heatmap') {
            rule = { key: 'api_browse', max: isTrusted ? 240 : 60, windowMs: 60000 };
        } else if (pathname === '/api/unsloth/progress' || pathname === '/api/unsloth/status') {
            rule = { key: 'api_unsloth_poll', max: isTrusted ? 360 : 90, windowMs: 60000 };
        } else if (pathname === '/api/unsloth/generate' || pathname === '/api/cloudflare-ai/generate') {
            rule = { key: 'api_unsloth_gen', max: isTrusted ? 40 : 12, windowMs: 60000 };
        } else if (pathname === '/api/upload-cookies') {
            rule = { key: 'api_cookies', max: 10, windowMs: 60000 };
        }
        const rl = checkRateLimit(`${rule.key}:${clientIp}`, rule);
        if (!rl.allowed) {
            res.writeHead(429, {
                'Content-Type': 'application/json',
                'Retry-After': String(rl.retryAfterSec)
            });
            return res.end(JSON.stringify({ success: false, error: 'Too many requests. Please wait a moment and try again.' }));
        }
    }

    // SEO Robots.txt for Google Indexing
    if (pathname === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end("User-agent: *\nAllow: /\nSitemap: https://ultdownloader.onrender.com/sitemap.xml");
    }

    // Dynamic SEO XML Sitemap
    if (pathname === '/sitemap.xml') {
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://ultdownloader.onrender.com/</loc>
    <lastmod>${new Date().toISOString().split('T')[0]}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`);
    }

    // API Health Check
    if (pathname === '/api/health') {
        detectGpuEncoderOnce().then((gpu) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: 'ok',
                server: 'ULTDownloader Backend',
                uptime: process.uptime(),
                isCloud: IS_CLOUD,
                unslothConfigured: Boolean(String(process.env.UNSLOTH_URL || '').trim()),
                cloudflareConfigured: Boolean(String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim() && String(process.env.CLOUDFLARE_API_TOKEN || '').trim()),
                groqConfigured: Boolean(process.env.GROQ_API_KEY),
                warp: {
                    enabled: warpState.enabled,
                    active: warpState.active,
                    mode: warpState.mode,
                    colo: warpState.colo || '',
                    exitIp: warpState.exitIp ? warpState.exitIp.replace(/(\.\d+|:[0-9a-fA-F]+)$/, '.x') : '',
                    lastError: warpState.active ? '' : warpState.lastError
                },
                gpuEncoder: {
                    available: gpu.available,
                    codec: gpu.codec,
                    label: gpu.label,
                    shortLabel: gpu.shortLabel
                }
            }));
        }).catch(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: 'ok',
                server: 'ULTDownloader Backend',
                uptime: process.uptime(),
                isCloud: IS_CLOUD,
                unslothConfigured: Boolean(String(process.env.UNSLOTH_URL || '').trim()),
                cloudflareConfigured: Boolean(String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim() && String(process.env.CLOUDFLARE_API_TOKEN || '').trim()),
                groqConfigured: Boolean(process.env.GROQ_API_KEY),
                warp: { enabled: warpState.enabled, active: warpState.active, mode: warpState.mode },
                gpuEncoder: { available: false, codec: 'libx264', label: 'CPU (libx264)', shortLabel: 'CPU x264' }
            }));
        });
        return;
    }

    // API Twitch VOD Chat-Spike Heatmap (Zero-Auth Batched GQL)
    if (pathname === '/api/twitch-chat-heatmap' && req.method === 'GET') {
        const vodId = (parsedUrl.searchParams.get('vodId') || '').trim();
        if (!/^\d{6,16}$/.test(vodId)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: 'Valid numeric Twitch vodId is required' }));
        }
        fetchTwitchChatHeatmap(vodId).then(data => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data));
        }).catch(err => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message || 'Could not load Twitch chat heatmap' }));
        });
        return;
    }

    // API VOD Emote Fetcher — Smart FFmpeg Frame Sampler (Streams JPEGs over NDJSON for Browser MediaPipe WebGL)
    if (pathname === '/api/emote-sample-frames' && req.method === 'POST') {
        if (activeExecJobs >= MAX_CONCURRENT_EXEC_JOBS) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
            return res.end(JSON.stringify({ success: false, error: 'Server busy processing other media tasks. Try again shortly.' }));
        }
        readJsonBody(req).then(async ({ url, start, end, maxFrames = 48, camRegion = 'full', priorityTimestamps = [] }) => {
            if (!url || !isSafePublicHttpUrl(String(url))) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'Valid public http(s) video URL required' }));
            }
            const isCloud = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME);
            const safeMax = Math.max(12, Math.min(isCloud ? 60 : 100, parseInt(maxFrames, 10) || 48));
            const startSec = Math.max(0, Math.floor(parseTimestampToSeconds(start || '00:00:00')));
            const rawEndSec = Math.floor(parseTimestampToSeconds(end || '00:01:00'));
            const endSec = rawEndSec > startSec ? rawEndSec : (startSec + 60);
            const spanSec = Math.max(2, endSec - startSec);
            const cropFilter = getCamRegionCropFilter(camRegion);

            activeExecJobs += 1;
            let slotReleased = false;
            const releaseSlot = () => {
                if (!slotReleased) {
                    slotReleased = true;
                    activeExecJobs = Math.max(0, activeExecJobs - 1);
                }
            };

            res.writeHead(200, {
                'Content-Type': 'application/x-ndjson; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no'
            });

            let aborted = false;
            const activeChildren = new Set();
            const killAllChildren = () => {
                for (const ch of activeChildren) {
                    if (ch && !ch.killed) {
                        if (process.platform === 'win32' && Number.isInteger(ch.pid) && ch.pid > 0) {
                            try { execFile('taskkill', ['/pid', String(ch.pid), '/t', '/f'], { windowsHide: true }, () => {}); } catch (e) {}
                        }
                        try { ch.kill('SIGTERM'); } catch (e) {}
                    }
                }
                activeChildren.clear();
            };

            res.on('close', () => {
                if (!res.writableFinished) {
                    aborted = true;
                    killAllChildren();
                    releaseSlot();
                }
            });

            const sendEvent = (obj) => {
                if (!aborted && !res.writableEnded) {
                    res.write(JSON.stringify(obj) + '\n');
                }
            };

            try {
                sendEvent({ type: 'status', message: 'Resolving direct VOD video stream...', percent: 4 });
                const streamUrl = await resolveFastPreviewStreamUrl(url);
                if (aborted) return;

                const isYtEmote = urlHostMatches(String(url), ['youtube.com', 'youtu.be']);
                const emoteYtProxy = isYtEmote ? getYouTubeProxyConfig() : { active: false, httpProxy: '' };
                const emoteFfProxyArgs = emoteYtProxy.active && emoteYtProxy.httpProxy ? ['-http_proxy', emoteYtProxy.httpProxy] : [];
                const emoteUa = isYtEmote ? (ytStreamCache.get(extractYouTubeVideoId(url))?.userAgent || CHROME_UA) : CHROME_UA;

                const vfParts = [];
                if (cropFilter) vfParts.push(cropFilter);
                vfParts.push("scale='min(640,iw)':-2");

                const hasPriority = Array.isArray(priorityTimestamps) && priorityTimestamps.length >= 3;
                const useSinglePass = spanSec <= 300 && !hasPriority;

                if (useSinglePass) {
                    const targetFps = Math.min(2.0, Math.max(0.15, safeMax / spanSec));
                    const expectedTotal = Math.max(1, Math.min(safeMax, Math.ceil(spanSec * targetFps)));
                    const singleVf = [...(cropFilter ? [cropFilter] : []), `fps=${targetFps.toFixed(4)}`, "scale='min(640,iw)':-2"].join(',');
                    sendEvent({
                        type: 'status',
                        message: `Sampling ~${expectedTotal} frames (${formatSecHHMMSS(startSec)} → ${formatSecHHMMSS(endSec)}) for facial expression analysis...`,
                        percent: 10,
                        total: expectedTotal
                    });

                    await new Promise((resolve, reject) => {
                        const ffArgs = [
                            '-y', '-loglevel', 'error',
                            ...emoteFfProxyArgs,
                            '-user_agent', emoteUa,
                            '-ss', formatSecHHMMSS(startSec),
                            '-t', String(spanSec),
                            '-i', streamUrl,
                            '-vf', singleVf,
                            '-frames:v', String(safeMax),
                            '-q:v', '4',
                            '-f', 'image2pipe',
                            '-vcodec', 'mjpeg',
                            'pipe:1'
                        ];
                        const ff = spawn('ffmpeg', ffArgs, { shell: false, windowsHide: true });
                        activeChildren.add(ff);
                        const timer = setTimeout(() => { killAllChildren(); reject(new Error('Frame sampling timed out')); }, 120000);

                        let carry = Buffer.alloc(0);
                        let emitted = 0;

                        ff.stdout.on('data', chunk => {
                            if (aborted) return;
                            carry = Buffer.concat([carry, chunk]);
                            // Parse complete JPEG frames delimited by SOI (FFD8) .. EOI (FFD9)
                            while (carry.length > 4) {
                                const soi = carry.indexOf(Buffer.from([0xFF, 0xD8]));
                                if (soi === -1) { carry = Buffer.alloc(0); break; }
                                if (soi > 0) carry = carry.subarray(soi);
                                const eoi = carry.indexOf(Buffer.from([0xFF, 0xD9]), 2);
                                if (eoi === -1) break;
                                const frameBuf = carry.subarray(0, eoi + 2);
                                carry = carry.subarray(eoi + 2);
                                if (frameBuf.length > 800 && emitted < safeMax) {
                                    const tsSec = Math.min(endSec, startSec + emitted / targetFps);
                                    emitted += 1;
                                    sendEvent({
                                        type: 'frame',
                                        index: emitted,
                                        total: expectedTotal,
                                        timestampSec: parseFloat(tsSec.toFixed(2)),
                                        timeStr: formatSecHHMMSS(tsSec),
                                        dataUrl: `data:image/jpeg;base64,${frameBuf.toString('base64')}`
                                    });
                                }
                            }
                        });

                        let errText = '';
                        ff.stderr.on('data', d => { errText += d.toString().slice(0, 400); });
                        ff.on('close', code => {
                            clearTimeout(timer);
                            activeChildren.delete(ff);
                            if (emitted === 0 && code !== 0 && !aborted) {
                                return reject(new Error(errText.trim() || `FFmpeg frame sampler exited with code ${code}`));
                            }
                            resolve(emitted);
                        });
                        ff.on('error', err => {
                            clearTimeout(timer);
                            activeChildren.delete(ff);
                            reject(err);
                        });
                    });
                } else {
                    // Sparse / Multi-hour VOD or Chat-Peak Guided Fast-Seek Sampling
                    const sampleCount = Math.min(safeMax, isCloud ? 36 : 48);
                    const targetSet = new Set();
                    if (hasPriority) {
                        for (const p of priorityTimestamps) {
                            const ps = Math.floor(Number(p));
                            if (Number.isFinite(ps) && ps >= startSec && ps <= endSec) {
                                // Grab a tight mini-burst around each chat-hype peak (-2s, 0s, +2s, +5s)
                                for (const delta of [-2, 0, 2, 5]) {
                                    const t = Math.max(startSec, Math.min(endSec, ps + delta));
                                    if (targetSet.size < sampleCount) targetSet.add(t);
                                }
                            }
                        }
                    }
                    const step = spanSec / Math.max(1, sampleCount);
                    for (let i = 0; i < sampleCount && targetSet.size < sampleCount; i++) {
                        targetSet.add(Math.floor(startSec + i * step));
                    }
                    const timestamps = [...targetSet].sort((a, b) => a - b);
                    sendEvent({
                        type: 'status',
                        message: `Fast-seeking ${timestamps.length} VOD moments (${formatSecHHMMSS(startSec)} → ${formatSecHHMMSS(endSec)})...`,
                        percent: 10,
                        total: timestamps.length
                    });

                    const concurrency = isCloud ? 2 : 4;
                    let nextIdx = 0;
                    let completed = 0;
                    const vfStr = vfParts.join(',');

                    const runWorker = async () => {
                        while (!aborted) {
                            const cur = nextIdx++;
                            if (cur >= timestamps.length) break;
                            const ts = timestamps[cur];
                            try {
                                const frameBuf = await new Promise((resolve, reject) => {
                                    const ffArgs = [
                                        '-y', '-loglevel', 'error',
                                        ...emoteFfProxyArgs,
                                        '-user_agent', emoteUa,
                                        '-ss', formatSecHHMMSS(ts),
                                        '-i', streamUrl,
                                        '-vf', vfStr,
                                        '-vframes', '1',
                                        '-q:v', '4',
                                        '-f', 'image2',
                                        '-vcodec', 'mjpeg',
                                        'pipe:1'
                                    ];
                                    const ff = spawn('ffmpeg', ffArgs, { shell: false, windowsHide: true });
                                    activeChildren.add(ff);
                                    const chunks = [];
                                    const timer = setTimeout(() => { try { ff.kill('SIGTERM'); } catch (e) {} reject(new Error('timeout')); }, 15000);
                                    ff.stdout.on('data', c => chunks.push(c));
                                    ff.on('close', () => {
                                        clearTimeout(timer);
                                        activeChildren.delete(ff);
                                        resolve(Buffer.concat(chunks));
                                    });
                                    ff.on('error', err => {
                                        clearTimeout(timer);
                                        activeChildren.delete(ff);
                                        reject(err);
                                    });
                                });
                                completed += 1;
                                if (!aborted && frameBuf && frameBuf.length > 800) {
                                    sendEvent({
                                        type: 'frame',
                                        index: completed,
                                        total: timestamps.length,
                                        timestampSec: ts,
                                        timeStr: formatSecHHMMSS(ts),
                                        dataUrl: `data:image/jpeg;base64,${frameBuf.toString('base64')}`
                                    });
                                }
                            } catch (e) {
                                completed += 1;
                            }
                        }
                    };
                    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
                }

                sendEvent({ type: 'done', success: true });
            } catch (err) {
                sendEvent({ type: 'error', error: err.message || 'Frame sampling failed' });
            } finally {
                killAllChildren();
                releaseSlot();
                if (!res.writableEnded) res.end();
            }
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Animated Twitch / 7TV Emote Exporter (1.5s Square GIF or Animated WebP around Peak Expression)
    if (pathname === '/api/export-animated-emote' && req.method === 'POST') {
        if (activeExecJobs >= MAX_CONCURRENT_EXEC_JOBS) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
            return res.end(JSON.stringify({ success: false, error: 'Server busy. Try again in a moment.' }));
        }
        readJsonBody(req).then(async ({ url, timestampSec = 0, durationSec = 1.5, format = 'gif', camRegion = 'full', crop = null, size = 112 }) => {
            if (!url || !isSafePublicHttpUrl(String(url))) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'Valid public http(s) URL required' }));
            }
            const outFmt = String(format).toLowerCase() === 'webp' ? 'webp' : 'gif';
            const dur = Math.max(0.6, Math.min(3.0, Number(durationSec) || 1.5));
            const centerSec = Math.max(0, Number(timestampSec) || 0);
            const startSec = Math.max(0, centerSec - dur / 2);
            const targetSize = Math.max(56, Math.min(256, parseInt(size, 10) || (outFmt === 'webp' ? 256 : 112)));

            activeExecJobs += 1;
            try {
                const streamUrl = await resolveFastPreviewStreamUrl(url);
                const isYtAnim = urlHostMatches(String(url), ['youtube.com', 'youtu.be']);
                const animYtProxy = isYtAnim ? getYouTubeProxyConfig() : { active: false, httpProxy: '' };
                const animFfProxyArgs = animYtProxy.active && animYtProxy.httpProxy ? ['-http_proxy', animYtProxy.httpProxy] : [];
                const animUa = isYtAnim ? (ytStreamCache.get(extractYouTubeVideoId(url))?.userAgent || CHROME_UA) : CHROME_UA;
                const filters = [];
                const camCrop = getCamRegionCropFilter(camRegion);
                if (camCrop) filters.push(camCrop);

                if (crop && Number.isFinite(crop.w) && Number.isFinite(crop.h) && crop.w > 0.05 && crop.h > 0.05) {
                    const cx = Math.max(0, Math.min(0.95, Number(crop.x) || 0)).toFixed(4);
                    const cy = Math.max(0, Math.min(0.95, Number(crop.y) || 0)).toFixed(4);
                    const cw = Math.max(0.05, Math.min(1 - Number(cx), Number(crop.w))).toFixed(4);
                    const ch = Math.max(0.05, Math.min(1 - Number(cy), Number(crop.h))).toFixed(4);
                    filters.push(`crop=iw*${cw}:ih*${ch}:iw*${cx}:ih*${cy}`);
                } else {
                    filters.push("crop='min(iw,ih)':'min(iw,ih)'");
                }

                let ffArgs;
                if (outFmt === 'webp') {
                    filters.push(`fps=16,scale=${targetSize}:${targetSize}:flags=lanczos`);
                    ffArgs = [
                        '-y', '-loglevel', 'error',
                        ...animFfProxyArgs,
                        '-user_agent', animUa,
                        '-ss', startSec.toFixed(2),
                        '-t', dur.toFixed(2),
                        '-i', streamUrl,
                        '-vf', filters.join(','),
                        '-c:v', 'libwebp', '-lossless', '0', '-q:v', '72', '-loop', '0', '-an',
                        '-f', 'webp', 'pipe:1'
                    ];
                } else {
                    const baseChain = `${filters.join(',')},fps=14,scale=${targetSize}:${targetSize}:flags=lanczos`;
                    const gifComplex = `${baseChain},split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;
                    ffArgs = [
                        '-y', '-loglevel', 'error',
                        ...animFfProxyArgs,
                        '-user_agent', animUa,
                        '-ss', startSec.toFixed(2),
                        '-t', dur.toFixed(2),
                        '-i', streamUrl,
                        '-vf', gifComplex,
                        '-loop', '0', '-an',
                        '-f', 'gif', 'pipe:1'
                    ];
                }

                const { stdout: animBuf } = await execFileAsync('ffmpeg', ffArgs, {
                    encoding: 'buffer',
                    maxBuffer: 15 * 1024 * 1024,
                    timeout: 45000,
                    windowsHide: true
                });

                if (!animBuf || animBuf.length < 500) {
                    throw new Error('FFmpeg produced an empty animated emote');
                }
                const mime = outFmt === 'webp' ? 'image/webp' : 'image/gif';
                const tsTag = formatSecHHMMSS(centerSec).replace(/:/g, '-');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: true,
                    format: outFmt,
                    byteLength: animBuf.length,
                    filename: `twitch_emote_${tsTag}_${targetSize}px.${outFmt}`,
                    dataUrl: `data:${mime};base64,${animBuf.toString('base64')}`
                }));
            } catch (err) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message || 'Animated emote export failed' }));
            } finally {
                activeExecJobs = Math.max(0, activeExecJobs - 1);
            }
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Channel Video Browser: list a streamer's VODs / highlights / clips on Twitch or Kick
    if (pathname === '/api/channel-videos' && req.method === 'GET') {
        const platform = (parsedUrl.searchParams.get('platform') || '').toLowerCase();
        const username = (parsedUrl.searchParams.get('username') || '').trim().replace(/^@/, '');
        const type = (parsedUrl.searchParams.get('type') || 'vods').toLowerCase();
        const range = (parsedUrl.searchParams.get('range') || 'all').toLowerCase();
        const page = parseInt(parsedUrl.searchParams.get('page') || '1', 10) || 1;
        const cursor = parsedUrl.searchParams.get('cursor') || null;

        const sendJson = (code, obj) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(obj));
        };

        if (!['twitch', 'kick'].includes(platform)) return sendJson(400, { success: false, error: 'platform must be twitch or kick' });
        if (!['vods', 'highlights', 'clips'].includes(type)) return sendJson(400, { success: false, error: 'type must be vods, highlights or clips' });
        if (!/^[A-Za-z0-9_-]{2,30}$/.test(username)) return sendJson(400, { success: false, error: 'Invalid username' });

        const cacheKey = `${platform}:${username.toLowerCase()}:${type}:${range}:${page}:${cursor || ''}`;
        const cached = channelVideosCache.get(cacheKey);
        if (cached && cached.expires > Date.now()) return sendJson(200, cached.data);

        console.log(`[Server Channel Browser]: ${platform} / ${username} / ${type} / range=${range} / page=${page}`);
        const loader = platform === 'kick'
            ? fetchKickChannelVideos(username, type, range, cursor)
            : fetchTwitchChannelVideos(username, type, range, page);

        loader.then(result => {
            const data = {
                success: true,
                platform,
                username,
                type,
                range,
                videos: result.videos || [],
                hasMore: !!result.hasMore,
                page: result.page || page,
                nextCursor: result.nextCursor || null
            };
            if (data.videos && data.videos.length > 0) {
                setBoundedCache(channelVideosCache, cacheKey, { expires: Date.now() + CHANNEL_CACHE_MS, data }, 40);
            }
            sendJson(200, data);
        }).catch(err => {
            console.error(`[Server Channel Browser Error]: ${err.message}`);
            sendJson(200, { success: false, platform, username, type, range, error: err.message });
        });
        return;
    }

    // API Direct Clip / VOD Preview (HTML5 MP4 / HLS Stream URL for Twitch Clips & Kick VODs/Clips)
    if (pathname === '/api/clip-preview' && req.method === 'GET') {
        const slug = (parsedUrl.searchParams.get('slug') || '').trim();
        const vodId = (parsedUrl.searchParams.get('vodId') || '').trim();
        const platform = (parsedUrl.searchParams.get('platform') || 'twitch').toLowerCase();

        if (!slug && !vodId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: 'Slug or vodId parameter is required' }));
        }

        if (platform === 'twitch') {
            const quality = (parsedUrl.searchParams.get('quality') || 'preview').toLowerCase();
            fetchTwitchClipPreviewUrl(slug, quality).then(previewUrl => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, platform, slug, quality, previewUrl }));
            }).catch(err => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message }));
            });
            return;
        }

        if (platform === 'kick') {
            const rawUrl = (parsedUrl.searchParams.get('url') || '').trim();
            const channelParam = (parsedUrl.searchParams.get('channel') || '').trim();
            (async () => {
                try {
                    const cacheKey = `kick:${vodId || slug}`;
                    const cached = clipPreviewCache.get(cacheKey);
                    if (cached && cached.expires > Date.now() && cached.payload) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        return res.end(JSON.stringify(cached.payload));
                    }

                    if (vodId) {
                        // 1. Try Kick legacy v1 JSON API
                        try {
                            const data = await fetchKickJson(`https://kick.com/api/v1/video/${encodeURIComponent(vodId)}`);
                            const previewUrl = data?.source || data?.livestream?.source || '';
                            if (previewUrl) {
                                const rawDur = Number(data?.duration || data?.livestream?.duration || 0);
                                const durationSec = rawDur > 100000 ? Math.round(rawDur / 1000) : Math.round(rawDur);
                                const payload = {
                                    success: true,
                                    platform,
                                    vodId,
                                    previewUrl,
                                    title: data?.livestream?.session_title || data?.session_title || '',
                                    duration: durationSec > 0 ? durationSec : 0
                                };
                                setBoundedCache(clipPreviewCache, cacheKey, { payload, expires: Date.now() + 10 * 60 * 1000 }, 80);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                return res.end(JSON.stringify(payload));
                            }
                        } catch (e) {}

                        // 2. Fallback to Kick VOD webpage og:video (.m3u8) for newer UUIDv7 VODs
                        const candidatePages = [];
                        if (rawUrl && /^https?:\/\/(?:www\.)?kick\.com\//i.test(rawUrl)) candidatePages.push(rawUrl);
                        if (channelParam) candidatePages.push(`https://kick.com/${encodeURIComponent(channelParam)}/videos/${encodeURIComponent(vodId)}`);
                        candidatePages.push(`https://kick.com/video/${encodeURIComponent(vodId)}`);
                        for (const pageUrl of [...new Set(candidatePages)]) {
                            try {
                                const meta = await fetchKickPageMeta(pageUrl);
                                if (meta && meta.previewUrl) {
                                    const payload = { success: true, platform, vodId, previewUrl: meta.previewUrl, title: meta.title || '', thumbnail: meta.thumbnail || '' };
                                    setBoundedCache(clipPreviewCache, cacheKey, { payload, expires: Date.now() + 10 * 60 * 1000 }, 80);
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    return res.end(JSON.stringify(payload));
                                }
                            } catch (e) {}
                        }
                    }
                    if (slug) {
                        const data = await fetchKickJson(`https://kick.com/api/v2/clips/${encodeURIComponent(slug)}`);
                        const clipObj = data?.clip || data;
                        const previewUrl = clipObj?.clip_url || clipObj?.video_url || '';
                        if (previewUrl) {
                            const payload = {
                                success: true,
                                platform,
                                slug,
                                previewUrl,
                                title: clipObj?.title || '',
                                duration: Number(clipObj?.duration) || 0
                            };
                            setBoundedCache(clipPreviewCache, cacheKey, { payload, expires: Date.now() + 10 * 60 * 1000 }, 80);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            return res.end(JSON.stringify(payload));
                        }
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Kick stream source not found' }));
                } catch (err) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: err.message }));
                }
            })();
            return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Platform not supported for direct preview' }));
        return;
    }

    // API Command Execution Endpoint (Safe Allowlisted Spawn + Chunked Real-Time Progress Stream)
    if (pathname === '/api/execute' && req.method === 'POST') {
        if (activeExecJobs >= MAX_CONCURRENT_EXEC_JOBS) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
            return res.end(JSON.stringify({ error: 'Server is currently busy processing other downloads. Try again in a few seconds.' }));
        }

        readJsonBody(req).then(async ({ command, tabId, cropMode, useGpu = true }) => {
            if (!command) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Command required' }));
            }

            await detectGpuEncoderOnce();
            const isLocal = isLocalClient(req);
            const gpuEnabledForJob = Boolean(useGpu !== false && detectedGpuEncoder.available && isLocal);
            const isolatedTabs = new Set(['tab-quick-download', 'tab-section-clipper', 'tab-multi-section', 'tab-silence-cutter', 'tab-file-converter']);
            const isolateJob = isolatedTabs.has(tabId) || (!tabId && !String(command).includes('robocopy') && !String(command).includes('/shorts'));
            const jobId = isolateJob ? `${Date.now()}_${crypto.randomBytes(4).toString('hex')}` : null;
            const jobDir = isolateJob ? path.join(DOWNLOADS_DIR, `.job_${jobId}`) : null;

            if (/youtu\.?be/i.test(String(command || ''))) {
                await awaitWarpReady(5000);
            }

            let parsedPlan;
            try {
                parsedPlan = parseAndValidateExecuteCommand(command, {
                    jobDir,
                    isolateJob,
                    isLocal,
                    includeCookies: true
                });
            } catch (valErr) {
                console.warn(`[Security] Rejected /api/execute command: ${valErr.message}`);
                res.writeHead(valErr.statusCode || 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: valErr.message || 'Disallowed command' }));
            }

            if (jobDir && !fs.existsSync(jobDir)) {
                fs.mkdirSync(jobDir, { recursive: true });
            }
            for (const dirPath of parsedPlan.dirsToCreate) {
                if (!fs.existsSync(dirPath)) {
                    fs.mkdirSync(dirPath, { recursive: true });
                }
            }

            const sanitizeTemplateTitle = (raw) => String(raw || '').replace(/[\\/:*?"<>|$]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 90);
            const rewriteKickStepWithDirectUrl = (st, directUrl, fallbackTitle = '') => {
                const nextArgs = [...st.args];
                nextArgs[nextArgs.length - 1] = directUrl;
                // Avoid yt-dlp naming an .m3u8 download "master.mp4" if user left Title blank
                if (fallbackTitle) {
                    const safeTitle = sanitizeTemplateTitle(fallbackTitle);
                    if (safeTitle) {
                        for (let i = 0; i < nextArgs.length - 1; i++) {
                            if ((nextArgs[i] === '-o' || nextArgs[i] === '--output') && nextArgs[i + 1].includes('%(title)s')) {
                                nextArgs[i + 1] = nextArgs[i + 1].replace(/%\(title\)s/g, safeTitle);
                            }
                        }
                    }
                }
                return { ...st, args: nextArgs, url: directUrl, originalUrl: st.originalUrl || st.url, usedKickDirectCache: true };
            };

            // Pre-resolve Kick VODs from clipPreviewCache immediately so downloads skip yt-dlp's slow 404 retry cycle
            let preResolvedKickFromCache = false;
            parsedPlan.steps = parsedPlan.steps.map(st => {
                if (st.bin === 'yt-dlp' && st.isKick && st.url) {
                    const vodMatch = st.url.match(/kick\.com\/[^\/\s"']+\/videos?\/([A-Za-z0-9_-]+)|kick\.com\/videos?\/([A-Za-z0-9_-]+)/i);
                    const vodId = vodMatch ? (vodMatch[1] || vodMatch[2]) : '';
                    if (vodId) {
                        const cached = clipPreviewCache.get(`kick:${vodId}`);
                        if (cached && cached.expires > Date.now() && cached.payload?.previewUrl && isSafePublicHttpUrl(cached.payload.previewUrl)) {
                            preResolvedKickFromCache = true;
                            return rewriteKickStepWithDirectUrl(st, cached.payload.previewUrl, cached.payload.title || `Kick_VOD_${vodId.slice(0, 8)}`);
                        }
                    }
                }
                return st;
            });

            // Apply local GPU hardware acceleration (NVENC/AMF/QSV) to Exact Cuts & MP4 H.264 re-encodes, preserving CPU fallback args
            let gpuAppliedToSteps = false;
            if (gpuEnabledForJob) {
                parsedPlan.steps = parsedPlan.steps.map(st => {
                    // 1. yt-dlp Exact Frame Cut (--force-keyframes-at-cuts) on video streams
                    if (st.bin === 'yt-dlp' && st.args.includes('--force-keyframes-at-cuts') && !st.args.includes('-x')) {
                        const cpuFallbackArgs = [...st.args];
                        const gpuOutArg = `ffmpeg_o:${detectedGpuEncoder.ffmpegVideoArgs.join(' ')} -pix_fmt yuv420p`;
                        const sepIdx = st.args.indexOf('--');
                        const nextArgs = sepIdx !== -1
                            ? [...st.args.slice(0, sepIdx), '--downloader-args', gpuOutArg, ...st.args.slice(sepIdx)]
                            : [...st.args, '--downloader-args', gpuOutArg];
                        gpuAppliedToSteps = true;
                        return { ...st, args: nextArgs, usedGpu: true, cpuFallbackArgs };
                    }
                    // 2. Local MP4 Converter (ffmpeg -c:v libx264)
                    if (st.bin === 'ffmpeg') {
                        const cvIdx = st.args.indexOf('-c:v');
                        if (cvIdx !== -1 && st.args[cvIdx + 1] === 'libx264') {
                            const cpuFallbackArgs = [...st.args];
                            const nextArgs = [];
                            for (let i = 0; i < st.args.length; i++) {
                                if (st.args[i] === '-c:v' && st.args[i + 1] === 'libx264') {
                                    nextArgs.push(...detectedGpuEncoder.ffmpegVideoArgs, '-pix_fmt', 'yuv420p');
                                    i += 1;
                                } else if ((st.args[i] === '-preset' || st.args[i] === '-crf') && st.args[i + 1] !== undefined) {
                                    i += 1; // Replaced by hardware encoder rate-control args
                                } else {
                                    nextArgs.push(st.args[i]);
                                }
                            }
                            gpuAppliedToSteps = true;
                            return { ...st, args: nextArgs, usedGpu: true, cpuFallbackArgs };
                        }
                    }
                    return st;
                });
            }

            const sectionDurationSec = parsedPlan.steps.reduce((max, st) => Math.max(max, st.sectionDurationSec || 0), 0);
            if (sectionDurationSec > 0) {
                console.log(`[Server] Detected clip target duration: ${sectionDurationSec}s (${parsedPlan.steps.length} step(s))`);
            }
            console.log(`[Server Executing Validated Plan]: ${parsedPlan.steps.map(s => `${s.bin} (${s.args.length} args${s.usedGpu ? ', GPU:' + detectedGpuEncoder.codec : ''})`).join(' && ')}`);

            activeExecJobs += 1;
            let jobSlotReleased = false;
            const releaseJobSlot = () => {
                if (!jobSlotReleased) {
                    jobSlotReleased = true;
                    activeExecJobs = Math.max(0, activeExecJobs - 1);
                }
            };

            res.writeHead(200, {
                'Content-Type': 'application/x-ndjson; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no'
            });

            const initMsg = preResolvedKickFromCache
                ? `[Kick Instant Cache] Reusing already-resolved Kick HLS stream${gpuAppliedToSteps ? ` · ${detectedGpuEncoder.label} GPU enabled` : ''}!`
                : (gpuAppliedToSteps
                    ? `[GPU Hardware Acceleration] Using ${detectedGpuEncoder.label} (${detectedGpuEncoder.codec}) for fast local encoding...`
                    : '[Download Initiated] Connecting to stream & buffering media segments...');

            res.write(JSON.stringify({
                text: initMsg,
                type: (preResolvedKickFromCache || gpuAppliedToSteps) ? 'info' : 'system',
                percent: 0.5,
                speed: gpuAppliedToSteps ? detectedGpuEncoder.shortLabel : (preResolvedKickFromCache ? 'Direct HLS' : '--'),
                eta: '--'
            }) + '\n');

            let clientAborted = false;
            let activeChild = null;
            let processTimeout = null;
            const clearProcessTimeout = () => {
                if (processTimeout) {
                    clearTimeout(processTimeout);
                    processTimeout = null;
                }
            };

            const killChildProcessTree = (childProc) => {
                if (!childProc || childProc.killed) return;
                if (process.platform === 'win32' && Number.isInteger(childProc.pid) && childProc.pid > 0) {
                    try {
                        execFile('taskkill', ['/pid', String(childProc.pid), '/t', '/f'], { windowsHide: true }, () => {});
                    } catch (e) {}
                }
                try { childProc.kill('SIGTERM'); } catch (e) {}
            };

            res.on('close', () => {
                if (!res.writableFinished) {
                    clientAborted = true;
                    clearProcessTimeout();
                    releaseJobSlot();
                    killChildProcessTree(activeChild);
                    setTimeout(() => cleanupJobDir(), 500);
                }
            });

            const cleanupJobDir = () => {
                if (jobDir && fs.existsSync(jobDir)) {
                    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch (e) {}
                }
            };

            const scanDirRecursive = (dir, minMtimeMs = 0) => {
                const found = [];
                if (!fs.existsSync(dir)) return found;
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const e of entries) {
                    const full = path.join(dir, e.name);
                    if (e.isDirectory()) {
                        if (!jobDir && e.name.startsWith('.job_')) continue;
                        found.push(...scanDirRecursive(full, minMtimeMs));
                    } else {
                        if (e.name.endsWith('.part') || e.name.endsWith('.ytdl') || e.name.endsWith('.temp') || e.name.startsWith('temp_sb_')) continue;
                        const stat = fs.statSync(full);
                        if (stat.size > 0 && stat.mtimeMs >= minMtimeMs) {
                            found.push({ p: full, t: stat.mtimeMs, s: stat.size });
                        }
                    }
                }
                return found;
            };

            const finishResponse = (finalCode, lastStepUsedYtCookies = false) => {
                clearProcessTimeout();
                releaseJobSlot();
                if (clientAborted || res.writableEnded) {
                    cleanupJobDir();
                    return;
                }

                if (finalCode === 0 && lastStepUsedYtCookies) {
                    cookiesRejectedByYouTube = false;
                }
                let outputFile = null;
                let downloadToken = null;
                let fileName = null;
                const outputFiles = [];

                if (finalCode === 0) {
                    try {
                        const searchRoot = jobDir || path.join(__dirname, 'downloads');
                        const minTime = jobDir ? 0 : (Date.now() - 120000);
                        const allFiles = scanDirRecursive(searchRoot, minTime);
                        if (allFiles.length > 0) {
                            // Prune expired download tokens first
                            for (const [k, v] of downloadTokens) {
                                if (v.expires < Date.now()) {
                                    if (v.cleanupTimer) clearTimeout(v.cleanupTimer);
                                    downloadTokens.delete(k);
                                    if (v.jobDir) {
                                        const stillUsed = [...downloadTokens.values()].some(other => other.jobDir === v.jobDir);
                                        if (!stillUsed) {
                                            try { fs.rmSync(v.jobDir, { recursive: true, force: true }); } catch (e) {}
                                        }
                                    }
                                }
                            }

                            if (tabId === 'tab-multi-section' && allFiles.length > 1) {
                                // Chronological order for multi-section batch (#1, #2, #3...)
                                allFiles.sort((a, b) => a.t - b.t);
                                for (const f of allFiles) {
                                    if (!fs.existsSync(f.p)) continue;
                                    const tok = crypto.randomBytes(16).toString('hex');
                                    const fname = path.basename(f.p);
                                    downloadTokens.set(tok, { absPath: f.p, jobDir, sharedJobDir: true, expires: Date.now() + 900000 });
                                    outputFiles.push({ fileName: fname, downloadToken: tok });
                                }
                                outputFile = path.relative(__dirname, allFiles[0].p).replace(/\\/g, '/');
                                downloadToken = outputFiles[0]?.downloadToken || null;
                                fileName = outputFiles[0]?.fileName || null;
                            } else {
                                allFiles.sort((a, b) => b.t - a.t || b.s - a.s);
                                outputFile = path.relative(__dirname, allFiles[0].p).replace(/\\/g, '/');
                                const absFilePath = allFiles[0].p;
                                if (fs.existsSync(absFilePath)) {
                                    downloadToken = crypto.randomBytes(16).toString('hex');
                                    fileName = path.basename(absFilePath);
                                    downloadTokens.set(downloadToken, { absPath: absFilePath, jobDir, sharedJobDir: false, expires: Date.now() + 600000 });
                                    outputFiles.push({ fileName, downloadToken });
                                }
                            }
                            console.log(`[Server] Ready files: ${outputFiles.length} (${outputFiles.map(f => f.fileName).join(', ')})`);
                        }
                    } catch (e) {}
                }

                if (finalCode !== 0 || outputFiles.length === 0) {
                    cleanupJobDir();
                }

                res.write(JSON.stringify({ done: true, exitCode: finalCode, outputFile, downloadToken, fileName, outputFiles }) + '\n');
                res.end();
            };

            const maybeRunVerticalCrop = (code, lastStepUsedYtCookies, { forceCpu = false } = {}) => {
                const needsVerticalCrop = code === 0 && (cropMode === 'vertical_crop' || cropMode === 'vertical_blur') && jobDir;
                if (!needsVerticalCrop) {
                    return finishResponse(code, lastStepUsedYtCookies);
                }

                const jobFiles = scanDirRecursive(jobDir, 0).filter(f => /\.(mp4|mkv|webm|mov)$/i.test(f.p));
                if (jobFiles.length === 0) {
                    return finishResponse(code, lastStepUsedYtCookies);
                }

                jobFiles.sort((a, b) => b.s - a.s);
                const rawFile = jobFiles[0].p;
                const parsedRaw = path.parse(rawFile);
                const finalBaseName = parsedRaw.name.endsWith('_9x16') ? parsedRaw.name : `${parsedRaw.name}_9x16`;
                const tempCroppedFile = path.join(parsedRaw.dir, `.tmp_9x16_${parsedRaw.name}.mp4`);
                const finalCroppedFile = path.join(parsedRaw.dir, `${finalBaseName}.mp4`);

                const useGpuForCrop = gpuEnabledForJob && !forceCpu;
                const videoEncArgs = useGpuForCrop
                    ? [...detectedGpuEncoder.ffmpegVideoArgs, '-pix_fmt', 'yuv420p']
                    : [...CPU_FALLBACK_ENCODER.ffmpegVideoArgs, '-pix_fmt', 'yuv420p'];
                const encLabel = useGpuForCrop ? detectedGpuEncoder.label : 'CPU x264';

                const cropArgs = cropMode === 'vertical_blur'
                    ? [
                        '-y', '-i', rawFile,
                        '-filter_complex', '[0:v]scale=1080:1920:force_original_aspect_ratio=increase:flags=bilinear,crop=1080:1920:(iw-1080)/2:(ih-1920)/2,boxblur=25:2[bg];[0:v]scale=1080:-2:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1',
                        ...videoEncArgs,
                        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tempCroppedFile
                    ]
                    : [
                        '-y', '-i', rawFile,
                        '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:1920:(iw-1080)/2:(ih-1920)/2,setsar=1',
                        ...videoEncArgs,
                        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tempCroppedFile
                    ];

                res.write(JSON.stringify({
                    text: `[Vertical 9:16 Render · ${encLabel}] Formatting clip (${cropMode === 'vertical_blur' ? '9:16 Blurred Backdrop' : '9:16 Center Crop'})...`,
                    type: 'system',
                    percent: 90,
                    speed: useGpuForCrop ? detectedGpuEncoder.shortLabel : 'FFmpeg 9:16',
                    eta: 'Rendering...',
                    status: `Rendering 9:16 (${encLabel})...`
                }) + '\n');

                const cropChild = spawn('ffmpeg', cropArgs, { shell: false, windowsHide: true });
                activeChild = cropChild;
                clearProcessTimeout();
                processTimeout = setTimeout(() => {
                    killChildProcessTree(cropChild);
                }, 10 * 60 * 1000);

                if (cropChild.stderr) {
                    cropChild.stderr.on('data', d => {
                        if (clientAborted || res.writableEnded) return;
                        const t = d.toString();
                        const m = t.match(/time=\s*([0-9:]+(?:\.[0-9]+)?)/i);
                        if (m && sectionDurationSec > 0) {
                            const sec = parseTimestampToSeconds(m[1]);
                            const pct = Math.min(99.5, 90 + (sec / sectionDurationSec) * 9.5);
                            res.write(JSON.stringify({ percent: parseFloat(pct.toFixed(1)), speed: useGpuForCrop ? detectedGpuEncoder.shortLabel : 'FFmpeg 9:16', eta: 'Encoding', status: `Rendering 9:16 (${encLabel})...` }) + '\n');
                        }
                    });
                }
                cropChild.on('close', (cropCode) => {
                    clearProcessTimeout();
                    if (cropCode === 0 && fs.existsSync(tempCroppedFile)) {
                        try { fs.unlinkSync(rawFile); } catch (e) {}
                        try { fs.renameSync(tempCroppedFile, finalCroppedFile); } catch (e) {}
                        res.write(JSON.stringify({ text: `[Vertical 9:16 Render · ${encLabel}] Ready for Shorts / TikTok / Reels!`, type: 'success', percent: 100 }) + '\n');
                        return finishResponse(0, lastStepUsedYtCookies);
                    }
                    try { if (fs.existsSync(tempCroppedFile)) fs.unlinkSync(tempCroppedFile); } catch (e) {}
                    if (useGpuForCrop) {
                        res.write(JSON.stringify({ text: `[GPU Fallback] ${detectedGpuEncoder.label} 9:16 render failed — retrying cleanly on CPU (libx264)...`, type: 'system', percent: 90 }) + '\n');
                        return maybeRunVerticalCrop(0, lastStepUsedYtCookies, { forceCpu: true });
                    }
                    res.write(JSON.stringify({ text: '[Vertical 9:16 Warning] Crop encode failed; falling back to original cut.', type: 'system' }) + '\n');
                    finishResponse(0, lastStepUsedYtCookies);
                });
                cropChild.on('error', () => {
                    clearProcessTimeout();
                    if (useGpuForCrop) {
                        return maybeRunVerticalCrop(0, lastStepUsedYtCookies, { forceCpu: true });
                    }
                    finishResponse(0, lastStepUsedYtCookies);
                });
            };

            const runStepSequence = (steps, stepIndex = 0, { allowRetry = true } = {}) => {
                const step = steps[stepIndex];
                if (!step) return maybeRunVerticalCrop(0, false);

                const totalSteps = Math.max(1, steps.length);
                const stepDurationSec = step.sectionDurationSec || sectionDurationSec || 0;
                const stepBasePct = (stepIndex / totalSteps) * 100;
                const stepWeightPct = 100 / totalSteps;
                const stepPrefixLabel = totalSteps > 1 ? `Clip ${stepIndex + 1}/${totalSteps} · ` : '';
                const hasVerticalPost = (cropMode === 'vertical_crop' || cropMode === 'vertical_blur') && Boolean(jobDir);
                const effectiveMaxPct = hasVerticalPost ? 89.5 : 99.5;

                if (totalSteps > 1) {
                    res.write(JSON.stringify({
                        text: `[Batch ${stepIndex + 1}/${totalSteps}] Extracting section ${stepIndex + 1} of ${totalSteps}...`,
                        type: 'system',
                        percent: parseFloat(Math.max(0.5, stepBasePct).toFixed(1)),
                        status: `${stepPrefixLabel}Starting section...`
                    }) + '\n');
                }

                const child = spawn(step.bin, step.args, { shell: false, windowsHide: true });
                activeChild = child;
                clearProcessTimeout();
                processTimeout = setTimeout(() => {
                    killChildProcessTree(child);
                }, 10 * 60 * 1000);

                let hasInvalidCookies = false;
                let sawBotOrFormatError = false;
                let currentPhase = 'video';
                let maxStepLocalPct = 0;

                const handleOutput = (data, defaultType = 'info') => {
                    if (clientAborted || res.writableEnded) return;
                    const text = data.toString();
                    if (text.includes('cookies are no longer valid')) {
                        hasInvalidCookies = true;
                    }
                    if (text.includes('Sign in to confirm you') || text.includes('not a bot') || text.includes('Requested format is not available')) {
                        sawBotOrFormatError = true;
                    }
                    const lines = text.split(/[\r\n]+/);

                    lines.forEach(line => {
                        const trimmed = line.trim();
                        if (!trimmed) return;
                        if (trimmed.startsWith('[hls @') && (trimmed.includes('Skip') || trimmed.includes('#EXT-X-'))) {
                            return;
                        }

                        let percentMatch = trimmed.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
                        let speedMatch = trimmed.match(/at\s+([0-9\.]+\s*[KMGk]?i?B\/s)/i) || trimmed.match(/speed=\s*([0-9\.]+\s*x)/i);
                        let etaMatch = trimmed.match(/ETA\s+([0-9:]+)/i);
                        let statusLabel = null;

                        if (trimmed.includes('[download] Destination:')) {
                            if (/\.(m4a|webm|opus|mp3|aac)$/i.test(trimmed) || trimmed.includes('.f140') || trimmed.includes('.f251')) {
                                currentPhase = 'audio';
                                statusLabel = `${stepPrefixLabel}Cutting Audio Stream...`;
                            } else {
                                statusLabel = `${stepPrefixLabel}Cutting Video Stream...`;
                            }
                        } else if (trimmed.includes('[Merger]') || trimmed.includes('[Fixup')) {
                            percentMatch = [null, '98.5'];
                            speedMatch = speedMatch || [null, 'Merging MP4...'];
                            statusLabel = `${stepPrefixLabel}Merging MP4...`;
                        } else if (trimmed.includes('[ExtractAudio]')) {
                            percentMatch = [null, '98.0'];
                            speedMatch = speedMatch || [null, 'Extracting Audio...'];
                            statusLabel = `${stepPrefixLabel}Extracting Audio...`;
                        }

                        let localPct = percentMatch ? parseFloat(percentMatch[1]) : null;
                        if (localPct !== null && currentPhase === 'audio' && trimmed.startsWith('[download]')) {
                            localPct = 82 + localPct * 0.14;
                        }

                        if (trimmed.includes('time=') && (trimmed.includes('frame=') || trimmed.includes('size='))) {
                            const timeMatch = trimmed.match(/time=\s*([0-9:]+(?:\.[0-9]+)?)/i);
                            const ffmpegSpeedMatch = trimmed.match(/speed=\s*([0-9\.]+)x/i);
                            if (timeMatch) {
                                const curSec = parseTimestampToSeconds(timeMatch[1]);
                                if (stepDurationSec > 0) {
                                    const rawRatio = Math.min(1, Math.max(0.01, curSec / stepDurationSec));
                                    if (currentPhase === 'audio') {
                                        localPct = 82 + rawRatio * 14;
                                        statusLabel = `${stepPrefixLabel}Cutting Audio Stream...`;
                                    } else {
                                        localPct = step.isYT ? (rawRatio * 82) : (rawRatio * 96);
                                        statusLabel = `${stepPrefixLabel}Cutting Video Stream...`;
                                    }
                                    if (ffmpegSpeedMatch) {
                                        const speedMultiplier = parseFloat(ffmpegSpeedMatch[1]) || 1;
                                        speedMatch = [null, `${ffmpegSpeedMatch[1]}x`];
                                        if (speedMultiplier > 0) {
                                            const remainingSec = Math.max(0, stepDurationSec - curSec);
                                            const etaSeconds = Math.round(remainingSec / speedMultiplier);
                                            const m = Math.floor(etaSeconds / 60).toString().padStart(2, '0');
                                            const s = (etaSeconds % 60).toString().padStart(2, '0');
                                            etaMatch = [null, `${m}:${s}`];
                                        }
                                    }
                                } else {
                                    localPct = Math.min(95, Math.floor(curSec));
                                }
                            }
                        }

                        let mappedPercent = null;
                        if (localPct !== null && Number.isFinite(localPct)) {
                            // Keep progress monotonic within the step (prevents 99% -> 2% jumps on 2-pass video+audio cuts)
                            maxStepLocalPct = Math.max(maxStepLocalPct, Math.min(99, localPct));
                            const globalPct = stepBasePct + (maxStepLocalPct / 100) * stepWeightPct;
                            mappedPercent = parseFloat(Math.min(effectiveMaxPct, globalPct).toFixed(1));
                        }

                        let logType = defaultType;
                        if (trimmed.includes('[Ready]') || trimmed.includes('100%')) logType = 'success';
                        else if (trimmed.includes('[Error]') || trimmed.includes('ERROR:')) logType = 'error';

                        res.write(JSON.stringify({
                            text: trimmed,
                            type: logType,
                            percent: mappedPercent,
                            speed: speedMatch ? speedMatch[1] : null,
                            eta: etaMatch ? etaMatch[1] : null,
                            status: statusLabel
                        }) + '\n');
                    });
                };

                if (child.stdout) child.stdout.on('data', d => handleOutput(d, 'info'));
                if (child.stderr) child.stderr.on('data', d => handleOutput(d, 'system'));

                child.on('close', (code) => {
                    clearProcessTimeout();
                    if (clientAborted || res.writableEnded) {
                        releaseJobSlot();
                        cleanupJobDir();
                        return;
                    }

                    if (hasInvalidCookies) {
                        cookiesRejectedByYouTube = true;
                        try {
                            const cookiesPath = path.join(__dirname, 'cookies.txt');
                            if (fs.existsSync(cookiesPath)) {
                                fs.unlinkSync(cookiesPath);
                                console.log('[Cookies] Auto-deleted expired cookies.txt file.');
                            }
                        } catch (e) {}
                    }

                    // Auto-retry once with CPU libx264 if GPU hardware encode step failed
                    if (code !== 0 && step.usedGpu && Array.isArray(step.cpuFallbackArgs)) {
                        const fallbackSteps = steps.map((st, idx) => {
                            if (idx !== stepIndex) return st;
                            return { ...st, args: st.cpuFallbackArgs, usedGpu: false, cpuFallbackArgs: null };
                        });
                        res.write(JSON.stringify({
                            text: `[GPU Fallback] ${detectedGpuEncoder.label} step exited (${code}) — retrying seamlessly with CPU (libx264)...`,
                            type: 'system',
                            percent: parseFloat(Math.max(1, stepBasePct).toFixed(1)),
                            speed: 'CPU Fallback',
                            eta: '--'
                        }) + '\n');
                        return runStepSequence(fallbackSteps, stepIndex, { allowRetry });
                    }

                    // Auto-retry once without cookies if cookie-authenticated YT attempt hit bot/cookie rejection
                    if (code !== 0 && allowRetry && step.bin === 'yt-dlp' && step.isYT && step.usedCookies && (hasInvalidCookies || sawBotOrFormatError)) {
                        cookiesRejectedByYouTube = true;
                        cleanupJobDir();
                        if (jobDir && !fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });
                        try {
                            const retryPlan = parseAndValidateExecuteCommand(command, {
                                jobDir,
                                isolateJob,
                                isLocal,
                                includeCookies: false
                            });
                            res.write(JSON.stringify({
                                text: '[Anti-Bot Auto-Retry] Cookies expired or rejected by YouTube client. Retrying cleanly with cookieless Android/iOS client...',
                                type: 'system',
                                percent: 1,
                                speed: 'Retrying...',
                                eta: '--'
                            }) + '\n');
                            return runStepSequence(retryPlan.steps, stepIndex, { allowRetry: false });
                        } catch (retryErr) {
                            return finishResponse(code, false);
                        }
                    }

                    // Auto-retry Kick UUIDv7 VODs via webpage og:video .m3u8 when yt-dlp's legacy Kick v1 API returns 404
                    const isKickVodUrl = step.bin === 'yt-dlp' && step.isKick && step.url && !step.usedKickDirectCache && /kick\.com\/[^\s"']+\/videos?\/([A-Za-z0-9_-]+)/i.test(step.url);
                    if (code !== 0 && allowRetry && isKickVodUrl) {
                        const kickVodMatch = step.url.match(/kick\.com\/[^\s"']+\/videos?\/([A-Za-z0-9_-]+)/i);
                        const kickVodId = kickVodMatch ? kickVodMatch[1] : '';
                        res.write(JSON.stringify({
                            text: '[Kick VOD Resolver] Resolving direct Kick HLS stream from VOD page...',
                            type: 'system',
                            percent: 2,
                            speed: 'Resolving...',
                            eta: '--'
                        }) + '\n');
                        return fetchKickPageMeta(step.url).then(meta => {
                            if (clientAborted || res.writableEnded) {
                                releaseJobSlot();
                                return cleanupJobDir();
                            }
                            if (meta && meta.previewUrl && isSafePublicHttpUrl(meta.previewUrl)) {
                                if (kickVodId) {
                                    setBoundedCache(clipPreviewCache, `kick:${kickVodId}`, {
                                        payload: { success: true, platform: 'kick', vodId: kickVodId, previewUrl: meta.previewUrl, title: meta.title || '', thumbnail: meta.thumbnail || '' },
                                        expires: Date.now() + 10 * 60 * 1000
                                    }, 80);
                                }
                                if (stepIndex === 0) {
                                    cleanupJobDir();
                                    if (jobDir && !fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });
                                }
                                // Patch current AND all remaining batch steps sharing the same Kick VOD URL
                                const updatedSteps = steps.map((st, idx) => {
                                    if (idx < stepIndex || st.url !== step.url) return st;
                                    return rewriteKickStepWithDirectUrl(st, meta.previewUrl, meta.title || '');
                                });
                                res.write(JSON.stringify({
                                    text: '[Kick VOD Resolver] Direct HLS stream found & cached — starting download!',
                                    type: 'info',
                                    percent: 5,
                                    speed: 'Connecting...',
                                    eta: '--'
                                }) + '\n');
                                return runStepSequence(updatedSteps, stepIndex, { allowRetry: false });
                            }
                            finishResponse(code, false);
                        }).catch(() => finishResponse(code, false));
                    }

                    const stepSucceeded = step.bin === 'robocopy' ? (typeof code === 'number' && code < 8) : (code === 0);
                    if (stepSucceeded && stepIndex + 1 < steps.length) {
                        return runStepSequence(steps, stepIndex + 1, { allowRetry: true });
                    }

                    maybeRunVerticalCrop(code, Boolean(step.isYT && step.usedCookies));
                });

                child.on('error', (err) => {
                    clearProcessTimeout();
                    releaseJobSlot();
                    cleanupJobDir();
                    if (!res.writableEnded) {
                        res.write(JSON.stringify({ text: `Execution Error: ${err.message}`, type: 'error', done: true }) + '\n');
                        res.end();
                    }
                });
            };

            runStepSequence(parsedPlan.steps, 0, { allowRetry: true });
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Download File to Browser Endpoint (token-based, Safari Range + multi-tap safe)
    if (pathname === '/api/download-file' && req.method === 'GET') {
        const query = urlModule.parse(req.url, true).query;
        const token = query.token || '';
        console.log(`[DownloadFile] req.url=${req.url} token=${token} mapSize=${downloadTokens.size}`);
        if (!token) {
            console.log('[DownloadFile] 400: no token in request');
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            return res.end('Missing token');
        }
        const entry = downloadTokens.get(token);
        if (!entry || entry.expires < Date.now()) {
            if (entry) downloadTokens.delete(token);
            console.log(`[DownloadFile] 404: token not found or expired. Known tokens: ${[...downloadTokens.keys()].join(', ')}`);
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Token not found or expired');
        }
        const absPath = entry.absPath;
        const entryJobDir = entry.jobDir;
        console.log(`[DownloadFile] Serving: ${absPath}`);
        if (!absPath.startsWith(path.join(__dirname, 'downloads'))) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            return res.end('Forbidden');
        }
        if (!fs.existsSync(absPath)) {
            downloadTokens.delete(token);
            if (entryJobDir) try { fs.rmSync(entryJobDir, { recursive: true, force: true }); } catch (e) {}
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('File not found on disk');
        }

        const stat = fs.statSync(absPath);
        const totalSize = stat.size;
        const ext = path.extname(absPath).toLowerCase();
        const mimeMap = { '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.m4a': 'audio/m4a', '.wav': 'audio/wav', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };
        const mime = mimeMap[ext] || 'application/octet-stream';
        const safeFilename = path.basename(absPath).replace(/[";\\]/g, '_');
        const asciiFilename = safeFilename.replace(/[^\x20-\x7E]/g, '_');
        const dispHeader = `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(safeFilename)}`;

        const scheduleCleanupAfterGrace = () => {
            if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
            entry.expires = Math.min(entry.expires, Date.now() + 90000);
            entry.cleanupTimer = setTimeout(() => {
                downloadTokens.delete(token);
                const otherUsingJobDir = entryJobDir && [...downloadTokens.values()].some(v => v.jobDir === entryJobDir);
                if (entryJobDir && !otherUsingJobDir && fs.existsSync(entryJobDir)) {
                    fs.rm(entryJobDir, { recursive: true, force: true }, (err) => {
                        if (!err) console.log(`[Server] Cleaned job folder: ${path.basename(entryJobDir)}`);
                    });
                } else if (fs.existsSync(absPath)) {
                    fs.unlink(absPath, (err) => {
                        if (!err) console.log(`[Server] Deleted from disk: ${path.basename(absPath)}`);
                        else console.log(`[Server] Delete failed: ${err.message}`);
                    });
                }
            }, 90000);
        };

        const rangeHeader = req.headers.range;
        let stream;
        if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
            const [sStr, eStr] = rangeHeader.trim().replace(/^bytes=/i, '').split('-');
            const start = sStr ? parseInt(sStr, 10) : 0;
            const end = eStr ? Math.min(totalSize - 1, parseInt(eStr, 10)) : (totalSize - 1);
            if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
                res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
                return res.end();
            }
            res.writeHead(206, {
                'Content-Type': mime,
                'Content-Disposition': dispHeader,
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${start}-${end}/${totalSize}`,
                'Content-Length': (end - start) + 1,
                'Cache-Control': 'no-store'
            });
            stream = fs.createReadStream(absPath, { start, end });
            if (end >= totalSize - 1) {
                stream.on('end', scheduleCleanupAfterGrace);
            }
        } else {
            res.writeHead(200, {
                'Content-Type': mime,
                'Content-Disposition': dispHeader,
                'Accept-Ranges': 'bytes',
                'Content-Length': totalSize,
                'Cache-Control': 'no-store'
            });
            stream = fs.createReadStream(absPath);
            stream.on('end', scheduleCleanupAfterGrace);
        }

        stream.pipe(res);
        res.on('close', () => {
            if (!res.writableFinished) stream.destroy();
        });
        return;
    }

    // API Check File Existence Endpoint
    if (pathname === '/api/check-file' && req.method === 'POST') {
        readJsonBody(req).then(({ filePath }) => {
            if (!filePath) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'filePath required' }));
            }

            let targetPath = String(filePath);
            if (targetPath.startsWith('%USERPROFILE%')) {
                targetPath = targetPath.replace('%USERPROFILE%', process.env.USERPROFILE || '');
            }
            const resolvedPath = path.resolve(path.isAbsolute(targetPath) ? targetPath : path.join(PUBLIC_DIR, targetPath));
            // On Linux/cloud hosts, only allow checking files inside downloads/
            if (process.platform !== 'win32' && !resolvedPath.startsWith(DOWNLOADS_DIR + path.sep)) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true, exists: false, fileName: path.basename(resolvedPath) }));
            }

            const exists = fs.existsSync(resolvedPath);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, exists, fileName: path.basename(resolvedPath) }));
        }).catch(err => {
            res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message || 'Invalid payload' }));
        });
        return;
    }

    // API Fast Thumbnail Fetching Endpoint (YouTube direct / storyboard, Twitch GQL, Kick API - No Python!)
    if (pathname === '/api/fetch-thumbnail' && req.method === 'POST') {
        readJsonBody(req).then(async ({ url, timestamp, title, format }) => {
            if (!url || !isSafePublicHttpUrl(String(url))) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'Valid public http(s) URL required' }));
            }

                const cleanThumbUrl = String(url).trim();
                const outExt = String(format || 'jpg').toLowerCase() === 'png' ? 'png' : 'jpg';
                console.log(`[Server Fetching Thumbnail]: ${cleanThumbUrl} (timestamp: ${timestamp || 'default cover'}, format: ${outExt})`);
                const isYouTube = urlHostMatches(cleanThumbUrl, ['youtube.com', 'youtu.be']);
                const isTwitch = urlHostMatches(cleanThumbUrl, ['twitch.tv']);
                const isKick = urlHostMatches(cleanThumbUrl, ['kick.com']);

                // 1. YouTube: Resolved highest existing cover OR exact timestamp frame extraction
                if (isYouTube) {
                    const ytId = extractYouTubeVideoId(url);
                    if (!ytId) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        return res.end(JSON.stringify({ success: false, error: 'Could not parse YouTube video ID' }));
                    }

                    const sec = parseTimestampToSeconds(timestamp);
                    const cleanTitle = title ? title.replace(/[^A-Za-z0-9_$-]+/g, '_').replace(/\$/g, '_') : ytId;

                    if (sec > 0) {
                        try {
                            const frameData = await extractYouTubeTimestampFrame(ytId, sec, outExt);
                            if (frameData && frameData.base64Url) {
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                return res.end(JSON.stringify({
                                    success: true,
                                    platform: 'youtube',
                                    id: ytId,
                                    isFrame: true,
                                    source: frameData.source,
                                    qualityLabel: frameData.qualityLabel,
                                    ext: frameData.ext,
                                    thumbnailUrl: frameData.base64Url,
                                    downloadUrl: frameData.base64Url,
                                    timestamp: timestamp,
                                    filename: `${cleanTitle}_frame_${String(timestamp).replace(/:/g, '-')}.${frameData.ext}`
                                }));
                            }
                        } catch (err) {
                            console.error(`[Server Storyboard Extract Error]: ${err.message}. Falling back to best official cover.`);
                            const isBotBlock = /not a bot|Sign in to confirm|cookies are no longer valid|Skipped duplicate yt-dlp/i.test(err.message);
                            const hasCookies = Boolean(getCookiesFlag('https://www.youtube.com'));
                            const bestCover = await resolveBestYouTubeCover(ytId);
                            const friendlyMsg = isBotBlock
                                ? (hasCookies
                                    ? `YouTube rejected the loaded cookies on this cloud IP ("Sign in to confirm you're not a bot"). Click Cookies (top right) to upload fresh cookies (or update YOUTUBE_COOKIES in Render for restarts). Showing ${bestCover.qualityLabel}.`
                                    : `YouTube blocked this cloud IP ("Sign in to confirm you're not a bot"). Click Cookies (top right) to upload fresh cookies, then try again. Showing ${bestCover.qualityLabel}.`)
                                : `Timeline frame extraction error: ${err.message}. Loaded ${bestCover.qualityLabel}.`;
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            return res.end(JSON.stringify({
                                success: true,
                                platform: 'youtube',
                                id: ytId,
                                isFrame: false,
                                botBlocked: isBotBlock,
                                source: 'cover',
                                qualityLabel: bestCover.qualityLabel,
                                thumbnailUrl: bestCover.url,
                                downloadUrl: bestCover.url,
                                fallbackUrl: `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`,
                                timestamp: '00:00:00',
                                filename: `${cleanTitle}_default_cover.jpg`,
                                errorNotice: friendlyMsg,
                                diag: Array.isArray(err.diag) ? err.diag : []
                            }));
                        }
                    }

                    // Default official video cover thumbnail (verified highest existing resolution)
                    const bestCover = await resolveBestYouTubeCover(ytId);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({
                        success: true,
                        platform: 'youtube',
                        id: ytId,
                        isFrame: false,
                        source: 'cover',
                        qualityLabel: bestCover.qualityLabel,
                        thumbnailUrl: bestCover.url,
                        downloadUrl: bestCover.url,
                        fallbackUrl: `https://img.youtube.com/vi/${ytId}/hqdefault.jpg`,
                        timestamp: '00:00:00',
                        filename: `${cleanTitle}_default_cover.jpg`
                    }));
                }

                // 2. Twitch: Instant GQL query without python (25ms)
                if (isTwitch) {
                    const vodMatch = url.match(/twitch\.tv\/videos\/(\d+)/i);
                    const clipMatch = url.match(/(?:clips\.twitch\.tv\/|twitch\.tv\/[^\/]+\/clip\/)([A-Za-z0-9_-]+)/i);

                    if (vodMatch && vodMatch[1]) {
                        const vodId = vodMatch[1];
                        const payload = JSON.stringify({
                            query: `query { video(id: "${vodId}") { title, lengthSeconds, previewThumbnailURL(width: 1280, height: 720) } }`
                        });
                        const reqGql = https.request('https://gql.twitch.tv/gql', {
                            method: 'POST',
                            headers: {
                                'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                                'Content-Type': 'application/json',
                                'Content-Length': Buffer.byteLength(payload)
                            },
                            timeout: 6000
                        }, gqlRes => {
                            let dataStr = '';
                            gqlRes.on('data', chunk => dataStr += chunk);
                            gqlRes.on('end', () => {
                                try {
                                    const parsed = JSON.parse(dataStr);
                                    const video = parsed?.data?.video;
                                    let thumbUrl = video?.previewThumbnailURL || '';
                                    const sec = parseTimestampToSeconds(timestamp);
                                    if (video && sec > 0 && thumbUrl) {
                                        const duration = video.lengthSeconds || 1;
                                        const ratio = Math.min(1, Math.max(0, sec / duration));
                                        const thumbIdx = Math.min(3, Math.floor(ratio * 4));
                                        thumbUrl = thumbUrl.replace(/thumb\d+/i, `thumb${thumbIdx}`);
                                    }
                                    if (thumbUrl) {
                                        res.writeHead(200, { 'Content-Type': 'application/json' });
                                        return res.end(JSON.stringify({
                                            success: true,
                                            platform: 'twitch',
                                            thumbnailUrl: thumbUrl,
                                            isFrame: sec > 0,
                                            title: video?.title || 'twitch_vod',
                                            timestamp: timestamp || '00:00:00',
                                            filename: `twitch_${vodId}_${timestamp ? String(timestamp).replace(/:/g, '-') : 'thumb'}.jpg`
                                        }));
                                    }
                                } catch (e) {}
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, error: 'Could not fetch Twitch VOD thumbnail' }));
                            });
                        });
                        reqGql.on('error', () => {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, error: 'Twitch connection error' }));
                        });
                        reqGql.write(payload);
                        return reqGql.end();
                    }

                    if (clipMatch && clipMatch[1]) {
                        const clipSlug = clipMatch[1];
                        const payload = JSON.stringify({
                            query: `query { clip(slug: "${clipSlug}") { title, thumbnailURL } }`
                        });
                        const reqGql = https.request('https://gql.twitch.tv/gql', {
                            method: 'POST',
                            headers: {
                                'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                                'Content-Type': 'application/json',
                                'Content-Length': Buffer.byteLength(payload)
                            },
                            timeout: 6000
                        }, gqlRes => {
                            let dataStr = '';
                            gqlRes.on('data', chunk => dataStr += chunk);
                            gqlRes.on('end', () => {
                                try {
                                    const parsed = JSON.parse(dataStr);
                                    let thumbUrl = parsed?.data?.clip?.thumbnailURL || '';
                                    if (thumbUrl) {
                                        res.writeHead(200, { 'Content-Type': 'application/json' });
                                        return res.end(JSON.stringify({
                                            success: true,
                                            platform: 'twitch',
                                            thumbnailUrl: thumbUrl,
                                            title: parsed?.data?.clip?.title || 'twitch_clip',
                                            timestamp: timestamp || '00:00:00',
                                            filename: `twitch_clip_${clipSlug}_thumb.jpg`
                                        }));
                                    }
                                } catch (e) {}
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, error: 'Could not fetch Twitch clip thumbnail' }));
                            });
                        });
                        reqGql.on('error', () => {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, error: 'Twitch connection error' }));
                        });
                        reqGql.write(payload);
                        return reqGql.end();
                    }
                }

                // 3. Kick: Exact timestamp frame extraction via direct HLS/MP4 stream + og:image fallback
                if (isKick) {
                    const sec = parseTimestampToSeconds(timestamp);
                    const extractStreamFrame = async (streamUrl, frameName) => {
                        if (!streamUrl || !isSafePublicHttpUrl(streamUrl)) return null;
                        const tsSec = Math.max(0, Math.floor(sec));
                        const hrs = String(Math.floor(tsSec / 3600)).padStart(2, '0');
                        const mins = String(Math.floor((tsSec % 3600) / 60)).padStart(2, '0');
                        const secs = String(tsSec % 60).padStart(2, '0');
                        const tsFmt = `${hrs}:${mins}:${secs}`;
                        const outMime = outExt === 'png' ? 'image/png' : 'image/jpeg';
                        const ffOut = outExt === 'png'
                            ? ['-vframes', '1', '-f', 'image2', '-c:v', 'png', 'pipe:1']
                            : ['-vframes', '1', '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '3', 'pipe:1'];
                        const ffArgs = ['-y', '-user_agent', CHROME_UA, '-ss', tsFmt, '-i', streamUrl, ...ffOut];
                        const { stdout: frameBuf } = await execFileAsync('ffmpeg', ffArgs, { encoding: 'buffer', maxBuffer: 15 * 1024 * 1024, timeout: 20000, windowsHide: true });
                        if (frameBuf && frameBuf.length > 500) {
                            return {
                                success: true,
                                platform: 'kick',
                                isFrame: true,
                                source: 'direct-stream',
                                qualityLabel: `Kick Direct Frame (${outExt.toUpperCase()})`,
                                thumbnailUrl: `data:${outMime};base64,${frameBuf.toString('base64')}`,
                                downloadUrl: `data:${outMime};base64,${frameBuf.toString('base64')}`,
                                timestamp: tsFmt,
                                filename: `${frameName}_${tsFmt.replace(/:/g, '-')}.${outExt}`
                            };
                        }
                        return null;
                    };

                    const clipMatch = url.match(/(?:kick\.com\/[^\/]+\/clips\/|kick\.com\/clips\/|[?&]clip=)([A-Za-z0-9_-]+)/i);
                    if (clipMatch && clipMatch[1]) {
                        try {
                            const clipData = await fetchKickJson(`https://kick.com/api/v2/clips/${encodeURIComponent(clipMatch[1])}`);
                            const clipObj = clipData?.clip || clipData;
                            const streamUrl = clipObj?.clip_url || clipObj?.video_url || '';
                            if (sec > 0 && streamUrl) {
                                try {
                                    const exact = await extractStreamFrame(streamUrl, `kick_clip_${clipMatch[1]}`);
                                    if (exact) {
                                        res.writeHead(200, { 'Content-Type': 'application/json' });
                                        return res.end(JSON.stringify(exact));
                                    }
                                } catch (e) {}
                            }
                            const thumb = clipObj?.thumbnail_url;
                            if (thumb) {
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                return res.end(JSON.stringify({
                                    success: true,
                                    platform: 'kick',
                                    thumbnailUrl: thumb,
                                    title: clipObj?.title || 'kick_clip',
                                    timestamp: timestamp || '00:00:00',
                                    filename: `kick_clip_${clipMatch[1]}_thumb.jpg`
                                }));
                            }
                        } catch (e) {}
                    }
                    const vodMatch = url.match(/kick\.com\/[^\/]+\/videos?\/([A-Za-z0-9_-]+)|kick\.com\/videos?\/([A-Za-z0-9_-]+)/i);
                    if (vodMatch && (vodMatch[1] || vodMatch[2])) {
                        const vodId = vodMatch[1] || vodMatch[2];
                        try {
                            let cachedPayload = clipPreviewCache.get(`kick:${vodId}`)?.payload || null;
                            if (!cachedPayload || !cachedPayload.previewUrl) {
                                const meta = await fetchKickPageMeta(url);
                                if (meta && meta.previewUrl) {
                                    cachedPayload = { success: true, platform: 'kick', vodId, previewUrl: meta.previewUrl, title: meta.title || '', thumbnail: meta.thumbnail || '' };
                                    setBoundedCache(clipPreviewCache, `kick:${vodId}`, { payload: cachedPayload, expires: Date.now() + 10 * 60 * 1000 }, 80);
                                } else if (meta && meta.thumbnail) {
                                    cachedPayload = { thumbnail: meta.thumbnail, title: meta.title || '' };
                                }
                            }
                            if (sec >= 0 && timestamp && cachedPayload?.previewUrl) {
                                try {
                                    const exact = await extractStreamFrame(cachedPayload.previewUrl, `kick_vod_${vodId.slice(0, 8)}`);
                                    if (exact) {
                                        res.writeHead(200, { 'Content-Type': 'application/json' });
                                        return res.end(JSON.stringify(exact));
                                    }
                                } catch (e) {}
                            }
                            if (cachedPayload && cachedPayload.thumbnail) {
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                return res.end(JSON.stringify({
                                    success: true,
                                    platform: 'kick',
                                    thumbnailUrl: cachedPayload.thumbnail,
                                    title: cachedPayload.title || `kick_vod_${vodId.slice(0, 8)}`,
                                    timestamp: timestamp || '00:00:00',
                                    filename: `kick_vod_${vodId.slice(0, 8)}_thumb.jpg`
                                }));
                            }
                        } catch (e) {}
                    }
                }

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: 'Could not fetch thumbnail for this URL' }));
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Full Metadata & Tags Fetching Endpoint (Videos + YouTube Channels by URL, @handle, or Name)
    if (pathname === '/api/fetch-metadata' && req.method === 'POST') {
        readJsonBody(req).then(async ({ url }) => {
            if (!url || !String(url).trim()) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'URL or YouTuber name required' }));
            }

            const rawInput = String(url).trim();
            const target = classifyMetadataTarget(rawInput);

            // 1. YouTube Channel lookup (channel URL, @handle, or plain YouTuber name)
            if (target.kind === 'channel') {
                console.log(`[Server Fetching YouTube Channel Metadata]: ${rawInput}`);
                try {
                    const metadata = await fetchYouTubeChannelMetadata(target);
                    console.log(`[Server Channel Metadata Fetched]: "${metadata.title}" (${metadata.handle || metadata.channel_id}) — ${metadata.channel_tags.length} channel tags, ${metadata.video_tags.length} recent upload tags, ${metadata.recent_videos.length} videos`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: true, metadata }));
                } catch (chErr) {
                    console.error(`[Server Channel Metadata Error]: ${chErr.message}`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: false, error: chErr.message || 'Could not load YouTube channel metadata.' }));
                }
            }

            // 2. Video Metadata lookup (YouTube fast InnerTube first -> yt-dlp fallback for Twitch/Kick/etc.)
            const videoUrl = target.url || rawInput;
            if (!isSafePublicHttpUrl(videoUrl)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'Valid public http(s) URL required' }));
            }
            console.log(`[Server Fetching Full Metadata & Tags]: ${videoUrl}`);
            const isYouTube = urlHostMatches(videoUrl, ['youtube.com', 'youtu.be']);
            if (isYouTube) {
                try {
                    const fastMeta = await extractYouTubeVideoHtmlMeta(videoUrl);
                    if (fastMeta && fastMeta.title && (fastMeta.keywords.length > 0 || fastMeta.description)) {
                        const metadata = {
                            title: fastMeta.title,
                            description: fastMeta.description || 'No description provided.',
                            video_tags: fastMeta.keywords || [],
                            channel_tags: dedupeStringsPreserveOrder([fastMeta.category, fastMeta.channel]),
                            channel: fastMeta.channel || 'YouTube',
                            view_count: fastMeta.view_count,
                            duration_string: fastMeta.duration_string || ''
                        };
                        console.log(`[Server Metadata Fast InnerTube]: "${metadata.title}" (${metadata.video_tags.length} video tags, ${metadata.channel_tags.length} channel tags)`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        return res.end(JSON.stringify({ success: true, metadata }));
                    }
                } catch (e) {}
            }
            const metaArgs = [
                ...getBaseYtdlpArgs(videoUrl),
                '--no-playlist', '--ignore-no-formats-error', '-j', '--no-warnings',
                '--', videoUrl
            ];
            const metaUsedCookies = metaArgs.includes('--cookies');

            execFile('yt-dlp', metaArgs, { shell: false, maxBuffer: 1024 * 1024 * 10, windowsHide: true, timeout: 45000 }, async (error, stdout, stderr) => {
                if (error || !stdout || !stdout.trim()) {
                    const errDetail = (stderr || error?.message || 'No metadata returned').trim();
                    if (metaUsedCookies && /not a bot|Sign in to confirm|cookies are no longer valid/i.test(errDetail)) {
                        cookiesRejectedByYouTube = true;
                    }
                    console.error(`[Server Metadata Fetch Error]: ${errDetail}`);
                    if (isYouTube) {
                        // First try direct YouTube watch-page HTML (still recovers full video tags & description even if yt-dlp hits a cloud bot gate!)
                        try {
                            const htmlMeta = await extractYouTubeVideoHtmlMeta(videoUrl);
                            if (htmlMeta && htmlMeta.title) {
                                const cTags = dedupeStringsPreserveOrder([htmlMeta.category, htmlMeta.channel]);
                                const metadata = {
                                    title: htmlMeta.title,
                                    description: htmlMeta.description || 'No description provided.',
                                    video_tags: htmlMeta.keywords || [],
                                    channel_tags: cTags,
                                    channel: htmlMeta.channel || 'YouTube',
                                    view_count: htmlMeta.view_count,
                                    duration_string: htmlMeta.duration_string || ''
                                };
                                console.log(`[Server Metadata HTML Fallback]: "${metadata.title}" (${metadata.video_tags.length} video tags)`);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                return res.end(JSON.stringify({ success: true, metadata }));
                            }
                        } catch (e) {}

                        console.log(`[Server Metadata Fallback]: Querying public oEmbed for ${videoUrl}`);
                        const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;
                        return fetchWithRedirects(oembedUrl)
                            .then(resp => {
                                let title = '';
                                let author = '';
                                if (resp.statusCode === 200 && resp.body) {
                                    try {
                                        const parsed = JSON.parse(resp.body);
                                        title = parsed.title || '';
                                        author = parsed.author_name || '';
                                    } catch (e) {}
                                }
                                const metadata = {
                                    title: title || 'YouTube Video',
                                    description: `YouTube video by ${author || 'creator'}.`,
                                    video_tags: [],
                                    channel_tags: author ? [author] : [],
                                    channel: author || 'YouTube',
                                    view_count: null,
                                    duration_string: ''
                                };
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: true, metadata, fallback: true }));
                            })
                            .catch(() => {
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, error: errDetail }));
                            });
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ success: false, error: errDetail }));
                }
                try {
                    const info = JSON.parse(stdout.trim().split('\n')[0]);
                    const channelTags = [];
                    if (info.categories && Array.isArray(info.categories)) {
                        channelTags.push(...info.categories);
                    }
                    if (info.uploader) channelTags.push(info.uploader);
                    if (info.channel && info.channel !== info.uploader) channelTags.push(info.channel);

                    const metadata = {
                        title: info.title || '',
                        description: info.description || 'No description provided.',
                        video_tags: info.tags || [],
                        channel_tags: Array.from(new Set(channelTags)).filter(Boolean),
                        channel: info.uploader || info.channel || '',
                        view_count: info.view_count || null,
                        duration_string: info.duration_string || ''
                    };
                    console.log(`[Server Metadata Fetched]: "${metadata.title}" (${metadata.video_tags.length} video tags, ${metadata.channel_tags.length} channel tags)`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, metadata }));
                } catch (e) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: 'Failed to parse video JSON' }));
                }
            });
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Subtitle & AI Speech Transcript Endpoint (Whisper AI + Voice Speaker Detection across YouTube/Twitch/Kick + Fast YouTube Captions)
    if (pathname === '/api/fetch-transcript' && req.method === 'POST') {
        if (activeTranscriptJobs >= MAX_CONCURRENT_TRANSCRIPTS) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' });
            return res.end(JSON.stringify({ error: 'Transcript server is busy right now. Try again shortly.' }));
        }

        readJsonBody(req).then(({ url, start, end, full, engine, detectSpeakers, language, title }) => {
            if (!url || !isSafePublicHttpUrl(String(url))) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Valid public http(s) URL required' }));
            }
            const safeUrl = String(url).trim();
            const safeStart = start ? String(start).trim() : '';
            const safeEnd = end ? String(end).trim() : '';
            if (safeStart && !/^[0-9:.]{1,20}$/.test(safeStart)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Invalid start timestamp' }));
            }
            if (safeEnd && safeEnd.toLowerCase() !== 'full' && !/^[0-9:.]{1,20}$/.test(safeEnd)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Invalid end timestamp' }));
            }

            activeTranscriptJobs += 1;
            let transcriptSlotReleased = false;
            const releaseTranscriptSlot = () => {
                if (!transcriptSlotReleased) {
                    transcriptSlotReleased = true;
                    activeTranscriptJobs = Math.max(0, activeTranscriptJobs - 1);
                }
            };

            const lowerUrl = safeUrl.toLowerCase();
            const isYouTube = urlHostMatches(safeUrl, ['youtube.com', 'youtu.be']);
            const isTwitch = urlHostMatches(safeUrl, ['twitch.tv']);
            const isKick = urlHostMatches(safeUrl, ['kick.com']);
            const platform = isYouTube
                ? 'youtube'
                : (isTwitch
                    ? ((lowerUrl.includes('clips.twitch.tv/') || lowerUrl.includes('/clip/')) ? 'twitch_clip' : (/twitch\.tv\/videos\/\d+/i.test(safeUrl) ? 'twitch_vod' : 'twitch'))
                    : (isKick
                        ? ((lowerUrl.includes('/clips/') || lowerUrl.includes('clip=')) ? 'kick_clip' : ((lowerUrl.includes('/video/') || lowerUrl.includes('/videos/') || lowerUrl.includes('video=')) ? 'kick_vod' : 'kick'))
                        : 'other'));

            const chosenEngine = (engine === 'captions' && isYouTube) ? 'captions' : 'whisper';
            const wantSpeakers = detectSpeakers !== false;
            const chosenLang = (language === 'auto') ? 'auto' : 'en';

            console.log(`[Server Transcript Request]: ${safeUrl} (Platform: ${platform}, Engine: ${chosenEngine}, Speakers: ${wantSpeakers}, Lang: ${chosenLang}, Range: ${safeStart || '00:00:00'} - ${safeEnd || (full ? 'Full' : 'Default')})`);

            const rangeStartSec = safeStart ? parseTimestampToSeconds(safeStart) : 0;
            const rangeEndSec = (safeEnd && safeEnd.toLowerCase() !== 'full') ? parseTimestampToSeconds(safeEnd) : 0;
            const hasRange = Boolean(!full && rangeEndSec > rangeStartSec);

            let clientAborted = false;
            let activeChild = null;
            let headersSent = false;

            const ensureNdjsonHeaders = () => {
                if (!headersSent && !res.headersSent) {
                    headersSent = true;
                    res.writeHead(200, {
                        'Content-Type': 'application/x-ndjson; charset=utf-8',
                        'Cache-Control': 'no-cache, no-transform',
                        'Connection': 'keep-alive',
                        'X-Accel-Buffering': 'no'
                    });
                }
            };

            const writeEvent = (obj) => {
                if (clientAborted || res.writableEnded) return;
                ensureNdjsonHeaders();
                res.write(JSON.stringify(obj) + '\n');
            };

            const finishStream = (obj) => {
                releaseTranscriptSlot();
                if (clientAborted || res.writableEnded) return;
                if (obj) writeEvent(obj);
                res.end();
            };

            res.on('close', () => {
                releaseTranscriptSlot();
                if (!res.writableFinished) {
                    clientAborted = true;
                    if (activeChild && !activeChild.killed) {
                        try { activeChild.kill('SIGTERM'); } catch (e) {}
                    }
                }
            });

            const parseYouTubeVtt = (subOut) => {
                const fmtVttSec = (s) => {
                    const tot = Math.max(0, Math.floor(s));
                    const h = Math.floor(tot / 3600);
                    const m = Math.floor((tot % 3600) / 60);
                    const sec = tot % 60;
                    return h > 0
                        ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
                        : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
                };
                const decodeEntities = (str) => str
                    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
                    .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ');

                const rawCues = [];
                const recentLines = []; // rolling window of last 3 lines (avoids dropping repeated words later in the video!)
                const blocks = subOut.split(/\r?\n\r?\n+/);

                for (const blk of blocks) {
                    const blkLines = blk.split(/\r?\n/);
                    const timeLineIdx = blkLines.findIndex(l => l.includes('-->'));
                    if (timeLineIdx === -1) continue;
                    const tm = blkLines[timeLineIdx].match(/([0-9:.]+)\s+-->\s+([0-9:.]+)/);
                    if (!tm) continue;
                    const sSec = parseTimestampToSeconds(tm[1].split('.')[0]);
                    const eSec = parseTimestampToSeconds(tm[2].split('.')[0]);
                    const rawDur = parseFloat(tm[2].split(':').pop()) - parseFloat(tm[1].split(':').pop());
                    if (eSec === sSec && Math.abs(rawDur) < 0.05) continue; // skip 10ms VTT scroll snapshots
                    if (hasRange && (eSec < rangeStartSec || sSec > rangeEndSec)) continue;

                    const freshParts = [];
                    for (const rawLine of blkLines.slice(timeLineIdx + 1)) {
                        const cleanLine = decodeEntities(rawLine.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
                        if (!cleanLine) continue;
                        if (recentLines.includes(cleanLine)) continue;
                        recentLines.push(cleanLine);
                        if (recentLines.length > 3) recentLines.shift();
                        freshParts.push(cleanLine);
                    }

                    const cueText = freshParts.join(' ').trim();
                    if (cueText) {
                        rawCues.push({ startSec: sSec, endSec: Math.max(sSec, eSec), text: cueText });
                    }
                }

                // Parse speaker turns from >> markers, dialogue dashes (- ), and explicit Name: prefixes
                let activeSpeaker = 1;
                let hadSpeakerCues = false;
                const namedSpeakerMap = new Map();
                const idToLabel = new Map([[1, 'Speaker 1']]);
                let nextNamedId = 1;

                const parsedTurns = [];
                for (const cue of rawCues) {
                    let txt = cue.text;
                    let explicitSwitch = false;

                    // Check explicit "NAME: dialogue" or "[Name]: dialogue"
                    const namedMatch = txt.match(/^(?:\[([A-Za-z][A-Za-z0-9 .'-]{1,22})\]|([A-Z][A-Za-z0-9 .'-]{1,20})):\s+(.+)$/);
                    if (namedMatch) {
                        const rawName = (namedMatch[1] || namedMatch[2] || '').trim();
                        const bodyTxt = namedMatch[3].trim();
                        if (rawName && bodyTxt && !/^(https?|note|music|sfx)$/i.test(rawName)) {
                            const key = rawName.toLowerCase();
                            if (!namedSpeakerMap.has(key)) {
                                const assigned = Math.min(6, nextNamedId++);
                                namedSpeakerMap.set(key, assigned);
                                idToLabel.set(assigned, rawName);
                            }
                            activeSpeaker = namedSpeakerMap.get(key);
                            txt = bodyTxt;
                            hadSpeakerCues = true;
                            explicitSwitch = true;
                        }
                    } else if (/^>>+\s*/.test(txt) || /^-\s+/.test(txt)) {
                        txt = txt.replace(/^(?:>>+|-)\s*/, '').trim();
                        if (parsedTurns.length > 0 && wantSpeakers) {
                            activeSpeaker = activeSpeaker === 1 ? 2 : 1;
                            idToLabel.set(activeSpeaker, `Speaker ${activeSpeaker}`);
                            hadSpeakerCues = true;
                            explicitSwitch = true;
                        }
                    } else if (/\s>>+\s/.test(txt) && wantSpeakers) {
                        // Split mid-cue YouTube >> speaker switch into two turns
                        const splitParts = txt.split(/\s*>>+\s*/).map(p => p.trim()).filter(Boolean);
                        splitParts.forEach((part, idx) => {
                            if (idx > 0) {
                                activeSpeaker = activeSpeaker === 1 ? 2 : 1;
                                idToLabel.set(activeSpeaker, `Speaker ${activeSpeaker}`);
                                hadSpeakerCues = true;
                            }
                            parsedTurns.push({
                                startSec: cue.startSec,
                                endSec: cue.endSec,
                                speaker: activeSpeaker,
                                speakerLabel: idToLabel.get(activeSpeaker) || `Speaker ${activeSpeaker}`,
                                text: part,
                                forceBreak: idx > 0
                            });
                        });
                        continue;
                    }

                    if (!txt) continue;
                    parsedTurns.push({
                        startSec: cue.startSec,
                        endSec: cue.endSec,
                        speaker: wantSpeakers ? activeSpeaker : 1,
                        speakerLabel: wantSpeakers ? (idToLabel.get(activeSpeaker) || `Speaker ${activeSpeaker}`) : 'Speaker 1',
                        text: txt,
                        forceBreak: explicitSwitch
                    });
                }

                // Merge tiny rolling same-speaker fragments into readable sentence rows
                const merged = [];
                for (const turn of parsedTurns) {
                    const prev = merged[merged.length - 1];
                    const gap = prev ? (turn.startSec - prev.endSec) : 99;
                    const combDur = prev ? (turn.endSec - prev.startSec) : 99;
                    const combLen = prev ? (prev.text.length + 1 + turn.text.length) : 999;
                    if (prev && !turn.forceBreak && prev.speaker === turn.speaker && gap <= 1.0 && combDur <= 7.5 && combLen <= 210) {
                        prev.endSec = Math.max(prev.endSec, turn.endSec);
                        prev.text = `${prev.text} ${turn.text}`.trim();
                    } else {
                        merged.push({ ...turn });
                    }
                }

                const speakerStats = new Map();
                const segments = [];
                const cleanLines = [];

                for (const m of merged) {
                    const sStr = fmtVttSec(m.startSec);
                    const eStr = fmtVttSec(Math.max(m.startSec, m.endSec));
                    const dur = Math.max(0.5, m.endSec - m.startSec);
                    const spk = m.speaker || 1;
                    const label = m.speakerLabel || `Speaker ${spk}`;

                    if (!speakerStats.has(spk)) {
                        speakerStats.set(spk, { id: spk, label, count: 0, durationSec: 0 });
                    }
                    const st = speakerStats.get(spk);
                    st.count += 1;
                    st.durationSec += dur;

                    segments.push({
                        start: sStr,
                        end: eStr,
                        startSec: m.startSec,
                        endSec: m.endSec,
                        speaker: spk,
                        speakerLabel: label,
                        text: m.text
                    });
                    cleanLines.push(wantSpeakers ? `[${sStr} - ${eStr}] [${label}] ${m.text}` : `[${sStr} - ${eStr}] ${m.text}`);
                }

                const totalDur = Array.from(speakerStats.values()).reduce((acc, v) => acc + v.durationSec, 0) || 1;
                const speakers = Array.from(speakerStats.values())
                    .sort((a, b) => a.id - b.id)
                    .map(v => ({
                        id: v.id,
                        label: v.label,
                        count: v.count,
                        durationSec: Number(v.durationSec.toFixed(1)),
                        share: Math.round((v.durationSec / totalDur) * 100)
                    }));

                return {
                    transcript: cleanLines.join('\n'),
                    segments,
                    speakers,
                    speakerCount: speakers.length,
                    hadSpeakerCues
                };
            };

            const extractYouTubeCaptions = ({ fallbackToWhisper = false, fallbackNotice = null } = {}) => {
                writeEvent({
                    type: 'progress',
                    percent: 15,
                    status: 'Fetching YouTube timed captions...',
                    speed: 'Instant Subs',
                    eta: '~2s'
                });

                const subDir = path.join(DOWNLOADS_DIR, `.sub_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`);
                fs.mkdirSync(subDir, { recursive: true });
                const subOutTpl = path.join(subDir, 'sub').replace(/\\/g, '/');
                const subLangFlag = chosenLang === 'auto' ? 'all' : 'en.*,en';
                const subArgs = [
                    ...getBaseYtdlpArgs(safeUrl),
                    '--write-sub', '--write-auto-sub', '--sub-format', 'vtt',
                    '--sub-lang', subLangFlag, '--skip-download',
                    '-o', subOutTpl, '--', safeUrl
                ];
                const subUsedCookies = subArgs.includes('--cookies');

                activeChild = execFile('yt-dlp', subArgs, { shell: false, maxBuffer: 1024 * 1024 * 15, windowsHide: true, timeout: 45000 }, (error, stdout, stderr) => {
                    activeChild = null;
                    let subOut = '';
                    try {
                        if (fs.existsSync(subDir)) {
                            const vttFiles = fs.readdirSync(subDir).filter(f => f.toLowerCase().endsWith('.vtt')).sort((a, b) => a.length - b.length);
                            if (vttFiles.length > 0) {
                                subOut = fs.readFileSync(path.join(subDir, vttFiles[0]), 'utf8').trim();
                            }
                        }
                    } catch (e) {
                    } finally {
                        try { fs.rmSync(subDir, { recursive: true, force: true }); } catch (e) {}
                    }

                    if (clientAborted || res.writableEnded) return;

                    const errOut = (stderr || '').trim();
                    const hasSubtitleCues = subOut.includes('-->') || subOut.startsWith('WEBVTT');

                    if (hasSubtitleCues) {
                        const parsed = parseYouTubeVtt(subOut);
                        if (parsed.segments.length > 0) {
                            if (subUsedCookies) cookiesRejectedByYouTube = false;
                            console.log(`[Server YouTube Captions Extracted]: ${parsed.segments.length} lines (${parsed.speakerCount} speakers, cues=${parsed.hadSpeakerCues})`);
                            writeEvent({
                                type: 'progress',
                                percent: 100,
                                status: 'Subtitles Extracted',
                                speed: 'Instant',
                                eta: '0s'
                            });
                            let notice = fallbackNotice;
                            if (!notice && wantSpeakers && !parsed.hadSpeakerCues) {
                                notice = 'Instant YouTube captions do not contain voice audio — switch engine to "Whisper AI + Speakers" to separate speakers by voice.';
                            }
                            return finishStream({
                                type: 'result',
                                success: true,
                                transcript: parsed.transcript,
                                segments: parsed.segments,
                                speakers: parsed.speakers,
                                speakerCount: parsed.speakerCount,
                                platform: 'youtube',
                                source: 'youtube-autosub',
                                notice
                            });
                        }
                    }

                    if (!hasSubtitleCues && /not a bot|Sign in to confirm|cookies are no longer valid/i.test(errOut)) {
                        if (subUsedCookies) cookiesRejectedByYouTube = true;
                        const lastErrLine = errOut.split(/[\r\n]+/).filter(Boolean).slice(-1)[0] || errOut.slice(0, 220);
                        console.warn(`[Server Transcript Bot Gate]: ${lastErrLine}`);
                        if (!fallbackToWhisper) {
                            return finishStream({
                                type: 'result',
                                success: false,
                                error: 'YouTube blocked this cloud IP ("Sign in to confirm you\'re not a bot"). Click Cookies (top right) to upload fresh YouTube cookies, then retry.'
                            });
                        }
                    }

                    if (fallbackToWhisper) {
                        runWhisperTranscription({ fallbackToCaptions: false });
                    } else {
                        finishStream({
                            type: 'result',
                            success: false,
                            error: 'No captions or audio stream could be extracted for this video.'
                        });
                    }
                });
            };

            function runWhisperTranscription({ fallbackToCaptions = false } = {}) {
                console.log(`[Server Running Local Whisper AI]: ${safeUrl} (platform=${platform}, speakers=${wantSpeakers}, lang=${chosenLang})`);
                const pyArgs = [path.join(__dirname, 'transcribe_whisper.py'), safeUrl, '--language', chosenLang];
                if (safeStart) pyArgs.push('--start', safeStart);
                if (safeEnd) pyArgs.push('--end', safeEnd);
                if (full) pyArgs.push('--full');
                if (!wantSpeakers) pyArgs.push('--no-speakers');
                if (title && String(title).trim()) pyArgs.push('--title', String(title).trim().slice(0, 140));

                writeEvent({
                    type: 'progress',
                    percent: 5,
                    status: 'Connecting to media stream...',
                    speed: 'Connecting...',
                    eta: '--'
                });

                const child = spawn(PYTHON_BIN, pyArgs, { windowsHide: true });
                activeChild = child;
                let stdoutData = '';
                let stderrData = '';

                child.stderr.on('data', data => {
                    const text = data.toString();
                    stderrData += text;
                    const lines = text.split(/[\r\n]+/);
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed) continue;
                        const match = trimmed.match(/\[WHISPER_PROGRESS:\s*([0-9.]+)%\s*\|\s*(.*?)\]/);
                        if (match) {
                            const percent = parseFloat(match[1]);
                            const status = match[2];
                            writeEvent({
                                type: 'progress',
                                percent,
                                status,
                                speed: percent >= 88 ? 'Speaker AI' : 'Whisper AI',
                                eta: `${Math.max(1, Math.round(100 - percent))}% left`
                            });
                        }
                    }
                });

                child.stdout.on('data', data => {
                    stdoutData += data.toString();
                });

                child.on('close', () => {
                    activeChild = null;
                    if (clientAborted || res.writableEnded) return;

                    if (stdoutData.trim()) {
                        try {
                            const result = JSON.parse(stdoutData.trim());
                            if (result.cookiesRejected) cookiesRejectedByYouTube = true;
                            if (result.success) {
                                if (isYouTube && !result.cookiesRejected && getCookiesFlag(url)) {
                                    cookiesRejectedByYouTube = false;
                                }
                                console.log(`[Server Whisper Success]: ${result.segments?.length || 0} turns, ${result.speakerCount || 1} speaker(s), model=${result.model || 'whisper'}, lang=${result.language || 'en'}`);
                                return finishStream({
                                    type: 'result',
                                    success: true,
                                    transcript: result.transcript,
                                    segments: result.segments || [],
                                    speakers: result.speakers || [],
                                    speakerCount: typeof result.speakerCount === 'number' ? result.speakerCount : 0,
                                    language: result.language,
                                    model: result.model,
                                    platform: result.platform || platform,
                                    source: result.source || 'whisper-ai',
                                    notice: result.notice
                                });
                            } else if (result.error) {
                                console.error(`[Server Whisper Reported Error]: ${result.error}`);
                                if (fallbackToCaptions && isYouTube) {
                                    writeEvent({
                                        type: 'progress',
                                        percent: 12,
                                        status: 'Audio stream restricted — falling back to YouTube captions...',
                                        speed: 'Fallback',
                                        eta: '~2s'
                                    });
                                    return extractYouTubeCaptions({
                                        fallbackToWhisper: false,
                                        fallbackNotice: 'YouTube audio stream was restricted; loaded YouTube timed captions instead.'
                                    });
                                }
                                return finishStream({ type: 'result', success: false, error: result.error });
                            }
                        } catch (e) {
                            // Fall through to standard error handler
                        }
                    }

                    const errMsg = (stderrData || 'Whisper transcription failed').trim();
                    console.error(`[Server Whisper Error]: ${errMsg}`);
                    if (fallbackToCaptions && isYouTube) {
                        return extractYouTubeCaptions({
                            fallbackToWhisper: false,
                            fallbackNotice: 'Loaded YouTube timed captions (Whisper audio fallback).'
                        });
                    }
                    finishStream({ type: 'result', success: false, error: errMsg });
                });

                child.on('error', err => {
                    activeChild = null;
                    console.error(`[Server Whisper Spawn Error]: ${err.message}`);
                    finishStream({ type: 'result', success: false, error: err.message });
                });
            }

            if (chosenEngine === 'captions') {
                extractYouTubeCaptions({ fallbackToWhisper: true });
            } else {
                runWhisperTranscription({ fallbackToCaptions: isYouTube });
            }
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Title Fetching Endpoint
    if (pathname === '/api/fetch-title' && req.method === 'POST') {
        readJsonBody(req).then(({ url }) => {
            if (!url || !isSafePublicHttpUrl(String(url))) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Valid public http(s) URL required' }));
            }

                const cleanTitleUrl = String(url).trim();
                console.log(`[Server Fetching Title]: ${cleanTitleUrl}`);
                const isYouTube = urlHostMatches(cleanTitleUrl, ['youtube.com', 'youtu.be']);

                // For YouTube, use public oEmbed API first - instantaneous (20ms) and NEVER blocked by bot checks
                if (isYouTube) {
                    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(cleanTitleUrl)}&format=json`;
                    fetchWithRedirects(oembedUrl)
                        .then(resp => {
                            if (resp.statusCode === 200 && resp.body) {
                                try {
                                    const parsed = JSON.parse(resp.body);
                                    if (parsed.title) {
                                        console.log(`[Server Title Fetched via oEmbed]: "${parsed.title}"`);
                                        res.writeHead(200, { 'Content-Type': 'application/json' });
                                        return res.end(JSON.stringify({ success: true, title: parsed.title, author: parsed.author_name }));
                                    }
                                } catch (e) {}
                            }
                            // For Twitch VODs, use instant GQL (25ms) to get both Title & total Duration for the timeline
                const twitchVodMatch = cleanTitleUrl.match(/twitch\.tv\/videos\/(\d{6,})/i);
                if (twitchVodMatch && twitchVodMatch[1]) {
                    const vodId = twitchVodMatch[1];
                    const payload = JSON.stringify({
                        query: `query { video(id: "${vodId}") { title, lengthSeconds } }`
                    });
                    const reqGql = https.request('https://gql.twitch.tv/gql', {
                        method: 'POST',
                        headers: {
                            'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                            'Content-Type': 'application/json',
                            'Content-Length': Buffer.byteLength(payload)
                        },
                        timeout: 6000
                    }, gqlRes => {
                        let dataStr = '';
                        gqlRes.on('data', chunk => dataStr += chunk);
                        gqlRes.on('end', () => {
                            try {
                                const parsed = JSON.parse(dataStr);
                                const video = parsed?.data?.video;
                                if (video && video.title) {
                                    console.log(`[Server Twitch VOD Title Fetched via GQL]: "${video.title}" (${video.lengthSeconds || 0}s)`);
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    return res.end(JSON.stringify({
                                        success: true,
                                        title: video.title,
                                        duration: Number(video.lengthSeconds) || 0
                                    }));
                                }
                            } catch (e) {}
                            runYtdlpTitleFetch();
                        });
                    });
                    reqGql.on('error', () => runYtdlpTitleFetch());
                    reqGql.on('timeout', () => { reqGql.destroy(); runYtdlpTitleFetch(); });
                    reqGql.write(payload);
                    reqGql.end();
                    return;
                }

                runYtdlpTitleFetch();
                        })
                        .catch(() => runYtdlpTitleFetch());
                    return;
                }

                // For Twitch VODs, use instant GQL (25ms) to get both Title & total Duration for the timeline
                const twitchVodMatch = cleanTitleUrl.match(/twitch\.tv\/videos\/(\d{6,})/i);
                if (twitchVodMatch && twitchVodMatch[1]) {
                    const vodId = twitchVodMatch[1];
                    const payload = JSON.stringify({
                        query: `query { video(id: "${vodId}") { title, lengthSeconds } }`
                    });
                    const reqGql = https.request('https://gql.twitch.tv/gql', {
                        method: 'POST',
                        headers: {
                            'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
                            'Content-Type': 'application/json',
                            'Content-Length': Buffer.byteLength(payload)
                        },
                        timeout: 6000
                    }, gqlRes => {
                        let dataStr = '';
                        gqlRes.on('data', chunk => dataStr += chunk);
                        gqlRes.on('end', () => {
                            try {
                                const parsed = JSON.parse(dataStr);
                                const video = parsed?.data?.video;
                                if (video && video.title) {
                                    console.log(`[Server Twitch VOD Title Fetched via GQL]: "${video.title}" (${video.lengthSeconds || 0}s)`);
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    return res.end(JSON.stringify({
                                        success: true,
                                        title: video.title,
                                        duration: Number(video.lengthSeconds) || 0
                                    }));
                                }
                            } catch (e) {}
                            runYtdlpTitleFetch();
                        });
                    });
                    reqGql.on('error', () => runYtdlpTitleFetch());
                    reqGql.on('timeout', () => { reqGql.destroy(); runYtdlpTitleFetch(); });
                    reqGql.write(payload);
                    reqGql.end();
                    return;
                }

                runYtdlpTitleFetch();

                function runYtdlpTitleFetch() {
                    const titleArgs = [
                        ...getBaseYtdlpArgs(cleanTitleUrl),
                        '--no-playlist', '--print', 'title', '--no-warnings',
                        '--', cleanTitleUrl
                    ];

                    execFile('yt-dlp', titleArgs, { shell: false, maxBuffer: 1024 * 1024 * 5, windowsHide: true, timeout: 30000 }, (error, stdout, stderr) => {
                        if (error || !stdout || !stdout.trim()) {
                            const errDetail = (stderr || error?.message || 'No title returned').trim();
                            if (urlHostMatches(cleanTitleUrl, ['kick.com']) && /\/videos?\//i.test(cleanTitleUrl)) {
                                return fetchKickPageMeta(cleanTitleUrl).then(meta => {
                                    if (meta && meta.title) {
                                        console.log(`[Server Kick VOD Title Fetched via Page]: "${meta.title}"`);
                                        res.writeHead(200, { 'Content-Type': 'application/json' });
                                        return res.end(JSON.stringify({ success: true, title: meta.title }));
                                    }
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, error: errDetail }));
                                }).catch(() => {
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, error: errDetail }));
                                });
                            }
                            console.error(`[Server Fetch Title Error]: ${errDetail}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            return res.end(JSON.stringify({ success: false, error: errDetail }));
                        }
                        const title = stdout.trim().split(/[\r\n]+/)[0].trim();
                        console.log(`[Server Title Fetched]: "${title}"`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, title }));
                    });
                }
        }).catch(err => {
            if (!res.headersSent) {
                res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message || 'Invalid payload' }));
            }
        });
        return;
    }

    // API Cookies Status Endpoint
    if (pathname === '/api/cookies-status' && req.method === 'GET') {
        const cookiesPath = path.join(__dirname, 'cookies.txt');
        const exists = fs.existsSync(cookiesPath);
        let size = 0;
        let lineCount = 0;
        if (exists) {
            try {
                const stat = fs.statSync(cookiesPath);
                size = stat.size;
                const txt = fs.readFileSync(cookiesPath, 'utf8');
                lineCount = txt.split('\n').filter(l => l.trim() && !l.startsWith('#')).length;
            } catch (e) {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
            success: true,
            hasCookies: exists && size > 10,
            size,
            lineCount,
            disabled: cookiesDisabled,
            rejected: cookiesRejectedByYouTube,
            hasEnv: Boolean(process.env.YOUTUBE_COOKIES)
        }));
    }

    // API Upload / Update Cookies Endpoint (Admin-only on cloud: requires ULT_API_SECRET or localhost)
    if (pathname === '/api/upload-cookies' && req.method === 'POST') {
        if (!isLocalClient(req) && !hasValidApiSecret(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                success: false,
                error: 'Unauthorized: Cookie management is restricted to server admins on cloud hosts (update YOUTUBE_COOKIES in Render or send X-API-Key).'
            }));
        }
        readJsonBody(req).then(({ cookies, action }) => {
            const cookiesPath = path.join(__dirname, 'cookies.txt');
            const resetYouTubeCookieCaches = () => {
                cookiesRejectedByYouTube = false;
                ytStreamCache.clear();
                ytStoryboardCache.clear();
                ytFrameResultCache.clear();
                ytChannelMetaCache.clear();
            };

            if (action === 'clear') {
                cookiesDisabled = true;
                resetYouTubeCookieCaches();
                if (fs.existsSync(cookiesPath)) {
                    try { fs.unlinkSync(cookiesPath); } catch (e) {}
                }
                console.log('[Cookies] Cleared & disabled cookies via web UI');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true, message: 'Cookies cleared & disabled' }));
            }

            if (action === 'toggle') {
                cookiesDisabled = !cookiesDisabled;
                resetYouTubeCookieCaches();
                console.log(`[Cookies] Toggled cookies: ${cookiesDisabled ? 'DISABLED' : 'ENABLED'}`);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: true, disabled: cookiesDisabled }));
            }

            if (!cookies || typeof cookies !== 'string' || cookies.trim().length < 10) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'Valid cookies text required' }));
            }

            const cleanCookies = cookies.trim();
            fs.writeFileSync(cookiesPath, cleanCookies, 'utf8');
            cookiesDisabled = false;
            resetYouTubeCookieCaches();
            console.log(`[Cookies] Saved new cookies.txt (${cleanCookies.length} bytes) via web UI`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: `Successfully saved cookies (${cleanCookies.length} bytes)` }));
        }).catch(err => {
            res.writeHead(err.statusCode || 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: err.message || 'Invalid payload' }));
        });
        return;
    }

    // API Select Folder Endpoint (Opens Native Windows Folder Dialog Box on Windows)
    if (pathname === '/api/select-folder' && req.method === 'POST') {
        if (process.platform !== 'win32' || !isLocalClient(req)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, isCloud: true, error: 'Cloud server mode' }));
        }

        console.log('[Server Opening Windows Folder Dialog...]');
        const psScript = "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select Output Destination Folder'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }";

        execFile('powershell', ['-NoProfile', '-Command', psScript], { shell: false, maxBuffer: 1024 * 1024 * 2, windowsHide: false, timeout: 60000 }, (error, stdout) => {
            if (error || !stdout || !stdout.trim()) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'Folder selection canceled or unavailable' }));
            }
            const selectedPath = stdout.trim().split(/[\r\n]+/)[0].trim();
            console.log(`[Server Folder Selected]: "${selectedPath}"`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, folderPath: selectedPath }));
        });
        return;
    }

    // API Select File Endpoint (Opens Native Windows File Dialog Box on Windows)
    if (pathname === '/api/select-file' && req.method === 'POST') {
        if (process.platform !== 'win32' || !isLocalClient(req)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, isCloud: true, error: 'Cloud server mode' }));
        }

        console.log('[Server Opening Windows File Dialog...]');
        const psScript = "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.OpenFileDialog; $f.Filter = 'Media Files (*.mkv;*.mov;*.avi;*.webm;*.flv;*.mp4;*.wmv)|*.mkv;*.mov;*.avi;*.webm;*.flv;*.mp4;*.wmv|All Files (*.*)|*.*'; $f.Title = 'Select Video File to Convert'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.FileName }";

        execFile('powershell', ['-NoProfile', '-Command', psScript], { shell: false, maxBuffer: 1024 * 1024 * 2, windowsHide: false, timeout: 60000 }, (error, stdout) => {
            if (error || !stdout || !stdout.trim()) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ success: false, error: 'File selection canceled or unavailable' }));
            }
            const selectedPath = stdout.trim().split(/[\r\n]+/)[0].trim();
            console.log(`[Server File Selected]: "${selectedPath}"`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, filePath: selectedPath }));
        });
        return;
    }

    // --- Unsloth Studio Local & Cloud Tunnel AI Image Reference & Edit Proxy ---
    if (pathname.startsWith('/api/unsloth/') && req.method === 'POST') {
        const resolveUnslothBaseUrl = (rawUrl) => {
            const envDefault = String(process.env.UNSLOTH_URL || '').trim().replace(/\/+$/, '');
            let trimmedRaw = String(rawUrl || '').trim().replace(/\/+$/, '');

            // On Render/cloud deployments, treat empty or default localhost input as "use UNSLOTH_URL env var" if configured
            const isDefaultLocal = !trimmedRaw || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(trimmedRaw);
            if (IS_CLOUD && isDefaultLocal && envDefault) {
                trimmedRaw = envDefault;
            }

            const candidate = trimmedRaw || envDefault || 'http://127.0.0.1:8888';
            if (!candidate || candidate.length > 512 || /[\s\r\n\0]/.test(candidate)) {
                throw Object.assign(new Error('Invalid Unsloth Studio URL.'), { statusCode: 400 });
            }
            let parsed;
            try {
                parsed = new URL(candidate);
            } catch {
                throw Object.assign(new Error('Invalid Unsloth Studio URL format. Example: https://your-tunnel.trycloudflare.com'), { statusCode: 400 });
            }
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw Object.assign(new Error('Unsloth URL must start with http:// or https://'), { statusCode: 400 });
            }
            if (parsed.username || parsed.password) {
                throw Object.assign(new Error('Do not embed credentials in the Unsloth URL.'), { statusCode: 400 });
            }
            const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
            const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
            const matchesEnv = Boolean(envDefault) && candidate === envDefault;
            const isTrustedLocal = !IS_CLOUD && isLocalClient(req);

            if (isLoopback) {
                if (!isTrustedLocal && !matchesEnv) {
                    throw Object.assign(
                        new Error('Deployed cloud mode cannot reach your PC\'s localhost (127.0.0.1). In Unsloth Studio → API tab, click Global HTTPS → Start, then paste the https://...trycloudflare.com URL into the Unsloth Studio URL box.'),
                        { statusCode: 403, needsTunnel: true }
                    );
                }
            } else if (isPrivateOrLocalHostname(host)) {
                if (!matchesEnv && !(isTrustedLocal && hasValidApiSecret(req))) {
                    throw Object.assign(
                        new Error('Private network Unsloth URLs must be configured via UNSLOTH_URL on the server.'),
                        { statusCode: 403 }
                    );
                }
            } else if (parsed.protocol !== 'https:' && !matchesEnv) {
                throw Object.assign(
                    new Error('Remote Unsloth Studio URLs must use HTTPS (e.g. Cloudflare Tunnel https://...trycloudflare.com).'),
                    { statusCode: 400 }
                );
            }
            return `${parsed.protocol}//${parsed.host}`;
        };

        const resolveUnslothToken = (bodyToken) => {
            const headerTok = String(req.headers['x-unsloth-token'] || '').trim();
            const bodyTok = String(bodyToken || '').trim();
            const envTok = String(process.env.UNSLOTH_API_KEY || '').trim();
            const chosen = headerTok || bodyTok || envTok;
            return chosen.replace(/^bearer\s+/i, '').trim();
        };

        const extractFastApiError = (payload, fallback) => {
            if (!payload) return fallback;
            if (typeof payload === 'string') return payload.slice(0, 400);
            if (typeof payload.detail === 'string') return payload.detail;
            if (Array.isArray(payload.detail) && payload.detail.length) {
                return payload.detail.map(d => {
                    const loc = Array.isArray(d.loc) ? d.loc.filter(Boolean).join('.') : '';
                    return loc ? `${loc}: ${d.msg || JSON.stringify(d)}` : (d.msg || JSON.stringify(d));
                }).join('; ');
            }
            if (typeof payload.error === 'string') return payload.error;
            if (typeof payload.message === 'string') return payload.message;
            return fallback;
        };

        const unslothJson = async (baseUrl, apiPath, { method = 'GET', token = '', body = null, timeoutMs = 15000 } = {}) => {
            const headers = { 'Accept': 'application/json' };
            if (token) headers['Authorization'] = `Bearer ${token}`;
            if (body !== null) headers['Content-Type'] = 'application/json';
            const resp = await fetch(`${baseUrl}${apiPath}`, {
                method,
                headers,
                body: body !== null ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(timeoutMs)
            });
            const rawText = await resp.text();
            let parsed = null;
            try { parsed = rawText ? JSON.parse(rawText) : null; } catch {}
            return { ok: resp.ok, status: resp.status, data: parsed, rawText };
        };

        const fetchUnslothGalleryImagesAsDataUrls = async (baseUrl, token, rawImages, fallbackMeta = {}) => {
            const outImages = [];
            for (const item of rawImages) {
                const imgPath = item.url || (item.id ? `/api/inference/images/gallery/${encodeURIComponent(item.id)}/file` : '');
                let dataUrl = '';
                if (imgPath) {
                    const fetchUrl = /^https?:\/\//i.test(imgPath) ? imgPath : `${baseUrl}${imgPath.startsWith('/') ? imgPath : '/' + imgPath}`;
                    const imgHeaders = token ? { 'Authorization': `Bearer ${token}` } : {};
                    const fileResp = await fetch(fetchUrl, { headers: imgHeaders, signal: AbortSignal.timeout(45000) });
                    if (fileResp.ok) {
                        const buf = Buffer.from(await fileResp.arrayBuffer());
                        const mime = String(fileResp.headers.get('content-type') || 'image/png').split(';')[0].trim();
                        dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
                    }
                }
                outImages.push({
                    id: item.id || '',
                    dataUrl,
                    width: item.width || fallbackMeta.width || 1024,
                    height: item.height || fallbackMeta.height || 1024,
                    seed: item.seed ?? null,
                    steps: item.steps ?? null,
                    guidance: item.guidance ?? null,
                    model: item.model || fallbackMeta.model || '',
                    workflow: item.workflow || fallbackMeta.workflow || 'reference',
                    prompt: item.prompt || fallbackMeta.prompt || '',
                    createdAt: item.created_at || Math.floor(Date.now() / 1000)
                });
            }
            return outImages;
        };

        const sendJson = (statusCode, payload) => {
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        };

        // 1. POST /api/unsloth/status
        if (pathname === '/api/unsloth/status') {
            readJsonBody(req, 64 * 1024).then(async (body) => {
                const serverHasEnvKey = Boolean(String(process.env.UNSLOTH_API_KEY || '').trim());
                const serverHasEnvUrl = Boolean(String(process.env.UNSLOTH_URL || '').trim());

                let baseUrl;
                try {
                    baseUrl = resolveUnslothBaseUrl(body.unslothUrl);
                } catch (urlErr) {
                    if (urlErr.needsTunnel) {
                        return sendJson(200, {
                            success: true,
                            reachable: false,
                            isCloud: IS_CLOUD,
                            needsTunnel: true,
                            serverHasEnvUrl,
                            serverHasEnvKey,
                            authenticated: false,
                            loaded: false,
                            error: urlErr.message
                        });
                    }
                    throw urlErr;
                }

                const token = resolveUnslothToken(body.apiKey);

                let health;
                try {
                    health = await unslothJson(baseUrl, '/api/health', { timeoutMs: 5000 });
                } catch (connErr) {
                    return sendJson(200, {
                        success: true,
                        reachable: false,
                        isCloud: IS_CLOUD,
                        needsTunnel: IS_CLOUD && !serverHasEnvUrl,
                        baseUrl,
                        authenticated: false,
                        serverHasEnvUrl,
                        serverHasEnvKey,
                        loaded: false,
                        error: `Cannot reach Unsloth Studio at ${baseUrl}. Make sure Unsloth Studio (and your Remote Access tunnel if on Render) is running.`
                    });
                }

                if (!health.ok) {
                    return sendJson(200, {
                        success: true,
                        reachable: false,
                        isCloud: IS_CLOUD,
                        baseUrl,
                        authenticated: false,
                        serverHasEnvUrl,
                        serverHasEnvKey,
                        loaded: false,
                        error: `Unsloth health check returned HTTP ${health.status}.`
                    });
                }

                let authInfo = null;
                try {
                    const ar = await unslothJson(baseUrl, '/api/auth/status', { timeoutMs: 4000 });
                    if (ar.ok) authInfo = ar.data;
                } catch {}

                const imgRes = await unslothJson(baseUrl, '/api/inference/images/status', { token, timeoutMs: 7000 });
                if (imgRes.status === 401 || imgRes.status === 403) {
                    return sendJson(200, {
                        success: true,
                        reachable: true,
                        isCloud: IS_CLOUD,
                        service: health.data?.service || 'Unsloth Studio',
                        baseUrl,
                        authenticated: false,
                        authRequired: true,
                        defaultUsername: authInfo?.default_username || 'unsloth',
                        serverHasEnvUrl,
                        serverHasEnvKey,
                        loaded: false,
                        error: token
                            ? 'Unsloth Studio rejected the token/API key (401). Paste a fresh API key from Unsloth Studio → Settings → API & Deploy, or sign in below.'
                            : 'Unsloth Studio is running! Connect by pasting an API key (Settings → API & Deploy) or signing in with your Unsloth Studio login.'
                    });
                }

                if (!imgRes.ok) {
                    return sendJson(200, {
                        success: true,
                        reachable: true,
                        isCloud: IS_CLOUD,
                        service: health.data?.service || 'Unsloth Studio',
                        baseUrl,
                        authenticated: false,
                        serverHasEnvUrl,
                        serverHasEnvKey,
                        loaded: false,
                        error: extractFastApiError(imgRes.data, `Unsloth images status returned HTTP ${imgRes.status}`)
                    });
                }

                const st = imgRes.data || {};
                return sendJson(200, {
                    success: true,
                    reachable: true,
                    isCloud: IS_CLOUD,
                    service: health.data?.service || 'Unsloth Studio',
                    baseUrl,
                    authenticated: true,
                    authRequired: false,
                    defaultUsername: authInfo?.default_username || 'unsloth',
                    serverHasEnvUrl,
                    serverHasEnvKey,
                    loaded: Boolean(st.loaded),
                    model: st.display_repo_id || st.repo_id || '',
                    repoId: st.repo_id || '',
                    family: st.family || '',
                    ggufVariant: st.gguf_variant || '',
                    ggufFilename: st.gguf_filename || '',
                    engine: st.engine || '',
                    device: st.device || '',
                    workflows: Array.isArray(st.workflows) ? st.workflows : [],
                    generationDefaults: st.generation_defaults || null,
                    supportsNegativePrompt: st.supports_negative_prompt !== false,
                    supportsGuidance: st.supports_guidance !== false,
                    supportsLivePreview: Boolean(st.supports_live_preview),
                    supportsPromptUpsampler: Boolean(st.supports_prompt_upsampler),
                    promptHint: st.prompt_hint || '',
                    error: ''
                });
            }).catch((err) => {
                sendJson(err.statusCode || 400, { success: false, error: err.message || 'Failed checking Unsloth Studio status' });
            });
            return;
        }

        // 2. POST /api/unsloth/login
        if (pathname === '/api/unsloth/login') {
            readJsonBody(req, 64 * 1024).then(async (body) => {
                const baseUrl = resolveUnslothBaseUrl(body.unslothUrl);
                const username = String(body.username || 'unsloth').trim();
                const password = String(body.password || '');
                if (!username || !password) {
                    return sendJson(400, { success: false, error: 'Username and password are required.' });
                }
                const loginRes = await unslothJson(baseUrl, '/api/auth/login', {
                    method: 'POST',
                    body: { username, password },
                    timeoutMs: 10000
                });
                if (!loginRes.ok || !loginRes.data?.access_token) {
                    return sendJson(loginRes.status || 401, {
                        success: false,
                        error: extractFastApiError(loginRes.data, `Unsloth login failed (HTTP ${loginRes.status}).`)
                    });
                }
                return sendJson(200, {
                    success: true,
                    accessToken: loginRes.data.access_token,
                    tokenType: loginRes.data.token_type || 'bearer'
                });
            }).catch((err) => {
                sendJson(err.statusCode || 500, { success: false, error: err.message || 'Unsloth login failed' });
            });
            return;
        }

        // 3. POST /api/unsloth/progress
        if (pathname === '/api/unsloth/progress') {
            readJsonBody(req, 64 * 1024).then(async (body) => {
                const baseUrl = resolveUnslothBaseUrl(body.unslothUrl);
                const token = resolveUnslothToken(body.apiKey);
                const prog = await unslothJson(baseUrl, '/api/inference/images/generate-progress', { token, timeoutMs: 4000 });
                if (!prog.ok) {
                    return sendJson(200, { success: false, active: false, status: prog.status });
                }
                return sendJson(200, { success: true, ...(prog.data || {}) });
            }).catch((err) => {
                sendJson(200, { success: false, active: false, error: err.message });
            });
            return;
        }

        // 4. POST /api/unsloth/cancel
        if (pathname === '/api/unsloth/cancel') {
            readJsonBody(req, 64 * 1024).then(async (body) => {
                const baseUrl = resolveUnslothBaseUrl(body.unslothUrl);
                const token = resolveUnslothToken(body.apiKey);
                const cancelRes = await unslothJson(baseUrl, '/api/inference/images/generate/cancel', {
                    method: 'POST',
                    token,
                    timeoutMs: 8000
                });
                return sendJson(200, {
                    success: cancelRes.ok,
                    ...(cancelRes.data || {})
                });
            }).catch((err) => {
                sendJson(err.statusCode || 500, { success: false, error: err.message || 'Failed to cancel generation' });
            });
            return;
        }

        // 5. POST /api/unsloth/generate (NDJSON streaming with live preview + Cloudflare 524/Render timeout recovery)
        if (pathname === '/api/unsloth/generate') {
            const maxBodyBytes = IS_CLOUD ? 18 * 1024 * 1024 : 45 * 1024 * 1024;
            readJsonBody(req, maxBodyBytes).then(async (body) => {
                const baseUrl = resolveUnslothBaseUrl(body.unslothUrl);
                const token = resolveUnslothToken(body.apiKey);
                const prompt = String(body.prompt || '').trim();
                if (!prompt) {
                    return sendJson(400, { success: false, error: 'Please describe what you want to generate.' });
                }

                // Inspect loaded model capabilities first so we pick the right workflow and fail fast before streaming
                let statusData = null;
                try {
                    const stRes = await unslothJson(baseUrl, '/api/inference/images/status', { token, timeoutMs: 8000 });
                    if (stRes.status === 401 || stRes.status === 403) {
                        return sendJson(401, {
                            success: false,
                            error: 'Unsloth Studio requires authentication. Paste your API key or sign in under Unsloth Connection.'
                        });
                    }
                    if (stRes.ok) statusData = stRes.data;
                } catch (e) {
                    return sendJson(502, {
                        success: false,
                        error: `Cannot reach Unsloth Studio at ${baseUrl}. Ensure Unsloth Studio (and its Remote Access tunnel if on Render) is running.`
                    });
                }

                if (statusData && !statusData.loaded) {
                    return sendJson(400, {
                        success: false,
                        error: `No image model is loaded in Unsloth Studio yet. Open Unsloth Studio → Images tab and load an image model (best for 8GB GPU: FLUX.2-klein-4B GGUF or Z-Image-Turbo GGUF), then click Generate again.`
                    });
                }

                const supportedWorkflows = Array.isArray(statusData?.workflows) ? statusData.workflows : [];
                const validDataUrl = (s) => typeof s === 'string' && /^data:image\/(png|jpeg|jpg|webp|bmp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s.trim());
                const primaryRef = validDataUrl(body.initImage) ? body.initImage.trim() : '';
                const extraRefs = Array.isArray(body.referenceImages)
                    ? body.referenceImages.filter(validDataUrl).map(s => s.trim()).slice(0, 9)
                    : [];

                const requestedWorkflow = String(body.workflow || 'auto').toLowerCase();
                let effectiveWorkflow = 'txt2img';
                let workflowNotice = '';

                if (primaryRef && requestedWorkflow !== 'txt2img') {
                    if (requestedWorkflow === 'auto') {
                        if (supportedWorkflows.includes('reference')) {
                            effectiveWorkflow = 'reference';
                        } else if (supportedWorkflows.includes('edit')) {
                            effectiveWorkflow = 'edit';
                        } else {
                            effectiveWorkflow = 'img2img';
                        }
                    } else if (requestedWorkflow === 'reference') {
                        if (!supportedWorkflows.length || supportedWorkflows.includes('reference')) {
                            effectiveWorkflow = 'reference';
                        } else if (supportedWorkflows.includes('edit')) {
                            effectiveWorkflow = 'edit';
                            workflowNotice = 'Loaded model does not expose a separate Reference mode — automatically switched to Edit workflow.';
                        } else {
                            effectiveWorkflow = 'img2img';
                            workflowNotice = 'Loaded model does not expose native Reference mode — automatically switched to Img2Img with Strength control.';
                        }
                    } else if (requestedWorkflow === 'edit') {
                        if (!supportedWorkflows.length || supportedWorkflows.includes('edit')) {
                            effectiveWorkflow = 'edit';
                        } else if (supportedWorkflows.includes('reference')) {
                            effectiveWorkflow = 'reference';
                            workflowNotice = 'Loaded model does not expose native Edit mode — automatically switched to Reference workflow.';
                        } else {
                            effectiveWorkflow = 'img2img';
                            workflowNotice = 'Loaded model does not expose native Edit mode — automatically switched to Img2Img with Strength control.';
                        }
                    } else {
                        effectiveWorkflow = 'img2img';
                    }
                }

                const clampDim = (val, fallback) => {
                    const n = parseInt(val, 10);
                    if (!Number.isFinite(n) || n < 256) return fallback;
                    const clamped = Math.min(2048, Math.max(256, n));
                    return Math.round(clamped / 16) * 16;
                };

                const width = clampDim(body.width, 1024);
                const height = clampDim(body.height, 1024);
                const batchSize = Math.min(4, Math.max(1, parseInt(body.batchSize, 10) || 1));

                const genPayload = {
                    prompt,
                    width,
                    height,
                    batch_size: batchSize,
                    live_preview: statusData?.supports_live_preview !== false
                };

                const neg = String(body.negativePrompt || '').trim();
                if (neg && statusData?.supports_negative_prompt !== false) {
                    genPayload.negative_prompt = neg;
                }

                if (body.steps !== null && body.steps !== undefined && String(body.steps).trim() !== '') {
                    const stNum = parseInt(body.steps, 10);
                    if (Number.isFinite(stNum) && stNum >= 1 && stNum <= 100) {
                        genPayload.steps = stNum;
                    }
                }

                if (body.guidance !== null && body.guidance !== undefined && String(body.guidance).trim() !== '' && statusData?.supports_guidance !== false) {
                    const gNum = parseFloat(body.guidance);
                    if (Number.isFinite(gNum) && gNum >= 0 && gNum <= 20) {
                        genPayload.guidance = gNum;
                    }
                }

                if (body.seed !== null && body.seed !== undefined && String(body.seed).trim() !== '') {
                    const seedNum = parseInt(body.seed, 10);
                    if (Number.isFinite(seedNum) && seedNum >= 0) {
                        genPayload.seed = seedNum;
                    } else {
                        genPayload.seed = -1;
                    }
                }

                if (primaryRef && effectiveWorkflow !== 'txt2img') {
                    genPayload.init_image = primaryRef;
                    if (effectiveWorkflow === 'reference' || effectiveWorkflow === 'edit') {
                        genPayload.workflow = effectiveWorkflow;
                        if (extraRefs.length > 0) {
                            genPayload.reference_images = extraRefs;
                        }
                        if (body.referenceResolution) {
                            const rr = parseInt(body.referenceResolution, 10);
                            if ([512, 1024, 2048].includes(rr)) {
                                genPayload.reference_resolution = rr;
                            }
                        }
                    } else if (effectiveWorkflow === 'img2img') {
                        const rawStr = parseFloat(body.strength);
                        const strength = Number.isFinite(rawStr) ? Math.min(1.0, Math.max(0.05, rawStr)) : 0.65;
                        genPayload.strength = strength;
                        if (extraRefs.length > 0 && !workflowNotice) {
                            workflowNotice = 'Img2Img uses your primary reference image. Load a Reference-capable model (e.g. FLUX.2-klein-4B or Qwen-Image-2.1) to combine multiple reference images.';
                        }
                    }
                }

                // Switch to NDJSON streaming so Render & Cloudflare proxies never kill long generations
                res.writeHead(200, {
                    'Content-Type': 'application/x-ndjson; charset=utf-8',
                    'Cache-Control': 'no-cache, no-transform',
                    'Connection': 'keep-alive',
                    'X-Accel-Buffering': 'no'
                });
                const writeEvent = (obj) => {
                    if (!res.writableEnded) {
                        try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {}
                    }
                };

                const startedAt = Date.now();
                const startedEpochSec = startedAt / 1000;
                const modelName = statusData?.display_repo_id || statusData?.repo_id || '';
                console.log(`[Unsloth Image] Starting ${effectiveWorkflow} (${width}x${height}, refs=${primaryRef ? 1 + extraRefs.length : 0}, batch=${batchSize}) on ${modelName || 'loaded model'}`);

                writeEvent({ type: 'progress', active: true, fraction: 0.04, phase: 'encode', message: `Starting ${effectiveWorkflow} (${width}×${height}) on Unsloth...` });

                let finished = false;
                let lastFinishedIds = [];
                let lastPreviewSeq = -1;
                const pollInterval = setInterval(async () => {
                    if (finished || res.writableEnded) return;
                    try {
                        const p = await unslothJson(baseUrl, '/api/inference/images/generate-progress', { token, timeoutMs: 4000 });
                        if (p.ok && p.data) {
                            if (Array.isArray(p.data.finished) && p.data.finished.length) {
                                lastFinishedIds = p.data.finished;
                            }
                            const ev = {
                                type: 'progress',
                                active: Boolean(p.data.active),
                                step: p.data.step || 0,
                                total_steps: p.data.total_steps || 0,
                                fraction: p.data.fraction || 0,
                                eta_seconds: p.data.eta_seconds ?? null,
                                phase: p.data.phase || null,
                                message: p.data.message || null,
                                preview_seq: p.data.preview_seq || 0
                            };
                            if (p.data.preview && p.data.preview_seq !== lastPreviewSeq) {
                                lastPreviewSeq = p.data.preview_seq;
                                ev.preview = p.data.preview;
                            }
                            writeEvent(ev);
                            return;
                        }
                    } catch (e) {}
                    writeEvent({ type: 'keepalive', elapsedMs: Date.now() - startedAt });
                }, 1200);

                try {
                    let rawImages = [];
                    let genRes = null;
                    let tunnelTimedOut = false;

                    try {
                        genRes = await unslothJson(baseUrl, '/api/inference/images/generate', {
                            method: 'POST',
                            token,
                            body: genPayload,
                            timeoutMs: 15 * 60 * 1000
                        });
                        if (genRes.status === 524 || genRes.status === 502 || genRes.status === 504) {
                            tunnelTimedOut = true;
                        }
                    } catch (fetchErr) {
                        tunnelTimedOut = true;
                    }

                    // If Cloudflare Tunnel dropped the long POST at ~100s, wait for Unsloth to finish via generate-progress & recover from gallery!
                    if (tunnelTimedOut) {
                        writeEvent({ type: 'progress', active: true, phase: 'denoise', message: 'Tunnel keepalive active — waiting for local Unsloth GPU to finish...' });
                        const maxRecoverMs = 12 * 60 * 1000;
                        const recoverStart = Date.now();
                        while (Date.now() - recoverStart < maxRecoverMs && !res.writableEnded) {
                            await new Promise(r => setTimeout(r, 1800));
                            const p = await unslothJson(baseUrl, '/api/inference/images/generate-progress', { token, timeoutMs: 5000 }).catch(() => null);
                            if (p && p.ok && p.data) {
                                if (Array.isArray(p.data.finished) && p.data.finished.length) {
                                    lastFinishedIds = p.data.finished;
                                }
                                if (!p.data.active) break;
                            } else {
                                break;
                            }
                        }

                        // Recover freshly generated images from Unsloth gallery
                        const gal = await unslothJson(baseUrl, `/api/inference/images/gallery?limit=${Math.max(8, batchSize + 4)}`, { token, timeoutMs: 10000 }).catch(() => null);
                        const galImages = Array.isArray(gal?.data?.images) ? gal.data.images : [];
                        if (lastFinishedIds.length > 0) {
                            rawImages = lastFinishedIds.map(id => galImages.find(g => g.id === id) || { id });
                        } else {
                            rawImages = galImages.filter(g => (Number(g.created_at) || 0) >= startedEpochSec - 5).slice(0, batchSize);
                        }

                        if (!rawImages.length) {
                            finished = true;
                            clearInterval(pollInterval);
                            writeEvent({
                                type: 'error',
                                success: false,
                                error: 'Tunnel connection timed out before Unsloth returned an image. Try a smaller resolution (e.g. 768×768) or faster 4-step GGUF model (FLUX.2-klein-4B).'
                            });
                            return res.end();
                        }
                    } else if (genRes.status === 409) {
                        finished = true;
                        clearInterval(pollInterval);
                        writeEvent({ type: 'result', success: false, cancelled: true, error: 'Image generation was cancelled.' });
                        return res.end();
                    } else if (!genRes.ok) {
                        finished = true;
                        clearInterval(pollInterval);
                        writeEvent({
                            type: 'error',
                            success: false,
                            statusCode: genRes.status || 500,
                            error: extractFastApiError(genRes.data, `Unsloth generation failed (HTTP ${genRes.status}).`)
                        });
                        return res.end();
                    } else {
                        rawImages = Array.isArray(genRes.data?.images) ? genRes.data.images : [];
                    }

                    finished = true;
                    clearInterval(pollInterval);

                    if (!rawImages.length) {
                        writeEvent({ type: 'error', success: false, error: 'Unsloth returned no images.' });
                        return res.end();
                    }

                    writeEvent({ type: 'progress', active: true, fraction: 0.98, phase: 'decode', message: 'Fetching full-resolution PNG from Unsloth...' });

                    const outImages = await fetchUnslothGalleryImagesAsDataUrls(baseUrl, token, rawImages, {
                        width,
                        height,
                        model: modelName,
                        workflow: effectiveWorkflow,
                        prompt
                    });

                    const elapsedMs = Date.now() - startedAt;
                    console.log(`[Unsloth Image] Completed ${outImages.length} image(s) in ${(elapsedMs / 1000).toFixed(1)}s`);

                    writeEvent({
                        type: 'result',
                        success: true,
                        images: outImages,
                        effectiveWorkflow,
                        workflowNotice,
                        model: modelName,
                        elapsedMs
                    });
                    return res.end();
                } catch (err) {
                    finished = true;
                    clearInterval(pollInterval);
                    writeEvent({ type: 'error', success: false, error: err.message || 'Unsloth image generation failed' });
                    return res.end();
                }
            }).catch((err) => {
                sendJson(err.statusCode || 500, { success: false, error: err.message || 'Unsloth image generation failed' });
            });
            return;
        }

        // 6. POST /api/unsloth/enhance-prompt (Unsloth built-in FLUX.3 prompt upsampler preview)
        if (pathname === '/api/unsloth/enhance-prompt') {
            readJsonBody(req, 12 * 1024 * 1024).then(async (body) => {
                const baseUrl = resolveUnslothBaseUrl(body.unslothUrl);
                const token = resolveUnslothToken(body.apiKey);
                const prompt = String(body.prompt || '').trim() || 'Create a brand new cinematic high-detail version of this scene without any overlay text or brand logos.';
                const validDataUrl = (s) => typeof s === 'string' && /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s.trim());
                const refs = Array.isArray(body.referenceImages) ? body.referenceImages.filter(validDataUrl).slice(0, 4) : [];

                const payload = { prompt };
                if (refs.length) payload.reference_images = refs;

                const upRes = await unslothJson(baseUrl, '/api/inference/images/prompt-upsampler/preview', {
                    method: 'POST',
                    token,
                    body: payload,
                    timeoutMs: 30000
                });
                if (!upRes.ok || !upRes.data?.enhanced_prompt) {
                    return sendJson(upRes.status || 400, {
                        success: false,
                        error: extractFastApiError(upRes.data, `Unsloth prompt upsampler unavailable (HTTP ${upRes.status}).`)
                    });
                }
                return sendJson(200, { success: true, enhancedPrompt: String(upRes.data.enhanced_prompt).trim(), source: 'unsloth' });
            }).catch((err) => {
                sendJson(err.statusCode || 500, { success: false, error: err.message || 'Prompt enhancement failed' });
            });
            return;
        }

        return sendJson(404, { success: false, error: 'Unknown Unsloth proxy endpoint' });
    }

    // --- Cloudflare Workers AI (24/7 Cloud FLUX.2 Multi-Reference & Edit Proxy) ---
    if (pathname.startsWith('/api/cloudflare-ai/') && req.method === 'POST') {
        const ALLOWED_CF_IMAGE_MODELS = new Map([
            ['@cf/black-forest-labs/flux-2-klein-9b', { label: 'FLUX.2 Klein 9B (Best Quality · 4-step)', supportsSteps: false, supportsRefs: true, multipart: true }],
            ['@cf/black-forest-labs/flux-2-klein-4b', { label: 'FLUX.2 Klein 4B (Fastest · Low Neurons)', supportsSteps: false, supportsRefs: true, multipart: true }],
            ['@cf/black-forest-labs/flux-2-dev', { label: 'FLUX.2 Dev (High Detail · Multi-Step)', supportsSteps: true, supportsRefs: true, multipart: true }],
            ['@cf/black-forest-labs/flux-1-schnell', { label: 'FLUX.1 Schnell (Text Only · Fast)', supportsSteps: true, supportsRefs: false, multipart: false }]
        ]);

        const sendCfJson = (statusCode, payload) => {
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        };

        const resolveCfCredentials = (body) => {
            const rawToken = String(req.headers['x-cf-token'] || body?.apiToken || process.env.CLOUDFLARE_API_TOKEN || '').replace(/^bearer\s+/i, '').trim();
            const rawAccountId = String(body?.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
            const envHasCreds = Boolean(String(process.env.CLOUDFLARE_ACCOUNT_ID || '').trim() && String(process.env.CLOUDFLARE_API_TOKEN || '').trim());
            return { token: rawToken, accountId: rawAccountId, envHasCreds };
        };

        const detectBase64ImageMime = (b64) => {
            const head = String(b64 || '').slice(0, 16);
            if (head.startsWith('iVBOR')) return 'image/png';
            if (head.startsWith('/9j/')) return 'image/jpeg';
            if (head.startsWith('UklGR')) return 'image/webp';
            return 'image/png';
        };

        const CF_DAILY_FREE_NEURONS = 10000;

        const getUtcDateString = () => new Date().toISOString().slice(0, 10);

        const getCfAccountKey = (accountId) => crypto.createHash('sha256').update(String(accountId || '')).digest('hex').slice(0, 12);

        const getTrackedCfNeurons = (accountId) => {
            const today = getUtcDateString();
            const key = getCfAccountKey(accountId);
            const rec = cfDailyNeuronsStore.get(key);
            if (!rec || rec.dateUtc !== today) return 0;
            return rec.usedNeurons;
        };

        const recordTrackedCfNeurons = (accountId, delta, { setExact = null } = {}) => {
            const today = getUtcDateString();
            const key = getCfAccountKey(accountId);
            const cur = getTrackedCfNeurons(accountId);
            const next = setExact !== null ? Math.max(0, Number(setExact) || 0) : Math.max(0, cur + (Number(delta) || 0));
            cfDailyNeuronsStore.set(key, { dateUtc: today, usedNeurons: Math.round(next * 100) / 100 });
            if (cfDailyNeuronsStore.size > 500) {
                const oldest = cfDailyNeuronsStore.keys().next().value;
                cfDailyNeuronsStore.delete(oldest);
            }
            return cfDailyNeuronsStore.get(key).usedNeurons;
        };

        // Official Cloudflare Workers AI Neuron formulas per model
        const estimateCfFluxNeurons = (model, width, height, steps, refCount) => {
            const mp = Math.max(1, (width * height) / (1024 * 1024));
            const outTiles = Math.max(1, Math.ceil((width * height) / (512 * 512)));
            const refMp = Math.max(0, refCount) * 0.25; // refs resized <= 512x512 (~0.25 MP each)
            if (model === '@cf/black-forest-labs/flux-2-klein-4b') {
                return Math.round((mp * 104.2 + refMp * 21.45) * 10) / 10;
            }
            if (model === '@cf/black-forest-labs/flux-2-klein-9b') {
                const extraMp = Math.max(0, mp - 1);
                return Math.round((1363.64 + extraMp * 181.82 + refMp * 181.82) * 10) / 10;
            }
            if (model === '@cf/black-forest-labs/flux-2-dev') {
                const st = Math.max(1, parseInt(steps, 10) || 25);
                return Math.round(((outTiles * 37.5) + (Math.max(0, refCount) * 18.75)) * st * 10) / 10;
            }
            if (model === '@cf/black-forest-labs/flux-1-schnell') {
                const st = Math.max(1, parseInt(steps, 10) || 4);
                return Math.round((outTiles * 4.8 + st * 9.6) * 10) / 10;
            }
            return 250;
        };

        // Best-effort live account-wide Neurons query via Cloudflare GraphQL Analytics API (works if token has Account Analytics: Read)
        const fetchCfGraphqlTodayNeurons = async (accountId, token) => {
            if (!/^[a-f0-9]{32}$/i.test(accountId) || !token) return { exact: false };
            const dateUtc = getUtcDateString();
            const query = `query ($accountTag: String!, $date: Date!) {
                viewer {
                    accounts(filter: { accountTag: $accountTag }) {
                        aiInferenceAdaptiveGroups(limit: 100, filter: { date: $date }) {
                            sum { totalNeurons }
                        }
                    }
                }
            }`;
            try {
                const gr = await fetch('https://api.cloudflare.com/client/v4/graphql', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ query, variables: { accountTag: accountId, date: dateUtc } }),
                    signal: AbortSignal.timeout(5000)
                });
                const gj = await gr.json().catch(() => null);
                if (!gr.ok || !gj || (Array.isArray(gj.errors) && gj.errors.length)) {
                    return { exact: false };
                }
                const groups = gj?.data?.viewer?.accounts?.[0]?.aiInferenceAdaptiveGroups;
                if (!Array.isArray(groups)) return { exact: false };
                const total = groups.reduce((acc, g) => acc + (Number(g?.sum?.totalNeurons) || 0), 0);
                return { exact: true, totalNeurons: Math.round(total * 100) / 100 };
            } catch {
                return { exact: false };
            }
        };

        const buildCfQuotaSnapshot = (accountId, { liveTotal = null, lastCost = null, exhausted = false } = {}) => {
            const tracked = getTrackedCfNeurons(accountId);
            const isLive = typeof liveTotal === 'number' && Number.isFinite(liveTotal);
            const used = exhausted
                ? CF_DAILY_FREE_NEURONS
                : Math.round(Math.max(tracked, isLive ? liveTotal : 0) * 10) / 10;
            const remaining = Math.max(0, Math.round((CF_DAILY_FREE_NEURONS - used) * 10) / 10);
            return {
                dailyLimit: CF_DAILY_FREE_NEURONS,
                used,
                remaining,
                source: isLive ? 'cloudflare_live' : 'estimated',
                dateUtc: getUtcDateString(),
                lastCost,
                exhausted: exhausted || remaining <= 0
            };
        };

        const extractCfError = (json, fallback) => {
            if (!json) return fallback;
            if (Array.isArray(json.errors) && json.errors.length) {
                return json.errors.map(e => e?.message || JSON.stringify(e)).join('; ');
            }
            if (typeof json.error === 'string') return json.error;
            if (typeof json.message === 'string') return json.message;
            return fallback;
        };

        // 1. POST /api/cloudflare-ai/status
        if (pathname === '/api/cloudflare-ai/status') {
            readJsonBody(req, 64 * 1024).then(async (body) => {
                const { token, accountId, envHasCreds } = resolveCfCredentials(body);
                if (!token) {
                    return sendCfJson(200, {
                        success: true,
                        connected: false,
                        tokenValid: false,
                        hasAccountId: /^[a-f0-9]{32}$/i.test(accountId),
                        serverConfigured: envHasCreds,
                        error: 'Enter your Cloudflare Account ID and Workers AI API Token (or set CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN in Render Env Vars).'
                    });
                }

                let tokenValid = false;
                let verifyErr = '';
                try {
                    const vr = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
                        headers: { 'Authorization': `Bearer ${token}` },
                        signal: AbortSignal.timeout(8000)
                    });
                    const vj = await vr.json().catch(() => null);
                    if (vr.ok && vj?.success && vj?.result?.status === 'active') {
                        tokenValid = true;
                    } else {
                        verifyErr = extractCfError(vj, `Cloudflare token verification failed (HTTP ${vr.status}).`);
                    }
                } catch (e) {
                    verifyErr = `Could not verify Cloudflare token: ${e.message}`;
                }

                if (!tokenValid) {
                    return sendCfJson(200, {
                        success: true,
                        connected: false,
                        tokenValid: false,
                        hasAccountId: /^[a-f0-9]{32}$/i.test(accountId),
                        serverConfigured: envHasCreds,
                        error: verifyErr || 'Cloudflare API token is invalid or inactive.'
                    });
                }

                let resolvedAccountId = /^[a-f0-9]{32}$/i.test(accountId) ? accountId : '';
                if (!resolvedAccountId) {
                    // Best-effort auto-discover Account ID if token includes Account Read permission
                    try {
                        const ar = await fetch('https://api.cloudflare.com/client/v4/accounts?per_page=1', {
                            headers: { 'Authorization': `Bearer ${token}` },
                            signal: AbortSignal.timeout(6000)
                        });
                        const aj = await ar.json().catch(() => null);
                        const firstId = aj?.result?.[0]?.id || '';
                        if (/^[a-f0-9]{32}$/i.test(firstId)) {
                            resolvedAccountId = firstId;
                        }
                    } catch {}
                }

                if (!resolvedAccountId) {
                    return sendCfJson(200, {
                        success: true,
                        connected: false,
                        tokenValid: true,
                        hasAccountId: false,
                        serverConfigured: envHasCreds,
                        error: 'Token is valid & active! Now paste your 32-character Cloudflare Account ID (found in your Cloudflare dashboard URL: dash.cloudflare.com/<ACCOUNT_ID>/ai/workers-ai).'
                    });
                }

                const liveUsage = await fetchCfGraphqlTodayNeurons(resolvedAccountId, token);
                if (liveUsage.exact && liveUsage.totalNeurons > getTrackedCfNeurons(resolvedAccountId)) {
                    recordTrackedCfNeurons(resolvedAccountId, 0, { setExact: liveUsage.totalNeurons });
                }
                const quota = buildCfQuotaSnapshot(resolvedAccountId, {
                    liveTotal: liveUsage.exact ? liveUsage.totalNeurons : null
                });

                return sendCfJson(200, {
                    success: true,
                    connected: true,
                    tokenValid: true,
                    hasAccountId: true,
                    detectedAccountId: resolvedAccountId !== accountId ? resolvedAccountId : '',
                    accountIdMasked: `${resolvedAccountId.slice(0, 6)}...${resolvedAccountId.slice(-4)}`,
                    serverConfigured: envHasCreds,
                    quota,
                    error: ''
                });
            }).catch((err) => {
                sendCfJson(err.statusCode || 400, { success: false, error: err.message || 'Cloudflare status check failed' });
            });
            return;
        }

        // 2. POST /api/cloudflare-ai/generate
        if (pathname === '/api/cloudflare-ai/generate') {
            const maxBytes = IS_CLOUD ? 14 * 1024 * 1024 : 30 * 1024 * 1024;
            readJsonBody(req, maxBytes).then(async (body) => {
                const { token, accountId } = resolveCfCredentials(body);
                if (!token) {
                    return sendCfJson(401, { success: false, error: 'Cloudflare Workers AI API Token is required.' });
                }
                if (!/^[a-f0-9]{32}$/i.test(accountId)) {
                    return sendCfJson(400, { success: false, error: 'Valid 32-character Cloudflare Account ID is required (find it in your Cloudflare dashboard URL: dash.cloudflare.com/<ACCOUNT_ID>/ai/workers-ai).' });
                }

                const prompt = String(body.prompt || '').trim();
                if (!prompt) {
                    return sendCfJson(400, { success: false, error: 'Please describe what you want to generate.' });
                }

                const requestedModel = String(body.model || '@cf/black-forest-labs/flux-2-klein-9b').trim();
                const modelMeta = ALLOWED_CF_IMAGE_MODELS.get(requestedModel);
                if (!modelMeta) {
                    return sendCfJson(400, { success: false, error: 'Unsupported Cloudflare Workers AI image model selected.' });
                }

                const clampDim = (val, fallback) => {
                    const n = parseInt(val, 10);
                    if (!Number.isFinite(n) || n < 256) return fallback;
                    const clamped = Math.min(1280, Math.max(256, n));
                    return Math.round(clamped / 16) * 16;
                };
                const width = clampDim(body.width, 1024);
                const height = clampDim(body.height, 1024);
                const workflow = String(body.workflow || 'auto').toLowerCase();

                const validDataUrl = (s) => typeof s === 'string' && /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s.trim());
                const allRefs = [];
                if (workflow !== 'txt2img') {
                    if (validDataUrl(body.initImage)) allRefs.push(body.initImage.trim());
                    if (Array.isArray(body.referenceImages)) {
                        for (const r of body.referenceImages) {
                            if (validDataUrl(r) && allRefs.length < 4) allRefs.push(r.trim());
                        }
                    }
                }

                const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${requestedModel}`;
                const startedAt = Date.now();
                let workflowNotice = '';
                let effectiveWorkflow = allRefs.length > 0 && modelMeta.supportsRefs ? (workflow === 'edit' ? 'edit' : 'reference') : 'txt2img';
                if (allRefs.length > 0 && !modelMeta.supportsRefs) {
                    workflowNotice = `${requestedModel} is text-to-image only — switch to FLUX.2 Klein 9B, Klein 4B, or FLUX.2 Dev to use reference images.`;
                }

                console.log(`[Cloudflare AI] Starting ${requestedModel} (${width}x${height}, refs=${modelMeta.supportsRefs ? allRefs.length : 0})`);

                let fetchOpts;
                if (modelMeta.multipart) {
                    const form = new FormData();
                    form.append('prompt', prompt);
                    form.append('width', String(width));
                    form.append('height', String(height));

                    if (modelMeta.supportsSteps && body.steps !== null && body.steps !== undefined && String(body.steps).trim() !== '') {
                        const st = Math.min(50, Math.max(1, parseInt(body.steps, 10) || 25));
                        form.append('steps', String(st));
                    }
                    if (body.seed !== null && body.seed !== undefined && String(body.seed).trim() !== '') {
                        const sd = parseInt(body.seed, 10);
                        if (Number.isFinite(sd) && sd >= 0) {
                            form.append('seed', String(sd));
                        }
                    }

                    if (modelMeta.supportsRefs) {
                        for (let i = 0; i < allRefs.length && i < 4; i++) {
                            const match = allRefs[i].match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
                            if (!match) continue;
                            const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
                            const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
                            const buf = Buffer.from(match[2], 'base64');
                            form.append(`input_image_${i}`, new Blob([buf], { type: mime }), `ref_${i}.${ext}`);
                        }
                    }

                    fetchOpts = {
                        method: 'POST',
                        headers: { 'Authorization': `Bearer ${token}` },
                        body: form,
                        signal: AbortSignal.timeout(120000)
                    };
                } else {
                    const payload = { prompt };
                    if (body.steps !== null && body.steps !== undefined && String(body.steps).trim() !== '') {
                        payload.num_steps = Math.min(8, Math.max(1, parseInt(body.steps, 10) || 4));
                    }
                    fetchOpts = {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${token}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(payload),
                        signal: AbortSignal.timeout(90000)
                    };
                }

                const cfResp = await fetch(endpoint, fetchOpts);
                const cfContentType = String(cfResp.headers.get('content-type') || '').toLowerCase();
                let dataUrl = '';
                let reportedNeurons = null;

                if (cfResp.ok && cfContentType.startsWith('image/')) {
                    const buf = Buffer.from(await cfResp.arrayBuffer());
                    const mime = cfContentType.split(';')[0].trim();
                    dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
                } else {
                    const cfJson = await cfResp.json().catch(() => null);
                    if (!cfResp.ok || !cfJson || cfJson.success === false) {
                        const errMsg = extractCfError(cfJson, `Cloudflare Workers AI request failed (HTTP ${cfResp.status}).`);
                        const isQuotaHit = cfResp.status === 429
                            || (Array.isArray(cfJson?.errors) && cfJson.errors.some(e => Number(e?.code) === 4006))
                            || /10,?000\s+neurons|free allocation/i.test(errMsg);
                        let quota = null;
                        if (isQuotaHit) {
                            recordTrackedCfNeurons(accountId, 0, { setExact: CF_DAILY_FREE_NEURONS });
                            quota = buildCfQuotaSnapshot(accountId, { exhausted: true });
                        }
                        return sendCfJson(cfResp.status || 500, {
                            success: false,
                            quotaExhausted: isQuotaHit,
                            quota,
                            error: errMsg
                        });
                    }
                    const maybeNeurons = Number(cfJson?.result?.usage?.neurons ?? cfJson?.usage?.neurons);
                    if (Number.isFinite(maybeNeurons) && maybeNeurons > 0) {
                        reportedNeurons = maybeNeurons;
                    }
                    const b64 = cfJson?.result?.image || cfJson?.image || '';
                    if (!b64 || typeof b64 !== 'string') {
                        return sendCfJson(500, { success: false, error: 'Cloudflare Workers AI returned no image data.' });
                    }
                    if (b64.startsWith('data:image/')) {
                        dataUrl = b64;
                    } else {
                        const mime = detectBase64ImageMime(b64);
                        dataUrl = `data:${mime};base64,${b64}`;
                    }
                }

                const usedSteps = modelMeta.supportsSteps ? (parseInt(body.steps, 10) || (requestedModel.includes('schnell') ? 4 : 25)) : 4;
                const costNeurons = reportedNeurons !== null
                    ? reportedNeurons
                    : estimateCfFluxNeurons(requestedModel, width, height, usedSteps, modelMeta.supportsRefs ? allRefs.length : 0);
                recordTrackedCfNeurons(accountId, costNeurons);
                const liveAfter = await fetchCfGraphqlTodayNeurons(accountId, token);
                if (liveAfter.exact && liveAfter.totalNeurons > getTrackedCfNeurons(accountId)) {
                    recordTrackedCfNeurons(accountId, 0, { setExact: liveAfter.totalNeurons });
                }
                const quota = buildCfQuotaSnapshot(accountId, {
                    liveTotal: liveAfter.exact ? liveAfter.totalNeurons : null,
                    lastCost: costNeurons
                });

                const elapsedMs = Date.now() - startedAt;
                console.log(`[Cloudflare AI] Completed ${requestedModel} in ${(elapsedMs / 1000).toFixed(1)}s (~${costNeurons} Neurons, ${quota.remaining}/${quota.dailyLimit} left)`);

                return sendCfJson(200, {
                    success: true,
                    images: [{
                        id: `cf_${Date.now()}`,
                        dataUrl,
                        width,
                        height,
                        seed: body.seed != null && parseInt(body.seed, 10) >= 0 ? parseInt(body.seed, 10) : null,
                        steps: modelMeta.supportsSteps ? (parseInt(body.steps, 10) || null) : 4,
                        guidance: null,
                        model: requestedModel.split('/').pop(),
                        workflow: effectiveWorkflow,
                        prompt
                    }],
                    effectiveWorkflow,
                    workflowNotice,
                    model: requestedModel.split('/').pop(),
                    elapsedMs,
                    quota
                });
            }).catch((err) => {
                sendCfJson(err.statusCode || 500, { success: false, error: err.message || 'Cloudflare Workers AI generation failed' });
            });
            return;
        }

        // 3. POST /api/cloudflare-ai/describe (Vision AI prompt writer for 1-click Magic Remake & Prompt Expand)
        if (pathname === '/api/cloudflare-ai/describe') {
            readJsonBody(req, 8 * 1024 * 1024).then(async (body) => {
                const { token, accountId } = resolveCfCredentials(body);
                if (!token) {
                    return sendCfJson(401, { success: false, error: 'Cloudflare Workers AI API Token is required for AI Vision prompt writing.' });
                }
                if (!/^[a-f0-9]{32}$/i.test(accountId)) {
                    return sendCfJson(400, { success: false, error: 'Valid 32-character Cloudflare Account ID is required.' });
                }

                const mode = String(body.mode || 'remake').toLowerCase(); // 'remake' | 'enhance'
                const userNote = String(body.prompt || '').trim().slice(0, 600);
                const workflowHint = String(body.workflow || 'auto').toLowerCase();
                const validDataUrl = (s) => typeof s === 'string' && /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s.trim());
                const imageDataUrl = validDataUrl(body.image) ? body.image.trim() : '';

                if (!imageDataUrl && !userNote) {
                    return sendCfJson(400, { success: false, error: 'Paste a reference image or type a few words first.' });
                }

                let systemPrompt;
                let userInstruction;

                if (mode === 'remake' && imageDataUrl) {
                    systemPrompt = 'You are an expert AI image prompt writer for FLUX diffusion models. Output ONLY the final image generation prompt — no preamble, no quotes around the whole response, no bullet points, no explanations, and never write awkward all-caps phrases like "NO watermarks". Keep it 3–4 vivid sentences (~75–130 words).';
                    userInstruction = [
                        'Look carefully at this reference image and write a rich, cinematic FLUX text-to-image prompt that recreates the EXACT same core subject, iconic landmarks, mood, lighting, and energy as a 100% BRAND-NEW original photograph.',
                        'IMPORTANT RULES:',
                        '- ALWAYS keep every major in-scene centerpiece, landmark, and real-world sign/number from the image (for example: if there is a New Year\'s Eve crystal ball drop, glowing "2027" numbers, a "HAPPY NEW YEAR" tower LED sign, famous buildings, fireworks, confetti, or phones held up, you MUST explicitly describe all of them in vivid detail with the exact in-scene numbers/words in "double quotes").',
                        '- Make the composition and people 100% fresh and original: describe a slightly fresh camera angle and brand-new different people/faces so it does not copy the original photo.',
                        '- NEVER mention or include commercial brand names or company logos seen on hats, clothes, or ads (such as "planet fitness", store logos, or watermarks) — describe them as plain unbranded festive hats/clothing instead.',
                        '- Floating thumbnail overlay titles (like a big title banner in a corner): if the user note asks to keep, leave, or preserve text (e.g. "keep text", "leave the times square text"), you MUST explicitly include that exact overlay title wording in "double quotes" along with its exact font style (bold italic white serif), black outline, curved red underline, and corner position in the final prompt; otherwise omit floating corner title banners while STILL keeping all real in-scene signs like "2027" and "HAPPY NEW YEAR".',
                        userNote ? `USER TWEAK / STYLE (MUST FOLLOW): ${userNote}` : 'USER TWEAK: Keep all iconic in-scene landmarks, props, and real-world signs/years (like "2027"), omit only floating corner title overlays and clothing brand logos.'
                    ].join('\n');
                } else if (imageDataUrl) {
                    systemPrompt = 'You are an expert AI image editing prompt writer for FLUX models. Output ONLY the final prompt — no preamble, no markdown, no explanations. Keep it concise and specific (2–3 sentences).';
                    userInstruction = [
                        `Look at this reference image and turn the user's short idea into a crystal-clear, specific FLUX prompt for "${workflowHint}" mode.`,
                        'Put any exact text to show or replace inside "double quotes". Explicitly describe what to change and what to keep.',
                        userNote ? `USER SHORT IDEA: ${userNote}` : 'USER SHORT IDEA: Enhance this image into a dramatic, ultra-sharp viral YouTube thumbnail with cinematic lighting.'
                    ].join('\n');
                } else {
                    systemPrompt = 'You are an expert AI image prompt writer for FLUX diffusion models. Output ONLY the final image prompt — no preamble, no explanations. Keep it 2–3 vivid cinematic sentences.';
                    userInstruction = `Expand this short idea into a detailed, cinematic, ultra-sharp FLUX image prompt (no unwanted text unless quoted): ${userNote}`;
                }

                const modelToUse = imageDataUrl
                    ? '@cf/meta/llama-4-scout-17b-16e-instruct'
                    : '@cf/meta/llama-3.3-70b-instruct-fp8-fast';

                const userContent = imageDataUrl
                    ? [
                        { type: 'text', text: userInstruction },
                        { type: 'image_url', image_url: { url: imageDataUrl } }
                    ]
                    : userInstruction;

                const callCfVision = async (cfModel) => {
                    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${cfModel}`;
                    const resp = await fetch(url, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${token}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({
                            messages: [
                                { role: 'system', content: systemPrompt },
                                { role: 'user', content: userContent }
                            ],
                            max_tokens: 240,
                            temperature: 0.7
                        }),
                        signal: AbortSignal.timeout(30000)
                    });
                    const json = await resp.json().catch(() => null);
                    return { ok: resp.ok, status: resp.status, json };
                };

                let resObj = await callCfVision(modelToUse);
                if (!resObj.ok && imageDataUrl) {
                    // Fallback to llama-3.2-11b-vision-instruct if Scout is unavailable
                    resObj = await callCfVision('@cf/meta/llama-3.2-11b-vision-instruct');
                }

                if (!resObj.ok || !resObj.json || resObj.json.success === false) {
                    return sendCfJson(resObj.status || 500, {
                        success: false,
                        error: extractCfError(resObj.json, `Cloudflare AI Vision failed (HTTP ${resObj.status}).`)
                    });
                }

                let text = resObj.json?.result?.response
                    || resObj.json?.result?.choices?.[0]?.message?.content
                    || resObj.json?.choices?.[0]?.message?.content
                    || '';
                text = String(text).trim().replace(/^["']|["']$/g, '').trim();
                if (!text) {
                    return sendCfJson(500, { success: false, error: 'Vision AI returned an empty prompt.' });
                }

                const visionNeurons = Number(resObj.json?.result?.usage?.neurons) || 12;
                recordTrackedCfNeurons(accountId, visionNeurons);
                const quota = buildCfQuotaSnapshot(accountId, { lastCost: visionNeurons });

                return sendCfJson(200, {
                    success: true,
                    enhancedPrompt: text,
                    source: 'cloudflare_vision',
                    neuronsUsed: visionNeurons,
                    quota
                });
            }).catch((err) => {
                sendCfJson(err.statusCode || 500, { success: false, error: err.message || 'Vision prompt generation failed' });
            });
            return;
        }

        return sendCfJson(404, { success: false, error: 'Unknown Cloudflare AI endpoint' });
    }

    // Serve Static Files (strict allowlist + in-memory gzip & ETag cache; never serves cookies.txt, server.js, .env, .git, etc.)
    if (pathname === '/') pathname = '/index.html';
    try {
        const asset = getStaticAsset(pathname);
        if (!asset) {
            res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end('<h1>404 Not Found</h1>');
        }

        const headers = {
            'Content-Type': asset.contentType,
            'ETag': asset.etag,
            'Vary': 'Accept-Encoding',
            'Cache-Control': 'no-cache, must-revalidate'
        };

        if (req.headers['if-none-match'] === asset.etag) {
            res.writeHead(304, headers);
            return res.end();
        }

        const acceptEnc = String(req.headers['accept-encoding'] || '');
        if (acceptEnc.includes('gzip')) {
            headers['Content-Encoding'] = 'gzip';
            headers['Content-Length'] = asset.gzip.length;
            res.writeHead(200, headers);
            return res.end(asset.gzip);
        }

        headers['Content-Length'] = asset.raw.length;
        res.writeHead(200, headers);
        res.end(asset.raw);
    } catch (err) {
        res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err.code === 'ENOENT' ? 'Not Found' : `Server Error: ${err.code || 'READ_FAILED'}`);
    }
});

function startServer(portToUse) {
    server.removeAllListeners('error');
    server.removeAllListeners('listening');

    server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.log(`Port ${portToUse} in use, attempting port ${portToUse + 1}...`);
            startServer(portToUse + 1);
        } else {
            console.error('Server error:', err);
        }
    });

    server.once('listening', () => {
        console.log(`\n==================================================`);
        console.log(` ⚡ Ultra Downloader Studio Server is Running!`);
        console.log(` 🌐 Access UI in browser at: http://localhost:${portToUse}`);
        console.log(`==================================================\n`);
    });

    server.listen(portToUse);
}

startServer(PORT);
