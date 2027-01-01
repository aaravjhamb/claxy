FROM oven/bun:1

# Claude Code CLI, which the proxy runs for every request, plus python for the code sandbox.
# The code sandbox runs as the unprivileged "sandbox" user, never as root.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates python3 util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin sandbox \
 && curl -fsSL https://claude.ai/install.sh | bash
ENV PATH="/root/.local/bin:${PATH}"

WORKDIR /app
COPY package.json bun.lock tsconfig.json models.json ./
COPY src ./src

ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/app/data
VOLUME /app/data
EXPOSE 8787
CMD ["bun", "src/index.ts"]
