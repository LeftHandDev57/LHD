FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server.mjs lib.mjs groups.mjs groupauth.mjs bridge.js progress.js ./
COPY dist ./dist
USER node
CMD ["node", "server.mjs"]
