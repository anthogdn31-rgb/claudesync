# Construire depuis la racine du dépôt :  docker build -f server/Dockerfile -t claudesync-server .
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/claudesync.db
COPY shared/ ./shared/
COPY server/package*.json ./server/
RUN cd server && npm install --omit=dev && npm cache clean --force
COPY server/src/ ./server/src/
RUN mkdir -p /data && chown -R node:node /data
USER node
WORKDIR /app/server
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "src/index.js"]
