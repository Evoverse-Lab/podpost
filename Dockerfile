FROM node:24.14.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8177 DATA_DIR=/data
COPY server/ ./server/
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 8177
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(async r=>process.exit(r.ok && (await r.json()).api>=1 ? 0 : 1)).catch(()=>process.exit(1))"
CMD ["node", "/app/server/index.js"]
