FROM node:22-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server ./server
COPY --from=builder /app/server.ts ./server.ts
COPY --from=builder /app/src ./src
COPY --from=builder /app/public ./public
COPY --from=builder /app/android ./android
COPY --from=builder /app/.github ./.github
COPY --from=builder /app/index.html /app/vite.config.ts /app/capacitor.config.ts /app/tsconfig.json /app/render.yaml /app/.nvmrc /app/SETUP_GUIDE.md /app/.env.example /app/Dockerfile /app/.dockerignore /app/metadata.json /app/package-lock.json ./

EXPOSE 8080
CMD ["npm", "start"]
