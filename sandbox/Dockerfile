# Imagen del agente aislado de Teamit. Se construye con: npm run sandbox:build
# Contiene Claude Code y las herramientas minimas que un agente de IT suele necesitar. NO contiene nada del servidor.
FROM node:22-bookworm-slim

# CLAUDE_CODE_VERSION: fija una version concreta para que las ejecuciones sean reproducibles (por defecto, la ultima).
ARG CLAUDE_CODE_VERSION=latest

# socat: puente entre el socket del proxy de salida y 127.0.0.1:3128 dentro del contenedor (que no tiene red)
# netcat-openbsd: ProxyCommand de SSH a traves de ese proxy
RUN apt-get update \
 && apt-get install -y --no-install-recommends socat netcat-openbsd openssh-client git curl ca-certificates jq ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && npm cache clean --force

COPY entrypoint.sh /usr/local/bin/teamit-entrypoint
RUN chmod 0755 /usr/local/bin/teamit-entrypoint

ENV DISABLE_AUTOUPDATER=1 DISABLE_TELEMETRY=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/teamit-entrypoint"]
