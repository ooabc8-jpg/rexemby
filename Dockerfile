FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY modules ./modules
ENV PORT=8097 DATA_DIR=/data
VOLUME /data
EXPOSE 8097
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:8097/healthz || exit 1
CMD ["node", "src/server.js"]
