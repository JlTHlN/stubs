FROM node:26-alpine
WORKDIR /app
COPY package.json ./
COPY server server
COPY web web
# Alpine ships empty cdrom, floppy and usb folders in /media, which would show up as media folders.
RUN rm -rf /media/* && mkdir -p /data && chown 568:568 /data
ENV NODE_ENV=production DATA_DIR=/data MEDIA_DIR=/media
# The built-in "apps" user on TrueNAS.
USER 568:568
EXPOSE 8420
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD wget -qO- "http://127.0.0.1:${PORT:-8420}/api/health" || exit 1
CMD ["node", "server/index.js"]
