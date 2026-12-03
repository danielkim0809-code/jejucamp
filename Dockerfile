FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production
ENV QUOTE_OPS_STORAGE_BACKEND=firestore

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --chown=node:node src/ ./src/
COPY --chown=node:node public/ ./public/
COPY --chown=node:node data/ ./data/

USER node

EXPOSE 8080

CMD ["node", "src/review-server.mjs"]
