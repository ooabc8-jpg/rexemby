FROM node:22-alpine
# py 爬虫源兼容层需要 python3 + requests + bs4
RUN apk add --no-cache python3 py3-requests py3-beautifulsoup4
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY modules ./modules
ENV PORT=8097 DATA_DIR=/data
VOLUME /data
EXPOSE 8097
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:8097/healthz || exit 1
CMD ["node", "src/supervisor.js"]
