FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY broadcaster.js ./

USER node

EXPOSE 3002

CMD ["node", "broadcaster.js"]
