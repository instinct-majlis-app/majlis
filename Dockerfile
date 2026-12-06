FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
ENV PORT=7860 DB_FILE=/data/majlis.db
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 7860
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
