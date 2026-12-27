FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY modules ./modules
ENV PORT=8097 DATA_DIR=/data
VOLUME /data
EXPOSE 8097
CMD ["node", "src/server.js"]
