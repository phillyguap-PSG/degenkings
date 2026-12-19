FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# No dependencies: the server uses only Node's built-in modules and global fetch.
COPY . .

# Fail the build instead of shipping a page that cannot parse.
RUN node --check server.js \
 && node --check odds-cache.js \
 && node --check line-moves.js \
 && node --check live.js \
 && node --check props.js \
 && node --check app.js \
 && node --check data.js \
 && node --check pwa.js \
 && node --check service-worker.js

EXPOSE 8080

CMD ["node", "server.js"]
