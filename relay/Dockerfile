# Build from the repository root:  docker build -f relay/Dockerfile .
FROM node:22-alpine
WORKDIR /app
COPY worker/src/utils.js worker/src/einthusan.js worker/src/
COPY relay/server.mjs relay/
RUN echo '{"type":"module"}' > package.json
ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
USER node
CMD ["node", "relay/server.mjs"]
