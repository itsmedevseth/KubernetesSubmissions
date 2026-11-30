FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /usr/src/app

COPY package.json server.js ./

USER node

EXPOSE 3003

CMD ["node", "server.js"]
