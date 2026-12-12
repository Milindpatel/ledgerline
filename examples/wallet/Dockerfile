# The wallet demo has no npm dependencies, so the image is just Node plus three files.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json server.mjs ./
COPY public ./public
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
