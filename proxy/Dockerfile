FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.mjs ./

USER node

ENV PORT=8790
ENV BIND_ADDR=0.0.0.0
EXPOSE 8790

HEALTHCHECK --interval=60s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8790/health >/dev/null 2>&1 || exit 1

CMD ["node", "server.mjs"]
