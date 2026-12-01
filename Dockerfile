FROM node:20-bookworm-slim
WORKDIR /app
COPY backend/package.json ./package.json
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/* && npm install --omit=dev --no-audit --no-fund
COPY backend/ ./
ENV HOST=0.0.0.0 PORT=3000 DB_PATH=/data/juicepos-server.db
EXPOSE 3000
CMD ["npm","start"]
