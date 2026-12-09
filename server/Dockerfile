# Construire depuis ce dossier :  docker build -t claudesync-server server/
# (le serveur embarque sa copie du protocole dans src/shared/, il est donc autonome)
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DB_PATH=/data/claudesync.db
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY src/ ./src/
RUN mkdir -p /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "src/index.js"]
