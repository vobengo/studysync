FROM node:22-slim

ENV NODE_ENV=production \
    PORT=3000

WORKDIR /app

# Install only what the app needs to run.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public

# The database is PostgreSQL (set DATABASE_URL), so the container keeps no data of its own.
RUN chown -R node:node /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
