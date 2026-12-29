# Use official Node.js runtime with Debian Bookworm (Python 3.11+)
FROM node:20-bookworm-slim

# Prevent debconf interactive prompts during build
ENV DEBIAN_FRONTEND=noninteractive
# Cap Node.js memory usage to 256MB to stay strictly under Render 512MB RAM free tier limit
ENV NODE_OPTIONS="--max-old-space-size=256"

# Install ffmpeg, python3, python3-pip, curl, unzip, deno, and latest yt-dlp binary
RUN apt-get update && apt-get install -y \
    ffmpeg \
    python3 \
    python3-pip \
    curl \
    ca-certificates \
    unzip \
    && pip install --no-cache-dir --break-system-packages curl_cffi faster-whisper \
    && curl -fsSL https://deno.land/install.sh | sh \
    && cp /root/.deno/bin/deno /usr/local/bin/deno \
    && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files and install dependencies
COPY package*.json ./
RUN npm install --production

# Create downloads directory
RUN mkdir -p downloads

# Refresh yt-dlp in its own layer so YouTube player/EJS fixes deploy cleanly without rebuilding apt/whisper
RUN curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && /usr/local/bin/yt-dlp --version

# Install userspace Cloudflare WARP tools (wgcf + wireproxy) — runs without root/NET_ADMIN/TUN on Render
RUN ARCH="$(dpkg --print-architecture)" \
    && curl -fsSL "https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_linux_${ARCH}" -o /usr/local/bin/wgcf \
    && chmod a+rx /usr/local/bin/wgcf \
    && curl -fsSL "https://github.com/windtf/wireproxy/releases/download/v1.1.3/wireproxy_linux_${ARCH}.tar.gz" -o /tmp/wireproxy.tar.gz \
    && tar -xzf /tmp/wireproxy.tar.gz -C /usr/local/bin wireproxy \
    && chmod a+rx /usr/local/bin/wireproxy \
    && rm -f /tmp/wireproxy.tar.gz \
    && /usr/local/bin/wireproxy --version

# Copy application files
COPY . .

# Expose port (Render automatically supplies PORT env variable)
EXPOSE 10000

# Start Node.js backend server
CMD ["node", "server.js"]
