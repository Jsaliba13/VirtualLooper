FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=3000 DATA_DIR=/data
# Persistent state lives in /data via a Railway volume mounted at /data (Railway rejects VOLUME in Dockerfiles)
EXPOSE 3000
CMD ["node", "server.js"]
