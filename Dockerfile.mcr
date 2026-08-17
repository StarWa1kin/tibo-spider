FROM mcr.microsoft.com/playwright:v1.62.1-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --registry=https://registry.npmmirror.com \
  && npm cache clean --force

COPY --chown=pwuser:pwuser . .
RUN mkdir -p /app/.data /app/public/records \
  && chown -R pwuser:pwuser /app/.data /app/public/records

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    TZ=Asia/Shanghai \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    CHROME_NO_SANDBOX=1

USER pwuser
EXPOSE 3000

CMD ["node", "src/server.js"]
